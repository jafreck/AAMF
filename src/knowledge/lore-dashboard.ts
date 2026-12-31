import {
  CommunityNotFoundError,
  openLore,
  type CommunityGraphEdge,
  type CommunityGraphNode,
  type CommunityGraphResult,
  type CommunityResolution,
  type CommunityScopeCrumb,
  type LoreIndex,
  type ResolvedCommunityFile,
} from '@jafreck/lore';
import {
  DomainError,
  intersectLineRanges,
  lineRangesOverlap,
  mergeLineRanges,
  type FileUnitOwnership,
  type LineRange,
} from '../contracts.ts';
import { statIfPresentSync } from '../fs.ts';

export type { CommunityScopeCrumb };

export interface DashboardLoreNode extends CommunityGraphNode {
  readonly unitIds: readonly string[];
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly skipped: boolean;
}

export interface DashboardLoreGraph extends Omit<CommunityGraphResult, 'nodes'> {
  readonly nodes: readonly DashboardLoreNode[];
  readonly cycles: readonly (readonly string[])[];
}

export interface DashboardLoreCommunityUnitOwnership {
  readonly unitId: string;
  readonly wholeFiles: readonly string[];
  readonly totalWholeFiles: number;
  readonly partialFiles: readonly {
    readonly filePath: string;
    readonly ranges: readonly LineRange[];
  }[];
  readonly totalPartialFiles: number;
}

export interface DashboardLoreCommunityDetail extends CommunityResolution {
  readonly totalWholeFiles: number;
  readonly totalPartialFiles: number;
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly unitIds: readonly string[];
  readonly unitOwnership: readonly DashboardLoreCommunityUnitOwnership[];
}

const COMMUNITY_CACHE_LIMIT = 16;
const MAX_COMMUNITY_DETAIL_FILES = 200;

interface CachedCommunityEntry {
  readonly graph: CommunityGraphResult;
  readonly cycles: readonly (readonly string[])[];
  readonly membersByNode: ReadonlyMap<string, {
    readonly wholeFiles: readonly string[];
    readonly partialFiles: readonly ResolvedCommunityFile[];
  }>;
}

const communityCache = new Map<string, CachedCommunityEntry>();
const communityDetailCache = new Map<string, CommunityResolution>();
const latestFileKeyByPath = new Map<string, string>();

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function evictStaleDbEntries(dbPath: string, fileKey: string | null): void {
  const prev = latestFileKeyByPath.get(dbPath);
  if (fileKey === null) {
    latestFileKeyByPath.delete(dbPath);
  } else {
    if (prev === fileKey) return;
    latestFileKeyByPath.set(dbPath, fileKey);
  }
  if (prev === undefined) return;
  const stalePrefix = `${prev}\0`;
  for (const key of communityCache.keys()) {
    if (key.startsWith(stalePrefix)) communityCache.delete(key);
  }
  for (const key of communityDetailCache.keys()) {
    if (key.startsWith(stalePrefix)) communityDetailCache.delete(key);
  }
}

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V, limit: number): void {
  if (cache.has(key)) cache.delete(key);
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function statCacheKey(dbPath: string): string | null {
  const info = statIfPresentSync(dbPath);
  if (!info) {
    evictStaleDbEntries(dbPath, null);
    return null;
  }
  const wal = statIfPresentSync(`${dbPath}-wal`);
  const walPart = wal ? `\0${wal.mtimeMs}\0${wal.size}` : '';
  const fileKey = `${dbPath}\0${info.dev}\0${info.ino}\0${info.mtimeMs}\0${info.size}${walPart}`;
  evictStaleDbEntries(dbPath, fileKey);
  return fileKey;
}

function withValidatedLore<T>(dbPath: string, fn: (lore: LoreIndex) => T): T {
  const lore = openLore(dbPath);
  try {
    if (!lore.status().rootDir) {
      throw new Error(`Lore database missing recorded root_dir: ${dbPath}`);
    }
    return fn(lore);
  } catch (error) {
    if (error instanceof CommunityNotFoundError) {
      throw new DomainError('not_found', error.message, { cause: error });
    }
    throw error;
  } finally {
    lore.close();
  }
}

export function computeCommunityCycles(
  nodes: readonly CommunityGraphNode[],
  edges: readonly CommunityGraphEdge[],
): string[][] {
  const adj = new Map<string, string[]>();
  for (const node of nodes) adj.set(node.id, []);
  for (const edge of edges) {
    const list = adj.get(edge.from);
    if (list && adj.has(edge.to)) list.push(edge.to);
  }
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let nextIndex = 0;

  const visit = (v: string): void => {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!));
      }
    }
    if (lowlink.get(v) === index.get(v)) {
      const scc: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length >= 2) {
        scc.sort();
        cycles.push(scc);
      }
    }
  };

  for (const node of nodes) {
    if (!index.has(node.id)) visit(node.id);
  }
  cycles.sort((a, b) => compareText(a[0]!, b[0]!));
  return cycles;
}

