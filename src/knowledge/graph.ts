import {
  type ClusterEdge,
  type ClusterGraph,
  type ClusterNode,
  type CrossFileEdge,
  type CycleBreakHint,
  type SourceDeclaration,
  type SourceRange,
  type UnitBoundarySeam,
  type UnitInternalEdge,
  type UnitSourceGraph,
} from '../contracts.ts';

export const DEFAULT_MAX_CLUSTERS = 120;
export const DEFAULT_MAX_INLINE_BYTES = 48 * 1024;
export const MAX_CLUSTER_EDGES = 400;
export const MAX_UNIT_INTERNAL_EDGES = 400;
export const MAX_UNIT_BOUNDARY_SEAMS = 250;
const MAX_EDGE_SAMPLE_LINES = 10;
const MAX_CLUSTER_TOP_SYMBOLS = 10;
const MAX_EDGE_TOP_SYMBOLS = 5;
const MAX_CYCLE_HINTS_PER_CYCLE = 2;
const MAX_LP_ITERATIONS = 15;
const MAX_COMMUNITY_SAMPLE_FILES = 20;

export interface ClusterGraphSymbolSummary {
  readonly totalSymbols: number;
  readonly directoryStats?: ReadonlyMap<string, { readonly files: number; readonly symbols: number }>;
  readonly hubs?: readonly {
    readonly filePath: string;
    readonly name: string;
    readonly incomingCount: number;
  }[];
}

export interface BuildClusterGraphOptions {
  readonly files?: readonly string[];
  readonly prefix?: string;
  readonly entryPoints?: readonly string[];
  readonly maxClusters?: number;
  readonly unresolvedCount?: number;
  readonly maxInlineFiles?: number;
  readonly maxInlineBytes?: number;
  readonly symbolSummary?: ClusterGraphSymbolSummary;
}

interface TrieNode {
  key: string;
  isFile: boolean;
  isOverflow: boolean;
  isCommunity: boolean;
  communityPrefix?: string;
  files: string[];
  fileCount: number;
  totalLines: number;
  symbolCount: number;
  hasEntryPoint: boolean;
  children: Map<string, TrieNode>;
}

export function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return '';
  const trimmed = prefix.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed === '.' ? '' : trimmed;
}

function matchesPrefix(file: string, prefix: string): boolean {
  if (!prefix) return true;
  return file === prefix || file.startsWith(`${prefix}/`);
}

export function findStronglyConnectedCycles(adjacency: readonly (readonly number[])[]): number[][] {
  let nextIndex = 0;
  const indices = Array.from({ length: adjacency.length }, () => -1);
  const lowlink = Array.from({ length: adjacency.length }, () => 0);
  const onStack = Array.from({ length: adjacency.length }, () => false);
  const stack: number[] = [];
  const cycles: number[][] = [];

  function visit(node: number) {
    indices[node] = nextIndex;
    lowlink[node] = nextIndex;
    nextIndex++;
    stack.push(node);
    onStack[node] = true;
    for (const dep of adjacency[node]!) {
      if (indices[dep] === -1) {
        visit(dep);
        lowlink[node] = Math.min(lowlink[node]!, lowlink[dep]!);
      } else if (onStack[dep]) {
        lowlink[node] = Math.min(lowlink[node]!, indices[dep]!);
      }
    }
    if (lowlink[node] === indices[node]) {
      const component: number[] = [];
      for (;;) {
        const member = stack.pop()!;
        onStack[member] = false;
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1) {
        component.sort((a, b) => a - b);
        cycles.push(component);
      }
    }
  }

  for (let i = 0; i < adjacency.length; i++) {
    if (indices[i] === -1) visit(i);
  }
  cycles.sort((a, b) => a[0]! - b[0]!);
  return cycles;
}

function makeTrieNode(
  key: string,
  isFile: boolean,
  isOverflow = false,
  isCommunity = false,
  communityPrefix?: string,
): TrieNode {
  return {
    key,
    isFile,
    isOverflow,
    isCommunity,
    ...(communityPrefix !== undefined ? { communityPrefix } : {}),
    files: [],
    fileCount: 0,
    totalLines: 0,
    symbolCount: 0,
    hasEntryPoint: false,
    children: new Map(),
  };
}

