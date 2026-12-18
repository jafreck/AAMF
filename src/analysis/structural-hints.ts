/**
 * Language-Agnostic Directed File Call Graph & Consumer-Cluster Structural Hints.
 *
 * Operates purely on normalized indexed file paths, symbol-span/metric line
 * proxies, and resolved cross-file call edges — zero file-extension heuristics,
 * zero language names, and zero repository-specific rules.
 *
 * @module analysis/structural-hints
 */

import {
  computeNonOverlappingLines,
  findStronglyConnectedComponents,
  type LineSpan,
} from '@jafreck/lore';
import type { SourceGraphSnapshot } from './source-index.js';
import { normalizeSourcePath } from './source-path.js';

const WEAK_RESOLUTION_METHODS = new Set(['unresolved', 'heuristic', 'fuzzy']);
const DEFAULT_MAX_CLUSTERS = 3;
const DEFAULT_MIN_CLUSTER_FILES = 2;
const DEFAULT_MIN_LINE_SHARE = 0.05;
const DEFAULT_MIN_SCC_SIZE = 11;
const DEFAULT_MAX_SCC_SIZE = 256;
const DEFAULT_MIN_BIDIR_EDGE_WEIGHT = 2;
const DEFAULT_MAX_REVERSE_SEAMS = 5;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface RepresentativeSeam {
  readonly fromFile: string;
  readonly toFile: string;
  readonly calleeName: string;
  readonly signature?: string;
}

interface InternalCallSiteAgg {
  readonly fromFile: string;
  readonly toFile: string;
  readonly calleeName: string;
  readonly signature?: string;
  count: number;
}

export interface FileGraphNodeStats {
  readonly filePath: string;
  /** Symbol-span / metric line-count proxy (0 when no usable symbol span or metric exists). */
  readonly estimatedLines: number;
  /** Total resolved cross-file call sites targeting this file. */
  readonly inWeight: number;
  /** Total resolved cross-file call sites originating from this file. */
  readonly outWeight: number;
  /** Number of indexed symbols in this file. */
  readonly symbolCount: number;
}

/**
 * Single normalized directed file call graph derived from `SourceGraphSnapshot`.
 *
 * Edge weights equal resolved cross-file call-site counts (`callee_id !== null`,
 * `caller_file_path !== callee_file_path`, excluding unresolved/heuristic edges).
 * Per-file `inWeight` and `outWeight` are computed from this exact graph.
 */
export interface DirectedFileCallGraph {
  /** Sorted normalized indexed file paths. */
  readonly files: readonly string[];
  /** Directed cross-file call-site counts: `outWeights.get(from)?.get(to) = count`. */
  readonly outWeights: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Reverse index of directed call-site counts: `inWeights.get(to)?.get(from) = count`. */
  readonly inWeights: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Per-file stats (symbol-span line proxy + inWeight/outWeight from this exact graph). */
  readonly nodeStats: ReadonlyMap<string, FileGraphNodeStats>;
  /** Representative call sites indexed by `"fromFile\0toFile"` for compact seam reporting. */
  readonly edgeSeams: ReadonlyMap<string, readonly RepresentativeSeam[]>;
  /** Total resolved cross-file call sites included in the partition graph. */
  readonly totalResolvedCrossFileCalls: number;
  /** Count of unresolved / heuristic / missing-target call edges excluded from the graph. */
  readonly unresolvedCallEdgeCount: number;
  /** Sum of per-file symbol-span/metric line proxies across all indexed files. */
  readonly totalEstimatedLines: number;
  /** Count of indexed files with a usable (non-zero) line proxy. */
  readonly filesWithUsableLineProxy: number;
  /** Fraction of indexed files with a usable line proxy (`0..1`). */
  readonly lineProxyCoverage: number;
}

