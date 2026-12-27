import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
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
} from '@xyflow/react';
import {
  EMPTY_GRAPH_LAYOUT,
  type Bounds,
  type GraphLayout,
  type LayoutEdgeInput,
  type Point,
} from './layout.ts';

export interface StatusPalette {
  readonly bg: string;
  readonly border: string;
  readonly text: string;
}

const statusPalettes: Readonly<Record<string, StatusPalette>> = {
  done: { bg: 'var(--status-done-bg)', border: 'var(--status-done-border)', text: 'var(--status-done-text)' },
  running: { bg: 'var(--status-running-bg)', border: 'var(--status-running-border)', text: 'var(--status-running-text)' },
  verifying: { bg: 'var(--status-verifying-bg)', border: 'var(--status-verifying-border)', text: 'var(--status-verifying-text)' },
  reviewing: { bg: 'var(--status-reviewing-bg)', border: 'var(--status-reviewing-border)', text: 'var(--status-reviewing-text)' },
  paused: { bg: 'var(--status-paused-bg)', border: 'var(--status-paused-border)', text: 'var(--status-paused-text)' },
  failed: { bg: 'var(--status-failed-bg)', border: 'var(--status-failed-border)', text: 'var(--status-failed-text)' },
  pending: { bg: 'var(--status-pending-bg)', border: 'var(--status-pending-border)', text: 'var(--status-pending-text)' },
  cancelled: { bg: 'var(--status-cancelled-bg)', border: 'var(--status-cancelled-border)', text: 'var(--status-cancelled-text)' },
  interrupted: { bg: 'var(--status-interrupted-bg)', border: 'var(--status-interrupted-border)', text: 'var(--status-interrupted-text)' },
};

export function paletteFor(status: string): StatusPalette {
  return statusPalettes[status] ?? statusPalettes.pending;
}

export function cardStyle(
  width: number,
  height: number,
  background: string,
  borderColor: string,
  selected: boolean,
  options?: { readonly borderWidth?: number; readonly borderRadius?: number; readonly padding?: number },
): CSSProperties {
  return {
    width,
    height,
    background,
    border: `${options?.borderWidth ?? 2}px solid ${selected ? '#ffffff' : borderColor}`,
    borderRadius: options?.borderRadius ?? 8,
    color: '#e6edf3',
    padding: options?.padding ?? 8,
  };
}

export interface EdgeStyleConfig {
  readonly color: string;
  readonly marker: string;
  readonly strokeWidth: number;
  readonly zIndex?: number;
  readonly dash?: string;
}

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

function orthogonalPath(points: readonly Point[]): string {
  return points.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
}

function OrthogonalEdge(props: EdgeProps<Edge<{ readonly points?: readonly Point[] }>>) {
  const points = props.data?.points;
  const path = points && points.length >= 2
    ? orthogonalPath(points)
    : getSmoothStepPath({
        sourceX: props.sourceX,
        sourceY: props.sourceY,
        targetX: props.targetX,
        targetY: props.targetY,
        sourcePosition: props.sourcePosition,
        targetPosition: props.targetPosition,
        borderRadius: 0,
      })[0];
  return <BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} style={props.style} />;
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
  readonly layoutKey: string;
  readonly fitKey?: string;
  readonly bounds: Bounds | null;
  readonly layoutError?: string | null;
  readonly onNodeClick: (node: Node) => void;
}

export function GraphCanvas({ nodes, edges, layoutKey, fitKey, bounds, layoutError, onNodeClick }: GraphCanvasProps) {
  return (
    <div className="flow-pane">
      {layoutError ? (
        <div className="error-banner flow-error-banner" role="alert">
          <span>Graph layout failed: {layoutError}</span>
        </div>
      ) : null}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        minZoom={0.1}
        onNodeClick={(_event, node) => onNodeClick(node)}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={fitKey ?? layoutKey} bounds={bounds} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.7)" />
      </ReactFlow>
    </div>
  );
}
