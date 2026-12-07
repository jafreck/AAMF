/**
 * Thin Lore graph-clustering adapter for AAMF.
 *
 * Delegates general-purpose graph primitives (Tarjan SCC, Union-Find CC,
 * SQL-backed symbol cycle detection, overlap-aware line counting, and
 * codebase summaries) to `@jafreck/lore`, and layers AAMF's migration-specific
 * file-respecting packing and stub-first SCC splitting (`scc-splitter.ts`) on top.
 *
 * @module core/graph-clustering
 */

import {
  findStronglyConnectedComponents,
  findUndirectedConnectedComponents,
  RESOLVED_METHODS,
} from '@jafreck/lore';
import {
  computeClusterLines,
  computeLineSpan,
  consolidateSameFileClusters,
  peelOversizedSccFeedbackVertices,
  recomputeInterClusterDependencies,
  SAME_FILE_RAW_SPAN_MULTIPLIER,
  splitOversizedClusters,
  splitOversizedSCC,
  splitTaskLevelSCCs,
  type Cluster,
  type FeedbackVertexSplit,
  type SymbolInfo,
} from './scc-splitter.js';

const RESOLVED_METHOD_SET = new Set<string>(RESOLVED_METHODS);
/**
 * Symbol kinds that should not be trusted as call targets when matched solely
 * via heuristic `name_unique` fallback (e.g., an external `<math.h>` `log()`
 * call colliding with a struct field `void (*log)(...)` named `log`).
 */
const NON_CALLABLE_NAME_UNIQUE_TARGET_KINDS = new Set<string>(['variable', 'field', 'property']);
const C_HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx', '.h++']);
const C_SOURCE_EXTENSIONS = new Set(['.c', '.cc', '.cpp', '.cxx', '.c++']);

function parsePairedCFile(filePath: string): { key: string; role: 'header' | 'source' } | undefined {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : '';
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return undefined;
  const stem = base.slice(0, dotIdx);
  const ext = base.slice(dotIdx).toLowerCase();
  if (C_HEADER_EXTENSIONS.has(ext)) {
    return { key: `${dir}\0${stem}`, role: 'header' };
  }
  if (C_SOURCE_EXTENSIONS.has(ext)) {
    return { key: `${dir}\0${stem}`, role: 'source' };
  }
  return undefined;
}

// ─── Graph Primitives (delegated to @jafreck/lore) ──────────────────────────

export function findSCCs(
  nodeIds: string[],
  adjacency: Map<string, string[]>,
): string[][] {
  return findStronglyConnectedComponents(nodeIds, adjacency);
}

export function findConnectedComponents(
  nodes: string[],
  adjacency: Map<string, Set<string>>,
): string[][] {
  return findUndirectedConnectedComponents(nodes, adjacency, { minSize: 1 });
}

// ─── Directed Symbol Edge Map ───────────────────────────────────────────────

/**
 * Build a directed symbol-level adjacency map from Lore's resolved call edges.
 */
export function buildCallEdgeMap(
  symbols: SymbolInfo[],
  resolvedCallEdges: Array<{
    caller_id: number;
    callee_id: number | null;
    resolution_method: string;
  }>,
): Map<number, Set<number>> {
  const symById = new Map<number, SymbolInfo>(symbols.map(s => [s.id, s]));
  const edges = new Map<number, Set<number>>();
  for (const sym of symbols) edges.set(sym.id, new Set());

  for (const ref of resolvedCallEdges) {
    if (
      ref.callee_id == null ||
      ref.callee_id === ref.caller_id ||
      !RESOLVED_METHOD_SET.has(ref.resolution_method)
    ) {
      continue;
    }
    const caller = symById.get(ref.caller_id);
    const callee = symById.get(ref.callee_id);
    if (!caller || !callee) continue;
    if (
      ref.resolution_method === 'name_unique'
      && NON_CALLABLE_NAME_UNIQUE_TARGET_KINDS.has(callee.kind)
    ) {
      continue;
    }
    edges.get(ref.caller_id)!.add(ref.callee_id);
  }

  return edges;
}

/**
 * Build a directed symbol-level adjacency map from Lore's resolved type
 * reference edges.
 */
