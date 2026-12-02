/**
 * Oversized SCC/cluster splitting, line-range splitting, and file-level partitioning.
 *
 * @module core/scc-splitter
 */

export interface SymbolInfo {
  id: number;
  name: string;
  kind: string;
  fileId: number;
  startLine: number;
  endLine: number;
}

export interface Cluster {
  id: string;
  symbols: SymbolInfo[];
  totalLines: number;
  /** Cluster IDs this cluster depends on (outbound edges). */
  dependencies: Set<string>;
  /** True if this is a stubs-only cluster from SCC splitting. */
  isStubs?: boolean;
  /** If this cluster was split from an SCC, the SCC group identifier. */
  sccGroup?: string;
}

export interface CallRefRow {
  callerSymbolId: number;
  callerFileId: number;
  callerStartLine: number;
  callerEndLine: number;
  calleeName: string;
  calleeId: number | null;
  calleeFileId: number | null;
}

export interface TypeRefRow {
  fileId: number;
  symbolId: number | null;
  typeId: number | null;
  typeName: string;
  refLine: number;
  resolutionMethod?: string;
}

/** Estimated lines per stub signature by target language. */
export function estimateLinesPerStub(targetLanguage: string): number {
  switch (targetLanguage.toLowerCase()) {
    case 'c': return 3;
    case 'rust': return 5;
    case 'c++': case 'cpp': return 6;
    case 'csharp': case 'c#': return 5;
    case 'typescript': case 'ts': return 4;
    case 'java': return 4;
    case 'go': case 'golang': return 3;
    default: return 4;
  }
}

/**
 * Compute total lines for a cluster, accounting for overlapping symbol
 * ranges within the same file.
 */
export function computeClusterLines(symbols: SymbolInfo[]): number {
  if (symbols.length === 0) return 0;

  // Group by file, then compute non-overlapping line ranges
  const byFile = new Map<number, Array<{ start: number; end: number }>>();
  for (const s of symbols) {
    const list = byFile.get(s.fileId) ?? [];
    list.push({ start: s.startLine, end: s.endLine });
    byFile.set(s.fileId, list);
  }

  let total = 0;
  for (const ranges of byFile.values()) {
    ranges.sort((a, b) => a.start - b.start);
    let mergedStart = ranges[0]!.start;
    let mergedEnd = ranges[0]!.end;
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i]!.start <= mergedEnd + 1) {
        mergedEnd = Math.max(mergedEnd, ranges[i]!.end);
      } else {
        total += mergedEnd - mergedStart + 1;
        mergedStart = ranges[i]!.start;
        mergedEnd = ranges[i]!.end;
      }
    }
    total += mergedEnd - mergedStart + 1;
  }

  return total;
}

/**
 * Line span = max(endLine) - min(startLine) + 1 per file, summed.
 * Measures the actual source range the agent must read, including
 * inter-function gaps (comments, blank lines).
 */
export function computeLineSpan(syms: SymbolInfo[]): number {
  if (syms.length === 0) return 0;
  const byFile = new Map<number, { min: number; max: number }>();
  for (const s of syms) {
    const existing = byFile.get(s.fileId);
    if (existing) {
      existing.min = Math.min(existing.min, s.startLine);
      existing.max = Math.max(existing.max, s.endLine);
    } else {
      byFile.set(s.fileId, { min: s.startLine, max: s.endLine });
    }
  }
  let total = 0;
  for (const { min, max } of byFile.values()) total += max - min + 1;
  return total;
}

/**
 * Split an oversized SCC into a stubs cluster + sequential implementation
 * chunks.  The stubs cluster contains all symbols (placeholder — the agent
 * emits only signatures/type defs).  Each implementation chunk contains
 * ≤maxLines of symbol bodies, ordered by a greedy walk of the internal
 * acyclic edges.  Each chunk depends on the stubs cluster and on the
 * preceding chunk.
 */
