/**
 * Regression and seeded property-based invariant tests for task-graph
 * clustering, SCC splitting, and single-symbol line-range chunking.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { openDb, presentationLineToStorage, type Database } from '@jafreck/lore';
import { buildMigrationClusters, findSCCs } from '../../src/core/graph-clustering.js';
import {
  SINGLE_SYMBOL_SOFT_CAP_MULTIPLIER,
  splitOversizedSCC,
  type Cluster,
  type SymbolInfo,
} from '../../src/core/scc-splitter.js';
import { buildTaskGraph } from '../../src/core/task-graph-builder.js';
import { topologicalSort } from '../../src/execution/task-graph.js';
import type { MigrationTask } from '../../src/agents/types.js';

// ─── Deterministic Mulberry32 PRNG ──────────────────────────────────────────

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function randBool(rng: () => number, probability: number): boolean {
  return rng() < probability;
}

// ─── SQLite KB Fixture Helpers ──────────────────────────────────────────────

interface SyntheticFile {
  id: number;
  path: string;
}

interface SyntheticGraph {
  files: SyntheticFile[];
  symbols: SymbolInfo[];
  edges: Map<number, Set<number>>;
  maxLines: number;
}

function writeGraphToDb(dbPath: string, graph: SyntheticGraph): void {
  const db: Database.Database = openDb(dbPath);
  try {
    db.prepare(
      `INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`,
    ).run();

    const fileIdMap = new Map<number, number>();
    const insertFileStmt = db.prepare('INSERT INTO files (path, language) VALUES (?, ?)');
    for (const f of graph.files) {
      const dbFileId = Number(insertFileStmt.run(f.path, 'c').lastInsertRowid);
      fileIdMap.set(f.id, dbFileId);
    }

    const symIdMap = new Map<number, number>();
    const symToDbFile = new Map<number, number>();
    const symMap = new Map<number, SymbolInfo>();
    const insertSymStmt = db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
    );
    for (const s of graph.symbols) {
      const dbFileId = fileIdMap.get(s.fileId)!;
      const dbSymId = Number(
        insertSymStmt.run(
          dbFileId,
          s.name,
          s.kind,
          presentationLineToStorage(s.startLine),
          presentationLineToStorage(s.endLine),
        ).lastInsertRowid,
      );
      symIdMap.set(s.id, dbSymId);
      symToDbFile.set(s.id, dbFileId);
      symMap.set(s.id, s);
    }

    const insertRefStmt = db.prepare(
      `INSERT INTO symbol_refs
         (caller_id, callee_id, callee_name, call_line, file_id, resolution_method)
       VALUES (?, ?, ?, ?, ?, 'name_unique')`,
    );
    for (const [fromId, toIds] of graph.edges) {
      const callerDbId = symIdMap.get(fromId)!;
      const callerSym = symMap.get(fromId)!;
      const callerFileId = symToDbFile.get(fromId)!;
      for (const toId of toIds) {
        if (toId === fromId) continue;
        const calleeDbId = symIdMap.get(toId)!;
        const calleeSym = symMap.get(toId)!;
        insertRefStmt.run(
          callerDbId,
          calleeDbId,
          calleeSym.name,
          presentationLineToStorage(callerSym.startLine),
          callerFileId,
        );
      }
    }
  } finally {
    db.close();
  }
}

function detectSymbolSCCsFromEdges(
  symbols: SymbolInfo[],
  edges: Map<number, Set<number>>,
): number[][] {
  const nodeIds = symbols.map(s => String(s.id));
  const adj = new Map<string, string[]>();
  for (const s of symbols) {
    adj.set(
      String(s.id),
      [...(edges.get(s.id) ?? [])].map(id => String(id)),
    );
  }
  return findSCCs(nodeIds, adj).map(scc => scc.map(Number));
}

function addEdge(edges: Map<number, Set<number>>, from: number, to: number): void {
  if (from === to) return;
  let set = edges.get(from);
  if (!set) {
    set = new Set();
    edges.set(from, set);
  }
  set.add(to);
}

/**
 * Contract reported task-level SCCs into synthetic super-nodes so
 * TaskQueue.topologicalSort can verify the condensed task graph is a DAG.
 */
function contractTaskSCCs(tasks: MigrationTask[], sccs: string[][]): MigrationTask[] {
  if (sccs.length === 0) return tasks;

  const taskToSuper = new Map<string, string>();
  const superMembers = new Map<string, Set<string>>();
  for (let i = 0; i < sccs.length; i++) {
    const superId = `__scc_${i}__`;
    const memberSet = new Set(sccs[i]!);
    superMembers.set(superId, memberSet);
    for (const tid of memberSet) taskToSuper.set(tid, superId);
  }

  const contracted: MigrationTask[] = [];
  const taskMap = new Map(tasks.map(t => [t.id, t]));

  for (const [superId, members] of superMembers) {
    const deps = new Set<string>();
    for (const mid of members) {
      const t = taskMap.get(mid);
      if (!t) continue;
      for (const dep of t.dependencies) {
        const mapped = taskToSuper.get(dep) ?? dep;
        if (mapped !== superId) deps.add(mapped);
      }
    }
    contracted.push({
      id: superId,
      name: superId,
      sourceFiles: [],
      targetFiles: [],
      knowledgeBaseRef: '',
      dependencies: [...deps],
      complexity: 'simple',
      description: superId,
      acceptanceCriteria: [],
      parityChecks: [],
    });
  }

  for (const t of tasks) {
    if (taskToSuper.has(t.id)) continue;
    const deps = new Set<string>();
    for (const dep of t.dependencies) {
      const mapped = taskToSuper.get(dep) ?? dep;
      if (mapped !== t.id) deps.add(mapped);
    }
    contracted.push({ ...t, dependencies: [...deps] });
  }

  return contracted;
}

/** Check whether a target path stays strictly inside `outputPath`. */
function isInsideOutputPath(targetFile: string, outputPath: string): boolean {
  const normalizedOut = posix.normalize(outputPath).replace(/\/+$/, '');
  const normalizedTarget = posix.normalize(targetFile);
  return normalizedTarget.startsWith(`${normalizedOut}/`) && !normalizedTarget.includes('/../');
}

// ─── Targeted Regression Tests ──────────────────────────────────────────────

