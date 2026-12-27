import { useEffect, useRef, useState } from 'react';
import {
  Background,
  BaseEdge,
  Controls,
  getSmoothStepPath,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
} from '@xyflow/react';
import { EMPTY_GRAPH_LAYOUT, type Bounds, type GraphLayout, type Point } from './layout.ts';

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
  });
  const latestRef = useRef({ model, compute });
  latestRef.current = { model, compute };

  useEffect(() => {
    let active = true;
    const { model: currentModel, compute: runLayout } = latestRef.current;
    runLayout(currentModel).then(
      layout => {
        if (active) setState({ key, model: currentModel, layout });
      },
      () => {
        if (active) setState({ key, model: currentModel, layout: EMPTY_GRAPH_LAYOUT });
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
  readonly bounds: Bounds | null;
  readonly onNodeClick: (node: Node) => void;
}

export function GraphCanvas({ nodes, edges, layoutKey, bounds, onNodeClick }: GraphCanvasProps) {
  return (
    <div className="flow-pane">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        minZoom={0.1}
        fitViewOptions={{ padding: 0.12 }}
        onNodeClick={(_event, node) => onNodeClick(node)}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={layoutKey} bounds={bounds} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.7)" />
      </ReactFlow>
    </div>
  );
}
