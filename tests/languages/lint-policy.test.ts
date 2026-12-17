import { describe, expect, it } from 'vitest';
import {
  relaxDeadCodeLintCommand,
  relaxRustDeadCodeLintCommand,
  resolveTargetLanguagePack,
  scopeRustUnitLintCommand,
  scopeUnitLintCommand,
} from '../../src/languages/index.js';

describe('Language Pack lint policy', () => {
  describe('relaxRustDeadCodeLintCommand', () => {
    it('appends -A dead_code after -- for cargo clippy commands', () => {
      expect(
        relaxRustDeadCodeLintCommand('cargo clippy --workspace --all-targets -- -D warnings'),
      ).toBe('cargo clippy --workspace --all-targets -- -D warnings -A dead_code');

      expect(
        relaxRustDeadCodeLintCommand('RUSTFLAGS="-D warnings" cargo +nightly clippy --workspace -- -D warnings'),
      ).toBe('RUSTFLAGS="-D warnings" cargo +nightly clippy --workspace -- -D warnings -A dead_code');

      expect(
        relaxRustDeadCodeLintCommand('/usr/local/bin/cargo clippy --workspace --'),
      ).toBe('/usr/local/bin/cargo clippy --workspace -- -A dead_code');
    });

    it('appends -- -A dead_code when no -- separator is present', () => {
      expect(
        relaxRustDeadCodeLintCommand('cargo clippy --workspace --all-targets'),
      ).toBe('cargo clippy --workspace --all-targets -- -A dead_code');
    });

    it('returns undefined when dead_code is already allowed or forbidden', () => {
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -D warnings -A dead_code')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -Adead_code')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -A=dead-code')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- --allow dead_code')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- --allow=rust::dead_code')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -A unused')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -A warnings')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -F dead_code')).toBeUndefined();
      expect(relaxRustDeadCodeLintCommand('cargo clippy --workspace -- --forbid=warnings')).toBeUndefined();
    });

    it('re-relaxes when dead_code is re-denied after an earlier allow flag', () => {
      expect(
        relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -A dead_code -D dead_code'),
      ).toBe('cargo clippy --workspace -- -A dead_code -D dead_code -A dead_code');
      expect(
        relaxRustDeadCodeLintCommand('cargo clippy --workspace -- --allow=dead_code --warn dead_code'),
      ).toBe('cargo clippy --workspace -- --allow=dead_code --warn dead_code -A dead_code');
      expect(
        relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -A warnings -D warnings'),
      ).toBe('cargo clippy --workspace -- -A warnings -D warnings -A dead_code');
      expect(
        relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -A warnings -W warnings'),
      ).toBe('cargo clippy --workspace -- -A warnings -W warnings -A dead_code');
      expect(
        relaxRustDeadCodeLintCommand('cargo clippy --workspace -- -A dead_code -D warnings'),
      ).toBeUndefined();
    });

    it('fails safely on compound shell expressions, comments, redirections, substitutions, and non-clippy commands', () => {
      const rejected = [
        '',
        '   ',
        'cargo test --workspace',
        'npm run lint',
        'cargo clippy --workspace -- -D warnings && cargo fmt --check',
        'cargo clippy --workspace -- -D warnings || true',
        'cargo clippy --workspace -- -D warnings; echo done',
        'cargo clippy --workspace -- -D warnings | tee lint.log',
        'cargo clippy --workspace -- -D warnings # trailing comment',
        'cargo clippy --workspace -- -D warnings # -A dead_code',
        'cargo clippy --workspace $(echo --all-targets)',
        'cargo clippy --workspace `echo --all-targets`',
        'cargo clippy --workspace > lint.log',
        'cargo clippy --workspace\necho hi',
        'cargo clippy --workspace -- -D "unterminated',
        'cargo clippy --workspace -- -D warnings \\',
      ];
      for (const cmd of rejected) {
        expect(relaxRustDeadCodeLintCommand(cmd), `command: ${cmd}`).toBeUndefined();
      }
    });
  });

  describe('scopeRustUnitLintCommand', () => {
    it('replaces --workspace with -p <packageName> while preserving strict lint flags', () => {
      expect(
        scopeRustUnitLintCommand('cargo clippy --workspace --all-targets -- -D warnings', 'sqlite-core'),
      ).toBe('cargo clippy -p sqlite-core --all-targets -- -D warnings');

      expect(
        scopeRustUnitLintCommand('RUSTFLAGS="-C debuginfo=0" cargo +stable clippy --workspace -- -D warnings', 'core_pkg'),
      ).toBe('RUSTFLAGS="-C debuginfo=0" cargo +stable clippy -p core_pkg -- -D warnings');

      expect(
        scopeRustUnitLintCommand("cargo clippy --manifest-path 'Cargo.toml' --workspace --all-targets", 'my-crate'),
      ).toBe("cargo clippy --manifest-path 'Cargo.toml' -p my-crate --all-targets");
      for (const selector of ['-p core', '-pcore', '--package core', '--package=core']) {
        const cmd = `cargo clippy ${selector} -- -D warnings`;
        expect(scopeRustUnitLintCommand(cmd, 'core')).toBe(cmd);
        expect(scopeRustUnitLintCommand(cmd, 'other')).toBeUndefined();
      }
      expect(scopeRustUnitLintCommand('cargo clippy -p core -p core', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy -p core --all', 'core')).toBeUndefined();
    });

    it('rejects unsafe package names and non-workspace or conflicting commands', () => {
      const cmd = 'cargo clippy --workspace --all-targets -- -D warnings';
      expect(scopeRustUnitLintCommand(cmd, '')).toBeUndefined();
      expect(scopeRustUnitLintCommand(cmd, '; rm -rf /')).toBeUndefined();
      expect(scopeRustUnitLintCommand(cmd, '-bad-flag')).toBeUndefined();
      expect(scopeRustUnitLintCommand(cmd, '../escape')).toBeUndefined();
      expect(scopeRustUnitLintCommand(cmd, 'two words')).toBeUndefined();
      expect(scopeRustUnitLintCommand(cmd, '$(whoami)')).toBeUndefined();

      expect(scopeRustUnitLintCommand('cargo clippy --all-targets -- -D warnings', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy -p other --workspace -- -D warnings', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy --package=other --workspace', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy --workspace --exclude other', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy --workspace --workspace', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy --all -- -D warnings', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy --workspace && echo ok', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo clippy --all-targets # --workspace', 'core')).toBeUndefined();
      expect(scopeRustUnitLintCommand('cargo test --workspace', 'core')).toBeUndefined();
    });
  });

  describe('registry dispatch across language packs', () => {
    it('wires Rust pack hooks and passes through undefined for packs without lint-policy hooks', () => {
      const rustPack = resolveTargetLanguagePack('rs');
      expect(rustPack.relaxDeadCodeLintCommand).toBe(relaxRustDeadCodeLintCommand);
      expect(rustPack.scopeUnitLintCommand).toBe(scopeRustUnitLintCommand);

      expect(
        relaxDeadCodeLintCommand('rust', 'cargo clippy --workspace -- -D warnings'),
      ).toBe('cargo clippy --workspace -- -D warnings -A dead_code');
      expect(
        scopeUnitLintCommand('rust', 'cargo clippy --workspace -- -D warnings', 'sqlite-core'),
      ).toBe('cargo clippy -p sqlite-core -- -D warnings');

      for (const lang of ['typescript', 'python', 'go', 'csharp']) {
        expect(relaxDeadCodeLintCommand(lang, 'cargo clippy --workspace -- -D warnings')).toBeUndefined();
        expect(scopeUnitLintCommand(lang, 'cargo clippy --workspace -- -D warnings', 'pkg')).toBeUndefined();
      }
    });
  });
});