describe('SCC splitting and line-range chunking regression tests', () => {
  let tempDir: string;
  beforeEach(async () => { tempDir = await mkdtemp(join(tmpdir(), 'aamf-tgi-reg-')); });
  afterEach(async () => { await rm(tempDir, { recursive: true, force: true }); });

  it('orders splitOversizedSCC chunks bottom-up (dependencies/callees before callers)', () => {
    // entry -> mid -> leaf, plus back-edge leaf -> entry so all 3 form an SCC
    const entry: SymbolInfo = { id: 1, name: 'entry', kind: 'function', fileId: 1, startLine: 1, endLine: 150 };
    const mid: SymbolInfo = { id: 2, name: 'mid', kind: 'function', fileId: 1, startLine: 151, endLine: 300 };
    const leaf: SymbolInfo = { id: 3, name: 'leaf', kind: 'function', fileId: 1, startLine: 301, endLine: 450 };
    const extra: SymbolInfo = { id: 4, name: 'extra', kind: 'function', fileId: 1, startLine: 451, endLine: 600 };

    // entry has highest out-degree (calls mid and extra), mid calls leaf,
    // leaf and extra call entry back to form a single SCC.
    const edges = new Map<number, Set<number>>([
      [1, new Set([2, 4])],
      [2, new Set([3])],
      [3, new Set([1])],
      [4, new Set([1])],
    ]);

    const chunks = splitOversizedSCC([entry, mid, leaf, extra], edges, 200, 0, 4);
    const stubs = chunks[0]!;
    const implChunks = chunks.slice(1);

    expect(stubs.isStubs).toBe(true);
    expect(stubs.dependencies.size).toBe(0);
    expect(implChunks.length).toBe(4);

    // Find chunk index for each symbol
    const chunkIndexOf = (name: string): number =>
      implChunks.findIndex(c => c.symbols.some(s => s.name === name));

    // Bottom-up order: leaf before mid, mid before entry, extra before entry
    expect(chunkIndexOf('leaf')).toBeLessThan(chunkIndexOf('mid'));
    expect(chunkIndexOf('mid')).toBeLessThan(chunkIndexOf('entry'));
    expect(chunkIndexOf('extra')).toBeLessThan(chunkIndexOf('entry'));

    // Sequential acyclic dependencies: chunk[i] depends on stubs and chunk[i-1]
    for (let i = 0; i < implChunks.length; i++) {
      expect(implChunks[i]!.dependencies.has(stubs.id)).toBe(true);
      if (i > 0) {
        expect(implChunks[i]!.dependencies.has(implChunks[i - 1]!.id)).toBe(true);
      }
    }
  });

  it('preserves line-range dependency chain and external deps/callers for a single giant symbol', async () => {
    const graph: SyntheticGraph = {
      files: [
        { id: 1, path: 'src/helper.c' },
        { id: 2, path: 'src/giant.c' },
        { id: 3, path: 'src/caller.c' },
      ],
      symbols: [
        { id: 1, name: 'helper_fn', kind: 'function', fileId: 1, startLine: 1, endLine: 80 },
        { id: 2, name: 'giant_fn', kind: 'function', fileId: 2, startLine: 1, endLine: 1600 },
        { id: 3, name: 'caller_fn', kind: 'function', fileId: 3, startLine: 1, endLine: 80 },
      ],
      edges: new Map([
        [2, new Set([1])], // giant depends on helper
        [3, new Set([2])], // caller depends on giant
      ]),
      maxLines: 500,
    };

    const dbPath = join(tempDir, 'kb.db');
    writeGraphToDb(dbPath, graph);

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 500,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    expect(result.sccs).toEqual([]);

    const helperTask = result.tasks.find(t => t.sourceFiles.includes('src/helper.c'))!;
    const callerTask = result.tasks.find(t => t.sourceFiles.includes('src/caller.c'))!;
    const giantChunks = result.tasks
      .filter(t => t.sourceFiles.includes('src/giant.c'))
      .sort((a, b) => a.lineRange!.start - b.lineRange!.start);

    expect(giantChunks).toHaveLength(4);

    // Every chunk fits within maxLines and tiles 1..1600 contiguously
    let expectedStart = 1;
    for (let i = 0; i < giantChunks.length; i++) {
      const chunk = giantChunks[i]!;
      expect(chunk.totalLines).toBeLessThanOrEqual(500);
      expect(chunk.lineRange!.start).toBe(expectedStart);
      expectedStart = chunk.lineRange!.end + 1;
      if (i === 0) {
        expect(chunk.dependencies).toContain(helperTask.id);
      } else {
        expect(chunk.dependencies).toContain(giantChunks[i - 1]!.id);
      }
    }
    expect(expectedStart - 1).toBe(1600);

    // External caller depends on the FINAL chunk
    expect(callerTask.dependencies).toContain(giantChunks[giantChunks.length - 1]!.id);

    // Topological sort succeeds and obeys helper -> chunk0 -> chunk1 -> chunk2 -> chunk3 -> caller
    const sorted = topologicalSort(result.tasks);
    const pos = new Map(sorted.map((t, idx) => [t.id, idx]));
    expect(pos.get(helperTask.id)!).toBeLessThan(pos.get(giantChunks[0]!.id)!);
    for (let i = 1; i < giantChunks.length; i++) {
      expect(pos.get(giantChunks[i - 1]!.id)!).toBeLessThan(pos.get(giantChunks[i]!.id)!);
    }
    expect(pos.get(giantChunks[giantChunks.length - 1]!.id)!).toBeLessThan(pos.get(callerTask.id)!);
  });

  it('prevents cycle re-injection when splitting oversized symbol SCCs', async () => {
    const symbols: SymbolInfo[] = [
      { id: 100, name: 'ext_dep', kind: 'function', fileId: 2, startLine: 1, endLine: 80 },
      { id: 200, name: 'ext_caller', kind: 'function', fileId: 3, startLine: 1, endLine: 80 },
    ];
    const edges = new Map<number, Set<number>>();
    for (let i = 1; i <= 8; i++) {
      symbols.push({
        id: i,
        name: `scc_fn_${i}`,
        kind: 'function',
        fileId: 1,
        startLine: (i - 1) * 100 + 1,
        endLine: i * 100,
      });
    }
    // Full bidirectional cycle across all 8 symbols
    for (let i = 1; i <= 8; i++) {
      const next = (i % 8) + 1;
      addEdge(edges, i, next);
      addEdge(edges, next, i);
    }
    // External dependency and caller
    addEdge(edges, 3, 100);
    addEdge(edges, 200, 1);

    const dbPath = join(tempDir, 'kb.db');
    writeGraphToDb(dbPath, {
      files: [
        { id: 1, path: 'src/scc.c' },
        { id: 2, path: 'src/dep.c' },
        { id: 3, path: 'src/caller.c' },
      ],
      symbols,
      edges,
      maxLines: 250,
    });

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 250,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    // Zero cycles after splitting the oversized SCC
    expect(result.sccs).toEqual([]);
    const sorted = topologicalSort(result.tasks);
    expect(sorted).toHaveLength(result.tasks.length);

    // Exactly one stubs task, placed before all SCC chunks
    const stubsTasks = result.tasks.filter(t => t.name.startsWith('[stubs]'));
    expect(stubsTasks).toHaveLength(1);

    const pos = new Map(sorted.map((t, idx) => [t.id, idx]));
    const depTask = result.tasks.find(t => t.sourceFiles.includes('src/dep.c'))!;
    const callerTask = result.tasks.find(t => t.sourceFiles.includes('src/caller.c'))!;
    const sccChunkFor3 = result.tasks.find(t => !t.name.startsWith('[stubs]') && t.symbols?.some(s => s.name === 'scc_fn_3'))!;
    const sccChunkFor1 = result.tasks.find(t => !t.name.startsWith('[stubs]') && t.symbols?.some(s => s.name === 'scc_fn_1'))!;

    expect(pos.get(stubsTasks[0]!.id)!).toBeLessThan(pos.get(sccChunkFor1.id)!);
    expect(pos.get(stubsTasks[0]!.id)!).toBeLessThan(pos.get(sccChunkFor3.id)!);
    expect(pos.get(depTask.id)!).toBeLessThan(pos.get(sccChunkFor3.id)!);
    expect(pos.get(sccChunkFor1.id)!).toBeLessThan(pos.get(callerTask.id)!);
  });

  it('avoids creating artificial task-level cycles during same-file packing', async () => {
    // No symbol-level cycle exists: a1 -> b1 and b2 -> a2.
    // Cycle-aware same-file packing keeps the clusters acyclic rather than
    // collapsing {a1, a2} and {b1, b2} into an artificial cycle requiring stubs.
    const graph: SyntheticGraph = {
      files: [
        { id: 1, path: 'src/a.c' },
        { id: 2, path: 'src/b.c' },
      ],
      symbols: [
        { id: 1, name: 'a1', kind: 'function', fileId: 1, startLine: 1, endLine: 200 },
        { id: 2, name: 'a2', kind: 'function', fileId: 1, startLine: 201, endLine: 400 },
        { id: 3, name: 'b1', kind: 'function', fileId: 2, startLine: 1, endLine: 200 },
        { id: 4, name: 'b2', kind: 'function', fileId: 2, startLine: 201, endLine: 400 },
      ],
      edges: new Map([
        [1, new Set([3])],
        [4, new Set([2])],
      ]),
      maxLines: 500,
    };

    const dbPath = join(tempDir, 'kb.db');
    writeGraphToDb(dbPath, graph);

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 500,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    expect(result.sccs).toEqual([]);
    expect(() => topologicalSort(result.tasks)).not.toThrow();
    const stubsTasks = result.tasks.filter(t => t.name.startsWith('[stubs]'));
    expect(stubsTasks).toHaveLength(0);
  });

  it('chunks oversized [stubs] tasks to stay within maxLinesPerTask and preserves stub totalLines', async () => {
    // 100 mutually-recursive 20-line symbols (2000 body lines total) with maxLines=200
    // and Rust linesPerStub=5 -> max 40 symbols per stub chunk -> 3 sequential stub chunks.
    const symbols: SyntheticGraph['symbols'] = [];
    const edges = new Map<number, Set<number>>();
    const count = 100;
    for (let i = 1; i <= count; i++) {
      symbols.push({
        id: i,
        name: `scc_sym_${i}`,
        kind: 'function',
        fileId: 1,
        startLine: (i - 1) * 20 + 1,
        endLine: i * 20,
      });
      edges.set(i, new Set([i === count ? 1 : i + 1]));
    }

    const dbPath = join(tempDir, 'kb.db');
    writeGraphToDb(dbPath, {
      files: [{ id: 1, path: 'src/big_scc.c' }],
      symbols,
      edges,
      maxLines: 200,
    });

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 200,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    expect(result.sccs).toEqual([]);
    const sorted = topologicalSort(result.tasks);
    const pos = new Map(sorted.map((t, idx) => [t.id, idx]));

    const stubsTasks = result.tasks.filter(t => t.name.startsWith('[stubs]'));
    const implTasks = result.tasks.filter(t => !t.name.startsWith('[stubs]'));
    expect(stubsTasks).toHaveLength(3);
    for (const stub of stubsTasks) {
      expect(stub.totalLines).toBeLessThanOrEqual(200);
    }
    for (const stub of stubsTasks) {
      for (const impl of implTasks) {
        expect(pos.get(stub.id)!).toBeLessThan(pos.get(impl.id)!);
      }
    }
  });

  it('handles a single giant symbol inside an oversized SCC without cycles or dropped lines', async () => {
    const graph: SyntheticGraph = {
      files: [
        { id: 1, path: 'src/giant_scc.c' },
        { id: 2, path: 'src/dep.c' },
        { id: 3, path: 'src/caller.c' },
      ],
      symbols: [
        { id: 1, name: 'giant_scc_fn', kind: 'function', fileId: 1, startLine: 1, endLine: 1400 },
        { id: 2, name: 'partner_fn', kind: 'function', fileId: 1, startLine: 1401, endLine: 1520 },
        { id: 3, name: 'ext_dep', kind: 'function', fileId: 2, startLine: 1, endLine: 80 },
        { id: 4, name: 'ext_caller', kind: 'function', fileId: 3, startLine: 1, endLine: 80 },
      ],
      edges: new Map([
        [1, new Set([2, 3])],
        [2, new Set([1])],
        [4, new Set([1])],
      ]),
      maxLines: 500,
    };

    const dbPath = join(tempDir, 'kb.db');
    writeGraphToDb(dbPath, graph);

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 500,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    expect(result.sccs).toEqual([]);
    expect(() => topologicalSort(result.tasks)).not.toThrow();

    const giantChunks = result.tasks
      .filter(t => !t.name.startsWith('[stubs]') && t.symbols?.some(s => s.name === 'giant_scc_fn'))
      .sort((a, b) => a.lineRange!.start - b.lineRange!.start);
    expect(giantChunks).toHaveLength(3);
    for (let i = 0; i < giantChunks.length; i++) {
      expect(giantChunks[i]!.totalLines).toBeLessThanOrEqual(500);
      if (i > 0) {
        expect(giantChunks[i]!.dependencies).toContain(giantChunks[i - 1]!.id);
      }
    }
  });

  it('seeds split SCC structural chain deps into Step 2 wouldCreateCycle so acyclic same-file symbols never get fused into a mega-SCC', async () => {
    // Oversized SCC across scc_1..scc_4 (each 100L, maxLines=250 -> 2 sequential impl chunks + 1 stubs chunk).
    // Two acyclic functions in src/helper.c sit on opposite sides of the SCC chain:
    //   early_chunk -> helper_low, and helper_high -> late_chunk.
    // Without seeding structural chunk[1] -> chunk[0] edges before Step 2 same-file packing,
    // Step 2 merges {helper_low, helper_high}, creating an artificial task-level cycle that
    // absorbs helper.c into the SCC stubs.
    const symbols: SymbolInfo[] = [
      { id: 1, name: 'scc_1', kind: 'function', fileId: 1, startLine: 1, endLine: 100 },
      { id: 2, name: 'scc_2', kind: 'function', fileId: 1, startLine: 101, endLine: 200 },
      { id: 3, name: 'scc_3', kind: 'function', fileId: 1, startLine: 201, endLine: 300 },
      { id: 4, name: 'scc_4', kind: 'function', fileId: 1, startLine: 301, endLine: 400 },
      { id: 5, name: 'helper_low', kind: 'function', fileId: 2, startLine: 1, endLine: 60 },
      { id: 6, name: 'helper_high', kind: 'function', fileId: 2, startLine: 61, endLine: 120 },
    ];
    const edges = new Map<number, Set<number>>([
      [1, new Set([2])],
      [2, new Set([3])],
      [3, new Set([4, 5])],
      [4, new Set([1])],
      [5, new Set()],
      [6, new Set([1, 2, 3, 4])],
    ]);

    const dbPath = join(tempDir, 'scc-step2-structural.db');
    writeGraphToDb(dbPath, {
      files: [
        { id: 1, path: 'src/scc.c' },
        { id: 2, path: 'src/helper.c' },
      ],
      symbols,
      edges,
      maxLines: 250,
    });

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 250,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    expect(result.sccs).toEqual([]);
    expect(() => topologicalSort(result.tasks)).not.toThrow();
    const stubsTasks = result.tasks.filter(t => t.name.startsWith('[stubs]'));
    expect(stubsTasks).toHaveLength(1);
    const stubSymNames = new Set(stubsTasks.flatMap(t => (t.symbols ?? []).map(s => s.name)));
    // Acyclic helper functions must NOT be fused into the SCC stubs
    expect(stubSymNames.has('helper_low')).toBe(false);
    expect(stubSymNames.has('helper_high')).toBe(false);
    expect(stubSymNames.size).toBe(4);
  });

  it('preserves external dependencies on [stubs] clusters so stub signatures run after referenced external types', async () => {
    const symbols: SymbolInfo[] = [
      { id: 100, name: 'SharedType', kind: 'class', fileId: 2, startLine: 1, endLine: 60 },
      { id: 1, name: 'cyc_1', kind: 'function', fileId: 1, startLine: 1, endLine: 120 },
      { id: 2, name: 'cyc_2', kind: 'function', fileId: 1, startLine: 121, endLine: 240 },
      { id: 3, name: 'cyc_3', kind: 'function', fileId: 1, startLine: 241, endLine: 360 },
      { id: 4, name: 'cyc_4', kind: 'function', fileId: 1, startLine: 361, endLine: 480 },
    ];
    const edges = new Map<number, Set<number>>([
      [1, new Set([2, 100])],
      [2, new Set([3])],
      [3, new Set([4])],
      [4, new Set([1])],
      [100, new Set()],
    ]);

    const dbPath = join(tempDir, 'stubs-ext-deps.db');
    writeGraphToDb(dbPath, {
      files: [
        { id: 1, path: 'src/cyc.c' },
        { id: 2, path: 'src/types.h' },
      ],
      symbols,
      edges,
      maxLines: 250,
    });

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 250,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    expect(result.sccs).toEqual([]);
    const sorted = topologicalSort(result.tasks);
    const pos = new Map(sorted.map((t, idx) => [t.id, idx]));
    const typeTask = result.tasks.find(t => t.symbols?.some(s => s.name === 'SharedType'))!;
    const stubsTask = result.tasks.find(t => t.name.startsWith('[stubs]'))!;

    expect(stubsTask.dependencies).toContain(typeTask.id);
    expect(pos.get(typeTask.id)!).toBeLessThan(pos.get(stubsTask.id)!);
  });

  it('peels a single low-caller hub dispatcher from a multi-file oversized SCC instead of stubbing every member', async () => {
    // Construct a 25-symbol, 5-file oversized SCC bridged solely through one hub dispatcher `global_init`:
    //   - `global_init` (file 1) calls entry points of 4 separate subsystems (files 2..5, 6 functions each).
    //   - Each subsystem calls `global_init` back via a single auto-init guard.
    //   - `ext_type` (file 6) is referenced by `global_init`, and `ext_caller` (file 7) calls `global_init`.
    const files: SyntheticFile[] = [
      { id: 1, path: 'src/init.c' },
      { id: 2, path: 'src/sub_a.c' },
      { id: 3, path: 'src/sub_b.c' },
      { id: 4, path: 'src/sub_c.c' },
      { id: 5, path: 'src/sub_d.c' },
      { id: 6, path: 'src/types.h' },
      { id: 7, path: 'src/app.c' },
    ];
    const symbols: SymbolInfo[] = [
      { id: 1, name: 'global_init', kind: 'function', fileId: 1, startLine: 1, endLine: 80 },
      { id: 200, name: 'InitConfig', kind: 'class', fileId: 6, startLine: 1, endLine: 50 },
      { id: 201, name: 'app_main', kind: 'function', fileId: 7, startLine: 1, endLine: 50 },
    ];
    const edges = new Map<number, Set<number>>([
      [1, new Set([200])],
      [200, new Set()],
      [201, new Set([1])],
    ]);
    let nextId = 2;
    for (let f = 2; f <= 5; f++) {
      const subIds: number[] = [];
      for (let k = 0; k < 6; k++) {
        const sid = nextId++;
        symbols.push({
          id: sid,
          name: `sub${f}_fn_${k}`,
          kind: 'function',
          fileId: f,
          startLine: k * 60 + 1,
          endLine: (k + 1) * 60,
        });
        edges.set(sid, new Set());
        subIds.push(sid);
      }
      // global_init dispatches to subIds[0], linear chain within subsystem, leaf calls back to global_init
      addEdge(edges, 1, subIds[0]!);
      for (let k = 0; k < subIds.length - 1; k++) {
        addEdge(edges, subIds[k]!, subIds[k + 1]!);
      }
      addEdge(edges, subIds[subIds.length - 1]!, 1);
    }

    const dbPath = join(tempDir, 'fvs-hub-peel.db');
    writeGraphToDb(dbPath, { files, symbols, edges, maxLines: 400 });

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 400,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    expect(result.sccs).toEqual([]);
    const sorted = topologicalSort(result.tasks);
    const pos = new Map(sorted.map((t, idx) => [t.id, idx]));

    // Only the single hub `global_init` should be stubbed — NOT all 25 SCC symbols
    const stubsTasks = result.tasks.filter(t => t.name.startsWith('[stubs]'));
    expect(stubsTasks).toHaveLength(1);
    expect(stubsTasks[0]!.symbols?.map(s => s.name)).toEqual(['global_init']);

    const typeTask = result.tasks.find(t => t.symbols?.some(s => s.name === 'InitConfig'))!;
    const initImplTask = result.tasks.find(t => !t.name.startsWith('[stubs]') && t.symbols?.some(s => s.name === 'global_init'))!;
    const appTask = result.tasks.find(t => t.symbols?.some(s => s.name === 'app_main'))!;

    // Ordering: InitConfig -> [stubs] global_init -> subsystems -> impl global_init -> app_main
    expect(pos.get(typeTask.id)!).toBeLessThan(pos.get(stubsTasks[0]!.id)!);
    expect(pos.get(stubsTasks[0]!.id)!).toBeLessThan(pos.get(initImplTask.id)!);
    // External caller depends on the real implementation, NOT the stub
    expect(appTask.dependencies).toContain(initImplTask.id);
    expect(pos.get(initImplTask.id)!).toBeLessThan(pos.get(appTask.id)!);
  });
});

