import elkModule, { type ELK as ElkInstance } from 'elkjs/lib/elk.bundled.js';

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

function createElk(): ElkInstance {
  const Ctor = (typeof elkModule === 'function' ? elkModule : elkModule.default) as new () => ElkInstance;
  return new Ctor();
}

const elk = createElk();

export async function layoutGraph(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  direction: 'RIGHT' | 'DOWN' = 'RIGHT',
): Promise<Map<string, { readonly x: number; readonly y: number }>> {
  if (!nodes.length) return new Map();
  const graph = await elk.layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': direction,
      'elk.spacing.nodeNode': '28',
      'elk.layered.spacing.nodeNodeBetweenLayers': '64',
    },
    children: nodes.map(node => ({ id: node.id, width: node.width, height: node.height })),
    edges: edges.map(edge => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
  });
  const positions = new Map<string, { readonly x: number; readonly y: number }>();
  for (const child of graph.children ?? []) {
    positions.set(child.id, { x: child.x ?? 0, y: child.y ?? 0 });
  }
  return positions;
}
