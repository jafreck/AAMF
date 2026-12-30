import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Background,
  BaseEdge,
  Controls,
  getSmoothStepPath,
  MarkerType,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeTypes,
} from '@xyflow/react';
import {
  EMPTY_GRAPH_LAYOUT,
  orthogonalPath,
  type Bounds,
  type GraphLayout,
  type LayoutEdgeInput,
  type Point,
} from './layout.ts';

const ACTIVE_NODE_STATUSES = new Set(['running', 'verifying', 'reviewing']);

const miniMapColors: Readonly<Record<string, string>> = {
  done: '#2ea043',
  running: '#388bfd',
  verifying: '#d29922',
  reviewing: '#a371f7',
  paused: '#db6d28',
  failed: '#f85149',
  pending: '#444c56',
  cancelled: '#484f58',
  interrupted: '#9e6a03',
};

export function isActiveNodeStatus(status: string): boolean {
  return ACTIVE_NODE_STATUSES.has(status);
}

export function miniMapNodeColor(node: Node): string {
  if (node.data.searchRole === 'match') return '#f2cc60';
  if (node.data.searchRole === 'dim') return '#21262d';
  if (node.type === 'communityCard') {
    if (node.data.inCycle === true) return miniMapColors.failed!;
    if (node.data.hasSplitFile === true) return miniMapColors.reviewing!;
    if (node.data.hasEntryPoint === true) return miniMapColors.running!;
    if (node.data.coverage === 'mapped') return miniMapColors.done!;
    if (node.data.coverage === 'unmapped') return miniMapColors.paused!;
    return miniMapColors.pending!;
  }
  const status = node.data.status;
  if (node.type === 'containerGroup') {
    return typeof status === 'string' ? `${miniMapColors[status] ?? '#444c56'}55` : '#21262d';
  }
  return typeof status === 'string' ? (miniMapColors[status] ?? '#444c56') : '#444c56';
}

export interface EdgeStyleConfig {
  readonly color: string;
  readonly marker: string;
  readonly strokeWidth: number;
  readonly zIndex?: number;
  readonly dash?: string;
}

const EDGE_LABEL_STYLE = { fill: '#c9d1d9', fontSize: 10, fontWeight: 600 } as const;
const EDGE_LABEL_BG_STYLE = { fill: '#161b22', fillOpacity: 0.92, stroke: '#30363d', strokeWidth: 1 } as const;
const EDGE_LABEL_BG_PADDING: [number, number] = [4, 2];

export function buildOrthogonalEdges(
  edges: readonly LayoutEdgeInput[],
  routes: ReadonlyMap<string, readonly Point[]>,
  cfg: EdgeStyleConfig,
): Edge[] {
  return edges.map(edge => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'orthogonal',
    ...(edge.label ? { label: edge.label } : {}),
    data: { points: routes.get(edge.id) },
    ...(cfg.zIndex !== undefined ? { zIndex: cfg.zIndex } : {}),
    markerEnd: { type: MarkerType.ArrowClosed, color: cfg.marker, width: 14, height: 14 },
    style: {
      stroke: cfg.color,
      strokeWidth: cfg.strokeWidth,
      ...(cfg.dash ? { strokeDasharray: cfg.dash } : {}),
    },
  }));
}

function polylineMidpoint(points: readonly Point[]): Point {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
  }
  const half = total / 2;
  let walked = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (walked + seg >= half && seg > 0) {
      const t = (half - walked) / seg;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    walked += seg;
  }
  return points[Math.floor(points.length / 2)]!;
}

