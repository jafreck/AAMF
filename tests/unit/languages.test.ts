import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import {
  builtins,
  checkCapabilities,
  checkDependencyPolicy,
  isIgnoredPath,
  isLockfile,
  language,
  resolveCommands,
} from '../../src/languages/index.ts';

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

  it('does not inherit built-in unit or format.check commands when overridden with a string', () => {
    const spec = parseConfig({
      name: 'override-check',
      source: { path: './src', languages: ['c'] },
      target: {
        path: './out',
        language: 'rust',
        commands: {
          build: 'cargo build',
          test: 'cargo nextest run',
          format: 'rustfmt --edition 2024',
        },
      },
    }, '/workspace');
    const commands = resolveCommands(spec);
    expect(commands.build).toEqual({ workspace: 'cargo build', unit: undefined });
    expect(commands.test).toEqual({ workspace: 'cargo nextest run', unit: undefined });
    expect(commands.format).toEqual({ fix: 'rustfmt --edition 2024', check: undefined });
  });

  it('allows Cargo workspace-local crates and ignores pip flag lines in requirements.txt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-lang-deps-'));
    try {
      await mkdir(join(root, 'crates/core'), { recursive: true });
      await mkdir(join(root, 'crates/app'), { recursive: true });
      await writeFile(
        join(root, 'Cargo.toml'),
        '[workspace]\nmembers = ["crates/core", "crates/app"]\n[workspace.dependencies]\ncore = { path = "crates/core" }\n',
      );
      await writeFile(join(root, 'crates/core/Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n');
      await writeFile(
        join(root, 'crates/app/Cargo.toml'),
        '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\ncore = { workspace = true }\n',
      );
      const rustSpec = parseConfig({
        name: 'rust-ws',
        source: { path: root, languages: ['c'] },
        target: { path: root, language: 'rust' },
        policy: { allowExternalDependencies: false },
      }, root);
      const rustPolicy = await checkDependencyPolicy(
        rustSpec,
        language(rustSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml'],
      );
      expect(rustPolicy.ok, rustPolicy.output).toBe(true);

      await writeFile(
        join(root, 'requirements.txt'),
        '-r base.txt\n--index-url https://example.invalid/simple\n-e .\npytest>=8.0\n',
      );
      const pySpec = parseConfig({
        name: 'py-deps',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'python' },
        policy: { allowExternalDependencies: false, allowedDependencies: ['pytest'] },
      }, root);
      const pyPolicy = await checkDependencyPolicy(
        pySpec,
        language(pySpec, 'python'),
        root,
        ['requirements.txt'],
      );
      expect(pyPolicy.ok, pyPolicy.output).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