export function buildTypeEdgeMap(
  symbols: SymbolInfo[],
  resolvedTypeRefs: Array<{
    symbol_id: number | null;
    type_id: number | null;
    resolution_method: string;
  }>,
): Map<number, Set<number>> {
  const symIds = new Set(symbols.map(s => s.id));
  const edges = new Map<number, Set<number>>();
  for (const sym of symbols) edges.set(sym.id, new Set());

  for (const ref of resolvedTypeRefs) {
    if (
      ref.symbol_id == null ||
      ref.type_id == null ||
      ref.type_id === ref.symbol_id ||
      !RESOLVED_METHOD_SET.has(ref.resolution_method) ||
      !symIds.has(ref.symbol_id) ||
      !symIds.has(ref.type_id)
    ) {
      continue;
    }
    edges.get(ref.symbol_id)!.add(ref.type_id);
  }

  return edges;
}

/**
 * Merge multiple symbol-level adjacency maps into a single map.
 */
export function mergeSymbolEdgeMaps(
  symbols: SymbolInfo[],
  ...maps: Array<Map<number, Set<number>>>
): Map<number, Set<number>> {
  const merged = new Map<number, Set<number>>();
  for (const sym of symbols) merged.set(sym.id, new Set());
  for (const map of maps) {
    for (const [from, tos] of map) {
      const target = merged.get(from);
      if (!target) continue;
      for (const to of tos) target.add(to);
    }
  }
  return merged;
}

/**
 * Build a directed symbol-level adjacency map from Lore's resolved call and
 * type reference edges, used by AAMF's migration-specific SCC/cluster splitters.
 */
export function buildSymbolEdgeMap(
  symbols: SymbolInfo[],
  resolvedCallEdges: Array<{
    caller_id: number;
    callee_id: number | null;
    resolution_method: string;
  }>,
  resolvedTypeRefs: Array<{
    symbol_id: number | null;
    type_id: number | null;
    resolution_method: string;
  }>,
): Map<number, Set<number>> {
  return mergeSymbolEdgeMaps(
    symbols,
    buildCallEdgeMap(symbols, resolvedCallEdges),
    buildTypeEdgeMap(symbols, resolvedTypeRefs),
  );
}

// ─── Lore SCCs → File-Respecting Migration Clusters ─────────────────────────

/**
 * Build migration-ready clusters from Lore's detected symbol cycles and
 * resolved symbol edges:
 *   1. Contract Lore's symbol SCCs (splitting oversized SCCs into target-language
 *      stubs + sequential implementation chunks via `splitOversizedSCC`)
 *   2. Pack single-file symbols up to `maxLines` contiguous agent read-span
 *      without collapsing distinct files or compilation units across 1-way calls
 *   3. Split any remaining oversized clusters / single giant symbols by line range
 *   4. Recompute inter-cluster dependencies and split oversized task-level SCCs
 */