export function splitOversizedSCC(
  symbols: SymbolInfo[],
  allEdges: Map<number, Set<number>>,
  maxLines: number,
  counterStart: number,
  linesPerStub: number = 4,
): Cluster[] {
  const sccSymIds = new Set(symbols.map(s => s.id));

  // Build SCC-internal acyclic edge subset: remove back-edges by DFS
  // to get a partial ordering we can use for chunking.
  const internalAdj = new Map<number, number[]>();
  for (const sym of symbols) internalAdj.set(sym.id, []);
  for (const sym of symbols) {
    const tos = allEdges.get(sym.id);
    if (!tos) continue;
    for (const to of tos) {
      if (sccSymIds.has(to) && to !== sym.id) {
        internalAdj.get(sym.id)!.push(to);
      }
    }
  }

  // DFS ordering — gives us a usable sequence even with cycles
  const visited = new Set<number>();
  const ordered: SymbolInfo[] = [];
  const symMap = new Map(symbols.map(s => [s.id, s]));

  function dfs(id: number): void {
    if (visited.has(id)) return;
    visited.add(id);
    for (const to of (internalAdj.get(id) ?? [])) {
      dfs(to);
    }
    ordered.push(symMap.get(id)!);
  }

  // Start from symbols with the most outbound edges (likely entry points)
  const sortedByOutDegree = [...symbols].sort((a, b) =>
    (internalAdj.get(b.id)?.length ?? 0) - (internalAdj.get(a.id)?.length ?? 0),
  );
  for (const sym of sortedByOutDegree) dfs(sym.id);
  ordered.reverse(); // DFS post-order reversed → approximate topo order

  // Stubs cluster — all symbols, but marked as stubs (small estimated size)
  const stubsId = `c${counterStart}`;
  const sccGroupId = `scc-${counterStart}`;
  // Estimate stub size using language-aware lines-per-stub factor
  const stubsLines = Math.max(symbols.length * linesPerStub, 50);
  const stubsCluster: Cluster = {
    id: stubsId,
    symbols: [...symbols], // all symbols — agent knows to emit stubs only
    totalLines: stubsLines,
    dependencies: new Set(),
    isStubs: true,
    sccGroup: sccGroupId,
  };

  // Chunk the ordered symbols into implementation sub-clusters
  const chunks: Cluster[] = [stubsCluster];
  let chunkIdx = 1;
  let currentSymbols: SymbolInfo[] = [];
  let currentLines = 0;

  for (const sym of ordered) {
    const symLines = sym.endLine - sym.startLine + 1;
    if (currentLines + symLines > maxLines && currentSymbols.length > 0) {
      const chunkId = `c${counterStart + chunkIdx}`;
      const chunk: Cluster = {
        id: chunkId,
        symbols: currentSymbols,
        totalLines: computeClusterLines(currentSymbols),
        dependencies: new Set([stubsId]),
        sccGroup: sccGroupId,
      };
      // Each chunk depends on the previous chunk for sequential ordering
      if (chunkIdx > 1) {
        chunk.dependencies.add(`c${counterStart + chunkIdx - 1}`);
      }
      chunks.push(chunk);
      chunkIdx++;
      currentSymbols = [];
      currentLines = 0;
    }
    currentSymbols.push(sym);
    currentLines += symLines;
  }

  // Flush remaining
  if (currentSymbols.length > 0) {
    const chunkId = `c${counterStart + chunkIdx}`;
    const chunk: Cluster = {
      id: chunkId,
      symbols: currentSymbols,
      totalLines: computeClusterLines(currentSymbols),
      dependencies: new Set([stubsId]),
      sccGroup: sccGroupId,
    };
    if (chunkIdx > 1) {
      chunk.dependencies.add(`c${counterStart + chunkIdx - 1}`);
    }
    chunks.push(chunk);
  }

  return chunks;
}

/**
 * Pass A2: unconditional same-file consolidation.
 *
 * Groups single-file clusters by file, sorts by start line, and greedily
 * packs consecutive clusters until `maxLines` is reached.
 */
export function consolidateSameFileClusters(
  clusterMap: Map<string, Cluster>,
  clusterFileIds: (cluster: Cluster) => Set<number>,
  mergeClusters: (keepId: string, mergeId: string) => void,
  maxLines: number,
): void {
  const fileToClusters = new Map<number, string[]>();
  for (const [cid, cluster] of clusterMap) {
    const fileIds = clusterFileIds(cluster);
    if (fileIds.size !== 1) continue; // skip multi-file clusters
    const fid = [...fileIds][0]!;
    const list = fileToClusters.get(fid) ?? [];
    list.push(cid);
    fileToClusters.set(fid, list);
  }

  for (const [_fid, cids] of fileToClusters) {
    if (cids.length <= 1) continue;

    // Sort by start line so adjacent functions get packed together
    cids.sort((a, b) => {
      const aMin = Math.min(...clusterMap.get(a)!.symbols.map(s => s.startLine));
      const bMin = Math.min(...clusterMap.get(b)!.symbols.map(s => s.startLine));
      return aMin - bMin;
    });

    // Greedy packing: merge consecutive clusters until maxLines
    let anchor = cids[0]!;
    for (let i = 1; i < cids.length; i++) {
      const next = cids[i]!;
      if (!clusterMap.has(anchor) || !clusterMap.has(next)) {
        if (clusterMap.has(next)) anchor = next;
        continue;
      }
      const anchorCluster = clusterMap.get(anchor)!;
      const nextCluster = clusterMap.get(next)!;
      const mergedSpan = computeLineSpan([...anchorCluster.symbols, ...nextCluster.symbols]);
      if (mergedSpan <= maxLines) {
        mergeClusters(anchor, next);
      } else {
        // Start a new group
        anchor = next;
      }
    }
  }
}

/**
 * Split any oversized clusters that grew past `maxLines` during merging,
 * including line-range splitting for single oversized symbols.
 */