function OrthogonalEdge(props: EdgeProps<Edge<{ readonly points?: readonly Point[] }>>) {
  const points = props.data?.points;
  let path: string;
  let labelX: number | undefined;
  let labelY: number | undefined;
  if (points && points.length >= 2) {
    path = orthogonalPath(points);
    if (props.label) {
      const mid = polylineMidpoint(points);
      labelX = mid.x;
      labelY = mid.y;
    }
  } else {
    const [smoothPath, smoothX, smoothY] = getSmoothStepPath({
      sourceX: props.sourceX,
      sourceY: props.sourceY,
      targetX: props.targetX,
      targetY: props.targetY,
      sourcePosition: props.sourcePosition,
      targetPosition: props.targetPosition,
      borderRadius: 6,
    });
    path = smoothPath;
    labelX = smoothX;
    labelY = smoothY;
  }
  return (
    <BaseEdge
      id={props.id}
      path={path}
      markerEnd={props.markerEnd}
      style={props.style}
      label={props.label}
      labelX={labelX}
      labelY={labelY}
      labelStyle={EDGE_LABEL_STYLE}
      labelBgStyle={EDGE_LABEL_BG_STYLE}
      labelBgPadding={EDGE_LABEL_BG_PADDING}
      labelBgBorderRadius={4}
    />
  );
}

const edgeTypes = { orthogonal: OrthogonalEdge };

function FitViewOnLayout({ layoutKey, bounds }: { readonly layoutKey: string; readonly bounds: Bounds | null }) {
  const { fitBounds } = useReactFlow();
  const appliedRef = useRef('');
  useEffect(() => {
    if (!layoutKey || !bounds || appliedRef.current === layoutKey) return;
    const frame = requestAnimationFrame(() => {
      appliedRef.current = layoutKey;
      void fitBounds(bounds, { padding: 0.12 });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitBounds, layoutKey, bounds]);
  return null;
}

export interface AsyncLayoutState<T> {
  readonly key: string;
  readonly model: T | null;
  readonly layout: GraphLayout;
  readonly error: string | null;
}

export function useAsyncLayout<T>(
  key: string,
  model: T,
  compute: (current: T) => Promise<GraphLayout>,
): AsyncLayoutState<T> {
  const [state, setState] = useState<AsyncLayoutState<T>>({
    key: '',
    model: null,
    layout: EMPTY_GRAPH_LAYOUT,
    error: null,
  });
  const latestRef = useRef({ model, compute });

  useLayoutEffect(() => {
    latestRef.current = { model, compute };
  });

  useEffect(() => {
    let active = true;
    const { model: currentModel, compute: runLayout } = latestRef.current;
    runLayout(currentModel).then(
      layout => {
        if (active) setState({ key, model: currentModel, layout, error: null });
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (active) setState({ key, model: currentModel, layout: EMPTY_GRAPH_LAYOUT, error: message });
      },
    );
    return () => { active = false; };
  }, [key]);

  return state;
}

export interface GraphCanvasProps {
  readonly nodes: Node[];
  readonly edges: Edge[];
  readonly nodeTypes?: NodeTypes;
  readonly fitKey: string;
  readonly bounds: Bounds | null;
  readonly layoutError?: string | null;
  readonly onNodeClick: (node: Node) => void;
  readonly onNodeDoubleClick?: (node: Node) => void;
}

export function GraphCanvas({
  nodes,
  edges,
  nodeTypes,
  fitKey,
  bounds,
  layoutError,
  onNodeClick,
  onNodeDoubleClick,
}: GraphCanvasProps) {
  const [dismissedLayoutError, setDismissedLayoutError] = useState<string | null>(null);
  const visibleLayoutError = layoutError && layoutError !== dismissedLayoutError ? layoutError : null;

  return (
    <div className="flow-pane">
      {visibleLayoutError ? (
        <div className="error-banner flow-error-banner" role="alert">
          <span>Graph layout failed: {visibleLayoutError}</span>
          <button type="button" onClick={() => setDismissedLayoutError(visibleLayoutError)}>
            Dismiss
          </button>
        </div>
      ) : null}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        minZoom={0.1}
        onNodeClick={(_event, node) => onNodeClick(node)}
        onNodeDoubleClick={onNodeDoubleClick ? (_event, node) => onNodeDoubleClick(node) : undefined}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={fitKey} bounds={bounds} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeColor={miniMapNodeColor} nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.72)" />
      </ReactFlow>
    </div>
  );
}
