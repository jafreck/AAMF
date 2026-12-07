/**
 * Oversized SCC/cluster splitting, line-range splitting, and file-level partitioning.
 *
 * Keeps AAMF's migration-specific execution heuristics (target-language stub
 * sizing, contiguous agent read-span budgeting, single-symbol line-range
 * chunking, and stub-first SCC splitting) cleanly separated from Lore's
 * general-purpose structural graph analysis.
 *
 * @module core/scc-splitter
 */

import { computeNonOverlappingLines, findStronglyConnectedComponents } from '@jafreck/lore';
import { resolveLanguageMetadata } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';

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

/**
 * Metadata for an oversized SCC broken by peeling a small feedback vertex set.
 * Edges from members of the original SCC to a peeled vertex target its stub
 * cluster, while external callers outside the original SCC depend on its final
 * implementation cluster.
 */
export interface FeedbackVertexSplit {
  /** All symbol IDs in the original SCC prior to peeling. */
  originalSccSymbolIds: ReadonlySet<number>;
  /** Peeled cycle-breaking symbol IDs. */
  peeledSymbolIds: ReadonlySet<number>;
  /** Map from each peeled symbol ID to its `[stubs]` cluster ID. */
  peeledStubBySymbolId: ReadonlyMap<number, string>;
}

/** Default multiplier allowing moderately large single symbols to stay intact without mid-function slicing. */
export const SINGLE_SYMBOL_SOFT_CAP_MULTIPLIER = 2;

/**
 * Default multiplier bounding raw bounding-box span during same-file packing
 * so non-contiguous/interleaved symbol clusters stay cohesive without forcing
 * an agent to scan across an excessively wide source gap.
 */
export const SAME_FILE_RAW_SPAN_MULTIPLIER = 3;

const FVS_MIN_SCC_SYMBOLS = 20;
const FVS_MIN_SCC_FILES = 3;
const FVS_MAX_PEEL_COUNT = 3;
const FVS_SHATTER_RATIO = 0.5;
const FVS_LOW_CALLER_THRESHOLD = 3;
const FVS_CANDIDATE_WINDOW = 20;

/** Estimated lines per stub signature by target language (via Language Pack registry). */
export function estimateLinesPerStub(
  targetLanguage: string,
  customPacks?: LanguagePackOverrides,
): number {
  return resolveLanguageMetadata(targetLanguage, customPacks).estimatedLinesPerStub;
}

/**
 * Compute total lines for a cluster, accounting for overlapping symbol
 * ranges within the same file via Lore's `computeNonOverlappingLines`.
 */
export function computeClusterLines(symbols: SymbolInfo[]): number {
  return computeNonOverlappingLines(symbols);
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

  // DFS post-order — pushes dependencies (callees) before callers so chunks
  // are ordered bottom-up for migration even when internal cycles exist.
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
    (internalAdj.get(b.id)?.length ?? 0) - (internalAdj.get(a.id)?.length ?? 0) || a.id - b.id,
  );
  for (const sym of sortedByOutDegree) dfs(sym.id);

  // Chunk stubs so no single [stubs] cluster exceeds maxLines even on large SCCs.
  const sccGroupId = `scc-${counterStart}`;
  const effectiveLinesPerStub = Math.max(1, linesPerStub);
  const maxSymbolsPerStubChunk = Math.max(1, Math.floor(maxLines / effectiveLinesPerStub));
  const minStubLines = Math.min(50, maxLines);

  const chunks: Cluster[] = [];
  let nextIdx = 0;
  let lastStubId = `c${counterStart}`;

  for (let start = 0; start < ordered.length; start += maxSymbolsPerStubChunk) {
    const stubSyms = ordered.slice(start, start + maxSymbolsPerStubChunk);
    const stubId = `c${counterStart + nextIdx}`;
    const stubsLines = Math.min(
      maxLines,
      Math.max(stubSyms.length * effectiveLinesPerStub, minStubLines),
    );
    const deps = new Set<string>();
    if (nextIdx > 0) {
      deps.add(lastStubId);
    }
    chunks.push({
      id: stubId,
      symbols: stubSyms,
      totalLines: stubsLines,
      dependencies: deps,
      isStubs: true,
      sccGroup: sccGroupId,
    });
    lastStubId = stubId;
    nextIdx++;
  }

  // Chunk the ordered symbols into implementation sub-clusters
  let prevImplId: string | undefined;
  let currentSymbols: SymbolInfo[] = [];
  let currentLines = 0;

  const flushChunk = (): void => {
    if (currentSymbols.length === 0) return;
    const chunkId = `c${counterStart + nextIdx}`;
    const chunk: Cluster = {
      id: chunkId,
      symbols: currentSymbols,
      totalLines: computeClusterLines(currentSymbols),
      dependencies: new Set([lastStubId]),
      sccGroup: sccGroupId,
    };
    // Each chunk depends on the previous chunk for sequential ordering
    if (prevImplId) {
      chunk.dependencies.add(prevImplId);
    }
    chunks.push(chunk);
    prevImplId = chunkId;
    nextIdx++;
    currentSymbols = [];
    currentLines = 0;
  };

  for (const sym of ordered) {
    const symLines = sym.endLine - sym.startLine + 1;
    if (currentLines + symLines > maxLines && currentSymbols.length > 0) {
      flushChunk();
    }
    currentSymbols.push(sym);
    currentLines += symLines;
  }

  flushChunk();
  return chunks;
}

