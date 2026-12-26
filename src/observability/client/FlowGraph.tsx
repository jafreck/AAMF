import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import type { DashboardSnapshot } from '../model.ts';
import { layoutGraph } from './layout.ts';

function FitViewOnLayout({ layoutKey }: { readonly layoutKey: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (!layoutKey) return;
    const frame = requestAnimationFrame(() => {
      void fitView({ padding: 0.15 });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitView, layoutKey]);
  return null;
}

export type GraphMode = 'unit' | 'task';

export interface FlowGraphProps {
  readonly snapshot: DashboardSnapshot;
  readonly mode: GraphMode;
  readonly statusFilter: ReadonlySet<string>;
  readonly search: string;
  readonly selectedId: string | null;
  readonly onSelect: (kind: 'unit' | 'task', id: string) => void;
}

const statusColors: Record<string, { bg: string; border: string; text: string }> = {
  done: { bg: '#0f2d1f', border: '#2ea043', text: '#7ee787' },
  running: { bg: '#0c2640', border: '#388bfd', text: '#79c0ff' },
  verifying: { bg: '#2c2008', border: '#d29922', text: '#e3b341' },
  reviewing: { bg: '#22143a', border: '#a371f7', text: '#d2a8ff' },
  paused: { bg: '#331d0c', border: '#db6d28', text: '#ffa657' },
  failed: { bg: '#3a1114', border: '#f85149', text: '#ff7b72' },
  pending: { bg: '#1c2128', border: '#444c56', text: '#adbac7' },
};

export function FlowGraph({ snapshot, mode, statusFilter, search, selectedId, onSelect }: FlowGraphProps) {
  const [layoutState, setLayoutState] = useState<{
    readonly key: string;
    readonly positions: Map<string, { readonly x: number; readonly y: number }>;
  }>({ key: '', positions: new Map() });

  const query = search.trim().toLowerCase();

  const rawGraph = useMemo(() => {
    if (mode === 'unit') {
      const visible = snapshot.units.filter(u => {
        if (statusFilter.size && !statusFilter.has(u.status)) return false;
        if (query && !u.id.toLowerCase().includes(query) && !u.root.toLowerCase().includes(query)) return false;
        return true;
      });
      const ids = new Set(visible.map(u => u.id));
      const layoutNodes = visible.map(u => ({ id: u.id, width: 220, height: 76 }));
      const layoutEdges = visible.flatMap(u =>
        u.dependsOn
          .filter(dep => ids.has(dep))
          .map(dep => ({ id: `${dep}->${u.id}`, source: dep, target: u.id })),
      );
      return { visibleUnits: visible, visibleTasks: [], layoutNodes, layoutEdges };
    }

    const visible = snapshot.tasks.filter(t => {
      if (statusFilter.size && !statusFilter.has(t.status)) return false;
      if (
        query
        && !t.id.toLowerCase().includes(query)
        && !t.unitId.toLowerCase().includes(query)
        && !t.description.toLowerCase().includes(query)
      ) {
        return false;
      }
      return true;
    });
    const ids = new Set(visible.map(t => t.id));
    const layoutNodes = visible.map(t => ({ id: t.id, width: 230, height: 72 }));
    const layoutEdges = visible.flatMap(t =>
      t.dependsOn
        .filter(dep => ids.has(dep))
        .map(dep => ({ id: `${dep}->${t.id}`, source: dep, target: t.id })),
    );
    return { visibleUnits: [], visibleTasks: visible, layoutNodes, layoutEdges };
  }, [snapshot.units, snapshot.tasks, mode, statusFilter, query]);

  const topologyKey = `${mode}|${rawGraph.layoutNodes.map(n => `${n.id}:${n.width}x${n.height}`).join(',')}|${rawGraph.layoutEdges.map(e => e.id).join(',')}`;
  const layoutNodesRef = useRef(rawGraph.layoutNodes);
  const layoutEdgesRef = useRef(rawGraph.layoutEdges);
  layoutNodesRef.current = rawGraph.layoutNodes;
  layoutEdgesRef.current = rawGraph.layoutEdges;

  useEffect(() => {
    let active = true;
    layoutGraph(layoutNodesRef.current, layoutEdgesRef.current, 'RIGHT').then(
      next => { if (active) setLayoutState({ key: topologyKey, positions: next }); },
      () => { if (active) setLayoutState({ key: topologyKey, positions: new Map() }); },
    );
    return () => { active = false; };
  }, [topologyKey]);

  const { positions } = layoutState;

  const { nodes, edges } = useMemo(() => {
    const computedNodes: Node[] = mode === 'unit'
      ? rawGraph.visibleUnits.map(u => {
          const palette = statusColors[u.status] ?? statusColors.pending;
          const pos = positions.get(u.id) ?? { x: 0, y: 0 };
          return {
            id: u.id,
            position: pos,
            data: {
              label: (
                <div className="rf-node-body">
                  <div className="rf-node-head">
                    <strong>{u.id}</strong>
                    <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{u.status}</span>
                  </div>
                  <div className="rf-node-meta">
                    <span>{u.root}</span>
                    <span>{u.taskDone}/{u.taskTotal} tasks</span>
                  </div>
                  {(u.repairAttempts > 0 || u.needsReverify) ? (
                    <div className="rf-node-flags">
                      {u.repairAttempts > 0 ? <span>repairs: {u.repairAttempts}</span> : null}
                      {u.needsReverify ? <span>reverify</span> : null}
                    </div>
                  ) : null}
                </div>
              ),
            },
            style: {
              width: 220,
              background: palette.bg,
              border: `2px solid ${selectedId === u.id ? '#ffffff' : palette.border}`,
              borderRadius: 8,
              color: '#e6edf3',
              padding: 8,
            },
          };
        })
      : rawGraph.visibleTasks.map(t => {
          const palette = statusColors[t.status] ?? statusColors.pending;
          const pos = positions.get(t.id) ?? { x: 0, y: 0 };
          return {
            id: t.id,
            position: pos,
            data: {
              label: (
                <div className="rf-node-body">
                  <div className="rf-node-head">
                    <strong>{t.id}</strong>
                    <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{t.status}</span>
                  </div>
                  <div className="rf-node-meta">
                    <span>{t.unitId}</span>
                    <span>{t.commitSha ? t.commitSha.slice(0, 7) : `att ${t.attempts}`}</span>
                  </div>
                </div>
              ),
            },
            style: {
              width: 230,
              background: palette.bg,
              border: `2px solid ${selectedId === t.id ? '#ffffff' : palette.border}`,
              borderRadius: 8,
              color: '#e6edf3',
              padding: 8,
            },
          };
        });
    const computedEdges: Edge[] = rawGraph.layoutEdges.map(edge => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      animated: false,
      markerEnd: { type: MarkerType.ArrowClosed, color: '#6e7681' },
      style: { stroke: '#6e7681', strokeWidth: 1.6 },
    }));
    return { nodes: computedNodes, edges: computedEdges };
  }, [rawGraph, mode, positions, selectedId]);

  if (!rawGraph.layoutNodes.length) {
    return <div className="empty-pane">No {mode === 'unit' ? 'units' : 'tasks'} match the current view.</div>;
  }

  return (
    <div className="flow-pane">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        onNodeClick={(_event, node) => onSelect(mode, node.id)}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={layoutState.key} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.7)" />
      </ReactFlow>
    </div>
  );
}