export interface ConsumerClusterHint {
  /** Sorted normalized file paths in this candidate consumer cluster. */
  readonly files: readonly string[];
  /** Sum of per-file symbol-span/metric line proxies for cluster files. */
  readonly estimatedLines: number;
  /** Fraction of the analyzed scope's estimated lines (`0..1`). */
  readonly lineShare: number;
  /** Resolved cross-file call sites within the cluster. */
  readonly internalWeight: number;
  /** Resolved call sites from cluster files into the remainder of the analyzed scope. */
  readonly outCalls: number;
  /** Resolved call sites from the remainder of the analyzed scope back into the cluster. */
  readonly reverseWeight: number;
  /** Compact representative reverse call seams (`remainder -> cluster`). */
  readonly reverseSeams: readonly RepresentativeSeam[];
  /** Origin structure of this candidate cluster. */
  readonly sourceKind: 'scc' | 'acyclic';
}

export interface OmittedOversizedScc {
  readonly fileCount: number;
  readonly sampleFiles: readonly string[];
  readonly maxSccSize: number;
  readonly reason: string;
}

export interface StructuralHintsReport {
  /** Sorted normalized files in the analyzed scope. */
  readonly scopeFiles: readonly string[];
  /** Sum of symbol-span/metric line proxies across `scopeFiles`. */
  readonly scopeEstimatedLines: number;
  readonly lineEstimateBasis: 'symbol-span-proxy';
  /** Up to `maxClusters` disjoint candidate multi-file consumer clusters. */
  readonly clusters: readonly ConsumerClusterHint[];
  /** Any SCCs larger than `maxSccSize` that were deterministically omitted from sub-clustering. */
  readonly omittedOversizedSccs: readonly OmittedOversizedScc[];
  /** Count of unresolved / heuristic call edges in the underlying graph (excluded from partition graph). */
  readonly unresolvedCallEdgeCount: number;
}

export interface AnalyzeConsumerClustersOptions {
  readonly maxClusters?: number;
  readonly minClusterFiles?: number;
  readonly minLineShare?: number;
  readonly minSccSize?: number;
  readonly maxSccSize?: number;
  readonly maxReverseSeamsPerCluster?: number;
}

type FileGraphInput = Pick<SourceGraphSnapshot, 'files' | 'rootDir' | 'symbolsByFile' | 'symbolById' | 'symbolMetricsById' | 'callEdges'>;

function estimateFileLineProxy(graph: FileGraphInput, filePath: string): number {
  const syms = graph.symbolsByFile.get(filePath) ?? [];
  if (syms.length === 0) return 0;

  const validSpans: LineSpan[] = [];
  let metricsFallback = 0;
  for (const sym of syms) {
    if (sym.start_line >= 1 && sym.end_line >= sym.start_line) {
      validSpans.push({
        fileId: sym.file_id,
        startLine: sym.start_line,
        endLine: sym.end_line,
      });
    }
    const metric = graph.symbolMetricsById.get(sym.id);
    if (metric && metric.line_count > 0) {
      metricsFallback += metric.line_count;
    }
  }

  const nonOverlapping = validSpans.length > 0 ? computeNonOverlappingLines(validSpans) : 0;
  return nonOverlapping > 0 ? nonOverlapping : metricsFallback;
}

/**
 * Build ONE normalized directed file call graph from `SourceGraphSnapshot`.
 *
 * Resolved cross-file call sites (`callee_id !== null`, `caller_file_path !== callee_file_path`,
 * non-weak resolution method) define directed edge weights, `inWeight`, and `outWeight`.
 * Unresolved / heuristic edges are excluded from the partition graph and counted separately.
 */
