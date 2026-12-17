/**
 * Eclipse Layout Kernel (ELK) flat and compound DAG geometry computation,
 * transitive reduction, orthogonal SVG path routing, and geometry LRU cache.
 *
 * @module observability/layout/elk-graph
 */

import ELKModule, {
  type ELK,
  type ElkEdgeSection,
  type ElkExtendedEdge,
  type ElkNode,
} from "elkjs";
import type { TaskProgressEntry, UnitProgressEntry } from "../progress-types.js";
import {
  CORNER_RADIUS,
  GROUP_HEADER_HEIGHT,
  GROUP_PAD_X,
  GROUP_PAD_Y,
  MAX_GEOMETRY_CACHE,
  cmp,
  roundCoord,
  type BoxGeometry,
  type CachedFlatGeometry,
  type CachedTaskGeometry,
  type DirectEdgeRef,
  type EdgeGeometry,
  type EdgeVisualState,
  type ElkSpacing,
  type LayoutGeometryConfig,
  type NodeCoord,
  type RoutedEdge,
  type TaskVisualState,
  type UnitVisualState,
} from "./types.js";

const ElkCtor =
  (ELKModule as unknown as { readonly default?: new () => ELK }).default
  ?? (ELKModule as unknown as new () => ELK);
const elkInstance: ELK = new ElkCtor();
export const GRAPH_LAYOUT_VERSION = 1;
let layoutComputations = 0;

export function getLayoutComputationCount(): number {
  return layoutComputations;
}

const taskGeometryCache = new Map<string, CachedTaskGeometry>();
const flatGeometryCache = new Map<string, CachedFlatGeometry>();

function setCached<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= MAX_GEOMETRY_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}


export function buildCleanGraphDeps<T>(
  items: readonly T[],
  getId: (item: T) => string,
  getDeps: (item: T) => readonly string[],
): {
  readonly depsById: Map<string, string[]>;
  readonly dependentsById: Map<string, string[]>;
} {
  const idSet = new Set(items.map(getId));
  const depsById = new Map<string, string[]>();
  const dependentsById = new Map<string, string[]>(items.map((item) => [getId(item), []]));
  for (const item of items) {
    const id = getId(item);
    const cleanDeps = [...new Set(getDeps(item).filter((d) => d !== id && idSet.has(d)))].sort(cmp);
    depsById.set(id, cleanDeps);
    for (const dep of cleanDeps) dependentsById.get(dep)!.push(id);
  }
  for (const list of dependentsById.values()) list.sort(cmp);
  return { depsById, dependentsById };
}


function computeTransitiveEdges(
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
): ReadonlySet<string> {
  const ancestors = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const getAncestors = (id: string): Set<string> => {
    const cached = ancestors.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return new Set();
    visiting.add(id);
    const set = new Set<string>();
    for (const dep of depsById.get(id) ?? []) {
      set.add(dep);
      for (const anc of getAncestors(dep)) set.add(anc);
    }
    visiting.delete(id);
    ancestors.set(id, set);
    return set;
  };

  for (const id of ids) getAncestors(id);

  const transitive = new Set<string>();
  for (const id of ids) {
    const deps = depsById.get(id) ?? [];
    for (const depId of deps) {
      if (deps.some((other) => other !== depId && ancestors.get(other)?.has(depId))) {
        transitive.add(`${depId}->${id}`);
      }
    }
  }
  return transitive;
}

function extractDirectEdges(
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
  idPrefix = '',
): DirectEdgeRef[] {
  const transitive = computeTransitiveEdges(ids, depsById);
  const edges: DirectEdgeRef[] = [];
  for (const id of ids) {
    for (const dep of depsById.get(id) ?? []) {
      const key = `${dep}->${id}`;
      if (!transitive.has(key)) {
        edges.push({ id: `${idPrefix}${key}`, from: dep, to: id });
      }
    }
  }
  return edges;
}