// ─── Seeded Randomized Graph Generators ─────────────────────────────────────

type GraphArchetype =
  | 'random-dag'
  | 'mutual-recursion'
  | 'giant-symbols'
  | 'multi-file-task-sccs'
  | 'disconnected-micro'
  | 'mixed-stress';

function generateSyntheticGraph(archetype: GraphArchetype, seed: number): SyntheticGraph {
  const rng = createPrng(seed);
  const maxLines = randInt(rng, 160, 420);
  const files: SyntheticFile[] = [];
  const symbols: SymbolInfo[] = [];
  const edges = new Map<number, Set<number>>();
  const fileNextLine = new Map<number, number>();

  let nextFileId = 1;
  let nextSymId = 1;

  const dirs = ['src/core', 'src/io', 'src/codec', 'src/util', 'lib/math'];

  const createFile = (prefix = 'mod'): number => {
    const id = nextFileId++;
    const dir = dirs[randInt(rng, 0, dirs.length - 1)]!;
    files.push({ id, path: `${dir}/${prefix}_${id}.c` });
    fileNextLine.set(id, 1);
    return id;
  };

  const addSymbol = (fileId: number, lines: number, prefix = 'fn'): SymbolInfo => {
    const id = nextSymId++;
    const startLine = fileNextLine.get(fileId)!;
    const endLine = startLine + lines - 1;
    fileNextLine.set(fileId, endLine + 1);
    const sym: SymbolInfo = {
      id,
      name: `${prefix}_${id}`,
      kind: randBool(rng, 0.85) ? 'function' : 'struct',
      fileId,
      startLine,
      endLine,
    };
    symbols.push(sym);
    edges.set(id, new Set());
    return sym;
  };

  if (archetype === 'random-dag') {
    const numFiles = randInt(rng, 3, 8);
    const fids = Array.from({ length: numFiles }, () => createFile('dag'));
    const numSyms = randInt(rng, 10, 28);
    for (let i = 0; i < numSyms; i++) {
      const fid = fids[randInt(rng, 0, fids.length - 1)]!;
      const lines = randBool(rng, 0.25) ? randInt(rng, 5, 25) : randInt(rng, 35, Math.floor(maxLines * 0.7));
      addSymbol(fid, lines, 'dag_fn');
    }
    // Strictly forward edges only -> guaranteed DAG
    for (let i = 0; i < symbols.length; i++) {
      for (let j = i + 1; j < symbols.length; j++) {
        if (randBool(rng, 0.18)) {
          addEdge(edges, symbols[i]!.id, symbols[j]!.id);
        }
      }
    }
  } else if (archetype === 'mutual-recursion') {
    const f1 = createFile('cyc');
    const f2 = createFile('cyc');
    const fExt = createFile('ext');
    // Small 2-cycle
    const c2a = addSymbol(f1, randInt(rng, 35, 65), 'cyc2');
    const c2b = addSymbol(f2, randInt(rng, 35, 65), 'cyc2');
    addEdge(edges, c2a.id, c2b.id);
    addEdge(edges, c2b.id, c2a.id);

    // 5-cycle
    const cyc5: SymbolInfo[] = [];
    for (let i = 0; i < 5; i++) {
      cyc5.push(addSymbol(i % 2 === 0 ? f1 : f2, randInt(rng, 40, Math.floor(maxLines * 0.45)), 'cyc5'));
    }
    for (let i = 0; i < cyc5.length; i++) {
      addEdge(edges, cyc5[i]!.id, cyc5[(i + 1) % cyc5.length]!.id);
    }

    // Oversized SCC (> maxLines)
    const oversizedCount = randInt(rng, 6, 10);
    const oversizedFile = createFile('oversized_scc');
    const overSyms: SymbolInfo[] = [];
    for (let i = 0; i < oversizedCount; i++) {
      overSyms.push(addSymbol(oversizedFile, randInt(rng, Math.floor(maxLines * 0.35), Math.floor(maxLines * 0.6)), 'big_scc'));
    }
    for (let i = 0; i < overSyms.length; i++) {
      addEdge(edges, overSyms[i]!.id, overSyms[(i + 1) % overSyms.length]!.id);
      if (randBool(rng, 0.4)) {
        addEdge(edges, overSyms[i]!.id, overSyms[(i + 2) % overSyms.length]!.id);
      }
    }

    // External deps and callers
    const extDep = addSymbol(fExt, 60, 'ext_dep');
    const extCaller = addSymbol(fExt, 60, 'ext_caller');
    addEdge(edges, overSyms[0]!.id, extDep.id);
    addEdge(edges, extCaller.id, overSyms[overSyms.length - 1]!.id);
    addEdge(edges, c2a.id, extDep.id);
  } else if (archetype === 'giant-symbols') {
    const numGiants = randInt(rng, 2, 4);
    const depFile = createFile('dep');
    const callerFile = createFile('caller');
    const deps: SymbolInfo[] = [];
    const callers: SymbolInfo[] = [];
    for (let i = 0; i < 3; i++) {
      deps.push(addSymbol(depFile, randInt(rng, 40, 90), 'dep'));
      callers.push(addSymbol(callerFile, randInt(rng, 40, 90), 'caller'));
    }

    const giants: SymbolInfo[] = [];
    for (let i = 0; i < numGiants; i++) {
      const gf = createFile('giant');
      const giantLines = randInt(rng, maxLines * 3 + 10, maxLines * 4 + 100);
      const g = addSymbol(gf, giantLines, 'giant');
      giants.push(g);
      // Outbound external dep + inbound external caller
      addEdge(edges, g.id, deps[i % deps.length]!.id);
      addEdge(edges, callers[i % callers.length]!.id, g.id);
      if (randBool(rng, 0.5)) {
        // Pair giant with a partner in an SCC
        const partner = addSymbol(gf, randInt(rng, 50, 120), 'partner');
        addEdge(edges, g.id, partner.id);
        addEdge(edges, partner.id, g.id);
      }
    }
    if (giants.length >= 2) {
      addEdge(edges, giants[1]!.id, giants[0]!.id);
    }
  } else if (archetype === 'multi-file-task-sccs') {
    // Construct files whose same-file packing forms cross-file task-level SCCs
    const numFiles = randInt(rng, 3, 5);
    const fileSyms: SymbolInfo[][] = [];
    for (let f = 0; f < numFiles; f++) {
      const fid = createFile('pack');
      const symsInFile: SymbolInfo[] = [];
      const count = randInt(rng, 2, 4);
      for (let i = 0; i < count; i++) {
        symsInFile.push(addSymbol(fid, randInt(rng, Math.floor(maxLines * 0.25), Math.floor(maxLines * 0.4)), 'pack_fn'));
      }
      fileSyms.push(symsInFile);
    }
    // Create cycle at file level using distinct symbols per file (no symbol-level cycle)
    for (let f = 0; f < numFiles; f++) {
      const cur = fileSyms[f]!;
      const next = fileSyms[(f + 1) % numFiles]!;
      addEdge(edges, cur[0]!.id, next[next.length - 1]!.id);
    }
    // Add extra random cross-file edges
    for (let i = 0; i < symbols.length; i++) {
      for (let j = 0; j < symbols.length; j++) {
        if (i !== j && randBool(rng, 0.06)) {
          addEdge(edges, symbols[i]!.id, symbols[j]!.id);
        }
      }
    }
  } else if (archetype === 'disconnected-micro') {
    const components = randInt(rng, 4, 7);
    for (let c = 0; c < components; c++) {
      const fid = createFile(`comp${c}`);
      const count = randInt(rng, 1, 5);
      const compSyms: SymbolInfo[] = [];
      for (let i = 0; i < count; i++) {
        const isMicro = randBool(rng, 0.5);
        const lines = isMicro ? randInt(rng, 4, 18) : randInt(rng, 40, 120);
        compSyms.push(addSymbol(fid, lines, `c${c}_fn`));
      }
      for (let i = 1; i < compSyms.length; i++) {
        if (randBool(rng, 0.6)) addEdge(edges, compSyms[i]!.id, compSyms[i - 1]!.id);
      }
    }
  } else {
    // 'mixed-stress': combine DAG + 2/5-cycles + oversized SCC + giant symbol + micro-clusters + disconnected
    const dagFiles = [createFile('dag'), createFile('dag')];
    const dagSyms: SymbolInfo[] = [];
    for (let i = 0; i < 8; i++) {
      const lines = randBool(rng, 0.3) ? randInt(rng, 5, 18) : randInt(rng, 40, Math.floor(maxLines * 0.5));
      dagSyms.push(addSymbol(dagFiles[i % 2]!, lines, 'mix_dag'));
    }
    for (let i = 0; i < dagSyms.length; i++) {
      for (let j = i + 1; j < dagSyms.length; j++) {
        if (randBool(rng, 0.25)) addEdge(edges, dagSyms[i]!.id, dagSyms[j]!.id);
      }
    }

    // Oversized SCC across 2 files
    const sccFiles = [createFile('scc'), createFile('scc')];
    const sccSyms: SymbolInfo[] = [];
    for (let i = 0; i < 6; i++) {
      sccSyms.push(addSymbol(sccFiles[i % 2]!, randInt(rng, Math.floor(maxLines * 0.35), Math.floor(maxLines * 0.6)), 'mix_scc'));
    }
    for (let i = 0; i < sccSyms.length; i++) {
      addEdge(edges, sccSyms[i]!.id, sccSyms[(i + 1) % sccSyms.length]!.id);
      if (randBool(rng, 0.3)) addEdge(edges, sccSyms[i]!.id, sccSyms[(i + 3) % sccSyms.length]!.id);
    }
    // Wire SCC to DAG
    addEdge(edges, sccSyms[0]!.id, dagSyms[dagSyms.length - 1]!.id);
    addEdge(edges, dagSyms[0]!.id, sccSyms[sccSyms.length - 1]!.id);

    // Giant symbol > 3 * maxLines
    const giantFile = createFile('giant');
    const giant = addSymbol(giantFile, maxLines * 3 + randInt(rng, 20, 150), 'mix_giant');
    addEdge(edges, giant.id, dagSyms[dagSyms.length - 1]!.id);
    addEdge(edges, dagSyms[1]!.id, giant.id);
    if (randBool(rng, 0.4)) {
      addEdge(edges, giant.id, sccSyms[1]!.id);
      addEdge(edges, sccSyms[2]!.id, giant.id);
    }

    // Disconnected micro + isolated component
    const isoFile = createFile('iso');
    const isoA = addSymbol(isoFile, 12, 'iso_micro');
    const isoB = addSymbol(isoFile, 75, 'iso_main');
    addEdge(edges, isoB.id, isoA.id);
  }

  return { files, symbols, edges, maxLines };
}