export function buildMigrationClusters(
  symbols: SymbolInfo[],
  symbolSCCs: number[][],
  edges: Map<number, Set<number>>,
  maxLines: number,
  linesPerStub: number = 4,
  fileIdToPath?: Map<number, string>,
  fileIdToUnit?: Map<number, string>,
): Cluster[] {
  if (symbols.length === 0) return [];

  const symMap = new Map(symbols.map(s => [s.id, s]));
  const clusterMap = new Map<string, Cluster>();
  const symbolToCluster = new Map<number, string>();
  const fvsSplits: FeedbackVertexSplit[] = [];
  let clusterCounter = 0;

  const registerNonOversizedOrSplitScc = (sccSyms: SymbolInfo[]): void => {
    if (sccSyms.length <= 1) return;
    const totalLines = computeClusterLines(sccSyms);
    if (totalLines <= maxLines) {
      const clusterId = `c${clusterCounter++}`;
      for (const sym of sccSyms) symbolToCluster.set(sym.id, clusterId);
      clusterMap.set(clusterId, {
        id: clusterId,
        symbols: sccSyms,
        totalLines,
        dependencies: new Set(),
      });
    } else {
      const subClusters = splitOversizedSCC(
        sccSyms,
        edges,
        maxLines,
        clusterCounter,
        linesPerStub,
      );
      for (const sub of subClusters) {
        clusterMap.set(sub.id, sub);
        if (!sub.isStubs) {
          for (const sym of sub.symbols) {
            symbolToCluster.set(sym.id, sub.id);
          }
        }
      }
      clusterCounter += subClusters.length;
    }
  };

  // Step 1: Contract Lore's multi-symbol SCCs. For large oversized SCCs bridged by
  // 1–3 hub vertices (e.g. global lazy-init dispatchers), peel only the feedback
  // vertices into stub+impl pairs so the shattered residual graph decomposes normally;
  // otherwise split oversized SCCs stub-first.
  for (const scc of symbolSCCs) {
    const clusterSyms: SymbolInfo[] = [];
    for (const sid of scc) {
      const sym = symMap.get(sid);
      if (sym && !symbolToCluster.has(sym.id)) clusterSyms.push(sym);
    }
    if (clusterSyms.length <= 1) continue;

    const totalLines = computeClusterLines(clusterSyms);
    if (totalLines <= maxLines) {
      registerNonOversizedOrSplitScc(clusterSyms);
      continue;
    }

    const { peeled, residualSCCs } = peelOversizedSccFeedbackVertices(
      clusterSyms,
      edges,
      maxLines,
    );
    if (peeled.length > 0) {
      const originalSccSymbolIds = new Set<number>(clusterSyms.map(s => s.id));
      const peeledSymbolIds = new Set<number>(peeled.map(s => s.id));
      const peeledStubBySymbolId = new Map<number, string>();
      const effectiveLinesPerStub = Math.max(1, linesPerStub);
      const minStubLines = Math.min(50, maxLines);

      for (let i = 0; i < peeled.length; i++) {
        const peeledSym = peeled[i]!;
        const fvsGroupId = `fvs-${clusterCounter}-${i}`;
        const stubId = `c${clusterCounter++}`;
        const implId = `c${clusterCounter++}`;
        const stubLines = Math.min(maxLines, Math.max(effectiveLinesPerStub, minStubLines));
        clusterMap.set(stubId, {
          id: stubId,
          symbols: [peeledSym],
          totalLines: stubLines,
          dependencies: new Set(),
          isStubs: true,
          sccGroup: fvsGroupId,
        });
        clusterMap.set(implId, {
          id: implId,
          symbols: [peeledSym],
          totalLines: computeClusterLines([peeledSym]),
          dependencies: new Set([stubId]),
          sccGroup: fvsGroupId,
        });
        symbolToCluster.set(peeledSym.id, implId);
        peeledStubBySymbolId.set(peeledSym.id, stubId);
      }

      fvsSplits.push({
        originalSccSymbolIds,
        peeledSymbolIds,
        peeledStubBySymbolId,
      });

      for (const resScc of residualSCCs) {
        registerNonOversizedOrSplitScc(resScc);
      }
      // Remaining acyclic symbols from `clusterSyms \ peeled` fall through to singletons below.
    } else {
      registerNonOversizedOrSplitScc(clusterSyms);
    }
  }

  // Remaining non-SCC symbols start as singletons
  for (const sym of symbols) {
    if (symbolToCluster.has(sym.id)) continue;
    const clusterId = `c${clusterCounter++}`;
    symbolToCluster.set(sym.id, clusterId);
    clusterMap.set(clusterId, {
      id: clusterId,
      symbols: [sym],
      totalLines: computeClusterLines([sym]),
      dependencies: new Set(),
    });
  }

  // Step 2: Cycle-aware same-file consolidation (preserves file boundaries & acyclicity).
  // Recompute full inter-cluster dependencies first — including structural SCC/FVS
  // chain edges and stub dependencies — so `wouldCreateCycle` sees the exact same
  // directed graph as Step 4 and never introduces artificial task-level SCCs.
  recomputeInterClusterDependencies(clusterMap, symbolToCluster, edges, fvsSplits);
  const clusterDeps = new Map<string, Set<string>>();
  const clusterRevDeps = new Map<string, Set<string>>();
  for (const cid of clusterMap.keys()) {
    clusterDeps.set(cid, new Set());
    clusterRevDeps.set(cid, new Set());
  }
  for (const [cid, cluster] of clusterMap) {
    for (const dep of cluster.dependencies) {
      if (dep === cid || !clusterMap.has(dep)) continue;
      clusterDeps.get(cid)!.add(dep);
      clusterRevDeps.get(dep)!.add(cid);
    }
  }

  // Merging two DAG nodes A and B creates a cycle iff an indirect directed path
  // of length >= 2 exists from A to B or from B to A via some intermediate node.
  const hasIndirectPath = (src: string, dst: string): boolean => {
    const srcDeps = clusterDeps.get(src);
    const dstRev = clusterRevDeps.get(dst);
    if (!srcDeps || srcDeps.size === 0 || !dstRev || dstRev.size === 0) return false;
    if (srcDeps.size === 1 && srcDeps.has(dst)) return false;
    if (dstRev.size === 1 && dstRev.has(src)) return false;

    const visited = new Set<string>([src]);
    const queue: string[] = [];
    for (const next of srcDeps) {
      if (next !== dst) {
        visited.add(next);
        queue.push(next);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      const nexts = clusterDeps.get(curr);
      if (!nexts) continue;
      for (const n of nexts) {
        if (n === dst) return true;
        if (!visited.has(n)) {
          visited.add(n);
          queue.push(n);
        }
      }
    }
    return false;
  };

  const wouldCreateCycle = (a: string, b: string): boolean =>
    hasIndirectPath(a, b) || hasIndirectPath(b, a);

  const clusterFileIds = (cluster: Cluster): Set<number> => {
    const s = new Set<number>();
    for (const sym of cluster.symbols) s.add(sym.fileId);
    return s;
  };
  const mergeClusters = (keepId: string, mergeId: string): void => {
    const keepCluster = clusterMap.get(keepId)!;
    const mergeCluster = clusterMap.get(mergeId)!;
    keepCluster.symbols.push(...mergeCluster.symbols);
    keepCluster.totalLines = computeClusterLines(keepCluster.symbols);
    for (const sym of mergeCluster.symbols) {
      symbolToCluster.set(sym.id, keepId);
    }
    clusterMap.delete(mergeId);

    const keepDeps = clusterDeps.get(keepId)!;
    const keepRev = clusterRevDeps.get(keepId)!;
    const mergeDeps = clusterDeps.get(mergeId)!;
    const mergeRev = clusterRevDeps.get(mergeId)!;
    keepDeps.delete(mergeId);
    keepRev.delete(mergeId);
    for (const d of mergeDeps) {
      clusterRevDeps.get(d)?.delete(mergeId);
      if (d !== keepId) {
        keepDeps.add(d);
        clusterRevDeps.get(d)?.add(keepId);
      }
    }
    for (const r of mergeRev) {
      clusterDeps.get(r)?.delete(mergeId);
      if (r !== keepId) {
        keepRev.add(r);
        clusterDeps.get(r)?.add(keepId);
      }
    }
    clusterDeps.delete(mergeId);
    clusterRevDeps.delete(mergeId);
  };

  const maxRawSpan = maxLines * SAME_FILE_RAW_SPAN_MULTIPLIER;

  consolidateSameFileClusters(
    clusterMap,
    clusterFileIds,
    mergeClusters,
    maxLines,
    wouldCreateCycle,
    maxRawSpan,
  );

  const sameCompilationUnit = (a: Cluster, b: Cluster): boolean => {
    if (!fileIdToUnit || fileIdToUnit.size === 0) return true;
    const units = new Set<string | undefined>();
    for (const sym of a.symbols) units.add(fileIdToUnit.get(sym.fileId));
    for (const sym of b.symbols) units.add(fileIdToUnit.get(sym.fileId));
    return units.size <= 1;
  };

  // Step 2a: Cycle-aware paired C/C++ header/source co-location in the same directory
  // (e.g. foo.h + foo.c, foo.hpp + foo.cpp, foo.hh + foo.cc).
  if (fileIdToPath && fileIdToPath.size > 0) {
    const pairedGroups = new Map<string, { headers: string[]; sources: string[] }>();
    for (const [cid, cluster] of clusterMap) {
      if (cluster.isStubs || cluster.sccGroup !== undefined) continue;
      const fids = clusterFileIds(cluster);
      if (fids.size !== 1) continue;
      const path = fileIdToPath.get([...fids][0]!);
      if (!path) continue;
      const parsed = parsePairedCFile(path);
      if (!parsed) continue;
      let group = pairedGroups.get(parsed.key);
      if (!group) {
        group = { headers: [], sources: [] };
        pairedGroups.set(parsed.key, group);
      }
      if (parsed.role === 'header') {
        group.headers.push(cid);
      } else {
        group.sources.push(cid);
      }
    }

    const byStartLine = (a: string, b: string): number => {
      const aMin = Math.min(...clusterMap.get(a)!.symbols.map(s => s.startLine));
      const bMin = Math.min(...clusterMap.get(b)!.symbols.map(s => s.startLine));
      return aMin - bMin || a.localeCompare(b);
    };

    for (const { headers, sources } of pairedGroups.values()) {
      if (headers.length === 0 || sources.length === 0) continue;
      headers.sort(byStartLine);
      sources.sort(byStartLine);

      for (const hid of headers) {
        const headerCluster = clusterMap.get(hid);
        if (!headerCluster) continue;

        let bestSourceId: string | undefined;
        let bestIsConnected = false;
        for (const sid of sources) {
          const sourceCluster = clusterMap.get(sid);
          if (!sourceCluster) continue;
          if (!sameCompilationUnit(sourceCluster, headerCluster)) continue;
          const combinedSymbols = [...sourceCluster.symbols, ...headerCluster.symbols];
          if (computeClusterLines(combinedSymbols) > maxLines) continue;
          if (computeLineSpan(combinedSymbols) > maxRawSpan) continue;
          if (wouldCreateCycle(sid, hid)) continue;

          const isConnected =
            (clusterDeps.get(sid)?.has(hid) ?? false) ||
            (clusterDeps.get(hid)?.has(sid) ?? false);
          if (bestSourceId === undefined || (isConnected && !bestIsConnected)) {
            bestSourceId = sid;
            bestIsConnected = isConnected;
            if (bestIsConnected) break;
          }
        }

        if (bestSourceId) {
          mergeClusters(bestSourceId, hid);
        }
      }
    }
  }

  // Step 2b: Same-directory micro-cluster folding (<= 20 actual symbol lines) into a majority
  // connected neighbor in the same directory so tiny helpers don't spawn standalone tasks.
  const MICRO_TASK_LINES = 20;
  const getFileDir = (fid: number): string => {
    const path = fileIdToPath?.get(fid) ?? fid.toString();
    const lastSlash = path.lastIndexOf('/');
    return lastSlash >= 0 ? path.substring(0, lastSlash) : '.';
  };
  let folded = true;
  while (folded) {
    folded = false;
    for (const [cid, cluster] of clusterMap) {
      if (cluster.isStubs || cluster.sccGroup !== undefined || computeClusterLines(cluster.symbols) > MICRO_TASK_LINES) continue;
      const myDirs = new Set(cluster.symbols.map(s => getFileDir(s.fileId)));
      const neighborCounts = new Map<string, number>();
      for (const [fromSym, toSyms] of edges) {
        const fromCluster = symbolToCluster.get(fromSym);
        if (!fromCluster || !clusterMap.has(fromCluster)) continue;
        for (const toSym of toSyms) {
          const toCluster = symbolToCluster.get(toSym);
          if (!toCluster || toCluster === fromCluster || !clusterMap.has(toCluster)) continue;
          if (fromCluster === cid) neighborCounts.set(toCluster, (neighborCounts.get(toCluster) ?? 0) + 1);
          else if (toCluster === cid) neighborCounts.set(fromCluster, (neighborCounts.get(fromCluster) ?? 0) + 1);
        }
      }
      const totalEdges = [...neighborCounts.values()].reduce((a, b) => a + b, 0);
      if (totalEdges === 0) continue;
      let bestNeighbor: string | undefined;
      let bestCount = 0;
      for (const [nid, count] of neighborCounts) {
        if (count > bestCount) { bestCount = count; bestNeighbor = nid; }
      }
      if (!bestNeighbor || bestCount <= totalEdges * 0.5) continue;
      const target = clusterMap.get(bestNeighbor)!;
      if (target.isStubs || target.sccGroup !== undefined) continue;
      const sharesDir = target.symbols.some(s => myDirs.has(getFileDir(s.fileId)));
      const combinedSymbols = [...cluster.symbols, ...target.symbols];
      if (
        sharesDir
        && sameCompilationUnit(target, cluster)
        && computeClusterLines(combinedSymbols) <= maxLines
        && computeLineSpan(combinedSymbols) <= maxRawSpan
        && !wouldCreateCycle(bestNeighbor, cid)
      ) {
        mergeClusters(bestNeighbor, cid);
        folded = true;
        break;
      }
    }
  }

  // Step 3: Split any oversized clusters (single giant symbols or wide file spans)
  clusterCounter = splitOversizedClusters(
    clusterMap,
    symbolToCluster,
    edges,
    maxLines,
    clusterCounter,
    linesPerStub,
  );

  // Step 4: Recompute directed inter-cluster dependencies while preserving
  // stub/sequential ordering created by splitOversizedSCC, FVS peeling, and line-range splitting
  recomputeInterClusterDependencies(clusterMap, symbolToCluster, edges, fvsSplits);

  // Step 5: Split any oversized task-level SCCs (or SCCs touching split groups)
  // that emerged from same-file packing, iterating to a fixed point.
  while (true) {
    const finalIds = [...clusterMap.keys()];
    const finalAdj = new Map<string, string[]>();
    for (const c of clusterMap.values()) {
      finalAdj.set(c.id, [...c.dependencies]);
    }
    const taskLevelSCCs = findSCCs(finalIds, finalAdj);
    if (taskLevelSCCs.length === 0) break;

    const updatedCounter = splitTaskLevelSCCs(
      clusterMap,
      symbolToCluster,
      edges,
      taskLevelSCCs,
      maxLines,
      clusterCounter,
      linesPerStub,
      undefined,
      fvsSplits,
    );
    if (updatedCounter === clusterCounter) break;
    clusterCounter = updatedCounter;
  }

  return [...clusterMap.values()];
}