/**
 * Conservatively peel a tiny feedback vertex set (at most 1–3 hub vertices)
 * from a large oversized SCC when removing a single bottleneck vertex shatters
 * the largest residual SCC by at least 50% (e.g., a global lazy-init or
 * built-in registration dispatcher bridging otherwise independent subsystems).
 *
 * Prefers low-caller-count hubs (`globalInDegree <= 3`) so intermediate-epoch
 * tests across unrelated subsystems are unlikely to hit a peeled stub at runtime.
 * Returns `peeled: []` for genuine tightly-meshed SCCs so callers fall back to
 * full `splitOversizedSCC`.
 */
export function peelOversizedSccFeedbackVertices(
  symbols: readonly SymbolInfo[],
  allEdges: ReadonlyMap<number, ReadonlySet<number>>,
  maxLines: number,
): { peeled: SymbolInfo[]; residualSCCs: SymbolInfo[][] } {
  const initialFileCount = new Set(symbols.map(s => s.fileId)).size;
  if (
    symbols.length < FVS_MIN_SCC_SYMBOLS
    || initialFileCount < FVS_MIN_SCC_FILES
    || computeClusterLines([...symbols]) <= maxLines
  ) {
    return { peeled: [], residualSCCs: [] };
  }

  const symById = new Map<number, SymbolInfo>(symbols.map(s => [s.id, s]));
  const remaining = new Set<number>(symbols.map(s => s.id));

  // Count total inbound callers across the whole codebase so we strongly prefer
  // peeling narrow dispatch hubs over widely called utility functions.
  const globalInDegree = new Map<number, number>();
  for (const id of remaining) globalInDegree.set(id, 0);
  for (const [fromSym, toSyms] of allEdges) {
    for (const toSym of toSyms) {
      if (toSym !== fromSym && globalInDegree.has(toSym)) {
        globalInDegree.set(toSym, globalInDegree.get(toSym)! + 1);
      }
    }
  }

  const inducedAdj = (nodeSet: ReadonlySet<number>): Map<number, number[]> => {
    const adj = new Map<number, number[]>();
    for (const id of nodeSet) {
      const tos = allEdges.get(id);
      if (!tos || tos.size === 0) {
        adj.set(id, []);
        continue;
      }
      const nexts: number[] = [];
      for (const to of tos) {
        if (to !== id && nodeSet.has(to)) nexts.push(to);
      }
      adj.set(id, nexts);
    }
    return adj;
  };

  const peeledIds: number[] = [];

  for (let round = 0; round < FVS_MAX_PEEL_COUNT; round++) {
    const remAdj = inducedAdj(remaining);
    const curSCCs = findStronglyConnectedComponents([...remaining], remAdj)
      .sort((a, b) => b.length - a.length);
    const largest = curSCCs[0];
    if (!largest || largest.length < FVS_MIN_SCC_SYMBOLS) break;
    const largestSyms = largest.map(id => symById.get(id)!);
    if (
      new Set(largestSyms.map(s => s.fileId)).size < FVS_MIN_SCC_FILES
      || computeClusterLines(largestSyms) <= maxLines
    ) {
      break;
    }

    const largestSet = new Set<number>(largest);
    const inDeg = new Map<number, number>();
    const outDeg = new Map<number, number>();
    for (const id of largest) {
      inDeg.set(id, 0);
      outDeg.set(id, 0);
    }
    for (const id of largest) {
      for (const to of remAdj.get(id) ?? []) {
        if (largestSet.has(to)) {
          outDeg.set(id, outDeg.get(id)! + 1);
          inDeg.set(to, inDeg.get(to)! + 1);
        }
      }
    }

    // Require a true hub/dispatcher vertex (`inDeg + outDeg >= 3`) rather than
    // a degree-2 chain vertex in a pure ring (where peeling only yields a linear chain).
    const activeNodes = largest.filter(id => {
      const i = inDeg.get(id) ?? 0;
      const o = outDeg.get(id) ?? 0;
      return i >= 1 && o >= 1 && i + o >= 3;
    });
    if (activeNodes.length === 0) break;

    const candidateSet = new Set<number>();
    const byProduct = [...activeNodes].sort(
      (a, b) =>
        (inDeg.get(b)! * outDeg.get(b)!) - (inDeg.get(a)! * outDeg.get(a)!) ||
        a - b,
    );
    for (const id of byProduct.slice(0, FVS_CANDIDATE_WINDOW)) candidateSet.add(id);

    const lowCallerDispatchers = activeNodes
      .filter(id => (inDeg.get(id) ?? 0) <= FVS_LOW_CALLER_THRESHOLD)
      .sort((a, b) => (outDeg.get(b)! - outDeg.get(a)!) || a - b);
    for (const id of lowCallerDispatchers.slice(0, FVS_CANDIDATE_WINDOW)) candidateSet.add(id);

    let bestCandidate: {
      id: number;
      lowCaller: boolean;
      maxResidualSize: number;
      globalIn: number;
    } | undefined;

    for (const cand of candidateSet) {
      const testNodes = largest.filter(id => id !== cand);
      const testSet = new Set<number>(testNodes);
      const testAdj = new Map<number, number[]>();
      for (const id of testNodes) {
        const filtered: number[] = [];
        for (const to of remAdj.get(id) ?? []) {
          if (testSet.has(to)) filtered.push(to);
        }
        testAdj.set(id, filtered);
      }
      const subSCCs = findStronglyConnectedComponents(testNodes, testAdj);
      const maxResidualSize = subSCCs.reduce((max, scc) => Math.max(max, scc.length), 1);
      if (maxResidualSize > largest.length * FVS_SHATTER_RATIO) continue;

      const globalIn = globalInDegree.get(cand) ?? 0;
      const lowCaller = globalIn <= FVS_LOW_CALLER_THRESHOLD;
      const better = !bestCandidate
        || (lowCaller && !bestCandidate.lowCaller)
        || (lowCaller === bestCandidate.lowCaller && maxResidualSize < bestCandidate.maxResidualSize)
        || (
          lowCaller === bestCandidate.lowCaller
          && maxResidualSize === bestCandidate.maxResidualSize
          && globalIn < bestCandidate.globalIn
        )
        || (
          lowCaller === bestCandidate.lowCaller
          && maxResidualSize === bestCandidate.maxResidualSize
          && globalIn === bestCandidate.globalIn
          && cand < bestCandidate.id
        );
      if (better) {
        bestCandidate = { id: cand, lowCaller, maxResidualSize, globalIn };
      }
    }

    if (!bestCandidate) break;
    peeledIds.push(bestCandidate.id);
    remaining.delete(bestCandidate.id);
  }

  if (peeledIds.length === 0) {
    return { peeled: [], residualSCCs: [] };
  }

  const finalAdj = inducedAdj(remaining);
  const residualSCCs = findStronglyConnectedComponents([...remaining], finalAdj)
    .map(scc => scc.map(id => symById.get(id)!));

  return {
    peeled: peeledIds.map(id => symById.get(id)!),
    residualSCCs,
  };
}

