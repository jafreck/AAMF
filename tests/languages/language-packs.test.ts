import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import {
  COMMON_GITIGNORE,
  getBuildOutputMarkers,
  getProtectedManifestExtensions,
  getProtectedManifestNames,
  getTargetExcludedDirs,
  getTargetIndexExcludeGlobs,
  getUnitRootBarrelRelPaths,
  isScaffoldStatePath,
  isExcludedManagedDir,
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
import type { CompilationUnitSpec } from '../../src/spec/contracts.js';
import type { SandboxExecRequest, SandboxExecutor } from '../../src/spec/contracts.js';
import { Logger } from '../../src/logging/logger.js';
import { spawnWithTimeout } from '../../src/util/process.js';
import { GitWorkspaceRepo } from '../../src/workspace/git-repo.js';
import { createLanguageExcludeMatcher } from '../../src/workspace/paths.js';
import { runStage2 } from '../../src/pipeline/stages/stage2/index.js';
import type { PipelineContext } from '../../src/pipeline/runtime/context.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'languages-tests', 'language-packs');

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

  it('runs a configured scaffold command under confinement and keeps it idempotent', async () => {
    const outputPath = join(tempDir, 'custom target');
    const cache = join(tempDir, 'cache');
    await mkdir(outputPath);
    await mkdir(cache);
    const calls: SandboxExecRequest[] = [];
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(request) {
        calls.push(request);
        const res = await spawnWithTimeout('/bin/sh', ['-c', request.command], {
          cwd: request.cwd,
          env: { ...process.env, ...request.env },
          timeout: request.timeoutMs,
          signal: request.signal,
        });
        return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, durationMs: res.duration, timedOut: res.killed && !res.cancelled, cancelled: res.cancelled };
      },
    };
    const command = `printf '%s' "$AAMF_PROJECT_NAME" > generated.txt && cat "{compilationUnitsFile}" > units.json`;
    const pack = resolveTargetLanguagePack('rust', { rust: { scaffoldCommand: command } });
    const opts = {
      outputPath, targetLanguage: 'rust', projectName: 'name with spaces', compilationUnits: [{ id: 'core', name: 'Core', targetPath: '.', sourceFiles: [], dependsOn: [] }],
      compilationUnitsFile: join(outputPath, 'input units.json'), resolvedPath: '/custom/bin:/bin', sandbox, writableRoots: [cache], commandTimeoutMs: 5000,
    };
    const first = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };
    await pack.scaffold!(opts, first, logger);
    expect(first.filesCreated).toBe(2);
    expect(await readFile(join(outputPath, 'generated.txt'), 'utf-8')).toBe('name with spaces');
    expect(JSON.parse(await readFile(join(outputPath, 'units.json'), 'utf-8'))).toEqual(opts.compilationUnits);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ shell: true, cwd: outputPath, profile: 'offline-verify', writableRoots: [outputPath, cache], timeoutMs: 5000, env: { PATH: '/custom/bin:/bin', AAMF_COMPILATION_UNITS_FILE: opts.compilationUnitsFile } });
    await expect(readFile(join(outputPath, 'Cargo.toml'))).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(join(outputPath, 'generated.txt'), 'preserved');
    const second = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };
    await pack.scaffold!(opts, second, logger);
    expect(second).toEqual({ filesCreated: 0, dirsCreated: 0, filesSkipped: 1 });
    expect(await readFile(join(outputPath, 'generated.txt'), 'utf-8')).toBe('preserved');
    expect(calls).toHaveLength(1);

    const generic = resolveTargetLanguagePack('custom', { custom: { scaffoldCommand: 'printf generic > generic.txt' } });
    await generic.scaffold!({ ...opts, targetLanguage: 'custom', compilationUnitsFile: undefined }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
    expect(await readFile(join(outputPath, 'generic.txt'), 'utf-8')).toBe('generic');

    const positional = resolveTargetLanguagePack('positional', { positional: { scaffoldCommand: 'cat > positional.json' } });
    await positional.scaffold!({ ...opts, targetLanguage: 'positional' }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
    expect(JSON.parse(await readFile(join(outputPath, 'positional.json'), 'utf-8'))).toEqual(opts.compilationUnits);
  });

  it('fails closed for missing confinement, unsafe unit paths, and failed custom commands without fallback', async () => {
    const opts = { outputPath: tempDir, targetLanguage: 'rust', projectName: 'demo', compilationUnits: [{ id: 'core', name: 'Core', targetPath: '.', sourceFiles: [], dependsOn: [] }] };
    const result = () => ({ filesCreated: 0, dirsCreated: 0, filesSkipped: 0 });
    const failing = resolveTargetLanguagePack('rust', { rust: { scaffoldCommand: 'exit 7' } });
    await expect(failing.scaffold!(opts, result(), logger)).rejects.toThrow(/requires a host sandbox/);
    const sandbox: SandboxExecutor = {
      confined: true,
      exec: async () => ({ exitCode: 7, stdout: '', stderr: 'hook failure', timedOut: false, durationMs: 1 }),
    };
    await expect(failing.scaffold!({ ...opts, sandbox }, result(), logger)).rejects.toThrow(/exited 7: hook failure/);
    await expect(readFile(join(tempDir, 'Cargo.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(failing.scaffold!({ ...opts, sandbox, compilationUnitsFile: join(tempDir, '..', 'outside.json') }, result(), logger)).rejects.toThrow(/outside the target worktree/);
    await expect(resolveTargetLanguagePack('rust', { rust: { scaffoldCommand: 'echo "unterminated' } }).scaffold!({ ...opts, sandbox }, result(), logger)).rejects.toThrow(/unterminated quote/);
    await expect(resolveTargetLanguagePack('rust', { rust: { scaffoldCommand: '  ' } }).scaffold!({ ...opts, sandbox }, result(), logger)).rejects.toThrow(/must not be blank/);
    await expect(resolveTargetLanguagePack('rust').scaffold!({ ...opts, compilationUnits: [{ ...opts.compilationUnits[0]!, targetPath: '../outside' }] }, result(), logger)).rejects.toThrow(/outside the target worktree/);
    await expect(resolveTargetLanguagePack('custom').scaffold!({ ...opts, targetLanguage: 'custom' }, result(), logger)).resolves.toBeUndefined();
    expect(await readFile(join(tempDir, 'README.md'), 'utf-8')).toContain('Core');
  });

  it('scaffolds JavaScript separately from TypeScript with ESM entrypoints and no TypeScript manifests', async () => {
    const jsDir = join(tempDir, 'js');
    const tsDir = join(tempDir, 'ts');
    await mkdir(jsDir);
    await mkdir(tsDir);
    const units = [
      { id: 'root', name: 'Root', targetPath: '.', sourceFiles: [], dependsOn: [] },
      { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: [], dependsOn: [] },
      { id: 'cli', name: 'CLI', targetPath: 'packages/cli', sourceFiles: [], dependsOn: ['core'] },
    ];
    for (const [language, path] of [['javascript', jsDir], ['typescript', tsDir]]) {
      const opts = { outputPath: path!, targetLanguage: language!, projectName: 'demo', compilationUnits: units };
      const pack = resolveTargetLanguagePack(language!);
      const result = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };
      await pack.scaffold!(opts, result, logger);
      const next = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };
      await pack.scaffold!(opts, next, logger);
      expect(next.filesCreated).toBe(0);
      expect(next.filesSkipped).toBeGreaterThan(0);
    }
    const root = JSON.parse(await readFile(join(jsDir, 'package.json'), 'utf-8'));
    expect(root).toMatchObject({ type: 'module', main: 'src/index.js', exports: './src/index.js', workspaces: ['packages/core', 'packages/cli'] });
    expect(root.scripts.build).toContain('node --check');
    expect(JSON.parse(await readFile(join(jsDir, 'packages/cli/package.json'), 'utf-8'))).toMatchObject({ main: 'src/index.js', dependencies: { '@demo/core': '*' } });
    expect(await readFile(join(jsDir, 'packages/core/src/index.js'), 'utf-8')).toBe('');
    await expect(readFile(join(jsDir, 'tsconfig.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(jsDir, 'packages/core/tsconfig.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(tsDir, 'tsconfig.json'), 'utf-8')).compilerOptions.strict).toBe(true);

    const single = join(tempDir, 'js-single');
    await mkdir(single);
    await resolveTargetLanguagePack('js').scaffold!({ outputPath: single, targetLanguage: 'js', projectName: 'single', compilationUnits: [units[0]!] }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
    expect(JSON.parse(await readFile(join(single, 'package.json'), 'utf-8'))).toMatchObject({ name: 'single', scripts: { build: 'node --check src/index.js' } });
    expect(await readFile(join(single, 'src/index.js'), 'utf-8')).toBe('');
  });

  it('excludes hook state from target Git snapshots without hiding generated target files', async () => {
    const output = join(tempDir, 'target');
    const gitRoot = join(tempDir, 'repo');
    await mkdir(output);
    await mkdir(gitRoot);
    const repo = new GitWorkspaceRepo({ targetRoot: gitRoot, stateDir: join(tempDir, 'git-state'), runId: 'scaffold-state', autoInit: true });
    const sandbox: SandboxExecutor = {
      confined: true,
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 0 }),
    };
    const pack = resolveTargetLanguagePack('rust', { rust: { scaffoldCommand: 'true' } });
    await pack.scaffold!({ outputPath: output, targetLanguage: 'rust', projectName: 'demo', compilationUnits: [], sandbox }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
    await writeFile(join(output, 'generated.txt'), 'keep');
    await mkdir(join(output, 'nested', '.aamf'), { recursive: true });
    await writeFile(join(output, 'nested', '.aamf', 'owned.txt'), 'keep nested');
    const state = await readdir(join(output, '.aamf'));
    expect(state).toHaveLength(2);
    expect(state).toEqual(expect.arrayContaining([expect.stringMatching(/^scaffold-/), 'compilation-units.json']));
    const baseMatcher = createLanguageExcludeMatcher(pack);
    const unfiltered = await repo.readTreeEntries(await repo.writeTreeFromDir(output, baseMatcher));
    expect(unfiltered.has('.aamf/compilation-units.json')).toBe(true);
    expect(isScaffoldStatePath('.aamf/compilation-units.json')).toBe(true);
    expect(isScaffoldStatePath('nested/.aamf/owned.txt')).toBe(false);
    let snapshot: string[] = [];
    let released = false;
    const context = {
      sourceIndex: {}, proposal: { units: [] }, stateDir: join(tempDir, 'stage-state'),
      spec: { projectName: 'demo', source: { path: tempDir, assets: [] }, target: { language: 'rust', commands: {} }, verification: { commandTimeoutMs: 1000 } },
      languagePack: pack, sandbox, logger, excludeMatcher: baseMatcher,
      progress: { setStage: () => {} },
      getGeneration: () => 0, getRunPlanHash: () => 'plan',
      gitRepo: {
        getTipCommit: async () => 'base', getCommitTree: async () => 'base-tree',
        writeTreeFromDir: async (dir: string, matcher: (path: string, isDir: boolean) => boolean) => {
          const oid = await repo.writeTreeFromDir(dir, matcher);
          snapshot = [...(await repo.readTreeEntries(oid)).keys()];
          throw new Error('snapshot reached');
        },
      },
      worktreePool: { acquire: async () => ({ path: output, env: {}, release: async () => { released = true; } }) },
    } as unknown as PipelineContext;
    await expect(runStage2(context)).rejects.toThrow('snapshot reached');
    expect(snapshot).toEqual(['generated.txt', 'nested/.aamf/owned.txt']);
    expect(released).toBe(true);
  });

  it('honors per-call custom scaffold commands with unconfigured built-in and generic packs', async () => {
    const units = [{ id: 'core', name: 'Core', targetPath: '.', sourceFiles: [], dependsOn: [] }];
    const calls: SandboxExecRequest[] = [];
    const sandbox: SandboxExecutor = {
      confined: true,
      exec: async request => {
        calls.push(request);
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 0 };
      },
    };
    for (const language of ['rust', 'custom']) {
      const dir = join(tempDir, language);
      await mkdir(dir);
      await resolveTargetLanguagePack(language).scaffold!({
        outputPath: dir, targetLanguage: language, projectName: 'demo', compilationUnits: units,
        customPacks: { [language]: { scaffoldCommand: 'echo hook' } }, sandbox,
      }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
      expect(await readdir(dir)).toEqual(['.aamf']);
    }
    expect(calls.map(call => call.command)).toEqual(['echo hook', 'echo hook']);
  });

  it('refreshes a changed units-file destination without reusing an earlier marker', async () => {
    const calls: SandboxExecRequest[] = [];
    const sandbox: SandboxExecutor = {
      confined: true,
      exec: async request => {
        calls.push(request);
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 0 };
      },
    };
    const opts = { outputPath: tempDir, targetLanguage: 'rust', projectName: 'demo', compilationUnits: [{ id: 'core', name: 'Core', targetPath: '.', sourceFiles: [], dependsOn: [] }], sandbox };
    const pack = resolveTargetLanguagePack('rust', { rust: { scaffoldCommand: 'echo hook' } });
    const first = join(tempDir, 'first.json');
    const second = join(tempDir, 'second.json');
    await pack.scaffold!({ ...opts, compilationUnitsFile: first }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
    await pack.scaffold!({ ...opts, compilationUnitsFile: second }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
    expect(calls).toHaveLength(2);
    expect(await readFile(first, 'utf-8')).toBe(await readFile(second, 'utf-8'));
    expect(JSON.parse(await readFile(second, 'utf-8'))).toEqual(opts.compilationUnits);
    await rm(second);
    await pack.scaffold!({ ...opts, compilationUnitsFile: second }, { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger);
    expect(await readFile(second, 'utf-8')).toBe(await readFile(first, 'utf-8'));
    expect(calls).toHaveLength(2);
  });

  it('rejects hard links and symlinks and pins overwrite writes without corrupting shared inodes', async () => {
    const output = join(tempDir, 'target');
    await mkdir(output);
    const outside = join(tempDir, 'outside');
    await writeFile(outside, 'original');
    const units = [{ id: 'core', name: 'Core', targetPath: '.', sourceFiles: [], dependsOn: [] }];
    const opts = { outputPath: output, targetLanguage: 'rust', projectName: 'demo', compilationUnits: units };
    const result = () => ({ filesCreated: 0, dirsCreated: 0, filesSkipped: 0 });
    const manifest = join(output, 'Cargo.toml');
    await link(outside, manifest);
    await expect(resolveTargetLanguagePack('rust').scaffold!(opts, result(), logger)).rejects.toThrow(/single regular inode/);
    expect(await readFile(outside, 'utf-8')).toBe('original');
    await rm(manifest);
    await symlink(outside, manifest);
    await expect(resolveTargetLanguagePack('rust').scaffold!(opts, result(), logger)).rejects.toThrow(/symlink/);
    await rm(manifest);

    const sandbox: SandboxExecutor = { confined: true, exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 0 }) };
    const pack = resolveTargetLanguagePack('rust', { rust: { scaffoldCommand: 'true' } });
    const unitsFile = join(output, 'units.json');
    await link(outside, unitsFile);
    await expect(pack.scaffold!({ ...opts, sandbox, compilationUnitsFile: unitsFile }, result(), logger)).rejects.toThrow(/single regular inode/);
    expect(await readFile(outside, 'utf-8')).toBe('original');
    await rm(unitsFile);
    await symlink(outside, unitsFile);
    await expect(pack.scaffold!({ ...opts, sandbox, compilationUnitsFile: unitsFile }, result(), logger)).rejects.toThrow(/symlink/);
    await rm(unitsFile);
    await writeFile(unitsFile, 'old-content-that-is-longer-than-the-new-content');
    await pack.scaffold!({ ...opts, sandbox, compilationUnitsFile: unitsFile }, result(), logger);
    expect(JSON.parse(await readFile(unitsFile, 'utf-8'))).toEqual(units);
    expect(await readFile(outside, 'utf-8')).toBe('original');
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
