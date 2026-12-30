import { createHash } from 'node:crypto';
import {
  compareText,
  type ClusterEdge,
  type ClusterGraph,
  type ClusterNode,
  type ClusterScopeStep,
  type CrossFileEdge,
  type FileGraphEdge,
  type SourceDeclaration,
  type UnitBoundarySeam,
  type UnitInternalEdge,
  type UnitSourceGraph,
} from '../contracts.ts';

export const SYMBOL_CLUSTER_FILE_LIMIT = 250;
export const DEFAULT_MAX_CLUSTERS = 120;
export const DEFAULT_MAX_INLINE_BYTES = 48 * 1024;
export const MAX_CLUSTER_EDGES = 400;
export const MAX_UNIT_INTERNAL_EDGES = 400;
export const MAX_UNIT_BOUNDARY_SEAMS = 250;
const MAX_EDGE_SAMPLE_LINES = 10;
const MAX_HUB_SYMBOLS = 5;
const MAX_SAMPLE_FILES = 8;
const MAX_LOUVAIN_PASSES = 20;
const MODULARITY_EPSILON = 1e-12;

export interface HubSymbolHint {
  readonly file: string;
  readonly name: string;
  readonly incomingCount: number;
}

export interface BuildClusterGraphOptions {
  readonly files?: readonly string[];
  readonly clusterPath?: readonly string[];
  readonly entryPoints?: readonly string[];
  readonly maxClusters?: number;
  readonly totalSymbols?: number;
  readonly unresolvedCount?: number;
  readonly maxInlineFiles?: number;
  readonly maxInlineBytes?: number;
  readonly fileOwners?: ReadonlyMap<string, readonly string[]>;
  readonly symbolEdges?: readonly CrossFileEdge[];
  readonly hubHints?: readonly HubSymbolHint[];
}

export interface ClusterGraphPartition {
  readonly graph: ClusterGraph;
  readonly memberFilesByCluster: ReadonlyMap<string, readonly string[]>;
  readonly primaryFilesByCluster: ReadonlyMap<string, readonly string[]>;
}

interface GraphEntity {
  readonly id: string;
  readonly label: string;
  readonly kind: 'symbol' | 'file';
  readonly file: string;
  readonly lines: number;
  readonly symbolCount: number;
  readonly hubNames: readonly string[];
}

interface WeightedEdge {
  readonly from: number;
  readonly to: number;
  readonly weight: number;
}

