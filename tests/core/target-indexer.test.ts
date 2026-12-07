import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TargetIndexer } from '../../src/core/target-indexer.js';
import { createSilentLogger } from '../helpers/mocks.js';

describe('TargetIndexer', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-target-indexer-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('starts with isBuilt = false', () => {
    const logger = createSilentLogger(tempDir);
    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, tempDir, logger);
    expect(indexer.isBuilt).toBe(false);
  });

  it('markBuilt sets isBuilt without building', () => {
    const logger = createSilentLogger(tempDir);
    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, tempDir, logger);
    indexer.markBuilt();
    expect(indexer.isBuilt).toBe(true);
  });

  it('build() creates DB and sets isBuilt', async () => {
    const logger = createSilentLogger(tempDir);
    const rootDir = join(tempDir, 'src');
    await mkdir(rootDir, { recursive: true });
    await writeFile(join(rootDir, 'main.rs'), 'fn main() { println!("hello"); }\n');

    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, rootDir, logger);
    await indexer.build();
    expect(indexer.isBuilt).toBe(true);

    // Verify DB exists and has content
    const { openReadOnly, listFiles } = await import('@jafreck/lore');
    const db = openReadOnly(dbPath);
    try {
      const files = listFiles(db);
      expect(files.length).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  it('updateForFiles() triggers full build on first call', async () => {
    const logger = createSilentLogger(tempDir);
    const rootDir = join(tempDir, 'src');
    await mkdir(rootDir, { recursive: true });
    await writeFile(join(rootDir, 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');

    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, rootDir, logger);

    await indexer.updateForFiles([join(rootDir, 'lib.rs')]);
    expect(indexer.isBuilt).toBe(true);
  });

  it('updateForFiles() incrementally updates after first build', async () => {
    const logger = createSilentLogger(tempDir);
    const rootDir = join(tempDir, 'src');
    await mkdir(rootDir, { recursive: true });
    await writeFile(join(rootDir, 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');

    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, rootDir, logger);

    // First update — full build
    await indexer.updateForFiles([join(rootDir, 'lib.rs')]);

    // Add a new file
    await writeFile(join(rootDir, 'util.rs'), 'pub fn double(x: i32) -> i32 { x * 2 }\n');

    // Incremental update
    await indexer.updateForFiles([join(rootDir, 'util.rs')]);

    const { openReadOnly, listFiles } = await import('@jafreck/lore');
    const db = openReadOnly(dbPath);
    try {
      const files = listFiles(db);
      expect(files.length).toBeGreaterThanOrEqual(2);
    } finally {
      db.close();
    }
  });

  it('updateForFiles() with empty array is a no-op', async () => {
    const logger = createSilentLogger(tempDir);
    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, tempDir, logger);

    await indexer.updateForFiles([]);
    expect(indexer.isBuilt).toBe(false);
  });

  it('onFirstBuild callback fires after first build', async () => {
    const logger = createSilentLogger(tempDir);
    const rootDir = join(tempDir, 'src');
    await mkdir(rootDir, { recursive: true });
    await writeFile(join(rootDir, 'main.rs'), 'fn main() {}\n');

    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, rootDir, logger);

    let callbackFired = false;
    indexer.setOnFirstBuild(async () => { callbackFired = true; });

    await indexer.updateForFiles([join(rootDir, 'main.rs')]);
    expect(callbackFired).toBe(true);
  });

  it('onFirstBuild callback fires only once', async () => {
    const logger = createSilentLogger(tempDir);
    const rootDir = join(tempDir, 'src');
    await mkdir(rootDir, { recursive: true });
    await writeFile(join(rootDir, 'main.rs'), 'fn main() {}\n');

    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, rootDir, logger);

    let callCount = 0;
    indexer.setOnFirstBuild(async () => { callCount++; });

    await indexer.updateForFiles([join(rootDir, 'main.rs')]);
    await writeFile(join(rootDir, 'lib.rs'), 'pub fn foo() {}\n');
    await indexer.updateForFiles([join(rootDir, 'lib.rs')]);

    expect(callCount).toBe(1);
  });

  it('serializes overlapping initial and incremental updates without dropping files', async () => {
    const logger = createSilentLogger(tempDir);
    let releaseBuild!: () => void;
    const buildBarrier = new Promise<void>(resolve => { releaseBuild = resolve; });
    let buildStarted!: () => void;
    const started = new Promise<void>(resolve => { buildStarted = resolve; });
    let active = 0;
    let peak = 0;
    const build = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      buildStarted();
      await buildBarrier;
      active--;
    });
    const update = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      active--;
    });
    const factory = vi.fn().mockResolvedValue({ build, update });
    const indexer = new TargetIndexer(join(tempDir, 'target.db'), tempDir, logger, factory);

    const first = indexer.updateForFiles(['a.ts']);
    await started;
    let secondResolved = false;
    const second = indexer.updateForFiles(['b.ts']).then(() => { secondResolved = true; });
    expect(secondResolved).toBe(false);
    releaseBuild();
    await Promise.all([first, second]);

    expect(build).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(['b.ts']);
    expect(peak).toBe(1);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('is retryable after a failed first build', async () => {
    const logger = createSilentLogger(tempDir);
    const firstBuilder = { build: vi.fn().mockRejectedValue(new Error('build failed')), update: vi.fn() };
    const secondBuilder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn() };
    const factory = vi.fn()
      .mockResolvedValueOnce(firstBuilder)
      .mockResolvedValueOnce(secondBuilder);
    const indexer = new TargetIndexer(join(tempDir, 'target.db'), tempDir, logger, factory);

    await expect(indexer.updateForFiles(['a.ts'])).rejects.toThrow('build failed');
    expect(indexer.isBuilt).toBe(false);
    await expect(indexer.updateForFiles(['b.ts'])).resolves.toBeUndefined();

    expect(indexer.isBuilt).toBe(true);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(secondBuilder.build).toHaveBeenCalledTimes(1);
  });

  it('invokes the first-build callback once even when the callback fails', async () => {
    const logger = createSilentLogger(tempDir);
    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      join(tempDir, 'target.db'), tempDir, logger, vi.fn().mockResolvedValue(builder),
    );
    const callback = vi.fn().mockRejectedValue(new Error('callback failed'));
    indexer.setOnFirstBuild(callback);

    await expect(indexer.updateForFiles(['a.ts'])).rejects.toThrow('callback failed');
    expect(indexer.isBuilt).toBe(true);
    await expect(indexer.updateForFiles(['b.ts'])).resolves.toBeUndefined();

    expect(callback).toHaveBeenCalledTimes(1);
    expect(builder.build).toHaveBeenCalledTimes(1);
    expect(builder.update).toHaveBeenCalledWith(['b.ts']);
  });

  it('excludes target build-cache directories by default and forwards execution options', async () => {
    const logger = createSilentLogger(tempDir);
    const rootDir = join(tempDir, 'target-proj');
    await mkdir(join(rootDir, 'src'), { recursive: true });
    await mkdir(join(rootDir, 'node_modules', 'dep'), { recursive: true });
    await mkdir(join(rootDir, 'target', 'debug'), { recursive: true });
    await mkdir(join(rootDir, 'dist'), { recursive: true });
    await writeFile(join(rootDir, 'src', 'index.ts'), 'export const answer = 42;\n');
    await writeFile(join(rootDir, 'node_modules', 'dep', 'index.ts'), 'export const dep = 1;\n');
    await writeFile(join(rootDir, 'target', 'debug', 'gen.rs'), 'fn gen() {}\n');
    await writeFile(join(rootDir, 'dist', 'index.js'), 'export const answer = 42;\n');

    const dbPath = join(tempDir, 'target.db');
    const indexer = new TargetIndexer(dbPath, rootDir, logger);
    await indexer.build();

    const { openReadOnly, listFiles } = await import('@jafreck/lore');
    const db = openReadOnly(dbPath);
    try {
      const paths = listFiles(db).map(f => f.path);
      expect(paths.some(p => p.endsWith('src/index.ts'))).toBe(true);
      expect(paths.some(p => p.includes('node_modules/'))).toBe(false);
      expect(paths.some(p => p.includes('target/debug/'))).toBe(false);
      expect(paths.some(p => p.includes('dist/'))).toBe(false);
    } finally {
      db.close();
    }

    const factory = vi.fn().mockResolvedValue({ build: vi.fn(), update: vi.fn() });
    const execOptions = { execution: { allowSubprocessExecution: true }, excludeGlobs: ['generated/**'] };
    const withOpts = new TargetIndexer(join(tempDir, 't2.db'), rootDir, logger, factory, execOptions);
    await withOpts.build();
    expect(factory).toHaveBeenCalledWith(join(tempDir, 't2.db'), rootDir, execOptions);
  });

  it('rebuildWithScip() creates a fresh SCIP builder when allowSubprocessExecution is true and keeps updateForFiles incremental', async () => {
    const logger = createSilentLogger(tempDir);
    const scipBuilder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn() };
    const tsBuilder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const factory = vi.fn().mockImplementation(async (_db, _root, opts) => (
      opts?.scip ? scipBuilder : tsBuilder
    ));
    const onFirstBuild = vi.fn().mockResolvedValue(undefined);
    const dbPath = join(tempDir, 'scip.db');
    const execOptions = { execution: { allowSubprocessExecution: true } };
    const indexer = new TargetIndexer(dbPath, tempDir, logger, factory, execOptions);
    indexer.setOnFirstBuild(onFirstBuild);

    await indexer.rebuildWithScip();
    expect(indexer.isBuilt).toBe(true);
    expect(scipBuilder.build).toHaveBeenCalledTimes(1);
    expect(tsBuilder.build).not.toHaveBeenCalled();
    expect(onFirstBuild).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith(dbPath, tempDir, { ...execOptions, scip: true });

    // Subsequent intra-unit update uses tree-sitter incremental builder without scip
    await indexer.updateForFiles(['src/mod.ts']);
    expect(tsBuilder.update).toHaveBeenCalledWith(['src/mod.ts']);
    expect(factory).toHaveBeenLastCalledWith(dbPath, tempDir, execOptions);
  });

  it('rebuildWithScip() uses tree-sitter build when allowSubprocessExecution is not enabled', async () => {
    const logger = createSilentLogger(tempDir);
    const tsBuilder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn() };
    const factory = vi.fn().mockResolvedValue(tsBuilder);
    const dbPath = join(tempDir, 'no-scip.db');
    const indexer = new TargetIndexer(dbPath, tempDir, logger, factory, {
      execution: { allowSubprocessExecution: false },
    });

    await indexer.rebuildWithScip();
    expect(indexer.isBuilt).toBe(true);
    expect(tsBuilder.build).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]![2]?.scip).toBeUndefined();
    expect(indexer.isScipFresh).toBe(false);
  });

  it('rebuildWithScip() falls back gracefully to tree-sitter build when SCIP fails', async () => {
    const logger = createSilentLogger(tempDir);
    const warnSpy = vi.spyOn(logger, 'warn');
    const scipBuilder = { build: vi.fn().mockRejectedValue(new Error('scip-typescript not found')), update: vi.fn() };
    const tsBuilder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn() };
    const factory = vi.fn().mockImplementation(async (_db, _root, opts) => (
      opts?.scip ? scipBuilder : tsBuilder
    ));
    const dbPath = join(tempDir, 'fallback.db');
    const indexer = new TargetIndexer(dbPath, tempDir, logger, factory, {
      execution: { allowSubprocessExecution: true },
    });

    await expect(indexer.rebuildWithScip()).resolves.toBeUndefined();
    expect(indexer.isBuilt).toBe(true);
    expect(scipBuilder.build).toHaveBeenCalledTimes(1);
    expect(tsBuilder.build).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('SCIP rebuild failed'));
  });

  it('build({ scip: true }) triggers SCIP rebuild path', async () => {
    const logger = createSilentLogger(tempDir);
    const scipBuilder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn() };
    const factory = vi.fn().mockResolvedValue(scipBuilder);
    const dbPath = join(tempDir, 'build-scip.db');
    const indexer = new TargetIndexer(dbPath, tempDir, logger, factory, {
      execution: { allowSubprocessExecution: true },
    });

    await indexer.build({ scip: true });
    expect(indexer.isBuilt).toBe(true);
    expect(indexer.isScipFresh).toBe(true);
    expect(factory).toHaveBeenCalledWith(dbPath, tempDir, {
      execution: { allowSubprocessExecution: true },
      scip: true,
    });
  });

  it('setOnBuildReady fires persistently after invalidate() + rebuild and on subsequent updates', async () => {
    const logger = createSilentLogger(tempDir);
    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const factory = vi.fn().mockResolvedValue(builder);
    const indexer = new TargetIndexer(join(tempDir, 'resurrect.db'), tempDir, logger, factory);

    const onBuildReady = vi.fn().mockResolvedValue(undefined);
    indexer.setOnBuildReady(onBuildReady);

    // 1. Initial build fires onBuildReady
    await indexer.updateForFiles(['src/a.ts']);
    expect(onBuildReady).toHaveBeenCalledTimes(1);

    // 2. Rollback invalidates the DB -> next rebuild fires onBuildReady again
    await indexer.invalidate();
    expect(indexer.isBuilt).toBe(false);
    await indexer.updateForFiles(['src/a.ts']);
    expect(onBuildReady).toHaveBeenCalledTimes(2);

    // 3. Subsequent incremental update also invokes onBuildReady (for retrying failed server starts)
    await indexer.updateForFiles(['src/b.ts']);
    expect(onBuildReady).toHaveBeenCalledTimes(3);
  });

  it('tracks isScipFresh across SCIP rebuilds, incremental updates, invalidate, and markBuilt', async () => {
    const logger = createSilentLogger(tempDir);
    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const factory = vi.fn().mockResolvedValue(builder);
    const indexer = new TargetIndexer(join(tempDir, 'fresh.db'), tempDir, logger, factory, {
      execution: { allowSubprocessExecution: true },
    });

    expect(indexer.isScipFresh).toBe(false);
    await indexer.updateForFiles(['src/a.ts']);
    expect(indexer.isScipFresh).toBe(false);

    await indexer.rebuildWithScip();
    expect(indexer.isScipFresh).toBe(true);

    await indexer.updateForFiles(['src/b.ts']);
    expect(indexer.isScipFresh).toBe(false);

    await indexer.rebuildWithScip();
    expect(indexer.isScipFresh).toBe(true);

    await indexer.invalidate();
    expect(indexer.isScipFresh).toBe(false);

    indexer.markBuilt();
    expect(indexer.isBuilt).toBe(true);
    expect(indexer.isScipFresh).toBe(false);
  });

  it('explicitly disables SCIP on non-SCIP target builds even when allowSubprocessExecution is true', async () => {
    const logger = createSilentLogger(tempDir);
    const rootDir = join(tempDir, 'ts-only-target');
    await mkdir(join(rootDir, 'src'), { recursive: true });
    await writeFile(join(rootDir, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');

    const dbPath = join(tempDir, 'target-no-scip.db');
    const indexer = new TargetIndexer(dbPath, rootDir, logger, undefined, {
      execution: { allowSubprocessExecution: true },
    });

    await indexer.build();
    expect(indexer.isBuilt).toBe(true);
    expect(indexer.isScipFresh).toBe(false);

    const { validateIndex } = await import('@jafreck/lore');
    const report = validateIndex(dbPath, { rootDir });
    const attemptedScip = report.provenance.indexers.filter(row => row.provider === 'scip' && row.attempted);
    expect(attemptedScip).toEqual([]);
  });
});
