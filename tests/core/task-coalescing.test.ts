import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CompilationUnit, MigrationTask } from '../../src/agents/types.js';
import {
  computeClusterLines,
  consolidateSameFileClusters,
  SAME_FILE_RAW_SPAN_MULTIPLIER,
  type Cluster,
  type SymbolInfo,
} from '../../src/core/scc-splitter.js';
import { buildMigrationClusters } from '../../src/core/graph-clustering.js';
import {
  coalescePostContractTasks,
  coalesceVerticalChains,
  coalesceSmallSiblingTasks,
  coalesceTasksByTargetFiles,
  remapTasksFromInterfaceContracts,
} from '../../src/core/task-projector.js';
import {
  buildPhase3ContractsSubflow,
  runPhase3Contracts,
} from '../../src/flow/steps/planning.js';
import {
  runPhase3ScheduleReport,
  type Phase4ScheduleReport,
} from '../../src/flow/steps/schedule-report.js';
import {
  selectNonOverlappingBatch,
  topologicalSort,
} from '../../src/execution/task-graph.js';
import { createMockLauncher, setupFlowTest, type FlowTestEnv } from '../helpers/flow-mocks.js';

function makeTask(id: string, overrides: Partial<MigrationTask> = {}): MigrationTask {
  return {
    id,
    name: `Task ${id}`,
    sourceFiles: [`/src/src/${id}.c`],
    targetFiles: [`/out/crates/core/src/${id}.rs`],
    knowledgeBaseRef: `kb/${id}`,
    dependencies: [],
    complexity: 'simple',
    description: `Migrate ${id}`,
    acceptanceCriteria: ['Target code compiles without type errors'],
    parityChecks: ['Public operations and behaviors match source semantics using idiomatic target signatures'],
    compilationUnit: 'core',
    ...overrides,
  };
}

function makeSymbol(
  name: string,
  file: string,
  startLine: number,
  endLine: number,
  kind = 'function',
): NonNullable<MigrationTask['symbols']>[number] {
  return { name, kind, file, startLine, endLine };
}

// ─── Part 1: Phase 1 Fixed-Point & Actual-Symbol-Line Same-File Packing ─────

describe('Phase 1: consolidateSameFileClusters fixed-point & non-contiguous span budgeting', () => {
  it('merges out-of-order intra-file dependency chains to a fixed point while preserving cycle safety', () => {
    // File 1 has A (lines 1..50), C (51..100), B (101..150) with A -> B -> C.
    // Pass 1 rejects merging C into A (indirect path A -> B -> C), then merges B into C.
    // Fixed-point pass 2 must re-check open groups and merge {B, C} into A.
    const syms: SymbolInfo[] = [
      { id: 1, name: 'fn_a', kind: 'function', fileId: 1, startLine: 1, endLine: 50 },
      { id: 2, name: 'fn_c', kind: 'function', fileId: 1, startLine: 51, endLine: 100 },
      { id: 3, name: 'fn_b', kind: 'function', fileId: 1, startLine: 101, endLine: 150 },
    ];
    const edges = new Map<number, Set<number>>([
      [1, new Set([3])], // A -> B
      [3, new Set([2])], // B -> C
      [2, new Set()],
    ]);

    const clusters = buildMigrationClusters(syms, [], edges, 500, 4, new Map([[1, 'src/order.c']]));
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.symbols.map(s => s.name).sort()).toEqual(['fn_a', 'fn_b', 'fn_c']);
    expect(clusters[0]!.totalLines).toBe(150);
  });

  it('merges deeply scrambled intra-file chains requiring multiple fixed-point rounds', () => {
    // Dependency chain: S1 -> S4 -> S2 -> S3 -> S5, laid out in file order S1, S5, S2, S4, S3.
    const syms: SymbolInfo[] = [
      { id: 1, name: 's1', kind: 'function', fileId: 1, startLine: 1, endLine: 30 },
      { id: 5, name: 's5', kind: 'function', fileId: 1, startLine: 31, endLine: 60 },
      { id: 2, name: 's2', kind: 'function', fileId: 1, startLine: 61, endLine: 90 },
      { id: 4, name: 's4', kind: 'function', fileId: 1, startLine: 91, endLine: 120 },
      { id: 3, name: 's3', kind: 'function', fileId: 1, startLine: 121, endLine: 150 },
    ];
    const edges = new Map<number, Set<number>>([
      [1, new Set([4])],
      [4, new Set([2])],
      [2, new Set([3])],
      [3, new Set([5])],
      [5, new Set()],
    ]);

    const clusters = buildMigrationClusters(syms, [], edges, 500, 4, new Map([[1, 'src/chain.c']]));
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.symbols.map(s => s.name).sort()).toEqual(['s1', 's2', 's3', 's4', 's5']);
  });

  it('still rejects same-file merges when an indirect path passes through another file', () => {
    // A (file 1) -> X (file 2) -> C (file 1): merging A and C would create cycle {A, C} <-> X.
    const syms: SymbolInfo[] = [
      { id: 1, name: 'fn_a', kind: 'function', fileId: 1, startLine: 1, endLine: 60 },
      { id: 2, name: 'fn_c', kind: 'function', fileId: 1, startLine: 61, endLine: 120 },
      { id: 3, name: 'fn_x', kind: 'function', fileId: 2, startLine: 1, endLine: 60 },
    ];
    const edges = new Map<number, Set<number>>([
      [1, new Set([3])],
      [3, new Set([2])],
      [2, new Set()],
    ]);

    const clusters = buildMigrationClusters(
      syms,
      [],
      edges,
      500,
      4,
      new Map([[1, 'src/a.c'], [2, 'src/x.c']]),
    );
    expect(clusters).toHaveLength(3);
    const aCluster = clusters.find(c => c.symbols.some(s => s.name === 'fn_a'))!;
    const cCluster = clusters.find(c => c.symbols.some(s => s.name === 'fn_c'))!;
    expect(aCluster.id).not.toBe(cCluster.id);
  });

  it('budgets same-file packing by actual computeClusterLines with a soft raw-span guard', () => {
    const maxLines = 400;
    // Non-contiguous symbols: 100L at lines 1..100, 100L at lines 901..1000 (span = 1000 <= 400 * 3),
    // and 100L at lines 1501..1600 (span from line 1 = 1600 > 400 * 3).
    const c1: Cluster = {
      id: 'c0',
      symbols: [{ id: 1, name: 'early', kind: 'function', fileId: 1, startLine: 1, endLine: 100 }],
      totalLines: 100,
      dependencies: new Set(),
    };
    const c2: Cluster = {
      id: 'c1',
      symbols: [{ id: 2, name: 'middle', kind: 'function', fileId: 1, startLine: 901, endLine: 1000 }],
      totalLines: 100,
      dependencies: new Set(),
    };
    const c3: Cluster = {
      id: 'c2',
      symbols: [{ id: 3, name: 'distant', kind: 'function', fileId: 1, startLine: 1501, endLine: 1600 }],
      totalLines: 100,
      dependencies: new Set(),
    };

    const clusterMap = new Map<string, Cluster>([
      [c1.id, c1],
      [c2.id, c2],
      [c3.id, c3],
    ]);
    const clusterFileIds = (cluster: Cluster): Set<number> => new Set(cluster.symbols.map(s => s.fileId));
    const mergeClusters = (keepId: string, mergeId: string): void => {
      const keep = clusterMap.get(keepId)!;
      const merge = clusterMap.get(mergeId)!;
      keep.symbols.push(...merge.symbols);
      keep.totalLines = computeClusterLines(keep.symbols);
      clusterMap.delete(mergeId);
    };

    expect(SAME_FILE_RAW_SPAN_MULTIPLIER).toBe(3);
    consolidateSameFileClusters(clusterMap, clusterFileIds, mergeClusters, maxLines);

    // c1 + c2 merge (200 actual lines <= 400, raw span 1000 <= 1200).
    // c3 cannot merge into {c1, c2} (raw span 1600 > 1200) and stays separate.
    expect(clusterMap.size).toBe(2);
    const merged = clusterMap.get('c0')!;
    expect(merged.symbols.map(s => s.name)).toEqual(['early', 'middle']);
    expect(merged.totalLines).toBe(200);
    expect(clusterMap.get('c2')?.symbols.map(s => s.name)).toEqual(['distant']);
  });

  it('uses computeClusterLines for Step 2b MICRO_TASK_LINES folding on non-contiguous micro-clusters', () => {
    // Two 8-line symbols separated by a 40-line comment gap in src/util/tiny.c:
    // actual lines = 16 <= 20 (MICRO_TASK_LINES), raw bounding-box span = 56 > 20.
    // Both are called by main_fn in src/util/main.c (same directory).
    const syms: SymbolInfo[] = [
      { id: 1, name: 'tiny_a', kind: 'function', fileId: 1, startLine: 1, endLine: 8 },
      { id: 2, name: 'tiny_b', kind: 'function', fileId: 1, startLine: 49, endLine: 56 },
      { id: 3, name: 'main_fn', kind: 'function', fileId: 2, startLine: 1, endLine: 120 },
    ];
    const edges = new Map<number, Set<number>>([
      [1, new Set()],
      [2, new Set()],
      [3, new Set([1, 2])],
    ]);

    const clusters = buildMigrationClusters(
      syms,
      [],
      edges,
      500,
      4,
      new Map([[1, 'src/util/tiny.c'], [2, 'src/util/main.c']]),
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.symbols.map(s => s.name).sort()).toEqual(['main_fn', 'tiny_a', 'tiny_b']);
  });
});

