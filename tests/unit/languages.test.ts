import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import { resolveJvmHostPaths } from '../../src/languages/packs/jvm/index.ts';
import { preservesPosixMode } from '../../src/platform.ts';
import { directCommand } from '../../src/verification/sandbox.ts';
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

    const customSourceWithIndexer = parseConfig({
      name: 'ocaml-source',
      source: {
        path: './src',
        languages: ['ocaml'],
        indexing: {
          indexers: {
            ocaml: { command: 'scip-ocaml', args: ['--output', '{output}'] },
          },
        },
      },
      target: { path: './out', language: 'rust' },
      languages: {
        ocaml: { extensions: ['.ml', '.mli'] },
      },
    }, '/workspace');
    expect(() => checkCapabilities(customSourceWithIndexer)).not.toThrow();

    const customSourceWithoutIndexer = parseConfig({
      name: 'ocaml-source-missing',
      source: { path: './src', languages: ['ocaml'] },
      target: { path: './out', language: 'rust' },
      languages: {
        ocaml: { extensions: ['.ml', '.mli'] },
      },
    }, '/workspace');
    expect(() => checkCapabilities(customSourceWithoutIndexer)).toThrow(/Missing SCIP source support for ocaml/);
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
    const root = await mkdtemp(join(tmpdir(), 'raa-lang-fail-closed-'));
    try {
      const noExtSpec = parseConfig({
        name: 'zig-no-ext',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'zig' },
        dependencies: 'none',
      }, root);
      const res1 = await checkDependencyPolicy(noExtSpec, language(noExtSpec, 'zig'), root, []);
      expect(res1.ok).toBe(false);
      expect(res1.output).toMatch(/does not declare a dependency parser/i);

      const allowSpec = parseConfig({
        name: 'zig-allow',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'zig' },
        dependencies: { allow: ['foo'] },
      }, root);
      const resAllow = await checkDependencyPolicy(allowSpec, language(allowSpec, 'zig'), root, []);
      expect(resAllow.ok).toBe(false);
      expect(resAllow.output).toMatch(/does not declare a dependency parser/i);

      const prohibitedSpec = parseConfig({
        name: 'zig-prohibited',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'zig' },
        dependencies: { deny: ['evil'] },
      }, root);
      const res2 = await checkDependencyPolicy(prohibitedSpec, language(prohibitedSpec, 'zig'), root, []);
      expect(res2.ok).toBe(false);
      expect(res2.output).toMatch(/does not declare a dependency parser/i);

      const allowAllSpec = parseConfig({
        name: 'zig-allow-all',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'zig' },
        dependencies: 'allow-all',
      }, root);
      const resAll = await checkDependencyPolicy(allowAllSpec, language(allowAllSpec, 'zig'), root, []);
      expect(resAll.ok).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('allows Cargo workspace-local crates and ignores pip flag lines in requirements.txt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-lang-deps-'));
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
        dependencies: { deny: ['core'] },
      }, root);
      const rustNoneSpec = parseConfig({
        name: 'rust-ws-none',
        source: { path: root, languages: ['c'] },
        target: { path: root, language: 'rust' },
        dependencies: 'none',
      }, root);
      const rustPolicy = await checkDependencyPolicy(
        rustSpec,
        language(rustSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml'],
      );
      expect(rustPolicy.ok, rustPolicy.output).toBe(true);
      const rustNonePolicy = await checkDependencyPolicy(
        rustNoneSpec,
        language(rustNoneSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml'],
      );
      expect(rustNonePolicy.ok, rustNonePolicy.output).toBe(true);

      await writeFile(
        join(root, 'Cargo.toml'),
        '[workspace]\nmembers = ["crates/core", "crates/app"]\n[workspace.dependencies]\ncore = { path = "crates/core/" }\n',
      );
      const trailingSlashPolicy = await checkDependencyPolicy(
        rustSpec,
        language(rustSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml'],
      );
      expect(trailingSlashPolicy.ok, trailingSlashPolicy.output).toBe(true);

      await writeFile(
        join(root, 'crates/app/Cargo.toml'),
        '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\ncore = "0.1.0"\n',
      );
      const externalProhibited = await checkDependencyPolicy(
        rustSpec,
        language(rustSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml'],
      );
      expect(externalProhibited.ok).toBe(false);
      expect(externalProhibited.output).toContain('prohibited dependency core');

      await writeFile(
        join(root, 'Cargo.toml'),
        '[workspace]\nmembers = ["crates/core", "crates/app"]\n[workspace.dependencies]\ncore = "0.1.0"\n',
      );
      await writeFile(
        join(root, 'crates/app/Cargo.toml'),
        '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\ncore = { workspace = true }\n',
      );
      const externalWorkspaceDep = await checkDependencyPolicy(
        rustSpec,
        language(rustSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml'],
      );
      expect(externalWorkspaceDep.ok).toBe(false);
      expect(externalWorkspaceDep.output).toContain('Cargo.toml: prohibited dependency core');
      expect(externalWorkspaceDep.output).toContain('crates/app/Cargo.toml: prohibited dependency core');

      await mkdir(join(root, 'crates/other'), { recursive: true });
      await writeFile(join(root, 'crates/other/Cargo.toml'), '[package]\nname = "other"\nversion = "0.1.0"\n');
      await writeFile(
        join(root, 'Cargo.toml'),
        '[workspace]\nmembers = ["crates/core", "crates/app", "crates/other"]\n',
      );
      await writeFile(
        join(root, 'crates/app/Cargo.toml'),
        '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\ncore = { path = "../other" }\n',
      );
      const mismatchedLocalPath = await checkDependencyPolicy(
        rustSpec,
        language(rustSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml', 'crates/other/Cargo.toml'],
      );
      expect(mismatchedLocalPath.ok).toBe(false);
      expect(mismatchedLocalPath.output).toContain('crates/app/Cargo.toml: prohibited dependency core');

      await writeFile(
        join(root, 'crates/app/Cargo.toml'),
        '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\ncore = { path = "../.." }\n',
      );
      const virtualWorkspacePath = await checkDependencyPolicy(
        rustSpec,
        language(rustSpec, 'rust'),
        root,
        ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/app/Cargo.toml'],
      );
      expect(virtualWorkspacePath.ok).toBe(false);
      expect(virtualWorkspacePath.output).toContain('crates/app/Cargo.toml: prohibited dependency core');

      await writeFile(
        join(root, 'requirements.txt'),
        '-r base.txt\n--index-url https://example.invalid/simple\n-e .\npytest>=8.0\n',
      );
      const pySpec = parseConfig({
        name: 'py-deps',
        source: { path: root, languages: ['typescript'] },
        target: { path: root, language: 'python' },
        dependencies: { allow: ['pytest'] },
      }, root);
      const pyPolicy = await checkDependencyPolicy(
        pySpec,
        language(pySpec, 'python'),
        root,
        ['requirements.txt'],
      );
      expect(pyPolicy.ok, pyPolicy.output).toBe(true);

      await writeFile(
        join(root, 'requirements.txt'),
        'pytest>=8.0\nrequests>=2.0\n',
      );
      const pyDisallowed = await checkDependencyPolicy(
        pySpec,
        language(pySpec, 'python'),
        root,
        ['requirements.txt'],
      );
      expect(pyDisallowed.ok).toBe(false);
      expect(pyDisallowed.output).toContain('external dependency not allowed: requests');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reconciles nested and conflicted Cargo.lock files by removing conflict markers before regeneration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-rust-lock-unit-'));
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
      );
      expect(lockExistedDuringRun).toBe(false);
      expect(commands).toEqual(['cargo update --workspace --manifest-path "sub/Cargo.toml" --offline']);
      expect(updated).toEqual(['sub/Cargo.lock']);

      let invokedForMissingLock = false;
      expect(
        await rust.lockfile!.reconcile!(
          root,
          ['sub/Cargo.toml'],
          async () => {
            invokedForMissingLock = true;
            return { stdout: '{}', stderr: '', exitCode: 0 };
          },
        ),
      ).toEqual([]);
      expect(invokedForMissingLock).toBe(false);

      await expect(
        rust.lockfile!.reconcile!(
          root,
          ['sub/$(whoami)/Cargo.toml', 'sub/$(whoami)/Cargo.lock'],
          async () => ({ stdout: '{}', stderr: '', exitCode: 0 }),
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

  it('resolves JVM JAVA_HOME from env or macOS fallback without mutating process.env', async () => {
    const spec = parseConfig({
      name: 'jvm-host-paths',
      source: { path: './src', languages: ['scala'] },
      target: { path: './out', language: 'rust' },
    }, '/workspace');
    const scala = language(spec, 'scala');
    expect(typeof scala.env.resolveHostPaths).toBe('function');
    await expect(scala.env.resolveHostPaths!({ JAVA_HOME: '/opt/custom-jdk' })).resolves.toEqual({
      JAVA_HOME: '/opt/custom-jdk',
    });

    let lookupCalls = 0;
    const lookup = async () => {
      lookupCalls += 1;
      return '/Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home';
    };

    await expect(resolveJvmHostPaths({ JAVA_HOME: '/opt/custom-jdk' }, 'darwin', lookup)).resolves.toEqual({
      JAVA_HOME: '/opt/custom-jdk',
    });
    expect(lookupCalls).toBe(0);

    await expect(resolveJvmHostPaths({}, 'linux', lookup)).resolves.toEqual({});
    expect(lookupCalls).toBe(0);

    await expect(resolveJvmHostPaths({}, 'darwin', lookup)).resolves.toEqual({
      JAVA_HOME: '/Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home',
    });
    expect(lookupCalls).toBe(1);

    await expect(resolveJvmHostPaths({}, 'darwin', async () => undefined)).resolves.toEqual({});
  });

  it('parses go.mod quoted directives and local replace, node workspace/link protocols, and Poetry/PEP-735 pyproject manifests', () => {
    const spec = parseConfig({
      name: 'manifest-parsers',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'go' },
    }, '/workspace');

    const goParsed = language(spec, 'go').dependencies!.parse([
      'module "example.com/app"',
      'require ( "example.com/local" v0.0.0',
      '  "example.com/ext" v1.2.3 )',
      'replace ( "example.com/local" v0.0.0 => "./pkg/local"',
      '  example.com/remote => example.com/other v1.0.0 )',
    ].join('\n'), 'go.mod');
    expect(goParsed.name).toBe('example.com/app');
    expect(goParsed.dependencies).toEqual([
      { name: 'example.com/local', local: './pkg/local' },
      { name: 'example.com/ext' },
    ]);

    const nodeParsed = language(spec, 'typescript').dependencies!.parse(JSON.stringify({
      name: 'web',
      workspaces: { packages: ['packages/*'] },
      dependencies: {
        '@org/shared': 'workspace:*',
        '@org/core': 'workspace:^',
        'aliased-shared': 'workspace:@org/shared@~',
        '@org/linked': 'link:../linked',
        '@org/portal': 'portal:../portal',
      },
    }), 'package.json');
    expect(nodeParsed.workspaceMembers).toEqual(['packages/*']);
    expect(nodeParsed.dependencies).toEqual([
      { name: '@org/shared', workspace: true },
      { name: '@org/core', workspace: true },
      { name: '@org/shared', alias: 'aliased-shared', workspace: true },
      { name: '@org/linked', local: '../linked' },
      { name: '@org/portal', local: '../portal' },
    ]);

    const pyParsed = language(spec, 'python').dependencies!.parse([
      '[tool.poetry]',
      'name = "demo"',
      '[tool.poetry.dependencies]',
      'python = "^3.12"',
      'requests = "^2.32"',
      'core = { path = "../core" }',
      'helper = [{ path = "../helper", python = ">=3.11" }]',
      '[tool.poetry.dev-dependencies]',
      'mypy = "^1.10"',
      '[tool.poetry.group.lint.dependencies]',
      'ruff = "^0.5"',
      '[dependency-groups]',
      'dev = ["pytest>=8.0"]',
    ].join('\n'), 'pyproject.toml');
    expect(pyParsed.name).toBe('demo');
    expect(pyParsed.dependencies).toEqual(expect.arrayContaining([
      { name: 'requests' },
      { name: 'core', local: '../core' },
      { name: 'helper', local: '../helper' },
      { name: 'mypy' },
      { name: 'ruff' },
      { name: 'pytest' },
    ]));

    expect(() => language(spec, 'python').dependencies!.parse([
      '[tool.poetry]',
      'name = "demo"',
      '[tool.poetry.dependencies]',
      'broken = { path = "" }',
    ].join('\n'), 'pyproject.toml')).toThrow();
  });

  it('enforces checkDependencyPolicy for Node workspaces, Poetry local paths/dev-deps, and Go local replaces', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-lang-ws-policy-'));
    try {
      await mkdir(join(root, 'node-mono/packages/shared'), { recursive: true });
      await mkdir(join(root, 'node-mono/packages/web'), { recursive: true });
      await mkdir(join(root, 'node-mono/outside/rogue'), { recursive: true });
      await writeFile(
        join(root, 'node-mono/package.json'),
        JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*', '!packages/excluded'] }),
      );
      await writeFile(
        join(root, 'node-mono/packages/shared/package.json'),
        JSON.stringify({ name: '@org/shared', version: '1.0.0' }),
      );
      await writeFile(
        join(root, 'node-mono/packages/web/package.json'),
        JSON.stringify({
          name: '@org/web',
          dependencies: {
            '@org/shared': 'workspace:*',
            'shared-alias': 'workspace:@org/shared@^',
          },
        }),
      );
      await writeFile(
        join(root, 'node-mono/outside/rogue/package.json'),
        JSON.stringify({ name: '@org/rogue', version: '1.0.0' }),
      );

      const nodeRoot = join(root, 'node-mono');
      const nodeFiles = [
        'package.json',
        'packages/shared/package.json',
        'packages/web/package.json',
        'outside/rogue/package.json',
      ];
      const nodeSpec = parseConfig({
        name: 'node-ws',
        source: { path: nodeRoot, languages: ['typescript'] },
        target: { path: nodeRoot, language: 'typescript' },
        dependencies: 'none',
      }, nodeRoot);
      const nodeDenySpec = parseConfig({
        name: 'node-ws-deny',
        source: { path: nodeRoot, languages: ['typescript'] },
        target: { path: nodeRoot, language: 'typescript' },
        dependencies: { deny: ['@org/shared'] },
      }, nodeRoot);

      const okArray = await checkDependencyPolicy(nodeSpec, language(nodeSpec, 'typescript'), nodeRoot, nodeFiles);
      expect(okArray.ok, okArray.output).toBe(true);

      await writeFile(
        join(nodeRoot, 'package.json'),
        JSON.stringify({ name: 'mono', private: true, workspaces: { packages: ['packages/*'] } }),
      );
      const okObject = await checkDependencyPolicy(nodeSpec, language(nodeSpec, 'typescript'), nodeRoot, nodeFiles);
      expect(okObject.ok, okObject.output).toBe(true);

      await writeFile(
        join(nodeRoot, 'packages/web/package.json'),
        JSON.stringify({ name: '@org/web', dependencies: { '@org/rogue': 'workspace:*' } }),
      );
      const nonMember = await checkDependencyPolicy(nodeSpec, language(nodeSpec, 'typescript'), nodeRoot, nodeFiles);
      expect(nonMember.ok).toBe(false);
      expect(nonMember.output).toContain('@org/rogue');

      await writeFile(
        join(nodeRoot, 'packages/web/package.json'),
        JSON.stringify({ name: '@org/web', dependencies: { '@org/shared': '^1.0.0' } }),
      );
      const externalSemver = await checkDependencyPolicy(nodeDenySpec, language(nodeDenySpec, 'typescript'), nodeRoot, nodeFiles);
      expect(externalSemver.ok).toBe(false);
      expect(externalSemver.output).toContain('prohibited dependency @org/shared');

      await writeFile(
        join(nodeRoot, 'packages/web/package.json'),
        JSON.stringify({ name: '@org/web', dependencies: { '@org/shared': 'workspace:~' } }),
      );
      await writeFile(
        join(nodeRoot, 'outside/rogue/package.json'),
        JSON.stringify({ name: '@org/rogue', dependencies: { '@org/shared': 'workspace:*' } }),
      );
      const rogueConsumer = await checkDependencyPolicy(nodeSpec, language(nodeSpec, 'typescript'), nodeRoot, nodeFiles);
      expect(rogueConsumer.ok).toBe(false);
      expect(rogueConsumer.output).toContain('outside/rogue/package.json');

      const pyRoot = join(root, 'py-mono');
      await mkdir(join(pyRoot, 'libs/core'), { recursive: true });
      await mkdir(join(pyRoot, 'apps/api'), { recursive: true });
      await writeFile(join(pyRoot, 'libs/core/pyproject.toml'), '[tool.poetry]\nname = "core"\n');
      await writeFile(
        join(pyRoot, 'apps/api/pyproject.toml'),
        [
          '[tool.poetry]',
          'name = "api"',
          '[tool.poetry.dependencies]',
          'python = "^3.12"',
          'core = [{ path = "../../libs/core", python = ">=3.11" }]',
          '[tool.poetry.dev-dependencies]',
          'pytest = "^8.0"',
        ].join('\n'),
      );
      const pySpec = parseConfig({
        name: 'py-poetry',
        source: { path: pyRoot, languages: ['typescript'] },
        target: { path: pyRoot, language: 'python' },
        dependencies: { allow: ['pytest'] },
      }, pyRoot);
      const pyOk = await checkDependencyPolicy(
        pySpec,
        language(pySpec, 'python'),
        pyRoot,
        ['libs/core/pyproject.toml', 'apps/api/pyproject.toml'],
      );
      expect(pyOk.ok, pyOk.output).toBe(true);

      await writeFile(
        join(pyRoot, 'apps/api/pyproject.toml'),
        [
          '[tool.poetry]',
          'name = "api"',
          '[tool.poetry.dependencies]',
          'core = { path = "" }',
        ].join('\n'),
      );
      const pyEmptyPath = await checkDependencyPolicy(
        pySpec,
        language(pySpec, 'python'),
        pyRoot,
        ['libs/core/pyproject.toml', 'apps/api/pyproject.toml'],
      );
      expect(pyEmptyPath.ok).toBe(false);
      expect(pyEmptyPath.output).toContain('Invalid manifest');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps build artifact caches out of sharedCache and lets custom.cacheEnv override sharedCache keys', () => {
    const baseSpec = parseConfig({
      name: 'cache-check',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'rust' },
    }, '/workspace');

    expect(language(baseSpec, 'rust').env.sharedCache).toEqual({ CARGO_HOME: 'cargo' });
    expect(language(baseSpec, 'go').env.sharedCache).toEqual({ GOMODCACHE: 'go-mod' });
    expect(language(baseSpec, 'cpp').env.sharedCache).toEqual({});
    expect(language(baseSpec, 'zig').env.sharedCache).toEqual({});
    expect(language(baseSpec, 'elixir').env.sharedCache).toEqual({ HEX_HOME: 'hex' });

    const overrideSpec = parseConfig({
      name: 'cache-override',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'python' },
      languages: {
        python: { cacheEnv: { PIP_CACHE_DIR: 'custom-pip' } },
        go: { cacheEnv: { GOMODCACHE: 'custom-gomod' } },
      },
    }, '/workspace');

    expect(language(overrideSpec, 'python').env.cache.PIP_CACHE_DIR).toBe('custom-pip');
    expect(language(overrideSpec, 'python').env.sharedCache).toEqual({});
    expect(language(overrideSpec, 'go').env.cache.GOMODCACHE).toBe('custom-gomod');
    expect(language(overrideSpec, 'go').env.sharedCache).toEqual({});
  });

  it('expands Go and Python {unitPath} commands cleanly through directCommand without requiring a shell', () => {
    const goSpec = parseConfig({
      name: 'go-direct',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'go' },
    }, '/workspace');
    const goCommands = resolveCommands(goSpec);
    expect(directCommand(goCommands.build!.unit!.replaceAll('{unitPath}', 'pkg/store'))).toEqual({
      command: 'go',
      args: ['build', './pkg/store/...'],
    });
    expect(directCommand(goCommands.test!.unit!.replaceAll('{unitPath}', 'pkg/store'))).toEqual({
      command: 'go',
      args: ['test', './pkg/store/...'],
    });
    expect(directCommand(goCommands.lint!.unit!.replaceAll('{unitPath}', 'pkg/store'))).toEqual({
      command: 'go',
      args: ['vet', './pkg/store/...'],
    });

    const pySpec = parseConfig({
      name: 'py-direct',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'python' },
    }, '/workspace');
    const pyCommands = resolveCommands(pySpec);
    const pythonBin = preservesPosixMode() ? 'python3' : 'python';
    expect(directCommand(pyCommands.build!.unit!.replaceAll('{unitPath}', 'pkg/store'))).toEqual({
      command: pythonBin,
      args: ['-m', 'compileall', '-q', 'pkg/store'],
    });
    expect(directCommand(pyCommands.test!.unit!.replaceAll('{unitPath}', 'pkg/store'))).toEqual({
      command: pythonBin,
      args: ['-m', 'pytest', 'pkg/store'],
    });
  });

  it('declares localBinDirs for Python virtual environments and PHP Composer vendor binaries', () => {
    const spec = parseConfig({
      name: 'local-bin-dirs',
      source: { path: './src', languages: ['python', 'php'] },
      target: { path: './out', language: 'rust' },
    }, '/workspace');

    expect(language(spec, 'python').env.localBinDirs).toEqual(
      preservesPosixMode() ? ['.venv/bin', 'venv/bin'] : ['.venv/Scripts', 'venv/Scripts'],
    );
    expect(language(spec, 'php').env.localBinDirs).toEqual(['vendor/bin']);
  });
});