/**
 * Pass A2: fixed-point, cycle-aware same-file consolidation.
 *
 * Groups single-file clusters by file, sorts by start line, and packs
 * compatible clusters primarily by actual non-overlapping symbol lines
 * (`computeClusterLines <= maxLines`) with a generous soft raw-span guard
 * (`computeLineSpan <= maxRawSpan`, defaulting to `maxLines * SAME_FILE_RAW_SPAN_MULTIPLIER`).
 * Iterates open-group merges to a fixed point so out-of-order intra-file
 * declaration chains merge once intermediate symbols are absorbed, while
 * strictly preserving cycle safety (`!wouldCreateCycle`).
 */
export function consolidateSameFileClusters(
  clusterMap: Map<string, Cluster>,
  clusterFileIds: (cluster: Cluster) => Set<number>,
  mergeClusters: (keepId: string, mergeId: string) => void,
  maxLines: number,
  wouldCreateCycle?: (a: string, b: string) => boolean,
  maxRawSpan: number = maxLines * SAME_FILE_RAW_SPAN_MULTIPLIER,
): void {
  const fileToClusters = new Map<number, string[]>();
  for (const [cid, cluster] of clusterMap) {
    if (cluster.isStubs || cluster.sccGroup !== undefined) continue;
    const fileIds = clusterFileIds(cluster);
    if (fileIds.size !== 1) continue; // skip multi-file clusters
    const fid = [...fileIds][0]!;
    const list = fileToClusters.get(fid) ?? [];
    list.push(cid);
    fileToClusters.set(fid, list);
  }

  const canMerge = (anchorId: string, candidateId: string): boolean => {
    const anchorCluster = clusterMap.get(anchorId);
    const candidateCluster = clusterMap.get(candidateId);
    if (!anchorCluster || !candidateCluster) return false;
    const combinedSymbols = [...anchorCluster.symbols, ...candidateCluster.symbols];
    if (computeClusterLines(combinedSymbols) > maxLines) return false;
    if (computeLineSpan(combinedSymbols) > maxRawSpan) return false;
    if (wouldCreateCycle?.(anchorId, candidateId)) return false;
    return true;
  };

  for (const [_fid, cids] of fileToClusters) {
    if (cids.length <= 1) continue;

    // Sort by start line so adjacent functions get packed together
    cids.sort((a, b) => {
      const aMin = Math.min(...clusterMap.get(a)!.symbols.map(s => s.startLine));
      const bMin = Math.min(...clusterMap.get(b)!.symbols.map(s => s.startLine));
      return aMin - bMin || a.localeCompare(b);
    });

    // Pass 1: greedy packing against open groups in start-line order.
    const openGroups: string[] = [cids[0]!];
    for (let i = 1; i < cids.length; i++) {
      const next = cids[i]!;
      if (!clusterMap.has(next)) continue;

      let merged = false;
      for (let g = openGroups.length - 1; g >= 0; g--) {
        const anchor = openGroups[g]!;
        if (!canMerge(anchor, next)) continue;
        mergeClusters(anchor, next);
        merged = true;
        break;
      }

      if (!merged) {
        openGroups.push(next);
      }
    }

    // Pass 2+: fixed-point re-consolidation across open groups once
    // intermediate intra-file symbols have been absorbed into neighbors.
    let progress = true;
    while (progress && openGroups.length > 1) {
      progress = false;
      for (let j = 1; j < openGroups.length; j++) {
        const candidate = openGroups[j]!;
        if (!clusterMap.has(candidate)) {
          openGroups.splice(j, 1);
          j--;
          continue;
        }
        for (let g = j - 1; g >= 0; g--) {
          const anchor = openGroups[g]!;
          if (!canMerge(anchor, candidate)) continue;
          mergeClusters(anchor, candidate);
          openGroups.splice(j, 1);
          j--;
          progress = true;
          break;
        }
      }
    }
  }
}