export function buildDirectedFileCallGraph(graph: FileGraphInput): DirectedFileCallGraph {
  const normalizedFiles = [...new Set(graph.files.map((f) => normalizeSourcePath(f.path, graph.rootDir)))].sort(cmp);
  const indexedFileSet = new Set(normalizedFiles);

  const outMut = new Map<string, Map<string, number>>(normalizedFiles.map((f) => [f, new Map()]));
  const inMut = new Map<string, Map<string, number>>(normalizedFiles.map((f) => [f, new Map()]));
  const seamAgg = new Map<string, Map<string, InternalCallSiteAgg>>();

  let totalResolvedCrossFileCalls = 0;
  let unresolvedCallEdgeCount = 0;

  for (const edge of graph.callEdges) {
    const method = (edge.resolution_method ?? '').toLowerCase();
    const isWeak = WEAK_RESOLUTION_METHODS.has(method);
    const rawFrom = edge.caller_file_path ? normalizeSourcePath(edge.caller_file_path, graph.rootDir) : '';
    const rawTo = edge.callee_file_path ? normalizeSourcePath(edge.callee_file_path, graph.rootDir) : '';

    if (edge.callee_id === null || !rawTo || isWeak) {
      unresolvedCallEdgeCount += 1;
      continue;
    }
    if (!rawFrom || rawFrom === rawTo) continue;

    // Keep partition graph anchored to indexed files when graph.files is populated
    if (indexedFileSet.size > 0 && (!indexedFileSet.has(rawFrom) || !indexedFileSet.has(rawTo))) {
      continue;
    }

    let outMap = outMut.get(rawFrom);
    if (!outMap) {
      outMap = new Map<string, number>();
      outMut.set(rawFrom, outMap);
    }
    outMap.set(rawTo, (outMap.get(rawTo) ?? 0) + 1);

    let inMap = inMut.get(rawTo);
    if (!inMap) {
      inMap = new Map<string, number>();
      inMut.set(rawTo, inMap);
    }
    inMap.set(rawFrom, (inMap.get(rawFrom) ?? 0) + 1);
    totalResolvedCrossFileCalls += 1;

    const pairKey = `${rawFrom}\0${rawTo}`;
    let pairSeams = seamAgg.get(pairKey);
    if (!pairSeams) {
      pairSeams = new Map<string, InternalCallSiteAgg>();
      seamAgg.set(pairKey, pairSeams);
    }
    const calleeSym = graph.symbolById.get(edge.callee_id);
    const calleeName = calleeSym?.name || edge.callee_name;
    const rawSig = calleeSym?.signature?.replace(/\s+/g, ' ').trim();
    const signature =
      rawSig && rawSig.toLowerCase() !== 'no documentation available.'
        ? rawSig.slice(0, 120)
        : undefined;
    const existing = pairSeams.get(calleeName);
    if (existing) {
      existing.count += 1;
    } else {
      pairSeams.set(calleeName, {
        fromFile: rawFrom,
        toFile: rawTo,
        calleeName,
        ...(signature ? { signature } : {}),
        count: 1,
      });
    }
  }

  // Deterministic sorted maps
  const outWeights = new Map<string, ReadonlyMap<string, number>>();
  const inWeights = new Map<string, ReadonlyMap<string, number>>();
  const nodeStats = new Map<string, FileGraphNodeStats>();

  let totalEstimatedLines = 0;
  let filesWithUsableLineProxy = 0;

  for (const f of normalizedFiles) {
    const oMap = outMut.get(f) ?? new Map<string, number>();
    const iMap = inMut.get(f) ?? new Map<string, number>();
    const sortedOut = new Map([...oMap.entries()].sort((a, b) => cmp(a[0], b[0])));
    const sortedIn = new Map([...iMap.entries()].sort((a, b) => cmp(a[0], b[0])));
    outWeights.set(f, sortedOut);
    inWeights.set(f, sortedIn);

    let outTotal = 0;
    for (const w of sortedOut.values()) outTotal += w;
    let inTotal = 0;
    for (const w of sortedIn.values()) inTotal += w;

    const estimatedLines = estimateFileLineProxy(graph, f);
    if (estimatedLines > 0) filesWithUsableLineProxy += 1;
    totalEstimatedLines += estimatedLines;

    const symbolCount = (graph.symbolsByFile.get(f) ?? []).length;
    nodeStats.set(f, {
      filePath: f,
      estimatedLines,
      inWeight: inTotal,
      outWeight: outTotal,
      symbolCount,
    });
  }

  const edgeSeams = new Map<string, readonly RepresentativeSeam[]>();
  for (const [pairKey, aggMap] of seamAgg) {
    const sorted = [...aggMap.values()]
      .sort((a, b) => (b.count - a.count) || cmp(a.calleeName, b.calleeName))
      .map((entry): RepresentativeSeam => ({
        fromFile: entry.fromFile,
        toFile: entry.toFile,
        calleeName: entry.calleeName,
        ...(entry.signature ? { signature: entry.signature } : {}),
      }));
    edgeSeams.set(pairKey, sorted);
  }

  return {
    files: normalizedFiles,
    outWeights,
    inWeights,
    nodeStats,
    edgeSeams,
    totalResolvedCrossFileCalls,
    unresolvedCallEdgeCount,
    totalEstimatedLines,
    filesWithUsableLineProxy,
    lineProxyCoverage: normalizedFiles.length > 0 ? filesWithUsableLineProxy / normalizedFiles.length : 0,
  };
}

