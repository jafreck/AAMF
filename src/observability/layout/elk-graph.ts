/**
 * Eclipse Layout Kernel (ELK) flat and compound DAG geometry computation,
 * transitive reduction, orthogonal SVG path routing, and geometry LRU cache.
 *
 * @module observability/layout/elk-graph
 */

import ELKModule, {
  type ELK,
  type ElkEdgeSection,
  type ElkNode,
} from "elkjs";
import {
  CORNER_RADIUS,
  GROUP_HEADER_HEIGHT,
  GROUP_PAD_X,
  GROUP_PAD_Y,
  MAX_GEOMETRY_CACHE,
  cmp,
  roundCoord,
  type BoxGeometry,
  type DirectEdgeRef,
  type EdgeGeometry,
  type ElkSpacing,
  type LayoutDimensions,
  type LayoutGeometryConfig,
  type NodeCoord,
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

export interface LayoutVertex {
  readonly dependsOn: readonly string[];
  readonly children?: ReadonlyMap<string, LayoutVertex>;
}

interface Geometry {
  readonly dimensions: LayoutDimensions;
  readonly nodes: Map<string, NodeCoord>;
  readonly groups: Map<string, BoxGeometry>;
  readonly edges: (DirectEdgeRef & EdgeGeometry & { kind: 'unit' | 'task' })[];
}

const geometryCache = new Map<string, Geometry>();

interface Vertex {
  readonly id: string;
  readonly deps: string[];
  readonly children?: Vertex[];
}

// Only geometry inputs enter the cache. Cross-unit dependencies are routed
// at the parent layer, not inside the individual units.
function topology(vertices: ReadonlyMap<string, LayoutVertex>): Vertex[] {
  return [...vertices.keys()].sort(cmp).map(id => {
    const { dependsOn, children } = vertices.get(id)!;
    return {
      id,
      deps: dependsOn.filter(dep => vertices.has(dep)),
      children: children && topology(children),
    };
  });
}

interface Layer {
  readonly graph: ElkNode;
  readonly groups: Map<string, Layer>;
  readonly columns: Map<string, number>;
  readonly columnCount: number;
  readonly edges: DirectEdgeRef[];
}

function planLayer(
  id: string,
  vertices: Vertex[],
  cfg: LayoutGeometryConfig,
  spacing: ElkSpacing,
): Layer {
  const groups = new Map<string, Layer>();
  const depsById = new Map<string, string[]>();
  for (const vertex of vertices) {
    depsById.set(vertex.id, vertex.deps);
    if (vertex.children) groups.set(vertex.id, planLayer(`unit:${vertex.id}`, vertex.children, cfg, spacing));
  }

  // The same DAG walk supplies both transitive reduction and longest-path
  // columns. Reserve the widest child graph at each parent column.
  const ancestors = new Map<string, Set<string>>();
  const columns = new Map<string, number>();
  const widths: number[] = [];
  const visit = (key: string): void => {
    if (columns.has(key)) return;
    columns.set(key, 0);
    const seen = new Set<string>();
    let column = 0;
    for (const dep of depsById.get(key)!) {
      visit(dep);
      seen.add(dep);
      for (const ancestor of ancestors.get(dep) ?? []) seen.add(ancestor);
      column = Math.max(column, columns.get(dep)! + 1);
    }
    ancestors.set(key, seen);
    columns.set(key, column);
    widths[column] = Math.max(widths[column] ?? 1, groups.get(key)?.columnCount ?? 1);
  };
  for (const vertex of vertices) visit(vertex.id);

  let columnCount = 0;
  const offsets = Array.from(widths, width => {
    const offset = columnCount;
    columnCount += width ?? 1;
    return offset;
  });
  const prefix = groups.size ? 'unit:' : '';
  const edges: DirectEdgeRef[] = [];
  for (const { id: to, deps } of vertices) {
    columns.set(to, offsets[columns.get(to)!]!);
    for (const from of deps) {
      if (!deps.some(other => other !== from && ancestors.get(other)!.has(from))) {
        edges.push({ id: `${prefix}${from}->${to}`, from, to });
      }
    }
  }

  const layoutOptions = groups.size
    ? buildElkLayeredOptions({
        padTop: cfg.paddingY,
        padX: cfg.paddingX,
        spacing: { betweenLayers: 96, nodeNode: 44, edgeNode: 24, edgeEdge: 14 },
        extra: {
          'elk.layered.spacing.edgeNodeBetweenLayers': '26',
          'elk.layered.spacing.edgeEdgeBetweenLayers': '14',
          'elk.layered.mergeEdges': 'false',
        },
      })
    : buildElkLayeredOptions(id === 'root'
        ? { padTop: cfg.paddingY, padX: cfg.paddingX, spacing }
        : { padTop: GROUP_HEADER_HEIGHT + GROUP_PAD_Y, padX: GROUP_PAD_X, padBottom: GROUP_PAD_Y, spacing });
  const graph: ElkNode = {
    id,
    layoutOptions,
    children: vertices.map(v => groups.get(v.id)?.graph ?? { id: v.id, width: cfg.nodeWidth, height: cfg.nodeHeight }),
    edges: edges.map(e => ({ id: e.id, sources: [prefix + e.from], targets: [prefix + e.to] })),
  };
  return { graph, groups, columns, columnCount, edges };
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

function collectGeometry(
  layer: Layer,
  laid: ElkNode,
  result: Geometry,
  kind: 'task' | 'unit',
  colOffset = 0,
  offsetX = 0,
  offsetY = 0,
): void {
  const compound = layer.groups.size > 0;
  const children = (laid.children ?? []).sort((a, b) => a.x! - b.x! || a.y! - b.y!);
  const rowCounts = new Map<number, number>();
  for (const child of children) {
    const box = {
      x: roundCoord(offsetX + child.x!),
      y: roundCoord(offsetY + child.y!),
      width: roundCoord(child.width!),
      height: roundCoord(child.height!),
    };
    if (compound) {
      result.groups.set(child.id.slice('unit:'.length), box);
    } else {
      const column = colOffset + layer.columns.get(child.id)!;
      const row = rowCounts.get(column) ?? 0;
      rowCounts.set(column, row + 1);
      result.nodes.set(child.id, { ...box, column, row });
    }
  }

  const boxes = compound ? result.groups : result.nodes;
  const routes = new Map(laid.edges?.map(e => [e.id, e.sections]));
  for (const edge of layer.edges) {
    const path = buildOrthogonalSvgPath(
      routes.get(edge.id), offsetX, offsetY, boxes.get(edge.from)!, boxes.get(edge.to)!,
    );
    result.edges.push({ ...edge, ...path, kind: compound ? 'unit' : kind });
  }
  if (compound) {
    for (const child of children) {
      const id = child.id.slice('unit:'.length);
      const { x, y } = result.groups.get(id)!;
      collectGeometry(layer.groups.get(id)!, child, result, kind, layer.columns.get(id)!, x, y);
    }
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

export function minimumDimensions(cfg: LayoutGeometryConfig): LayoutDimensions {
  return {
    width: cfg.paddingX * 2 + cfg.nodeWidth,
    height: cfg.paddingY * 2 + cfg.nodeHeight,
    columnCount: 0,
  };
}

export async function computeGeometry(
  kind: 'unit' | 'task',
  vertices: ReadonlyMap<string, LayoutVertex>,
  cfg: LayoutGeometryConfig,
  spacing: ElkSpacing,
): Promise<Geometry> {
  const tree = topology(vertices);
  const key = JSON.stringify([GRAPH_LAYOUT_VERSION, kind, cfg, spacing, tree]);
  const cached = geometryCache.get(key);
  if (cached) {
    geometryCache.delete(key);
    geometryCache.set(key, cached);
    return cached;
  }

  layoutComputations++;
  const layer = planLayer('root', tree, cfg, spacing);
  const laid = await elkInstance.layout(layer.graph);
  const minimum = minimumDimensions(cfg);
  const result: Geometry = {
    dimensions: {
      width: Math.max(minimum.width, Math.ceil(laid.width!)),
      height: Math.max(minimum.height, Math.ceil(laid.height!)),
      columnCount: layer.columnCount,
    },
    nodes: new Map(),
    groups: new Map(),
    edges: [],
  };
  collectGeometry(layer, laid, result, kind);
  if (geometryCache.size >= MAX_GEOMETRY_CACHE) geometryCache.delete(geometryCache.keys().next().value!);
  geometryCache.set(key, result);
  return result;
}

