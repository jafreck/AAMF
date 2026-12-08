import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  filterSemanticChangedPaths,
  hasProductionCodeChange,
  isDedicatedTestPath,
} from '../../src/core/production-diff.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { createSilentLogger } from '../helpers/mocks.js';

describe('production-diff', () => {
  describe('Rust (.rs) classification', () => {
    it('treats appended #[cfg(test)] mod tests blocks as non-semantic production changes', () => {
      const before = `
pub fn add(a: i32, b: i32) -> i32 {
    a + b
}
`;
      const after = `
pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

#[cfg(test)]
mod tests {
    use super::add;

    #[test]
    fn adds_numbers() {
        assert_eq!(add(2, 3), 5);
    }
}
`;
      expect(hasProductionCodeChange('crates/core/src/math.rs', before, after)).toBe(false);
    });

    it('treats rustfmt whitespace and non-doc comment changes as non-semantic', () => {
      const before = `pub fn f(x: i32) -> i32 { if x > 0 { x } else { 0 } }\n`;
      const after = `// formatted by rustfmt
pub fn f(x: i32) -> i32 {
    if x > 0 {
        x
    } else {
        0
    }
}
`;
      expect(hasProductionCodeChange('src/lib.rs', before, after)).toBe(false);
    });

    it('detects single-token production changes even alongside #[cfg(test)] edits', () => {
      const before = `
pub fn value() -> i32 { 1 }
#[cfg(test)]
mod tests { #[test] fn ok() { assert_eq!(value(), 1); } }
`;
      const after = `
pub fn value() -> i32 { 2 }
#[cfg(test)]
mod tests { #[test] fn ok() { assert_eq!(value(), 2); } }
`;
      expect(hasProductionCodeChange('src/val.rs', before, after)).toBe(true);
    });

    it('preserves doc comments and raw strings as semantic tokens', () => {
      const before = `/// returns 1\npub fn s() -> &'static str { r#"hello #[cfg(test)]"# }\n`;
      const afterDoc = `/// returns 2\npub fn s() -> &'static str { r#"hello #[cfg(test)]"# }\n`;
      const afterStr = `/// returns 1\npub fn s() -> &'static str { r#"world #[cfg(test)]"# }\n`;
      expect(hasProductionCodeChange('src/s.rs', before, afterDoc)).toBe(true);
      expect(hasProductionCodeChange('src/s.rs', before, afterStr)).toBe(true);
    });

    it('handles #[cfg(test)] const struct initializers cleanly and fails closed on unbalanced syntax', () => {
      const before = `pub fn ok() -> bool { true }\n`;
      const afterConst = `pub fn ok() -> bool { true }\n#[cfg(test)]\nconst SAMPLE: Foo = Foo { x: 1 };\n`;
      expect(hasProductionCodeChange('src/c.rs', before, afterConst)).toBe(false);

      const broken = `pub fn ok() -> bool { true }\n#[cfg(test)]\nmod tests { fn unclosed() {\n`;
      expect(hasProductionCodeChange('src/c.rs', before, broken)).toBe(true);
    });

    it('resists adversarial Rust bypasses (escaped quote char literals, surrogate pairs, const extern fn, macros, preceding attr macros)', () => {
      // 1. Escaped quote char literal '\'' inside #[cfg(test)] followed by a real production edit
      const escapedBefore = `pub fn prod() -> i32 { 1 }\n`;
      const escapedAfter = `#[cfg(test)] mod t { const X: [char; 3] = ['\\'', '"', '😀']; const B: u8 = b'\\''; }\npub fn prod() -> i32 { 1 }\n`;
      expect(hasProductionCodeChange('src/esc.rs', escapedBefore, escapedAfter)).toBe(false);
      const escapedEvil = `#[cfg(test)] mod t { const X: [char; 2] = ['\\'', '"']; }\npub fn prod() -> i32 { 666 }\n// " ] }\n`;
      expect(hasProductionCodeChange('src/esc.rs', escapedBefore, escapedEvil)).toBe(true);

      // 2. const extern "C" fn inside #[cfg(test)] must NOT swallow following production items
      const externBefore = `pub fn prod() -> i32 { 1 }\nconst END: i32 = 0;\n`;
      const externEvil = `#[cfg(test)] const extern "C" fn helper() {}\npub fn prod() -> i32 { 666 }\nconst END: i32 = 0;\n`;
      expect(hasProductionCodeChange('src/ext.rs', externBefore, externEvil)).toBe(true);

      // 3. #[cfg(test)] inside macro token streams MUST remain semantic
      const macroBefore = `pub const S: &str = stringify!(#[cfg(test)] fn a() { 1 });\n`;
      const macroAfter = `pub const S: &str = stringify!(#[cfg(test)] fn evil() { 666 });\n`;
      expect(hasProductionCodeChange('src/mac.rs', macroBefore, macroAfter)).toBe(true);

      // 4. Preceding outer attribute macro before #[cfg(test)] fails closed
      const attrBefore = `pub fn ok() -> i32 { 1 }\n`;
      const attrAfter = `pub fn ok() -> i32 { 1 }\n#[my_proc_macro]\n#[cfg(test)]\nfn f() {}\n`;
      expect(hasProductionCodeChange('src/attr.rs', attrBefore, attrAfter)).toBe(true);

      // 5. Inner doc comments (//! and /*! */) preceding #[cfg(test)] belong to the enclosing module
      const innerDocBefore = `//! Original crate docs\n#[cfg(test)]\nmod tests {}\npub fn f() {}\n`;
      const innerDocAfter = `//! MODIFIED crate docs\n#[cfg(test)]\nmod tests {}\npub fn f() {}\n`;
      expect(hasProductionCodeChange('src/inner.rs', innerDocBefore, innerDocAfter)).toBe(true);
      const innerBlockBefore = `/*! Original */\n#[cfg(test)]\nmod tests {}\n`;
      const innerBlockAfter = `/*! Modified */\n#[cfg(test)]\nmod tests {}\n`;
      expect(hasProductionCodeChange('src/inner.rs', innerBlockBefore, innerBlockAfter)).toBe(true);

      // 6. Outer attribute macro on `mod` block preserves inner #[cfg(test)] items verbatim
      const attrModBefore = `#[my_proc_macro]\nmod ffi {\n    #[cfg(test)]\n    pub fn f() -> i32 { 1 }\n}\n`;
      const attrModAfter = `#[my_proc_macro]\nmod ffi {\n    #[cfg(test)]\n    pub fn f() -> i32 { 999 }\n}\n`;
      expect(hasProductionCodeChange('src/ffi.rs', attrModBefore, attrModAfter)).toBe(true);

      // 7. Compound operator splitting: `a && b` vs `a & &b` is a real semantic change
      expect(hasProductionCodeChange(
        'src/op.rs',
        'pub fn f(a: bool, b: bool) -> bool { a && b }\n',
        'pub fn f(a: bool, b: bool) -> bool { a & &b }\n',
      )).toBe(true);
    });

    it('strips safe diagnostic lint-suppression attributes across top-level, impl, trait, enum, struct, and mod boundaries (modeling Epoch 1 files)', () => {
      // pressure.rs: impl method + top-level pub(crate) functions
      const pressureBefore = `
pub struct Mem0Global;
impl Mem0Global {
    pub(crate) fn configure(&mut self, limit: usize) -> usize { limit }
}
pub(crate) fn free(ptr: usize) -> usize { ptr }
pub(crate) fn memory_alarm(threshold: i64) -> i64 { threshold }
`;
      const pressureAfter = `
pub struct Mem0Global;
impl Mem0Global {
    #[allow(dead_code, reason = "called in epoch 2")]
    pub(crate) fn configure(&mut self, limit: usize) -> usize { limit }
}
#[allow(dead_code, reason = "called in epoch 2")]
pub(crate) fn free(ptr: usize) -> usize { ptr }
#[expect(dead_code, reason = r#"called in epoch 3"#)]
pub(crate) fn memory_alarm(threshold: i64) -> i64 { threshold }
`;
      expect(hasProductionCodeChange('crates/engine/src/mem/pressure.rs', pressureBefore, pressureAfter)).toBe(false);

      // guards.rs: lifetime-parameterized impl method
      const guardsBefore = `
pub struct MutexGuard<'a>(&'a u8);
impl<'a> MutexGuard<'a> {
    pub(crate) fn try_enter(&self) -> bool { true }
}
`;
      const guardsAfter = `
pub struct MutexGuard<'a>(&'a u8);
impl<'a> MutexGuard<'a> {
    #[allow(dead_code, reason = "used by future pager epoch")]
    pub(crate) fn try_enter(&self) -> bool { true }
}
`;
      expect(hasProductionCodeChange('crates/engine/src/os/guards.rs', guardsBefore, guardsAfter)).toBe(false);

      // registry.rs: #[derive(Clone, Copy)] enum, enum variant, impl const fn + methods, top-level fn
      const registryBefore = `
#[derive(Clone, Copy, std::fmt::Debug, core::cmp::PartialEq)]
pub(crate) enum MutexKind {
    Fast,
    Recursive,
}

pub(crate) enum MutexHandle {
    Static(usize),
    Custom(Box<dyn EngineMutex>),
    StructVariant { inner: i32, },
}

pub struct MutexRegistry;
impl MutexRegistry {
    pub(crate) const fn new() -> Self { Self }
    pub(crate) fn init(&mut self) {}
    pub(crate) fn end(&mut self) {}
}

pub(crate) fn free(_id: usize) {}
`;
      const registryAfter = `
#[derive(Clone, Copy, std::fmt::Debug, core::cmp::PartialEq)]
#[allow(dead_code, reason = "future epoch")]
pub(crate) enum MutexKind {
    Fast,
    Recursive,
}

pub(crate) enum MutexHandle {
    Static(usize),
    #[allow(dead_code, reason = "custom mutex registered in epoch 3")]
    Custom(Box<dyn EngineMutex>),
    StructVariant {
        #[allow(dead_code)]
        inner: i32,
    },
}

pub struct MutexRegistry;
impl MutexRegistry {
    #[allow(dead_code, reason = "init path")]
    pub(crate) const fn new() -> Self { Self }
    #[allow(dead_code, clippy::too_many_arguments,)]
    pub(crate) fn init(&mut self) {}
    #[expect(dead_code)]
    pub(crate) fn end(&mut self) {}
}

#[allow(dead_code, reason = "cleanup")]
pub(crate) fn free(_id: usize) {}
`;
      expect(hasProductionCodeChange('crates/engine/src/os/registry.rs', registryBefore, registryAfter)).toBe(false);

      // counters.rs: pub(super) impl method, crate/mod inner #![allow], trait items, struct fields, safe coexisting compiler attrs
      const countersBefore = `
#[repr(C)]
#[must_use = "counters"]
#[non_exhaustive]
pub struct StatusCounters {
    pub(super) hits: u64,
    pub map: HashMap<String, (u32, [u8; 4])>,
}

impl StatusCounters {
    #[inline(always)]
    #[cold]
    #[track_caller]
    #[deprecated(note = "old")]
    #[doc = "snapshot helper"]
    #[warn(unused_variables)]
    pub(super) fn snapshot(&self) -> u64 { self.hits }
}

pub trait Metrics {
    type Output;
    const ZERO: u64 = 0;
    fn read(&self) -> Self::Output;
    fn reset(&mut self) {}
}

#[cfg(unix)]
pub mod nested {
    pub const LIMIT: usize = 8;
    pub type Alias = u64;
    pub static GLOBAL: u64 = 0;
    pub struct Unit;
    pub struct Tuple(pub i32);
    pub fn helper() -> usize { LIMIT }
}
`;
      const countersAfter = `
#![allow(dead_code)]
#![expect(unused_imports, reason = "scaffolding")]
#[repr(C)]
#[must_use = "counters"]
#[non_exhaustive]
#[allow(dead_code)]
pub struct StatusCounters {
    #[allow(dead_code, reason = "metrics")]
    pub(super) hits: u64,
    #[expect(dead_code)]
    pub map: HashMap<String, (u32, [u8; 4])>,
}

impl StatusCounters {
    #[inline(always)]
    #[cold]
    #[track_caller]
    #[deprecated(note = "old")]
    #[doc = "snapshot helper"]
    #[warn(unused_variables)]
    #[allow(dead_code, reason = "used in diagnostics epoch")]
    pub(super) fn snapshot(&self) -> u64 { self.hits }
}

#[allow(dead_code)]
pub trait Metrics {
    #[allow(dead_code)]
    type Output;
    #[allow(dead_code)]
    const ZERO: u64 = 0;
    #[allow(dead_code)]
    fn read(&self) -> Self::Output;
    #[expect(dead_code)]
    fn reset(&mut self) {}
}

#[cfg(unix)]
#[allow(dead_code)]
pub mod nested {
    #![allow(dead_code, reason = "module")]
    #[allow(dead_code)]
    pub const LIMIT: usize = 8;
    #[allow(dead_code)]
    pub type Alias = u64;
    #[allow(dead_code)]
    pub static GLOBAL: u64 = 0;
    #[allow(dead_code)]
    pub struct Unit;
    #[allow(dead_code)]
    pub struct Tuple(pub i32);
    #[allow(dead_code)]
    pub fn helper() -> usize { LIMIT }
}
`;
      expect(hasProductionCodeChange('crates/engine/src/status/counters.rs', countersBefore, countersAfter)).toBe(false);
    });

    it('fails closed on lint attributes in macros, function bodies, proc-macro/custom-derive items, cfg_attr, malformed args, and real edits', () => {
      // 1. Inside macro invocations
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub const S: &str = stringify!(fn f() {});\n',
        'pub const S: &str = stringify!(#[allow(dead_code)] fn f() {});\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'my_macro! { fn f() {} }\n',
        '#[allow(dead_code)]\nmy_macro! { fn f() {} }\n',
      )).toBe(true);

      // 2. Inside function / method / default trait method bodies
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() { let x = 1; }\n',
        'pub fn f() { #[allow(dead_code)] let x = 1; }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'impl Foo { pub fn f() { let x = 1; } }\n',
        'impl Foo { pub fn f() { #[allow(dead_code)] let x = 1; } }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub trait T { fn f(&self) { let x = 1; } }\n',
        'pub trait T { fn f(&self) { #[allow(dead_code)] let x = 1; } }\n',
      )).toBe(true);

      // 3. Item with unknown / proc-macro outer attribute
      expect(hasProductionCodeChange(
        'src/a.rs',
        '#[my_proc_macro]\npub fn f() {}\n',
        '#[my_proc_macro]\n#[allow(dead_code)]\npub fn f() {}\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        '#[tokio::main]\nasync fn main() {}\n',
        '#[tokio::main]\n#[allow(dead_code)]\nasync fn main() {}\n',
      )).toBe(true);

      // 4. Struct / enum with custom derive (proc-macro derive!)
      expect(hasProductionCodeChange(
        'src/a.rs',
        '#[derive(MyMacro)]\npub struct S { pub x: i32 }\n',
        '#[derive(MyMacro)]\n#[allow(dead_code)]\npub struct S { pub x: i32 }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        '#[derive(Clone, Serialize)]\npub enum E { A }\n',
        '#[derive(Clone, Serialize)]\npub enum E { #[allow(dead_code)] A }\n',
      )).toBe(true);

      // 5. Members inside proc-macro-annotated impl / struct / enum containers
      expect(hasProductionCodeChange(
        'src/a.rs',
        '#[my_proc_macro]\nimpl Foo { pub fn bar() {} }\n',
        '#[my_proc_macro]\nimpl Foo { #[allow(dead_code)] pub fn bar() {} }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        '#[my_proc_macro]\npub struct S { pub x: i32 }\n',
        '#[my_proc_macro]\npub struct S { #[allow(dead_code)] pub x: i32 }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'impl Foo { #[my_proc_macro] pub fn bar() {} }\n',
        'impl Foo { #[my_proc_macro] #[allow(dead_code)] pub fn bar() {} }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub struct S { #[serde(default)] pub x: i32 }\n',
        'pub struct S { #[serde(default)] #[allow(dead_code)] pub x: i32 }\n',
      )).toBe(true);

      // 6. cfg_attr, malformed #[allow(...)] args, inner #![allow] inside impl, and non-strippable warn/deny/forbid
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() {}\n',
        '#[cfg_attr(feature = "a", allow(dead_code))]\npub fn f() {}\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() {}\n',
        '#[allow()]\npub fn f() {}\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() {}\n',
        '#[allow(reason = "no lint name")]\npub fn f() {}\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() {}\n',
        '#[allow(dead_code, unknown = "x")]\npub fn f() {}\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() {}\n',
        '#[allow(dead_code, reason = b"not utf8 str")]\npub fn f() {}\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() {}\n',
        '#[allow(foo(bar))]\npub fn f() {}\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'impl Foo { pub fn f() {} }\n',
        'impl Foo { #![allow(dead_code)] pub fn f() {} }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() {}\n',
        '#[deny(dead_code)]\npub fn f() {}\n',
      )).toBe(true);

      // 7. Real production code edit alongside #[allow(dead_code)] addition MUST be detected
      expect(hasProductionCodeChange(
        'src/a.rs',
        'pub fn f() -> i32 { 1 }\n',
        '#[allow(dead_code, reason = "ok")]\npub fn f() -> i32 { 2 }\n',
      )).toBe(true);
    });

    it('restricts strippable Rust lint names to an explicit benign allowlist (both outer and inner attributes)', () => {
      // Non-allowlisted / soundness / correctness / catch-all / unknown lints MUST fail closed (true)
      const disallowedOuter = [
        '#[allow(unsafe_code)]',
        '#[expect(unsafe_code)]',
        '#[allow(unsafe_op_in_unsafe_fn)]',
        '#[allow(warnings)]',
        '#[allow(unused)]',
        '#[allow(unused_must_use)]',
        '#[allow(improper_ctypes)]',
        '#[allow(improper_ctypes_definitions)]',
        '#[allow(arithmetic_overflow)]',
        '#[allow(unconditional_panic)]',
        '#[allow(unknown_lints)]',
        '#[allow(clippy::all)]',
        '#[allow(clippy::correctness)]',
        '#[allow(clippy::suspicious)]',
        '#[allow(clippy::perf)]',
        '#[allow(clippy::pedantic)]',
        '#[allow(clippy::restriction)]',
        '#[allow(clippy::nursery)]',
        '#[allow(my_custom_lint)]',
        '#[allow(dead_code, unsafe_code)]',
        '#[allow(dead_code, clippy::all, reason = "mixed")]',
      ];
      for (const attr of disallowedOuter) {
        expect(
          hasProductionCodeChange('src/a.rs', 'pub fn f() {}\n', `${attr}\npub fn f() {}\n`),
          attr,
        ).toBe(true);
      }

      const disallowedInner = [
        '#![allow(warnings)]',
        '#![allow(unsafe_code)]',
        '#![expect(unsafe_code)]',
        '#![allow(unused_must_use)]',
        '#![allow(clippy::all)]',
        '#![allow(clippy::correctness)]',
        '#![allow(my_custom_lint)]',
      ];
      for (const attr of disallowedInner) {
        expect(
          hasProductionCodeChange('src/lib.rs', 'pub fn f() {}\n', `${attr}\npub fn f() {}\n`),
          attr,
        ).toBe(true);
      }

      // Allowlisted benign diagnostic/scaffolding lints (with optional reason = "...") return false
      const allowedCases = [
        '#[allow(dead_code, reason = "epoch 2")]\npub fn f() {}\n',
        '#[expect(unused_variables, unused_mut, reason = r#"scaffolding"#)]\npub fn f() {}\n',
        '#[allow(clippy::too_many_arguments, clippy::needless_return)]\npub fn f() {}\n',
        '#![allow(dead_code, unused_imports, reason = "scaffolding")]\npub fn f() {}\n',
      ];
      for (const after of allowedCases) {
        expect(
          hasProductionCodeChange('src/a.rs', 'pub fn f() {}\n', after),
          after,
        ).toBe(false);
      }
    });

    it('fails closed on weak-keyword union! macro invocations while still handling genuine union items', () => {
      expect(hasProductionCodeChange(
        'src/u.rs',
        'union!(foo);\n',
        '#[allow(dead_code)]\nunion!(foo);\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/u.rs',
        'union! { a: i32 }\n',
        '#[allow(dead_code)]\nunion! { #[allow(dead_code)] a: i32 }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/u.rs',
        'union! { a: i32 }\n',
        'union! { #[allow(dead_code)] a: i32 }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'src/u.rs',
        'pub union MyUnion { pub a: i32, pub b: f32 }\n',
        '#[allow(dead_code)]\npub union MyUnion { #[allow(dead_code)] pub a: i32, pub b: f32 }\n',
      )).toBe(false);
    });
  });

  describe('brace-delimited and fail-closed file classification', () => {
    it('allows horizontal whitespace diffs in TypeScript/Go but catches ASI newlines, regex whitespace, C preprocessor macros, token, and directive edits', () => {
      expect(hasProductionCodeChange('src/a.ts', 'export const x=1;\n', 'export const x = 1;\n')).toBe(false);
      expect(hasProductionCodeChange('src/a.ts', 'export const x = 1;\n', 'export const x = 2;\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.ts', 'export const x = 1;\n', '// @ts-expect-error\nexport const x = 1;\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.ts', 'export function f() { return 1; }\n', 'export function f() {\n  return\n  1;\n}\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.ts', 'export const re = /foo   bar/;\n', 'export const re = /foo bar/;\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.c', '#define FOO 1\nint x = 2;\n', '#define FOO 1 int x = 2;\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.h', '#define FOO(x) ((x) + 1)\n', '#define FOO (x) ((x) + 1)\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.go', 'package p\nfunc f(){return}\n', 'package p\nfunc f() { return }\n')).toBe(false);
      expect(hasProductionCodeChange('src/a.go', 'package p\nfunc f() int { return 1 }\n', 'package p\nfunc f() int {\n\treturn\n\t1\n}\n')).toBe(true);
    });

    it('fails closed on Java text blocks, C++ raw strings and digit separators, and C# verbatim/raw strings', () => {
      expect(hasProductionCodeChange(
        'A.java',
        'class A { String s = """\n  prefix "hello   world" suffix\n  """; }\n',
        'class A { String s = """\n  prefix "hello world" suffix\n  """; }\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'a.cpp',
        'const char* s = R"(prefix "hello   world" suffix)";\n',
        'const char* s = R"(prefix "hello world" suffix)";\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'A.cs',
        'var a = @"C:\\";\nvar b = "hello   world";\n// "\n',
        'var a = @"C:\\";\nvar b = "hello world";\n// "\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'A.cs',
        'var s = """\n  prefix "hello   world" suffix\n  """;\n',
        'var s = """\n  prefix "hello world" suffix\n  """;\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'a.cpp',
        'int x = 1\'000;\nconst char* a = "don\'t";\nconst char* b = "hello   world";\n// "\n',
        'int x = 1\'000;\nconst char* a = "don\'t";\nconst char* b = "hello world";\n// "\n',
      )).toBe(true);
      expect(hasProductionCodeChange(
        'a.c',
        'int f() {\n  // comment \\\n  return 1;\n  return 2;\n}\n',
        'int f() {\n  // comment \\ \n  return 1;\n  return 2;\n}\n',
      )).toBe(true);
    });

    it('distinguishes dedicated test paths from unowned production files', () => {
      expect(isDedicatedTestPath('crates/core/tests/unit_tests.rs')).toBe(true);
      expect(isDedicatedTestPath('crates/engine/tests/epoch_1_contracts.rs')).toBe(true);
      expect(isDedicatedTestPath('tests/integration.rs')).toBe(true);
      expect(isDedicatedTestPath('src/foo_test.go')).toBe(true);
      expect(isDedicatedTestPath('src/foo.test.ts')).toBe(true);
      expect(isDedicatedTestPath('src/__tests__/bar.ts')).toBe(true);
      expect(isDedicatedTestPath('src/lib.rs')).toBe(false);
      expect(isDedicatedTestPath('crates/engine/src/helper.rs')).toBe(false);
      // Rust compiles .rs files under src/ into production code, so NEVER classify them as dedicated test paths
      expect(isDedicatedTestPath('crates/engine/src/tests/helper.rs')).toBe(false);
      expect(isDedicatedTestPath('crates/engine/src/foo_test.rs')).toBe(false);
      expect(isDedicatedTestPath('src/tests/helper.rs')).toBe(false);
      expect(isDedicatedTestPath('src/foo_test.rs')).toBe(false);
      expect(isDedicatedTestPath('Cargo.toml')).toBe(false);
    });

    it('handles nested Rust modules, doc/block comments, raw/byte/C strings, escapes, lifetimes, ranges, and fails closed on unterminated literals', () => {
      const before = `
#![allow(dead_code)]
/** outer block doc */
/* outer /* nested */ comment */
pub mod external;
pub mod inner {
    pub fn r#type<'a>(s: &'a str) -> (usize, &[u8], &core::ffi::CStr, char, char, char) {
        let _ = 0..10;
        let _ = (-1i32).abs();
        (s.len(), b"hi\\n", c"ok", '\\x7f', '\\u{1F600}', 'z')
    }
}
`;
      const afterFormattedWithTest = `
#![allow(dead_code)]
/** outer block doc */
pub mod external;
pub mod inner {
    #[cfg(test)]
    pub(crate) fn helper() {}

    pub fn r#type<'a>(s: &'a str) -> (usize, &[u8], &core::ffi::CStr, char, char, char) {
        let _ = 0..10;
        let _ = (-1i32).abs();
        (s.len(), b"hi\\n", c"ok", '\\x7f', '\\u{1F600}', 'z')
    }
}
`;
      expect(hasProductionCodeChange('src/complex.rs', before, afterFormattedWithTest)).toBe(false);
      // Unterminated block comment / raw string / string / char literal fail closed
      expect(hasProductionCodeChange('src/bad.rs', 'pub fn a() {}', '/* unterminated')).toBe(true);
      expect(hasProductionCodeChange('src/bad.rs', 'pub fn a() {}', 'pub const S: &str = r#"unterminated;')).toBe(true);
      expect(hasProductionCodeChange('src/bad.rs', 'pub fn a() {}', 'pub const S: &str = "unterminated;')).toBe(true);
      expect(hasProductionCodeChange('src/bad.rs', 'pub fn a() {}', "pub const B: u8 = b'\\x7;")).toBe(true);
      expect(hasProductionCodeChange('src/bad.rs', 'pub fn a() {}', "pub const C: char = '\\u{1234;")).toBe(true);
    });

    it('handles Java formatting diffs, block comments, and fails closed on JS template interpolations or unclosed strings/comments', () => {
      expect(hasProductionCodeChange('A.java', 'class A{/* c */int x=1+2;}', 'class A {\n  /* c */\n  int x = 1 + 2;\n}\n')).toBe(false);
      expect(hasProductionCodeChange('a.ts', 'export const s = `hi ${1 + 2}`;', 'export const s = `hi ${1+2}`;')).toBe(true);
      expect(hasProductionCodeChange('a.ts', 'export const x = 1;', '/* unclosed')).toBe(true);
      expect(hasProductionCodeChange('a.ts', 'export const x = 1;', 'export const s = "unclosed')).toBe(true);
    });

    it('filterSemanticChangedPaths filters Rust #[cfg(test)]-only edits and fails closed on invalid UTF-8 blobs and new files', async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'aamf-prod-diff-')));
      try {
        const repoDir = join(root, 'target');
        const stateDir = join(root, 'state');
        await mkdir(stateDir, { recursive: true });
        const nativeGit = await NativeGitRun.open({
          targetRoot: repoDir,
          stateDir,
          projectName: 'prod-diff-test',
          authorName: 'Test',
          authorEmail: 'test@local.invalid',
          autoInit: true,
        }, false);
        const targetDir = nativeGit.controlDir;
        const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root), undefined, nativeGit);
        const verified = await nativeGit.verified();
        await mgr.materializeTreeToDirectory(verified.tree, targetDir, verified.commit);
        await mkdir(join(targetDir, 'src'), { recursive: true });
        await writeFile(join(targetDir, 'src', 'a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
        await writeFile(join(targetDir, 'src', 'b.rs'), 'pub fn b() -> i32 { 2 }\n', 'utf8');
        await writeFile(join(targetDir, 'src', 'raw.c'), Buffer.from([0x22, 0xe9, 0x22, 0x0a]));

        const t1 = await mgr.captureSnapshotTree();

        // a.rs: #[cfg(test)] only (non-semantic)
        await writeFile(
          join(targetDir, 'src', 'a.rs'),
          'pub fn a() -> i32 { 1 }\n#[cfg(test)]\nmod tests { #[test] fn t() { assert_eq!(super::a(), 1); } }\n',
          'utf8',
        );
        // b.rs: real production edit (semantic)
        await writeFile(join(targetDir, 'src', 'b.rs'), 'pub fn b() -> i32 { 99 }\n', 'utf8');
        // raw.c: invalid UTF-8 byte modified without NUL (must fail closed!)
        await writeFile(join(targetDir, 'src', 'raw.c'), Buffer.from([0x22, 0xe8, 0x22, 0x0a]));
        // new.rs: newly added file (must fail closed!)
        await writeFile(join(targetDir, 'src', 'new.rs'), 'pub fn n() {}\n', 'utf8');

        const t2 = await mgr.captureSnapshotTree();
        const changed = (await mgr.diffTrees(t1, t2)).allChanged;
        const semantic = await filterSemanticChangedPaths(t1, t2, changed, mgr);
        expect(semantic.sort()).toEqual(['src/b.rs', 'src/new.rs', 'src/raw.c']);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('fails closed on Python, manifests, additions, and deletions', () => {
      expect(hasProductionCodeChange('src/a.py', 'def f():\n    return 1\n', 'def f():\n  return 1\n')).toBe(true);
      expect(hasProductionCodeChange('Cargo.toml', '[package]\nname="a"\n', '[package]\nname = "a"\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.rs', undefined, 'pub fn a() {}\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.rs', 'pub fn a() {}\n', undefined)).toBe(true);
    });
  });
});