export function splitOversizedClusters(
  clusterMap: Map<string, Cluster>,
  symbolToCluster: Map<number, string>,
  edges: Map<number, Set<number>>,
  maxLines: number,
  clusterCounter: number,
  linesPerStub: number,
): number {
  let nextCounter = clusterCounter;
  const oversizedIds = [...clusterMap.entries()]
    .filter(([, c]) => computeLineSpan(c.symbols) > maxLines)
    .map(([id]) => id);

  for (const oversizedId of oversizedIds) {
    const cluster = clusterMap.get(oversizedId);
    if (!cluster) continue;

    // Single-symbol clusters can't be split by symbol — split by line range instead
    if (cluster.symbols.length <= 1 && cluster.symbols.length > 0) {
      const sym = cluster.symbols[0]!;
      const totalSpan = sym.endLine - sym.startLine + 1;
      if (totalSpan <= maxLines) continue; // actual lines fit, span was inflated
      const numChunks = Math.ceil(totalSpan / maxLines);
      const linesPerChunk = Math.ceil(totalSpan / numChunks);

      clusterMap.delete(oversizedId);
      let prevChunkId: string | undefined;

      for (let i = 0; i < numChunks; i++) {
        const chunkStart = sym.startLine + i * linesPerChunk;
        const chunkEnd = Math.min(sym.startLine + (i + 1) * linesPerChunk - 1, sym.endLine);
        const chunkId = `c${nextCounter++}`;
        const chunkSym: SymbolInfo = {
          ...sym,
          startLine: chunkStart,
          endLine: chunkEnd,
        };
        const deps = new Set<string>();
        if (i === 0) {
          // First chunk inherits original external deps
          for (const dep of cluster.dependencies) deps.add(dep);
        }
        if (prevChunkId) deps.add(prevChunkId);
        const chunk: Cluster = {
          id: chunkId,
          symbols: [chunkSym],
          totalLines: chunkEnd - chunkStart + 1,
          dependencies: deps,
        };
        clusterMap.set(chunkId, chunk);
        symbolToCluster.set(sym.id, chunkId); // last chunk "owns" the symbol
        prevChunkId = chunkId;
      }
      continue;
    }

    const subClusters = splitOversizedSCC(
      cluster.symbols, edges, maxLines, nextCounter, linesPerStub,
    );
    // Remove the oversized cluster
    clusterMap.delete(oversizedId);

    // Add the sub-clusters
    for (const sub of subClusters) {
      // Preserve any external dependencies the oversized cluster had
      for (const dep of cluster.dependencies) {
        if (!sub.dependencies.has(dep)) sub.dependencies.add(dep);
      }
      clusterMap.set(sub.id, sub);
      for (const sym of sub.symbols) {
        symbolToCluster.set(sym.id, sub.id);
      }
    }
    nextCounter += subClusters.length;
  }

  return nextCounter;
}

/**
 * Split task-level SCCs that emerged from merging into stubs + sequential chunks,
 * then recompute final inter-cluster dependencies while preserving structural SCC edges.
 */
export function splitTaskLevelSCCs(
  clusterMap: Map<string, Cluster>,
  symbolToCluster: Map<number, string>,
  edges: Map<number, Set<number>>,
  taskLevelSCCs: string[][],
  maxLines: number,
  clusterCounter: number,
  linesPerStub: number,
): number {
  let nextCounter = clusterCounter;

  for (const scc of taskLevelSCCs) {
    const sccSet = new Set(scc);
    // Collect all symbols across the SCC
    const sccSymbols: SymbolInfo[] = [];
    for (const cid of scc) {
      const c = clusterMap.get(cid);
      if (c) sccSymbols.push(...c.symbols);
    }
    const sccLines = computeClusterLines(sccSymbols);

    // Only split if the SCC is large enough to warrant it
    if (sccLines <= maxLines && scc.length <= 10) continue;

    // Collect external dependencies (deps pointing outside the SCC)
    const externalDeps = new Set<string>();
    for (const cid of scc) {
      const c = clusterMap.get(cid)!;
      for (const dep of c.dependencies) {
        if (!sccSet.has(dep)) externalDeps.add(dep);
      }
    }

    // Remove all SCC member clusters
    for (const cid of scc) {
      clusterMap.delete(cid);
    }

    // Re-split into stubs + sequential chunks
    const subClusters = splitOversizedSCC(sccSymbols, edges, maxLines, nextCounter, linesPerStub);
    for (const sub of subClusters) {
      for (const dep of externalDeps) sub.dependencies.add(dep);
      clusterMap.set(sub.id, sub);
      for (const sym of sub.symbols) {
        symbolToCluster.set(sym.id, sub.id);
      }
    }
    nextCounter += subClusters.length;
  }

  // Recompute final inter-cluster dependencies after SCC splitting
  if (taskLevelSCCs.length > 0) {
    for (const cluster of clusterMap.values()) {
      // Preserve stubs/sequential deps from splitOversizedSCC, only
      // clear non-structural deps and re-derive from symbol edges.
      const structuralDeps = new Set<string>();
      for (const dep of cluster.dependencies) {
        // Keep deps to stubs clusters and sequential chain deps
        if (cluster.sccGroup && clusterMap.get(dep)?.sccGroup === cluster.sccGroup) {
          structuralDeps.add(dep);
        }
      }
      cluster.dependencies.clear();
      for (const dep of structuralDeps) cluster.dependencies.add(dep);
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
  }

  return nextCounter;
}
