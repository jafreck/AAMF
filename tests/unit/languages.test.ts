import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import { builtins, checkCapabilities, isIgnoredPath, isLockfile, language, resolveCommands } from '../../src/languages/index.ts';

describe('unified LanguageAdapter registry', () => {
  it('supports every built-in language without requiring test reporters', () => {
    for (const adapter of builtins) {
      const spec = parseConfig({
        name: `test-${adapter.id}`,
        source: { path: './src', languages: ['typescript'] },
        target: { path: './out', language: adapter.id },
      }, '/workspace');
      expect(() => checkCapabilities(spec)).not.toThrow();
      const commands = resolveCommands(spec);
      expect(commands.build?.workspace).toBeTruthy();
      expect(commands.test?.workspace).toBeTruthy();
    }
  });

  it('uses stable Rust toolchain commands instead of nightly JSON hacks', () => {
    const spec = parseConfig({
      name: 'rust-port',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
    }, '/workspace');
    const commands = resolveCommands(spec);
    expect(commands.test?.workspace).toBe('cargo test --workspace');
    expect(commands.test?.unit).toBe('cargo test -p {unit}');
    expect(commands.test?.workspace).not.toContain('+nightly');
  });

  it('allows opting out of individual capabilities with false', () => {
    const spec = parseConfig({
      name: 'opt-out',
      source: { path: './src', languages: ['c'] },
      target: {
        path: './out',
        language: 'rust',
        commands: { lint: false, format: false },
      },
    }, '/workspace');
    const commands = resolveCommands(spec);
    expect(commands.lint).toBeUndefined();
    expect(commands.format).toBeUndefined();
    expect(commands.build?.workspace).toBe('cargo build --workspace');
  });

  it('supports defining a brand new custom language via config', () => {
    const spec = parseConfig({
      name: 'ocaml-port',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'ocaml' },
      languages: {
        ocaml: {
          extensions: ['.ml', '.mli'],
          ignorePatterns: ['_build/'],
          build: 'dune build',
          test: 'dune runtest',
        },
      },
    }, '/workspace');
    const adapter = language(spec, 'ocaml');
    expect(adapter.extensions).toEqual(['.ml', '.mli']);
    expect(isIgnoredPath(adapter, '_build/default/main.exe')).toBe(true);
    expect(resolveCommands(spec).test?.workspace).toBe('dune runtest');
  });

  it('identifies lockfiles cleanly', () => {
    const spec = parseConfig({
      name: 'shared-check',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
    }, '/workspace');
    const adapter = language(spec, 'rust');
    expect(isLockfile(adapter, 'Cargo.lock')).toBe(true);
    expect(isLockfile(adapter, 'src/lib.rs')).toBe(false);
  });
});