function weightBetweenSets(
  fromFiles: readonly string[],
  toSet: ReadonlySet<string>,
  outWeights: ReadonlyMap<string, ReadonlyMap<string, number>>,
): number {
  let sum = 0;
  for (const f of fromFiles) {
    const targets = outWeights.get(f);
    if (!targets) continue;
    for (const [t, w] of targets) {
      if (toSet.has(t)) sum += w;
    }
  }
  return sum;
}

function canonicalClusterKey(files: readonly string[]): string {
  return files.join('\0');
}

/**
 * Greedy bidirectional agglomeration for a large SCC (size `11..256`).
 *
 * Starts with singleton files and repeatedly merges the eligible pair
 * (`|A| + |B| <= max(2, floor(scc.length * 0.25))`) with greatest
 * `min(w(A, B), w(B, A)) >= 2`, breaking ties deterministically by
 * `totalWeight DESC`, then lexicographically by sorted file paths.
 */
function agglomerateLargeScc(
  sccFiles: readonly string[],
  outWeights: ReadonlyMap<string, ReadonlyMap<string, number>>,
): string[][] {
  const sortedScc = [...sccFiles].sort(cmp);
  const maxClusterSize = Math.max(2, Math.floor(sortedScc.length * 0.25));
  const clusters: string[][] = sortedScc.map((f) => [f]);

  while (clusters.length > 1) {
    const sets = clusters.map((c) => new Set(c));
    let bestI = -1;
    let bestJ = -1;
    let bestBidir = 0;
    let bestTotal = 0;
    let bestKeyA = '';
    let bestKeyB = '';

    for (let i = 0; i < clusters.length; i++) {
      const ci = clusters[i]!;
      const si = sets[i]!;
      for (let j = i + 1; j < clusters.length; j++) {
        const cj = clusters[j]!;
        if (ci.length + cj.length > maxClusterSize) continue;
        const sj = sets[j]!;
        const wAB = weightBetweenSets(ci, sj, outWeights);
        const wBA = weightBetweenSets(cj, si, outWeights);
        const bidir = Math.min(wAB, wBA);
        if (bidir < DEFAULT_MIN_BIDIR_EDGE_WEIGHT) continue;
        const total = wAB + wBA;
        const keyA = canonicalClusterKey(ci);
        const keyB = canonicalClusterKey(cj);

        const isBetter =
          bestI === -1
          || bidir > bestBidir
          || (bidir === bestBidir && total > bestTotal)
          || (bidir === bestBidir && total === bestTotal && (cmp(keyA, bestKeyA) < 0 || (keyA === bestKeyA && cmp(keyB, bestKeyB) < 0)));

        if (isBetter) {
          bestI = i;
          bestJ = j;
          bestBidir = bidir;
          bestTotal = total;
          bestKeyA = keyA;
          bestKeyB = keyB;
        }
      }
    }

    if (bestI === -1) break;
    const merged = [...clusters[bestI]!, ...clusters[bestJ]!].sort(cmp);
    clusters.splice(bestJ, 1);
    clusters[bestI] = merged;
    clusters.sort((a, b) => cmp(canonicalClusterKey(a), canonicalClusterKey(b)));
  }

  return clusters;
}

/**
 * Deterministic directional consumer-group agglomeration for acyclic /
 * non-large-SCC files inside `scopeFiles`.
 *
 * Detects multi-file cohesive consumer groups with outgoing calls into the
 * remainder of `scopeFiles` and low incoming calls from the remainder, without
 * symmetric min-cut assumptions and without absorbing shared high-fan-in cores.
 */