interface CommunityGroup {
  readonly id: string;
  readonly label: string;
  readonly kind: 'community' | 'symbol' | 'file';
  readonly entities: readonly GraphEntity[];
  readonly entityIndices: readonly number[];
  readonly isOverflow: boolean;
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

function communityHashId(entityIds: readonly string[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([...entityIds].sort(compareText)))
    .digest('hex')
    .slice(0, 8);
  return `c-${digest}`;
}

function buildEntitiesAndEdges(
  files: readonly string[],
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  symbolEdges: readonly CrossFileEdge[] | undefined,
  fileEdges: readonly FileGraphEdge[],
  hubHints: readonly HubSymbolHint[] | undefined,
): { readonly entities: GraphEntity[]; readonly edges: WeightedEdge[] } {
  const hasDeclarations = files.some(file => (declarations.get(file)?.length ?? 0) > 0);
  const hintsByFile = new Map<string, HubSymbolHint[]>();
  for (const hint of hubHints ?? []) {
    const list = hintsByFile.get(hint.file);
    if (list) list.push(hint);
    else hintsByFile.set(hint.file, [hint]);
  }
  for (const list of hintsByFile.values()) {
    list.sort((a, b) => b.incomingCount - a.incomingCount || compareText(a.name, b.name));
  }

  const entities: GraphEntity[] = [];
  const declToEntityIndex = new Map<string, number>();
  const primaryEntityByFile = new Map<string, number>();

  if (hasDeclarations) {
    for (const file of files) {
      const decls = declarations.get(file) ?? [];
      if (!decls.length) {
        const idx = entities.length;
        const fileHints = (hintsByFile.get(file) ?? []).map(h => h.name);
        entities.push({
          id: `file:${file}`,
          label: fileHints[0] ?? file,
          kind: 'file',
          file,
          lines: fileLines.get(file) ?? 0,
          symbolCount: 0,
          hubNames: fileHints.slice(0, MAX_HUB_SYMBOLS),
        });
        primaryEntityByFile.set(file, idx);
        continue;
      }

      const byId = new Map(decls.map(decl => [decl.id, decl]));
      const rootCache = new Map<string, SourceDeclaration>();
      const rootOf = (decl: SourceDeclaration): SourceDeclaration => {
        const cached = rootCache.get(decl.id);
        if (cached) return cached;
        const visiting = new Set<string>();
        let current = decl;
        while (current.parentId && byId.has(current.parentId) && !visiting.has(current.id)) {
          visiting.add(current.id);
          current = byId.get(current.parentId)!;
        }
        rootCache.set(decl.id, current);
        return current;
      };

      const memberCounts = new Map<string, number>();
      const roots: SourceDeclaration[] = [];
      for (const decl of decls) {
        const root = rootOf(decl);
        const count = memberCounts.get(root.id) ?? 0;
        if (count === 0) roots.push(root);
        memberCounts.set(root.id, count + 1);
      }
      roots.sort((a, b) => a.startLine - b.startLine || compareText(a.id, b.id));

      const rootEntityIndex = new Map<string, number>();
      let bestIdx = -1;
      let bestLines = -1;
      for (const root of roots) {
        const idx = entities.length;
        const lines = Math.max(1, root.endLine - root.startLine + 1);
        const label = root.qualifiedName ?? root.name;
        entities.push({
          id: root.id,
          label,
          kind: 'symbol',
          file,
          lines,
          symbolCount: memberCounts.get(root.id) ?? 1,
          hubNames: [label],
        });
        rootEntityIndex.set(root.id, idx);
        if (lines > bestLines) {
          bestLines = lines;
          bestIdx = idx;
        }
      }
      if (bestIdx >= 0) primaryEntityByFile.set(file, bestIdx);
      for (const decl of decls) {
        const root = rootOf(decl);
        const idx = rootEntityIndex.get(root.id);
        if (idx !== undefined) declToEntityIndex.set(decl.id, idx);
      }
    }
  } else {
    for (const file of files) {
      const idx = entities.length;
      const fileHints = (hintsByFile.get(file) ?? []).map(h => h.name);
      entities.push({
        id: `file:${file}`,
        label: fileHints[0] ?? file,
        kind: 'file',
        file,
        lines: fileLines.get(file) ?? 0,
        symbolCount: 0,
        hubNames: fileHints.slice(0, MAX_HUB_SYMBOLS),
      });
      primaryEntityByFile.set(file, idx);
    }
  }

  const edgeWeights = new Map<string, WeightedEdge>();
  const addEdge = (from: number, to: number, weight: number) => {
    if (from === to || weight <= 0) return;
    const key = `${from}\0${to}`;
    const existing = edgeWeights.get(key);
    if (existing) edgeWeights.set(key, { from, to, weight: existing.weight + weight });
    else edgeWeights.set(key, { from, to, weight });
  };

  if (hasDeclarations && symbolEdges?.length) {
    for (const edge of symbolEdges) {
      const fromIdx = (edge.sourceId ? declToEntityIndex.get(edge.sourceId) : undefined)
        ?? primaryEntityByFile.get(edge.from);
      const toIdx = (edge.targetId ? declToEntityIndex.get(edge.targetId) : undefined)
        ?? primaryEntityByFile.get(edge.to);
      if (fromIdx === undefined || toIdx === undefined) continue;
      addEdge(fromIdx, toIdx, 1);
    }
  } else {
    for (const edge of fileEdges) {
      const fromIdx = primaryEntityByFile.get(edge.from);
      const toIdx = primaryEntityByFile.get(edge.to);
      if (fromIdx === undefined || toIdx === undefined) continue;
      addEdge(fromIdx, toIdx, edge.weight);
    }
  }

  const edges = [...edgeWeights.values()].sort((a, b) => a.from - b.from || a.to - b.to);
  return { entities, edges };
}

function louvainPhaseOne(nodeCount: number, directedEdges: readonly WeightedEdge[]): number[] {
  const community = Array.from({ length: nodeCount }, (_, i) => i);
  if (nodeCount <= 1 || !directedEdges.length) return community;

  const undirected: Map<number, number>[] = Array.from({ length: nodeCount }, () => new Map<number, number>());
  let totalWeight = 0;
  for (const edge of directedEdges) {
    if (edge.from === edge.to || edge.weight <= 0) continue;
    undirected[edge.from]!.set(edge.to, (undirected[edge.from]!.get(edge.to) ?? 0) + edge.weight);
    undirected[edge.to]!.set(edge.from, (undirected[edge.to]!.get(edge.from) ?? 0) + edge.weight);
    totalWeight += 2 * edge.weight;
  }
  if (totalWeight <= 0) return community;

  const nodeDegree = new Float64Array(nodeCount);
  const commTot = new Float64Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    let deg = 0;
    for (const w of undirected[i]!.values()) deg += w;
    nodeDegree[i] = deg;
    commTot[i] = deg;
  }

