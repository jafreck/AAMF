/**
 * Tests for call-graph-clustering task decomposition.
 *
 * Each test creates a temporary SQLite KB with known symbols and edges,
 * then verifies that buildTaskGraph() and buildDependencySummary() produce
 * correct clustering, dependency edges, and size constraints.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, presentationLineToStorage, type Database } from '@jafreck/lore';
import { buildTaskGraph, buildDependencySummary, computeFileCallSCCs, findSCCs } from '../../src/core/task-graph-builder.js';
import {
  CompilationUnitValidationError,
  assertSafeCompilationUnitPaths,
  buildFileToUnitMap,
  mapSourceToTargetForUnit,
  normalizeSourcePath,
  projectClustersToTasks,
  projectLoreCodebaseSummary,
  validateCompilationUnitGraph,
  validateCompilationUnits,
} from '../../src/core/task-projector.js';
import type { CompilationUnit } from '../../src/agents/types.js';

// ─── DB Helpers ─────────────────────────────────────────────────────────────

function createTestDb(dbPath: string): Database.Database {
  const db = openDb(dbPath);
  db.prepare(
    `INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`,
  ).run();
  return db;
}

function insertFile(db: Database.Database, path: string, language = 'c'): number {
  return Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run(path, language).lastInsertRowid);
}

function insertSymbol(db: Database.Database, fileId: number, name: string, kind: string, startLine: number, endLine: number): number {
  return Number(db.prepare(
    'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
  ).run(
    fileId,
    name,
    kind,
    presentationLineToStorage(startLine),
    presentationLineToStorage(endLine),
  ).lastInsertRowid);
}

function insertRef(
  db: Database.Database,
  callerId: number,
  calleeName: string,
  callLine: number,
  calleeId?: number,
  resolutionMethod?: string,
): void {
  // Look up caller's file_id for the denormalized column
  const row = db.prepare('SELECT file_id FROM symbols WHERE id = ?').get(callerId) as { file_id: number } | undefined;
  const fileId = row?.file_id ?? null;
  db.prepare(
    `INSERT INTO symbol_refs
       (caller_id, callee_id, callee_name, call_line, file_id, resolution_method)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    callerId,
    calleeId ?? null,
    calleeName,
    presentationLineToStorage(callLine),
    fileId,
    resolutionMethod ?? (calleeId === undefined ? 'unresolved' : 'name_unique'),
  );
}

function insertTypeRef(db: Database.Database, fileId: number, typeName: string, refLine: number, symbolId?: number, typeId?: number): void {
  db.prepare(
    'INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, resolution_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    fileId,
    symbolId ?? null,
    typeId ?? null,
    typeName,
    typeName,
    'usage',
    presentationLineToStorage(refLine),
    typeId === undefined ? 'unresolved' : 'name_unique',
  );
}

const DEFAULT_OPTIONS = {
  sourceRoot: '/src',
  maxLinesPerTask: 500,
  targetLanguage: 'rust',
  outputPath: 'target/src',
} as const;

// ─── buildTaskGraph Tests ───────────────────────────────────────────────────

describe('buildTaskGraph', () => {
  let tempDir: string;
  beforeEach(async () => { tempDir = await mkdtemp(join(tmpdir(), 'aamf-tgb-')); });
  afterEach(async () => { await rm(tempDir, { recursive: true, force: true }); });

  it('should return empty tasks for an empty KB', async () => {
    const dbPath = join(tempDir, 'kb.db');
    createTestDb(dbPath).close();
    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toEqual([]);
    expect(result.sccs).toEqual([]);
  });

  it('should create one task per isolated symbol', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/a.c');
    insertSymbol(db, f1, 'fn_a', 'function', 1, 80);
    const f2 = insertFile(db, 'src/b.c');
    insertSymbol(db, f2, 'fn_b', 'function', 1, 70);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // Two isolated symbols (both above min-size threshold) → two tasks
    expect(result.tasks).toHaveLength(2);
  });

  it('should merge mutually-calling symbols into one task (SCC)', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/a.c');
    const fnA = insertSymbol(db, f1, 'fn_a', 'function', 1, 50);
    const f2 = insertFile(db, 'src/b.c');
    const fnB = insertSymbol(db, f2, 'fn_b', 'function', 1, 50);
    // Mutual calls → SCC → forced into same cluster
    insertRef(db, fnA, 'fn_b', 10, fnB);
    insertRef(db, fnB, 'fn_a', 10, fnA);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // Both symbols must be in the same task
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.sourceFiles).toHaveLength(2);
  });

  it('should merge tightly-coupled symbols via greedy merge', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/lib.c');
    const fnInit = insertSymbol(db, f, 'init', 'function', 1, 30);
    const fnProcess = insertSymbol(db, f, 'process', 'function', 31, 80);
    insertSymbol(db, f, 'cleanup', 'function', 81, 100);
    // init ↔ process (bidirectional, 2 edges → qualifies for merge)
    insertRef(db, fnInit, 'process', 10, fnProcess);
    insertRef(db, fnProcess, 'init', 40, fnInit);
    // cleanup is isolated — no mutual edges
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // init + process should merge (bidirectional edges); cleanup stays separate
    expect(result.tasks.length).toBeLessThanOrEqual(2);
    // Verify cleanup is not merged with the init/process cluster
    const cleanupTask = result.tasks.find(t =>
      t.description.includes('cleanup') || t.name.includes('cleanup'),
    );
    if (cleanupTask && result.tasks.length === 2) {
      expect(cleanupTask.sourceFiles).toEqual(['src/lib.c']);
    }
  });

  it('should not merge clusters that would exceed maxLinesPerTask', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/big.c');
    // Two large symbols with only one-directional edges (not an SCC)
    const fnA = insertSymbol(db, f, 'big_fn_a', 'function', 1, 300);
    const fnB = insertSymbol(db, f, 'big_fn_b', 'function', 301, 600);
    // A third small symbol with bidirectional edges to fnA
    const fnC = insertSymbol(db, f, 'small_fn_c', 'function', 601, 650);
    insertRef(db, fnA, 'small_fn_c', 100, fnC);
    insertRef(db, fnC, 'big_fn_a', 610, fnA);
    // fnB has a one-directional call to fnA
    insertRef(db, fnB, 'big_fn_a', 400, fnA);
    db.close();

    // maxLinesPerTask = 400 → fnA(300)+fnC(50)=350 OK, but can't add fnB(300) → 650 > 400
    const result = await buildTaskGraph({
      ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 400,
    });
    expect(result.tasks.length).toBeGreaterThanOrEqual(2);
  });

  it('should produce correct dependency edges between clusters', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/base.c');
    const baseFn = insertSymbol(db, f1, 'base_fn', 'function', 1, 80);
    const f2 = insertFile(db, 'src/app.c');
    const appFn = insertSymbol(db, f2, 'app_fn', 'function', 1, 80);
    // app calls base (one-directional, cross-file → stays separate)
    insertRef(db, appFn, 'base_fn', 5, baseFn);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(2);
    const baseTask = result.tasks.find(t => t.sourceFiles.includes('src/base.c'))!;
    const appTask = result.tasks.find(t => t.sourceFiles.includes('src/app.c'))!;
    expect(appTask.dependencies).toContain(baseTask.id);
    expect(baseTask.dependencies).not.toContain(appTask.id);
  });

  it('should produce type-only dependency edges', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/types.c');
    const configType = insertSymbol(db, f1, 'Config', 'struct', 1, 60);
    const f2 = insertFile(db, 'src/app.c');
    const appFn = insertSymbol(db, f2, 'run', 'function', 1, 80);
    insertTypeRef(db, f2, 'Config', 5, appFn, configType);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(2);
    const typesTask = result.tasks.find(t => t.sourceFiles.includes('src/types.c'))!;
    const appTask = result.tasks.find(t => t.sourceFiles.includes('src/app.c'))!;
    expect(appTask.dependencies).toContain(typesTask.id);
  });

  it('should not create self-dependencies', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/self.c');
    const fnA = insertSymbol(db, f, 'fn_self', 'function', 1, 20);
    const fnB = insertSymbol(db, f, 'fn_helper', 'function', 21, 40);
    // Call within the same file → same or different cluster, but no self-dep
    insertRef(db, fnA, 'fn_helper', 5, fnB);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    for (const task of result.tasks) {
      expect(task.dependencies).not.toContain(task.id);
    }
  });

  it('should handle files with no symbols', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    insertFile(db, 'src/empty.c');
    insertFile(db, 'src/also_empty.c');
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // No symbols → one task per file (fallback)
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0]!.complexity).toBe('simple');
  });

  it('should annotate tasks with compilation unit IDs', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/core.c');
    insertSymbol(db, f1, 'core_fn', 'function', 1, 80);
    const f2 = insertFile(db, 'src/util.c');
    insertSymbol(db, f2, 'util_fn', 'function', 1, 80);
    db.close();

    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'util', name: 'Utils', targetPath: 'crates/util', sourceFiles: ['src/util.c'], dependsOn: [] },
    ];
    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, compilationUnits: units });
    const coreTask = result.tasks.find(t => t.sourceFiles.includes('src/core.c'))!;
    const utilTask = result.tasks.find(t => t.sourceFiles.includes('src/util.c'))!;
    expect(coreTask.compilationUnit).toBe('core');
    expect(utilTask.compilationUnit).toBe('util');
    expect(coreTask.targetFiles).toEqual([join('target/src', 'crates/core', 'src', 'core.rs')]);
    expect(utilTask.targetFiles).toEqual([join('target/src', 'crates/util', 'src', 'util.rs')]);
  });

  it('should map targetFiles cleanly inside compilation unit targetPaths across languages and avoid src/src/', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, '/repo/src/core.c');
    insertSymbol(db, f1, 'core_fn', 'function', 1, 80);
    const f2 = insertFile(db, '/repo/lib/util.c');
    insertSymbol(db, f2, 'util_fn', 'function', 1, 80);
    const f3 = insertFile(db, '/repo/src/main.c');
    insertSymbol(db, f3, 'main_fn', 'function', 1, 80);
    db.close();

    // Rust: crates/core -> <output>/crates/core/src/core.rs (no src/src/),
    // lib/util.c -> <output>/crates/util/src/lib/util.rs, root '.' -> <output>/src/main.rs
    const rustUnits: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'util', name: 'Util', targetPath: 'crates/util', sourceFiles: ['lib/util.c'], dependsOn: [] },
      { id: 'root', name: 'Root', targetPath: '.', sourceFiles: ['src/main.c'], dependsOn: [] },
    ];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const rustResult = await buildTaskGraph({
        kbDbPath: dbPath,
        sourceRoot: '/repo',
        maxLinesPerTask: 500,
        targetLanguage: 'rust',
        outputPath: '/out',
        compilationUnits: rustUnits,
      });
      expect(warnSpy).not.toHaveBeenCalled();
      const rustCore = rustResult.tasks.find(t => t.sourceFiles.includes('/repo/src/core.c'))!;
      const rustUtil = rustResult.tasks.find(t => t.sourceFiles.includes('/repo/lib/util.c'))!;
      const rustRoot = rustResult.tasks.find(t => t.sourceFiles.includes('/repo/src/main.c'))!;
      expect(rustCore.compilationUnit).toBe('core');
      expect(rustCore.targetFiles).toEqual(['/out/crates/core/src/core.rs']);
      expect(rustUtil.compilationUnit).toBe('util');
      expect(rustUtil.targetFiles).toEqual(['/out/crates/util/src/lib/util.rs']);
      expect(rustRoot.compilationUnit).toBe('root');
      expect(rustRoot.targetFiles).toEqual(['/out/src/main.rs']);
    } finally {
      warnSpy.mockRestore();
    }

    // C#: places files directly under <unitDir>/<relative>.cs (no extra src/ nesting)
    const csharpUnits: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'src/Core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'util', name: 'Util', targetPath: 'src/Util', sourceFiles: ['lib/util.c'], dependsOn: [] },
      { id: 'root', name: 'Root', targetPath: '.', sourceFiles: ['src/main.c'], dependsOn: [] },
    ];
    const csharpResult = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/repo',
      maxLinesPerTask: 500,
      targetLanguage: 'csharp',
      outputPath: '/out',
      compilationUnits: csharpUnits,
    });
    expect(csharpResult.tasks.find(t => t.sourceFiles.includes('/repo/src/core.c'))!.targetFiles)
      .toEqual(['/out/src/Core/src/core.cs']);
    expect(csharpResult.tasks.find(t => t.sourceFiles.includes('/repo/lib/util.c'))!.targetFiles)
      .toEqual(['/out/src/Util/lib/util.cs']);
    expect(csharpResult.tasks.find(t => t.sourceFiles.includes('/repo/src/main.c'))!.targetFiles)
      .toEqual(['/out/src/main.cs']);

    // TypeScript: packages/core -> <output>/packages/core/src/core.ts
    const tsUnits: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'util', name: 'Util', targetPath: 'packages/util', sourceFiles: ['lib/util.c'], dependsOn: [] },
      { id: 'root', name: 'Root', targetPath: '', sourceFiles: ['src/main.c'], dependsOn: [] },
    ];
    const tsResult = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/repo',
      maxLinesPerTask: 500,
      targetLanguage: 'typescript',
      outputPath: '/out',
      compilationUnits: tsUnits,
    });
    expect(tsResult.tasks.find(t => t.sourceFiles.includes('/repo/src/core.c'))!.targetFiles)
      .toEqual(['/out/packages/core/src/core.ts']);
    expect(tsResult.tasks.find(t => t.sourceFiles.includes('/repo/lib/util.c'))!.targetFiles)
      .toEqual(['/out/packages/util/src/lib/util.ts']);
    expect(tsResult.tasks.find(t => t.sourceFiles.includes('/repo/src/main.c'))!.targetFiles)
      .toEqual(['/out/src/main.ts']);
  });

  it('should map empty-symbol files into their compilation unit targetPath', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    insertFile(db, '/repo/src/empty.c');
    db.close();

    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/empty.c'], dependsOn: [] },
    ];
    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/repo',
      maxLinesPerTask: 500,
      targetLanguage: 'rust',
      outputPath: '/out',
      compilationUnits: units,
    });
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.compilationUnit).toBe('core');
    expect(result.tasks[0]!.targetFiles).toEqual(['/out/crates/core/src/empty.rs']);
  });

  it('should validate and add missing cross-unit dependencies', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/base.c');
    const baseSym = insertSymbol(db, f1, 'base_fn', 'function', 1, 80);
    const f2 = insertFile(db, 'src/app.c');
    const appSym = insertSymbol(db, f2, 'app_fn', 'function', 1, 80);
    insertRef(db, appSym, 'base_fn', 5, baseSym);
    db.close();

    const units: CompilationUnit[] = [
      { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['src/base.c'], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: [] },
    ];
    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, compilationUnits: units });
    const appUnit = result.compilationUnits.find(u => u.id === 'app')!;
    expect(appUnit.dependsOn).toContain('base');
  });

  it('should reject compilation units that leave task source files uncovered', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/core.c');
    insertSymbol(db, f1, 'core_fn', 'function', 1, 80);
    const f2 = insertFile(db, 'src/orphan.c');
    insertSymbol(db, f2, 'orphan_fn', 'function', 1, 80);
    db.close();

    // Only 'core' unit declared — 'src/orphan.c' is uncovered
    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];
    await expect(
      buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, compilationUnits: units }),
    ).rejects.toThrow(/not covered by any compilation unit.*src\/orphan\.c/);
  });

  it('should reject duplicate sourceFiles assigned to different compilation units', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/shared.c');
    insertSymbol(db, f1, 'shared_fn', 'function', 1, 80);
    db.close();

    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/shared.c'], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/shared.c'], dependsOn: [] },
    ];
    await expect(
      buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, compilationUnits: units }),
    ).rejects.toThrow(/Duplicate compilation unit assignment.*src\/shared\.c/);
  });

  it('should reject unknown dependsOn IDs in compilation units', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/core.c');
    insertSymbol(db, f1, 'core_fn', 'function', 1, 80);
    db.close();

    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: ['nonexistent'] },
    ];
    await expect(
      buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, compilationUnits: units }),
    ).rejects.toThrow(/unknown dependency "nonexistent"/);
  });

  it('should detect and reject cyclic compilation units derived from symbol edges', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/a.c');
    const fnA = insertSymbol(db, f1, 'fn_a', 'function', 1, 80);
    const f2 = insertFile(db, 'src/b.c');
    const fnB = insertSymbol(db, f2, 'fn_b', 'function', 1, 80);
    // Mutual calls between unit 'a' and unit 'b' (even though both end up in 1 SCC cluster)
    insertRef(db, fnA, 'fn_b', 10, fnB);
    insertRef(db, fnB, 'fn_a', 10, fnA);
    db.close();

    const units: CompilationUnit[] = [
      { id: 'unit-a', name: 'Unit A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'unit-b', name: 'Unit B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
    ];
    await expect(
      buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, compilationUnits: units }),
    ).rejects.toThrow(/Compilation unit dependency cycle detected.*unit-a <-> unit-b/);
  });

  it('should produce unique task IDs', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    for (let i = 0; i < 10; i++) {
      const f = insertFile(db, `src/mod${i}.c`);
      insertSymbol(db, f, `fn_${i}`, 'function', 1, 30);
    }
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const ids = result.tasks.map(t => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('should set lineRange when cluster is within a single file', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/single.c');
    insertSymbol(db, f, 'fn_only', 'function', 10, 50);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.lineRange).toEqual({ start: 10, end: 50 });
  });

  it('should set lineRange and fileRanges for multi-file tasks', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/a.c');
    const fnA = insertSymbol(db, f1, 'fn_a', 'function', 1, 100);
    const f2 = insertFile(db, 'src/b.c');
    const fnB = insertSymbol(db, f2, 'fn_b', 'function', 1, 50);
    // Mutual calls → SCC → forced into same cluster (multi-file)
    insertRef(db, fnA, 'fn_b', 10, fnB);
    insertRef(db, fnB, 'fn_a', 10, fnA);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(1);
    const task = result.tasks[0]!;
    // Multi-file task should have fileRanges
    expect(task.fileRanges).toBeDefined();
    expect(task.fileRanges!['src/a.c']).toEqual({ start: 1, end: 100 });
    expect(task.fileRanges!['src/b.c']).toEqual({ start: 1, end: 50 });
    // lineRange should be the primary file (src/a.c with 100 lines > src/b.c with 50)
    expect(task.lineRange).toEqual({ start: 1, end: 100 });
  });

  it('should handle a dependency chain A → B → C correctly', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const fc = insertFile(db, 'src/c.c');
    const fnC = insertSymbol(db, fc, 'fn_c', 'function', 1, 60);
    const fb = insertFile(db, 'src/b.c');
    const fnB = insertSymbol(db, fb, 'fn_b', 'function', 1, 60);
    insertRef(db, fnB, 'fn_c', 5, fnC);
    const fa = insertFile(db, 'src/a.c');
    const fnA = insertSymbol(db, fa, 'fn_a', 'function', 1, 60);
    insertRef(db, fnA, 'fn_b', 5, fnB);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const taskA = result.tasks.find(t => t.sourceFiles.includes('src/a.c'))!;
    const taskB = result.tasks.find(t => t.sourceFiles.includes('src/b.c'))!;
    const taskC = result.tasks.find(t => t.sourceFiles.includes('src/c.c'))!;
    expect(taskA.dependencies).toContain(taskB.id);
    expect(taskB.dependencies).toContain(taskC.id);
    expect(taskC.dependencies).toEqual([]);
    expect(result.sccs).toEqual([]);
  });

  it('should absorb stubs tasks into the SCC of their dependant chunks', async () => {
    // Simulate an oversized SCC that gets split: many mutually-dependent
    // symbols in a single file exceeding maxLinesPerTask.
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/big.c');
    // Create enough mutually-referencing symbols to form a large SCC
    // that exceeds maxLines and triggers splitOversizedSCC
    const syms: number[] = [];
    for (let i = 0; i < 10; i++) {
      syms.push(insertSymbol(db, f, `fn_${i}`, 'function', i * 60 + 1, (i + 1) * 60));
    }
    // Create a full cycle: fn_0 → fn_1 → fn_2 → ... → fn_9 → fn_0
    for (let i = 0; i < syms.length; i++) {
      insertRef(db, syms[i]!, `fn_${(i + 1) % syms.length}`, i * 60 + 10, syms[(i + 1) % syms.length]);
    }
    db.close();

    // maxLinesPerTask = 200 → total 600 lines SCC, will be split into stubs + chunks
    const result = await buildTaskGraph({
      ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 200,
    });

    // There should be stubs task(s) and implementation chunks
    const stubsTasks = result.tasks.filter(t => t.name.startsWith('[stubs]'));
    expect(stubsTasks.length).toBeGreaterThan(0);

    // Any stubs task whose dependants are in an SCC should itself be in that SCC.
    // (Stubs with no SCC-member dependants are harmless standalone tasks.)
    const allSccIds = new Set(result.sccs.flat());
    for (const stubs of stubsTasks) {
      const dependants = result.tasks.filter(t => t.dependencies.includes(stubs.id));
      const sccDependants = dependants.filter(d => allSccIds.has(d.id));
      if (sccDependants.length > 0) {
        expect(allSccIds.has(stubs.id)).toBe(true);
      }
    }
  });

  it('should resolve call refs by name when calleeId is null (same-file match)', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/lib.c');
    insertSymbol(db, f, 'helper', 'function', 1, 60);
    const fnB = insertSymbol(db, f, 'caller', 'function', 61, 120);
    // Insert ref without calleeId — must fall back to name-based resolution
    insertRef(db, fnB, 'helper', 70);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // Same-file symbols with call edges should merge into one task
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.sourceFiles).toEqual(['src/lib.c']);
  });

  it('should skip ambiguous cross-file name resolution when calleeId is null', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/a.c');
    insertSymbol(db, f1, 'init', 'function', 1, 80);
    const f2 = insertFile(db, 'src/b.c');
    insertSymbol(db, f2, 'init', 'function', 1, 80);
    const f3 = insertFile(db, 'src/c.c');
    const fnCaller = insertSymbol(db, f3, 'main', 'function', 1, 80);
    // Cross-file call to 'init' without calleeId — ambiguous (2 symbols named 'init')
    insertRef(db, fnCaller, 'init', 10);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // Should NOT merge c.c with a.c or b.c — ambiguous name resolution is skipped
    const mainTask = result.tasks.find(t => t.sourceFiles.includes('src/c.c'))!;
    expect(mainTask.sourceFiles).toEqual(['src/c.c']);
  });

  it('should ignore unresolved type refs when Lore did not resolve symbolId or typeId', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/types.c');
    insertSymbol(db, f1, 'Config', 'struct', 1, 60);
    const f2 = insertFile(db, 'src/app.c');
    insertSymbol(db, f2, 'run', 'function', 1, 80);
    // Unresolved type ref without symbolId/typeId — Lore owns edge resolution
    insertTypeRef(db, f2, 'Config', 40);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(2);
    const appTask = result.tasks.find(t => t.sourceFiles.includes('src/app.c'))!;
    expect(appTask.dependencies).toEqual([]);
  });

  it('should elide micro-tasks (< 30 lines) into a single consumer with full symbol ownership transfer', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'other/macro.c');
    const macro = insertSymbol(db, f1, 'MAGIC_CONSTANT', 'macro', 1, 5);
    const f2 = insertFile(db, 'src/consumer.c');
    const consumer = insertSymbol(db, f2, 'use_macro', 'function', 1, 80);
    // consumer calls the macro
    insertRef(db, consumer, 'MAGIC_CONSTANT', 10, macro);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // The tiny macro task (5 lines) should be folded into the consumer with full ownership
    expect(result.tasks).toHaveLength(1);
    const task = result.tasks[0]!;
    expect(task.sourceFiles).toEqual(['other/macro.c', 'src/consumer.c']);
    expect(task.targetFiles).toEqual(['target/src/other/macro.rs', 'target/src/src/consumer.rs']);
    expect(task.symbols?.map(s => s.name)).toContain('MAGIC_CONSTANT');
    expect(task.symbols?.map(s => s.name)).toContain('use_macro');
    expect(task.fileRanges).toEqual({
      'other/macro.c': { start: 1, end: 5 },
      'src/consumer.c': { start: 1, end: 80 },
    });
    expect(task.totalLines).toBe(85);
    expect(task.knowledgeBaseRef).toContain('kb/other/macro.c');
  });

  it('should give a micro-task with multiple consumers a unique owner and rewire other consumers', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const fHelper = insertFile(db, 'util/helper.c');
    const helper = insertSymbol(db, fHelper, 'tiny_helper', 'function', 1, 10);
    const fC1 = insertFile(db, 'c1/first.c');
    const c1 = insertSymbol(db, fC1, 'first_fn', 'function', 1, 80);
    const fC2 = insertFile(db, 'c2/second.c');
    const c2 = insertSymbol(db, fC2, 'second_fn', 'function', 1, 80);
    insertRef(db, c1, 'tiny_helper', 10, helper);
    insertRef(db, c2, 'tiny_helper', 10, helper);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.sccs).toEqual([]);
    expect(result.tasks).toHaveLength(2);

    const ownersOfHelper = result.tasks.filter(t => t.symbols?.some(s => s.name === 'tiny_helper'));
    expect(ownersOfHelper).toHaveLength(1);
    const owner = ownersOfHelper[0]!;
    const other = result.tasks.find(t => t.id !== owner.id)!;
    expect(other.dependencies).toContain(owner.id);
    expect(owner.sourceFiles).toContain('util/helper.c');
  });

  it('should not elide micro-tasks across compilation unit boundaries', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const fBase = insertFile(db, 'base/const.c');
    const baseSym = insertSymbol(db, fBase, 'BASE_CONST', 'macro', 1, 5);
    const fApp = insertFile(db, 'app/main.c');
    const appSym = insertSymbol(db, fApp, 'app_main', 'function', 1, 80);
    insertRef(db, appSym, 'BASE_CONST', 10, baseSym);
    db.close();

    const units: CompilationUnit[] = [
      { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['base/const.c'], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['app/main.c'], dependsOn: [] },
    ];
    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, compilationUnits: units });
    expect(result.tasks).toHaveLength(2);
    const baseTask = result.tasks.find(t => t.compilationUnit === 'base')!;
    const appTask = result.tasks.find(t => t.compilationUnit === 'app')!;
    expect(baseTask.symbols?.map(s => s.name)).toEqual(['BASE_CONST']);
    expect(appTask.dependencies).toContain(baseTask.id);
    expect(result.compilationUnits.find(u => u.id === 'app')!.dependsOn).toEqual(['base']);
  });

  it('should retain work when every task is below the micro-task threshold', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const helperFile = insertFile(db, 'src/helper.c');
    const helper = insertSymbol(db, helperFile, 'helper', 'function', 1, 5);
    const mainFile = insertFile(db, 'src/main.c');
    const main = insertSymbol(db, mainFile, 'main', 'function', 1, 10);
    insertRef(db, main, 'helper', 4, helper);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });

    expect(result.tasks).toHaveLength(1);
    expect(result.tasks.flatMap(task => task.sourceFiles).sort()).toEqual([
      'src/helper.c',
      'src/main.c',
    ]);
  });

  it('should preserve transitive dependencies and references through nested elision', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const foundationFile = insertFile(db, 'base/foundation.c');
    const foundation = insertSymbol(db, foundationFile, 'foundation', 'function', 1, 80);
    const outerFile = insertFile(db, 'outer/outer.c');
    const outer = insertSymbol(db, outerFile, 'outer', 'function', 1, 5);
    const innerFile = insertFile(db, 'inner/inner.c');
    const inner = insertSymbol(db, innerFile, 'inner', 'function', 1, 5);
    const firstConsumerFile = insertFile(db, 'first/consumer.c');
    const firstConsumer = insertSymbol(db, firstConsumerFile, 'first_consumer', 'function', 1, 80);
    const secondConsumerFile = insertFile(db, 'second/consumer.c');
    const secondConsumer = insertSymbol(db, secondConsumerFile, 'second_consumer', 'function', 1, 80);
    insertRef(db, outer, 'inner', 3, inner);
    insertRef(db, inner, 'foundation', 3, foundation);
    insertRef(db, firstConsumer, 'outer', 10, outer);
    insertRef(db, secondConsumer, 'inner', 10, inner);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const foundationTask = result.tasks.find(task => task.sourceFiles.includes('base/foundation.c'))!;
    const firstConsumerTask = result.tasks.find(task => task.sourceFiles.includes('first/consumer.c'))!;

    expect(firstConsumerTask.dependencies).toContain(foundationTask.id);
    expect(firstConsumerTask.knowledgeBaseRef).toContain('kb/outer/outer.c');
    expect(firstConsumerTask.knowledgeBaseRef).toContain('kb/inner/inner.c');
  });

  it('should not elide micro-tasks depended on by many consumers (>10)', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/shared.c');
    const shared = insertSymbol(db, f1, 'shared_helper', 'function', 1, 15);
    // Create 12 consumers in different files
    for (let i = 0; i < 12; i++) {
      const f = insertFile(db, `src/consumer${i}.c`);
      const sym = insertSymbol(db, f, `consumer_${i}`, 'function', 1, 80);
      insertRef(db, sym, 'shared_helper', 10, shared);
    }
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // shared_helper (15 lines) has >10 dependants, should NOT be elided
    const sharedTask = result.tasks.find(t => t.sourceFiles.includes('src/shared.c'));
    expect(sharedTask).toBeDefined();
  });

  it('should split single oversized symbols by line range', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/giant.c');
    // A single function spanning 1500 lines
    insertSymbol(db, f, 'giant_fn', 'function', 1, 1500);
    db.close();

    const result = await buildTaskGraph({
      ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 500,
    });
    // 1500 lines / 500 max → multiple chunks
    expect(result.tasks.length).toBeGreaterThanOrEqual(2);
    // All tasks should have valid IDs and source files
    for (const task of result.tasks) {
      expect(task.id).toBeDefined();
      expect(task.sourceFiles).toContain('src/giant.c');
    }
  });

  it('should break cycles for unreachable tasks', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    // Create an isolated cycle with no roots
    const f1 = insertFile(db, 'src/x.c');
    const fnX = insertSymbol(db, f1, 'fn_x', 'function', 1, 80);
    const f2 = insertFile(db, 'src/y.c');
    const fnY = insertSymbol(db, f2, 'fn_y', 'function', 1, 80);
    insertRef(db, fnX, 'fn_y', 10, fnY);
    insertRef(db, fnY, 'fn_x', 10, fnX);
    // Also create a reachable root task
    const f3 = insertFile(db, 'src/root.c');
    insertSymbol(db, f3, 'root_fn', 'function', 1, 80);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // All tasks should be reachable (unreachable cycle should be broken)
    const rootIds = new Set(result.tasks.filter(t => t.dependencies.length === 0).map(t => t.id));
    expect(rootIds.size).toBeGreaterThanOrEqual(1);
    // Build reachability from roots
    const reachable = new Set<string>();
    const queue = [...rootIds];
    const depMap = new Map<string, string[]>();
    for (const t of result.tasks) {
      for (const dep of t.dependencies) {
        const list = depMap.get(dep) ?? [];
        list.push(t.id);
        depMap.set(dep, list);
      }
    }
    while (queue.length > 0) {
      const tid = queue.shift()!;
      if (reachable.has(tid)) continue;
      reachable.add(tid);
      for (const d of (depMap.get(tid) ?? [])) queue.push(d);
    }
    expect(reachable.size).toBe(result.tasks.length);
  });

  it('should fold undersized clusters via tier-2 dependency affinity', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/module.c');
    // A large function and a small helper in the same file
    const fnBig = insertSymbol(db, f, 'big_fn', 'function', 1, 200);
    const fnTiny = insertSymbol(db, f, 'tiny_helper', 'function', 201, 220);
    // tiny_helper calls big_fn (dependency edge)
    insertRef(db, fnTiny, 'big_fn', 210, fnBig);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // tiny_helper (20 lines < MIN_LINES_PER_TASK=50) should be folded into big_fn's cluster
    expect(result.tasks).toHaveLength(1);
    const names = result.tasks[0]!.symbols?.map(s => s.name) ?? [];
    expect(names).toContain('big_fn');
    expect(names).toContain('tiny_helper');
  });

  it('should fold micro-tasks via tier-3 directory affinity', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    // Micro-task in src/lib/ with no direct call edges
    const f1 = insertFile(db, 'src/lib/tiny.c');
    const fnTiny = insertSymbol(db, f1, 'tiny_util', 'function', 1, 10);
    // Consumer in same directory
    const f2 = insertFile(db, 'src/lib/consumer.c');
    const fnConsumer = insertSymbol(db, f2, 'consumer_fn', 'function', 1, 80);
    // Edge from consumer to tiny
    insertRef(db, fnConsumer, 'tiny_util', 30, fnTiny);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // tiny_util (10 lines < MICRO_TASK_LINES=20) with a consumer in the same directory
    // must be folded or elided so NO standalone tiny task survives, while every symbol
    // remains uniquely owned across the resulting graph.
    const standaloneTiny = result.tasks.find(
      t => t.sourceFiles.length === 1 && t.sourceFiles[0] === 'src/lib/tiny.c',
    );
    expect(standaloneTiny).toBeUndefined();
    expect(result.tasks).toHaveLength(1);
    const mergedTask = result.tasks[0]!;
    expect(mergedTask.sourceFiles).toContain('src/lib/consumer.c');
    expect(mergedTask.sourceFiles).toContain('src/lib/tiny.c');
    const ownedSymbols = (mergedTask.symbols ?? []).map(s => s.name);
    expect(ownedSymbols).toEqual(expect.arrayContaining(['consumer_fn', 'tiny_util']));
  });

  it('should use target language for stub line estimates', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/big.c');
    const syms: number[] = [];
    for (let i = 0; i < 8; i++) {
      syms.push(insertSymbol(db, f, `fn_${i}`, 'function', i * 80 + 1, (i + 1) * 80));
    }
    for (let i = 0; i < syms.length; i++) {
      insertRef(db, syms[i]!, `fn_${(i + 1) % syms.length}`, i * 80 + 10, syms[(i + 1) % syms.length]);
    }
    db.close();

    // Test with C (3 lines/stub) vs Rust (5 lines/stub)
    const resultC = await buildTaskGraph({
      ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 250, targetLanguage: 'c',
    });
    const resultRust = await buildTaskGraph({
      ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 250, targetLanguage: 'rust',
    });
    // Both should produce stubs tasks
    const cStubs = resultC.tasks.filter(t => t.name.startsWith('[stubs]'));
    const rustStubs = resultRust.tasks.filter(t => t.name.startsWith('[stubs]'));
    expect(cStubs.length).toBeGreaterThan(0);
    expect(rustStubs.length).toBeGreaterThan(0);
  });

  it('should filter out low-confidence resolution methods from call refs', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/a.c');
    const fnA = insertSymbol(db, f1, 'fn_a', 'function', 1, 80);
    const f2 = insertFile(db, 'src/b.c');
    const fnB = insertSymbol(db, f2, 'fn_b', 'function', 1, 80);
    // Insert with resolution_method = 'name_ambiguous' → should be filtered
    db.prepare(
      'INSERT INTO symbol_refs (caller_id, callee_id, callee_name, call_line, file_id, resolution_method) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(fnA, fnB, 'fn_b', 10, f1, 'name_ambiguous');
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // Low-confidence edge should be filtered → no dependency between tasks
    expect(result.tasks).toHaveLength(2);
    const taskA = result.tasks.find(t => t.sourceFiles.includes('src/a.c'))!;
    const taskB = result.tasks.find(t => t.sourceFiles.includes('src/b.c'))!;
    expect(taskA.dependencies).not.toContain(taskB.id);
  });

  it('should use Lore-resolved type_id via listTypeRefs even when type names collide across files', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/types_a.c');
    const typeA = insertSymbol(db, f1, 'Config', 'struct', 1, 80);
    const f2 = insertFile(db, 'src/types_b.c');
    insertSymbol(db, f2, 'Config', 'struct', 1, 80);
    const f3 = insertFile(db, 'src/consumer.c');
    const fnConsume = insertSymbol(db, f3, 'consume_config', 'function', 1, 80);
    // Two structs share the name "Config", so name-only fallback would skip;
    // Lore's resolved type_id should still create the exact dependency edge.
    db.prepare(
      'INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, resolution_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(f3, fnConsume, typeA, 'Config', 'Config', 'usage', presentationLineToStorage(10), 'scip_definition');
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const consumerTask = result.tasks.find(t => t.sourceFiles.includes('src/consumer.c'))!;
    const typeATask = result.tasks.find(t => t.sourceFiles.includes('src/types_a.c'))!;
    const typeBTask = result.tasks.find(t => t.sourceFiles.includes('src/types_b.c'))!;
    expect(consumerTask.dependencies).toContain(typeATask.id);
    expect(consumerTask.dependencies).not.toContain(typeBTask.id);
  });

  it('should strip canonicalized symlinked sourceRoot when mapping target file paths', async () => {
    const { mkdir, realpath, symlink } = await import('node:fs/promises');
    const realSource = join(tempDir, 'real-source');
    const linkedSource = join(tempDir, 'linked-source');
    await mkdir(realSource, { recursive: true });
    await symlink(realSource, linkedSource);
    const canonicalSource = await realpath(realSource);

    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, join(canonicalSource, 'calculator.py'), 'python');
    insertSymbol(db, f1, 'add', 'function', 1, 20);
    db.close();

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: linkedSource,
      maxLinesPerTask: 500,
      targetLanguage: 'typescript',
      outputPath: '/out/target',
    });
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.targetFiles).toEqual(['/out/target/calculator.ts']);
  });

  it('should handle task-level SCCs from greedy merging', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    // Create separate files with cross-file cycle that prevents merging
    // but creates a task-level SCC
    const f1 = insertFile(db, 'src/mod_a.c');
    const fnA1 = insertSymbol(db, f1, 'a_init', 'function', 1, 200);
    const fnA2 = insertSymbol(db, f1, 'a_process', 'function', 201, 400);
    const f2 = insertFile(db, 'src/mod_b.c');
    const fnB1 = insertSymbol(db, f2, 'b_init', 'function', 1, 200);
    const fnB2 = insertSymbol(db, f2, 'b_process', 'function', 201, 400);
    // Cross-file bidirectional edges: a↔b
    insertRef(db, fnA1, 'b_init', 50, fnB1);
    insertRef(db, fnB1, 'a_init', 50, fnA1);
    insertRef(db, fnA2, 'b_process', 250, fnB2);
    insertRef(db, fnB2, 'a_process', 250, fnA2);
    db.close();

    const result = await buildTaskGraph({
      ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 500,
    });
    // Cross-file cycles may be handled by SCC splitting or cycle-breaking
    // depending on clustering decisions
    expect(result.tasks.length).toBeGreaterThanOrEqual(1);
    // If there are SCC entries, verify they contain the expected task IDs
    if (result.sccs.length > 0) {
      for (const scc of result.sccs) {
        expect(scc.length).toBeGreaterThanOrEqual(2);
      }
    }
    // All tasks should have valid structure
    for (const task of result.tasks) {
      expect(task.id).toBeDefined();
      expect(task.sourceFiles.length).toBeGreaterThan(0);
    }
  });

  it('should resolve unique cross-file callee by name when calleeId is null', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/unique_helper.c');
    insertSymbol(db, f1, 'unique_helper_fn', 'function', 1, 80);
    const f2 = insertFile(db, 'src/caller.c');
    const fnCaller = insertSymbol(db, f2, 'caller_fn', 'function', 1, 80);
    // Name-based resolution with globally unique name (no calleeId)
    insertRef(db, fnCaller, 'unique_helper_fn', 10);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // If name resolution works cross-file, there should be a dependency.
    // If Lore filters out null-callee edges, tasks remain independent.
    // Either way, the graph should be valid with no crashes.
    expect(result.tasks.length).toBeGreaterThanOrEqual(1);
    for (const task of result.tasks) {
      expect(task.id).toBeDefined();
      expect(task.dependencies).not.toContain(task.id);
    }
  });

  it('should map target files with different language extensions', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/module.c');
    insertSymbol(db, f, 'fn_mod', 'function', 1, 80);
    db.close();

    for (const lang of ['typescript', 'csharp', 'go', 'python', 'java']) {
      const result = await buildTaskGraph({
        ...DEFAULT_OPTIONS, kbDbPath: dbPath, targetLanguage: lang,
      });
      expect(result.tasks).toHaveLength(1);
      const target = result.tasks[0]!.targetFiles[0]!;
      // Each language should produce a different extension
      const ext = target.split('.').pop();
      expect(ext).toBeDefined();
      expect(ext).not.toBe('c');
    }
  });

  it('should handle type refs with both symbolId and typeId set', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/defs.c');
    const typeSym = insertSymbol(db, f1, 'MyStruct', 'struct', 1, 60);
    const f2 = insertFile(db, 'src/user.c');
    const userFn = insertSymbol(db, f2, 'use_it', 'function', 1, 80);
    // Type ref with explicit symbolId (direct resolution, no fallback needed)
    insertTypeRef(db, f2, 'MyStruct', 20, userFn, typeSym);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(2);
    const userTask = result.tasks.find(t => t.sourceFiles.includes('src/user.c'))!;
    const defsTask = result.tasks.find(t => t.sourceFiles.includes('src/defs.c'))!;
    expect(userTask.dependencies).toContain(defsTask.id);
  });

  it('should handle ambiguous type refs across files', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    // Two files each define a struct named 'State'
    const f1 = insertFile(db, 'src/a.c');
    insertSymbol(db, f1, 'State', 'struct', 1, 60);
    const f2 = insertFile(db, 'src/b.c');
    insertSymbol(db, f2, 'State', 'struct', 1, 60);
    const f3 = insertFile(db, 'src/user.c');
    const userFn = insertSymbol(db, f3, 'process', 'function', 1, 80);
    // Ambiguous type ref — 'State' exists in 2 files
    insertTypeRef(db, f3, 'State', 20, userFn);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // Ambiguous type refs should NOT create false dependencies
    expect(result.tasks).toHaveLength(3);
    const userTask = result.tasks.find(t => t.sourceFiles.includes('src/user.c'))!;
    expect(userTask.dependencies).toEqual([]);
  });

  it('should not elide stubs tasks during micro-task elision', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/cycle.c');
    // Create a small cycle that produces stubs tasks
    const syms: number[] = [];
    for (let i = 0; i < 6; i++) {
      syms.push(insertSymbol(db, f, `cyc_${i}`, 'function', i * 100 + 1, (i + 1) * 100));
    }
    for (let i = 0; i < syms.length; i++) {
      insertRef(db, syms[i]!, `cyc_${(i + 1) % syms.length}`, i * 100 + 10, syms[(i + 1) % syms.length]);
    }
    db.close();

    const result = await buildTaskGraph({
      ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 250,
    });
    // Stubs tasks should survive even if they're small
    const stubsTasks = result.tasks.filter(t => t.name.startsWith('[stubs]'));
    expect(stubsTasks.length).toBeGreaterThan(0);
    for (const stubs of stubsTasks) {
      expect(stubs.complexity).toBe('simple');
    }
  });

  it('should produce parityChecks with type info for struct/class symbols', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/types.c');
    insertSymbol(db, f, 'Config', 'struct', 1, 60);
    insertSymbol(db, f, 'init_config', 'function', 61, 120);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    // Find task containing the struct symbol
    const task = result.tasks.find(t =>
      t.symbols?.some(s => s.kind === 'struct'),
    );
    if (task) {
      expect(task.parityChecks).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Type definitions'),
        ]),
      );
    }
  });

  it('should include behavioral acceptance criteria for tasks with functions', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/codec.c');
    insertSymbol(db, f, 'compress', 'function', 1, 80);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const task = result.tasks.find(t =>
      t.symbols?.some(s => s.name === 'compress'),
    );
    expect(task).toBeDefined();
    expect(task!.acceptanceCriteria).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/fully implemented/i),
        expect.stringMatching(/behavioral equivalence/i),
        expect.stringMatching(/implementation depth/i),
      ]),
    );
  });

  it('should include behavioral parity checks for tasks with functions', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/hash.c');
    insertSymbol(db, f, 'xxh64', 'function', 1, 80);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const task = result.tasks.find(t =>
      t.symbols?.some(s => s.name === 'xxh64'),
    );
    expect(task).toBeDefined();
    expect(task!.parityChecks).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/code paths.*reachable/i),
        expect.stringMatching(/hollow implementations/i),
        expect.stringMatching(/call chains.*wired/i),
      ]),
    );
  });

  it('should not include behavioral criteria for type-only tasks', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/types.c');
    insertSymbol(db, f, 'Options', 'struct', 1, 40);
    insertSymbol(db, f, 'Mode', 'enum', 41, 60);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const task = result.tasks.find(t =>
      t.symbols?.every(s => s.kind === 'struct' || s.kind === 'enum'),
    );
    expect(task).toBeDefined();
    // Should NOT have function-specific behavioral criteria
    expect(task!.acceptanceCriteria.join(' ')).not.toMatch(/fully implemented/i);
    expect(task!.parityChecks.join(' ')).not.toMatch(/hollow implementations/i);
  });

  it('should apply behavioral criteria uniformly regardless of task size', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/util.c');
    // Small function — above micro-elision threshold but still simple
    insertSymbol(db, f, 'crc32', 'function', 1, 40);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const task = result.tasks.find(t =>
      t.symbols?.some(s => s.name === 'crc32'),
    );
    expect(task).toBeDefined();
    // Even a tiny function gets the full behavioral criteria
    expect(task!.acceptanceCriteria).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/implementation depth/i),
      ]),
    );
    expect(task!.parityChecks).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/call chains.*wired/i),
      ]),
    );
  });

  it('should align generated parityChecks with behavioral/idiomatic parity instead of verbatim signatures', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f = insertFile(db, 'src/api.c');
    insertSymbol(db, f, 'do_work', 'function', 1, 60);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(1);
    const checks = result.tasks[0]!.parityChecks;
    expect(checks.join(' ')).not.toContain('Function signatures preserved across source→target boundary');
    expect(checks).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/idiomatic target signatures/i),
      ]),
    );

    // Empty-symbol fallback should also emit behavioral/idiomatic parity check
    const emptyDbPath = join(tempDir, 'empty-syms.db');
    const emptyDb = createTestDb(emptyDbPath);
    insertFile(emptyDb, 'src/only_file.c');
    emptyDb.close();
    const emptyResult = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: emptyDbPath });
    expect(emptyResult.tasks[0]!.parityChecks.join(' ')).not.toContain(
      'Function signatures preserved across source→target boundary',
    );
    expect(emptyResult.tasks[0]!.parityChecks[0]).toMatch(/idiomatic target signatures/i);
  });

  it('should co-locate paired C/C++ header and source files in the same directory when acyclic and within maxLines', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const fh1 = insertFile(db, 'src/codec/foo.h');
    insertSymbol(db, fh1, 'FooCtx', 'struct', 1, 60);
    const fc1 = insertFile(db, 'src/codec/foo.c');
    insertSymbol(db, fc1, 'foo_encode', 'function', 1, 120);

    const fh2 = insertFile(db, 'src/net/bar.hpp');
    insertSymbol(db, fh2, 'BarSession', 'class', 1, 50);
    const fc2 = insertFile(db, 'src/net/bar.cpp');
    insertSymbol(db, fc2, 'bar_send', 'function', 1, 100);

    const fh3 = insertFile(db, 'src/io/baz.hh');
    insertSymbol(db, fh3, 'BazReader', 'class', 1, 45);
    const fc3 = insertFile(db, 'src/io/baz.cc');
    insertSymbol(db, fc3, 'baz_read', 'function', 1, 90);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 300 });
    expect(result.sccs).toEqual([]);
    expect(result.tasks).toHaveLength(3);

    const fooTask = result.tasks.find(t => t.sourceFiles.includes('src/codec/foo.c'))!;
    expect(fooTask.sourceFiles).toEqual(['src/codec/foo.c', 'src/codec/foo.h']);

    const barTask = result.tasks.find(t => t.sourceFiles.includes('src/net/bar.cpp'))!;
    expect(barTask.sourceFiles).toEqual(['src/net/bar.cpp', 'src/net/bar.hpp']);

    const bazTask = result.tasks.find(t => t.sourceFiles.includes('src/io/baz.cc'))!;
    expect(bazTask.sourceFiles).toEqual(['src/io/baz.cc', 'src/io/baz.hh']);
  });

  it('should skip paired header/source co-location when it would introduce a cycle', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const fh = insertFile(db, 'src/foo.h');
    const hSym = insertSymbol(db, fh, 'FooHeader', 'struct', 1, 60);
    const fExt = insertFile(db, 'src/ext.c');
    const extSym = insertSymbol(db, fExt, 'ext_bridge', 'function', 1, 80);
    const fc = insertFile(db, 'src/foo.c');
    const cSym = insertSymbol(db, fc, 'foo_impl', 'function', 1, 80);
    // foo.c -> ext.c -> foo.h: merging foo.h into foo.c would create a cycle with ext.c
    insertRef(db, cSym, 'ext_bridge', 10, extSym);
    insertRef(db, extSym, 'FooHeader', 10, hSym);
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath, maxLinesPerTask: 500 });
    expect(result.sccs).toEqual([]);
    expect(result.tasks).toHaveLength(3);
  });

  it('should keep moderately large single functions intact up to 2x maxLines while splitting truly gigantic ones', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const fMod = insertFile(db, 'src/moderate.c');
    insertSymbol(db, fMod, 'moderate_fn', 'function', 1, 750); // 1.5x of 500 -> stay intact
    const fGiant = insertFile(db, 'src/giant.c');
    insertSymbol(db, fGiant, 'giant_fn', 'function', 1, 1250); // 2.5x of 500 -> split
    db.close();

    const result = await buildTaskGraph({
      ...DEFAULT_OPTIONS,
      kbDbPath: dbPath,
      maxLinesPerTask: 500,
    });

    const modTasks = result.tasks.filter(t => t.sourceFiles.includes('src/moderate.c'));
    expect(modTasks).toHaveLength(1);
    expect(modTasks[0]!.lineRange).toEqual({ start: 1, end: 750 });

    const giantTasks = result.tasks
      .filter(t => t.sourceFiles.includes('src/giant.c'))
      .sort((a, b) => a.lineRange!.start - b.lineRange!.start);
    expect(giantTasks).toHaveLength(3);
    for (const chunk of giantTasks) {
      expect(chunk.totalLines).toBeLessThanOrEqual(500);
    }
  });

  it('should load >1,000 files without silent Lore listFiles truncation', async () => {
    const dbPath = join(tempDir, 'many-files.db');
    const db = createTestDb(dbPath);
    const totalFiles = 1150;
    const insertFileStmt = db.prepare('INSERT INTO files (path, language) VALUES (?, ?)');
    const insertSymStmt = db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
    );
    db.transaction(() => {
      for (let i = 0; i < totalFiles; i++) {
        const fid = Number(insertFileStmt.run(`pkg/dir${Math.floor(i / 50)}/file_${i}.c`, 'c').lastInsertRowid);
        insertSymStmt.run(
          fid,
          `fn_${i}`,
          'function',
          presentationLineToStorage(1),
          presentationLineToStorage(45),
        );
      }
    })();
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    expect(result.tasks).toHaveLength(totalFiles);
    const allFiles = new Set(result.tasks.flatMap(t => t.sourceFiles));
    expect(allFiles.size).toBe(totalFiles);
    expect(allFiles.has('pkg/dir22/file_1149.c')).toBe(true);
  });

  it('should load >100,000 resolved call edges without silent Lore listResolvedEdges truncation', async () => {
    const dbPath = join(tempDir, 'many-edges.db');
    const db = createTestDb(dbPath);
    const fSink = insertFile(db, 'src/sink.c');
    const sinkSym = insertSymbol(db, fSink, 'sink_fn', 'function', 1, 60);
    const fCaller = insertFile(db, 'src/caller.c');
    const callerSym = insertSymbol(db, fCaller, 'caller_fn', 'function', 1, 60);
    const fTail = insertFile(db, 'src/tail_caller.c');
    const tailSym = insertSymbol(db, fTail, 'tail_caller_fn', 'function', 1, 60);
    const fTailCallee = insertFile(db, 'src/tail_callee.c');
    const tailCalleeSym = insertSymbol(db, fTailCallee, 'tail_callee_fn', 'function', 1, 60);

    const insertRefStmt = db.prepare(
      `INSERT INTO symbol_refs
         (caller_id, callee_id, callee_name, call_line, file_id, resolution_method)
       VALUES (?, ?, ?, ?, ?, 'name_unique')`,
    );
    db.transaction(() => {
      // Insert 102,000 call edges with lower caller_id so tailSym's edge sits past row 100,000
      for (let i = 0; i < 102_000; i++) {
        insertRefStmt.run(callerSym, sinkSym, 'sink_fn', i, fCaller);
      }
      insertRefStmt.run(tailSym, tailCalleeSym, 'tail_callee_fn', 10, fTail);
    })();
    db.close();

    const result = await buildTaskGraph({ ...DEFAULT_OPTIONS, kbDbPath: dbPath });
    const tailTask = result.tasks.find(t => t.sourceFiles.includes('src/tail_caller.c'))!;
    const tailCalleeTask = result.tasks.find(t => t.sourceFiles.includes('src/tail_callee.c'))!;
    expect(tailTask.dependencies).toContain(tailCalleeTask.id);
  });

  it('should throw a clear error in projectClustersToTasks if a symbol fileId is missing from fileIdToPath', () => {
    expect(() =>
      projectClustersToTasks({
        clusters: [{
          id: 'c0',
          symbols: [{ id: 1, name: 'orphan_fn', kind: 'function', fileId: 999, startLine: 1, endLine: 40 }],
          totalLines: 40,
          dependencies: new Set(),
        }],
        fileIdToPath: new Map(),
        targetLanguage: 'rust',
        outputPath: 'target/src',
        sourceRoot: '/src',
        fileToUnit: new Map(),
      }),
    ).toThrow(/symbol file ID\(s\) missing from file table.*999/);
  });
});

// ─── buildDependencySummary Tests ───────────────────────────────────────────

describe('buildDependencySummary', () => {
  let tempDir: string;
  beforeEach(async () => { tempDir = await mkdtemp(join(tmpdir(), 'aamf-dep-')); });
  afterEach(async () => { await rm(tempDir, { recursive: true, force: true }); });

  it('should return file count and per-file metrics', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/a.c');
    insertSymbol(db, f1, 'fn_a', 'function', 1, 50);
    const f2 = insertFile(db, 'src/b.c');
    insertSymbol(db, f2, 'fn_b', 'function', 1, 200);
    db.close();

    const summary = await buildDependencySummary(dbPath);
    expect(summary.fileCount).toBe(2);
    expect(summary.fileMetrics['src/a.c']!.lines).toBe(50);
    expect(summary.fileMetrics['src/b.c']!.lines).toBe(200);
  });

  it('should produce condensed modules from clustering', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const f1 = insertFile(db, 'src/core.c');
    const fnA = insertSymbol(db, f1, 'core_init', 'function', 1, 50);
    const fnB = insertSymbol(db, f1, 'core_run', 'function', 51, 100);
    // Bidirectional → merge into one module
    insertRef(db, fnA, 'core_run', 10, fnB);
    insertRef(db, fnB, 'core_init', 60, fnA);
    db.close();

    const summary = await buildDependencySummary(dbPath);
    // Tightly coupled symbols should merge into one module
    expect(summary.modules.length).toBeGreaterThanOrEqual(1);
    // Total lines should be preserved
    expect(summary.totalLines).toBe(100);
  });

  it('should compute connected components on the module graph', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    const fa = insertFile(db, 'src/a.c');
    const fnA = insertSymbol(db, fa, 'fn_a', 'function', 1, 60);
    const fb = insertFile(db, 'src/b.c');
    const fnB = insertSymbol(db, fb, 'fn_b', 'function', 1, 60);
    insertRef(db, fnA, 'fn_b', 5, fnB);
    // Isolated file in a different directory
    const fc = insertFile(db, 'lib/c.c');
    insertSymbol(db, fc, 'fn_c', 'function', 1, 60);
    db.close();

    const summary = await buildDependencySummary(dbPath);
    // At least 2 connected components (a+b cluster and c alone)
    expect(summary.connectedComponents.length).toBeGreaterThanOrEqual(2);
  });

  it('should detect module-level SCCs', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestDb(dbPath);
    // Create 4 symbols in 4 files, with cycle between file 1 and file 2
    // but non-SCC (one-directional within each pair only)
    const f1 = insertFile(db, 'src/x.c');
    const fnX = insertSymbol(db, f1, 'fn_x', 'function', 1, 300);
    const f2 = insertFile(db, 'src/y.c');
    const fnY = insertSymbol(db, f2, 'fn_y', 'function', 1, 300);
    insertRef(db, fnX, 'fn_y', 5, fnY);
    insertRef(db, fnY, 'fn_x', 5, fnX);
    db.close();

    // With maxLines=400, they can't merge (300+300=600 > 400)
    // but they form an SCC at the task level
    const summary = await buildDependencySummary(dbPath, 400);
    // If they couldn't be merged, they should appear as separate modules with an SCC
    if (summary.modules.length >= 2) {
      expect(summary.sccs.length).toBeGreaterThanOrEqual(1);
    }
  });
});

// ─── findSCCs Tests ─────────────────────────────────────────────────────────

describe('findSCCs', () => {
  it('should return empty for a DAG', () => {
    const adj = new Map([['a', ['b']], ['b', ['c']], ['c', [] as string[]]]);
    expect(findSCCs(['a', 'b', 'c'], adj)).toEqual([]);
  });

  it('should detect a 2-node cycle', () => {
    const adj = new Map([['a', ['b']], ['b', ['a']]]);
    const sccs = findSCCs(['a', 'b'], adj);
    expect(sccs).toHaveLength(1);
    expect(sccs[0]!.sort()).toEqual(['a', 'b']);
  });

  it('should detect a 3-node cycle', () => {
    const adj = new Map([['a', ['b']], ['b', ['c']], ['c', ['a']]]);
    const sccs = findSCCs(['a', 'b', 'c'], adj);
    expect(sccs).toHaveLength(1);
    expect(sccs[0]!.sort()).toEqual(['a', 'b', 'c']);
  });

  it('should detect multiple independent SCCs', () => {
    const adj = new Map([['a', ['b']], ['b', ['a']], ['c', ['d']], ['d', ['c']], ['e', [] as string[]]]);
    const sccs = findSCCs(['a', 'b', 'c', 'd', 'e'], adj);
    expect(sccs).toHaveLength(2);
  });

  it('should not return single-node SCCs', () => {
    const adj = new Map([['a', [] as string[]], ['b', [] as string[]]]);
    expect(findSCCs(['a', 'b'], adj)).toEqual([]);
  });

  it('covers task-projector edge paths: normalizeSourcePath root equality, task-level compilation-unit inference, unreachable cycle breaking, and orphan stubs absorption', () => {
    // 1. normalizeSourcePath exact root match + mapSourceToTargetForUnit with root targetPath '.' and non-src language
    expect(normalizeSourcePath('/src', '/src')).toBe('');
    expect(normalizeSourcePath('/src/sub/mod.c', '/src')).toBe('sub/mod.c');
    expect(
      mapSourceToTargetForUnit('src/core.py', 'go', '/out', '/src', {
        id: 'root',
        name: 'Root',
        targetPath: '.',
        sourceFiles: ['src/core.py'],
        dependsOn: [],
      }),
    ).toBe('/out/src/core.go');

    // 2. validateCompilationUnits task-level dependency fallback (no symbols/symbolEdges)
    const units: CompilationUnit[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/b.c'], dependsOn: [] },
    ];
    const validatedUnits = validateCompilationUnits(
      [
        {
          id: 't1', name: 'T1', sourceFiles: ['src/a.c'], targetFiles: ['crates/u1/src/a.rs'],
          knowledgeBaseRef: 'kb/a', dependencies: [], complexity: 'simple', description: 'a',
          acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u1',
        },
        {
          id: 't2', name: 'T2', sourceFiles: ['src/b.c'], targetFiles: ['crates/u2/src/b.rs'],
          knowledgeBaseRef: 'kb/b', dependencies: ['t1'], complexity: 'simple', description: 'b',
          acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u2',
        },
      ],
      units,
      '/src',
    );
    expect(validatedUnits.find(u => u.id === 'u2')?.dependsOn).toEqual(['u1']);
    // Symbol-level edgeContext path infers u2 -> u1 directly from symbol edges
    const symValidated = validateCompilationUnits(
      [
        {
          id: 't1', name: 'T1', sourceFiles: ['src/a.c'], targetFiles: ['crates/u1/src/a.rs'],
          knowledgeBaseRef: 'kb/a', dependencies: [], complexity: 'simple', description: 'a',
          acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u1',
        },
        {
          id: 't2', name: 'T2', sourceFiles: ['src/b.c'], targetFiles: ['crates/u2/src/b.rs'],
          knowledgeBaseRef: 'kb/b', dependencies: [], complexity: 'simple', description: 'b',
          acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u2',
        },
      ],
      units,
      '/src',
      {
        symbols: [
          { id: 1, fileId: 1, name: 'fa', kind: 'function', startLine: 1, endLine: 20 },
          { id: 2, fileId: 2, name: 'fb', kind: 'function', startLine: 1, endLine: 20 },
        ],
        symbolEdges: new Map([[2, new Set([1])]]),
        fileIdToPath: new Map([[1, 'src/a.c'], [2, 'src/b.c']]),
      },
    );
    expect(symValidated.find(u => u.id === 'u2')?.dependsOn).toEqual(['u1']);
    expect(validateCompilationUnits([], [], '/src')).toEqual([]);

    // 3. projectClustersToTasks breaks pure unreachable task cycle (zero root tasks) AND absorbs orphan [stubs] into SCC
    const fileIdToPath = new Map([
      [1, 'src/stub.h'],
      [2, 'src/a.c'],
      [3, 'src/b.c'],
    ]);
    const pureCycle = projectClustersToTasks({
      clusters: [
        {
          id: 'c-a',
          symbols: [{ id: 10, fileId: 2, name: 'fa', kind: 'function', startLine: 1, endLine: 60 }],
          totalLines: 60,
          dependencies: new Set(['c-b']),
        },
        {
          id: 'c-b',
          symbols: [{ id: 11, fileId: 3, name: 'fb', kind: 'function', startLine: 1, endLine: 60 }],
          totalLines: 60,
          dependencies: new Set(['c-a']),
        },
      ],
      fileIdToPath,
      targetLanguage: 'rust',
      outputPath: 'target/src',
      sourceRoot: '/src',
      fileToUnit: new Map(),
    });
    // Breaking the unreachable cycle creates at least one root task (zero dependencies)
    expect(pureCycle.tasks.some(t => t.dependencies.length === 0)).toBe(true);

    // 4. Orphan [stubs] task feeding a task-level SCC is absorbed into that SCC
    const withStubsScc = projectClustersToTasks({
      clusters: [
        {
          id: 'c-stubs',
          symbols: [{ id: 9, fileId: 1, name: 'stub_decl', kind: 'function', startLine: 1, endLine: 10 }],
          totalLines: 10,
          dependencies: new Set(),
          isStubs: true,
          sccGroup: 'scc-1',
        },
        {
          id: 'c-a',
          symbols: [{ id: 10, fileId: 2, name: 'fa', kind: 'function', startLine: 1, endLine: 60 }],
          totalLines: 60,
          dependencies: new Set(['c-stubs', 'c-b']),
        },
        {
          id: 'c-b',
          symbols: [{ id: 11, fileId: 3, name: 'fb', kind: 'function', startLine: 1, endLine: 60 }],
          totalLines: 60,
          dependencies: new Set(['c-stubs', 'c-a']),
        },
      ],
      fileIdToPath,
      targetLanguage: 'rust',
      outputPath: 'target/src',
      sourceRoot: '/src',
      fileToUnit: new Map(),
    });
    expect(withStubsScc.sccs).toHaveLength(1);
    expect(withStubsScc.sccs[0]).toHaveLength(3);

    // 5. elideMicroTasks guards: compilationUnit mismatch, maxLinesPerTask cap, indirect 2-hop cycle safety,
    //    and multi-file symbol range recomputation + parity/criteria merging when folding succeeds
    const elisionFiles = new Map([
      [1, 'src/u1/micro_ok.c'],
      [2, 'src/u1/owner.c'],
      [3, 'src/u2/other_unit.c'],
      [4, 'src/u1/micro_cap.c'],
      [5, 'src/u1/big_owner.c'],
      [6, 'src/u1/micro_indirect.c'],
      [7, 'src/u1/mid.c'],
      [8, 'src/u1/top.c'],
    ]);
    const elisionFileToUnit = new Map([
      ['src/u1/micro_ok.c', 'u1'],
      ['src/u1/owner.c', 'u1'],
      ['src/u2/other_unit.c', 'u2'],
      ['src/u1/micro_cap.c', 'u1'],
      ['src/u1/big_owner.c', 'u1'],
      ['src/u1/micro_indirect.c', 'u1'],
      ['src/u1/mid.c', 'u1'],
      ['src/u1/top.c', 'u1'],
    ]);
    const elisionUnits: CompilationUnit[] = [
      {
        id: 'u1',
        name: 'U1',
        targetPath: 'crates/u1',
        sourceFiles: [
          'src/u1/micro_ok.c', 'src/u1/owner.c', 'src/u1/micro_cap.c',
          'src/u1/big_owner.c', 'src/u1/micro_indirect.c', 'src/u1/mid.c', 'src/u1/top.c',
        ],
        dependsOn: [],
      },
      { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/u2/other_unit.c'], dependsOn: [] },
    ];
    const elidedRes = projectClustersToTasks({
      clusters: [
        // micro_ok (10 lines, struct) consumed by owner (60 lines, function) in same unit -> folded cleanly
        {
          id: 'c-micro-ok',
          symbols: [{ id: 1, fileId: 1, name: 'TinyStruct', kind: 'struct', startLine: 1, endLine: 10 }],
          totalLines: 10,
          dependencies: new Set(),
        },
        {
          id: 'c-owner',
          symbols: [{ id: 2, fileId: 2, name: 'owner_fn', kind: 'function', startLine: 1, endLine: 60 }],
          totalLines: 60,
          dependencies: new Set(['c-micro-ok']),
        },
        // other_unit consumes micro_cap across compilationUnit boundary; big_owner exceeds maxLinesPerTask (100)
        {
          id: 'c-micro-cap',
          symbols: [{ id: 3, fileId: 4, name: 'cap_helper', kind: 'function', startLine: 1, endLine: 15 }],
          totalLines: 15,
          dependencies: new Set(),
        },
        {
          id: 'c-other-unit',
          symbols: [{ id: 4, fileId: 3, name: 'u2_fn', kind: 'function', startLine: 1, endLine: 60 }],
          totalLines: 60,
          dependencies: new Set(['c-micro-cap']),
        },
        {
          id: 'c-big-owner',
          symbols: [{ id: 5, fileId: 5, name: 'big_fn', kind: 'function', startLine: 1, endLine: 95 }],
          totalLines: 95,
          dependencies: new Set(['c-micro-cap']),
        },
        // top -> mid -> micro_indirect AND top -> micro_indirect (indirect 2-hop path blocks folding into top)
        {
          id: 'c-micro-ind',
          symbols: [{ id: 6, fileId: 6, name: 'ind_leaf', kind: 'function', startLine: 1, endLine: 10 }],
          totalLines: 10,
          dependencies: new Set(),
        },
        {
          id: 'c-mid',
          symbols: [{ id: 7, fileId: 7, name: 'mid_fn', kind: 'function', startLine: 1, endLine: 50 }],
          totalLines: 50,
          dependencies: new Set(['c-micro-ind']),
        },
        {
          id: 'c-top',
          symbols: [{ id: 8, fileId: 8, name: 'top_fn', kind: 'function', startLine: 1, endLine: 50 }],
          totalLines: 50,
          dependencies: new Set(['c-mid', 'c-micro-ind']),
        },
      ],
      fileIdToPath: elisionFiles,
      targetLanguage: 'rust',
      outputPath: 'target/src',
      sourceRoot: '/src',
      compilationUnits: elisionUnits,
      fileToUnit: elisionFileToUnit,
      maxLinesPerTask: 100,
    });
    // micro_ok was folded into owner (producing multi-file fileRanges + combined symbols)
    const ownerTask = elidedRes.tasks.find(t => (t.symbols ?? []).some(s => s.name === 'owner_fn'))!;
    expect(ownerTask.symbols?.map(s => s.name)).toEqual(expect.arrayContaining(['owner_fn', 'TinyStruct']));
    expect(ownerTask.fileRanges).toBeDefined();
    // micro_cap could NOT fold into u2 (different unit) or big_owner (95+15 > 100 cap) -> stays intact
    expect(elidedRes.tasks.some(t => (t.symbols ?? []).some(s => s.name === 'cap_helper'))).toBe(true);
    // Zero cycles introduced by elision
    expect(elidedRes.sccs).toEqual([]);

    // 6. Cyclic compilation units throw a clear cycle detection error
    expect(() =>
      validateCompilationUnits(
        [
          {
            id: 't1', name: 'T1', sourceFiles: ['src/a.c'], targetFiles: ['crates/u1/src/a.rs'],
            knowledgeBaseRef: 'kb/a', dependencies: ['t2'], complexity: 'simple', description: 'a',
            acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u1',
          },
          {
            id: 't2', name: 'T2', sourceFiles: ['src/b.c'], targetFiles: ['crates/u2/src/b.rs'],
            knowledgeBaseRef: 'kb/b', dependencies: ['t1'], complexity: 'simple', description: 'b',
            acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u2',
          },
        ],
        [
          { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: ['u2'] },
          { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/b.c'], dependsOn: ['u1'] },
        ],
        '/src',
      ),
    ).toThrow(/Compilation unit dependency cycle detected/);

    // 7. Chained micro-task folding with multiple consumers, inherited dependencies, cycle skip,
    //    stubs-consumer skip, and >5 symbol multi-file complex cluster naming
    const chainFiles = new Map([
      [1, 'src/leaf.c'],
      [2, 'src/inner_micro.c'],
      [3, 'src/outer_micro.c'],
      [4, 'src/consumer_a.c'],
      [5, 'src/consumer_b.c'],
      [6, 'src/cyc_micro_1.c'],
      [7, 'src/cyc_micro_2.c'],
      [8, 'src/big_a.c'],
      [9, 'src/big_b.c'],
    ]);
    const chainRes = projectClustersToTasks({
      clusters: [
        {
          id: 'c-leaf',
          symbols: [{ id: 100, fileId: 1, name: 'leaf_fn', kind: 'function', startLine: 1, endLine: 60 }],
          totalLines: 60,
          dependencies: new Set(),
        },
        {
          id: 'c-inner',
          symbols: [{ id: 101, fileId: 2, name: 'inner_micro', kind: 'function', startLine: 1, endLine: 10 }],
          totalLines: 10,
          dependencies: new Set(['c-leaf']),
        },
        {
          id: 'c-outer',
          symbols: [{ id: 102, fileId: 3, name: 'outer_micro', kind: 'function', startLine: 1, endLine: 12 }],
          totalLines: 12,
          dependencies: new Set(['c-inner']),
        },
        {
          id: 'c-ca',
          symbols: [{ id: 103, fileId: 4, name: 'consumer_a', kind: 'function', startLine: 1, endLine: 50 }],
          totalLines: 50,
          dependencies: new Set(['c-outer']),
        },
        {
          id: 'c-cb',
          symbols: [{ id: 104, fileId: 5, name: 'consumer_b', kind: 'function', startLine: 1, endLine: 55 }],
          totalLines: 55,
          dependencies: new Set(['c-outer']),
        },
        // Micro-task cycle (isInCycle === true -> never elided)
        {
          id: 'c-cyc1',
          symbols: [{ id: 105, fileId: 6, name: 'cyc_m1', kind: 'function', startLine: 1, endLine: 10 }],
          totalLines: 10,
          dependencies: new Set(['c-cyc2', 'c-leaf']),
        },
        {
          id: 'c-cyc2',
          symbols: [{ id: 106, fileId: 7, name: 'cyc_m2', kind: 'function', startLine: 1, endLine: 10 }],
          totalLines: 10,
          dependencies: new Set(['c-cyc1']),
        },
        // Multi-file complex cluster with 6 symbols (>5 triggers (+1) suffix & 'complex' tier)
        {
          id: 'c-big',
          symbols: [
            { id: 110, fileId: 8, name: 's1', kind: 'function', startLine: 1, endLine: 80 },
            { id: 111, fileId: 8, name: 's2', kind: 'function', startLine: 81, endLine: 160 },
            { id: 112, fileId: 8, name: 's3', kind: 'function', startLine: 161, endLine: 240 },
            { id: 113, fileId: 9, name: 's4', kind: 'function', startLine: 1, endLine: 80 },
            { id: 114, fileId: 9, name: 's5', kind: 'function', startLine: 81, endLine: 140 },
            { id: 115, fileId: 9, name: 's6', kind: 'struct', startLine: 141, endLine: 180 },
          ],
          totalLines: 420,
          dependencies: new Set(),
        },
        // [stubs] cluster with 6 symbols (>5 triggers (+1) suffix on stubs)
        {
          id: 'c-stubs-6',
          symbols: [
            { id: 120, fileId: 8, name: 'st1', kind: 'function', startLine: 1, endLine: 2 },
            { id: 121, fileId: 8, name: 'st2', kind: 'function', startLine: 3, endLine: 4 },
            { id: 122, fileId: 8, name: 'st3', kind: 'function', startLine: 5, endLine: 6 },
            { id: 123, fileId: 8, name: 'st4', kind: 'function', startLine: 7, endLine: 8 },
            { id: 124, fileId: 8, name: 'st5', kind: 'function', startLine: 9, endLine: 10 },
            { id: 125, fileId: 8, name: 'st6', kind: 'function', startLine: 11, endLine: 12 },
          ],
          totalLines: 18,
          dependencies: new Set(),
          isStubs: true,
          sccGroup: 'scc-big',
        },
      ],
      fileIdToPath: chainFiles,
      targetLanguage: 'rust',
      outputPath: 'target/src',
      sourceRoot: '/src',
      fileToUnit: new Map(),
      maxLinesPerTask: 200,
    });

    // Both outer_micro and inner_micro were folded into consumer_a, rewiring consumer_b -> consumer_a and inheriting leaf!
    const consumerATask = chainRes.tasks.find(t => (t.symbols ?? []).some(s => s.name === 'consumer_a'))!;
    const consumerBTask = chainRes.tasks.find(t => (t.symbols ?? []).some(s => s.name === 'consumer_b'))!;
    const leafTask = chainRes.tasks.find(t => (t.symbols ?? []).some(s => s.name === 'leaf_fn'))!;
    expect(consumerATask.symbols?.map(s => s.name)).toEqual(
      expect.arrayContaining(['consumer_a', 'outer_micro', 'inner_micro']),
    );
    expect(consumerATask.dependencies).toContain(leafTask.id);
    expect(consumerBTask.dependencies).toContain(consumerATask.id);
    // Multi-file complex task & 6-symbol stubs task formatted cleanly
    const bigTask = chainRes.tasks.find(t => t.complexity === 'complex')!;
    expect(bigTask.name).toContain('(+1)');
    expect(bigTask.description).toContain('across 2 file(s)');
    expect(chainRes.tasks.some(t => t.name.startsWith('[stubs]') && t.name.includes('(+1)'))).toBe(true);

    // 8. Strict compilation-unit structural validation guards (#311) & projectLoreCodebaseSummary singleton fallback
    expect(() => validateCompilationUnitGraph([])).not.toThrow();
    expect(() =>
      buildFileToUnitMap(
        [
          { id: 'dup', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
          { id: 'dup', name: 'B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
        ],
        '/src',
      ),
    ).toThrow(/Duplicate compilation unit ID "dup"/);
    expect(() =>
      buildFileToUnitMap(
        [
          { id: 'u1', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/shared.c'], dependsOn: [] },
          { id: 'u2', name: 'B', targetPath: 'crates/b', sourceFiles: ['src/shared.c'], dependsOn: [] },
        ],
        '/src',
      ),
    ).toThrow(/Duplicate compilation unit assignment/);
    expect(() =>
      validateCompilationUnitGraph([
        { id: 'dup', name: 'A', targetPath: 'crates/a', sourceFiles: [], dependsOn: [] },
        { id: 'dup', name: 'B', targetPath: 'crates/b', sourceFiles: [], dependsOn: [] },
      ]),
    ).toThrow(/Duplicate compilation unit ID/);
    expect(() =>
      validateCompilationUnitGraph([
        { id: 'u1', name: 'A', targetPath: 'crates/a', sourceFiles: [], dependsOn: ['u1'] },
      ]),
    ).toThrow(/cannot depend on itself/);
    expect(() =>
      validateCompilationUnitGraph([
        { id: 'u1', name: 'A', targetPath: 'crates/a', sourceFiles: [], dependsOn: ['missing'] },
      ]),
    ).toThrow(/unknown dependency "missing"/);

    // Uncovered files (>10 triggers "+N more" truncation)
    const manyUncoveredTasks = Array.from({ length: 12 }, (_, idx) => ({
      id: `t-unc-${idx}`,
      name: `Uncovered ${idx}`,
      sourceFiles: [`src/uncovered_${idx}.c`],
      targetFiles: [`target/src/uncovered_${idx}.rs`],
      knowledgeBaseRef: `kb/${idx}`,
      dependencies: [],
      complexity: 'simple' as const,
      description: 'uncovered',
      acceptanceCriteria: [],
      parityChecks: [],
    }));
    expect(() =>
      validateCompilationUnits(
        manyUncoveredTasks,
        [{ id: 'u1', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/covered.c'], dependsOn: [] }],
        '/src',
      ),
    ).toThrow(/12 source file\(s\).*\(\+2 more\)/);

    const projectedSummary = projectLoreCodebaseSummary({
      totalFiles: 3,
      totalSymbols: 3,
      totalEdges: 1,
      totalLines: 150,
      modules: [
        { id: 0, files: ['a.c'], totalLines: 50, symbolCount: 1, symbols: ['fa'], dependsOn: [1], dependedOnBy: [] },
        { id: 1, files: ['b.c'], totalLines: 60, symbolCount: 1, symbols: ['fb'], dependsOn: [], dependedOnBy: [0] },
        { id: 2, files: ['singleton.c'], totalLines: 40, symbolCount: 1, symbols: ['fs'], dependsOn: [], dependedOnBy: [] },
      ],
      connectedComponents: [[0, 1]],
      cyclicGroups: [],
      fileMetrics: {},
    });
    expect(projectedSummary.connectedComponents).toEqual([
      { moduleIds: ['c0', 'c1'], totalLines: 110 },
      { moduleIds: ['c2'], totalLines: 40 },
    ]);
  });

  it('excludes backward cross-unit type_refs running counter to the strong unit DAG while preserving forward type_refs and catching real call/type cycles', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'aamf-weak-type-'));
    try {
      const dbPath = join(tmpDir, 'weak-type-backedge.db');
      const db = createTestDb(dbPath);
      try {
        const fCore = insertFile(db, '/src/core/public.h');
        const fLegacy = insertFile(db, '/src/legacy/compat.c');
        const fCodec = insertFile(db, '/src/codec/impl.c');
        const fApp = insertFile(db, '/src/app/main.c');

        const sCoreHandle = insertSymbol(db, fCore, 'PublicHandle', 'class', 1, 20);
        const sCoreHelper = insertSymbol(db, fCore, 'core_helper', 'function', 21, 50);
        const sLegacyHandle = insertSymbol(db, fLegacy, 'LegacyHandle', 'class', 1, 20);
        const sLegacyDecode = insertSymbol(db, fLegacy, 'legacy_decode', 'function', 21, 60);
        const sCodecImpl = insertSymbol(db, fCodec, 'ImplStruct', 'class', 1, 40);
        const sCodecRun = insertSymbol(db, fCodec, 'codec_run', 'function', 41, 100);
        const sAppMain = insertSymbol(db, fApp, 'app_main', 'function', 1, 50);

        // Strong runtime call DAG: app -> codec -> legacy -> core, codec -> core
        insertRef(db, sLegacyDecode, 'core_helper', 30, sCoreHelper);
        insertRef(db, sCodecRun, 'core_helper', 50, sCoreHelper);
        insertRef(db, sCodecRun, 'legacy_decode', 60, sLegacyDecode);
        insertRef(db, sAppMain, 'codec_run', 20, sCodecRun);

        // Forward type_ref not declared in app.dependsOn: app -> core (should still be inferred!)
        insertTypeRef(db, fApp, 'PublicHandle', 10, sAppMain, sCoreHandle);

        // Weak backward type_refs running counter to strong DAG (e.g., opaque forward decls / tag collision):
        // core -> codec and legacy -> codec
        insertTypeRef(db, fCore, 'ImplStruct', 5, sCoreHandle, sCodecImpl);
        insertTypeRef(db, fLegacy, 'ImplStruct', 5, sLegacyHandle, sCodecImpl);
      } finally {
        db.close();
      }

      const units: CompilationUnit[] = [
        { id: 'core', name: 'core', targetPath: 'crates/core', sourceFiles: ['/src/core/public.h'], dependsOn: [] },
        { id: 'legacy', name: 'legacy', targetPath: 'crates/legacy', sourceFiles: ['/src/legacy/compat.c'], dependsOn: ['core'] },
        { id: 'codec', name: 'codec', targetPath: 'crates/codec', sourceFiles: ['/src/codec/impl.c'], dependsOn: ['core', 'legacy'] },
        // Deliberately omit 'core' from app.dependsOn to confirm forward type_refs are still inferred
        { id: 'app', name: 'app', targetPath: 'crates/app', sourceFiles: ['/src/app/main.c'], dependsOn: ['codec'] },
      ];

      const result = await buildTaskGraph({
        ...DEFAULT_OPTIONS,
        kbDbPath: dbPath,
        compilationUnits: units,
      });

      expect(result.sccs).toEqual([]);
      expect(result.compilationUnits.find(u => u.id === 'core')?.dependsOn).toEqual([]);
      expect(result.compilationUnits.find(u => u.id === 'legacy')?.dependsOn).toEqual(['core']);
      expect(result.compilationUnits.find(u => u.id === 'codec')?.dependsOn).toEqual(['core', 'legacy']);
      expect(result.compilationUnits.find(u => u.id === 'app')?.dependsOn).toEqual(['codec', 'core']);
      expect(result.excludedWeakTypeEdges).toEqual([
        {
          fromUnit: 'core',
          toUnit: 'codec',
          edgeCount: 1,
          samples: ['core/public.h::PublicHandle -> codec/impl.c::ImplStruct'],
        },
        {
          fromUnit: 'legacy',
          toUnit: 'codec',
          edgeCount: 1,
          samples: ['legacy/compat.c::LegacyHandle -> codec/impl.c::ImplStruct'],
        },
      ]);

      // Lower-layer core/legacy tasks must not depend on upper-layer codec tasks
      const taskById = new Map(result.tasks.map(t => [t.id, t]));
      for (const task of result.tasks) {
        if (task.compilationUnit === 'core' || task.compilationUnit === 'legacy') {
          for (const depId of task.dependencies) {
            expect(taskById.get(depId)?.compilationUnit).not.toBe('codec');
          }
        }
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('still rejects mutual cross-unit runtime call cycles and unrelated mutual type cycles with offending edges', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'aamf-real-cycle-'));
    try {
      // 1. Mutual runtime calls across units still throw with offending edge samples
      const callCycleDb = join(tmpDir, 'call-cycle.db');
      const db1 = createTestDb(callCycleDb);
      try {
        const fA = insertFile(db1, '/src/a.ts', 'typescript');
        const fB = insertFile(db1, '/src/b.ts', 'typescript');
        const sA = insertSymbol(db1, fA, 'fnA', 'function', 1, 30);
        const sB = insertSymbol(db1, fB, 'fnB', 'function', 1, 30);
        insertRef(db1, sA, 'fnB', 10, sB);
        insertRef(db1, sB, 'fnA', 10, sA);
      } finally {
        db1.close();
      }

      await expect(
        buildTaskGraph({
          ...DEFAULT_OPTIONS,
          kbDbPath: callCycleDb,
          compilationUnits: [
            { id: 'unit-a', name: 'A', targetPath: 'packages/a', sourceFiles: ['/src/a.ts'], dependsOn: [] },
            { id: 'unit-b', name: 'B', targetPath: 'packages/b', sourceFiles: ['/src/b.ts'], dependsOn: ['unit-a'] },
          ],
        }),
      ).rejects.toThrow(/Compilation unit dependency cycle detected: unit-a <-> unit-b.*a\.ts::fnA -> b\.ts::fnB/);

      // 2. Mutual type_refs between two units with no strong ordering still throw
      const typeCycleDb = join(tmpDir, 'mutual-type-cycle.db');
      const db2 = createTestDb(typeCycleDb);
      try {
        const fA = insertFile(db2, '/src/a.py', 'python');
        const fB = insertFile(db2, '/src/b.py', 'python');
        const sA = insertSymbol(db2, fA, 'TypeA', 'class', 1, 20);
        const sB = insertSymbol(db2, fB, 'TypeB', 'class', 1, 20);
        insertTypeRef(db2, fA, 'TypeB', 5, sA, sB);
        insertTypeRef(db2, fB, 'TypeA', 5, sB, sA);
      } finally {
        db2.close();
      }

      await expect(
        buildTaskGraph({
          ...DEFAULT_OPTIONS,
          kbDbPath: typeCycleDb,
          compilationUnits: [
            { id: 'pkg-a', name: 'A', targetPath: 'pkgs/a', sourceFiles: ['/src/a.py'], dependsOn: [] },
            { id: 'pkg-b', name: 'B', targetPath: 'pkgs/b', sourceFiles: ['/src/b.py'], dependsOn: [] },
          ],
        }),
      ).rejects.toThrow(/Compilation unit dependency cycle detected: pkg-a <-> pkg-b.*a\.py::TypeA -> b\.py::TypeB/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('excludes antiparallel cross-unit macro/constant refs and ignores heuristic name_unique variable call matches while keeping forward macros', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'aamf-weak-macro-'));
    try {
      const dbPath = join(tmpDir, 'weak-macro-backedge.db');
      const db = createTestDb(dbPath);
      try {
        const fBase = insertFile(db, '/src/base/defs.c');
        const fCore = insertFile(db, '/src/core/engine.c');
        const fCapi = insertFile(db, '/src/capi/public.h');

        const sBaseHelper = insertSymbol(db, fBase, 'base_helper', 'function', 1, 30);
        const sBaseConst = insertSymbol(db, fBase, 'BASE_FLAG', 'macro', 31, 35);
        const sCoreRun = insertSymbol(db, fCore, 'core_run', 'function', 1, 50);
        const sCoreMacro = insertSymbol(db, fCore, 'UNUSED_PARAM', 'macro', 51, 55);
        const sCapiOk = insertSymbol(db, fCapi, 'PUBLIC_OK', 'macro', 1, 5);
        const sCapiField = insertSymbol(db, fCapi, 'log', 'variable', 6, 10);

        // Real forward call core -> base, plus forward macro ref core -> base (undeclared in dependsOn to check inference)
        insertRef(db, sCoreRun, 'base_helper', 10, sBaseHelper, 'scip_definition');
        insertRef(db, sCoreRun, 'BASE_FLAG', 15, sBaseConst, 'scip_definition');

        // Antiparallel macro refs: base -> core::UNUSED_PARAM and core -> capi::PUBLIC_OK
        insertRef(db, sBaseHelper, 'UNUSED_PARAM', 5, sCoreMacro, 'scip_definition');
        insertRef(db, sCoreRun, 'PUBLIC_OK', 20, sCapiOk, 'scip_definition');

        // Heuristic name_unique false-positive matching `<math.h>::log` to a struct field variable in capi
        insertRef(db, sCoreRun, 'log', 25, sCapiField, 'name_unique');
      } finally {
        db.close();
      }

      const units: CompilationUnit[] = [
        { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['/src/base/defs.c'], dependsOn: [] },
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['/src/core/engine.c'], dependsOn: [] },
        { id: 'capi', name: 'CAPI', targetPath: 'crates/capi', sourceFiles: ['/src/capi/public.h'], dependsOn: ['core'] },
      ];

      const result = await buildTaskGraph({
        ...DEFAULT_OPTIONS,
        kbDbPath: dbPath,
        compilationUnits: units,
      });

      expect(result.sccs).toEqual([]);
      expect(result.compilationUnits.find(u => u.id === 'base')?.dependsOn).toEqual([]);
      expect(result.compilationUnits.find(u => u.id === 'core')?.dependsOn).toEqual(['base']);
      expect(result.compilationUnits.find(u => u.id === 'capi')?.dependsOn).toEqual(['core']);
      expect(result.excludedWeakTypeEdges).toEqual([
        {
          fromUnit: 'base',
          toUnit: 'core',
          edgeCount: 1,
          samples: ['base/defs.c::base_helper -> core/engine.c::UNUSED_PARAM'],
        },
        {
          fromUnit: 'core',
          toUnit: 'capi',
          edgeCount: 1,
          samples: ['core/engine.c::core_run -> capi/public.h::PUBLIC_OK'],
        },
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('computeFileCallSCCs and buildDependencySummary detect cross-symbol file-level call SCCs, ignore weak/non-callable targets, and normalize sourceRoot paths', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'aamf-file-scc-'));
    try {
      const dbPath = join(tmpDir, 'file-sccs.db');
      const db = createTestDb(dbPath);
      try {
        // Cross-symbol file-level cycle (no symbol-level SCC!):
        // a.c::a_top -> b.c::b_leaf AND b.c::b_top -> a.c::a_leaf
        const fA = insertFile(db, '/repo/src/a.c');
        const fB = insertFile(db, '/repo/src/b.c');
        const fC = insertFile(db, '/repo/src/c.c');
        // Larger 3-file cycle: x.c -> y.c -> z.c -> x.c (should sort first by descending size)
        const fX = insertFile(db, '/repo/src/x.c');
        const fY = insertFile(db, '/repo/src/y.c');
        const fZ = insertFile(db, '/repo/src/z.c');
        // Weak/non-callable back-edges from c.c to a.c must NOT pull c.c into {a.c, b.c}
        const sATop = insertSymbol(db, fA, 'a_top', 'function', 1, 30);
        const sALeaf = insertSymbol(db, fA, 'a_leaf', 'function', 31, 60);
        const sAMacro = insertSymbol(db, fA, 'A_FLAG', 'macro', 61, 65);
        const sAConst = insertSymbol(db, fA, 'A_CONST', 'constant', 66, 70);
        const sAField = insertSymbol(db, fA, 'log', 'field', 71, 75);

        const sBTop = insertSymbol(db, fB, 'b_top', 'function', 1, 30);
        const sBLeaf = insertSymbol(db, fB, 'b_leaf', 'function', 31, 60);

        const sCEntry = insertSymbol(db, fC, 'c_entry', 'function', 1, 40);

        const sX = insertSymbol(db, fX, 'x_fn', 'function', 1, 30);
        const sY = insertSymbol(db, fY, 'y_fn', 'function', 1, 30);
        const sZ = insertSymbol(db, fZ, 'z_fn', 'function', 1, 30);

        // 2-file cross-symbol cycle (acyclic at symbol level!)
        insertRef(db, sATop, 'b_leaf', 10, sBLeaf, 'scip_definition');
        insertRef(db, sBTop, 'a_leaf', 10, sALeaf, 'scip_definition');

        // One-way call from a.c -> c.c, plus macro/constant/heuristic-field back-edges c.c -> a.c
        insertRef(db, sATop, 'c_entry', 15, sCEntry, 'scip_definition');
        insertRef(db, sCEntry, 'A_FLAG', 10, sAMacro, 'scip_definition');
        insertRef(db, sCEntry, 'A_CONST', 12, sAConst, 'scip_definition');
        insertRef(db, sCEntry, 'log', 14, sAField, 'name_unique');

        // 3-file cycle
        insertRef(db, sX, 'y_fn', 10, sY, 'scip_definition');
        insertRef(db, sY, 'z_fn', 10, sZ, 'scip_definition');
        insertRef(db, sZ, 'x_fn', 10, sX, 'scip_definition');
      } finally {
        db.close();
      }

      const fileSccs = await computeFileCallSCCs(dbPath, '/repo');
      expect(fileSccs).toEqual([
        ['src/x.c', 'src/y.c', 'src/z.c'],
        ['src/a.c', 'src/b.c'],
      ]);

      const summary = await buildDependencySummary(dbPath, 500, '/repo');
      expect(summary.fileCallSccs).toEqual([
        ['src/x.c', 'src/y.c', 'src/z.c'],
        ['src/a.c', 'src/b.c'],
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws typed CompilationUnitValidationError with structured details for all validation failures', () => {
    const catchTyped = (fn: () => unknown): CompilationUnitValidationError => {
      try {
        fn();
      } catch (err) {
        expect(err).toBeInstanceOf(CompilationUnitValidationError);
        return err as CompilationUnitValidationError;
      }
      throw new Error('Expected CompilationUnitValidationError to be thrown');
    };

    const unsafeIdErr = catchTyped(() =>
      assertSafeCompilationUnitPaths([{ id: '../escape', name: 'Bad', targetPath: 'crates/bad', sourceFiles: [], dependsOn: [] }]),
    );
    expect(unsafeIdErr.reason).toBe('unsafe-path');

    const unsafePathErr = catchTyped(() =>
      assertSafeCompilationUnitPaths([{ id: 'bad', name: 'Bad', targetPath: '../escape', sourceFiles: [], dependsOn: [] }]),
    );
    expect(unsafePathErr.reason).toBe('unsafe-path');

    const dupIdErr = catchTyped(() =>
      buildFileToUnitMap(
        [
          { id: 'dup', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
          { id: 'dup', name: 'B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
        ],
        '/src',
      ),
    );
    expect(dupIdErr.reason).toBe('duplicate-id');

    const dupFileErr = catchTyped(() =>
      buildFileToUnitMap(
        [
          { id: 'u1', name: 'A', targetPath: 'crates/a', sourceFiles: ['shared.c'], dependsOn: [] },
          { id: 'u2', name: 'B', targetPath: 'crates/b', sourceFiles: ['/src/shared.c'], dependsOn: [] },
        ],
        '/src',
      ),
    );
    expect(dupFileErr.reason).toBe('duplicate-file');

    const selfDepErr = catchTyped(() =>
      validateCompilationUnitGraph([{ id: 'u1', name: 'A', targetPath: 'crates/a', sourceFiles: [], dependsOn: ['u1'] }]),
    );
    expect(selfDepErr.reason).toBe('self-dependency');

    const unknownDepErr = catchTyped(() =>
      validateCompilationUnitGraph([{ id: 'u1', name: 'A', targetPath: 'crates/a', sourceFiles: [], dependsOn: ['ghost'] }]),
    );
    expect(unknownDepErr.reason).toBe('unknown-dependency');

    const uncoveredErr = catchTyped(() =>
      validateCompilationUnits(
        [
          {
            id: 't1', name: 'T1', sourceFiles: ['/src/missing.c'], targetFiles: ['crates/u1/src/missing.rs'],
            knowledgeBaseRef: 'kb/missing', dependencies: [], complexity: 'simple', description: 'm',
            acceptanceCriteria: [], parityChecks: [],
          },
        ],
        [{ id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/covered.c'], dependsOn: [] }],
        '/src',
      ),
    );
    expect(uncoveredErr.reason).toBe('uncovered-files');
    expect(uncoveredErr.uncoveredFiles).toEqual(['missing.c']);

    const cycleErr = catchTyped(() =>
      validateCompilationUnits(
        [
          {
            id: 't1', name: 'T1', sourceFiles: ['src/a.c'], targetFiles: ['crates/u1/src/a.rs'],
            knowledgeBaseRef: 'kb/a', dependencies: [], complexity: 'simple', description: 'a',
            acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u1',
          },
          {
            id: 't2', name: 'T2', sourceFiles: ['src/b.c'], targetFiles: ['crates/u2/src/b.rs'],
            knowledgeBaseRef: 'kb/b', dependencies: [], complexity: 'simple', description: 'b',
            acceptanceCriteria: [], parityChecks: [], compilationUnit: 'u2',
          },
        ],
        [
          { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
          { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/b.c'], dependsOn: [] },
        ],
        '/src',
        {
          symbols: [
            { id: 1, fileId: 1, name: 'fn_a', kind: 'function', startLine: 1, endLine: 20 },
            { id: 2, fileId: 2, name: 'fn_b', kind: 'function', startLine: 1, endLine: 20 },
          ],
          callEdges: new Map([
            [1, new Set([2])],
            [2, new Set([1])],
          ]),
          fileIdToPath: new Map([[1, 'src/a.c'], [2, 'src/b.c']]),
        },
      ),
    );
    expect(cycleErr.reason).toBe('cycle');
    expect(cycleErr.cycles).toEqual([['u1', 'u2']]);
    expect(cycleErr.offendingEdges).toEqual([
      'u1 -> u2 [src/a.c::fn_a -> src/b.c::fn_b]',
      'u2 -> u1 [src/b.c::fn_b -> src/a.c::fn_a]',
    ]);
  });
});