function agglomerateAcyclicConsumers(
  seedClusters: readonly (readonly string[])[],
  scopeSet: ReadonlySet<string>,
  outWeights: ReadonlyMap<string, ReadonlyMap<string, number>>,
  inWeights: ReadonlyMap<string, ReadonlyMap<string, number>>,
): string[][] {
  if (seedClusters.length < 2) {
    return seedClusters.map((c) => [...c].sort(cmp));
  }

  const maxClusterSize = Math.max(2, Math.min(scopeSet.size - 1, Math.floor(scopeSet.size * 0.4)));
  const clusters: string[][] = seedClusters
    .map((c) => [...c].sort(cmp))
    .sort((a, b) => cmp(canonicalClusterKey(a), canonicalClusterKey(b)));

  const computeBoundary = (
    files: readonly string[],
  ): { readonly outCalls: number; readonly reverseWeight: number; readonly extCallers: number } => {
    const memberSet = new Set(files);
    let outCalls = 0;
    let reverseWeight = 0;
    const callerFiles = new Set<string>();
    for (const f of files) {
      for (const [t, w] of outWeights.get(f) ?? []) {
        if (scopeSet.has(t) && !memberSet.has(t)) outCalls += w;
      }
      for (const [src, w] of inWeights.get(f) ?? []) {
        if (scopeSet.has(src) && !memberSet.has(src)) {
          reverseWeight += w;
          callerFiles.add(src);
        }
      }
    }
    return { outCalls, reverseWeight, extCallers: callerFiles.size };
  };

  while (clusters.length > 1) {
    const sets = clusters.map((c) => new Set(c));
    const bounds = clusters.map((c) => computeBoundary(c));

    let bestI = -1;
    let bestJ = -1;
    let bestReverseRatio = Infinity;
    let bestEdgeWeight = -1;
    let bestKeyA = '';
    let bestKeyB = '';

    for (let i = 0; i < clusters.length; i++) {
      const ci = clusters[i]!;
      const si = sets[i]!;
      const bi = bounds[i]!;
      for (let j = i + 1; j < clusters.length; j++) {
        const cj = clusters[j]!;
        if (ci.length + cj.length > maxClusterSize) continue;
        const sj = sets[j]!;
        const wAB = weightBetweenSets(ci, sj, outWeights);
        const wBA = weightBetweenSets(cj, si, outWeights);
        const edgeWeight = wAB + wBA;
        if (edgeWeight < 1) continue;

        const bj = bounds[j]!;
        const merged = [...ci, ...cj];
        const mergedBounds = computeBoundary(merged);
        if (mergedBounds.outCalls <= 0) continue;

        const reverseRatio = mergedBounds.reverseWeight / mergedBounds.outCalls;
        if (reverseRatio > 0.15) continue;

        // Guard against absorbing a shared core hub called from outside A U B:
        // if one side had 0 reverseWeight and the other brings external callers
        // from outside the pair (reverseWeight >= 2 or >= 2 external caller files),
        // keep the core separate from the consumer.
        const minSideRev = Math.min(bi.reverseWeight, bj.reverseWeight);
        if (minSideRev === 0 && (mergedBounds.reverseWeight >= 2 || mergedBounds.extCallers >= 2)) {
          continue;
        }
        // Also disallow merges that increase reverseWeight over the cleaner side when
        // the incoming weight from outside is larger than the internal edge joining them.
        if (mergedBounds.reverseWeight > minSideRev && mergedBounds.reverseWeight >= edgeWeight) {
          continue;
        }

        const keyA = canonicalClusterKey(ci);
        const keyB = canonicalClusterKey(cj);
        const isBetter =
          bestI === -1
          || reverseRatio < bestReverseRatio - 1e-9
          || (Math.abs(reverseRatio - bestReverseRatio) <= 1e-9 && edgeWeight > bestEdgeWeight)
          || (
            Math.abs(reverseRatio - bestReverseRatio) <= 1e-9
            && edgeWeight === bestEdgeWeight
            && (cmp(keyA, bestKeyA) < 0 || (keyA === bestKeyA && cmp(keyB, bestKeyB) < 0))
          );

        if (isBetter) {
          bestI = i;
          bestJ = j;
          bestReverseRatio = reverseRatio;
          bestEdgeWeight = edgeWeight;
          bestKeyA = keyA;
          bestKeyB = keyB;
        }
      }
    }

    if (bestI === -1) break;
    const merged = [...clusters[bestI]!, ...clusters[bestJ]!].sort(cmp);
    clusters.splice(bestJ, 1);
    clusters[bestI] = merged;
    clusters.sort((a, b) => cmp(canonicalClusterKey(a), canonicalClusterKey(b)));
  }

  return clusters;
}

