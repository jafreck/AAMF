import elkModule, { type ELK as ElkInstance, type ElkExtendedEdge, type ElkNode } from 'elkjs/lib/elk.bundled.js';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LayoutNodeInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface LayoutEdgeInput {
  readonly id: string;
  readonly source: string;
  readonly target: string;
}

export interface GraphLayoutOptions {
  readonly layerGap?: number;
  readonly nodeGap?: number;
  readonly edgeNodeGap?: number;
  readonly edgeLayerGap?: number;
  readonly edgeEdgeGap?: number;
}

export interface CompoundPadding {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface CompoundContainerInput {
  readonly id: string;
  readonly children: readonly LayoutNodeInput[];
  readonly edges: readonly LayoutEdgeInput[];
  readonly padding: CompoundPadding;
  readonly minWidth: number;
  readonly minHeight: number;
  readonly layoutOptions?: GraphLayoutOptions;
}

export type CompoundNodeInput = LayoutNodeInput | CompoundContainerInput;

export interface CompoundNodeLayout {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly children: ReadonlyMap<string, Point>;
}

export interface GraphLayout {
  readonly positions: ReadonlyMap<string, Point>;
  readonly routes: ReadonlyMap<string, readonly Point[]>;
  readonly bounds: Bounds | null;
}

export interface CompoundGraphLayout {
  readonly nodes: ReadonlyMap<string, CompoundNodeLayout>;
  readonly routes: ReadonlyMap<string, readonly Point[]>;
  readonly bounds: Bounds | null;
}

function createElk(): ElkInstance {
  const Ctor = (typeof elkModule === 'function' ? elkModule : elkModule.default) as new () => ElkInstance;
  return new Ctor();
}

const elk = createElk();

function isContainer(node: CompoundNodeInput): node is CompoundContainerInput {
  return 'children' in node;
}

function buildElkOptions(
  direction: 'RIGHT' | 'DOWN',
  options: GraphLayoutOptions,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    'elk.algorithm': 'layered',
    'elk.direction': direction,
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
    'elk.spacing.nodeNode': String(options.nodeGap ?? 40),
    'elk.layered.spacing.nodeNodeBetweenLayers': String(options.layerGap ?? 84),
    'elk.spacing.edgeNode': String(options.edgeNodeGap ?? 22),
    'elk.layered.spacing.edgeNodeBetweenLayers': String(options.edgeLayerGap ?? 26),
    'elk.spacing.edgeEdge': String(options.edgeEdgeGap ?? 14),
    'elk.layered.spacing.edgeEdgeBetweenLayers': String(options.edgeEdgeGap ?? 14),
    ...extra,
  };
}

function toElkEdges(edges: readonly LayoutEdgeInput[]): ElkExtendedEdge[] {
  return edges.map(edge => ({
    id: edge.id,
    sources: [edge.source],
    targets: [edge.target],
  }));
}

function collectRoutes(
  edges: readonly ElkExtendedEdge[] | undefined,
  routes: Map<string, readonly Point[]>,
  offsetX = 0,
  offsetY = 0,
): void {
  for (const edge of edges ?? []) {
    const points: Point[] = [];
    for (const section of edge.sections ?? []) {
      for (const pt of [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]) {
        const next = { x: pt.x + offsetX, y: pt.y + offsetY };
        const last = points.at(-1);
        if (!last || last.x !== next.x || last.y !== next.y) {
          points.push(next);
        }
      }
    }
    if (points.length >= 2) routes.set(edge.id, points);
  }
}

function computeBounds(
  boxes: readonly Bounds[],
  routes: ReadonlyMap<string, readonly Point[]>,
): Bounds | null {
  if (!boxes.length) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const box of boxes) {
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.width);
    maxY = Math.max(maxY, box.y + box.height);
  }
  for (const pts of routes.values()) {
    for (const pt of pts) {
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

export async function layoutGraphWithRoutes(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  direction: 'RIGHT' | 'DOWN' = 'RIGHT',
  options: GraphLayoutOptions = {},
): Promise<GraphLayout> {
  if (!nodes.length) return { positions: new Map(), routes: new Map(), bounds: null };
  const graph = await elk.layout({
    id: 'root',
    layoutOptions: buildElkOptions(direction, options),
    children: nodes.map(node => ({ id: node.id, width: node.width, height: node.height })),
    edges: toElkEdges(edges),
  });
  const positions = new Map<string, Point>();
  const boxes: Bounds[] = [];
  for (const child of graph.children ?? []) {
    const x = child.x ?? 0;
    const y = child.y ?? 0;
    positions.set(child.id, { x, y });
    boxes.push({ x, y, width: child.width ?? 0, height: child.height ?? 0 });
  }
  const routes = new Map<string, readonly Point[]>();
  collectRoutes(graph.edges, routes);
  return { positions, routes, bounds: computeBounds(boxes, routes) };
}

export async function layoutCompoundGraph(
  nodes: readonly CompoundNodeInput[],
  edges: readonly LayoutEdgeInput[],
  direction: 'RIGHT' | 'DOWN' = 'RIGHT',
  options: GraphLayoutOptions = {},
): Promise<CompoundGraphLayout> {
  if (!nodes.length) return { nodes: new Map(), routes: new Map(), bounds: null };
  const children: ElkNode[] = nodes.map(node => {
    if (!isContainer(node)) {
      return { id: node.id, width: node.width, height: node.height };
    }
    const { top, right, bottom, left } = node.padding;
    return {
      id: node.id,
      layoutOptions: buildElkOptions(direction, node.layoutOptions ?? {}, {
        'elk.padding': `[top=${top},left=${left},bottom=${bottom},right=${right}]`,
        'elk.nodeSize.constraints': 'MINIMUM_SIZE',
        'elk.nodeSize.minimum': `(${node.minWidth}, ${node.minHeight})`,
      }),
      children: node.children.map(child => ({ id: child.id, width: child.width, height: child.height })),
      edges: toElkEdges(node.edges),
    };
  });
  const graph = await elk.layout({
    id: 'root',
    layoutOptions: buildElkOptions(direction, options, {
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
    }),
    children,
    edges: toElkEdges(edges),
  });
  const nodeLayouts = new Map<string, CompoundNodeLayout>();
  const routes = new Map<string, readonly Point[]>();
  const boxes: Bounds[] = [];
  for (const child of graph.children ?? []) {
    const x = child.x ?? 0;
    const y = child.y ?? 0;
    const width = child.width ?? 0;
    const height = child.height ?? 0;
    const childPositions = new Map<string, Point>();
    for (const inner of child.children ?? []) {
      childPositions.set(inner.id, { x: inner.x ?? 0, y: inner.y ?? 0 });
    }
    nodeLayouts.set(child.id, { id: child.id, x, y, width, height, children: childPositions });
    boxes.push({ x, y, width, height });
    collectRoutes(child.edges, routes, x, y);
  }
  collectRoutes(graph.edges, routes);
  return { nodes: nodeLayouts, routes, bounds: computeBounds(boxes, routes) };
}