// ─── Part 2: Post-Phase-3.5 Cycle-Aware Target-File Coalescing ──────────────

describe('Post-Phase-3.5: coalesceTasksByTargetFiles', () => {
  it('merges cycle-safe tasks sharing targetFiles, unions metadata, recomputes complexity, and rewires inbound deps', () => {
    const t1 = makeTask('t1', {
      sourceFiles: ['/src/src/codec.c'],
      targetFiles: ['/out/crates/core/src/codec.rs'],
      symbols: [makeSymbol('init_codec', 'src/codec.c', 1, 120)],
      totalLines: 120,
      lineRange: { start: 1, end: 120 },
      complexity: 'moderate',
    });
    const t2 = makeTask('t2', {
      sourceFiles: ['/src/src/codec.c'],
      targetFiles: ['/out/crates/core/src/codec.rs'],
      dependencies: ['t1'],
      symbols: [makeSymbol('encode_block', 'src/codec.c', 121, 350)],
      totalLines: 230,
      lineRange: { start: 121, end: 350 },
      complexity: 'moderate',
    });
    const downstream = makeTask('t3', {
      sourceFiles: ['/src/src/api.c'],
      targetFiles: ['/out/crates/core/src/api.rs'],
      dependencies: ['t2'],
      symbols: [makeSymbol('public_api', 'src/api.c', 1, 90)],
      totalLines: 90,
      lineRange: { start: 1, end: 90 },
      complexity: 'simple',
    });

    const result = coalesceTasksByTargetFiles({ tasks: [t1, t2, downstream] });
    expect(result.mergeCount).toBe(1);
    expect(result.mergedTaskCount).toBe(1);
    expect(result.tasks).toHaveLength(2);

    const merged = result.tasks.find(t => t.id === 't1')!;
    expect(merged.symbols?.map(s => s.name)).toEqual(['init_codec', 'encode_block']);
    expect(merged.totalLines).toBe(350);
    expect(merged.complexity).toBe('complex');
    expect(merged.lineRange).toEqual({ start: 1, end: 350 });
    expect(merged.dependencies).toEqual([]);

    // Inbound dependency on absorbed t2 must be rewired to surviving t1
    const apiTask = result.tasks.find(t => t.id === 't3')!;
    expect(apiTask.dependencies).toEqual(['t1']);
    expect(() => topologicalSort(result.tasks)).not.toThrow();
  });

  it('rejects target-file merges that would introduce a DAG cycle', () => {
    // t1 (a.rs) <- mid (b.rs) <- t2 (a.rs): merging t1 and t2 creates {t1, t2} <-> mid cycle.
    const t1 = makeTask('t1', {
      targetFiles: ['/out/crates/core/src/a.rs'],
      totalLines: 100,
    });
    const mid = makeTask('mid', {
      targetFiles: ['/out/crates/core/src/b.rs'],
      dependencies: ['t1'],
      totalLines: 100,
    });
    const t2 = makeTask('t2', {
      targetFiles: ['/out/crates/core/src/a.rs'],
      dependencies: ['mid'],
      totalLines: 100,
    });

    const result = coalesceTasksByTargetFiles({ tasks: [t1, mid, t2] });
    expect(result.mergeCount).toBe(0);
    expect(result.tasks).toHaveLength(3);
    expect(() => topologicalSort(result.tasks)).not.toThrow();
  });

  it('enforces hard line-count and symbol-count upper caps', () => {
    const a = makeTask('a', {
      targetFiles: ['/out/crates/core/src/big.rs'],
      symbols: [makeSymbol('fn_a', 'src/big.c', 1, 700)],
      totalLines: 700,
    });
    const b = makeTask('b', {
      targetFiles: ['/out/crates/core/src/big.rs'],
      symbols: [makeSymbol('fn_b', 'src/big.c', 701, 1300)],
      totalLines: 600,
    });

    // 700 + 600 = 1300 > 1200 -> blocked by line cap
    const lineCapped = coalesceTasksByTargetFiles({
      tasks: [a, b],
      maxLines: 1200,
      maxSymbols: 180,
    });
    expect(lineCapped.mergeCount).toBe(0);
    expect(lineCapped.tasks).toHaveLength(2);

    // Many tiny symbols: 100 + 90 = 190 > 180 -> blocked by symbol cap
    const symA = makeTask('sym-a', {
      targetFiles: ['/out/crates/core/src/many.rs'],
      symbols: Array.from({ length: 100 }, (_, i) => makeSymbol(`sa_${i}`, 'src/many.c', i * 2 + 1, i * 2 + 2)),
      totalLines: 200,
    });
    const symB = makeTask('sym-b', {
      targetFiles: ['/out/crates/core/src/many.rs'],
      symbols: Array.from({ length: 90 }, (_, i) => makeSymbol(`sb_${i}`, 'src/many.c', 300 + i * 2 + 1, 300 + i * 2 + 2)),
      totalLines: 180,
    });

    const symbolCapped = coalesceTasksByTargetFiles({
      tasks: [symA, symB],
      maxLines: 1200,
      maxSymbols: 180,
    });
    expect(symbolCapped.mergeCount).toBe(0);
    expect(symbolCapped.tasks).toHaveLength(2);
  });

  it('never merges [stubs] tasks or mixes different SCC stub/impl semantics', () => {
    const stubs = makeTask('stubs-0', {
      name: '[stubs] alpha, beta',
      targetFiles: ['/out/crates/core/src/scc.rs'],
      totalLines: 40,
    });
    const sccImpl = makeTask('impl-0', {
      name: 'alpha',
      targetFiles: ['/out/crates/core/src/scc.rs'],
      dependencies: ['stubs-0'],
      totalLines: 200,
    });
    const sccImpl2 = makeTask('impl-1', {
      name: 'beta',
      targetFiles: ['/out/crates/core/src/scc.rs'],
      dependencies: ['stubs-0', 'impl-0'],
      totalLines: 200,
    });
    const nonScc = makeTask('other-0', {
      name: 'helper',
      targetFiles: ['/out/crates/core/src/scc.rs'],
      dependencies: [],
      totalLines: 100,
    });

    const result = coalesceTasksByTargetFiles({
      tasks: [stubs, sccImpl, sccImpl2, nonScc],
    });

    // stubs-0 stays intact; impl-0 + impl-1 (same SCC stubs dep) can coalesce;
    // nonScc (no stubs dep) must NOT merge into sccImpl or stubs.
    expect(result.tasks.find(t => t.id === 'stubs-0')).toBeDefined();
    expect(result.tasks.find(t => t.id === 'other-0')).toBeDefined();
    expect(result.tasks).toHaveLength(3);
    const coalescedImpl = result.tasks.find(t => t.id === 'impl-0')!;
    expect(coalescedImpl.dependencies).toEqual(['stubs-0']);
    expect(coalescedImpl.totalLines).toBe(400);
  });

  it('never merges tasks across compilation-unit boundaries', () => {
    const unitA = makeTask('a', {
      compilationUnit: 'unit-a',
      targetFiles: ['/out/crates/shared/src/mod.rs'],
      totalLines: 100,
    });
    const unitB = makeTask('b', {
      compilationUnit: 'unit-b',
      targetFiles: ['/out/crates/shared/src/mod.rs'],
      totalLines: 100,
    });

    const result = coalesceTasksByTargetFiles({ tasks: [unitA, unitB] });
    expect(result.mergeCount).toBe(0);
    expect(result.tasks).toHaveLength(2);
  });

  it('preserves #338 symbolTargetMappings separation and unions facadeFiles disjoint from targetFiles', () => {
    // Two tasks explicitly separated by #338 onto distinct submodules alloc.rs vs mark.rs,
    // even if both also touch a secondary shared helper file misc.rs.
    const alloc = makeTask('gc-alloc', {
      sourceFiles: ['/src/gc.cpp', '/src/misc.cpp'],
      targetFiles: ['/out/crates/gc/src/gc/alloc.rs', '/out/crates/gc/src/gc/misc.rs'],
      facadeFiles: ['/out/crates/gc/src/gc/mod.rs'],
      totalLines: 150,
    });
    const mark = makeTask('gc-mark', {
      sourceFiles: ['/src/gc.cpp', '/src/misc.cpp'],
      targetFiles: ['/out/crates/gc/src/gc/mark.rs', '/out/crates/gc/src/gc/misc.rs'],
      facadeFiles: ['/out/crates/gc/src/gc/mod.rs'],
      totalLines: 150,
    });
    // Another task mapped to the exact same submodule alloc.rs with an additional facade
    // (including a path that overlaps targetFiles to test strict exclusion).
    const alloc2 = makeTask('gc-alloc-2', {
      sourceFiles: ['/src/gc_alloc_extra.cpp'],
      targetFiles: ['/out/crates/gc/src/gc/alloc.rs'],
      facadeFiles: ['/out/crates/gc/src/gc/mod.rs', '/out/crates/gc/src/gc/alloc_facade.rs', '/out/crates/gc/src/gc/misc.rs'],
      dependencies: ['gc-alloc'],
      totalLines: 100,
    });

    const result = coalesceTasksByTargetFiles({
      tasks: [alloc, mark, alloc2],
      symbolMappedTaskIds: ['gc-alloc', 'gc-mark', 'gc-alloc-2'],
      symbolMappedTargetsByTask: {
        'gc-alloc': ['/out/crates/gc/src/gc/alloc.rs'],
        'gc-mark': ['/out/crates/gc/src/gc/mark.rs'],
        'gc-alloc-2': ['/out/crates/gc/src/gc/alloc.rs'],
      },
    });

    // gc-alloc and gc-mark MUST NOT merge; gc-alloc-2 shares the exact same submodule as gc-alloc and merges cleanly.
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks.map(t => t.id)).toEqual(['gc-alloc', 'gc-mark']);

    const mergedAlloc = result.tasks.find(t => t.id === 'gc-alloc')!;
    expect(mergedAlloc.targetFiles).toEqual([
      '/out/crates/gc/src/gc/alloc.rs',
      '/out/crates/gc/src/gc/misc.rs',
    ]);
    // facadeFiles unioned and strictly excluded from targetFiles (misc.rs dropped from facadeFiles)
    expect(mergedAlloc.facadeFiles).toEqual([
      '/out/crates/gc/src/gc/alloc_facade.rs',
      '/out/crates/gc/src/gc/mod.rs',
    ]);
  });

  it('preserves both explicit lineRanges in fileRanges when merging two single-file symbolless tasks', () => {
    const a = makeTask('a', {
      sourceFiles: ['/src/src/a.c'],
      targetFiles: ['/out/crates/core/src/shared.rs'],
      lineRange: { start: 1, end: 50 },
      totalLines: 50,
    });
    const b = makeTask('b', {
      sourceFiles: ['/src/src/b.c'],
      targetFiles: ['/out/crates/core/src/shared.rs'],
      lineRange: { start: 10, end: 80 },
      totalLines: 71,
    });

    const result = coalesceTasksByTargetFiles({ tasks: [a, b] });
    expect(result.mergeCount).toBe(1);
    expect(result.tasks).toHaveLength(1);
    const merged = result.tasks[0]!;
    expect(merged.sourceFiles).toEqual(['/src/src/a.c', '/src/src/b.c']);
    expect(merged.fileRanges).toEqual({
      '/src/src/a.c': { start: 1, end: 50 },
      '/src/src/b.c': { start: 10, end: 80 },
    });
    expect(merged.lineRange).toEqual({ start: 10, end: 80 });
  });

  it('clears stale single-file lineRange when merging a symbolless task with lineRange and one without', () => {
    const withRange = makeTask('with-range', {
      sourceFiles: ['/src/src/a.c'],
      targetFiles: ['/out/crates/core/src/shared.rs'],
      lineRange: { start: 1, end: 50 },
      totalLines: 50,
    });
    const withoutRange = makeTask('without-range', {
      sourceFiles: ['/src/src/b.c'],
      targetFiles: ['/out/crates/core/src/shared.rs'],
      totalLines: 60,
    });

    const result = coalesceTasksByTargetFiles({ tasks: [withRange, withoutRange] });
    expect(result.mergeCount).toBe(1);
    expect(result.tasks).toHaveLength(1);
    const merged = result.tasks[0]!;
    expect(merged.sourceFiles).toEqual(['/src/src/a.c', '/src/src/b.c']);
    expect(merged.fileRanges).toEqual({
      '/src/src/a.c': { start: 1, end: 50 },
    });
    expect(merged.lineRange).toBeUndefined();
  });
});

