import { describe, expect, it } from 'vitest';
import {
  buildRustScopedTestCommand,
  hasPassingAuthoredRustTest,
  buildRustSerialTestCommand,
  resolveTargetLanguagePack,
} from '../../src/languages/index.js';

describe('Language Pack test policy', () => {
  describe('buildRustSerialTestCommand', () => {
    it.each([
      ['cargo test -p clr-gc', 'cargo test -p clr-gc -- --test-threads=1'],
      ['cargo test -p clr-gc --offline', 'cargo test -p clr-gc --offline -- --test-threads=1'],
      [
        'RUST_BACKTRACE=1 /usr/local/bin/cargo +nightly test -p clr-gc',
        'RUST_BACKTRACE=1 /usr/local/bin/cargo +nightly test -p clr-gc -- --test-threads=1',
      ],
      ['cargo test -p clr-gc -- --nocapture', 'cargo test -p clr-gc -- --nocapture --test-threads=1'],
    ])('rewrites %s', (input, expected) => {
      expect(buildRustSerialTestCommand(input)).toBe(expected);
    });

    it.each([
      'cargo test -p clr-gc -- --test-threads=1',
      'cargo test -p clr-gc -- --test-threads 2',
      'cargo test -p clr-gc -- --nocapture --test-threads=4',
      'RUST_TEST_THREADS=1 cargo test -p clr-gc',
      '',
      '   ',
      'cargo build -p clr-gc',
      'cargo clippy -p clr-gc',
      'pytest tests/',
      'cargo test -p clr-gc && echo done',
      'cargo test -p clr-gc || true',
      'cargo test -p clr-gc; echo done',
      'cargo test -p clr-gc | tee test.log',
      'cargo test -p clr-gc # comment',
      'cargo test $(echo -p clr-gc)',
      'cargo test -p clr-gc > out.log',
    ])('fails closed on %j', (cmd) => {
      expect(buildRustSerialTestCommand(cmd)).toBeUndefined();
    });
  });

  it('only credits a passing Rust test with a matching authored declaration and qualified module', () => {
    const path = 'crates/core/src/a/b.rs';
    const content = '#[cfg(test)] mod tests { #[test] fn exact() {} }\n';
    const patch = `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+${content}`;
    const matches = (names: readonly string[], files = [{ path, content }], diff = patch) =>
      hasPassingAuthoredRustTest(diff, files, 'crates/core', names);
    expect(matches(['a::b::tests::exact'])).toBe(true);
    expect(matches(['a::b::exact'])).toBe(false);
    expect(matches(['a::bb::tests::exact', 'a::b::tests::another', 'a::b::tests::exactly'])).toBe(false);
    expect(matches(['a::b::tests::exact'], [{ path: 'crates/core/src/other.rs', content }])).toBe(false);
    expect(matches(['a::b::tests::exact'], undefined, patch.replace('+#[cfg', ' #[cfg'))).toBe(false);
  });

  it('does not attribute an existing nested Rust test to a new same-named test', () => {
    const path = 'src/a.rs';
    const existing = '#[cfg(test)] mod tests { #[test] fn same() {} }';
    const added = ['#[ignore]', '#[test]', 'fn same() {}'];
    const content = [existing, ...added].join('\n');
    const diff = `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -1 +1,4 @@\n ${existing}\n+${added.join('\n+')}\n`;
    expect(hasPassingAuthoredRustTest(diff, [{ path, content }], '.', ['a::tests::same'])).toBe(false);
  });

  it('uses the complete postimage to resolve nested tests beyond the first diff hunk', () => {
    const path = 'src/a.rs';
    const content = '#[cfg(test)]\nmod nested {\n    // Existing content\n    #[test]\n    fn added() {}\n}\n';
    const diff = `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -3 +3,3 @@\n     // Existing content\n+    #[test]\n+    fn added() {}\n`;
    expect(hasPassingAuthoredRustTest(diff, [{ path, content }], '.', ['a::added'])).toBe(false);
    expect(hasPassingAuthoredRustTest(diff, [{ path, content }], '.', ['a::nested::added'])).toBe(true);
  });

  it.each([false, true])('rejects cfg-alternate declarations with the same libtest ID (authored first: %s)', authoredFirst => {
    const path = 'src/a.rs';
    const existing = ['#[cfg(not(feature = "new"))]', '#[test]', 'pub(crate) fn same() {}'];
    const authored = ['#[cfg(feature = "new")]', '#[test]', 'fn same() { panic!("did not run"); }'];
    const content = (authoredFirst ? [...authored, ...existing] : [...existing, ...authored]).join('\n');
    const oldLines = existing.map(line => ` ${line}`);
    const newLines = authored.map(line => `+${line}`);
    const diff = `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -1,3 +1,6 @@\n`
      + (authoredFirst ? [...newLines, ...oldLines] : [...oldLines, ...newLines]).join('\n');
    expect(hasPassingAuthoredRustTest(diff, [{ path, content }], '.', ['a::same'])).toBe(false);
  });

  describe('buildRustScopedTestCommand', () => {
    it.each([
      [
        'cargo test -p clr-gc --offline',
        ['crates/clr-gc/src/heap/plan_relocate_compact.rs'],
        'crates/clr-gc',
        'cargo test -p clr-gc --offline --lib -- heap::plan_relocate_compact::',
      ],
      [
        'cargo test -p clr-gc',
        ['crates/clr-gc/src/a.rs', 'crates/clr-gc/src/heap/mod.rs', 'crates/clr-gc/src/a.rs'],
        'crates/clr-gc',
        'cargo test -p clr-gc --lib -- a:: heap::',
      ],
      [
        'cargo test -p clr-gc',
        ['./crates\\clr-gc\\src\\heap\\plan.rs'],
        './crates/clr-gc/',
        'cargo test -p clr-gc --lib -- heap::plan::',
      ],
      ['cargo test', ['src/a.rs'], '.', 'cargo test --lib -- a::'],
      [
        'cargo test -p clr-gc -- --nocapture',
        ['crates/clr-gc/src/a.rs'],
        'crates/clr-gc',
        'cargo test -p clr-gc --lib -- --nocapture a::',
      ],
      ['cargo test -p clr-gc --lib', ['crates/clr-gc/src/a.rs'], 'crates/clr-gc', 'cargo test -p clr-gc --lib -- a::'],
      ['cargo test -p clr-gc --tests', ['crates/clr-gc/src/a.rs'], 'crates/clr-gc', 'cargo test -p clr-gc --tests -- a::'],
      [
        'cargo test -p clr-gc --all-targets',
        ['crates/clr-gc/src/a.rs'],
        'crates/clr-gc',
        'cargo test -p clr-gc --all-targets -- a::',
      ],
    ])('scopes %s for %j', (cmd, paths, unitPath, expected) => {
      expect(buildRustScopedTestCommand(cmd, paths, unitPath)).toBe(expected);
    });

    it.each([
      ['cargo test -p clr-gc', []],
      ['cargo test -p clr-gc', ['crates/clr-gc/src/lib.rs']],
      ['cargo test -p clr-gc', ['crates/clr-gc/src/main.rs']],
      ['cargo test -p clr-gc', ['crates/clr-gc/src/mod.rs']],
      ['cargo test -p clr-gc', ['crates/clr-gc/src/heap']],
      ['cargo test -p clr-gc', ['crates/clr-gc/src/heap/']],
      ['cargo test -p clr-gc', ['crates/clr-gc/tests/integration.rs']],
      ['cargo test -p clr-gc', ['crates/other/src/a.rs']],
      ['cargo test -p clr-gc', ['crates/clr-gc/src/bad-name.rs']],
      ['cargo test -p clr-gc', ['crates/clr-gc/src/bin/tool.rs']],
      ...['crate', 'self', 'Self', 'super'].map((kw): [string, string[]] => [
        'cargo test -p clr-gc',
        [`crates/clr-gc/src/${kw}.rs`],
      ]),
      ...[
        'cargo test -p clr-gc --doc',
        'cargo test -p clr-gc --bins',
        'cargo test -p clr-gc --bin tool',
        'cargo test -p clr-gc --bin=tool',
        'cargo test -p clr-gc --test integration',
        'cargo test -p clr-gc --test=integration',
        'cargo test -p clr-gc --examples',
        'cargo test -p clr-gc --example=demo',
        'cargo test -p clr-gc --benches',
        'cargo test -p clr-gc --bench=perf',
        'cargo test -p clr-gc -- --exact',
        'cargo test -p clr-gc -- --list',
        'pytest tests/',
        'cargo test -p clr-gc && echo ok',
      ].map((cmd): [string, string[]] => [cmd, ['crates/clr-gc/src/a.rs']]),
    ])('fails closed for (%s, %j)', (cmd, paths) => {
      expect(buildRustScopedTestCommand(cmd, paths, 'crates/clr-gc')).toBeUndefined();
    });
  });

  it('wires Rust test-policy hooks in registry and leaves non-Rust packs undefined', () => {
    const rustPack = resolveTargetLanguagePack('rs');
    expect(rustPack.buildSerialTestCommand).toBe(buildRustSerialTestCommand);
    expect(rustPack.buildScopedTestCommand).toBe(buildRustScopedTestCommand);

    for (const lang of ['typescript', 'python', 'go', 'csharp']) {
      const pack = resolveTargetLanguagePack(lang);
      expect(pack.buildSerialTestCommand).toBeUndefined();
      expect(pack.buildScopedTestCommand).toBeUndefined();
    }
  });
});
