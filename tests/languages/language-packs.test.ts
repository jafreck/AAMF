import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  COMMON_GITIGNORE,
  getBuildOutputMarkers,
  getProtectedManifestExtensions,
  getProtectedManifestNames,
  getTargetExcludedDirs,
  getTargetIndexExcludeGlobs,
  getUnitRootBarrelRelPaths,
  isExcludedManagedDir,
  isScaffoldStatePath,
  isProtectedManifestFilename,
  listBuiltInLanguageIds,
  normalizeLanguageId,
  renderGitignoreForLanguage,
  resolveLanguageMetadata,
  resolveTargetLanguagePack,
  scaffoldGeneric,
  syncTargetModuleTree,
  type LanguagePackOverrides,
  type ScaffoldResult,
} from '../../src/languages/index.js';
import type { CompilationUnitSpec, SandboxExecRequest, SandboxExecutor } from '../../src/spec/contracts.js';
import { Logger } from '../../src/logging/logger.js';
import { spawnWithTimeout } from '../../src/util/process.js';
import { runStage2 } from '../../src/pipeline/stages/stage2/index.js';
import type { PipelineContext } from '../../src/pipeline/runtime/context.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'languages-tests', 'language-packs');

describe('Declarative Language Pack Registry', () => {
  let tempDir: string;
  let logger: Logger;

  beforeEach(async () => {
    tempDir = join(SCRATCH_ROOT, randomUUID().slice(0, 8));
    await mkdir(tempDir, { recursive: true });
    logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
  });

  afterEach(async () => {
    await logger.flush();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('normalizes built-in language names and aliases to canonical IDs', () => {
    expect(listBuiltInLanguageIds()).toEqual(
      expect.arrayContaining(['rust', 'csharp', 'go', 'typescript', 'javascript', 'python', 'java', 'zig']),
    );
    expect(normalizeLanguageId('rs')).toBe('rust');
    expect(normalizeLanguageId('Rust')).toBe('rust');
    expect(normalizeLanguageId('c#')).toBe('csharp');
    expect(normalizeLanguageId('cs')).toBe('csharp');
    expect(normalizeLanguageId('golang')).toBe('go');
    expect(normalizeLanguageId('ts')).toBe('typescript');
    expect(normalizeLanguageId('py')).toBe('python');
    expect(normalizeLanguageId('c++')).toBe('cpp');
    expect(normalizeLanguageId('ex')).toBe('elixir');
    expect(normalizeLanguageId('flutter')).toBe('dart');
    expect(normalizeLanguageId('objc')).toBe('objective-c');
    expect(normalizeLanguageId('brainfuck')).toBe('brainfuck');
  });

  it('supports adding a brand-new language via config overrides without modifying AAMF source', () => {
    const customPacks: LanguagePackOverrides = {
      nim: {
        aliases: ['nimlang'],
        sourceExtension: 'nim',
        usesSrcSubdir: true,
        estimatedLinesPerStub: 3,
        manifestNames: ['project.nimble'],
        manifestExtensions: ['.nimble'],
        unitRootBarrels: ['src/lib.nim'],
        excludedDirs: ['nimcache'],
        buildOutputMarkers: [{ dir: 'out', markerFiles: ['project.nimble'] }],
        targetIndexExcludeGlobs: ['nimcache/**'],
        gitignore: 'nimcache/\n*.exe',
        promptHints: {
          compilationUnitExample: 'packages/core (Nimble package)',
          testPlacement: 'Create `test_*.nim` files under `tests/`',
          idiomsNote: 'Use Nim ref/value types, seqs, and Result/Option idioms.',
        },
      },
    };

    expect(normalizeLanguageId('nimlang', customPacks)).toBe('nim');

    const pack = resolveLanguageMetadata('nimlang', customPacks);
    expect(pack.id).toBe('nim');
    expect(pack.sourceExtension).toBe('.nim');
    expect(pack.usesSrcSubdir).toBe(true);
    expect(pack.estimatedLinesPerStub).toBe(3);

    expect(isProtectedManifestFilename('project.nimble', customPacks)).toBe(true);
    expect(isProtectedManifestFilename('custom.nimble', customPacks)).toBe(true);
    expect(getProtectedManifestNames(customPacks).has('project.nimble')).toBe(true);
    expect(getProtectedManifestExtensions(customPacks)).toContain('.nimble');
    expect(getUnitRootBarrelRelPaths(customPacks).has('src/lib.nim')).toBe(true);
    expect(getTargetExcludedDirs(customPacks).has('nimcache')).toBe(true);
    expect(getBuildOutputMarkers(customPacks)).toContainEqual({
      dir: 'out',
      markerFiles: ['project.nimble'],
    });
    expect(getTargetIndexExcludeGlobs('nim', customPacks)).toContain('nimcache/**');
    expect(getTargetIndexExcludeGlobs(undefined, customPacks)).toContain('nimcache/**');

    expect(isExcludedManagedDir('nimcache', new Set(), customPacks)).toBe(true);
    expect(isExcludedManagedDir('out', new Set(['project.nimble']), customPacks)).toBe(true);
    expect(isExcludedManagedDir('out', new Set(['README.md']), customPacks)).toBe(false);

    const gitignore = renderGitignoreForLanguage('nim', customPacks);
    expect(gitignore).toContain('nimcache/');
    expect(gitignore).toContain('.DS_Store');

    expect(pack.promptHints).toMatchObject({
      compilationUnitExample: expect.stringContaining('packages/core (Nimble package)'),
      testPlacement: expect.stringContaining('test_*.nim'),
      idiomsNote: expect.stringContaining('Nim ref/value types'),
    });
  });

  it('merges partial overrides onto built-in packs and handles empty/unknown inputs gracefully', () => {
    const customPacks: LanguagePackOverrides = {
      rust: {
        estimatedLinesPerStub: 7,
        manifestNames: ['rust-toolchain.toml'],
        promptHints: { idiomsNote: 'Prefer zero-copy slices.' },
      },
    };
    const rust = resolveLanguageMetadata('rs', customPacks);
    expect(rust.id).toBe('rust');
    expect(rust.sourceExtension).toBe('.rs');
    expect(rust.estimatedLinesPerStub).toBe(7);
    expect(rust.manifestNames).toContain('Cargo.toml');
    expect(rust.manifestNames).toContain('rust-toolchain.toml');
    expect(rust.promptHints?.idiomsNote).toBe('Prefer zero-copy slices.');
    expect(rust.promptHints?.compilationUnitExample).toContain('crates/core');

    expect(renderGitignoreForLanguage('brainfuck')).toBe(COMMON_GITIGNORE);
  });

  it('scaffolds Rust, TypeScript, Go, C#, Python, and generic targets idempotently', async () => {
    const units: CompilationUnitSpec[] = [
      { id: 'core', name: 'Core Package', targetPath: 'packages/core', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'cli', name: 'CLI Package', targetPath: 'packages/cli', sourceFiles: ['b.c'], dependsOn: ['core'] },
    ];
    const singleRoot: CompilationUnitSpec[] = [
      { id: 'root', name: 'Root Unit', targetPath: '.', sourceFiles: ['a.c'], dependsOn: [] },
    ];

    // Python
    const pyDir = join(tempDir, 'py');
    await mkdir(pyDir, { recursive: true });
    const pyRes: ScaffoldResult = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };
    await resolveTargetLanguagePack('py').scaffold!(
      { outputPath: pyDir, targetLanguage: 'py', projectName: 'sample-py', compilationUnits: units },
      pyRes,
      logger,
    );
    expect(pyRes.filesCreated).toBe(3);
    expect(await readFile(join(pyDir, 'pyproject.toml'), 'utf-8')).toContain('name = "sample-py"');
    expect(await readFile(join(pyDir, 'packages/core/__init__.py'), 'utf-8')).toBe('"""Core Package."""\n');
    expect((await stat(join(pyDir, 'tests'))).isDirectory()).toBe(true);

    // Rust workspace + single-root
    const rsDir = join(tempDir, 'rs');
    await mkdir(rsDir, { recursive: true });
    const rsRes: ScaffoldResult = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };
    await resolveTargetLanguagePack('rust').scaffold!(
      { outputPath: rsDir, targetLanguage: 'rust', projectName: 'sample-rs', compilationUnits: units },
      rsRes,
      logger,
    );
    expect(await readFile(join(rsDir, 'Cargo.toml'), 'utf-8')).toContain('[workspace]');
    expect(await readFile(join(rsDir, 'packages/cli/Cargo.toml'), 'utf-8')).toContain('core = { path = "../core" }');
    // Re-running is idempotent
    const rsRes2: ScaffoldResult = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };
    await resolveTargetLanguagePack('rust').scaffold!(
      { outputPath: rsDir, targetLanguage: 'rust', projectName: 'sample-rs', compilationUnits: units },
      rsRes2,
      logger,
    );
    expect(rsRes2.filesCreated).toBe(0);
    expect(rsRes2.filesSkipped).toBeGreaterThan(0);

    const rsSingleDir = join(tempDir, 'rs-single');
    await mkdir(rsSingleDir, { recursive: true });
    await resolveTargetLanguagePack('rust').scaffold!(
      { outputPath: rsSingleDir, targetLanguage: 'rust', projectName: 'single-rs', compilationUnits: singleRoot },
      { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 },
      logger,
    );
    expect(await readFile(join(rsSingleDir, 'Cargo.toml'), 'utf-8')).toContain('name = "single-rs"');

    // TypeScript workspace + single-root
    const tsDir = join(tempDir, 'ts');
    await mkdir(tsDir, { recursive: true });
    await resolveTargetLanguagePack('typescript').scaffold!(
      { outputPath: tsDir, targetLanguage: 'typescript', projectName: 'sample-ts', compilationUnits: units },
      { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 },
      logger,
    );
    expect(await readFile(join(tsDir, 'package.json'), 'utf-8')).toContain('"workspaces"');
    expect(await readFile(join(tsDir, 'packages/cli/package.json'), 'utf-8')).toContain('"@sample-ts/core": "workspace:*"');

    const tsSingleDir = join(tempDir, 'ts-single');
    await mkdir(tsSingleDir, { recursive: true });
    await resolveTargetLanguagePack('typescript').scaffold!(
      { outputPath: tsSingleDir, targetLanguage: 'typescript', projectName: 'single-ts', compilationUnits: singleRoot },
      { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 },
      logger,
    );
    expect(await readFile(join(tsSingleDir, 'package.json'), 'utf-8')).toContain('"single-ts"');

    // Go
    const goDir = join(tempDir, 'go');
    await mkdir(goDir, { recursive: true });
    await resolveTargetLanguagePack('go').scaffold!(
      { outputPath: goDir, targetLanguage: 'go', projectName: 'sample-go', compilationUnits: units },
      { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 },
      logger,
    );
    expect(await readFile(join(goDir, 'go.mod'), 'utf-8')).toContain('module sample-go');

    // C#
    const csDir = join(tempDir, 'cs');
    await mkdir(csDir, { recursive: true });
    await resolveTargetLanguagePack('csharp').scaffold!(
      { outputPath: csDir, targetLanguage: 'csharp', projectName: 'SampleCs', compilationUnits: units },
      { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 },
      logger,
    );
    expect(await readFile(join(csDir, 'SampleCs.sln'), 'utf-8')).toContain('cli.csproj');
    expect(await readFile(join(csDir, 'packages/cli/cli.csproj'), 'utf-8')).toContain('ProjectReference');

    // Generic
    const genDir = join(tempDir, 'generic');
    await mkdir(genDir, { recursive: true });
    await scaffoldGeneric(
      { outputPath: genDir, targetLanguage: 'zig', projectName: 'sample-zig', compilationUnits: units },
      { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 },
      logger,
    );
    expect(await readFile(join(genDir, 'packages/cli/README.md'), 'utf-8')).toContain('- core');
  });

  it('shares Rust lexical and top-level scans without letting raw strings, chars, or nested comments suppress modules', async () => {
    await mkdir(join(tempDir, 'src'));
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n');
    const root = join(tempDir, 'src', 'lib.rs');
    await writeFile(root, [
      'const R: &str = r##"mod raw; pub mod raw; mod false_alias;"##;',
      'const B: &[u8] = br#"mod bytes;"#;',
      'const C: &str = cr##"mod cstr;"##;',
      'const Q: char = \'"\'; const C: char = \'}\'; const U: char = \'\\u{1F600}\';',
      '/* outer /* inner */ mod commented; */',
      'fn nested() { mod nested; use thing as false_alias; }',
      'pub mod real;',
      'pub use existing::{Thing as aliased};',
    ].join('\n'));
    for (const name of ['raw', 'bytes', 'cstr', 'commented', 'nested', 'false_alias', 'real', 'aliased']) {
      await writeFile(join(tempDir, 'src', `${name}.rs`), '');
    }
    const opts = { onlyFiles: ['raw', 'bytes', 'cstr', 'commented', 'nested', 'false_alias', 'real', 'aliased'].map(name => join(tempDir, 'src', `${name}.rs`)) };
    const first = await syncTargetModuleTree('rust', tempDir, logger, opts);
    expect(first.declarationsAdded).toBe(6);
    const content = await readFile(root, 'utf-8');
    for (const name of ['raw', 'bytes', 'cstr', 'commented', 'nested', 'false_alias']) expect(content).toContain(`pub mod ${name};`);
    expect(content.match(/pub mod real;/g)).toHaveLength(1);
    expect(content).not.toContain('pub mod aliased;');
    expect((await syncTargetModuleTree('rust', tempDir, logger, opts)).declarationsAdded).toBe(0);
  });

  describe('scaffoldCommand', () => {
    const units: CompilationUnitSpec[] = [{ id: 'core', name: 'Core', targetPath: '.', sourceFiles: [], dependsOn: [] }];
    const newResult = (): ScaffoldResult => ({ filesCreated: 0, dirsCreated: 0, filesSkipped: 0 });
    const shellSandbox = (calls: SandboxExecRequest[]): SandboxExecutor => ({
      confined: true,
      async exec(request) {
        calls.push(request);
        const res = await spawnWithTimeout('/bin/sh', ['-c', request.command], {
          cwd: request.cwd, env: { ...process.env, ...request.env }, timeout: request.timeoutMs, signal: request.signal,
        });
        return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, durationMs: res.duration, timedOut: res.killed && !res.cancelled, cancelled: res.cancelled };
      },
    });

    it('runs a configured command under offline-verify confinement instead of the built-in scaffolder, once per input', async () => {
      const calls: SandboxExecRequest[] = [];
      const sandbox = shellSandbox(calls);
      const cache = join(tempDir, 'cache');
      const output = join(tempDir, 'target');
      await mkdir(output);
      const pack = resolveTargetLanguagePack('rust', {
        rust: { scaffoldCommand: 'mkdir gen && printf %s "$AAMF_PROJECT_NAME" > gen/name.txt && cp "$AAMF_COMPILATION_UNITS_FILE" units.json' },
      });
      const opts = {
        outputPath: output, targetLanguage: 'rust', projectName: 'name with spaces', compilationUnits: units,
        sandbox, env: { LEASE: '1' }, writableRoots: [cache], commandTimeoutMs: 5000,
      };

      const first = newResult();
      await pack.scaffold!(opts, first, logger);
      expect(first).toEqual({ filesCreated: 2, dirsCreated: 1, filesSkipped: 0 });
      expect(await readFile(join(output, 'gen', 'name.txt'), 'utf-8')).toBe('name with spaces');
      expect(JSON.parse(await readFile(join(output, 'units.json'), 'utf-8'))).toEqual(units);
      await expect(stat(join(output, 'Cargo.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        shell: true, cwd: output, profile: 'offline-verify', writableRoots: [output, cache], timeoutMs: 5000,
        env: { LEASE: '1', AAMF_TARGET_LANGUAGE: 'rust', AAMF_COMPILATION_UNITS_FILE: join(output, '.aamf', 'compilation-units.json') },
      });

      await writeFile(join(output, 'gen', 'name.txt'), 'edited');
      const rerun = newResult();
      await pack.scaffold!(opts, rerun, logger);
      expect(rerun).toEqual({ filesCreated: 0, dirsCreated: 0, filesSkipped: 1 });
      expect(calls).toHaveLength(1);
      expect(await readFile(join(output, 'gen', 'name.txt'), 'utf-8')).toBe('edited');

      const changed = [{ ...units[0]!, name: 'Renamed' }];
      await expect(pack.scaffold!({ ...opts, compilationUnits: changed }, newResult(), logger)).rejects.toThrow(/exited 1/);
      expect(calls).toHaveLength(2);
      expect(JSON.parse(await readFile(join(output, '.aamf', 'compilation-units.json'), 'utf-8'))).toEqual(changed);
    });

    it('fails closed without confinement, on blank commands, and on command failure without falling back', async () => {
      const opts = { outputPath: tempDir, targetLanguage: 'zig', projectName: 'demo', compilationUnits: units };
      const failing = resolveTargetLanguagePack('zig', { zig: { scaffoldCommand: 'exit 7' } });
      await expect(failing.scaffold!(opts, newResult(), logger)).rejects.toThrow(/requires a host sandbox/);
      await expect(resolveTargetLanguagePack('zig', { zig: { scaffoldCommand: '  ' } }).scaffold!({ ...opts, sandbox: shellSandbox([]) }, newResult(), logger))
        .rejects.toThrow(/must not be blank/);
      const sandbox: SandboxExecutor = {
        confined: true,
        exec: async () => ({ exitCode: 7, stdout: '', stderr: 'hook failure', timedOut: false, durationMs: 1 }),
      };
      await expect(failing.scaffold!({ ...opts, sandbox }, newResult(), logger)).rejects.toThrow(/exited 7: hook failure/);
      await expect(stat(join(tempDir, 'README.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await readdir(join(tempDir, '.aamf'))).filter(name => name.startsWith('scaffold-'))).toEqual([]);
    });

    it('refuses to write hook state through links planted by the command', async () => {
      const outside = join(tempDir, 'outside');
      await writeFile(outside, 'original');
      const probe = join(tempDir, 'probe');
      await mkdir(probe);
      const opts = { targetLanguage: 'zig', projectName: 'demo', compilationUnits: units, sandbox: shellSandbox([]) };
      const run = async (outputPath: string, command: string) => {
        await resolveTargetLanguagePack('zig', { zig: { scaffoldCommand: command } }).scaffold!({ ...opts, outputPath }, newResult(), logger);
      };
      await run(probe, 'true');
      const [markerName] = (await readdir(join(probe, '.aamf'))).filter(name => name.startsWith('scaffold-'));
      expect(markerName).toMatch(/^scaffold-[0-9a-f]{64}\.done$/);
      for (const plant of [symlink, link]) {
        const output = join(tempDir, `target-${plant.name}`);
        await mkdir(join(output, '.aamf'), { recursive: true });
        await plant(outside, join(output, '.aamf', markerName!));
        await expect(run(output, 'true')).rejects.toThrow(/single regular inode/);
      }
      const swapped = join(tempDir, 'target-swapped');
      await mkdir(swapped);
      await expect(run(swapped, `rm -rf .aamf && ln -s "${tempDir}" .aamf`)).rejects.toThrow(/Unsafe scaffold state directory/);
      expect(await readFile(outside, 'utf-8')).toBe('original');
      expect((await readdir(tempDir)).filter(name => name.startsWith('scaffold-'))).toEqual([]);

      const linked = join(tempDir, 'linked-units');
      await mkdir(join(linked, '.aamf'), { recursive: true });
      await link(outside, join(linked, '.aamf', 'compilation-units.json'));
      await expect(run(linked, 'true')).rejects.toThrow(/single regular inode/);
      expect(await readFile(outside, 'utf-8')).toBe('original');
    });

    it('keeps built-in scaffolding from following planted symlinks', async () => {
      const outside = join(tempDir, 'outside.toml');
      const output = join(tempDir, 'target');
      await mkdir(output);
      await symlink(outside, join(output, 'Cargo.toml'));
      const result = newResult();
      await resolveTargetLanguagePack('rust').scaffold!({ outputPath: output, targetLanguage: 'rust', projectName: 'demo', compilationUnits: units }, result, logger);
      await expect(stat(outside)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(result.filesSkipped).toBe(1);
      await symlink(tempDir, join(output, 'linked'));
      await expect(resolveTargetLanguagePack('rust').scaffold!({
        outputPath: output, targetLanguage: 'rust', projectName: 'demo',
        compilationUnits: [{ id: 'linked', name: 'Linked', targetPath: 'linked', sourceFiles: [], dependsOn: [] }],
      }, newResult(), logger)).rejects.toThrow(/Unsafe scaffold directory/);
    });

    it('wires Stage 2 to the host sandbox and keeps hook state out of the baseline snapshot', async () => {
      const sandbox = shellSandbox([]);
      let scaffoldSandbox: SandboxExecutor | undefined;
      let matcher: ((path: string, isDir: boolean) => boolean) | undefined;
      const context = {
        sourceIndex: {}, proposal: { units: [] }, stateDir: join(tempDir, 'state'),
        spec: { projectName: 'demo', source: { path: tempDir, assets: [] }, target: { language: 'zig', commands: {} }, verification: { commandTimeoutMs: 1000 } },
        languagePack: { scaffold: async (opts: { sandbox?: SandboxExecutor }) => { scaffoldSandbox = opts.sandbox; } },
        sandbox, logger, excludeMatcher: (path: string) => path === 'excluded',
        progress: { setStage: () => {} },
        getGeneration: () => 0, getRunPlanHash: () => 'plan',
        gitRepo: {
          getTipCommit: async () => 'base', getCommitTree: async () => 'base-tree',
          writeTreeFromDir: async (_dir: string, m: (path: string, isDir: boolean) => boolean) => { matcher = m; throw new Error('snapshot reached'); },
        },
        worktreePool: { acquire: async () => ({ path: tempDir, env: {}, release: async () => {} }) },
      } as unknown as PipelineContext;
      await expect(runStage2(context)).rejects.toThrow('snapshot reached');
      expect(scaffoldSandbox).toBe(sandbox);
      expect(matcher!('.aamf', true)).toBe(true);
      expect(matcher!('.aamf/compilation-units.json', false)).toBe(true);
      expect(matcher!('excluded', false)).toBe(true);
      expect(matcher!('nested/.aamf/owned.txt', false)).toBe(false);
      expect(matcher!('generated.txt', false)).toBe(false);
      expect(isScaffoldStatePath('./.aamf/scaffold-x.done')).toBe(true);
    });
  });

  it('dispatches syncTargetModuleTree through the Language Pack hook', async () => {
    // Non-Rust language has no module sync hook -> no-op
    expect(resolveTargetLanguagePack('go').syncModuleTree).toBeUndefined();
    expect(await syncTargetModuleTree('go', tempDir, logger)).toEqual({
      cratesScanned: 0,
      filesUpdated: [],
      declarationsAdded: 0,
    });

    // Rust alias 'rs' dispatches to syncRustModuleTree
    await mkdir(join(tempDir, 'src'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n', 'utf-8');
    await writeFile(join(tempDir, 'src', 'lib.rs'), '//! Demo\n', 'utf-8');
    await writeFile(join(tempDir, 'src', 'codec.rs'), 'pub fn encode() {}\n', 'utf-8');

    const synced = await syncTargetModuleTree('rs', tempDir, logger, {
      onlyFiles: [join(tempDir, 'src', 'codec.rs')],
    });
    expect(synced.declarationsAdded).toBe(1);
    expect(await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8')).toContain('pub mod codec;');
  });

  it('provides v2 defaultCommands, cacheSeed, and valid policyPatterns across built-in packs', () => {
    const rust = resolveTargetLanguagePack('rs');
    expect(rust.defaultCommands).toEqual({
      build: 'cargo build --workspace',
      test: 'cargo test --workspace',
      unitBuild: 'cargo build -p {unit}',
      unitTest: 'cargo test -p {unit}',
      lint: 'cargo clippy --workspace --all-targets -- -D warnings',
      format: 'cargo fmt --all',
    });
    expect(rust.cacheSeed).toEqual({
      envVar: 'CARGO_TARGET_DIR',
      seedSubdir: 'cargo-target-seed',
      lockfiles: ['Cargo.lock', 'Cargo.toml'],
      stripPaths: ['.cargo-lock'],
    });
    expect(rust.policyPatterns?.prohibitedDepsManifestKey).toBe('dependencies');
    expect(rust.policyPatterns?.stubPatterns?.some(p => new RegExp(p).test('todo!("pending")'))).toBe(true);
    expect(rust.policyPatterns?.ffiPatterns?.some(p => new RegExp(p).test('extern "C" fn foo()'))).toBe(true);

    // Verify all primary built-in packs expose unit-templated defaultCommands and compilable regexes
    for (const id of ['rust', 'typescript', 'javascript', 'python', 'go', 'csharp', 'java', 'kotlin']) {
      const pack = resolveLanguageMetadata(id);
      expect(pack.defaultCommands?.build).toBeTruthy();
      expect(pack.defaultCommands?.test).toBeTruthy();
      expect(pack.defaultCommands?.unitBuild).toContain('{unit}');
      expect(pack.defaultCommands?.unitTest).toContain('{unit}');

      for (const pat of pack.policyPatterns?.stubPatterns ?? []) {
        expect(() => new RegExp(pat)).not.toThrow();
      }
      for (const pat of pack.policyPatterns?.ffiPatterns ?? []) {
        expect(() => new RegExp(pat)).not.toThrow();
      }
    }

    expect(resolveLanguageMetadata('go').cacheSeed?.envVar).toBe('GOCACHE');
    expect(resolveLanguageMetadata('typescript').cacheSeed?.envVar).toBe('NPM_CONFIG_CACHE');
    expect(resolveLanguageMetadata('python').cacheSeed?.envVar).toBe('PIP_CACHE_DIR');
    expect(resolveLanguageMetadata('csharp').cacheSeed?.envVar).toBe('NUGET_PACKAGES');
    expect(resolveLanguageMetadata('zig').cacheSeed?.envVar).toBe('ZIG_GLOBAL_CACHE_DIR');

    // Partial override merges defaultCommands and policyPatterns onto built-in pack
    const mergedRust = resolveLanguageMetadata('rust', {
      rust: {
        defaultCommands: { test: 'cargo nextest run --workspace' },
        policyPatterns: { prohibitedDepsManifestKey: 'workspace.dependencies' },
      },
    });
    expect(mergedRust.defaultCommands?.build).toBe('cargo build --workspace');
    expect(mergedRust.defaultCommands?.test).toBe('cargo nextest run --workspace');
    expect(mergedRust.policyPatterns?.prohibitedDepsManifestKey).toBe('workspace.dependencies');
    expect(mergedRust.policyPatterns?.stubPatterns).toEqual(rust.policyPatterns?.stubPatterns);

    expect(isExcludedManagedDir('target', new Set(['Cargo.toml']))).toBe(true);
    expect(isExcludedManagedDir('target', new Set(['README.md']))).toBe(false);
  });
});