  for (let pass = 0; pass < MAX_LOUVAIN_PASSES; pass++) {
    let moved = false;
    for (let i = 0; i < nodeCount; i++) {
      const ki = nodeDegree[i]!;
      if (ki <= 0) continue;
      const currentComm = community[i]!;
      commTot[currentComm] = commTot[currentComm]! - ki;

      const neighborWeights = new Map<number, number>();
      for (const [neighbor, weight] of undirected[i]!) {
        const targetComm = community[neighbor]!;
        neighborWeights.set(targetComm, (neighborWeights.get(targetComm) ?? 0) + weight);
      }

      const currentIn = neighborWeights.get(currentComm) ?? 0;
      const currentGain = currentIn - (ki * commTot[currentComm]!) / totalWeight;
      let bestComm = currentComm;
      let bestGain = currentGain;

      const candidateComms = [...neighborWeights.keys()].sort((a, b) => a - b);
      for (const candidate of candidateComms) {
        if (candidate === currentComm) continue;
        const gain = neighborWeights.get(candidate)! - (ki * commTot[candidate]!) / totalWeight;
        if (gain > bestGain + MODULARITY_EPSILON || (Math.abs(gain - bestGain) <= MODULARITY_EPSILON && gain > currentGain + MODULARITY_EPSILON && candidate < bestComm)) {
          bestGain = gain;
          bestComm = candidate;
        }
      }

      community[i] = bestComm;
      commTot[bestComm] = commTot[bestComm]! + ki;
      if (bestComm !== currentComm) moved = true;
    }
    if (!moved) break;
  }

  const remap = new Map<number, number>();
  return community.map(c => {
    let next = remap.get(c);
    if (next === undefined) {
      next = remap.size;
      remap.set(c, next);
    }
    return next;
  });
}

function contractEdges(edges: readonly WeightedEdge[], membership: readonly number[]): WeightedEdge[] {
  const buckets = new Map<string, WeightedEdge>();
  for (const edge of edges) {
    const from = membership[edge.from]!;
    const to = membership[edge.to]!;
    if (from === to) continue;
    const key = `${from}\0${to}`;
    const existing = buckets.get(key);
    if (existing) buckets.set(key, { from, to, weight: existing.weight + edge.weight });
    else buckets.set(key, { from, to, weight: edge.weight });
  }
  return [...buckets.values()].sort((a, b) => a.from - b.from || a.to - b.to);
}

function makeCommunityLabelAndHubs(
  entities: readonly GraphEntity[],
  inboundByEntity: ReadonlyMap<number, number>,
  entityIndices: readonly number[],
): { readonly label: string; readonly hubSymbols: string[] } {
  const ranked = entityIndices
    .map(idx => ({ entity: entities[idx]!, inbound: inboundByEntity.get(idx) ?? 0 }))
    .sort((a, b) =>
      b.inbound - a.inbound
      || b.entity.lines - a.entity.lines
      || compareText(a.entity.label, b.entity.label),
    );
  const hubs: string[] = [];
  for (const item of ranked) {
    for (const name of item.entity.hubNames) {
      if (!hubs.includes(name)) hubs.push(name);
      if (hubs.length >= MAX_HUB_SYMBOLS) break;
    }
    if (hubs.length >= MAX_HUB_SYMBOLS) break;
  }
  const label = hubs[0] ?? ranked[0]?.entity.label ?? 'cluster';
  return { label, hubSymbols: hubs };
}

