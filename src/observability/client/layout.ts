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
  readonly label?: string;
}

export interface GraphLayoutOptions {
  readonly layerGap?: number;
  readonly nodeGap?: number;
  readonly edgeNodeGap?: number;
  readonly edgeLayerGap?: number;
  readonly edgeEdgeGap?: number;
}

export interface ContainerPadding {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface ContainerNodeInput {
  readonly id: string;
  readonly children: readonly LayoutNodeInput[];
  readonly edges: readonly LayoutEdgeInput[];
  readonly padding: ContainerPadding;
  readonly minWidth: number;
  readonly minHeight: number;
  readonly layoutOptions?: GraphLayoutOptions;
}

export type GraphNodeInput = LayoutNodeInput | ContainerNodeInput;

export interface NodeLayout {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly children: ReadonlyMap<string, Point>;
}

export interface GraphLayout {
  readonly nodes: ReadonlyMap<string, NodeLayout>;
  readonly routes: ReadonlyMap<string, readonly Point[]>;
  readonly bounds: Bounds | null;
}

export const EMPTY_GRAPH_LAYOUT: GraphLayout = {
  nodes: new Map(),
  routes: new Map(),
  bounds: null,
};

function isElkCtor(value: unknown): value is new () => ElkInstance {
  return typeof value === 'function';
}

function createElk(): ElkInstance {
  const candidate: unknown = typeof elkModule === 'function' ? elkModule : elkModule.default;
  if (!isElkCtor(candidate)) throw new Error('Failed to load ELK layout engine');
  return new candidate();
}

const elk = createElk();

function isContainer(node: GraphNodeInput): node is ContainerNodeInput {
  return 'children' in node;
}

function buildElkOptions(
  options: GraphLayoutOptions,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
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

export async function layoutGraph(
  nodes: readonly GraphNodeInput[],
  edges: readonly LayoutEdgeInput[],
  options: GraphLayoutOptions = {},
): Promise<GraphLayout> {
  if (!nodes.length) return EMPTY_GRAPH_LAYOUT;
  const hasContainers = nodes.some(isContainer);
  const children: ElkNode[] = nodes.map(node => {
    if (!isContainer(node)) {
      return { id: node.id, width: node.width, height: node.height };
    }
    const { top, right, bottom, left } = node.padding;
    return {
      id: node.id,
      layoutOptions: buildElkOptions(node.layoutOptions ?? {}, {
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
    layoutOptions: buildElkOptions(
      options,
      hasContainers ? { 'elk.hierarchyHandling': 'INCLUDE_CHILDREN' } : undefined,
    ),
    children,
    edges: toElkEdges(edges),
  });
  const nodeLayouts = new Map<string, NodeLayout>();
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

export function orthogonalPath(points: readonly Point[], cornerRadius = 6): string {
  if (points.length < 2) return '';
  if (points.length === 2 || cornerRadius <= 0) {
    return points.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
  }
  const commands: string[] = [`M ${points[0]!.x} ${points[0]!.y}`];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const d1 = Math.hypot(v1x, v1y);
    const d2 = Math.hypot(v2x, v2y);
    const cross = v1x * v2y - v1y * v2x;
    if (d1 < 1e-3 || d2 < 1e-3 || Math.abs(cross) < 1e-3) {
      commands.push(`L ${curr.x} ${curr.y}`);
      continue;
    }
    const r = Math.min(cornerRadius, d1 / 2, d2 / 2);
    const ax = curr.x - (v1x / d1) * r;
    const ay = curr.y - (v1y / d1) * r;
    const bx = curr.x + (v2x / d2) * r;
    const by = curr.y + (v2y / d2) * r;
    commands.push(`L ${ax} ${ay} Q ${curr.x} ${curr.y} ${bx} ${by}`);
  }
  const last = points.at(-1)!;
  commands.push(`L ${last.x} ${last.y}`);
  return commands.join(' ');
}
