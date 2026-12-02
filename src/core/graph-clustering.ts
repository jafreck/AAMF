/**
 * Call-graph clustering engine: SCC contraction, greedy merging, affinity
 * folding, and graph algorithm primitives (Tarjan SCC, union-find CC).
 *
 * @module core/graph-clustering
 */

import {
  computeClusterLines,
  computeLineSpan,
  consolidateSameFileClusters,
  splitOversizedClusters,
  splitOversizedSCC,
  splitTaskLevelSCCs,
  type CallRefRow,
  type Cluster,
  type SymbolInfo,
  type TypeRefRow,
} from './scc-splitter.js';

/** Low-confidence resolution methods to exclude from the call graph. */
const LOW_CONFIDENCE_METHODS = new Set(['name_ambiguous', 'unresolved']);

/**
 * Convert Lore's `ResolvedEdge[]` to the internal `CallRefRow[]` format,
 * filtering out low-confidence resolution methods.
 */
export function convertResolvedEdges(edges: Array<{
  caller_id: number; caller_file_id: number;
  callee_id: number | null; callee_name: string;
  callee_file_id: number | null;
  resolution_method: string;
}>): CallRefRow[] {
  return edges
    .filter(e => !LOW_CONFIDENCE_METHODS.has(e.resolution_method))
    .map(e => ({
      callerSymbolId: e.caller_id,
      callerFileId: e.caller_file_id,
      callerStartLine: 0,
      callerEndLine: 0,
      calleeName: e.callee_name,
      calleeId: e.callee_id,
      calleeFileId: e.callee_file_id,
    }));
}

export function convertTypeRefs(
  edges: Array<{
    symbol_id: number | null;
    symbol_file_id: number | null;
    symbol_file_path: string | null;
    type_id: number | null;
    type_name: string;
    ref_line: number;
    resolution_method: string;
  }>,
  filePathToId: Map<string, number>,
): TypeRefRow[] {
  const rows: TypeRefRow[] = [];
  for (const edge of edges) {
    const fileId = edge.symbol_file_id
      ?? (edge.symbol_file_path ? filePathToId.get(edge.symbol_file_path) : undefined);
    if (fileId == null) continue;
    rows.push({
      fileId,
      symbolId: edge.symbol_id,
      typeId: edge.type_id,
      typeName: edge.type_name,
      refLine: edge.ref_line,
      resolutionMethod: edge.resolution_method,
    });
  }
  return rows;
}

// ─── Graph Algorithms ────────────────────────────────────────────────────────

export function findSCCs(
  nodeIds: string[],
  adjacency: Map<string, string[]>,
): string[][] {
  let index = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const result: string[][] = [];

  function strongconnect(v: string): void {
    indices.set(v, index);
    lowlinks.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of (adjacency.get(v) ?? [])) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlinks.set(v, Math.min(lowlinks.get(v)!, lowlinks.get(w)!));
      } else if (onStack.has(w)) {
        lowlinks.set(v, Math.min(lowlinks.get(v)!, indices.get(w)!));
      }
    }
    if (lowlinks.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string;
      do { w = stack.pop()!; onStack.delete(w); scc.push(w); } while (w !== v);
      if (scc.length > 1) result.push(scc);
    }
  }

  for (const id of nodeIds) { if (!indices.has(id)) strongconnect(id); }
  return result;
}

export function findConnectedComponents(
  nodes: string[],
  adjacency: Map<string, Set<string>>,
): string[][] {
  const parent = new Map<string, string>();
  const rank = new Map<string, number>();
  function find(x: string): string {
    if (parent.get(x) !== x) parent.set(x, find(parent.get(x)!));
    return parent.get(x)!;
  }
  function union(a: string, b: string): void {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    const rka = rank.get(ra) ?? 0, rkb = rank.get(rb) ?? 0;
    if (rka < rkb) parent.set(ra, rb);
    else if (rka > rkb) parent.set(rb, ra);
    else { parent.set(rb, ra); rank.set(ra, rka + 1); }
  }
  for (const n of nodes) { parent.set(n, n); rank.set(n, 0); }
  for (const [node, neighbors] of adjacency) { for (const nb of neighbors) union(node, nb); }
  const groups = new Map<string, string[]>();
  for (const n of nodes) { const root = find(n); const list = groups.get(root) ?? []; list.push(n); groups.set(root, list); }
  return [...groups.values()].filter(g => g.length > 0);
}