function partitionEntitiesIntoGroups(
  entities: readonly GraphEntity[],
  directedEdges: readonly WeightedEdge[],
  inboundByEntity: ReadonlyMap<number, number>,
  maxClusters: number,
): CommunityGroup[] {
  const makeLeafGroup = (idx: number): CommunityGroup => {
    const entity = entities[idx]!;
    return {
      id: entity.id,
      label: entity.label,
      kind: entity.kind,
      entities: [entity],
      entityIndices: [idx],
      isOverflow: false,
    };
  };

  if (entities.length <= 1) {
    return entities.length === 1 ? [makeLeafGroup(0)] : [];
  }

  let membership = louvainPhaseOne(entities.length, directedEdges);
  let communityCount = new Set(membership).size;

  if (communityCount === 1) {
    if (entities.length <= maxClusters) {
      return entities.map((_, idx) => makeLeafGroup(idx));
    }
    const ordered = entities
      .map((entity, idx) => ({ entity, idx }))
      .sort((a, b) => b.entity.lines - a.entity.lines || compareText(a.entity.id, b.entity.id));
    const keep = ordered.slice(0, maxClusters - 1).map(item => makeLeafGroup(item.idx));
    const rest = ordered.slice(maxClusters - 1);
    const restEntities = rest.map(item => item.entity);
    const restIndices = rest.map(item => item.idx);
    const overflow: CommunityGroup = {
      id: communityHashId(restEntities.map(e => e.id)),
      label: '(other)',
      kind: 'community',
      entities: restEntities,
      entityIndices: restIndices,
      isOverflow: true,
    };
    return [...keep, overflow];
  }

  let superEdges = contractEdges(directedEdges, membership);
  while (communityCount > maxClusters) {
    const nextSuper = louvainPhaseOne(communityCount, superEdges);
    const nextCount = new Set(nextSuper).size;
    if (nextCount >= communityCount) break;
    membership = membership.map(c => nextSuper[c]!);
    communityCount = nextCount;
    superEdges = contractEdges(directedEdges, membership);
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < entities.length; i++) {
    const comm = membership[i]!;
    const list = buckets.get(comm);
    if (list) list.push(i);
    else buckets.set(comm, [i]);
  }

  const active = new Map<number, number[]>(buckets);
  while (active.size > maxClusters) {
    const edgeBetween = new Map<string, { readonly a: number; readonly b: number; readonly weight: number }>();
    const commOf = new Map<number, number>();
    for (const [cid, members] of active) {
      for (const idx of members) commOf.set(idx, cid);
    }
    for (const edge of directedEdges) {
      const ca = commOf.get(edge.from);
      const cb = commOf.get(edge.to);
      if (ca === undefined || cb === undefined || ca === cb) continue;
      const a = Math.min(ca, cb);
      const b = Math.max(ca, cb);
      const key = `${a}\0${b}`;
      const prev = edgeBetween.get(key);
      if (prev) edgeBetween.set(key, { a, b, weight: prev.weight + edge.weight });
      else edgeBetween.set(key, { a, b, weight: edge.weight });
    }
    if (!edgeBetween.size) break;
    const best = [...edgeBetween.values()].sort((x, y) => y.weight - x.weight || x.a - y.a || x.b - y.b)[0]!;
    const merged = [...active.get(best.a)!, ...active.get(best.b)!].sort((x, y) => x - y);
    active.set(best.a, merged);
    active.delete(best.b);
  }

  const rawGroups = [...active.values()].map(indices => {
    const groupEntities = indices.map(idx => entities[idx]!);
    const totalLines = groupEntities.reduce((sum, e) => sum + e.lines, 0);
    return { indices, groupEntities, totalLines };
  });

  if (rawGroups.length > maxClusters) {
    rawGroups.sort((a, b) =>
      b.totalLines - a.totalLines
      || b.groupEntities.length - a.groupEntities.length
      || compareText(a.groupEntities[0]!.id, b.groupEntities[0]!.id),
    );
    const keep = rawGroups.slice(0, maxClusters - 1);
    const rest = rawGroups.slice(maxClusters - 1);
    const mergedIndices = rest.flatMap(g => g.indices).sort((a, b) => a - b);
    const mergedEntities = mergedIndices.map(idx => entities[idx]!);
    rawGroups.length = 0;
    for (const item of keep) rawGroups.push(item);
    rawGroups.push({
      indices: mergedIndices,
      groupEntities: mergedEntities,
      totalLines: mergedEntities.reduce((sum, e) => sum + e.lines, 0),
    });
  }

  const groups: CommunityGroup[] = rawGroups.map(({ indices, groupEntities }) => {
    if (groupEntities.length === 1) return makeLeafGroup(indices[0]!);
    const { label } = makeCommunityLabelAndHubs(entities, inboundByEntity, indices);
    return {
      id: communityHashId(groupEntities.map(e => e.id)),
      label,
      kind: 'community',
      entities: groupEntities,
      entityIndices: indices,
      isOverflow: false,
    };
  });

  groups.sort((a, b) => {
    const aLines = a.entities.reduce((sum, e) => sum + e.lines, 0);
    const bLines = b.entities.reduce((sum, e) => sum + e.lines, 0);
    return bLines - aLines || compareText(a.label, b.label) || compareText(a.id, b.id);
  });
  return groups;
}