/**
 * Split a single oversized symbol cluster into sequential line-range chunks.
 * Preserves any existing `sccGroup` (or creates a dedicated `line-split-*`
 * group) so dependency recomputation keeps the chunk chain intact, and rewires
 * any existing structural dependants of the original cluster to the final chunk.
 *
 * Moderately large single symbols up to `maxSingleSymbolLines` (defaulting to
 * `SINGLE_SYMBOL_SOFT_CAP_MULTIPLIER * maxLines`) remain intact to avoid
 * arbitrary mid-function slicing; truly gigantic symbols above the soft cap
 * split into sequential chunks of at most `maxLines`.
 */
function splitSingleSymbolByLineRange(
  oversizedId: string,
  cluster: Cluster,
  clusterMap: Map<string, Cluster>,
  symbolToCluster: Map<number, string>,
  maxLines: number,
  nextCounter: number,
  maxSingleSymbolLines: number = maxLines * SINGLE_SYMBOL_SOFT_CAP_MULTIPLIER,
): number {
  const sym = cluster.symbols[0]!;
  const totalSpan = sym.endLine - sym.startLine + 1;
  if (totalSpan <= maxSingleSymbolLines) return nextCounter;

  const numChunks = Math.ceil(totalSpan / maxLines);
  const linesPerChunk = Math.ceil(totalSpan / numChunks);
  const groupId = cluster.sccGroup ?? `line-split-${oversizedId}`;

  clusterMap.delete(oversizedId);
  let prevChunkId: string | undefined;
  let lastChunkId = oversizedId;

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
      // First chunk inherits original external / structural deps
      for (const dep of cluster.dependencies) deps.add(dep);
    }
    if (prevChunkId) deps.add(prevChunkId);
    const chunk: Cluster = {
      id: chunkId,
      symbols: [chunkSym],
      totalLines: chunkEnd - chunkStart + 1,
      dependencies: deps,
      sccGroup: groupId,
    };
    clusterMap.set(chunkId, chunk);
    symbolToCluster.set(sym.id, chunkId); // last chunk "owns" the symbol for inbound callers
    prevChunkId = chunkId;
    lastChunkId = chunkId;
  }

  for (const other of clusterMap.values()) {
    if (other.dependencies.has(oversizedId)) {
      other.dependencies.delete(oversizedId);
      other.dependencies.add(lastChunkId);
    }
  }

  return nextCounter;
}