function loadCachedCommunityEntry(
  dbPath: string,
  parentId: string | undefined,
  maxNodes: number,
): CachedCommunityEntry | null {
  const fileKey = statCacheKey(dbPath);
  if (!fileKey) return null;
  const parentKey = parentId === undefined ? 'root' : `p:${parentId}`;
  const cacheKey = `${fileKey}\0${parentKey}\0${maxNodes}`;
  const cached = lruGet(communityCache, cacheKey);
  if (cached) return cached;

  const entry = withValidatedLore(dbPath, lore => {
    const graph = lore.communityGraph({ parentId, maxNodes });
    const membersByNode = new Map<string, {
      readonly wholeFiles: readonly string[];
      readonly partialFiles: readonly ResolvedCommunityFile[];
    }>();
    for (const node of graph.nodes) {
      const resolved = lore.resolveCommunity(node.id, { includeSymbols: false });
      membersByNode.set(node.id, {
        wholeFiles: resolved.wholeFiles,
        partialFiles: resolved.partialFiles,
      });
    }
    return {
      graph,
      cycles: computeCommunityCycles(graph.nodes, graph.edges),
      membersByNode,
    };
  });
  lruSet(communityCache, cacheKey, entry, COMMUNITY_CACHE_LIMIT);
  return entry;
}

export function readLoreCommunityGraph(
  dbPath: string,
  options: {
    readonly parentId?: string;
    readonly maxNodes?: number;
    readonly entryPoints?: readonly string[];
    readonly ownership?: readonly FileUnitOwnership[];
    readonly skippedPaths?: readonly string[];
  } = {},
): DashboardLoreGraph | null {
  const entry = loadCachedCommunityEntry(
    dbPath,
    options.parentId,
    options.maxNodes ?? 50,
  );
  if (!entry) return null;

  const entrySet = new Set(options.entryPoints ?? []);
  const skippedSet = new Set(options.skippedPaths ?? []);
  const ownershipByFile = Map.groupBy(options.ownership ?? [], item => item.file);

  const nodes: DashboardLoreNode[] = entry.graph.nodes.map(node => {
    const units = new Set<string>();
    let hasEntryPoint = false;
    let hasSplitFile = false;
    let allFilesSkipped = false;
    const members = entry.membersByNode.get(node.id);
    if (members) {
      const totalFiles = members.wholeFiles.length + members.partialFiles.length;
      let skippedCount = 0;
      if (members.partialFiles.length > 0) hasSplitFile = true;
      for (const file of members.wholeFiles) {
        if (entrySet.has(file)) hasEntryPoint = true;
        if (skippedSet.has(file)) skippedCount++;
        for (const owner of ownershipByFile.get(file) ?? []) {
          units.add(owner.unitId);
          if (owner.ranges !== null) hasSplitFile = true;
        }
      }
      for (const partial of members.partialFiles) {
        if (entrySet.has(partial.filePath)) hasEntryPoint = true;
        if (skippedSet.has(partial.filePath)) skippedCount++;
        for (const owner of ownershipByFile.get(partial.filePath) ?? []) {
          if (owner.ranges === null || lineRangesOverlap(owner.ranges, partial.ranges)) {
            units.add(owner.unitId);
          }
        }
      }
      allFilesSkipped = totalFiles > 0 && skippedCount === totalFiles;
    }
    return {
      ...node,
      unitIds: [...units].sort(),
      hasEntryPoint,
      hasSplitFile,
      skipped: units.size === 0 && allFilesSkipped,
    };
  });

  return { ...entry.graph, nodes, cycles: entry.cycles };
}