export function buildClusterGraphPartition(
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  edges: readonly FileGraphEdge[],
  options: BuildClusterGraphOptions = {},
): ClusterGraphPartition {
  const maxClusters = Math.max(1, options.maxClusters ?? DEFAULT_MAX_CLUSTERS);
  const maxInlineFiles = options.maxInlineFiles ?? maxClusters;
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
  const baseFiles = options.files ? [...options.files] : [...fileLines.keys()];
  const orderedFiles = [...new Set(baseFiles)].sort(compareText);
  const entrySet = new Set(options.entryPoints ?? []);

  if (!orderedFiles.length) {
    return {
      graph: {
        scope: [],
        totalFiles: 0,
        totalLines: 0,
        totalSymbols: 0,
        entryPoints: [],
        clusters: [],
        edges: [],
        cycles: [],
        unresolvedCount: options.unresolvedCount ?? 0,
      },
      memberFilesByCluster: new Map(),
      primaryFilesByCluster: new Map(),
    };
  }

  let { entities, edges: directedEdges } = buildEntitiesAndEdges(
    orderedFiles,
    fileLines,
    declarations,
    options.symbolEdges,
    edges,
    options.hubHints,
  );

  const scope: ClusterScopeStep[] = [];
  for (const targetClusterId of options.clusterPath ?? []) {
    const inbound = new Map<number, number>();
    for (const edge of directedEdges) {
      inbound.set(edge.to, (inbound.get(edge.to) ?? 0) + edge.weight);
    }
    const groups = partitionEntitiesIntoGroups(entities, directedEdges, inbound, maxClusters);
    const matched = groups.find(group => group.id === targetClusterId);
    if (!matched) {
      return {
        graph: {
          scope,
          totalFiles: 0,
          totalLines: 0,
          totalSymbols: 0,
          entryPoints: [],
          clusters: [],
          edges: [],
          cycles: [],
          unresolvedCount: options.unresolvedCount ?? 0,
        },
        memberFilesByCluster: new Map(),
        primaryFilesByCluster: new Map(),
      };
    }
    scope.push({ id: matched.id, label: matched.label });
    const oldToNew = new Map<number, number>();
    const nextEntities: GraphEntity[] = [];
    for (const oldIdx of matched.entityIndices) {
      oldToNew.set(oldIdx, nextEntities.length);
      nextEntities.push(entities[oldIdx]!);
    }
    const nextEdges: WeightedEdge[] = [];
    for (const edge of directedEdges) {
      const nextFrom = oldToNew.get(edge.from);
      const nextTo = oldToNew.get(edge.to);
      if (nextFrom !== undefined && nextTo !== undefined && nextFrom !== nextTo) {
        nextEdges.push({ from: nextFrom, to: nextTo, weight: edge.weight });
      }
    }
    entities = nextEntities;
    directedEdges = nextEdges;
  }

  const inboundByEntity = new Map<number, number>();
  for (const edge of directedEdges) {
    inboundByEntity.set(edge.to, (inboundByEntity.get(edge.to) ?? 0) + edge.weight);
  }

  const groups = partitionEntitiesIntoGroups(entities, directedEdges, inboundByEntity, maxClusters);
  const entityToClusterId = new Map<number, string>();
  const memberFilesByCluster = new Map<string, readonly string[]>();
  const fileLineShareByCluster = new Map<string, Map<string, number>>();
  const activeFiles = [...new Set(entities.map(e => e.file))].sort(compareText);

  const clusters: ClusterNode[] = groups.map(group => {
    for (const idx of group.entityIndices) entityToClusterId.set(idx, group.id);
    const memberFiles = [...new Set(group.entities.map(e => e.file))].sort(compareText);
    memberFilesByCluster.set(group.id, memberFiles);

    for (const entity of group.entities) {
      let byCluster = fileLineShareByCluster.get(entity.file);
      if (!byCluster) {
        byCluster = new Map<string, number>();
        fileLineShareByCluster.set(entity.file, byCluster);
      }
      byCluster.set(group.id, (byCluster.get(group.id) ?? 0) + entity.lines);
    }

    const { hubSymbols } = makeCommunityLabelAndHubs(entities, inboundByEntity, group.entityIndices);
    const symbolCount = group.entities.reduce((sum, e) => sum + e.symbolCount, 0);
    const totalLines = group.entities.reduce((sum, e) => sum + e.lines, 0);
    const hasEntryPoint = memberFiles.some(file => entrySet.has(file));

    let unitIds: string[] | undefined;
    if (options.fileOwners) {
      const owners = new Set<string>();
      for (const file of memberFiles) {
        for (const owner of options.fileOwners.get(file) ?? []) owners.add(owner);
      }
      unitIds = [...owners].sort(compareText);
    }

    return {
      id: group.id,
      label: group.label,
      kind: group.kind,
      fileCount: memberFiles.length,
      symbolCount,
      totalLines,
      hubSymbols,
      sampleFiles: memberFiles.slice(0, MAX_SAMPLE_FILES),
      hasEntryPoint,
      canDrillDown: group.entities.length > 1 && !group.isOverflow,
      ...(unitIds ? { unitIds } : {}),
    };
  });

  const primaryFilesByCluster = new Map<string, string[]>();
  for (const cluster of clusters) primaryFilesByCluster.set(cluster.id, []);
  for (const [file, shares] of fileLineShareByCluster) {
    const winner = [...shares.entries()].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))[0];
    if (winner) primaryFilesByCluster.get(winner[0])!.push(file);
  }
  for (const files of primaryFilesByCluster.values()) files.sort(compareText);

  const edgeBuckets = new Map<string, { from: string; to: string; count: number }>();
  for (const edge of directedEdges) {
    const fromCluster = entityToClusterId.get(edge.from);
    const toCluster = entityToClusterId.get(edge.to);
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
    activeFiles.length <= maxInlineFiles
    && activeFiles.every(file => declarations.has(file))
  ) {
    const candidate: Record<string, SourceDeclaration[]> = {};
    for (const file of activeFiles) {
      candidate[file] = [...(declarations.get(file) ?? [])];
    }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxInlineBytes) {
      fileDeclarations = candidate;
    }
  }

  const totalLines = activeFiles.reduce((sum, file) => sum + (fileLines.get(file) ?? 0), 0);
  const declSymbols = activeFiles.reduce((sum, file) => sum + (declarations.get(file)?.length ?? 0), 0);
  const totalSymbols = declSymbols > 0 ? declSymbols : (options.totalSymbols ?? 0);
  const entryPoints = activeFiles.filter(file => entrySet.has(file));

  return {
    graph: {
      scope,
      totalFiles: activeFiles.length,
      totalLines,
      totalSymbols,
      entryPoints,
      clusters,
      edges: clusterEdges,
      cycles,
      unresolvedCount: options.unresolvedCount ?? 0,
      ...(fileDeclarations ? { fileDeclarations } : {}),
    },
    memberFilesByCluster,
    primaryFilesByCluster,
  };
}

export function buildClusterGraph(
  fileLines: ReadonlyMap<string, number>,
  declarations: ReadonlyMap<string, readonly SourceDeclaration[]>,
  edges: readonly FileGraphEdge[],
  options: BuildClusterGraphOptions = {},
): ClusterGraph {
  return buildClusterGraphPartition(fileLines, declarations, edges, options).graph;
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