// ─── Invariant Verifiers ────────────────────────────────────────────────────

function assertClusterInvariants(graph: SyntheticGraph, clusters: Cluster[]): void {
  const clusterMap = new Map(clusters.map(c => [c.id, c]));
  const nonStubClusters = clusters.filter(c => !c.isStubs);

  // Unique IDs and no dangling or self dependencies
  expect(clusterMap.size).toBe(clusters.length);
  for (const c of clusters) {
    for (const dep of c.dependencies) {
      expect(dep).not.toBe(c.id);
      expect(clusterMap.has(dep)).toBe(true);
    }
  }

  // (a) 100% of source symbols appear in at least one non-stub cluster, and
  // their line ranges cover the exact original [startLine, endLine]
  const intervalsBySym = new Map<number, Array<{ start: number; end: number; cluster: Cluster }>>();
  for (const c of nonStubClusters) {
    for (const sym of c.symbols) {
      const list = intervalsBySym.get(sym.id) ?? [];
      list.push({ start: sym.startLine, end: sym.endLine, cluster: c });
      intervalsBySym.set(sym.id, list);
    }
  }

  for (const orig of graph.symbols) {
    const entries = intervalsBySym.get(orig.id);
    expect(entries, `symbol ${orig.name} (id=${orig.id}) dropped from clusters`).toBeDefined();
    expect(entries!.length).toBeGreaterThanOrEqual(1);

    const sorted = [...entries!].sort((a, b) => a.start - b.start);
    expect(sorted[0]!.start).toBe(orig.startLine);
    expect(sorted[sorted.length - 1]!.end).toBe(orig.endLine);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.start).toBe(sorted[i - 1]!.end + 1);
    }

    // (b) Every single truly gigantic symbol (> 2 * maxLines) forms a strict
    // dependency chain chunk[i] -> chunk[i-1] with every chunk <= maxLines;
    // moderately large single symbols up to 2 * maxLines stay intact.
    const origLines = orig.endLine - orig.startLine + 1;
    if (origLines > graph.maxLines * SINGLE_SYMBOL_SOFT_CAP_MULTIPLIER) {
      expect(sorted.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < sorted.length; i++) {
        const chunk = sorted[i]!.cluster;
        const chunkLines = sorted[i]!.end - sorted[i]!.start + 1;
        expect(chunkLines).toBeLessThanOrEqual(graph.maxLines);
        expect(chunk.totalLines).toBeLessThanOrEqual(graph.maxLines);
        if (i > 0) {
          expect(chunk.dependencies.has(sorted[i - 1]!.cluster.id)).toBe(true);
        }
      }
    } else {
      expect(sorted).toHaveLength(1);
    }
  }

  // (c) Every sccGroup forms a strictly acyclic subgraph (stubs first, no back-edges)
  const groups = new Map<string, Cluster[]>();
  for (const c of clusters) {
    if (!c.sccGroup) continue;
    const list = groups.get(c.sccGroup) ?? [];
    list.push(c);
    groups.set(c.sccGroup, list);
  }

  for (const [groupId, members] of groups) {
    const memberIds = new Set(members.map(m => m.id));
    const groupAdj = new Map<string, string[]>();
    for (const m of members) {
      groupAdj.set(m.id, [...m.dependencies].filter(d => memberIds.has(d)));
    }
    expect(findSCCs([...memberIds], groupAdj), `cycle inside sccGroup ${groupId}`).toEqual([]);

    const stubs = members.filter(m => m.isStubs);
    if (stubs.length > 0) {
      const stubIds = new Set(stubs.map(s => s.id));
      // Supports both single-stub and multi-chunk [stubs] chains (#309):
      // every stub chunk has dependencies only on earlier stub chunks (zero deps on non-stub members),
      // and at least one root stub chunk has zero intra-group dependencies.
      for (const stub of stubs) {
        const intraDeps = groupAdj.get(stub.id) ?? [];
        for (const dep of intraDeps) {
          expect(stubIds.has(dep), `stub chunk ${stub.id} must not depend on non-stub member ${dep}`).toBe(true);
        }
        expect(stub.totalLines).toBeLessThanOrEqual(graph.maxLines);
      }
      const rootStubs = stubs.filter(s => (groupAdj.get(s.id) ?? []).length === 0);
      expect(rootStubs.length).toBeGreaterThanOrEqual(1);

      // Every non-stub cluster in the group transitively depends on at least one stub chunk
      const dependsOnStubs = (cid: string, seen = new Set<string>()): boolean => {
        if (stubIds.has(cid)) return true;
        if (seen.has(cid)) return false;
        seen.add(cid);
        return (groupAdj.get(cid) ?? []).some(dep => dependsOnStubs(dep, seen));
      };
      for (const m of members) {
        if (!m.isStubs) {
          expect(dependsOnStubs(m.id), `chunk ${m.id} in ${groupId} does not depend on stubs`).toBe(true);
        }
      }
    }
  }

  // (d-cluster) Zero cycles in the cluster graph may involve any split sccGroup member
  const fullAdj = new Map<string, string[]>();
  for (const c of clusters) fullAdj.set(c.id, [...c.dependencies]);
  const remainingSCCs = findSCCs(clusters.map(c => c.id), fullAdj);
  for (const scc of remainingSCCs) {
    for (const cid of scc) {
      expect(clusterMap.get(cid)?.sccGroup, `split group member ${cid} still in cycle`).toBeUndefined();
    }
  }
}

