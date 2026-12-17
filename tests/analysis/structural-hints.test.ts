import { describe, expect, it } from 'vitest';
import {
  analyzeConsumerClusters,
  buildDirectedFileCallGraph,
  computeProposalBoundaryReview,
  computeOversizedUnitSccs,
  renderStructuralHintsMarkdown,
  type ArchitectureProposal,
  type SourceGraphSnapshot,
} from '../../src/analysis/index.js';
import { fileCallEdgeWeights } from '../../src/analysis/source-index.js';

interface SyntheticFile {
  readonly path: string;
  readonly lines: number;
}

interface SyntheticEdge {
  readonly from: string;
  readonly to: string | null;
  readonly count: number;
  readonly calleeName?: string;
  readonly signature?: string;
  readonly resolutionMethod?: string;
}

function makeSyntheticGraph(
  fileSpecs: readonly SyntheticFile[],
  edgeSpecs: readonly SyntheticEdge[],
): SourceGraphSnapshot {
  const files = fileSpecs.map((f, idx) => ({
    id: idx + 1,
    path: f.path,
    branch: 'main',
    language: 'generic',
    size_bytes: Math.max(100, f.lines * 30),
    last_hash: `h${idx + 1}`,
    source: '',
    layer: 'baseline',
    generation: 0,
  }));

  const fileIdByPath = new Map(files.map((f) => [f.path, f.id]));
  const symbols: {
    id: number;
    file_id: number;
    file_path: string;
    name: string;
    kind: string;
    start_line: number;
    end_line: number;
    signature: string;
    is_exported: number;
  }[] = [];
  const symByFile = new Map<string, typeof symbols>();
  const primarySymIdByFile = new Map<string, number>();

  let nextSymId = 100;
  for (const f of fileSpecs) {
    const fid = fileIdByPath.get(f.path)!;
    const list: typeof symbols = [];
    if (f.lines > 0) {
      const sym = {
        id: nextSymId++,
        file_id: fid,
        file_path: f.path,
        name: `fn_${f.path.replace(/[^a-zA-Z0-9]/g, '_')}`,
        kind: 'function',
        start_line: 1,
        end_line: f.lines,
        signature: `fn ${f.path}() -> status`,
        is_exported: 1,
      };
      symbols.push(sym);
      list.push(sym);
      primarySymIdByFile.set(f.path, sym.id);
    }
    symByFile.set(f.path, list);
  }

  const callEdges: {
    ref_id: number;
    caller_id: number;
    caller_name: string;
    caller_kind: string;
    caller_file_id: number;
    caller_file_path: string;
    callee_id: number | null;
    callee_name: string;
    callee_kind: string | null;
    callee_file_id: number | null;
    callee_file_path: string | null;
    call_line: number;
    call_kind: string;
    resolution_method: string;
  }[] = [];

  let refId = 1;
  for (const spec of edgeSpecs) {
    const callerFileId = fileIdByPath.get(spec.from)!;
    const callerSymId = primarySymIdByFile.get(spec.from) ?? 1;
    const calleeFileId = spec.to ? (fileIdByPath.get(spec.to) ?? null) : null;
    const calleeSymId = spec.to ? (primarySymIdByFile.get(spec.to) ?? null) : null;
    const method = spec.resolutionMethod ?? (spec.to ? 'scip_definition' : 'unresolved');

    if (spec.to && calleeSymId !== null) {
      const sym = symbols.find((s) => s.id === calleeSymId);
      if (sym) {
        if (spec.calleeName) sym.name = spec.calleeName;
        if (spec.signature) sym.signature = spec.signature;
      }
    }

    for (let k = 0; k < spec.count; k++) {
      callEdges.push({
        ref_id: refId++,
        caller_id: callerSymId,
        caller_name: `caller_${spec.from}`,
        caller_kind: 'function',
        caller_file_id: callerFileId,
        caller_file_path: spec.from,
        callee_id: method === 'unresolved' ? null : calleeSymId,
        callee_name: spec.calleeName ?? (spec.to ? `entry_${spec.to}` : 'indirect_hook'),
        callee_kind: calleeSymId !== null ? 'function' : null,
        callee_file_id: calleeFileId,
        callee_file_path: spec.to,
        call_line: 10 + k,
        call_kind: 'direct',
        resolution_method: method,
      });
    }
  }

  const adj = new Map<string, string[]>();
  for (const f of fileSpecs) {
    const targets = new Set<string>();
    for (const e of callEdges) {
      if (e.caller_file_path === f.path && e.callee_id !== null && e.callee_file_path && e.callee_file_path !== f.path) {
        targets.add(e.callee_file_path);
      }
    }
    adj.set(f.path, [...targets].sort());
  }

  return {
    branch: 'main',
    rootDir: '/repo',
    files,
    symbols,
    callEdges,
    typeRefs: [],
    relationships: [],
    fileByPath: new Map(files.map((f) => [f.path, f])),
    pathByFileId: new Map(files.map((f) => [f.id, f.path])),
    symbolsByFile: symByFile,
    symbolById: new Map(symbols.map((s) => [s.id, s])),
    symbolMetricsById: new Map(),
    fileCallAdjacency: adj,
    fileSccs: [],
  } as unknown as SourceGraphSnapshot;
}