/**
 * Recompute directed inter-cluster dependencies from symbol edges while:
 *  - preserving structural intra-group dependencies created by `splitOversizedSCC`,
 *    feedback-vertex peeling, and line-range splitting,
 *  - redirecting intra-SCC edges targeting feedback-vertex-peeled symbols to
 *    their `[stubs]` clusters while external callers depend on their final
 *    implementation clusters,
 *  - attaching external (non-SCC) dependencies of `[stubs]` symbols onto their
 *    stub clusters so stub signatures always compile after referenced external types,
 *  - attaching outbound external dependencies of line-range-split symbols to
 *    their first chunk (`chunk[0]`) while inbound callers depend on their last
 *    chunk (`symbolToCluster`), and
 *  - skipping intra-`sccGroup` symbol edges so split SCCs never re-inject cycles.
 */
export function recomputeInterClusterDependencies(
  clusterMap: Map<string, Cluster>,
  symbolToCluster: Map<number, string>,
  edges: Map<number, Set<number>>,
  fvsSplits?: readonly FeedbackVertexSplit[],
): void {
  for (const cluster of clusterMap.values()) {
    const structuralDeps = new Set<string>();
    for (const dep of cluster.dependencies) {
      if (
        dep !== cluster.id &&
        clusterMap.has(dep) &&
        cluster.sccGroup !== undefined &&
        clusterMap.get(dep)?.sccGroup === cluster.sccGroup
      ) {
        structuralDeps.add(dep);
      }
    }
    cluster.dependencies.clear();
    for (const dep of structuralDeps) cluster.dependencies.add(dep);
  }

  // Index feedback-vertex splits by peeled symbol ID and stub cluster ID.
  const peeledSymbolToSplits = new Map<number, FeedbackVertexSplit[]>();
  const fvsSplitByStubId = new Map<string, FeedbackVertexSplit>();
  if (fvsSplits && fvsSplits.length > 0) {
    for (const split of fvsSplits) {
      for (const peeledId of split.peeledSymbolIds) {
        const list = peeledSymbolToSplits.get(peeledId) ?? [];
        list.push(split);
        peeledSymbolToSplits.set(peeledId, list);
      }
      for (const stubId of split.peeledStubBySymbolId.values()) {
        fvsSplitByStubId.set(stubId, split);
      }
    }
  }

  const resolveTargetClusterId = (fromSym: number, toSym: number): string | undefined => {
    const splits = peeledSymbolToSplits.get(toSym);
    if (splits) {
      for (const split of splits) {
        if (split.originalSccSymbolIds.has(fromSym)) {
          const stubId = split.peeledStubBySymbolId.get(toSym);
          if (stubId && clusterMap.has(stubId)) {
            return stubId;
          }
        }
      }
    }
    return symbolToCluster.get(toSym);
  };

  // Map each symbol to its earliest-startLine non-stub cluster so line-range
  // split symbols attach external outbound dependencies to chunk 0.
  const symbolToOutboundCluster = new Map<number, { clusterId: string; startLine: number }>();
  const groupSymbolIds = new Map<string, Set<number>>();
  for (const [cid, cluster] of clusterMap) {
    if (cluster.sccGroup !== undefined) {
      let groupSet = groupSymbolIds.get(cluster.sccGroup);
      if (!groupSet) {
        groupSet = new Set();
        groupSymbolIds.set(cluster.sccGroup, groupSet);
      }
      for (const sym of cluster.symbols) groupSet.add(sym.id);
    }
    if (cluster.isStubs) continue;
    for (const sym of cluster.symbols) {
      const existing = symbolToOutboundCluster.get(sym.id);
      if (!existing || sym.startLine < existing.startLine) {
        symbolToOutboundCluster.set(sym.id, { clusterId: cid, startLine: sym.startLine });
      }
    }
  }

  for (const [fromSym, toSyms] of edges) {
    const fromClusterId = symbolToOutboundCluster.get(fromSym)?.clusterId ?? symbolToCluster.get(fromSym);
    if (!fromClusterId) continue;
    const fromCluster = clusterMap.get(fromClusterId);
    if (!fromCluster || fromCluster.isStubs) continue;

    for (const toSym of toSyms) {
      const toClusterId = resolveTargetClusterId(fromSym, toSym);
      if (!toClusterId || toClusterId === fromClusterId) continue;
      const toCluster = clusterMap.get(toClusterId);
      if (!toCluster) continue;

      if (fromCluster.sccGroup !== undefined && fromCluster.sccGroup === toCluster.sccGroup) {
        continue;
      }

      fromCluster.dependencies.add(toClusterId);
    }
  }

  // Attach external (non-SCC) dependencies of stubbed symbols onto their `[stubs]`
  // clusters so stub signatures never run ahead of the external types/definitions
  // they reference.
  for (const cluster of clusterMap.values()) {
    if (!cluster.isStubs) continue;
    const fvsSplit = fvsSplitByStubId.get(cluster.id);
    const excludedTargets = fvsSplit
      ? fvsSplit.originalSccSymbolIds
      : (cluster.sccGroup !== undefined ? groupSymbolIds.get(cluster.sccGroup) : undefined);

    for (const sym of cluster.symbols) {
      const toSyms = edges.get(sym.id);
      if (!toSyms) continue;
      for (const toSym of toSyms) {
        if (excludedTargets?.has(toSym)) continue;
        const toClusterId = resolveTargetClusterId(sym.id, toSym);
        if (!toClusterId || toClusterId === cluster.id) continue;
        const toCluster = clusterMap.get(toClusterId);
        if (!toCluster) continue;
        if (cluster.sccGroup !== undefined && cluster.sccGroup === toCluster.sccGroup) {
          continue;
        }
        cluster.dependencies.add(toClusterId);
      }
    }
  }
}