export function readLoreCommunityDetail(
  dbPath: string,
  communityId: string,
  options: {
    readonly ownership?: readonly FileUnitOwnership[];
    readonly entryPoints?: readonly string[];
    readonly maxSymbols?: number;
  } = {},
): DashboardLoreCommunityDetail | null {
  const fileKey = statCacheKey(dbPath);
  if (!fileKey) return null;
  const maxSymbols = options.maxSymbols ?? 30;
  const cacheKey = `${fileKey}\0${communityId}\0${maxSymbols}`;
  let resolved = lruGet(communityDetailCache, cacheKey);
  if (!resolved) {
    resolved = withValidatedLore(dbPath, lore =>
      lore.resolveCommunity(communityId, { includeSymbols: true, maxSymbols }),
    );
    lruSet(communityDetailCache, cacheKey, resolved, COMMUNITY_CACHE_LIMIT);
  }

  const entrySet = new Set(options.entryPoints ?? []);
  const ownershipByFile = Map.groupBy(options.ownership ?? [], item => item.file);
  const byUnit = new Map<string, {
    wholeFiles: Set<string>;
    partialFiles: Map<string, LineRange[]>;
  }>();
  const ensureUnit = (unitId: string) => {
    let bucket = byUnit.get(unitId);
    if (!bucket) {
      bucket = { wholeFiles: new Set(), partialFiles: new Map() };
      byUnit.set(unitId, bucket);
    }
    return bucket;
  };

  let hasEntryPoint = false;
  let hasSplitFile = resolved.partialFiles.length > 0;

  for (const file of resolved.wholeFiles) {
    if (entrySet.has(file)) hasEntryPoint = true;
    for (const owner of ownershipByFile.get(file) ?? []) {
      const bucket = ensureUnit(owner.unitId);
      if (owner.ranges === null) {
        bucket.wholeFiles.add(file);
      } else {
        hasSplitFile = true;
        const existing = bucket.partialFiles.get(file) ?? [];
        existing.push(...owner.ranges);
        bucket.partialFiles.set(file, existing);
      }
    }
  }

  for (const partial of resolved.partialFiles) {
    if (entrySet.has(partial.filePath)) hasEntryPoint = true;
    for (const owner of ownershipByFile.get(partial.filePath) ?? []) {
      const ranges = owner.ranges === null
        ? partial.ranges
        : intersectLineRanges(owner.ranges, partial.ranges);
      if (!ranges.length) continue;
      const bucket = ensureUnit(owner.unitId);
      const existing = bucket.partialFiles.get(partial.filePath) ?? [];
      existing.push(...ranges);
      bucket.partialFiles.set(partial.filePath, existing);
    }
  }

  const unitOwnership: DashboardLoreCommunityUnitOwnership[] = [...byUnit.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([unitId, bucket]) => ({
      unitId,
      wholeFiles: [...bucket.wholeFiles].sort().slice(0, MAX_COMMUNITY_DETAIL_FILES),
      totalWholeFiles: bucket.wholeFiles.size,
      partialFiles: [...bucket.partialFiles.entries()]
        .sort(([a], [b]) => compareText(a, b))
        .slice(0, MAX_COMMUNITY_DETAIL_FILES)
        .map(([filePath, rawRanges]) => ({
          filePath,
          ranges: mergeLineRanges(rawRanges),
        })),
      totalPartialFiles: bucket.partialFiles.size,
    }));

  return {
    ...resolved,
    wholeFiles: resolved.wholeFiles.slice(0, MAX_COMMUNITY_DETAIL_FILES),
    partialFiles: resolved.partialFiles.slice(0, MAX_COMMUNITY_DETAIL_FILES),
    totalWholeFiles: resolved.wholeFiles.length,
    totalPartialFiles: resolved.partialFiles.length,
    hasEntryPoint,
    hasSplitFile,
    unitIds: unitOwnership.map(item => item.unitId),
    unitOwnership,
  };
}
