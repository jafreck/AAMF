import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  COMMON_GITIGNORE,
  formatTargetLanguagePromptHints,
  getBuildOutputMarkers,
  getProtectedManifestExtensions,
  getProtectedManifestNames,
  getTargetExcludedDirs,
  getTargetIndexExcludeGlobs,
  getUnitRootBarrelRelPaths,
  isProtectedManifestFilename,
  listBuiltInLanguageIds,
  normalizeLanguageId,
  renderGitignoreForLanguage,
  resolveLanguageMetadata,
  resolveTargetLanguagePack,
  syncTargetModuleTree,
  syncTransactionAddedTargetModules,
  type LanguagePackOverrides,
} from '../../src/languages/index.js';
import { generateScaffold } from '../../src/core/scaffold.js';
import { estimateLinesPerStub } from '../../src/core/scc-splitter.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import {
  mapSourceToTargetForUnit,
  remapTasksFromInterfaceContracts,
} from '../../src/core/task-projector.js';
import { isExcludedManagedDir, TargetChangeSetManager } from '../../src/core/target-change-set.js';
import type { CompilationUnit, MigrationTask } from '../../src/agents/types.js';
import { createSilentLogger } from '../helpers/mocks.js';

describe('Declarative Language Pack Registry', () => {
  let tempDir: string;
  let logger: ReturnType<typeof createSilentLogger>;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-lang-pack-'));
    logger = createSilentLogger(tempDir);
  });

  afterEach(async () => {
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
    expect(estimateLinesPerStub('nim', customPacks)).toBe(3);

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

    const hints = formatTargetLanguagePromptHints('nimlang', customPacks);
    expect(hints).toContain('packages/core (Nimble package)');
    expect(hints).toContain('test_*.nim');
    expect(hints).toContain('Nim ref/value types');

    // Task projector respects custom sourceExtension, usesSrcSubdir, protected manifests, and root barrels
    const unit: CompilationUnit = {
      id: 'core',
      name: 'Core',
      targetPath: 'packages/core',
      sourceFiles: ['src/codec.c'],
      dependsOn: [],
    };
    const projected = mapSourceToTargetForUnit(
      'src/codec.c',
      'nim',
      '/out',
      '/src',
      unit,
      customPacks,
    );
    expect(projected).toBe('/out/packages/core/src/codec.nim');

    const task: MigrationTask = {
      id: 'task-0-0',
      name: 'codec',
      sourceFiles: ['src/codec.c'],
      targetFiles: [projected],
      knowledgeBaseRef: 'kb/codec',
      dependencies: [],
      complexity: 'simple',
      description: 'Migrate codec',
      acceptanceCriteria: [],
      parityChecks: [],
      compilationUnit: 'core',
    };
    const remapped = remapTasksFromInterfaceContracts({
      tasks: [task],
      contracts: [{
        unitId: 'core',
        targetPath: 'packages/core',
        sourceFileMappings: { 'src/codec.c': 'packages/core/project.nimble' }, // protected manifest -> ignored
        symbolTargetMappings: [{
          taskId: 'task-0-0',
          sourceFile: 'src/codec.c',
          targetFile: 'packages/core/src/lib.nim', // unit root barrel -> rejected
        }],
      }],
      units: [unit],
      targetLanguage: 'nim',
      sourceRoot: '/src',
      outputPath: '/out',
      customPacks,
    });
    expect(remapped.remappedTaskCount).toBe(0);
    expect(remapped.tasks[0]!.targetFiles).toEqual([projected]);
  });

  it('uses the same pack exclusions for worker capture, promotion, and resume checks', async () => {
    const repo = join(await realpath(tempDir), 'target'), state = join(await realpath(tempDir), 'state');
    const worker = join(state, 'workspaces', 'task1');
    const nativeGit = await NativeGitRun.open({
      targetRoot: repo,
      stateDir: state,
      projectName: 'nim-pack-test',
      authorName: 'AAMF Migration Bot',
      authorEmail: 'aamf@local.invalid',
      autoInit: true,
    }, false);
    const target = nativeGit.controlDir;
    const manager = new TargetChangeSetManager(target, state, logger, { nim: { excludedDirs: ['nimcache'] } }, nativeGit);
    const verified = await nativeGit.verified();
    await manager.materializeTreeToDirectory(verified.tree, target, verified.commit);
    await mkdir(join(target, 'nimcache'), { recursive: true });
    await writeFile(join(target, 'nimcache', 'cache'), 'canonical cache');
    await writeFile(join(target, 'code.nim'), 'before');
    const before = await manager.captureSnapshotTree();
    await manager.materializeTreeToDirectory(before, worker);
    await mkdir(join(worker, 'nimcache'));
    await writeFile(join(worker, 'nimcache', 'cache'), 'worker cache');
    await writeFile(join(worker, 'code.nim'), 'after');
    const after = await manager.captureSnapshotTreeFrom(worker);
    expect((await manager.diffTrees(before, after)).allChanged).toEqual(['code.nim']);
    await manager.materializeTreeToDirectory(after, target);
    expect(await manager.matchesSnapshotTree(after)).toBe(true);
    expect(await readFile(join(target, 'code.nim'), 'utf8')).toBe('after');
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

    expect(formatTargetLanguagePromptHints(undefined)).toBe('');
    expect(formatTargetLanguagePromptHints('   ')).toBe('');
    expect(formatTargetLanguagePromptHints('brainfuck')).toBe('');
    expect(renderGitignoreForLanguage('brainfuck')).toBe(COMMON_GITIGNORE);
  });

  it('scaffolds Python packages idiomatically via the built-in python pack', async () => {
    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core Package', targetPath: 'mylib/core', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'cli', name: 'CLI Package', targetPath: 'mylib/cli', sourceFiles: ['b.c'], dependsOn: ['core'] },
    ];
    const result = await generateScaffold({
      outputPath: tempDir,
      targetLanguage: 'py',
      projectName: 'sample-py',
      compilationUnits: units,
    }, logger);

    expect(result.filesCreated).toBe(3);
    const pyproject = await readFile(join(tempDir, 'pyproject.toml'), 'utf-8');
    expect(pyproject).toContain('name = "sample-py"');
    expect(await readFile(join(tempDir, 'mylib/core/__init__.py'), 'utf-8')).toBe('"""Core Package."""\n');
    expect(await readFile(join(tempDir, 'mylib/cli/__init__.py'), 'utf-8')).toBe('"""CLI Package."""\n');
    expect((await stat(join(tempDir, 'tests'))).isDirectory()).toBe(true);
  });

  it('executes custom languages.<id>.scaffoldCommand with AAMF env vars and propagates failures', async () => {
    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'src/core', sourceFiles: ['a.c'], dependsOn: [] },
    ];
    const unitsFile = join(tempDir, 'compilation-units.json');
    await writeFile(unitsFile, JSON.stringify(units), 'utf-8');

    const customPacks: LanguagePackOverrides = {
      zig: {
        scaffoldCommand: 'node -e "const fs=require(\'fs\'); fs.writeFileSync(\'build.zig\', process.env.AAMF_PROJECT_NAME + \':\' + process.env.AAMF_TARGET_LANGUAGE + \':\' + process.env.AAMF_COMPILATION_UNITS_FILE)"',
      },
    };
    await generateScaffold({
      outputPath: tempDir,
      targetLanguage: 'zig',
      projectName: 'zig-demo',
      compilationUnits: units,
      customPacks,
      compilationUnitsFile: unitsFile,
    }, logger);

    const generated = await readFile(join(tempDir, 'build.zig'), 'utf-8');
    expect(generated).toBe(`zig-demo:zig:${unitsFile}`);

    // Failing custom scaffoldCommand throws with exit code and detail
    await expect(generateScaffold({
      outputPath: tempDir,
      targetLanguage: 'zig',
      projectName: 'zig-demo',
      compilationUnits: units,
      customPacks: { zig: { scaffoldCommand: 'node -e "console.error(\'boom\'); process.exit(2)"' } },
    }, logger)).rejects.toThrow(/Custom scaffoldCommand for "zig" failed.*exit 2.*boom/);
  });

  it('dispatches syncTargetModuleTree and syncTransactionAddedTargetModules through the Language Pack hook', async () => {
    // Non-Rust language has no module sync hook -> no-op
    expect(resolveTargetLanguagePack('go').syncModuleTree).toBeUndefined();
    expect(await syncTargetModuleTree('go', tempDir, logger)).toEqual({
      cratesScanned: 0,
      filesUpdated: [],
      declarationsAdded: 0,
    });
    expect(await syncTransactionAddedTargetModules('go', tempDir, undefined, logger)).toEqual({
      cratesScanned: 0,
      filesUpdated: [],
      declarationsAdded: 0,
    });

    // Rust alias 'rs' dispatches to syncRustModuleTree
    await mkdir(join(tempDir, 'src'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n', 'utf-8');
    await writeFile(join(tempDir, 'src', 'lib.rs'), '//! Demo\n', 'utf-8');
    await writeFile(join(tempDir, 'src', 'codec.rs'), 'pub fn encode() {}\n', 'utf-8');

    // Fail-closed when no active transaction exists
    const skipped = await syncTransactionAddedTargetModules('rs', tempDir, undefined, logger);
    expect(skipped.declarationsAdded).toBe(0);

    // Syncs newly added file inside active transaction
    const synced = await syncTransactionAddedTargetModules(
      'rs',
      tempDir,
      { listAddedFilesInActiveTransaction: async () => [join(tempDir, 'src', 'codec.rs')] },
      logger,
    );
    expect(synced.declarationsAdded).toBe(1);
    expect(await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8')).toContain('pub mod codec;');
  });
});