function compressTrie(node: TrieNode): TrieNode {
  if (node.isFile) return node;
  const nextChildren = new Map<string, TrieNode>();
  for (const child of node.children.values()) {
    const compressed = compressTrie(child);
    nextChildren.set(compressed.key, compressed);
  }
  node.children = nextChildren;
  if (node.children.size === 1) {
    return node.children.values().next().value!;
  }
  return node;
}

function collectSubtreeFiles(node: TrieNode, out: string[]): void {
  if (node.isOverflow || node.isCommunity) {
    for (const file of node.files) out.push(file);
    return;
  }
  if (node.isFile) {
    out.push(node.key);
    return;
  }
  for (const child of node.children.values()) {
    collectSubtreeFiles(child, out);
  }
}

function isFlatLeafDirectory(node: TrieNode): boolean {
  if (node.isFile || node.isOverflow || node.isCommunity || node.children.size === 0) return false;
  for (const child of node.children.values()) {
    if (!child.isFile) return false;
  }
  return true;
}

function fileStem(file: string): string {
  const base = file.slice(file.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem || base;
}

function buildInducedGraph(
  files: readonly string[],
  edges: readonly CrossFileEdge[],
): {
  readonly adj: Map<string, Map<string, number>>;
  readonly degree: Map<string, number>;
  readonly edgeCount: number;
} {
  const fileSet = new Set(files);
  const adj = new Map<string, Map<string, number>>();
  const degree = new Map<string, number>();
  let edgeCount = 0;
  for (const edge of edges) {
    if (edge.from === edge.to || !fileSet.has(edge.from) || !fileSet.has(edge.to)) continue;
    edgeCount += 1;
    let fromMap = adj.get(edge.from);
    if (!fromMap) {
      fromMap = new Map();
      adj.set(edge.from, fromMap);
    }
    fromMap.set(edge.to, (fromMap.get(edge.to) ?? 0) + 1);
    let toMap = adj.get(edge.to);
    if (!toMap) {
      toMap = new Map();
      adj.set(edge.to, toMap);
    }
    toMap.set(edge.from, (toMap.get(edge.from) ?? 0) + 1);
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }
  return { adj, degree, edgeCount };
}

function hasInducedEdges(node: TrieNode, edges: readonly CrossFileEdge[]): boolean {
  const fileSet = new Set(node.children.keys());
  for (const edge of edges) {
    if (edge.from !== edge.to && fileSet.has(edge.from) && fileSet.has(edge.to)) return true;
  }
  return false;
}

function makeCommunityBucketNode(
  key: string,
  dirPrefix: string,
  isOverflow: boolean,
  bucketFiles: readonly string[],
  children: ReadonlyMap<string, TrieNode>,
): TrieNode {
  const sortedFiles = [...bucketFiles].sort();
  const node = makeTrieNode(key, false, isOverflow, !isOverflow, dirPrefix);
  node.files = sortedFiles;
  node.fileCount = sortedFiles.length;
  let totalLines = 0;
  let symbolCount = 0;
  let hasEntryPoint = false;
  for (const file of sortedFiles) {
    const child = children.get(file);
    if (!child) continue;
    totalLines += child.totalLines;
    symbolCount += child.symbolCount;
    if (child.hasEntryPoint) hasEntryPoint = true;
  }
  node.totalLines = totalLines;
  node.symbolCount = symbolCount;
  node.hasEntryPoint = hasEntryPoint;
  return node;
}

function clusterFlatDirectory(
  dirNode: TrieNode,
  edges: readonly CrossFileEdge[],
  budget: number,
): TrieNode[] | null {
  if (budget < 1) return null;
  const files = [...dirNode.children.keys()].sort();
  const { adj, degree, edgeCount } = buildInducedGraph(files, edges);
  if (edgeCount === 0) return null;

  const connectedFiles = files.filter(file => (degree.get(file) ?? 0) > 0);
  const isolatedFiles = files.filter(file => (degree.get(file) ?? 0) === 0);
  const iterationOrder = [...connectedFiles].sort((a, b) =>
    (degree.get(a) ?? 0) - (degree.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0),
  );

  const label = new Map<string, string>(connectedFiles.map(file => [file, file]));
  for (let iter = 0; iter < MAX_LP_ITERATIONS; iter++) {
    let changed = false;
    for (const file of iterationOrder) {
      const neighbors = adj.get(file);
      if (!neighbors?.size) continue;
      const scores = new Map<string, number>();
      for (const [neighbor, weight] of neighbors) {
        const neighborLabel = label.get(neighbor)!;
        scores.set(neighborLabel, (scores.get(neighborLabel) ?? 0) + weight);
      }
      let bestLabel = label.get(file)!;
      let bestScore = -1;
      let bestLabelDegree = -1;
      for (const [candidate, score] of scores) {
        const candidateDegree = degree.get(candidate) ?? 0;
        if (
          score > bestScore
          || (score === bestScore && candidateDegree > bestLabelDegree)
          || (score === bestScore && candidateDegree === bestLabelDegree && candidate < bestLabel)
        ) {
          bestScore = score;
          bestLabelDegree = candidateDegree;
          bestLabel = candidate;
        }
      }
      if (bestLabel !== label.get(file)) {
        label.set(file, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const byLabel = new Map<string, string[]>();
  for (const file of connectedFiles) {
    const groupLabel = label.get(file)!;
    const list = byLabel.get(groupLabel);
    if (list) list.push(file);
    else byLabel.set(groupLabel, [file]);
  }

  interface CommunityDraft {
    readonly files: string[];
    readonly totalLines: number;
    readonly hubFile: string;
    readonly hubLabel: string;
  }

  const communities: CommunityDraft[] = [];
  for (const groupFiles of byLabel.values()) {
    groupFiles.sort();
    let totalLines = 0;
    let hubFile = groupFiles[0]!;
    let hubDegree = -1;
    let hubLines = -1;
    for (const file of groupFiles) {
      const child = dirNode.children.get(file);
      const childLines = child?.totalLines ?? 0;
      const childDegree = degree.get(file) ?? 0;
      totalLines += childLines;
      if (
        childDegree > hubDegree
        || (childDegree === hubDegree && childLines > hubLines)
        || (childDegree === hubDegree && childLines === hubLines && file < hubFile)
      ) {
        hubDegree = childDegree;
        hubLines = childLines;
        hubFile = file;
      }
    }
    communities.push({
      files: groupFiles,
      totalLines,
      hubFile,
      hubLabel: fileStem(hubFile),
    });
  }

  communities.sort((a, b) =>
    b.totalLines - a.totalLines
    || b.files.length - a.files.length
    || (a.hubFile < b.hubFile ? -1 : a.hubFile > b.hubFile ? 1 : 0),
  );

  const dirPrefix = dirNode.key || '.';
  const hasIsolated = isolatedFiles.length > 0;
  const totalNeeded = communities.length + (hasIsolated ? 1 : 0);

  let keptCommunities: CommunityDraft[];
  let overflowFiles: string[] = [];
  let overflowKind: 'none' | 'isolated' | 'other' = 'none';

  if (totalNeeded <= budget) {
    keptCommunities = communities;
    if (hasIsolated) {
      overflowFiles = isolatedFiles;
      overflowKind = 'isolated';
    }
  } else {
    if (budget === 1) return null;
    keptCommunities = communities.slice(0, budget - 1);
    overflowFiles = [...isolatedFiles];
    for (const extra of communities.slice(budget - 1)) {
      for (const file of extra.files) overflowFiles.push(file);
    }
    overflowKind = 'other';
  }

  const usedIds = new Set<string>();
  const result: TrieNode[] = [];
  for (const community of keptCommunities) {
    const baseId = `${dirPrefix}#${community.hubLabel}`;
    let candidateId = baseId;
    let suffix = 2;
    while (usedIds.has(candidateId)) {
      candidateId = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidateId);
    result.push(makeCommunityBucketNode(candidateId, dirPrefix, false, community.files, dirNode.children));
  }

  if (overflowKind !== 'none' && overflowFiles.length > 0) {
    const suffix = overflowKind === 'isolated' ? '(isolated)' : '(other)';
    const bucketKey = dirNode.key ? `${dirNode.key}/${suffix}` : suffix;
    result.push(makeCommunityBucketNode(bucketKey, dirPrefix, true, overflowFiles, dirNode.children));
  }

  return result;
}

function fileDir(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash === -1 ? '.' : file.slice(0, slash);
}

function populateStats(
  node: TrieNode,
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  entrySet: ReadonlySet<string>,
  dirStats?: ReadonlyMap<string, { readonly files: number; readonly symbols: number }>,
): void {
  if (node.isFile) {
    node.fileCount = 1;
    node.totalLines = fileLines.get(node.key) ?? 0;
    const decls = declarations.get(node.key);
    if (decls) {
      node.symbolCount = decls.length;
    } else if (dirStats) {
      const stat = dirStats.get(fileDir(node.key));
      node.symbolCount = stat && stat.files > 0 ? stat.symbols / stat.files : 0;
    } else {
      node.symbolCount = 0;
    }
    node.hasEntryPoint = entrySet.has(node.key);
    return;
  }
  let fileCount = 0;
  let totalLines = 0;
  let symbolCount = 0;
  let hasEntryPoint = false;
  for (const child of node.children.values()) {
    populateStats(child, fileLines, declarations, entrySet, dirStats);
    fileCount += child.fileCount;
    totalLines += child.totalLines;
    symbolCount += child.symbolCount;
    if (child.hasEntryPoint) hasEntryPoint = true;
  }
  node.fileCount = fileCount;
  node.totalLines = totalLines;
  node.symbolCount = symbolCount;
  node.hasEntryPoint = hasEntryPoint;
}

function compareSplitPriority(a: TrieNode, b: TrieNode): number {
  if (b.totalLines !== a.totalLines) return b.totalLines - a.totalLines;
  if (b.fileCount !== a.fileCount) return b.fileCount - a.fileCount;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function topSymbolsForCluster(
  cluster: TrieNode,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  hubsByFile: ReadonlyMap<string, readonly { readonly name: string; readonly incomingCount: number }[]>,
): string[] {
  const counts = new Map<string, number>();
  let hasDeclarations = false;
  for (const file of cluster.files) {
    const decls = declarations.get(file);
    if (decls) {
      hasDeclarations = true;
      for (const decl of decls) {
        if (!decl.parentId) {
          counts.set(decl.name, (counts.get(decl.name) ?? 0) + 1);
        }
      }
    }
  }
  if (!hasDeclarations && hubsByFile.size > 0) {
    for (const file of cluster.files) {
      for (const hub of hubsByFile.get(file) ?? []) {
        counts.set(hub.name, (counts.get(hub.name) ?? 0) + Math.max(1, hub.incomingCount));
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, MAX_CLUSTER_TOP_SYMBOLS)
    .map(([name]) => name);
}

export function buildClusterGraph(
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  edges: readonly CrossFileEdge[],
  options: BuildClusterGraphOptions = {},
): ClusterGraph {
  const prefix = normalizePrefix(options.prefix);
  const maxClusters = Math.max(1, options.maxClusters ?? DEFAULT_MAX_CLUSTERS);
  const maxInlineFiles = options.maxInlineFiles ?? maxClusters;
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
  const baseFiles = options.files ? [...options.files] : [...fileLines.keys()];
  const filteredFiles = [...new Set(baseFiles)]
    .filter(file => matchesPrefix(file, prefix))
    .sort();
  const entrySet = new Set((options.entryPoints ?? []).filter(file => matchesPrefix(file, prefix)));
  const entryPoints = [...entrySet].sort();

  if (!filteredFiles.length) {
    return {
      prefix,
      totalFiles: 0,
      totalLines: 0,
      totalSymbols: 0,
      entryPoints,
      clusters: [],
      edges: [],
      cycles: [],
      cycleBreakHints: [],
      unresolvedCount: options.unresolvedCount ?? 0,
    };
  }

  const root = makeTrieNode(prefix, false);
  for (const file of filteredFiles) {
    if (prefix && file === prefix) {
      root.children.set(file, makeTrieNode(file, true));
      continue;
    }
    const rel = prefix && file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : file;
    const parts = rel.split('/');
    let current = root;
    let built = prefix;
    for (let i = 0; i < parts.length - 1; i++) {
      built = built ? `${built}/${parts[i]!}` : parts[i]!;
      let child = current.children.get(built);
      if (!child) {
        child = makeTrieNode(built, false);
        current.children.set(built, child);
      }
      current = child;
    }
    const fileNode = makeTrieNode(file, true);
    current.children.set(file, fileNode);
  }

  const compressedRoot = compressTrie(root);
  populateStats(
    compressedRoot,
    fileLines,
    declarations,
    entrySet,
    options.symbolSummary?.directoryStats,
  );

  const flatClusterThreshold = Math.max(4, Math.floor(maxClusters / 2));
  let active: TrieNode[] = [compressedRoot];
  while (active.length < maxClusters) {
    const splittable = active
      .filter(node => !node.isFile && !node.isOverflow && !node.isCommunity && node.children.size > 0)
      .sort(compareSplitPriority);
    if (!splittable.length) break;

    const fitting = splittable.find(node =>
      active.length - 1 + node.children.size <= maxClusters
      && !(isFlatLeafDirectory(node) && node.children.size > flatClusterThreshold && hasInducedEdges(node, edges)),
    );
    if (fitting) {
      active = active.filter(node => node !== fitting);
      for (const child of fitting.children.values()) active.push(child);
      continue;
    }

    let clusteredAny = false;
    for (const candidate of splittable) {
      if (!isFlatLeafDirectory(candidate)) continue;
      const exceedsBudget = active.length - 1 + candidate.children.size > maxClusters;
      if (candidate.children.size <= flatClusterThreshold && !exceedsBudget) continue;
      const budget = maxClusters - (active.length - 1);
      const communities = clusterFlatDirectory(candidate, edges, budget);
      if (communities?.length) {
        active = active.filter(node => node !== candidate);
        for (const community of communities) active.push(community);
        clusteredAny = true;
        break;
      }
    }
    if (clusteredAny) continue;

    if (active.length === 1 && splittable[0]!.children.size > maxClusters) {
      const only = splittable[0]!;
      const ordered = [...only.children.values()].sort(compareSplitPriority);
      const keep = ordered.slice(0, maxClusters - 1);
      const rest = ordered.slice(maxClusters - 1);
      const overflowKey = only.key ? `${only.key}/(other)` : '(other)';
      const overflow = makeTrieNode(overflowKey, false, true);
      const overflowFiles: string[] = [];
      for (const node of rest) collectSubtreeFiles(node, overflowFiles);
      overflowFiles.sort();
      overflow.files = overflowFiles;
      overflow.fileCount = overflowFiles.length;
      overflow.totalLines = rest.reduce((sum, node) => sum + node.totalLines, 0);
      overflow.symbolCount = rest.reduce((sum, node) => sum + node.symbolCount, 0);
      overflow.hasEntryPoint = rest.some(node => node.hasEntryPoint);
      active = [...keep, overflow];
    }
    break;
  }

  active.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  for (const node of active) {
    if (!node.isOverflow && !node.isCommunity) {
      const collected: string[] = [];
      collectSubtreeFiles(node, collected);
      collected.sort();
      node.files = collected;
    }
  }

  const hubsByFile = new Map<string, { readonly name: string; readonly incomingCount: number }[]>();
  for (const hub of options.symbolSummary?.hubs ?? []) {
    const list = hubsByFile.get(hub.filePath);
    if (list) list.push({ name: hub.name, incomingCount: hub.incomingCount });
    else hubsByFile.set(hub.filePath, [{ name: hub.name, incomingCount: hub.incomingCount }]);
  }

  const fileToCluster = new Map<string, string>();
  const clusters: ClusterNode[] = active.map(node => {
    const clusterId = node.key || '.';
    const clusterPrefix = node.communityPrefix ?? (node.isOverflow ? (prefix || '.') : clusterId);
    for (const file of node.files) fileToCluster.set(file, clusterId);
    const hasSamples = node.isCommunity || (node.isOverflow && node.communityPrefix !== undefined);
    return {
      id: clusterId,
      prefix: clusterPrefix,
      fileCount: node.fileCount,
      totalLines: node.totalLines,
      symbolCount: Math.round(node.symbolCount),
      hasEntryPoint: node.hasEntryPoint,
      topSymbols: topSymbolsForCluster(node, declarations, hubsByFile),
      canDrillDown: !node.isFile && !node.isOverflow && !node.isCommunity && node.fileCount > 1,
      ...(hasSamples ? { sampleFiles: node.files.slice(0, MAX_COMMUNITY_SAMPLE_FILES) } : {}),
    };
  });

  const edgeBuckets = new Map<string, { from: string; to: string; count: number; symbols: Map<string, number> }>();
  for (const edge of edges) {
    const fromCluster = fileToCluster.get(edge.from);
    const toCluster = fileToCluster.get(edge.to);
    if (!fromCluster || !toCluster || fromCluster === toCluster) continue;
    const key = `${fromCluster}\0${toCluster}`;
    let bucket = edgeBuckets.get(key);
    if (!bucket) {
      bucket = { from: fromCluster, to: toCluster, count: 0, symbols: new Map() };
      edgeBuckets.set(key, bucket);
    }
    bucket.count += 1;
    bucket.symbols.set(edge.name, (bucket.symbols.get(edge.name) ?? 0) + 1);
  }

  const allClusterEdges: ClusterEdge[] = [...edgeBuckets.values()]
    .map(bucket => ({
      from: bucket.from,
      to: bucket.to,
      count: bucket.count,
      topSymbols: [...bucket.symbols.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(0, MAX_EDGE_TOP_SYMBOLS)
        .map(([name]) => name),
    }))
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));

  const indexById = new Map(clusters.map((cluster, idx) => [cluster.id, idx]));
  const adjacency: number[][] = clusters.map(() => []);
  for (const edge of allClusterEdges) {
    const fromIdx = indexById.get(edge.from);
    const toIdx = indexById.get(edge.to);
    if (fromIdx !== undefined && toIdx !== undefined) {
      adjacency[fromIdx]!.push(toIdx);
    }
  }
  const indexCycles = findStronglyConnectedCycles(adjacency);
  const cycles = indexCycles.map(component => component.map(idx => clusters[idx]!.id).sort());
  const cycleBreakHints: CycleBreakHint[] = [];
  for (const cycle of cycles) {
    const members = new Set(cycle);
    const internal = allClusterEdges
      .filter(edge => members.has(edge.from) && members.has(edge.to))
      .sort((a, b) => a.count - b.count || (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
    for (const edge of internal.slice(0, MAX_CYCLE_HINTS_PER_CYCLE)) {
      cycleBreakHints.push({
        cycle,
        from: edge.from,
        to: edge.to,
        count: edge.count,
        topSymbols: edge.topSymbols,
      });
    }
  }

  let clusterEdges = allClusterEdges;
  if (allClusterEdges.length > MAX_CLUSTER_EDGES) {
    const hintKeys = new Set(cycleBreakHints.map(hint => `${hint.from}\0${hint.to}`));
    const pinned: ClusterEdge[] = [];
    const rest: ClusterEdge[] = [];
    for (const edge of allClusterEdges) {
      if (hintKeys.has(`${edge.from}\0${edge.to}`)) pinned.push(edge);
      else rest.push(edge);
    }
    rest.sort((a, b) =>
      b.count - a.count
      || (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0),
    );
    const remainingBudget = Math.max(0, MAX_CLUSTER_EDGES - pinned.length);
    clusterEdges = [...pinned, ...rest.slice(0, remainingBudget)]
      .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  }

  let fileDeclarations: Record<string, SourceDeclaration[]> | undefined;
  const allLeaf = active.every(node => node.isFile);
  if (allLeaf && filteredFiles.length <= maxInlineFiles && filteredFiles.every(file => declarations.has(file))) {
    const candidate: Record<string, SourceDeclaration[]> = {};
    for (const file of filteredFiles) {
      candidate[file] = [...(declarations.get(file) ?? [])];
    }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxInlineBytes) {
      fileDeclarations = candidate;
    }
  }

  const totalLines = filteredFiles.reduce((sum, file) => sum + (fileLines.get(file) ?? 0), 0);
  const countedSymbols = clusters.reduce((sum, cluster) => sum + cluster.symbolCount, 0);
  const totalSymbols = countedSymbols > 0
    ? countedSymbols
    : (prefix === '' ? (options.symbolSummary?.totalSymbols ?? 0) : 0);

  return {
    prefix,
    totalFiles: filteredFiles.length,
    totalLines,
    totalSymbols,
    entryPoints,
    clusters,
    edges: clusterEdges,
    cycles,
    cycleBreakHints,
    unresolvedCount: options.unresolvedCount ?? 0,
    ...(fileDeclarations ? { fileDeclarations } : {}),
  };
}

function rangeCoversLine(ranges: readonly SourceRange[], line: number): boolean {
  return ranges.some(range => range.start <= line && line <= range.end);
}

function rangeOverlapsSpan(ranges: readonly SourceRange[], startLine: number, endLine: number): boolean {
  return ranges.some(range => range.start <= endLine && startLine <= range.end);
}

export function buildUnitGraph(
  unitFiles: readonly string[],
  unitRanges: readonly SourceRange[] | undefined,
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  edges: readonly CrossFileEdge[],
  entryPoints: readonly string[] = [],
): UnitSourceGraph {
  const orderedFiles = [...new Set(unitFiles)].sort();
  const unitFileSet = new Set(orderedFiles);
  const rangesByFile = new Map<string, SourceRange[]>();
  for (const range of unitRanges ?? []) {
    const list = rangesByFile.get(range.path);
    if (list) list.push(range);
    else rangesByFile.set(range.path, [range]);
  }

  const files: Record<string, number> = {};
  const filteredDeclarations: Record<string, SourceDeclaration[]> = {};
  for (const file of orderedFiles) {
    files[file] = fileLines.get(file) ?? 0;
    const rawDecls = declarations.get(file) ?? [];
    const fileRanges = rangesByFile.get(file);
    filteredDeclarations[file] = fileRanges?.length
      ? rawDecls.filter(decl => rangeOverlapsSpan(fileRanges, decl.startLine, decl.endLine))
      : [...rawDecls];
  }

  const lineOwned = (file: string, line: number): boolean => {
    if (!unitFileSet.has(file)) return false;
    const fileRanges = rangesByFile.get(file);
    return !fileRanges?.length || rangeCoversLine(fileRanges, line);
  };

  const targetOwned = (edge: CrossFileEdge): boolean => {
    if (!unitFileSet.has(edge.to)) return false;
    const fileRanges = rangesByFile.get(edge.to);
    if (!fileRanges?.length) return true;
    const targetDecls = declarations.get(edge.to) ?? [];
    if (edge.targetId) {
      const matched = targetDecls.find(decl => decl.id === edge.targetId);
      if (matched) return rangeOverlapsSpan(fileRanges, matched.startLine, matched.endLine);
    }
    const named = targetDecls.filter(decl => decl.name === edge.name);
    if (named.length > 0) {
      return named.some(decl => rangeOverlapsSpan(fileRanges, decl.startLine, decl.endLine));
    }
    return false;
  };

  const internalMap = new Map<string, { from: string; to: string; kind: string; name: string; lines: Set<number> }>();
  const seamMap = new Map<string, { direction: 'outbound' | 'inbound'; from: string; to: string; kind: string; name: string; lines: Set<number> }>();

  for (const edge of edges) {
    const fromOwned = lineOwned(edge.from, edge.line);
    const toOwned = targetOwned(edge);
    if (fromOwned && toOwned) {
      const key = `${edge.from}\0${edge.to}\0${edge.kind}\0${edge.name}`;
      let entry = internalMap.get(key);
      if (!entry) {
        entry = { from: edge.from, to: edge.to, kind: edge.kind, name: edge.name, lines: new Set() };
        internalMap.set(key, entry);
      }
      entry.lines.add(edge.line);
    } else if (fromOwned || toOwned) {
      const direction = fromOwned ? 'outbound' : 'inbound';
      const key = `${direction}\0${edge.from}\0${edge.to}\0${edge.kind}\0${edge.name}`;
      let entry = seamMap.get(key);
      if (!entry) {
        entry = { direction, from: edge.from, to: edge.to, kind: edge.kind, name: edge.name, lines: new Set() };
        seamMap.set(key, entry);
      }
      entry.lines.add(edge.line);
    }
  }

  const sortKey = (a: { from: string; to: string; kind: string; name: string }) =>
    `${a.from}\0${a.to}\0${a.kind}\0${a.name}`;

  const internalEdges: UnitInternalEdge[] = [...internalMap.values()]
    .map(entry => ({
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
      name: entry.name,
      lines: [...entry.lines].sort((a, b) => a - b).slice(0, MAX_EDGE_SAMPLE_LINES),
    }))
    .sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0))
    .slice(0, MAX_UNIT_INTERNAL_EDGES);

  const allBoundarySeams: UnitBoundarySeam[] = [...seamMap.values()]
    .map(entry => ({
      direction: entry.direction,
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
      name: entry.name,
      lines: [...entry.lines].sort((a, b) => a - b).slice(0, MAX_EDGE_SAMPLE_LINES),
    }))
    .sort((a, b) => {
      const ak = `${a.direction}\0${sortKey(a)}`;
      const bk = `${b.direction}\0${sortKey(b)}`;
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });

  let boundarySeams = allBoundarySeams;
  if (allBoundarySeams.length > MAX_UNIT_BOUNDARY_SEAMS) {
    const outbound = allBoundarySeams.filter(seam => seam.direction === 'outbound');
    const inbound = allBoundarySeams.filter(seam => seam.direction === 'inbound');
    const keptOutbound = outbound.slice(0, Math.min(outbound.length, Math.floor(MAX_UNIT_BOUNDARY_SEAMS * 0.6)));
    const inboundBudget = MAX_UNIT_BOUNDARY_SEAMS - keptOutbound.length;
    const seenTargets = new Set<string>();
    const diverseInbound: UnitBoundarySeam[] = [];
    const extraInbound: UnitBoundarySeam[] = [];
    for (const seam of inbound) {
      const targetKey = `${seam.to}\0${seam.kind}\0${seam.name}`;
      if (!seenTargets.has(targetKey)) {
        seenTargets.add(targetKey);
        diverseInbound.push(seam);
      } else {
        extraInbound.push(seam);
      }
    }
    const keptInbound = [
      ...diverseInbound.slice(0, inboundBudget),
      ...extraInbound.slice(0, Math.max(0, inboundBudget - diverseInbound.length)),
    ];
    boundarySeams = [...keptOutbound, ...keptInbound].sort((a, b) => {
      const ak = `${a.direction}\0${sortKey(a)}`;
      const bk = `${b.direction}\0${sortKey(b)}`;
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
  }

  return {
    files,
    entryPoints: entryPoints.filter(file => unitFileSet.has(file)).sort(),
    declarations: filteredDeclarations,
    internalEdges,
    boundarySeams,
  };
}