// ─── Part 3: Parallelism-Preserving Small-Task Sibling Batching ─────────────

describe('Part 3: coalesceSmallSiblingTasks parallelism-preserving batching', () => {
  it('folds small same-unit/same-layer siblings into cohesive batches while enforcing maxParallelAgents floor', () => {
    // 8 small 100L tasks in layer 0 of unit 'core' across two directories (4 in math/, 4 in io/).
    // With maxParallelAgents = 4, should fold down to 4 balanced tasks (2 in math, 2 in io), never < 4.
    const tasks: MigrationTask[] = [
      ...Array.from({ length: 4 }, (_, i) =>
        makeTask(`math-${i}`, {
          sourceFiles: [`/src/src/math/m${i}.c`],
          targetFiles: [`/out/crates/core/src/math/m${i}.rs`],
          symbols: [makeSymbol(`math_fn_${i}`, `src/math/m${i}.c`, 1, 100)],
          totalLines: 100,
        }),
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        makeTask(`io-${i}`, {
          sourceFiles: [`/src/src/io/io${i}.c`],
          targetFiles: [`/out/crates/core/src/io/io${i}.rs`],
          symbols: [makeSymbol(`io_fn_${i}`, `src/io/io${i}.c`, 1, 100)],
          totalLines: 100,
        }),
      ),
    ];

    const result = coalesceSmallSiblingTasks({
      tasks,
      maxParallelAgents: 4,
    });

    expect(result.tasks).toHaveLength(4);
    expect(result.mergeCount).toBe(4);
    // Balanced 200L batches, each staying within its own source directory
    for (const t of result.tasks) {
      expect(t.totalLines).toBe(200);
      const dirs = new Set(t.sourceFiles.map(f => f.slice(0, f.lastIndexOf('/'))));
      expect(dirs.size).toBe(1);
    }
  });

  it('does not reduce a layer below maxParallelAgents when the layer already has <= maxParallelAgents tasks', () => {
    const tasks = Array.from({ length: 3 }, (_, i) =>
      makeTask(`leaf-${i}`, {
        sourceFiles: [`/src/src/util/u${i}.c`],
        targetFiles: [`/out/crates/core/src/util/u${i}.rs`],
        totalLines: 60,
      }),
    );

    const result = coalesceSmallSiblingTasks({ tasks, maxParallelAgents: 4 });
    expect(result.mergeCount).toBe(0);
    expect(result.tasks).toHaveLength(3);
  });

  it('preserves effective non-overlapping stage width when other tasks in the layer conflict on targetFiles', () => {
    // Layer has 2 conflicting large tasks on shared.rs (parallel width 1) + 4 small disjoint tasks.
    // Initial parallel width is 5; maxParallelAgents = 4 -> at most 1 small merge allowed (width 4).
    const tasks: MigrationTask[] = [
      makeTask('big-1', { targetFiles: ['/out/crates/core/src/shared.rs'], totalLines: 700 }),
      makeTask('big-2', { targetFiles: ['/out/crates/core/src/shared.rs'], totalLines: 700 }),
      makeTask('s1', { targetFiles: ['/out/crates/core/src/s1.rs'], totalLines: 90 }),
      makeTask('s2', { targetFiles: ['/out/crates/core/src/s2.rs'], totalLines: 90 }),
      makeTask('s3', { targetFiles: ['/out/crates/core/src/s3.rs'], totalLines: 90 }),
      makeTask('s4', { targetFiles: ['/out/crates/core/src/s4.rs'], totalLines: 90 }),
    ];

    const result = coalesceSmallSiblingTasks({ tasks, maxParallelAgents: 4 });
    // Only one merge (s1+s2) is safe while keeping parallel width >= 4 ([big-1, s1+s2, s3, s4]).
    expect(result.mergeCount).toBe(1);
    expect(result.tasks).toHaveLength(5);
  });

  it('never merges #338 symbolTargetMappings tasks, [stubs] tasks, or tasks across compilation units', () => {
    const tasks: MigrationTask[] = [
      // 3 small tasks explicitly split via #338 symbolTargetMappings
      makeTask('sym-1', {
        targetFiles: ['/out/crates/core/src/gc/a.rs'],
        facadeFiles: ['/out/crates/core/src/gc/mod.rs'],
        totalLines: 80,
      }),
      makeTask('sym-2', {
        targetFiles: ['/out/crates/core/src/gc/b.rs'],
        facadeFiles: ['/out/crates/core/src/gc/mod.rs'],
        totalLines: 80,
      }),
      makeTask('sym-3', {
        targetFiles: ['/out/crates/core/src/gc/c.rs'],
        facadeFiles: ['/out/crates/core/src/gc/mod.rs'],
        totalLines: 80,
      }),
      // [stubs] task
      makeTask('stubs-0', {
        name: '[stubs] scc',
        targetFiles: ['/out/crates/core/src/scc.rs'],
        totalLines: 40,
      }),
      // Different compilation unit
      makeTask('other-unit-1', {
        compilationUnit: 'other',
        targetFiles: ['/out/crates/other/src/x.rs'],
        totalLines: 70,
      }),
      makeTask('other-unit-2', {
        compilationUnit: 'other',
        targetFiles: ['/out/crates/other/src/y.rs'],
        totalLines: 70,
      }),
    ];

    const result = coalesceSmallSiblingTasks({
      tasks,
      maxParallelAgents: 1,
      symbolMappedTaskIds: ['sym-1', 'sym-2', 'sym-3'],
    });

    // All 3 symbol-mapped tasks and stubs-0 stay completely untouched;
    // only other-unit-1 and other-unit-2 (within unit 'other') fold together.
    expect(result.tasks.map(t => t.id)).toEqual([
      'sym-1',
      'sym-2',
      'sym-3',
      'stubs-0',
      'other-unit-1',
    ]);
    expect(result.tasks.find(t => t.id === 'other-unit-1')?.totalLines).toBe(140);
  });

  it('respects batchMaxLines cap and rewires downstream dependants cleanly', () => {
    const leaves = Array.from({ length: 6 }, (_, i) =>
      makeTask(`leaf-${i}`, {
        sourceFiles: [`/src/src/types/t${i}.c`],
        targetFiles: [`/out/crates/core/src/types/t${i}.rs`],
        symbols: [makeSymbol(`Type${i}`, `src/types/t${i}.c`, 1, 200, 'struct')],
        totalLines: 200,
      }),
    );
    const consumer = makeTask('consumer', {
      sourceFiles: ['/src/src/app.c'],
      targetFiles: ['/out/crates/core/src/app.rs'],
      dependencies: leaves.map(l => l.id),
      symbols: [makeSymbol('run_app', 'src/app.c', 1, 400)],
      totalLines: 400,
    });

    // With maxParallelAgents = 1 and batchMaxLines = 650, each batch fits at most 3 x 200L = 600L -> 2 batches
    const result = coalesceSmallSiblingTasks({
      tasks: [...leaves, consumer],
      maxParallelAgents: 1,
      batchMaxLines: 650,
    });

    const remainingLeaves = result.tasks.filter(t => t.id !== 'consumer');
    expect(remainingLeaves).toHaveLength(2);
    for (const leaf of remainingLeaves) {
      expect(leaf.totalLines).toBe(600);
    }

    const updatedConsumer = result.tasks.find(t => t.id === 'consumer')!;
    expect(updatedConsumer.dependencies.sort()).toEqual(remainingLeaves.map(l => l.id).sort());
    expect(() => topologicalSort(result.tasks)).not.toThrow();
  });

  it('simulates parallel width at keeperId position so out-of-order merges never drop greedy batch width below maxParallelAgents', () => {
    // t0 (T1, 100L) and t4 (T2, 50L) are small; t4 sorts before t0 by line count.
    // Merging them places {T1, T2} at keeperId = t0's earlier position, which would drop
    // selectNonOverlappingBatch width from 3 ([t0, t1, t3]) down to 2 ([t0+t4, t3]).
    const tasks: MigrationTask[] = [
      makeTask('t0', { targetFiles: ['/out/crates/core/src/t1.rs'], totalLines: 100 }),
      makeTask('t1', { targetFiles: ['/out/crates/core/src/t2.rs'], totalLines: 500 }),
      makeTask('t2', { targetFiles: ['/out/crates/core/src/t1.rs'], totalLines: 500 }),
      makeTask('t3', { targetFiles: ['/out/crates/core/src/t3.rs'], totalLines: 500 }),
      makeTask('t4', { targetFiles: ['/out/crates/core/src/t2.rs'], totalLines: 50 }),
    ];

    const initialWidth = selectNonOverlappingBatch(tasks, t => t.targetFiles).length;
    expect(initialWidth).toBe(3);

    const result = coalesceSmallSiblingTasks({ tasks, maxParallelAgents: 3 });
    expect(result.mergeCount).toBe(0);
    expect(result.tasks).toHaveLength(5);

    const postWidth = selectNonOverlappingBatch(result.tasks, t => t.targetFiles).length;
    expect(postWidth).toBeGreaterThanOrEqual(3);
  });
});

