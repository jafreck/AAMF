import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  publishBuildCache,
  resolveCommands,
  seedBuildCache,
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

  it('supports defining a brand new custom language via config and preserves XDG_CACHE_HOME', () => {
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
          cacheEnv: { DUNE_CACHE_DIR: 'dune' },
        },
      },
    }, '/workspace');
    const adapter = language(spec, 'ocaml');
    expect(adapter).toEqual(language(spec, 'ocaml'));
    expect(adapter.extensions).toEqual(['.ml', '.mli']);
    expect(adapter.env.cache).toEqual({ XDG_CACHE_HOME: 'cache', DUNE_CACHE_DIR: 'dune' });
    expect(isIgnoredPath(adapter, '_build/default/main.exe')).toBe(true);
    expect(resolveCommands(spec).test?.workspace).toBe('dune runtest');
  });

  it('merges custom overrides keyed by built-in alias and rejects duplicate alias configurations', () => {
    const spec = parseConfig({
      name: 'alias-override',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
      languages: {
        rs: { build: 'cargo build --release' },
      },
    }, '/workspace');
    const adapter = language(spec, 'rust');
    expect(adapter.id).toBe('rust');
    expect(adapter.build?.workspace).toBe('cargo build --release');
    expect(language(spec, 'rs')).toEqual(adapter);

    const dupSpec = parseConfig({
      name: 'dup-alias',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
      languages: {
        rust: { build: 'cargo build' },
        rs: { test: 'cargo test' },
      },
    }, '/workspace');
    expect(() => language(dupSpec, 'rust')).toThrow(/Duplicate language configuration/);
  });

  it('does not match trailing-slash directory patterns against regular files', () => {
    const spec = parseConfig({
      name: 'ignore-check',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
    }, '/workspace');
    const rust = language(spec, 'rust');
    expect(isIgnoredPath(rust, 'src/target')).toBe(false);
    expect(isIgnoredPath(rust, 'target')).toBe(false);
    expect(isIgnoredPath(rust, 'target/debug/app')).toBe(true);
    expect(isIgnoredPath(rust, 'crates/app/target/release/lib.rlib')).toBe(true);
    expect(isIgnoredPath(rust, 'target', true)).toBe(true);
    expect(isIgnoredPath(rust, 'target/')).toBe(true);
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

  it('fails closed when dependency policy is enabled on a language without a dependency parser', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-lang-fail-closed-'));
    try {
      const noExtSpec = parseConfig({
        name: 'zig-no-ext',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'zig' },
        policy: { allowExternalDependencies: false },
      }, root);
      const res1 = await checkDependencyPolicy(noExtSpec, language(noExtSpec, 'zig'), root, []);
      expect(res1.ok).toBe(false);
      expect(res1.output).toMatch(/does not declare a dependency parser/i);

      const prohibitedSpec = parseConfig({
        name: 'zig-prohibited',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'zig' },
        policy: { allowExternalDependencies: true, prohibitedDependencies: ['evil'] },
      }, root);
      const res2 = await checkDependencyPolicy(prohibitedSpec, language(prohibitedSpec, 'zig'), root, []);
      expect(res2.ok).toBe(false);
      expect(res2.output).toMatch(/does not declare a dependency parser/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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

  it('reconciles nested and conflicted Cargo.lock files by removing conflict markers before regeneration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-rust-lock-unit-'));
    try {
      await mkdir(join(root, 'sub'), { recursive: true });
      await writeFile(join(root, 'sub/Cargo.toml'), '[package]\nname = "sub"\nversion = "0.1.0"\n');
      await writeFile(
        join(root, 'sub/Cargo.lock'),
        '<<<<<<< HEAD\nversion = 3\n=======\nversion = 4\n>>>>>>> branch\n',
      );
      const spec = parseConfig({
        name: 'rust-reconcile',
        source: { path: root, languages: ['c'] },
        target: { path: root, language: 'rust' },
      }, root);
      const rust = language(spec, 'rust');
      const commands: string[] = [];
      let lockExistedDuringRun = true;
      const updated = await rust.lockfile!.reconcile!(
        root,
        ['sub/Cargo.toml', 'sub/Cargo.lock'],
        async cmd => {
          commands.push(cmd);
          lockExistedDuringRun = await readFile(join(root, 'sub/Cargo.lock'), 'utf8')
            .then(() => true, () => false);
          await writeFile(join(root, 'sub/Cargo.lock'), 'version = 4\n');
          return { stdout: '{}', stderr: '', exitCode: 0 };
        },
        true,
      );
      expect(lockExistedDuringRun).toBe(false);
      expect(commands).toEqual(['cargo metadata --format-version 1 --manifest-path "sub/Cargo.toml" --offline']);
      expect(updated).toEqual(['sub/Cargo.lock']);

      await expect(
        rust.lockfile!.reconcile!(
          root,
          ['sub/$(whoami)/Cargo.toml', 'sub/$(whoami)/Cargo.lock'],
          async () => ({ stdout: '{}', stderr: '', exitCode: 0 }),
          true,
        ),
      ).rejects.toThrow(/Unsafe Cargo manifest path/);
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
    expect(isLockfile(adapter, 'sub/Cargo.lock')).toBe(true);
    expect(isLockfile(adapter, 'src/lib.rs')).toBe(false);
  });

  it('publishes, replaces, and seeds build caches safely across nested and concurrent scratch roots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-rust-build-cache-'));
    try {
      const spec = parseConfig({
        name: 'rust-build-cache',
        stateDir: join(root, 'state'),
        source: { path: root, languages: ['c'] },
        target: { path: root, language: 'rust' },
        languages: {
          nested: {
            extensions: ['.nst'],
            build: 'true',
            test: 'true',
            cacheEnv: {
              NESTED_CACHE: 'nested/sub/dir',
              OVERLAP_CACHE: 'cache/child',
            },
          },
        },
      }, root);
      const rust = language(spec, 'rust');
      const srcScratch = join(root, 'src-scratch');
      const dstScratch = join(root, 'dst-scratch');
      await mkdir(join(srcScratch, 'target/debug'), { recursive: true });
      await mkdir(dstScratch, { recursive: true });
      await writeFile(join(srcScratch, 'target/debug/dep.rlib'), 'v1', 'utf8');

      const cowPublished = await publishBuildCache(spec.stateDir, rust, srcScratch);
      const cowSeeded = await seedBuildCache(spec.stateDir, rust, dstScratch);
      expect(cowSeeded).toBe(cowPublished);
      if (cowSeeded) {
        expect(await readFile(join(dstScratch, 'target/debug/dep.rlib'), 'utf8')).toBe('v1');
      }

      const copyOpts = { fallbackToCopy: true } as const;
      expect(await publishBuildCache(spec.stateDir, rust, srcScratch, copyOpts)).toBe(true);
      const dstV1 = join(root, 'dst-v1');
      await mkdir(dstV1, { recursive: true });
      expect(await seedBuildCache(spec.stateDir, rust, dstV1, copyOpts)).toBe(true);
      expect(await readFile(join(dstV1, 'target/debug/dep.rlib'), 'utf8')).toBe('v1');

      await writeFile(join(srcScratch, 'target/debug/dep.rlib'), 'v2', 'utf8');
      expect(await publishBuildCache(spec.stateDir, rust, srcScratch, copyOpts)).toBe(true);
      const dstV2 = join(root, 'dst-v2');
      await mkdir(dstV2, { recursive: true });
      expect(await seedBuildCache(spec.stateDir, rust, dstV2, copyOpts)).toBe(true);
      expect(await readFile(join(dstV2, 'target/debug/dep.rlib'), 'utf8')).toBe('v2');

      const nested = language(spec, 'nested');
      const nestedSrc = join(root, 'nested-src');
      const nestedDst = join(root, 'nested-dst');
      await mkdir(join(nestedSrc, 'nested/sub/dir'), { recursive: true });
      await mkdir(join(nestedSrc, 'cache/child'), { recursive: true });
      await mkdir(nestedDst, { recursive: true });
      await writeFile(join(nestedSrc, 'nested/sub/dir/item.bin'), 'nested-data', 'utf8');
      await writeFile(join(nestedSrc, 'cache/child/child.bin'), 'child-data', 'utf8');
      const nestedState = join(root, 'nested-state');
      expect(await publishBuildCache(nestedState, nested, nestedSrc, copyOpts)).toBe(true);
      expect(await seedBuildCache(nestedState, nested, nestedDst, copyOpts)).toBe(true);
      expect(await readFile(join(nestedDst, 'nested/sub/dir/item.bin'), 'utf8')).toBe('nested-data');
      expect(await readFile(join(nestedDst, 'cache/child/child.bin'), 'utf8')).toBe('child-data');

      const versions = ['a', 'b', 'c', 'd'];
      const pubSources = await Promise.all(versions.map(async tag => {
        const dir = join(root, `concurrent-src-${tag}`);
        await mkdir(join(dir, 'target/debug'), { recursive: true });
        await writeFile(join(dir, 'target/debug/dep.rlib'), tag, 'utf8');
        return dir;
      }));
      const seedTargets = await Promise.all(versions.map(async (_, idx) => {
        const dir = join(root, `concurrent-dst-${idx}`);
        await mkdir(dir, { recursive: true });
        return dir;
      }));
      const results = await Promise.all([
        ...pubSources.map(dir => publishBuildCache(spec.stateDir, rust, dir, copyOpts)),
        ...seedTargets.map(dir => seedBuildCache(spec.stateDir, rust, dir, copyOpts)),
      ]);
      expect(results.every(Boolean)).toBe(true);
      for (const dir of seedTargets) {
        const content = await readFile(join(dir, 'target/debug/dep.rlib'), 'utf8');
        expect(['v2', ...versions]).toContain(content);
      }
      const sandboxEntries = await readdir(join(spec.stateDir, 'sandbox'));
      expect(sandboxEntries).toEqual(['build-cache']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces prohibited and external transitive dependencies in Cargo.lock while allowing workspace crates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-rust-lock-policy-'));
    try {
      await writeFile(
        join(root, 'Cargo.toml'),
        '[package]\nname = "worker"\nversion = "0.1.0"\n[dependencies]\nreqwest = "0.12"\n',
      );
      await writeFile(
        join(root, 'Cargo.lock'),
        [
          'version = 3',
          '',
          '[[package]]',
          'name = "worker"',
          'version = "0.1.0"',
          '',
          '[[package]]',
          'name = "reqwest"',
          'version = "0.12.0"',
          'source = "registry+https://github.com/rust-lang/crates.io-index"',
          '',
          '[[package]]',
          'name = "openssl-sys"',
          'version = "0.9.104"',
          'source = "registry+https://github.com/rust-lang/crates.io-index"',
        ].join('\n') + '\n',
      );
      const spec = parseConfig({
        name: 'rust-transitive',
        source: { path: root, languages: ['scala'] },
        target: { path: root, language: 'rust' },
        policy: { prohibitedDependencies: ['openssl-sys', 'native-tls'] },
      }, root);
      const result = await checkDependencyPolicy(spec, language(spec, 'rust'), root, ['Cargo.toml', 'Cargo.lock']);
      expect(result.ok).toBe(false);
      expect(result.output).toContain('Cargo.lock: prohibited transitive dependency openssl-sys');

      await writeFile(
        join(root, 'Cargo.lock'),
        'version = 3\n\n[[package]]\nname = "worker"\nversion = "0.1.0"\n',
      );
      const cleanSpec = parseConfig({
        name: 'rust-workspace-only',
        source: { path: root, languages: ['scala'] },
        target: { path: root, language: 'rust' },
        policy: { allowExternalDependencies: false, allowedDependencies: ['reqwest'] },
      }, root);
      const clean = await checkDependencyPolicy(cleanSpec, language(cleanSpec, 'rust'), root, ['Cargo.toml', 'Cargo.lock']);
      expect(clean.ok, clean.output).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('generates missing root Cargo.lock during reconcile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-rust-missing-lock-'));
    try {
      await writeFile(join(root, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n');
      const spec = parseConfig({
        name: 'rust-missing-lock',
        stateDir: join(root, 'state'),
        source: { path: root, languages: ['c'] },
        target: { path: root, language: 'rust' },
      }, root);
      const rust = language(spec, 'rust');
      const commands: string[] = [];
      const updated = await rust.lockfile!.reconcile!(
        root,
        ['Cargo.toml'],
        async cmd => {
          commands.push(cmd);
          await writeFile(join(root, 'Cargo.lock'), 'version = 3\n');
          return { stdout: '{}', stderr: '', exitCode: 0 };
        },
        true,
      );
      expect(commands).toEqual(['cargo metadata --format-version 1 --offline']);
      expect(updated).toEqual(['Cargo.lock']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