export function computeLongestPathColumns(
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
): { readonly columnById: ReadonlyMap<string, number>; readonly columnCount: number } {
  const columnById = new Map<string, number>();
  const visiting = new Set<string>();

  const assign = (id: string): number => {
    const existing = columnById.get(id);
    if (existing !== undefined) return existing;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let col = 0;
    for (const dep of depsById.get(id) ?? []) {
      col = Math.max(col, assign(dep) + 1);
    }
    visiting.delete(id);
    columnById.set(id, col);
    return col;
  };

  let maxCol = -1;
  for (const id of ids) maxCol = Math.max(maxCol, assign(id));
  return { columnById, columnCount: maxCol + 1 };
}


function buildElkLayeredOptions(opts: {
  readonly padTop: number;
  readonly padX: number;
  readonly padBottom?: number;
  readonly spacing: ElkSpacing;
  readonly extra?: Readonly<Record<string, string>>;
}): Record<string, string> {
  return {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.padding': `[top=${opts.padTop},left=${opts.padX},bottom=${opts.padBottom ?? opts.padTop},right=${opts.padX}]`,
    'elk.layered.spacing.nodeNodeBetweenLayers': String(opts.spacing.betweenLayers),
    'elk.spacing.nodeNode': String(opts.spacing.nodeNode),
    'elk.spacing.edgeNode': String(opts.spacing.edgeNode),
    'elk.spacing.edgeEdge': String(opts.spacing.edgeEdge),
    'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    ...opts.extra,
  };
}

function sortLaidChildren(children: readonly ElkNode[] | undefined): ElkNode[] {
  return [...(children ?? [])].sort((a, b) => (a.x ?? 0) - (b.x ?? 0) || (a.y ?? 0) - (b.y ?? 0));
}

function collectChildCoords(
  children: readonly ElkNode[] | undefined,
  columnById: ReadonlyMap<string, number>,
  nodeCoords: Map<string, NodeCoord>,
  orderedNodeIds: string[],
  colOffset = 0,
  offsetX = 0,
  offsetY = 0,
): void {
  const rowCounts = new Map<number, number>();
  for (const child of sortLaidChildren(children)) {
    const localCol = columnById.get(child.id)!;
    const row = rowCounts.get(localCol) ?? 0;
    rowCounts.set(localCol, row + 1);
    nodeCoords.set(child.id, {
      x: roundCoord(offsetX + child.x!),
      y: roundCoord(offsetY + child.y!),
      width: roundCoord(child.width!),
      height: roundCoord(child.height!),
      column: colOffset + localCol,
      row,
    });
    orderedNodeIds.push(child.id);
  }
}

function buildOrthogonalSvgPath(
  sections: readonly ElkEdgeSection[] | undefined,
  offsetX: number,
  offsetY: number,
  fallbackFrom: BoxGeometry,
  fallbackTo: BoxGeometry,
): EdgeGeometry {
  const sec = sections?.[0];
  const rawPoints = sec
    ? [sec.startPoint, ...(sec.bendPoints ?? []), sec.endPoint].map((p) => ({
        x: roundCoord(p.x + offsetX),
        y: roundCoord(p.y + offsetY),
      }))
    : [
        { x: roundCoord(fallbackFrom.x + fallbackFrom.width), y: roundCoord(fallbackFrom.y + fallbackFrom.height / 2) },
        { x: roundCoord(fallbackTo.x), y: roundCoord(fallbackTo.y + fallbackTo.height / 2) },
      ];

  const pts: Array<{ readonly x: number; readonly y: number }> = [];
  for (const p of rawPoints) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.abs(prev.x - p.x) > 0.2 || Math.abs(prev.y - p.y) > 0.2) {
      pts.push(p);
    }
  }

  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (pts.length <= 2) {
    return { x1: first.x, y1: first.y, x2: last.x, y2: last.y, path: `M ${first.x} ${first.y} L ${last.x} ${last.y}` };
  }

  const cmds: string[] = [`M ${first.x} ${first.y}`];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = pts[i - 1]!;
    const curr = pts[i]!;
    const next = pts[i + 1]!;
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(CORNER_RADIUS, len1 / 2, len2 / 2);
    if (r < 0.5) {
      cmds.push(`L ${curr.x} ${curr.y}`);
      continue;
    }
    const pInX = roundCoord(curr.x - (dx1 / len1) * r);
    const pInY = roundCoord(curr.y - (dy1 / len1) * r);
    const pOutX = roundCoord(curr.x + (dx2 / len2) * r);
    const pOutY = roundCoord(curr.y + (dy2 / len2) * r);
    cmds.push(`L ${pInX} ${pInY} Q ${curr.x} ${curr.y} ${pOutX} ${pOutY}`);
  }
  cmds.push(`L ${last.x} ${last.y}`);

  return { x1: first.x, y1: first.y, x2: last.x, y2: last.y, path: cmds.join(' ') };
}

