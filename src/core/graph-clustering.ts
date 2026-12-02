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
  splitOversizedClusters,
  splitOversizedSCC,
  splitTaskLevelSCCs,
  type Cluster,
  type SymbolInfo,
} from './scc-splitter.js';

const RESOLVED_METHOD_SET = new Set<string>(RESOLVED_METHODS);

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
  const symIds = new Set(symbols.map(s => s.id));
  const edges = new Map<number, Set<number>>();
  for (const sym of symbols) edges.set(sym.id, new Set());

  for (const ref of resolvedCallEdges) {
    if (
      ref.callee_id == null ||
      ref.callee_id === ref.caller_id ||
      !RESOLVED_METHOD_SET.has(ref.resolution_method) ||
      !symIds.has(ref.caller_id) ||
      !symIds.has(ref.callee_id)
    ) {
      continue;
    }
    edges.get(ref.caller_id)!.add(ref.callee_id);
  }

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
): Cluster[] {
  if (symbols.length === 0) return [];

  const symMap = new Map(symbols.map(s => [s.id, s]));
  const clusterMap = new Map<string, Cluster>();
  const symbolToCluster = new Map<number, string>();
  let clusterCounter = 0;

  // Step 1: Contract Lore's multi-symbol SCCs (split oversized ones stub-first)
  for (const scc of symbolSCCs) {
    const clusterSyms: SymbolInfo[] = [];
    for (const sid of scc) {
      const sym = symMap.get(sid);
      if (sym && !symbolToCluster.has(sym.id)) clusterSyms.push(sym);
    }
    if (clusterSyms.length <= 1) continue;

    const totalLines = computeClusterLines(clusterSyms);
    if (totalLines <= maxLines) {
      const clusterId = `c${clusterCounter++}`;
      for (const sym of clusterSyms) symbolToCluster.set(sym.id, clusterId);
      clusterMap.set(clusterId, {
        id: clusterId,
        symbols: clusterSyms,
        totalLines,
        dependencies: new Set(),
      });
    } else {
      const subClusters = splitOversizedSCC(
        clusterSyms,
        edges,
        maxLines,
        clusterCounter,
        linesPerStub,
      );
      for (const sub of subClusters) {
        clusterMap.set(sub.id, sub);
        for (const sym of sub.symbols) {
          symbolToCluster.set(sym.id, sub.id);
        }
      }
      clusterCounter += subClusters.length;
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

  // Step 2: Same-file consolidation (preserves file & compilation-unit boundaries)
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
  };

  consolidateSameFileClusters(clusterMap, clusterFileIds, mergeClusters, maxLines);

  // Step 2b: Same-directory micro-cluster folding (<= 20 lines) into a majority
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
      if (cluster.isStubs || computeLineSpan(cluster.symbols) > MICRO_TASK_LINES) continue;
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
      if (target.isStubs) continue;
      const sharesDir = target.symbols.some(s => myDirs.has(getFileDir(s.fileId)));
      if (sharesDir && computeLineSpan([...cluster.symbols, ...target.symbols]) <= maxLines) {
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
  // stub/sequential ordering created by splitOversizedSCC
  for (const cluster of clusterMap.values()) {
    const structuralDeps = new Set<string>();
    for (const dep of cluster.dependencies) {
      if (
        clusterMap.has(dep) &&
        cluster.sccGroup &&
        clusterMap.get(dep)?.sccGroup === cluster.sccGroup
      ) {
        structuralDeps.add(dep);
      }
    }
    cluster.dependencies.clear();
    for (const dep of structuralDeps) cluster.dependencies.add(dep);
  }
  for (const [fromSym, toSyms] of edges) {
    const fromCluster = symbolToCluster.get(fromSym);
    if (!fromCluster || !clusterMap.has(fromCluster)) continue;
    for (const toSym of toSyms) {
      const toCluster = symbolToCluster.get(toSym);
      if (toCluster && toCluster !== fromCluster && clusterMap.has(toCluster)) {
        clusterMap.get(fromCluster)?.dependencies.add(toCluster);
      }
    }
  }

  // Step 5: Split any oversized task-level SCCs that emerged from same-file packing
  const finalIds = [...clusterMap.keys()];
  const finalAdj = new Map<string, string[]>();
  for (const c of clusterMap.values()) {
    finalAdj.set(c.id, [...c.dependencies]);
  }
  const taskLevelSCCs = findSCCs(finalIds, finalAdj);

  splitTaskLevelSCCs(
    clusterMap,
    symbolToCluster,
    edges,
    taskLevelSCCs,
    maxLines,
    clusterCounter,
    linesPerStub,
  );

  return [...clusterMap.values()];
}