function buildClusterHint(
  clusterFiles: readonly string[],
  sourceKind: 'scc' | 'acyclic',
  scopeSet: ReadonlySet<string>,
  scopeEstimatedLines: number,
  fileGraph: DirectedFileCallGraph,
  maxReverseSeams: number,
): ConsumerClusterHint {
  const sortedFiles = [...clusterFiles].sort(cmp);
  const memberSet = new Set(sortedFiles);

  let estimatedLines = 0;
  let internalWeight = 0;
  let outCalls = 0;
  let reverseWeight = 0;
  const reverseSeamCandidates: { readonly seam: RepresentativeSeam; readonly edgeWeight: number }[] = [];

  for (const f of sortedFiles) {
    estimatedLines += fileGraph.nodeStats.get(f)?.estimatedLines ?? 0;
    for (const [to, w] of fileGraph.outWeights.get(f) ?? []) {
      if (!scopeSet.has(to)) continue;
      if (memberSet.has(to)) {
        if (to !== f) internalWeight += w;
      } else {
        outCalls += w;
      }
    }
    for (const [from, w] of fileGraph.inWeights.get(f) ?? []) {
      if (!scopeSet.has(from) || memberSet.has(from)) continue;
      reverseWeight += w;
      const seams = fileGraph.edgeSeams.get(`${from}\0${f}`) ?? [];
      for (const seam of seams) {
        reverseSeamCandidates.push({ seam, edgeWeight: w });
      }
    }
  }

  reverseSeamCandidates.sort(
    (a, b) =>
      (b.edgeWeight - a.edgeWeight)
      || cmp(a.seam.fromFile, b.seam.fromFile)
      || cmp(a.seam.toFile, b.seam.toFile)
      || cmp(a.seam.calleeName, b.seam.calleeName),
  );

  const seenSeams = new Set<string>();
  const reverseSeams: RepresentativeSeam[] = [];
  for (const item of reverseSeamCandidates) {
    const key = `${item.seam.fromFile}\0${item.seam.toFile}\0${item.seam.calleeName}`;
    if (seenSeams.has(key)) continue;
    seenSeams.add(key);
    reverseSeams.push(item.seam);
    if (reverseSeams.length >= maxReverseSeams) break;
  }

  return {
    files: sortedFiles,
    estimatedLines,
    lineShare: scopeEstimatedLines > 0 ? estimatedLines / scopeEstimatedLines : 0,
    internalWeight,
    outCalls,
    reverseWeight,
    reverseSeams,
    sourceKind,
  };
}

/**
 * Analyze a set of files (`scopeFiles`, e.g. a compilation unit or repository)
 * using the normalized directed file call graph to surface up to `maxClusters`
 * (default 3) disjoint multi-file consumer clusters.
 *
 * Works for BOTH large SCCs (`11..256` files, via greedy bidirectional
 * agglomeration) AND acyclic / non-SCC multi-file structures (via directional
 * consumer agglomeration). SCCs `> 256` files are skipped deterministically
 * and explicitly reported in `omittedOversizedSccs`.
 */