// ─── Clustering Engine ──────────────────────────────────────────────────────

/**
 * Cluster symbols using call-graph analysis:
 *   1. Build directed symbol-level adjacency from symbol_refs + type_refs
 *   2. Contract SCCs — mutually-dependent symbols must share a cluster
 *   3. Greedy merge — repeatedly merge the pair with the highest edge
 *      weight, as long as the merged size doesn't exceed maxLines
 *   4. Hierarchical affinity folding for undersized clusters
 *   5. Split oversized clusters / single-symbol line ranges
 *   6. Split task-level SCCs that emerged from merging
 */
export function clusterSymbols(
  symbols: SymbolInfo[],
  callRefs: CallRefRow[],
  typeRefs: TypeRefRow[],
  maxLines: number,
  fileIdToPath?: Map<number, string>,
  linesPerStub: number = 4,
): Cluster[] {
  if (symbols.length === 0) return [];

  // Build symbol name → symbol IDs map (for resolving callee names)
  const nameToIds = new Map<string, number[]>();
  for (const sym of symbols) {
    const list = nameToIds.get(sym.name) ?? [];
    list.push(sym.id);
    nameToIds.set(sym.name, list);
  }

  const symMap = new Map(symbols.map(s => [s.id, s]));

  // Build directed edges: symId → Set<symId>
  const edges = new Map<number, Set<number>>();
  const ensureEdges = (id: number) => {
    if (!edges.has(id)) edges.set(id, new Set());
  };
  for (const sym of symbols) ensureEdges(sym.id);

  // Add call edges — use Lore's pre-resolved callee_id when available.
  // Falls back to name-based matching only for unresolved edges.
  for (const ref of callRefs) {
    if (!symMap.has(ref.callerSymbolId)) continue;

    if (ref.calleeId != null && symMap.has(ref.calleeId)) {
      if (ref.calleeId !== ref.callerSymbolId) {
        ensureEdges(ref.callerSymbolId);
        edges.get(ref.callerSymbolId)!.add(ref.calleeId);
      }
    } else {
      const calleeIds = nameToIds.get(ref.calleeName) ?? [];
      const callerFileId = ref.callerFileId;
      const localCallees = calleeIds.filter(id => symMap.get(id)?.fileId === callerFileId);
      const resolvedIds = localCallees.length > 0
        ? localCallees
        : calleeIds.length === 1 ? calleeIds : [];
      for (const calleeId of resolvedIds) {
        if (calleeId !== ref.callerSymbolId && symMap.has(calleeId)) {
          ensureEdges(ref.callerSymbolId);
          edges.get(ref.callerSymbolId)!.add(calleeId);
        }
      }
    }
  }

  // Add type edges (file_id + ref_line → containing symbol → type definer)
  const symbolsByFile = new Map<number, SymbolInfo[]>();
  for (const sym of symbols) {
    const list = symbolsByFile.get(sym.fileId) ?? [];
    list.push(sym);
    symbolsByFile.set(sym.fileId, list);
  }

  for (const ref of typeRefs) {
    let userSymId: number | undefined;
    if (ref.symbolId != null && symMap.has(ref.symbolId)) {
      userSymId = ref.symbolId;
    } else {
      const fileSym = symbolsByFile.get(ref.fileId);
      if (fileSym) {
        for (const s of fileSym) {
          if (ref.refLine >= s.startLine && ref.refLine <= s.endLine) {
            userSymId = s.id;
            break;
          }
        }
      }
    }
    if (userSymId == null) continue;

    if (
      ref.typeId != null &&
      !LOW_CONFIDENCE_METHODS.has(ref.resolutionMethod ?? '') &&
      symMap.has(ref.typeId)
    ) {
      if (ref.typeId !== userSymId) {
        ensureEdges(userSymId);
        edges.get(userSymId)!.add(ref.typeId);
      }
      continue;
    }

    const definerIds = nameToIds.get(ref.typeName) ?? [];
    const userFileId = symMap.get(userSymId)?.fileId;
    const localDefiners = definerIds.filter(id => symMap.get(id)?.fileId === userFileId);
    const resolvedDefiners = localDefiners.length > 0
      ? localDefiners
      : definerIds.length === 1 ? definerIds : [];
    for (const defId of resolvedDefiners) {
      if (defId !== userSymId && symMap.has(defId)) {
        ensureEdges(userSymId);
        edges.get(userSymId)!.add(defId);
      }
    }
  }

  // Step 1: Find SCCs using Tarjan's on the symbol graph
  const symIds = symbols.map(s => s.id.toString());
  const symAdj = new Map<string, string[]>();
  for (const [from, tos] of edges) {
    symAdj.set(from.toString(), [...tos].map(t => t.toString()));
  }
  for (const sym of symbols) {
    if (!symAdj.has(sym.id.toString())) symAdj.set(sym.id.toString(), []);
  }
  const symbolSCCs = findSCCs(symIds, symAdj);

  // Step 2: Build initial clusters — one per SCC, one per non-SCC symbol.
  //         Oversized SCCs (> maxLines) are split into a stubs cluster +
  //         sequential implementation chunks.
  const symbolToCluster = new Map<number, string>();
  const clusterMap = new Map<string, Cluster>();
  let clusterCounter = 0;

  for (const scc of symbolSCCs) {
    const clusterSyms: SymbolInfo[] = [];
    for (const sid of scc) {
      const sym = symMap.get(parseInt(sid));
      if (sym) clusterSyms.push(sym);
    }
    const totalLines = computeClusterLines(clusterSyms);

    if (totalLines <= maxLines || clusterSyms.length <= 1) {
      const clusterId = `c${clusterCounter++}`;
      for (const sym of clusterSyms) symbolToCluster.set(sym.id, clusterId);
      clusterMap.set(clusterId, {
        id: clusterId, symbols: clusterSyms, totalLines,
        dependencies: new Set(),
      });
    } else {
      const subClusters = splitOversizedSCC(
        clusterSyms, edges, maxLines, clusterCounter, linesPerStub,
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

  // Singleton clusters for non-SCC symbols
  for (const sym of symbols) {
    if (symbolToCluster.has(sym.id)) continue;
    const clusterId = `c${clusterCounter++}`;
    symbolToCluster.set(sym.id, clusterId);
    const lineCount = sym.endLine - sym.startLine + 1;
    clusterMap.set(clusterId, {
      id: clusterId, symbols: [sym], totalLines: lineCount,
      dependencies: new Set(),
    });
  }

  // Build inter-cluster edges with weights
  const interClusterEdges = new Map<string, Map<string, number>>();
  for (const [fromSym, toSyms] of edges) {
    const fromCluster = symbolToCluster.get(fromSym)!;
    for (const toSym of toSyms) {
      const toCluster = symbolToCluster.get(toSym)!;
      if (fromCluster === toCluster) continue;
      if (!interClusterEdges.has(fromCluster)) interClusterEdges.set(fromCluster, new Map());
      const fromMap = interClusterEdges.get(fromCluster)!;
      fromMap.set(toCluster, (fromMap.get(toCluster) ?? 0) + 1);
    }
  }

  // Helper: get the set of file IDs a cluster spans
  const clusterFileIds = (cluster: Cluster): Set<number> => {
    const s = new Set<number>();
    for (const sym of cluster.symbols) s.add(sym.fileId);
    return s;
  };

  // Helper: check if two clusters share at least one file
  const shareFile = (a: Cluster, b: Cluster): boolean => {
    const aFiles = clusterFileIds(a);
    for (const sym of b.symbols) {
      if (aFiles.has(sym.fileId)) return true;
    }
    return false;
  };

  // Merge function shared across passes
  const mergeClusters = (keepId: string, mergeId: string) => {
    const keepCluster = clusterMap.get(keepId)!;
    const mergeCluster = clusterMap.get(mergeId)!;

    keepCluster.symbols.push(...mergeCluster.symbols);
    keepCluster.totalLines = computeClusterLines(keepCluster.symbols);

    for (const sym of mergeCluster.symbols) {
      symbolToCluster.set(sym.id, keepId);
    }

    // Rewire edges
    const mergedTargets = interClusterEdges.get(mergeId);
    if (mergedTargets) {
      for (const [target, w] of mergedTargets) {
        if (target === keepId) continue;
        if (!interClusterEdges.has(keepId)) interClusterEdges.set(keepId, new Map());
        const keepTargets = interClusterEdges.get(keepId)!;
        keepTargets.set(target, (keepTargets.get(target) ?? 0) + w);
      }
    }
    for (const [from, targets] of interClusterEdges) {
      if (from === mergeId) continue;
      const w = targets.get(mergeId);
      if (w != null) {
        targets.delete(mergeId);
        if (from !== keepId) {
          targets.set(keepId, (targets.get(keepId) ?? 0) + w);
        }
      }
    }
    interClusterEdges.get(keepId)?.delete(keepId);
    interClusterEdges.delete(mergeId);
    clusterMap.delete(mergeId);
  };

  // Step 3 — Pass A: same-file merging (≥1 edge, any direction)
  let changed = true;
  while (changed) {
    changed = false;
    let bestPair: [string, string] | undefined;
    let bestWeight = 0;

    for (const [from, targets] of interClusterEdges) {
      for (const [to, weight] of targets) {
        if (!clusterMap.has(from) || !clusterMap.has(to)) continue;
        const fromCluster = clusterMap.get(from)!;
        const toCluster = clusterMap.get(to)!;

        if (!shareFile(fromCluster, toCluster)) continue;

        const mergedSpan = computeLineSpan([...fromCluster.symbols, ...toCluster.symbols]);
        if (mergedSpan > maxLines) continue;

        const reverseWeight = interClusterEdges.get(to)?.get(from) ?? 0;
        const totalWeight = weight + reverseWeight;
        if (totalWeight > bestWeight) {
          bestWeight = totalWeight;
          bestPair = [from, to];
        }
      }
    }

    if (!bestPair || bestWeight < 1) break;
    mergeClusters(bestPair[0], bestPair[1]);
    changed = true;
  }

  // Pass A2: unconditional same-file consolidation
  consolidateSameFileClusters(clusterMap, clusterFileIds, mergeClusters, maxLines);

  // Helper: get the parent directory of a file by its ID
  const getFileDir = (fid: number): string => {
    const path = fileIdToPath?.get(fid) ?? fid.toString();
    const lastSlash = path.lastIndexOf('/');
    return lastSlash >= 0 ? path.substring(0, lastSlash) : '.';
  };

  // Step 4: Hierarchical affinity folding for undersized clusters.
  const MIN_LINES_PER_TASK = 50;

  changed = true;
  while (changed) {
    changed = false;
    for (const [cid, cluster] of clusterMap) {
      if (cluster.isStubs) continue;
      if (computeLineSpan(cluster.symbols) >= MIN_LINES_PER_TASK) continue;

      let bestNeighbor: string | undefined;

      // ── Tier 1: file affinity ──────────────────────────────────────────
      {
        let bestFileOverlap = 0;
        let bestEdgeWeight = 0;
        const myFiles = clusterFileIds(cluster);

        for (const [otherId, otherCluster] of clusterMap) {
          if (otherId === cid || otherCluster.isStubs) continue;
          if (computeLineSpan([...cluster.symbols, ...otherCluster.symbols]) > maxLines) continue;

          let overlap = 0;
          for (const sym of otherCluster.symbols) {
            if (myFiles.has(sym.fileId)) { overlap++; break; }
          }
          if (overlap === 0) continue;

          const edgeWeight =
            (interClusterEdges.get(cid)?.get(otherId) ?? 0) +
            (interClusterEdges.get(otherId)?.get(cid) ?? 0);

          if (overlap > bestFileOverlap || (overlap === bestFileOverlap && edgeWeight > bestEdgeWeight)) {
            bestFileOverlap = overlap;
            bestEdgeWeight = edgeWeight;
            bestNeighbor = otherId;
          }
        }
      }

      // ── Tier 2: dependency affinity (same-file only) ───────────────────
      if (!bestNeighbor) {
        let bestEdgeCount = 0;
        const outbound = interClusterEdges.get(cid);
        const myFiles = clusterFileIds(cluster);

        if (outbound) {
          for (const [target, w] of outbound) {
            if (!clusterMap.has(target)) continue;
            const targetCluster = clusterMap.get(target)!;
            if (targetCluster.isStubs) continue;
            let sharesFile = false;
            for (const sym of targetCluster.symbols) {
              if (myFiles.has(sym.fileId)) { sharesFile = true; break; }
            }
            if (!sharesFile) continue;
            if (computeLineSpan([...cluster.symbols, ...targetCluster.symbols]) > maxLines) continue;
            const reverseW = interClusterEdges.get(target)?.get(cid) ?? 0;
            if (w + reverseW > bestEdgeCount) {
              bestEdgeCount = w + reverseW;
              bestNeighbor = target;
            }
          }
        }

        for (const [from, targets] of interClusterEdges) {
          if (from === cid || !clusterMap.has(from)) continue;
          const fromCluster = clusterMap.get(from)!;
          if (fromCluster.isStubs) continue;
          let sharesFile = false;
          for (const sym of fromCluster.symbols) {
            if (myFiles.has(sym.fileId)) { sharesFile = true; break; }
          }
          if (!sharesFile) continue;
          const w = targets.get(cid);
          if (w == null) continue;
          if (computeLineSpan([...cluster.symbols, ...fromCluster.symbols]) > maxLines) continue;
          const reverseW = outbound?.get(from) ?? 0;
          if (w + reverseW > bestEdgeCount) {
            bestEdgeCount = w + reverseW;
            bestNeighbor = from;
          }
        }
      }

      // ── Tier 3: cross-file consumer affinity (micro-tasks only) ────────
      if (!bestNeighbor) {
        const MICRO_TASK_LINES = 20;
        const span = computeLineSpan(cluster.symbols);
        if (span <= MICRO_TASK_LINES) {
          const myDirs = new Set(cluster.symbols.map(s => getFileDir(s.fileId)));

          const consumers = new Map<string, number>();
          for (const [from, targets] of interClusterEdges) {
            if (from === cid || !clusterMap.has(from)) continue;
            const w = targets.get(cid);
            if (w != null && w > 0) {
              consumers.set(from, (consumers.get(from) ?? 0) + w);
            }
          }
          const outbound = interClusterEdges.get(cid);
          if (outbound) {
            for (const [target, w] of outbound) {
              if (!clusterMap.has(target)) continue;
              consumers.set(target, (consumers.get(target) ?? 0) + w);
            }
          }

          if (consumers.size > 0) {
            const totalEdges = [...consumers.values()].reduce((a, b) => a + b, 0);
            let bestConsumer: string | undefined;
            let bestConsumerEdges = 0;
            for (const [consumerId, edgeCount] of consumers) {
              if (edgeCount > bestConsumerEdges) {
                bestConsumerEdges = edgeCount;
                bestConsumer = consumerId;
              }
            }

            if (bestConsumer && bestConsumerEdges > totalEdges * 0.5) {
              const consumerCluster = clusterMap.get(bestConsumer)!;
              if (!consumerCluster.isStubs) {
                const consumerDirs = new Set(consumerCluster.symbols.map(s => getFileDir(s.fileId)));
                let sharesDir = false;
                for (const d of myDirs) {
                  if (consumerDirs.has(d)) { sharesDir = true; break; }
                }
                if (sharesDir &&
                    computeLineSpan([...cluster.symbols, ...consumerCluster.symbols]) <= maxLines) {
                  bestNeighbor = bestConsumer;
                }
              }
            }
          }
        }
      }

      if (bestNeighbor) {
        mergeClusters(bestNeighbor, cid);
        changed = true;
        break;
      }
    }
  }

  // Step 5: Split any oversized clusters that grew past maxLines during merging.
  clusterCounter = splitOversizedClusters(
    clusterMap, symbolToCluster, edges, maxLines, clusterCounter, linesPerStub,
  );

  // Compute final inter-cluster dependencies (directed)
  for (const cluster of clusterMap.values()) {
    cluster.dependencies.clear();
  }
  for (const [fromSym, toSyms] of edges) {
    const fromCluster = symbolToCluster.get(fromSym)!;
    for (const toSym of toSyms) {
      const toCluster = symbolToCluster.get(toSym)!;
      if (fromCluster !== toCluster) {
        clusterMap.get(fromCluster)?.dependencies.add(toCluster);
      }
    }
  }

  // Step 6: Split task-level SCCs that emerged from merging.
  const finalIds = [...clusterMap.keys()];
  const finalAdj = new Map<string, string[]>();
  for (const c of clusterMap.values()) {
    finalAdj.set(c.id, [...c.dependencies]);
  }
  const taskLevelSCCs = findSCCs(finalIds, finalAdj);

  splitTaskLevelSCCs(
    clusterMap, symbolToCluster, edges, taskLevelSCCs, maxLines, clusterCounter, linesPerStub,
  );

  return [...clusterMap.values()];
}