function assertTaskGraphInvariants(
  graph: SyntheticGraph,
  result: { tasks: MigrationTask[]; sccs: string[][] },
  outputPath: string,
): void {
  const { tasks, sccs } = result;
  const fileIdToPath = new Map(graph.files.map(f => [f.id, f.path]));

  // (e) Unique task IDs, no self/dangling dependency IDs, targetFiles inside outputPath
  const taskIds = new Set<string>();
  for (const t of tasks) {
    expect(taskIds.has(t.id), `duplicate task ID ${t.id}`).toBe(false);
    taskIds.add(t.id);
    for (const tf of t.targetFiles) {
      expect(isInsideOutputPath(tf, outputPath), `targetFile ${tf} escaped ${outputPath}`).toBe(true);
    }
  }
  for (const t of tasks) {
    for (const dep of t.dependencies) {
      expect(dep).not.toBe(t.id);
      expect(taskIds.has(dep), `dangling dependency ${t.id} -> ${dep}`).toBe(true);
    }
  }

  // (a) 100% of source symbols appear in task.symbols of an actual non-stub task
  // (never silently dropped or relegated to knowledgeBaseRef text only)
  const nonStubTasks = tasks.filter(t => !t.name.startsWith('[stubs]'));
  const taskIntervalsByKey = new Map<string, Array<{ start: number; end: number; task: MigrationTask }>>();
  for (const t of nonStubTasks) {
    for (const s of t.symbols ?? []) {
      expect(t.sourceFiles, `task ${t.id} missing sourceFile ${s.file} for owned symbol ${s.name}`)
        .toContain(s.file);
      const key = `${s.file}::${s.name}`;
      const list = taskIntervalsByKey.get(key) ?? [];
      list.push({ start: s.startLine, end: s.endLine, task: t });
      taskIntervalsByKey.set(key, list);
    }
  }

  for (const orig of graph.symbols) {
    const file = fileIdToPath.get(orig.fileId)!;
    const origLines = orig.endLine - orig.startLine + 1;
    const entries = taskIntervalsByKey.get(`${file}::${orig.name}`);

    expect(
      entries,
      `source symbol ${orig.name} (${file}:${orig.startLine}-${orig.endLine}) missing from task.symbols`,
    ).toBeDefined();
    expect(entries!.length).toBeGreaterThanOrEqual(1);

    const sorted = [...entries!].sort((a, b) => a.start - b.start);
    expect(sorted[0]!.start).toBe(orig.startLine);
    expect(sorted[sorted.length - 1]!.end).toBe(orig.endLine);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.start).toBe(sorted[i - 1]!.end + 1);
    }

    // (b) Task-level strict dependency chain & maxLines for truly gigantic symbols (> 2 * maxLines);
    // unique single-task ownership for every non-split symbol.
    if (origLines > graph.maxLines * SINGLE_SYMBOL_SOFT_CAP_MULTIPLIER) {
      expect(sorted.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < sorted.length; i++) {
        expect(sorted[i]!.task.totalLines).toBeLessThanOrEqual(graph.maxLines);
        if (i > 0) {
          expect(sorted[i]!.task.dependencies).toContain(sorted[i - 1]!.task.id);
        }
      }
    } else {
      expect(sorted, `symbol ${orig.name} duplicated across multiple tasks`).toHaveLength(1);
    }
  }

  // (d) TaskQueue.topologicalSort succeeds (directly when sccs is empty, or
  // after contracting small unsplit SCCs), no stubs task is in any cycle,
  // and every stubs task stays within graph.maxLines.
  const stubsTasks = tasks.filter(t => t.name.startsWith('[stubs]'));
  const stubsTaskIds = new Set(stubsTasks.map(t => t.id));
  for (const stub of stubsTasks) {
    expect(stub.totalLines, `stubs task ${stub.id} exceeds maxLines`).toBeLessThanOrEqual(graph.maxLines);
  }
  for (const scc of sccs) {
    for (const tid of scc) {
      expect(stubsTaskIds.has(tid), `stubs task ${tid} is in a cycle`).toBe(false);
    }
  }

  const contracted = contractTaskSCCs(tasks, sccs);
  const sorted = topologicalSort(contracted);
  expect(sorted).toHaveLength(contracted.length);
}