function mapElkEdges(
  directEdges: readonly DirectEdgeRef[],
  elkEdges: readonly ElkExtendedEdge[] | undefined,
  fromBoxes: ReadonlyMap<string, BoxGeometry>,
  toBoxes: ReadonlyMap<string, BoxGeometry>,
  offsetX = 0,
  offsetY = 0,
): RoutedEdge[] {
  const byId = new Map<string, ElkExtendedEdge>((elkEdges ?? []).map((e) => [e.id, e]));
  return directEdges.map((e) => ({
    ...e,
    geom: buildOrthogonalSvgPath(
      byId.get(e.id)?.sections,
      offsetX,
      offsetY,
      fromBoxes.get(e.from)!,
      toBoxes.get(e.to)!,
    ),
  }));
}


export function resolveTaskEdgeState(fromState: TaskVisualState, toState: TaskVisualState): EdgeVisualState {
  if (fromState === 'failed' || fromState === 'blocked' || toState === 'blocked') return 'blocked';
  if (toState === 'running') return 'active';
  if (fromState === 'integrated') return 'satisfied';
  return 'pending';
}

export function resolveUnitEdgeState(fromState: UnitVisualState, toState: UnitVisualState): EdgeVisualState {
  if (fromState === 'failed' || toState === 'failed') return 'blocked';
  if (toState === 'in-progress') return 'active';
  if (fromState === 'certified' || fromState === 'provisional') return 'satisfied';
  return 'pending';
}


export async function computeFlatGeometryElk(
  cachePrefix: readonly unknown[],
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
  cfg: LayoutGeometryConfig,
  spacing: ElkSpacing,
): Promise<CachedFlatGeometry> {
  const directEdges = extractDirectEdges(ids, depsById);
  const cacheKey = JSON.stringify([GRAPH_LAYOUT_VERSION, ...cachePrefix, cfg, spacing, ids, directEdges]);
  const cached = flatGeometryCache.get(cacheKey);
  if (cached) return cached;

  layoutComputations++;
  const laid = await elkInstance.layout<ElkNode>({
    id: 'root',
    layoutOptions: buildElkLayeredOptions({ padTop: cfg.paddingY, padX: cfg.paddingX, spacing }),
    children: ids.map((id) => ({ id, width: cfg.nodeWidth, height: cfg.nodeHeight })),
    edges: directEdges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  });

  const { columnById, columnCount } = computeLongestPathColumns(ids, depsById);
  const nodeCoords = new Map<string, NodeCoord>();
  const orderedNodeIds: string[] = [];
  collectChildCoords(laid.children, columnById, nodeCoords, orderedNodeIds);

  const result: CachedFlatGeometry = {
    width: Math.max(cfg.paddingX * 2 + cfg.nodeWidth, Math.ceil(laid.width!)),
    height: Math.max(cfg.paddingY * 2 + cfg.nodeHeight, Math.ceil(laid.height!)),
    columnCount,
    orderedNodeIds,
    nodeCoords,
    edges: mapElkEdges(directEdges, laid.edges, nodeCoords, nodeCoords),
  };
  setCached(flatGeometryCache, cacheKey, result);
  return result;
}


