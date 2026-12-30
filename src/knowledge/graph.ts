import {
  compareText,
  type ClusterEdge,
  type ClusterGraph,
  type ClusterNode,
  type CrossFileEdge,
  type FileGraphEdge,
  type SourceDeclaration,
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

export interface BuildClusterGraphOptions {
  readonly files?: readonly string[];
  readonly prefix?: string;
  readonly entryPoints?: readonly string[];
  readonly maxClusters?: number;
  readonly totalSymbols?: number;
  readonly unresolvedCount?: number;
  readonly maxInlineFiles?: number;
  readonly maxInlineBytes?: number;
}

interface TrieNode {
  key: string;
  isFile: boolean;
  isOverflow: boolean;
  files: string[];
  fileCount: number;
  totalLines: number;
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

function makeTrieNode(key: string, isFile: boolean, isOverflow = false): TrieNode {
  return {
    key,
    isFile,
    isOverflow,
    files: [],
    fileCount: 0,
    totalLines: 0,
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
  return node.children.size === 1 ? node.children.values().next().value! : node;
}

function collectSubtreeFiles(node: TrieNode, out: string[]): void {
  if (node.isOverflow) {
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

function populateStats(
  node: TrieNode,
  fileLines: ReadonlyMap<string, number>,
  entrySet: ReadonlySet<string>,
): void {
  if (node.isFile) {
    node.fileCount = 1;
    node.totalLines = fileLines.get(node.key) ?? 0;
    node.hasEntryPoint = entrySet.has(node.key);
    return;
  }
  let fileCount = 0;
  let totalLines = 0;
  let hasEntryPoint = false;
  for (const child of node.children.values()) {
    populateStats(child, fileLines, entrySet);
    fileCount += child.fileCount;
    totalLines += child.totalLines;
    if (child.hasEntryPoint) hasEntryPoint = true;
  }
  node.fileCount = fileCount;
  node.totalLines = totalLines;
  node.hasEntryPoint = hasEntryPoint;
}

function compareSplitPriority(a: TrieNode, b: TrieNode): number {
  return b.totalLines - a.totalLines || b.fileCount - a.fileCount || compareText(a.key, b.key);
}

export function buildClusterGraph(
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  edges: readonly FileGraphEdge[],
  options: BuildClusterGraphOptions = {},
): ClusterGraph {
  const prefix = normalizePrefix(options.prefix);
  const maxClusters = Math.max(1, options.maxClusters ?? DEFAULT_MAX_CLUSTERS);
  const maxInlineFiles = options.maxInlineFiles ?? maxClusters;
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
  const baseFiles = options.files ? [...options.files] : [...fileLines.keys()];
  const filteredFiles = [...new Set(baseFiles)]
    .filter(file => matchesPrefix(file, prefix))
    .sort(compareText);
  const entrySet = new Set((options.entryPoints ?? []).filter(file => matchesPrefix(file, prefix)));
  const entryPoints = [...entrySet].sort(compareText);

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
    current.children.set(file, makeTrieNode(file, true));
  }

  const compressedRoot = compressTrie(root);
  populateStats(compressedRoot, fileLines, entrySet);

  let active: TrieNode[] = [compressedRoot];
  while (active.length < maxClusters) {
    const splittable = active
      .filter(node => !node.isFile && !node.isOverflow && node.children.size > 0)
      .sort(compareSplitPriority);
    if (!splittable.length) break;

    const fitting = splittable.find(node => active.length - 1 + node.children.size <= maxClusters);
    if (fitting) {
      active = active.filter(node => node !== fitting);
      for (const child of fitting.children.values()) active.push(child);
      continue;
    }

    if (active.length === 1 && splittable[0]!.children.size > maxClusters) {
      const only = splittable[0]!;
      const ordered = [...only.children.values()].sort(compareSplitPriority);
      const keep = ordered.slice(0, maxClusters - 1);
      const rest = ordered.slice(maxClusters - 1);
      const overflow = makeTrieNode(only.key ? `${only.key}/(other)` : '(other)', false, true);
      for (const node of rest) collectSubtreeFiles(node, overflow.files);
      overflow.files.sort(compareText);
      overflow.fileCount = overflow.files.length;
      overflow.totalLines = rest.reduce((sum, node) => sum + node.totalLines, 0);
      overflow.hasEntryPoint = rest.some(node => node.hasEntryPoint);
      active = [...keep, overflow];
    }
    break;
  }

  active.sort((a, b) => compareText(a.key, b.key));
  for (const node of active) {
    if (!node.isOverflow) {
      collectSubtreeFiles(node, node.files);
      node.files.sort(compareText);
    }
  }

  const fileToCluster = new Map<string, string>();
  const clusters: ClusterNode[] = active.map(node => {
    const clusterId = node.key || '.';
    const clusterPrefix = node.isOverflow ? (prefix || '.') : clusterId;
    for (const file of node.files) fileToCluster.set(file, clusterId);
    return {
      id: clusterId,
      prefix: clusterPrefix,
      fileCount: node.fileCount,
      totalLines: node.totalLines,
      hasEntryPoint: node.hasEntryPoint,
      canDrillDown: !node.isFile && !node.isOverflow && node.fileCount > 1,
    };
  });

  const edgeBuckets = new Map<string, { from: string; to: string; count: number }>();
  for (const edge of edges) {
    const fromCluster = fileToCluster.get(edge.from);
    const toCluster = fileToCluster.get(edge.to);
    if (!fromCluster || !toCluster || fromCluster === toCluster) continue;
    const key = `${fromCluster}\0${toCluster}`;
    let bucket = edgeBuckets.get(key);
    if (!bucket) {
      bucket = { from: fromCluster, to: toCluster, count: 0 };
      edgeBuckets.set(key, bucket);
    }
    bucket.count += edge.weight;
  }

  const allClusterEdges: ClusterEdge[] = [...edgeBuckets.values()]
    .sort((a, b) => compareText(a.from, b.from) || compareText(a.to, b.to));

  const indexById = new Map(clusters.map((cluster, idx) => [cluster.id, idx]));
  const adjacency: number[][] = clusters.map(() => []);
  for (const edge of allClusterEdges) {
    const fromIdx = indexById.get(edge.from);
    const toIdx = indexById.get(edge.to);
    if (fromIdx !== undefined && toIdx !== undefined) adjacency[fromIdx]!.push(toIdx);
  }
  const cycles = findStronglyConnectedCycles(adjacency)
    .map(component => component.map(idx => clusters[idx]!.id).sort(compareText));

  const clusterEdges = allClusterEdges.length <= MAX_CLUSTER_EDGES
    ? allClusterEdges
    : [...allClusterEdges]
        .sort((a, b) => b.count - a.count || compareText(a.from, b.from) || compareText(a.to, b.to))
        .slice(0, MAX_CLUSTER_EDGES)
        .sort((a, b) => compareText(a.from, b.from) || compareText(a.to, b.to));

  let fileDeclarations: Record<string, SourceDeclaration[]> | undefined;
  if (
    active.every(node => node.isFile)
    && filteredFiles.length <= maxInlineFiles
    && filteredFiles.every(file => declarations.has(file))
  ) {
    const candidate: Record<string, SourceDeclaration[]> = {};
    for (const file of filteredFiles) {
      candidate[file] = [...(declarations.get(file) ?? [])];
    }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxInlineBytes) {
      fileDeclarations = candidate;
    }
  }

  const totalLines = filteredFiles.reduce((sum, file) => sum + (fileLines.get(file) ?? 0), 0);
  const declSymbols = filteredFiles.reduce((sum, file) => sum + (declarations.get(file)?.length ?? 0), 0);
  const totalSymbols = declSymbols > 0 ? declSymbols : (options.totalSymbols ?? 0);

  return {
    prefix,
    totalFiles: filteredFiles.length,
    totalLines,
    totalSymbols,
    entryPoints,
    clusters,
    edges: clusterEdges,
    cycles,
    unresolvedCount: options.unresolvedCount ?? 0,
    ...(fileDeclarations ? { fileDeclarations } : {}),
  };
}

export function buildUnitGraph(
  unitFiles: readonly string[],
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  edges: readonly CrossFileEdge[],
  entryPoints: readonly string[] = [],
): UnitSourceGraph {
  const orderedFiles = [...new Set(unitFiles)].sort(compareText);
  const unitFileSet = new Set(orderedFiles);

  const files: Record<string, number> = {};
  const unitDeclarations: Record<string, SourceDeclaration[]> = {};
  for (const file of orderedFiles) {
    files[file] = fileLines.get(file) ?? 0;
    unitDeclarations[file] = [...(declarations.get(file) ?? [])];
  }

  const internalMap = new Map<string, { from: string; to: string; kind: string; name: string; lines: Set<number> }>();
  const seamMap = new Map<string, { direction: 'outbound' | 'inbound'; from: string; to: string; kind: string; name: string; lines: Set<number> }>();

  for (const edge of edges) {
    const fromOwned = unitFileSet.has(edge.from);
    const toOwned = unitFileSet.has(edge.to);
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

  const edgeKey = (a: { from: string; to: string; kind: string; name: string }) =>
    `${a.from}\0${a.to}\0${a.kind}\0${a.name}`;

  const internalEdges: UnitInternalEdge[] = [...internalMap.values()]
    .map(entry => ({
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
      name: entry.name,
      lines: [...entry.lines].sort((a, b) => a - b).slice(0, MAX_EDGE_SAMPLE_LINES),
    }))
    .sort((a, b) => compareText(edgeKey(a), edgeKey(b)))
    .slice(0, MAX_UNIT_INTERNAL_EDGES);

  const boundarySeams: UnitBoundarySeam[] = [...seamMap.values()]
    .map(entry => ({
      direction: entry.direction,
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
      name: entry.name,
      lines: [...entry.lines].sort((a, b) => a - b).slice(0, MAX_EDGE_SAMPLE_LINES),
    }))
    .sort((a, b) => compareText(`${a.direction}\0${edgeKey(a)}`, `${b.direction}\0${edgeKey(b)}`))
    .slice(0, MAX_UNIT_BOUNDARY_SEAMS);

  return {
    files,
    entryPoints: entryPoints.filter(file => unitFileSet.has(file)).sort(compareText),
    declarations: unitDeclarations,
    internalEdges,
    boundarySeams,
  };
}