// ─── Property-Based / Randomized Invariant Suite (60 Seeded Graphs) ─────────

describe('task-graph randomized invariants (60 seeded graphs)', () => {
  let tempDir: string;
  beforeEach(async () => { tempDir = await mkdtemp(join(tmpdir(), 'aamf-tgi-prop-')); });
  afterEach(async () => { await rm(tempDir, { recursive: true, force: true }); });

  const archetypes: GraphArchetype[] = [
    'random-dag',
    'mutual-recursion',
    'giant-symbols',
    'multi-file-task-sccs',
    'disconnected-micro',
    'mixed-stress',
  ];

  const seedsPerArchetype = 10; // 6 * 10 = 60 distinct graphs

  for (const archetype of archetypes) {
    it(`preserves all invariants across ${seedsPerArchetype} seeded "${archetype}" graphs`, async () => {
      const outputPath = 'target/src';
      for (let i = 0; i < seedsPerArchetype; i++) {
        const seed = archetypes.indexOf(archetype) * 1000 + i + 1;
        const graph = generateSyntheticGraph(archetype, seed);

        // 1. Direct cluster-level invariants
        const symbolSCCs = detectSymbolSCCsFromEdges(graph.symbols, graph.edges);
        const fileIdToPath = new Map(graph.files.map(f => [f.id, f.path]));
        const clusters = buildMigrationClusters(
          graph.symbols,
          symbolSCCs,
          graph.edges,
          graph.maxLines,
          4,
          fileIdToPath,
        );
        assertClusterInvariants(graph, clusters);

        // 2. End-to-end SQLite KB -> buildTaskGraph -> TaskQueue.topologicalSort invariants
        const dbPath = join(tempDir, `${archetype}-${seed}.db`);
        writeGraphToDb(dbPath, graph);
        const result = await buildTaskGraph({
          kbDbPath: dbPath,
          sourceRoot: '/src',
          maxLinesPerTask: graph.maxLines,
          targetLanguage: 'rust',
          outputPath,
        });
        assertTaskGraphInvariants(graph, result, outputPath);
      }
    });
  }

  it('preserves unique executable symbol ownership across multi-chunk [stubs] SCCs, paired .h/.c co-location, and elideMicroTasks with compilation units', async () => {
    const files: SyntheticFile[] = [];
    const symbols: SymbolInfo[] = [];
    const edges = new Map<number, Set<number>>();
    const addEdge = (callerId: number, calleeId: number) => {
      let set = edges.get(callerId);
      if (!set) {
        set = new Set();
        edges.set(callerId, set);
      }
      set.add(calleeId);
    };
    let nextFileId = 1;
    let nextSymId = 1;

    // 1. Huge mutually-recursive SCC across 12 paired .h/.c files whose combined stub
    //    declarations exceed maxLines (120), forcing multi-chunk [stubs] splitting (#309).
    const sccSymIds: number[] = [];
    for (let i = 0; i < 12; i++) {
      const hdrId = nextFileId++;
      const srcId = nextFileId++;
      files.push({ id: hdrId, path: `lib/compress/mod_${i}.h` });
      files.push({ id: srcId, path: `lib/compress/mod_${i}.c` });

      // Header declarations (5 symbols * 3 lines = 15 lines per header -> 180 stub lines total > maxLines 120)
      let hdrLine = 1;
      for (let d = 0; d < 5; d++) {
        const sid = nextSymId++;
        symbols.push({
          id: sid,
          fileId: hdrId,
          name: `mod_${i}_decl_${d}`,
          kind: 'function',
          startLine: hdrLine,
          endLine: hdrLine + 14,
        });
        sccSymIds.push(sid);
        hdrLine += 16;
      }

      // Paired .c implementation functions participating in the same SCC
      let srcLine = 1;
      for (let f = 0; f < 3; f++) {
        const sid = nextSymId++;
        symbols.push({
          id: sid,
          fileId: srcId,
          name: `mod_${i}_impl_${f}`,
          kind: 'function',
          startLine: srcLine,
          endLine: srcLine + 24,
        });
        sccSymIds.push(sid);
        srcLine += 26;
      }
    }
    // Wire a single big cycle across all SCC symbols
    for (let i = 0; i < sccSymIds.length; i++) {
      addEdge(sccSymIds[i]!, sccSymIds[(i + 1) % sccSymIds.length]!);
    }

    // 2. Micro-task helpers in another compilation unit (lib/common/) that call a normal helper,
    //    exercising elideMicroTasks + compilation-unit preservation.
    const commonMainFile = nextFileId++;
    files.push({ id: commonMainFile, path: 'lib/common/core.c' });
    const commonMainSym = nextSymId++;
    symbols.push({
      id: commonMainSym,
      fileId: commonMainFile,
      name: 'common_core_init',
      kind: 'function',
      startLine: 1,
      endLine: 80,
    });
    for (let m = 0; m < 4; m++) {
      const microFile = nextFileId++;
      files.push({ id: microFile, path: `lib/common/micro_${m}.c` });
      const microSym = nextSymId++;
      symbols.push({
        id: microSym,
        fileId: microFile,
        name: `common_micro_${m}`,
        kind: 'function',
        startLine: 1,
        endLine: 8,
      });
      addEdge(commonMainSym, microSym);
    }

    const graph: SyntheticGraph = {
      files,
      symbols,
      edges,
      maxLines: 120,
    };

    const symbolSCCs = detectSymbolSCCsFromEdges(graph.symbols, graph.edges);
    const fileIdToPath = new Map(graph.files.map(f => [f.id, f.path]));
    const clusters = buildMigrationClusters(
      graph.symbols,
      symbolSCCs,
      graph.edges,
      graph.maxLines,
      4,
      fileIdToPath,
    );

    // Must have generated multi-chunk [stubs] (>= 2 stub clusters) AND pass all cluster invariants!
    const stubClusters = clusters.filter(c => c.isStubs);
    expect(stubClusters.length).toBeGreaterThanOrEqual(2);
    assertClusterInvariants(graph, clusters);

    const dbPath = join(tempDir, 'multi-chunk-stubs-and-micro.db');
    writeGraphToDb(dbPath, graph);

    const units = [
      {
        id: 'common',
        name: 'Common',
        targetPath: 'crates/common',
        sourceFiles: files.filter(f => f.path.startsWith('lib/common/')).map(f => f.path),
        dependsOn: [],
      },
      {
        id: 'compress',
        name: 'Compress',
        targetPath: 'crates/compress',
        sourceFiles: files.filter(f => f.path.startsWith('lib/compress/')).map(f => f.path),
        dependsOn: ['common'],
      },
    ];

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: graph.maxLines,
      targetLanguage: 'rust',
      outputPath: 'target/src',
      compilationUnits: units,
    });

    assertTaskGraphInvariants(graph, result, 'target/src');

    // Every non-stub source symbol MUST have unique executable ownership across non-stub tasks!
    const nonStubTasks = result.tasks.filter(t => !t.name.includes('[stubs]'));
    const stubTasks = result.tasks.filter(t => t.name.includes('[stubs]'));
    expect(stubTasks.length).toBeGreaterThanOrEqual(2);

    const ownerCount = new Map<string, number>();
    for (const task of nonStubTasks) {
      for (const sym of task.symbols ?? []) {
        ownerCount.set(sym.name, (ownerCount.get(sym.name) ?? 0) + 1);
      }
    }
    for (const orig of symbols) {
      expect(
        ownerCount.get(orig.name),
        `Symbol ${orig.name} must have unique executable ownership across non-stub tasks`,
      ).toBe(1);
    }
  });
});