export async function computeTaskGeometryElk(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  depsById: ReadonlyMap<string, readonly string[]>,
  cfg: LayoutGeometryConfig,
): Promise<CachedTaskGeometry> {
  // Flat ELK layout when no units are declared
  if (units.length === 0) {
    const ids = tasks.map((t) => t.taskId).sort(cmp);
    const flat = await computeFlatGeometryElk(['flat'], ids, depsById, cfg, {
      betweenLayers: cfg.columnGap,
      nodeNode: cfg.rowGap,
      edgeNode: 14,
      edgeEdge: 10,
    });
    return {
      width: flat.width,
      height: flat.height,
      columnCount: flat.columnCount,
      orderedNodeIds: flat.orderedNodeIds,
      nodeCoords: flat.nodeCoords,
      groupCoords: new Map(),
      orderedGroupIds: [],
      intraEdges: flat.edges,
      unitEdges: [],
    };
  }

  // Compound ELK layout: each compilation unit is a compound box with internal orthogonal task layout,
  // and direct inter-unit edges route orthogonally around all unit boxes.
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const taskById = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));
  const tasksByUnit = new Map<string, TaskProgressEntry[]>();
  for (const task of tasks) {
    const list = tasksByUnit.get(task.unitId);
    if (list) list.push(task);
    else tasksByUnit.set(task.unitId, [task]);
  }
  const activeUnitIds = [...tasksByUnit.keys()].sort(cmp);
  const activeUnitSet = new Set(activeUnitIds);

  const taskIdsByUnit = new Map<string, readonly string[]>();
  const intraEdgesByUnit = new Map<string, readonly DirectEdgeRef[]>();
  const localColsByUnit = new Map<string, { readonly columnById: ReadonlyMap<string, number>; readonly columnCount: number }>();

  for (const unitId of activeUnitIds) {
    const uIds = tasksByUnit.get(unitId)!.map((t) => t.taskId).sort(cmp);
    const uSet = new Set(uIds);
    const localDeps = new Map<string, readonly string[]>(
      uIds.map((id) => [id, (depsById.get(id) ?? []).filter((d) => uSet.has(d))]),
    );
    taskIdsByUnit.set(unitId, uIds);
    intraEdgesByUnit.set(unitId, extractDirectEdges(uIds, localDeps));
    localColsByUnit.set(unitId, computeLongestPathColumns(uIds, localDeps));
  }

  const macroDeps = new Map<string, string[]>();
  for (const unitId of activeUnitIds) {
    const deps = new Set<string>();
    for (const d of unitById.get(unitId)?.dependsOn ?? []) {
      if (d !== unitId && activeUnitSet.has(d)) deps.add(d);
    }
    for (const t of tasksByUnit.get(unitId)!) {
      for (const depTaskId of depsById.get(t.taskId) ?? []) {
        const depUnit = taskById.get(depTaskId)?.unitId;
        if (depUnit && depUnit !== unitId && activeUnitSet.has(depUnit)) deps.add(depUnit);
      }
    }
    macroDeps.set(unitId, [...deps].sort(cmp));
  }

  const directUnitEdges = extractDirectEdges(activeUnitIds, macroDeps, 'unit:');
  const cacheKey = JSON.stringify([
    GRAPH_LAYOUT_VERSION,
    'compound',
    cfg,
    activeUnitIds.map((u) => [u, taskIdsByUnit.get(u)!, intraEdgesByUnit.get(u)!.map((e) => e.id)]),
    directUnitEdges.map((e) => e.id),
  ]);
  const cached = taskGeometryCache.get(cacheKey);
  if (cached) return cached;

  layoutComputations++;
  const laid = await elkInstance.layout<ElkNode>({
    id: 'root',
    layoutOptions: buildElkLayeredOptions({
      padTop: cfg.paddingY,
      padX: cfg.paddingX,
      spacing: { betweenLayers: 96, nodeNode: 44, edgeNode: 24, edgeEdge: 14 },
      extra: {
        'elk.layered.spacing.edgeNodeBetweenLayers': '26',
        'elk.layered.spacing.edgeEdgeBetweenLayers': '14',
        'elk.layered.mergeEdges': 'false',
      },
    }),
    children: activeUnitIds.map((unitId) => ({
      id: `unit:${unitId}`,
      layoutOptions: buildElkLayeredOptions({
        padTop: GROUP_HEADER_HEIGHT + GROUP_PAD_Y,
        padX: GROUP_PAD_X,
        padBottom: GROUP_PAD_Y,
        spacing: { betweenLayers: cfg.columnGap, nodeNode: cfg.rowGap, edgeNode: 14, edgeEdge: 10 },
      }),
      children: taskIdsByUnit.get(unitId)!.map((id) => ({ id, width: cfg.nodeWidth, height: cfg.nodeHeight })),
      edges: intraEdgesByUnit.get(unitId)!.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
    })),
    edges: directUnitEdges.map((e) => ({ id: e.id, sources: [`unit:${e.from}`], targets: [`unit:${e.to}`] })),
  });

  // Compute global longest-path columns so every dependency sits strictly left of its dependent
  const { columnById: macroColByUnit, columnCount: macroColCount } = computeLongestPathColumns(
    activeUnitIds,
    macroDeps,
  );
  const maxLocalColsPerMacro = Array.from({ length: macroColCount }, () => 1);
  for (const unitId of activeUnitIds) {
    const mc = macroColByUnit.get(unitId)!;
    maxLocalColsPerMacro[mc] = Math.max(maxLocalColsPerMacro[mc]!, localColsByUnit.get(unitId)!.columnCount);
  }
  const globalColOffset: number[] = [];
  let totalColumns = 0;
  for (let c = 0; c < macroColCount; c += 1) {
    globalColOffset.push(totalColumns);
    totalColumns += maxLocalColsPerMacro[c]!;
  }

  const groupCoords = new Map<string, BoxGeometry>();
  const orderedGroupIds: string[] = [];
  const nodeCoords = new Map<string, NodeCoord>();
  const orderedNodeIds: string[] = [];
  const intraEdges: RoutedEdge[] = [];

  for (const grp of sortLaidChildren(laid.children)) {
    const unitId = grp.id.slice('unit:'.length);
    const gx = roundCoord(grp.x!);
    const gy = roundCoord(grp.y!);
    groupCoords.set(unitId, { x: gx, y: gy, width: roundCoord(grp.width!), height: roundCoord(grp.height!) });
    orderedGroupIds.push(unitId);

    collectChildCoords(
      grp.children,
      localColsByUnit.get(unitId)!.columnById,
      nodeCoords,
      orderedNodeIds,
      globalColOffset[macroColByUnit.get(unitId)!]!,
      gx,
      gy,
    );
    intraEdges.push(...mapElkEdges(intraEdgesByUnit.get(unitId)!, grp.edges, nodeCoords, nodeCoords, gx, gy));
  }

  const result: CachedTaskGeometry = {
    width: Math.max(cfg.paddingX * 2 + cfg.nodeWidth, Math.ceil(laid.width!)),
    height: Math.max(cfg.paddingY * 2 + cfg.nodeHeight, Math.ceil(laid.height!)),
    columnCount: totalColumns,
    orderedNodeIds,
    nodeCoords,
    groupCoords,
    orderedGroupIds,
    intraEdges,
    unitEdges: mapElkEdges(directUnitEdges, laid.edges, groupCoords, groupCoords),
  };
  setCached(taskGeometryCache, cacheKey, result);
  return result;
}

