import { describe, expect, it } from 'vitest';
import { hasProductionCodeChange, isDedicatedTestPath } from '../../src/core/production-diff.js';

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
      expect(isDedicatedTestPath('tests/integration.rs')).toBe(true);
      expect(isDedicatedTestPath('src/foo_test.go')).toBe(true);
      expect(isDedicatedTestPath('src/foo.test.ts')).toBe(true);
      expect(isDedicatedTestPath('src/__tests__/bar.ts')).toBe(true);
      expect(isDedicatedTestPath('src/lib.rs')).toBe(false);
      expect(isDedicatedTestPath('crates/engine/src/helper.rs')).toBe(false);
      expect(isDedicatedTestPath('Cargo.toml')).toBe(false);
    });

    it('fails closed on Python, manifests, additions, and deletions', () => {
      expect(hasProductionCodeChange('src/a.py', 'def f():\n    return 1\n', 'def f():\n  return 1\n')).toBe(true);
      expect(hasProductionCodeChange('Cargo.toml', '[package]\nname="a"\n', '[package]\nname = "a"\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.rs', undefined, 'pub fn a() {}\n')).toBe(true);
      expect(hasProductionCodeChange('src/a.rs', 'pub fn a() {}\n', undefined)).toBe(true);
    });
  });
});
