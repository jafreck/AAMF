import { useEffect, useRef } from 'react';
import {
  BaseEdge,
  getSmoothStepPath,
  useReactFlow,
  type Edge,
  type EdgeProps,
} from '@xyflow/react';
import type { Bounds, Point } from './layout.ts';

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

export const edgeTypes = { orthogonal: OrthogonalEdge };

export function FitViewOnLayout({ layoutKey, bounds }: { readonly layoutKey: string; readonly bounds: Bounds | null }) {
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