export function analyzeConsumerClusters(
  fileGraph: DirectedFileCallGraph,
  scopeFiles: readonly string[],
  options: AnalyzeConsumerClustersOptions = {},
): StructuralHintsReport {
  const maxClusters = options.maxClusters ?? DEFAULT_MAX_CLUSTERS;
  const minClusterFiles = options.minClusterFiles ?? DEFAULT_MIN_CLUSTER_FILES;
  const minLineShare = options.minLineShare ?? DEFAULT_MIN_LINE_SHARE;
  const minSccSize = options.minSccSize ?? DEFAULT_MIN_SCC_SIZE;
  const maxSccSize = options.maxSccSize ?? DEFAULT_MAX_SCC_SIZE;
  const maxReverseSeams = options.maxReverseSeamsPerCluster ?? DEFAULT_MAX_REVERSE_SEAMS;

  const sortedScope = [...new Set(scopeFiles.map((f) => normalizeSourcePath(f)))].sort(cmp);
  const scopeSet = new Set(sortedScope);

  let scopeEstimatedLines = 0;
  for (const f of sortedScope) {
    scopeEstimatedLines += fileGraph.nodeStats.get(f)?.estimatedLines ?? 0;
  }

  if (sortedScope.length < minClusterFiles + 1) {
    return {
      scopeFiles: sortedScope,
      scopeEstimatedLines,
      lineEstimateBasis: 'symbol-span-proxy',
      clusters: [],
      omittedOversizedSccs: [],
      unresolvedCallEdgeCount: fileGraph.unresolvedCallEdgeCount,
    };
  }

  // Induced directed adjacency inside scopeFiles
  const adj = new Map<string, string[]>(
    sortedScope.map((f) => {
      const outs = fileGraph.outWeights.get(f);
      const neighbors: string[] = [];
      if (outs) {
        for (const to of outs.keys()) {
          if (to !== f && scopeSet.has(to)) neighbors.push(to);
        }
      }
      neighbors.sort(cmp);
      return [f, neighbors];
    }),
  );

  const sccs = findStronglyConnectedComponents(sortedScope, adj, { includeSelfLoops: false })
    .map((scc) => [...scc].sort(cmp))
    .sort((a, b) => cmp(a[0] ?? '', b[0] ?? ''));

  const omittedOversizedSccs: OmittedOversizedScc[] = [];
  const rawCandidates: { readonly files: readonly string[]; readonly sourceKind: 'scc' | 'acyclic' }[] = [];
  const largeOrOversizedMembers = new Set<string>();
  const acyclicSeeds: string[][] = [];

  for (const scc of sccs) {
    if (scc.length > maxSccSize) {
      for (const f of scc) largeOrOversizedMembers.add(f);
      omittedOversizedSccs.push({
        fileCount: scc.length,
        sampleFiles: scc.slice(0, 8),
        maxSccSize,
        reason: `SCC with ${scc.length} files exceeds deterministic sub-clustering size bound (${maxSccSize}); omitted.`,
      });
    } else if (scc.length >= minSccSize) {
      for (const f of scc) largeOrOversizedMembers.add(f);
      const clusters = agglomerateLargeScc(scc, fileGraph.outWeights);
      for (const c of clusters) {
        if (c.length >= minClusterFiles) {
          rawCandidates.push({ files: c, sourceKind: 'scc' });
        }
      }
    } else if (scc.length >= 2) {
      acyclicSeeds.push(scc);
      for (const f of scc) largeOrOversizedMembers.add(f);
    }
  }

  for (const f of sortedScope) {
    if (!largeOrOversizedMembers.has(f)) {
      acyclicSeeds.push([f]);
    }
  }

  if (acyclicSeeds.length > 0) {
    const acyclicClusters = agglomerateAcyclicConsumers(
      acyclicSeeds,
      scopeSet,
      fileGraph.outWeights,
      fileGraph.inWeights,
    );
    for (const c of acyclicClusters) {
      if (c.length >= minClusterFiles) {
        rawCandidates.push({ files: c, sourceKind: 'acyclic' });
      }
    }
  }

  // Score, filter (>= minClusterFiles, strict subset of scope, >= minLineShare, outCalls > 0), and rank
  const hints: ConsumerClusterHint[] = [];
  for (const cand of rawCandidates) {
    if (cand.files.length < minClusterFiles || cand.files.length >= sortedScope.length) continue;
    const hint = buildClusterHint(
      cand.files,
      cand.sourceKind,
      scopeSet,
      scopeEstimatedLines,
      fileGraph,
      maxReverseSeams,
    );
    if (hint.outCalls <= 0) continue;
    if (scopeEstimatedLines > 0 && hint.lineShare < minLineShare) continue;
    if (scopeEstimatedLines === 0 && minLineShare > 0) continue;
    hints.push(hint);
  }

  const isPlausible = (h: ConsumerClusterHint): boolean =>
    h.outCalls >= 5 && h.reverseWeight <= 0.10 * h.outCalls;

  hints.sort((a, b) => {
    const pDiff = Number(isPlausible(b)) - Number(isPlausible(a));
    if (pDiff !== 0) return pDiff;
    const revRatioA = a.reverseWeight / Math.max(1, a.outCalls);
    const revRatioB = b.reverseWeight / Math.max(1, b.outCalls);
    if (Math.abs(revRatioA - revRatioB) > 1e-9) return revRatioA - revRatioB;
    if (b.estimatedLines !== a.estimatedLines) return b.estimatedLines - a.estimatedLines;
    if (b.internalWeight !== a.internalWeight) return b.internalWeight - a.internalWeight;
    return cmp(canonicalClusterKey(a.files), canonicalClusterKey(b.files));
  });

  // Ensure returned clusters are strictly disjoint and capped at maxClusters
  const selected: ConsumerClusterHint[] = [];
  const usedFiles = new Set<string>();
  for (const h of hints) {
    if (h.files.some((f) => usedFiles.has(f))) continue;
    selected.push(h);
    for (const f of h.files) usedFiles.add(f);
    if (selected.length >= maxClusters) break;
  }

  return {
    scopeFiles: sortedScope,
    scopeEstimatedLines,
    lineEstimateBasis: 'symbol-span-proxy',
    clusters: selected,
    omittedOversizedSccs,
    unresolvedCallEdgeCount: fileGraph.unresolvedCallEdgeCount,
  };
}