// ─── End-to-End Phase 3.5 -> Coalescing -> Phase 3 Schedule Report ──────────

describe('Phase 3.5 -> Post-Contract Coalescing -> Schedule Report integration', () => {
  let env: FlowTestEnv;

  afterEach(async () => {
    if (env) await env.cleanup();
  });

  it('coalesces shared-target sequential tasks and excess tiny leaves before phase-3-schedule-report while preserving #338 split-file peers', async () => {
    const units: CompilationUnit[] = [
      {
        id: 'core',
        name: 'Core',
        targetPath: 'crates/core',
        sourceFiles: [
          'src/gc.cpp',
          'src/codec.cpp',
          'src/u0.cpp',
          'src/u1.cpp',
          'src/u2.cpp',
          'src/u3.cpp',
          'src/u4.cpp',
          'src/u5.cpp',
        ],
        dependsOn: [],
      },
    ];

    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'interface-contract-designer') {
        const gcDir = join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'gc');
        await mkdir(gcDir, { recursive: true });
        await writeFile(join(gcDir, 'mod.rs'), 'pub mod alloc;\npub mod mark;\n', 'utf-8');
        await writeFile(join(gcDir, 'alloc.rs'), 'pub fn alloc() {}\n', 'utf-8');
        await writeFile(join(gcDir, 'mark.rs'), 'pub fn mark() {}\n', 'utf-8');
        await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'codec.rs'), 'pub fn codec() {}\n', 'utf-8');
        return {
          ...(await createMockLauncher()(inv)),
          extensions: {
            outputParsed: true,
            outputFiles: [
              'crates/core/src/gc/mod.rs',
              'crates/core/src/gc/alloc.rs',
              'crates/core/src/gc/mark.rs',
              'crates/core/src/codec.rs',
            ],
            structuredOutput: {
              status: 'completed',
              outputFiles: [
                'crates/core/src/gc/mod.rs',
                'crates/core/src/gc/alloc.rs',
                'crates/core/src/gc/mark.rs',
                'crates/core/src/codec.rs',
              ],
              contracts: [
                { name: 'Gc', kind: 'struct', modulePath: 'core::gc', signature: 'pub struct Gc' },
              ],
              errorTypes: [],
              sourceFileMappings: {
                'src/codec.cpp': 'crates/core/src/codec.rs',
              },
              symbolTargetMappings: [
                {
                  taskId: 'gc-alloc',
                  sourceFile: 'src/gc.cpp',
                  targetFile: 'crates/core/src/gc/alloc.rs',
                  facadeFile: 'crates/core/src/gc/mod.rs',
                },
                {
                  taskId: 'gc-mark',
                  sourceFile: 'src/gc.cpp',
                  targetFile: 'crates/core/src/gc/mark.rs',
                  facadeFile: 'crates/core/src/gc/mod.rs',
                },
              ],
            },
          },
        };
      }
      return createMockLauncher()(inv);
    }, {
      target: { language: 'rust', buildCommand: undefined, testCommand: undefined },
      execution: { maxParallelAgents: 4 },
      pipeline: {
        maxLinesPerTask: 500,
        interfaceContracts: { enabled: true },
        migration: {
          mode: 'sync-epoch',
          epochs: {
            levelsPerSync: 2,
            testEveryNEpochs: 1,
            preferCompilationUnitClosure: false,
            respectCompilationUnitOrder: true,
            maxConvergenceIterations: 1,
          },
        },
      },
    });

    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    await writeFile(join(planningDir, 'compilation-units.json'), JSON.stringify(units, null, 2));

    const srcRoot = env.ctx.config.source.path;
    const outRoot = env.ctx.config.target.outputPath;
    const initialTasks: MigrationTask[] = [
      // #338 split-file peers on src/gc.cpp (must stay separate!)
      makeTask('gc-alloc', {
        sourceFiles: [join(srcRoot, 'src/gc.cpp')],
        targetFiles: [join(outRoot, 'crates/core/src/gc.rs')],
        symbols: [makeSymbol('gc_alloc', 'src/gc.cpp', 1, 150)],
        totalLines: 150,
      }),
      makeTask('gc-mark', {
        sourceFiles: [join(srcRoot, 'src/gc.cpp')],
        targetFiles: [join(outRoot, 'crates/core/src/gc.rs')],
        symbols: [makeSymbol('gc_mark', 'src/gc.cpp', 151, 300)],
        totalLines: 150,
      }),
      // Two sequential tasks still sharing crates/core/src/codec.rs after remapping -> MUST coalesce!
      makeTask('codec-1', {
        sourceFiles: [join(srcRoot, 'src/codec.cpp')],
        targetFiles: [join(outRoot, 'crates/core/src/codec.rs')],
        symbols: [makeSymbol('codec_init', 'src/codec.cpp', 1, 200)],
        totalLines: 200,
      }),
      makeTask('codec-2', {
        sourceFiles: [join(srcRoot, 'src/codec.cpp')],
        targetFiles: [join(outRoot, 'crates/core/src/codec.rs')],
        dependencies: ['codec-1'],
        symbols: [makeSymbol('codec_encode', 'src/codec.cpp', 201, 450)],
        totalLines: 250,
      }),
      // 6 tiny 80L leaf tasks in layer 0 -> should batch while keeping layer width >= maxParallelAgents (4)
      ...Array.from({ length: 6 }, (_, i) =>
        makeTask(`util-${i}`, {
          sourceFiles: [join(srcRoot, `src/u${i}.cpp`)],
          targetFiles: [join(outRoot, `crates/core/src/u${i}.rs`)],
          symbols: [makeSymbol(`u${i}_fn`, `src/u${i}.cpp`, 1, 80)],
          totalLines: 80,
        }),
      ),
    ];
    await writeFile(join(planningDir, 'tasks-merged.json'), JSON.stringify(initialTasks, null, 2));

    // Run Phase 3.5 contracts (remaps + coalesces) followed by Phase 3 schedule report
    await runPhase3Contracts(env.flowCtx);
    const scheduleOut = await runPhase3ScheduleReport(env.flowCtx);

    const persistedTasks = JSON.parse(
      await readFile(join(planningDir, 'tasks-merged.json'), 'utf-8'),
    ) as MigrationTask[];

    // #338 split-file tasks stayed separate with their exclusive targetFiles and shared facade
    const allocTask = persistedTasks.find(t => t.id === 'gc-alloc')!;
    const markTask = persistedTasks.find(t => t.id === 'gc-mark')!;
    expect(allocTask).toBeDefined();
    expect(markTask).toBeDefined();
    expect(allocTask.targetFiles).toEqual([join(outRoot, 'crates/core/src/gc/alloc.rs')]);
    expect(markTask.targetFiles).toEqual([join(outRoot, 'crates/core/src/gc/mark.rs')]);
    expect(allocTask.facadeFiles).toEqual([join(outRoot, 'crates/core/src/gc/mod.rs')]);

    // codec-1 + codec-2 coalesced into a single 450L task
    expect(persistedTasks.find(t => t.id === 'codec-2')).toBeUndefined();
    const mergedCodec = persistedTasks.find(t => t.id === 'codec-1')!;
    expect(mergedCodec.totalLines).toBe(450);

    // Layer 0 originally had 9 tasks (gc-alloc, gc-mark, codec-1, util-0..5);
    // gc-alloc + gc-mark are protected (#338), codec-1 is 450L (>250L), so util-0..5 (6 x 80L = 480L)
    // fold into 1 batch leaving 4 independent tasks == maxParallelAgents (4)!
    expect(persistedTasks).toHaveLength(4);

    // Schedule report sees the coalesced 4-task graph with zero contention hotspots and width-4 stage!
    expect(scheduleOut.hotTargetFileCount).toBe(0);
    expect(scheduleOut.stageCount).toBe(1);
    expect(scheduleOut.singletonStageCount).toBe(0);
    expect(scheduleOut.maxStageWidth).toBe(4);

    const report = JSON.parse(
      await readFile(scheduleOut.scheduleReportJsonPath!, 'utf-8'),
    ) as Phase4ScheduleReport;
    expect(report.taskGraph.taskCount).toBe(4);
    expect(report.schedule.maxStageWidth).toBe(4);
    expect(report.hotTargetFiles).toEqual([]);
  });

  it('remapTasksFromInterfaceContracts + coalescePostContractTasks preserves symbolMappedTaskIds even when target matches default', () => {
    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/mod.c'], dependsOn: [] },
    ];
    const tasks: MigrationTask[] = [
      makeTask('t1', {
        sourceFiles: ['/src/src/mod.c'],
        targetFiles: ['/out/crates/core/src/a.rs'],
        totalLines: 100,
      }),
      makeTask('t2', {
        sourceFiles: ['/src/src/mod.c'],
        targetFiles: ['/out/crates/core/src/b.rs'],
        totalLines: 100,
      }),
    ];

    const remapped = remapTasksFromInterfaceContracts({
      tasks,
      units,
      targetLanguage: 'rust',
      sourceRoot: '/src',
      outputPath: '/out',
      contracts: [
        {
          unitId: 'core',
          targetPath: 'crates/core',
          symbolTargetMappings: [
            { taskId: 't1', sourceFile: 'src/mod.c', targetFile: 'crates/core/src/a.rs' },
            { taskId: 't2', sourceFile: 'src/mod.c', targetFile: 'crates/core/src/b.rs' },
          ],
        },
      ],
    });

    expect(remapped.symbolMappedTaskIds).toEqual(['t1', 't2']);
    const coalesced = coalescePostContractTasks({
      tasks: remapped.tasks,
      maxLinesPerTask: 500,
      maxParallelAgents: 1,
      symbolMappedTaskIds: remapped.symbolMappedTaskIds,
      symbolMappedTargetsByTask: remapped.symbolMappedTargetsByTask,
    });
    expect(coalesced.totalMergedTasks).toBe(0);
    expect(coalesced.tasks).toHaveLength(2);
  });

  it('contracts-finalize is idempotent across simulated crash & --resume retry via tasks-pre-contracts.json snapshot', async () => {
    const units: CompilationUnit[] = [
      {
        id: 'core',
        name: 'Core',
        targetPath: 'crates/core',
        sourceFiles: ['src/gc.cpp', 'src/gc_extra.cpp', 'src/codec.cpp'],
        dependsOn: [],
      },
    ];

    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'interface-contract-designer') {
        const gcDir = join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'gc');
        await mkdir(gcDir, { recursive: true });
        await writeFile(join(gcDir, 'mod.rs'), 'pub mod alloc;\npub mod mark;\n', 'utf-8');
        await writeFile(join(gcDir, 'alloc.rs'), 'pub fn alloc() {}\n', 'utf-8');
        await writeFile(join(gcDir, 'mark.rs'), 'pub fn mark() {}\n', 'utf-8');
        return {
          ...(await createMockLauncher()(inv)),
          extensions: {
            outputParsed: true,
            outputFiles: [
              'crates/core/src/gc/mod.rs',
              'crates/core/src/gc/alloc.rs',
              'crates/core/src/gc/mark.rs',
            ],
            structuredOutput: {
              status: 'completed',
              outputFiles: [
                'crates/core/src/gc/mod.rs',
                'crates/core/src/gc/alloc.rs',
                'crates/core/src/gc/mark.rs',
              ],
              contracts: [
                { name: 'Gc', kind: 'struct', modulePath: 'core::gc', signature: 'pub struct Gc' },
              ],
              errorTypes: [],
              sourceFileMappings: {
                'src/codec.cpp': 'crates/core/src/codec.rs',
              },
              symbolTargetMappings: [
                {
                  taskId: 'gc-alloc-1',
                  sourceFile: 'src/gc.cpp',
                  targetFile: 'crates/core/src/gc/alloc.rs',
                  facadeFile: 'crates/core/src/gc/mod.rs',
                },
                {
                  taskId: 'gc-alloc-2',
                  sourceFile: 'src/gc_extra.cpp',
                  targetFile: 'crates/core/src/gc/alloc.rs',
                  facadeFile: 'crates/core/src/gc/mod.rs',
                },
                {
                  taskId: 'gc-mark',
                  sourceFile: 'src/gc.cpp',
                  targetFile: 'crates/core/src/gc/mark.rs',
                  facadeFile: 'crates/core/src/gc/mod.rs',
                },
              ],
            },
          },
        };
      }
      return createMockLauncher()(inv);
    }, {
      target: { language: 'rust', buildCommand: undefined, testCommand: undefined },
      execution: { maxParallelAgents: 4 },
      pipeline: {
        maxLinesPerTask: 500,
        interfaceContracts: { enabled: true },
      },
    });

    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    await writeFile(join(planningDir, 'compilation-units.json'), JSON.stringify(units, null, 2));

    const srcRoot = env.ctx.config.source.path;
    const outRoot = env.ctx.config.target.outputPath;
    const baselineTasks: MigrationTask[] = [
      // gc-alloc-1 and gc-alloc-2 both map via taskId to gc/alloc.rs -> gc-alloc-2 is absorbed into gc-alloc-1.
      // Without an immutable pre-contract snapshot, a retry would lose gc-alloc-2's taskId mapping and
      // emit a spurious default-projected targetFile for src/gc_extra.cpp!
      makeTask('gc-alloc-1', {
        sourceFiles: [join(srcRoot, 'src/gc.cpp')],
        targetFiles: [join(outRoot, 'crates/core/src/gc.rs')],
        symbols: [makeSymbol('gc_alloc_soh', 'src/gc.cpp', 1, 120)],
        totalLines: 120,
      }),
      makeTask('gc-alloc-2', {
        sourceFiles: [join(srcRoot, 'src/gc_extra.cpp')],
        targetFiles: [join(outRoot, 'crates/core/src/gc_extra.rs')],
        dependencies: ['gc-alloc-1'],
        symbols: [makeSymbol('gc_alloc_loh', 'src/gc_extra.cpp', 1, 120)],
        totalLines: 120,
      }),
      makeTask('gc-mark', {
        sourceFiles: [join(srcRoot, 'src/gc.cpp')],
        targetFiles: [join(outRoot, 'crates/core/src/gc.rs')],
        symbols: [makeSymbol('gc_mark', 'src/gc.cpp', 121, 260)],
        totalLines: 140,
      }),
    ];
    await writeFile(join(planningDir, 'tasks-merged.json'), JSON.stringify(baselineTasks, null, 2));

    // First full Phase 3.5 run
    await runPhase3Contracts(env.flowCtx);
    const firstSnapshot = JSON.parse(
      await readFile(join(planningDir, 'tasks-pre-contracts.json'), 'utf-8'),
    ) as MigrationTask[];
    const firstMerged = JSON.parse(
      await readFile(join(planningDir, 'tasks-merged.json'), 'utf-8'),
    ) as MigrationTask[];

    expect(firstSnapshot).toEqual(baselineTasks);
    expect(firstMerged.map(t => t.id)).toEqual(['gc-alloc-1', 'gc-mark']);
    const firstAlloc = firstMerged.find(t => t.id === 'gc-alloc-1')!;
    expect(firstAlloc.targetFiles).toEqual([join(outRoot, 'crates/core/src/gc/alloc.rs')]);
    expect(firstAlloc.facadeFiles).toEqual([join(outRoot, 'crates/core/src/gc/mod.rs')]);

    // Simulate a crash right after writing tasks-merged.json and a --resume retry of contracts-finalize
    const subflow = await buildPhase3ContractsSubflow(env.flowCtx);
    const finalizeNode = subflow.nodes.find(n => n.id === 'contracts-finalize');
    expect(finalizeNode && finalizeNode.kind === 'step').toBe(true);
    if (finalizeNode && finalizeNode.kind === 'step') {
      await finalizeNode.run(env.flowCtx);
    }

    const secondMerged = JSON.parse(
      await readFile(join(planningDir, 'tasks-merged.json'), 'utf-8'),
    ) as MigrationTask[];
    expect(secondMerged).toEqual(firstMerged);
  });

  it('scales complexity thresholds proportionally when maxLinesPerTask > 1000 during post-contract coalescing', () => {
    const t1 = makeTask('t1', {
      sourceFiles: ['/src/a.c'],
      targetFiles: ['/out/crates/core/src/a.rs'],
      symbols: [makeSymbol('fn_a', '/src/a.c', 1, 700)],
      totalLines: 700,
    });
    const t2 = makeTask('t2', {
      sourceFiles: ['/src/a.c'],
      targetFiles: ['/out/crates/core/src/a.rs'],
      dependencies: ['t1'],
      symbols: [makeSymbol('fn_b', '/src/a.c', 701, 1500)],
      totalLines: 800,
    });

    const scaled = coalescePostContractTasks({
      tasks: [t1, t2],
      maxLinesPerTask: 3000,
      maxParallelAgents: 4,
    });
    expect(scaled.tasks).toHaveLength(1);
    expect(scaled.tasks[0]!.totalLines).toBe(1500);
    // For maxLinesPerTask = 3000: simple <= 750, moderate <= 1800, complex > 1800
    expect(scaled.tasks[0]!.complexity).toBe('moderate');

    const defaultScale = coalescePostContractTasks({
      tasks: [t1, t2],
      maxLinesPerTask: 1000,
      coalesceMaxLines: 1600,
      maxParallelAgents: 4,
    });
    expect(defaultScale.tasks).toHaveLength(1);
    expect(defaultScale.tasks[0]!.complexity).toBe('complex');
  });

  it('scales coalesceMaxSymbols proportionally when maxLinesPerTask > DEFAULT_COALESCE_MAX_LINES', () => {
    const symsA = Array.from({ length: 120 }, (_, i) => makeSymbol(`sym_a_${i}`, '/src/a.h', i * 2 + 1, i * 2 + 2));
    const symsB = Array.from({ length: 120 }, (_, i) => makeSymbol(`sym_b_${i}`, '/src/a.h', 300 + i * 2 + 1, 300 + i * 2 + 2));
    const t1 = makeTask('t1', {
      sourceFiles: ['/src/a.h'],
      targetFiles: ['/out/crates/core/src/a.rs'],
      symbols: symsA,
      totalLines: 240,
    });
    const t2 = makeTask('t2', {
      sourceFiles: ['/src/a.h'],
      targetFiles: ['/out/crates/core/src/a.rs'],
      dependencies: ['t1'],
      symbols: symsB,
      totalLines: 240,
    });

    // At maxLinesPerTask=1000 (default cap 180 symbols), 240 combined symbols must NOT coalesce
    const unscaled = coalescePostContractTasks({
      tasks: [t1, t2],
      maxLinesPerTask: 1000,
      maxParallelAgents: 4,
    });
    expect(unscaled.tasks).toHaveLength(2);

    // At maxLinesPerTask=3000 (scaled cap 450 symbols), 240 combined symbols coalesce cleanly
    const scaled = coalescePostContractTasks({
      tasks: [t1, t2],
      maxLinesPerTask: 3000,
      maxParallelAgents: 4,
    });
    expect(scaled.tasks).toHaveLength(1);
    expect(scaled.targetFileMerges).toBe(1);
  });

  it('contracts vertical chains within a unit across strictly-different-level symbol-mapped tasks while preserving unit boundaries, facadeFiles, and same-level peers', () => {
    // Vertical chain in same dir + unit: c1 (400L) <- c2 (500L) <- c3 (450L) across 3 files
    const c1 = makeTask('c1', {
      sourceFiles: ['/src/fts/a.c'],
      targetFiles: ['/out/crates/fts/src/a.rs'],
      facadeFiles: ['/out/crates/fts/src/mod.rs'],
      symbols: [makeSymbol('fts_a', '/src/fts/a.c', 1, 400)],
      totalLines: 400,
      compilationUnit: 'fts',
    });
    const c2 = makeTask('c2', {
      sourceFiles: ['/src/fts/b.c'],
      targetFiles: ['/out/crates/fts/src/b.rs'],
      facadeFiles: ['/out/crates/fts/src/mod.rs'],
      dependencies: ['c1'],
      symbols: [makeSymbol('fts_b', '/src/fts/b.c', 1, 500)],
      totalLines: 500,
      compilationUnit: 'fts',
    });
    const c3 = makeTask('c3', {
      sourceFiles: ['/src/fts/c.c'],
      targetFiles: ['/out/crates/fts/src/c.rs'],
      dependencies: ['c2'],
      symbols: [makeSymbol('fts_c', '/src/fts/c.c', 1, 450)],
      totalLines: 450,
      compilationUnit: 'fts',
    });
    // Independent same-level symbol-mapped sibling of c1 must stay separate and parallel
    const peer = makeTask('peer', {
      sourceFiles: ['/src/fts/peer.c'],
      targetFiles: ['/out/crates/fts/src/peer.rs'],
      facadeFiles: ['/out/crates/fts/src/mod.rs'],
      symbols: [makeSymbol('fts_peer', '/src/fts/peer.c', 1, 100)],
      totalLines: 100,
      compilationUnit: 'fts',
    });
    // Task in a different compilation unit depending on c3 must NOT merge into fts
    const upper = makeTask('upper', {
      sourceFiles: ['/src/fts/d.c'],
      targetFiles: ['/out/crates/app/src/d.rs'],
      dependencies: ['c3'],
      symbols: [makeSymbol('app_d', '/src/fts/d.c', 1, 100)],
      totalLines: 100,
      compilationUnit: 'app',
    });

    const result = coalescePostContractTasks({
      tasks: [c1, c2, c3, peer, upper],
      maxLinesPerTask: 3000,
      maxParallelAgents: 1,
      symbolMappedTaskIds: ['c1', 'c2', 'peer'],
    });

    // c1, c2, c3 contract vertically into c1 (1350L, preserving facadeFiles);
    // same-level symbol-mapped peer and upper-unit task stay strictly separate!
    expect(result.verticalChainMerges).toBe(2);
    expect(result.tasks.map(t => t.id)).toEqual(['c1', 'peer', 'upper']);
    expect(result.tasks.find(t => t.id === 'c1')!.totalLines).toBe(1350);
    expect(result.tasks.find(t => t.id === 'c1')!.facadeFiles).toEqual(['/out/crates/fts/src/mod.rs']);
    expect(result.tasks.find(t => t.id === 'upper')!.dependencies).toEqual(['c1']);
  });

  it('packs medium vertical chains on multi-task layers toward maxLinesPerTask while rejecting target-file sibling conflicts', () => {
    // Layer 0 has 3 parallel tasks (a1, b1, c1), each 600L; Layer 1 has a2 -> a1 (700L) and b2 -> b1 (700L)
    // and conflict_top -> c1 (700L) where conflict_top writes b1.rs (which would collide with b1 on Layer 0!).
    const a1 = makeTask('a1', {
      sourceFiles: ['/src/a1.c'],
      targetFiles: ['/out/crates/core/src/a1.rs'],
      symbols: [makeSymbol('a1_fn', '/src/a1.c', 1, 600)],
      totalLines: 600,
    });
    const b1 = makeTask('b1', {
      sourceFiles: ['/src/b1.c'],
      targetFiles: ['/out/crates/core/src/b1.rs'],
      symbols: [makeSymbol('b1_fn', '/src/b1.c', 1, 600)],
      totalLines: 600,
    });
    const c1 = makeTask('c1', {
      sourceFiles: ['/src/c1.c'],
      targetFiles: ['/out/crates/core/src/c1.rs'],
      symbols: [makeSymbol('c1_fn', '/src/c1.c', 1, 600)],
      totalLines: 600,
    });
    const a2 = makeTask('a2', {
      sourceFiles: ['/src/a2.c'],
      targetFiles: ['/out/crates/core/src/a2.rs'],
      dependencies: ['a1'],
      symbols: [makeSymbol('a2_fn', '/src/a2.c', 1, 700)],
      totalLines: 700,
    });
    const b2 = makeTask('b2', {
      sourceFiles: ['/src/b2.c'],
      targetFiles: ['/out/crates/core/src/b2.rs'],
      dependencies: ['b1'],
      symbols: [makeSymbol('b2_fn', '/src/b2.c', 1, 700)],
      totalLines: 700,
    });
    const conflictTop = makeTask('conflict_top', {
      sourceFiles: ['/src/c2.c'],
      targetFiles: ['/out/crates/core/src/b1.rs'],
      dependencies: ['c1'],
      symbols: [makeSymbol('c2_fn', '/src/c2.c', 1, 700)],
      totalLines: 700,
    });

    const result = coalesceVerticalChains({
      tasks: [a1, b1, c1, a2, b2, conflictTop],
      maxLines: 3000,
      maxLinesPerTask: 3000,
      maxSymbols: 540,
      maxParallelAgents: 12,
    });

    // a2 -> a1 and b2 -> b1 pack to 1300L each; conflict_top writes b1.rs which collides with b1 on Layer 0,
    // so conflict_top must NOT fold into c1!
    expect(result.mergeCount).toBe(2);
    expect(result.tasks.find(t => t.id === 'a1')!.totalLines).toBe(1300);
    expect(result.tasks.find(t => t.id === 'b1')!.totalLines).toBe(1300);
    expect(result.tasks.some(t => t.id === 'a2')).toBe(false);
    expect(result.tasks.some(t => t.id === 'b2')).toBe(false);
    expect(result.tasks.some(t => t.id === 'conflict_top')).toBe(true);
    expect(result.tasks.find(t => t.id === 'c1')!.targetFiles).toEqual(['/out/crates/core/src/c1.rs']);
  });

  it('isolates dependent shared-target-file rewriters from absorbing unrelated files during small-task batching and vertical contraction', () => {
    // Reproduces SQLite task-119-0 (hash.h -> hash.rs) -> task-174-0 (schema.rs) -> task-198-0 (hash.c -> hash.rs)
    // alongside unrelated small siblings in the same layer.
    const hashHeader = makeTask('hash-h', {
      sourceFiles: ['/src/hash.h'],
      targetFiles: ['/out/crates/engine/src/support/hash.rs'],
      symbols: [makeSymbol('Hash', '/src/hash.h', 1, 80)],
      totalLines: 80,
    });
    const schema = makeTask('schema', {
      sourceFiles: ['/src/schema.h'],
      targetFiles: ['/out/crates/engine/src/catalog/schema.rs'],
      dependencies: ['hash-h'],
      symbols: [makeSymbol('Schema', '/src/schema.h', 1, 2950)],
      totalLines: 2950,
    });
    const hashImpl = makeTask('hash-c', {
      sourceFiles: ['/src/hash.c'],
      targetFiles: ['/out/crates/engine/src/support/hash.rs'],
      dependencies: ['schema'],
      symbols: [makeSymbol('sqlite3HashInsert', '/src/hash.c', 1, 150)],
      totalLines: 150,
    });
    const smallSib1 = makeTask('sib-1', {
      sourceFiles: ['/src/fault.c'],
      targetFiles: ['/out/crates/engine/src/support/fault.rs'],
      dependencies: ['schema'],
      symbols: [makeSymbol('fault', '/src/fault.c', 1, 80)],
      totalLines: 80,
    });
    const smallSib2 = makeTask('sib-2', {
      sourceFiles: ['/src/threads.c'],
      targetFiles: ['/out/crates/engine/src/support/threads.rs'],
      dependencies: ['schema'],
      symbols: [makeSymbol('threads', '/src/threads.c', 1, 80)],
      totalLines: 80,
    });

    const result = coalescePostContractTasks({
      tasks: [hashHeader, schema, hashImpl, smallSib1, smallSib2],
      maxLinesPerTask: 3000,
      maxParallelAgents: 1,
    });

    const survivingHashImpl = result.tasks.find(t => t.id === 'hash-c');
    expect(survivingHashImpl).toBeDefined();
    // hash-c MUST remain isolated to hash.rs rather than absorbing unrelated fault.rs / threads.rs!
    expect(survivingHashImpl!.targetFiles).toEqual(['/out/crates/engine/src/support/hash.rs']);
  });
});