function registerSplitClusters(
  subClusters: readonly Cluster[],
  externalDeps: ReadonlySet<string>,
  clusterMap: Map<string, Cluster>,
  symbolToCluster: Map<number, string>,
): void {
  for (const sub of subClusters) {
    for (const dep of externalDeps) sub.dependencies.add(dep);
    clusterMap.set(sub.id, sub);
    if (!sub.isStubs) {
      for (const sym of sub.symbols) {
        symbolToCluster.set(sym.id, sub.id);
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
  maxSingleSymbolLines?: number,
): number {
  let nextCounter = clusterCounter;
  const oversizedIds = [...clusterMap.entries()]
    .filter(([, c]) => !c.isStubs && computeLineSpan(c.symbols) > maxLines)
    .map(([id]) => id);

  for (const oversizedId of oversizedIds) {
    const cluster = clusterMap.get(oversizedId);
    if (!cluster || cluster.isStubs) continue;

    // Single-symbol clusters can't be split by symbol — split by line range instead
    if (cluster.symbols.length === 1) {
      nextCounter = splitSingleSymbolByLineRange(
        oversizedId,
        cluster,
        clusterMap,
        symbolToCluster,
        maxLines,
        nextCounter,
        maxSingleSymbolLines,
      );
      continue;
    }

    if (cluster.symbols.length === 0) continue;
    // Skip clusters already split by splitOversizedSCC or whose actual symbol
    // lines already fit within maxLines (span inflated by non-contiguous lines).
    if (cluster.sccGroup !== undefined || computeClusterLines(cluster.symbols) <= maxLines) {
      continue;
    }

    const subClusters = splitOversizedSCC(
      cluster.symbols, edges, maxLines, nextCounter, linesPerStub,
    );
    clusterMap.delete(oversizedId);
    registerSplitClusters(subClusters, cluster.dependencies, clusterMap, symbolToCluster);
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
  maxSingleSymbolLines?: number,
  fvsSplits?: readonly FeedbackVertexSplit[],
): number {
  let nextCounter = clusterCounter;
  let didSplit = false;

  for (const scc of taskLevelSCCs) {
    const liveIds = scc.filter(cid => clusterMap.has(cid));
    if (liveIds.length <= 1) continue;

    // Expand to include any live clusters sharing an sccGroup with a member
    // so we never leave half-split SCC or line-split groups behind.
    const touchedGroups = new Set<string>();
    for (const cid of liveIds) {
      const g = clusterMap.get(cid)?.sccGroup;
      if (g !== undefined) touchedGroups.add(g);
    }

    const sccSet = new Set(liveIds);
    if (touchedGroups.size > 0) {
      for (const [cid, c] of clusterMap) {
        if (c.sccGroup !== undefined && touchedGroups.has(c.sccGroup)) {
          sccSet.add(cid);
        }
      }
    }

    // Collect unique symbols across the SCC, merging line ranges for any
    // previously line-range-split symbol so no lines are lost.
    const mergedSyms = new Map<number, SymbolInfo>();
    for (const cid of sccSet) {
      const c = clusterMap.get(cid);
      if (!c || c.isStubs) continue;
      for (const sym of c.symbols) {
        const existing = mergedSyms.get(sym.id);
        if (existing) {
          existing.startLine = Math.min(existing.startLine, sym.startLine);
          existing.endLine = Math.max(existing.endLine, sym.endLine);
        } else {
          mergedSyms.set(sym.id, { ...sym });
        }
      }
    }
    const sccSymbols = [...mergedSyms.values()];
    const sccLines = computeClusterLines(sccSymbols);

    // Only split if the SCC is large enough to warrant it, or if it touches
    // an existing split group (so split SCCs never participate in cycles).
    if (touchedGroups.size === 0 && sccLines <= maxLines && sccSet.size <= 10) continue;

    // Collect external dependencies (deps pointing outside the SCC)
    const externalDeps = new Set<string>();
    for (const cid of sccSet) {
      const c = clusterMap.get(cid)!;
      for (const dep of c.dependencies) {
        if (!sccSet.has(dep) && clusterMap.has(dep)) externalDeps.add(dep);
      }
    }

    // Remove all SCC member clusters
    for (const cid of sccSet) {
      clusterMap.delete(cid);
    }

    // Re-split into stubs + sequential chunks
    const subClusters = splitOversizedSCC(sccSymbols, edges, maxLines, nextCounter, linesPerStub);
    registerSplitClusters(subClusters, externalDeps, clusterMap, symbolToCluster);
    nextCounter += subClusters.length;

    // Line-range split any single-symbol non-stub chunk that still exceeds the single-symbol cap
    for (const sub of subClusters) {
      if (!sub.isStubs && sub.symbols.length === 1) {
        nextCounter = splitSingleSymbolByLineRange(
          sub.id,
          sub,
          clusterMap,
          symbolToCluster,
          maxLines,
          nextCounter,
          maxSingleSymbolLines,
        );
      }
    }

    didSplit = true;
  }

  // Recompute final inter-cluster dependencies after SCC splitting
  if (didSplit) {
    recomputeInterClusterDependencies(clusterMap, symbolToCluster, edges, fvsSplits);
  }

  return nextCounter;
}
