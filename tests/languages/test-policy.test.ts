import { describe, expect, it } from 'vitest';
import {
  buildRustScopedTestCommand,
  buildRustSerialTestCommand,
  resolveTargetLanguagePack,
} from '../../src/languages/index.js';

describe('Language Pack test policy', () => {
  describe('buildRustSerialTestCommand', () => {
    it('appends -- --test-threads=1 when no -- separator is present', () => {
      expect(buildRustSerialTestCommand('cargo test -p clr-gc')).toBe(
        'cargo test -p clr-gc -- --test-threads=1',
      );
      expect(buildRustSerialTestCommand('cargo test -p clr-gc --offline')).toBe(
        'cargo test -p clr-gc --offline -- --test-threads=1',
      );
      expect(
        buildRustSerialTestCommand('RUST_BACKTRACE=1 /usr/local/bin/cargo +nightly test -p clr-gc'),
      ).toBe('RUST_BACKTRACE=1 /usr/local/bin/cargo +nightly test -p clr-gc -- --test-threads=1');
    });

    it('appends --test-threads=1 after existing -- separator', () => {
      expect(buildRustSerialTestCommand('cargo test -p clr-gc -- --nocapture')).toBe(
        'cargo test -p clr-gc -- --nocapture --test-threads=1',
      );
    });

    it('returns undefined when --test-threads is already specified', () => {
      expect(buildRustSerialTestCommand('cargo test -p clr-gc -- --test-threads=1')).toBeUndefined();
      expect(buildRustSerialTestCommand('cargo test -p clr-gc -- --test-threads 2')).toBeUndefined();
      expect(buildRustSerialTestCommand('cargo test -p clr-gc -- --nocapture --test-threads=4')).toBeUndefined();
    });

    it('fails safely on non-cargo-test commands and compound shell expressions', () => {
      const rejected = [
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
      ];
      for (const cmd of rejected) {
        expect(buildRustSerialTestCommand(cmd), `command: ${cmd}`).toBeUndefined();
      }
    });
  });

  describe('buildRustScopedTestCommand', () => {
    it('scopes cargo test to owned Rust module paths under <unitTargetPath>/src/', () => {
      expect(
        buildRustScopedTestCommand(
          'cargo test -p clr-gc --offline',
          ['crates/clr-gc/src/heap/plan_relocate_compact.rs'],
          'crates/clr-gc',
        ),
      ).toBe('cargo test -p clr-gc --offline --lib -- heap::plan_relocate_compact::');

      expect(
        buildRustScopedTestCommand(
          'cargo test -p clr-gc',
          ['crates/clr-gc/src/a.rs', 'crates/clr-gc/src/heap/mod.rs', 'crates/clr-gc/src/a.rs'],
          'crates/clr-gc',
        ),
      ).toBe('cargo test -p clr-gc --lib -- a:: heap::');
    });

    it('inserts --lib before existing -- and preserves existing target selection flags', () => {
      expect(
        buildRustScopedTestCommand(
          'cargo test -p clr-gc -- --nocapture',
          ['crates/clr-gc/src/a.rs'],
          'crates/clr-gc',
        ),
      ).toBe('cargo test -p clr-gc --lib -- --nocapture a::');

      expect(
        buildRustScopedTestCommand(
          'cargo test -p clr-gc --lib',
          ['crates/clr-gc/src/a.rs'],
          'crates/clr-gc',
        ),
      ).toBe('cargo test -p clr-gc --lib -- a::');

      expect(
        buildRustScopedTestCommand(
          'cargo test -p clr-gc --tests',
          ['crates/clr-gc/src/a.rs'],
          'crates/clr-gc',
        ),
      ).toBe('cargo test -p clr-gc --tests -- a::');
    });

    it('returns undefined conservatively for crate roots, directories, non-.rs files, or paths outside src/', () => {
      expect(buildRustScopedTestCommand('cargo test -p clr-gc', [], 'crates/clr-gc')).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/clr-gc/src/lib.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/clr-gc/src/main.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/clr-gc/src/mod.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/clr-gc/src/heap'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/clr-gc/src/heap/'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/clr-gc/tests/integration.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/other/src/a.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc', ['crates/clr-gc/src/bad-name.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('pytest tests/', ['crates/clr-gc/src/a.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
      expect(
        buildRustScopedTestCommand('cargo test -p clr-gc && echo ok', ['crates/clr-gc/src/a.rs'], 'crates/clr-gc'),
      ).toBeUndefined();
    });
  });

  describe('registry dispatch across language packs', () => {
    it('wires Rust test-policy hooks and leaves non-Rust packs undefined', () => {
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
});