describe('analysis/structural-hints', () => {
  it('applies the same weak-edge and weight policy across source adjacency, structural hints and decomposer cuts', () => {
    const graph = makeSyntheticGraph([
      { path: 'a.src', lines: 100 }, { path: 'b.src', lines: 100 },
    ], [
      { from: 'a.src', to: 'b.src', count: 3 },
      { from: 'b.src', to: 'a.src', count: 2 },
      { from: 'a.src', to: 'b.src', count: 7, resolutionMethod: 'heuristic' },
      { from: 'b.src', to: 'a.src', count: 5, resolutionMethod: 'ambiguous_definition' },
    ]);
    const weighted = fileCallEdgeWeights(graph);
    expect(weighted.get('a.src')?.get('b.src')).toBe(3);
    expect(weighted.get('b.src')?.get('a.src')).toBe(2);
    const hints = buildDirectedFileCallGraph(graph);
    expect(hints.outWeights.get('a.src')?.get('b.src')).toBe(3);
    expect(hints.outWeights.get('b.src')?.get('a.src')).toBe(2);
    expect(hints.unresolvedCallEdgeCount).toBe(12);
    const cut = computeOversizedUnitSccs(
      [{ id: 'u', name: 'U', targetPath: 'pkg', sourceFiles: ['a.src', 'b.src'], dependsOn: [] }],
      { ...graph, fileSccs: [['a.src', 'b.src']] }, 100, 8,
    );
    expect(cut.allCuts[0]?.brokenEdges.every((edge) => edge.weight <= 3)).toBe(true);
  });

  it('builds one normalized directed file graph, excludes unresolved/heuristic edges, and produces identical results under edge reordering', () => {
    // Large SCC of 12 files:
    // - Shared core (6 files): core_0..core_5 (mutually connected)
    // - Consumer family A (3 files): famA_0, famA_1, famA_2 (bidirectional >= 5 internally,
    //   20 outCalls into core, only 1 reverse call from core_0 -> famA_0 = 5% <= 10%)
    // - Consumer family B (3 files): famB_0, famB_1, famB_2 (bidirectional >= 5 internally,
    //   20 outCalls into core, only 1 reverse call from core_1 -> famB_0 = 5% <= 10%)
    const fileSpecs: SyntheticFile[] = [
      ...Array.from({ length: 6 }, (_, i) => ({ path: `mod/core_${i}.src`, lines: 1000 })),
      ...Array.from({ length: 3 }, (_, i) => ({ path: `mod/famA_${i}.src`, lines: 800 })),
      ...Array.from({ length: 3 }, (_, i) => ({ path: `mod/famB_${i}.src`, lines: 800 })),
    ];

    const edges: SyntheticEdge[] = [];
    // Core ring (1 call each way so core doesn't out-bid consumer pairs, still strongly connected)
    for (let i = 0; i < 6; i++) {
      edges.push({ from: `mod/core_${i}.src`, to: `mod/core_${(i + 1) % 6}.src`, count: 1 });
      edges.push({ from: `mod/core_${(i + 1) % 6}.src`, to: `mod/core_${i}.src`, count: 1 });
    }
    // Family A strong bidirectional cluster + heavy outCalls to core + 1 reverse seam
    edges.push({ from: 'mod/famA_0.src', to: 'mod/famA_1.src', count: 8 });
    edges.push({ from: 'mod/famA_1.src', to: 'mod/famA_0.src', count: 8 });
    edges.push({ from: 'mod/famA_1.src', to: 'mod/famA_2.src', count: 7 });
    edges.push({ from: 'mod/famA_2.src', to: 'mod/famA_1.src', count: 7 });
    edges.push({ from: 'mod/famA_0.src', to: 'mod/core_0.src', count: 10 });
    edges.push({ from: 'mod/famA_1.src', to: 'mod/core_1.src', count: 10 });
    edges.push({ from: 'mod/core_0.src', to: 'mod/famA_0.src', count: 1, calleeName: 'famA_hook', signature: 'fn famA_hook(ctx)' });

    // Family B strong bidirectional cluster + heavy outCalls to core + 1 reverse seam
    edges.push({ from: 'mod/famB_0.src', to: 'mod/famB_1.src', count: 9 });
    edges.push({ from: 'mod/famB_1.src', to: 'mod/famB_0.src', count: 9 });
    edges.push({ from: 'mod/famB_1.src', to: 'mod/famB_2.src', count: 6 });
    edges.push({ from: 'mod/famB_2.src', to: 'mod/famB_1.src', count: 6 });
    edges.push({ from: 'mod/famB_0.src', to: 'mod/core_2.src', count: 10 });
    edges.push({ from: 'mod/famB_1.src', to: 'mod/core_3.src', count: 10 });
    edges.push({ from: 'mod/core_1.src', to: 'mod/famB_0.src', count: 1, calleeName: 'famB_hook', signature: 'fn famB_hook(ctx)' });

    // Unresolved & heuristic noise edges (must be excluded from weights and counted separately)
    edges.push({ from: 'mod/famA_0.src', to: null, count: 4, resolutionMethod: 'unresolved' });
    edges.push({ from: 'mod/core_0.src', to: 'mod/famA_2.src', count: 9, resolutionMethod: 'heuristic' });

    const g1 = makeSyntheticGraph(fileSpecs, edges);
    const g2 = makeSyntheticGraph([...fileSpecs].reverse(), [...edges].reverse());

    const fg1 = buildDirectedFileCallGraph(g1);
    const fg2 = buildDirectedFileCallGraph(g2);

    expect(fg1.unresolvedCallEdgeCount).toBe(13);
    expect(fg2.unresolvedCallEdgeCount).toBe(13);
    // Exact same directed graph drives per-file inWeight / outWeight (heuristic edge excluded!)
    expect(fg1.nodeStats.get('mod/famA_2.src')?.inWeight).toBe(7);
    expect(fg1.nodeStats.get('mod/famA_0.src')?.outWeight).toBe(18);

    const hints1 = analyzeConsumerClusters(fg1, fg1.files);
    const hints2 = analyzeConsumerClusters(fg2, fg2.files);

    expect(hints1).toEqual(hints2);
    expect(renderStructuralHintsMarkdown(hints1)).toBe(renderStructuralHintsMarkdown(hints2));
    expect(hints1.clusters.length).toBeGreaterThanOrEqual(2);
    expect(hints1.clusters.length).toBeLessThanOrEqual(3);

    const famA = hints1.clusters.find((c) => c.files.includes('mod/famA_0.src'));
    const famB = hints1.clusters.find((c) => c.files.includes('mod/famB_0.src'));
    expect(famA).toBeDefined();
    expect(famB).toBeDefined();
    expect(famA?.files).toEqual(['mod/famA_0.src', 'mod/famA_1.src', 'mod/famA_2.src']);
    expect(famB?.files).toEqual(['mod/famB_0.src', 'mod/famB_1.src', 'mod/famB_2.src']);
    expect(famA?.sourceKind).toBe('scc');
    expect(famA?.outCalls).toBe(20);
    expect(famA?.reverseWeight).toBe(1);
    expect(famA?.reverseSeams).toEqual([
      { fromFile: 'mod/core_0.src', toFile: 'mod/famA_0.src', calleeName: 'famA_hook', signature: 'fn famA_hook(ctx)' },
    ]);
    expect(famB?.outCalls).toBe(20);
    expect(famB?.reverseWeight).toBe(1);

    const md = renderStructuralHintsMarkdown(hints1);
    expect(md).toContain('symbol-span/metric proxies');
    expect(md).toContain('missing static evidence = unknown, not safe');
    expect(md).toContain('Excluded unresolved/heuristic call edges in graph: 13');
  });

  it('detects disjoint multi-file consumer families in purely acyclic units without absorbing shared core files', () => {
    // Pure DAG:
    //   fam1_a -> fam1_b -> shared_core -> base_util
    //   fam1_a -> shared_core
    //   fam2_a -> fam2_b -> shared_core
    //   fam2_a -> shared_core
    const fileSpecs: SyntheticFile[] = [
      { path: 'u/base_util.src', lines: 1200 },
      { path: 'u/shared_core.src', lines: 2000 },
      { path: 'u/fam1_a.src', lines: 900 },
      { path: 'u/fam1_b.src', lines: 900 },
      { path: 'u/fam2_a.src', lines: 900 },
      { path: 'u/fam2_b.src', lines: 900 },
    ];
    const edges: SyntheticEdge[] = [
      { from: 'u/shared_core.src', to: 'u/base_util.src', count: 30 },
      { from: 'u/fam1_a.src', to: 'u/fam1_b.src', count: 6 },
      { from: 'u/fam1_a.src', to: 'u/shared_core.src', count: 8 },
      { from: 'u/fam1_b.src', to: 'u/shared_core.src', count: 7 },
      { from: 'u/fam2_a.src', to: 'u/fam2_b.src', count: 6 },
      { from: 'u/fam2_a.src', to: 'u/shared_core.src', count: 8 },
      { from: 'u/fam2_b.src', to: 'u/shared_core.src', count: 7 },
    ];

    const fg = buildDirectedFileCallGraph(makeSyntheticGraph(fileSpecs, edges));
    const report = analyzeConsumerClusters(fg, fg.files);

    expect(report.clusters.length).toBe(2);
    expect(report.clusters.map((c) => c.files)).toEqual([
      ['u/fam1_a.src', 'u/fam1_b.src'],
      ['u/fam2_a.src', 'u/fam2_b.src'],
    ]);
    for (const c of report.clusters) {
      expect(c.sourceKind).toBe('acyclic');
      expect(c.outCalls).toBe(15);
      expect(c.reverseWeight).toBe(0);
      expect(c.internalWeight).toBe(6);
      expect(c.files).not.toContain('u/shared_core.src');
    }
  });

  it('deterministically skips SCCs larger than 256 files and explicitly records omission', () => {
    const count = 260;
    const fileSpecs: SyntheticFile[] = Array.from({ length: count }, (_, i) => ({
      path: `big/f_${String(i).padStart(3, '0')}.src`,
      lines: 100,
    }));
    const edges: SyntheticEdge[] = Array.from({ length: count }, (_, i) => ({
      from: fileSpecs[i]!.path,
      to: fileSpecs[(i + 1) % count]!.path,
      count: 3,
    }));

    const fg = buildDirectedFileCallGraph(makeSyntheticGraph(fileSpecs, edges));
    const report = analyzeConsumerClusters(fg, fg.files);

    expect(report.clusters).toEqual([]);
    expect(report.omittedOversizedSccs).toHaveLength(1);
    expect(report.omittedOversizedSccs[0]?.fileCount).toBe(260);
    expect(report.omittedOversizedSccs[0]?.maxSccSize).toBe(256);
    expect(renderStructuralHintsMarkdown(report)).toContain('exceeds deterministic sub-clustering size bound (256)');
  });

  it('labels documented cross-unit inversions clearly in boundary-review without hiding them', () => {
    const graph = makeSyntheticGraph(
      [
        { path: 'a.src', lines: 200 },
        { path: 'b.src', lines: 200 },
      ],
      [
        { from: 'b.src', to: 'a.src', count: 5, calleeName: 'a_api' },
        { from: 'a.src', to: 'b.src', count: 1, calleeName: 'b_callback' },
      ],
    );
    const proposal: ArchitectureProposal = {
      units: [
        { id: 'core', name: 'Core', targetPath: 'u/core', sourceFiles: ['a.src'], dependsOn: [] },
        { id: 'ext', name: 'Ext', targetPath: 'u/ext', sourceFiles: ['b.src'], dependsOn: ['core'] },
      ],
      cycleBreaks: [{ fromUnit: 'core', toUnit: 'ext', contract: 'Inject CallbackTrait into core' }],
    };

    const review = computeProposalBoundaryReview(proposal, graph);
    expect(review.invertedEdges).toHaveLength(1);
    expect(review.invertedEdges[0]).toMatchObject({
      fromUnit: 'core',
      toUnit: 'ext',
      symbolName: 'b_callback',
      strictInversion: true,
      documentedByContract: true,
    });
    expect(review.summaryMarkdown).toContain('[INVERTED: upstream->downstream; documented via contract/cycleBreak]');
  });
});