/**
 * Render a compact, honest Markdown summary of structural consumer-cluster hints.
 */
export function renderStructuralHintsMarkdown(
  report: StructuralHintsReport,
  heading?: string,
): string {
  const lines: string[] = [];
  if (heading) {
    lines.push(heading, '');
  }
  lines.push(
    'Line estimates are symbol-span/metric proxies (not raw file line counts). Static call weights include resolved cross-file call sites only and exclude unresolved/indirect edges (missing static evidence = unknown, not safe).',
  );
  if (report.unresolvedCallEdgeCount > 0) {
    lines.push(`- Excluded unresolved/heuristic call edges in graph: ${report.unresolvedCallEdgeCount}`);
  }
  if (report.omittedOversizedSccs.length > 0) {
    for (const omitted of report.omittedOversizedSccs) {
      lines.push(`- Omitted oversized SCC: ${omitted.reason}`);
    }
  }
  lines.push('');

  if (report.clusters.length === 0) {
    lines.push('*(No multi-file consumer clusters meeting size/line-share criteria detected in this scope.)*');
    return lines.join('\n').trim();
  }

  report.clusters.forEach((c, idx) => {
    const sharePct = (c.lineShare * 100).toFixed(1);
    const revPct = c.outCalls > 0 ? ((c.reverseWeight / c.outCalls) * 100).toFixed(1) : '0.0';
    lines.push(
      `#### Candidate Consumer Cluster ${idx + 1} (${c.files.length} files, ~${c.estimatedLines} lines proxy [${sharePct}%], ${c.sourceKind})`,
    );
    lines.push(`- **Files**: ${c.files.map((f) => `\`${f}\``).join(', ')}`);
    lines.push(
      `- **Directed Calls**: internal=${c.internalWeight}, outCalls=${c.outCalls}, reverseWeight=${c.reverseWeight} (${revPct}% of outCalls)`,
    );
    if (c.reverseSeams.length > 0) {
      lines.push('- **Representative Reverse Seams (remainder -> cluster)**:');
      for (const s of c.reverseSeams) {
        const sig = s.signature ? ` — \`${s.signature.slice(0, 100)}\`` : '';
        lines.push(`  - \`${s.fromFile}\` -> \`${s.toFile}\` \`${s.calleeName}\`${sig}`);
      }
    }
    lines.push('');
  });

  return lines.join('\n').trim();
}
