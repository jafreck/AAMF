import elkModule, { type ELK as ElkInstance, type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';

export interface Point {
  readonly x: number;
  readonly y: number;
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

export interface GraphLayout {
  readonly positions: Map<string, Point>;
  readonly routes: Map<string, readonly Point[]>;
}

function createElk(): ElkInstance {
  const Ctor = (typeof elkModule === 'function' ? elkModule : elkModule.default) as new () => ElkInstance;
  return new Ctor();
}

const elk = createElk();

export interface GraphLayoutOptions {
  readonly layerGap?: number;
  readonly nodeGap?: number;
  readonly edgeNodeGap?: number;
  readonly edgeLayerGap?: number;
  readonly edgeEdgeGap?: number;
}

export async function layoutGraphWithRoutes(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  direction: 'RIGHT' | 'DOWN' = 'RIGHT',
  options: GraphLayoutOptions = {},
): Promise<GraphLayout> {
  if (!nodes.length) return { positions: new Map(), routes: new Map() };
  const elkEdges: ElkExtendedEdge[] = edges.map(edge => ({
    id: edge.id,
    sources: [edge.source],
    targets: [edge.target],
  }));
  const graph = await elk.layout({
    id: 'root',
    layoutOptions: {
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
    },
    children: nodes.map(node => ({ id: node.id, width: node.width, height: node.height })),
    edges: elkEdges,
  });
  const positions = new Map<string, Point>();
  for (const child of graph.children ?? []) {
    positions.set(child.id, { x: child.x ?? 0, y: child.y ?? 0 });
  }
  const routes = new Map<string, readonly Point[]>();
  for (const edge of graph.edges ?? []) {
    const points: Point[] = [];
    for (const section of edge.sections ?? []) {
      for (const pt of [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]) {
        const last = points.at(-1);
        if (!last || last.x !== pt.x || last.y !== pt.y) {
          points.push({ x: pt.x, y: pt.y });
        }
      }
    }
    if (points.length >= 2) routes.set(edge.id, points);
  }
  return { positions, routes };
}

export async function layoutGraph(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  direction: 'RIGHT' | 'DOWN' = 'RIGHT',
): Promise<Map<string, Point>> {
  return (await layoutGraphWithRoutes(nodes, edges, direction)).positions;
}
