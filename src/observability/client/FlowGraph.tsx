import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BaseEdge,
  Controls,
  getSmoothStepPath,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type Rect,
} from '@xyflow/react';
import type { DashboardSnapshot, DashboardTask, DashboardUnit } from '../model.ts';
import { layoutGraphWithRoutes, type Point } from './layout.ts';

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

const TASK_W = 216;
const TASK_H = 68;
const UNIT_PAD_X = 20;
const UNIT_HEADER_H = 48;
const UNIT_PAD_BOTTOM = 20;
const UNIT_MIN_W = 256;
const UNIT_MIN_H = 136;

const OUTER_LAYOUT = { layerGap: 96, nodeGap: 48, edgeNodeGap: 24, edgeLayerGap: 28, edgeEdgeGap: 16 };
const INNER_LAYOUT = { layerGap: 72, nodeGap: 32, edgeNodeGap: 20, edgeLayerGap: 24, edgeEdgeGap: 12 };

function groupNodeId(unitId: string): string {
  return `group:${unitId}`;
}

interface PositionedUnitGroup {
  readonly unit: DashboardUnit;
  readonly tasks: readonly DashboardTask[];
  readonly width: number;
  readonly height: number;
  readonly taskPositions: ReadonlyMap<string, Point>;
  readonly taskRoutes: ReadonlyMap<string, readonly Point[]>;
}

interface LayoutResult {
  readonly key: string;
  readonly positions: ReadonlyMap<string, Point>;
  readonly routes: ReadonlyMap<string, readonly Point[]>;
  readonly groups: ReadonlyMap<string, PositionedUnitGroup>;
  readonly bounds: Rect | null;
}

function computeBounds(
  nodes: readonly { readonly id: string; readonly width: number; readonly height: number }[],
  positions: ReadonlyMap<string, Point>,
  routes: ReadonlyMap<string, readonly Point[]>,
): Rect | null {
  if (!nodes.length) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const node of nodes) {
    const pos = positions.get(node.id) ?? { x: 0, y: 0 };
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + node.width);
    maxY = Math.max(maxY, pos.y + node.height);
  }
  for (const pts of routes.values()) {
    for (const pt of pts) {
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const padX = Math.max(48, Math.round(width * 0.06));
  const padY = Math.max(48, Math.round(height * 0.1));
  return { x: minX - padX, y: minY - padY, width: width + padX * 2, height: height + padY * 2 };
}

function FitViewOnLayout({ layoutKey, bounds }: { readonly layoutKey: string; readonly bounds: Rect | null }) {
  const { fitBounds } = useReactFlow();
  const appliedRef = useRef('');
  useEffect(() => {
    if (!layoutKey || !bounds || appliedRef.current === layoutKey) return;
    appliedRef.current = layoutKey;
    const frame = requestAnimationFrame(() => {
      void fitBounds(bounds, { padding: 0 });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitBounds, layoutKey, bounds]);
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
  const [layoutState, setLayoutState] = useState<LayoutResult>({
    key: '',
    positions: new Map(),
    routes: new Map(),
    groups: new Map(),
    bounds: null,
  });

  const query = search.trim().toLowerCase();

  const rawGraph = useMemo(() => {
    if (mode === 'unit') {
      const visibleUnits = snapshot.units.filter(u => {
        if (statusFilter.size && !statusFilter.has(u.status)) return false;
        if (query && !u.id.toLowerCase().includes(query) && !u.root.toLowerCase().includes(query)) return false;
        return true;
      });
      const ids = new Set(visibleUnits.map(u => u.id));
      const layoutNodes = visibleUnits.map(u => ({ id: u.id, width: 220, height: 76 }));
      const layoutEdges = visibleUnits.flatMap(u =>
        u.dependsOn
          .filter(dep => ids.has(dep))
          .map(dep => ({ id: `${dep}->${u.id}`, source: dep, target: u.id })),
      );
      return {
        visibleUnits,
        visibleTasks: [] as DashboardTask[],
        unitGroups: [] as { unit: DashboardUnit; tasks: DashboardTask[] }[],
        layoutNodes,
        layoutEdges,
        unitEdges: layoutEdges,
        intraTaskEdges: [] as { id: string; source: string; target: string }[],
        crossTaskEdges: [] as { id: string; source: string; target: string }[],
      };
    }

    const visibleTasks = snapshot.tasks.filter(t => {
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
    const taskById = new Map(visibleTasks.map(t => [t.id, t]));
    const tasksByUnit = new Map<string, DashboardTask[]>();
    for (const task of visibleTasks) {
      const bucket = tasksByUnit.get(task.unitId);
      if (bucket) bucket.push(task);
      else tasksByUnit.set(task.unitId, [task]);
    }
    const visibleUnits = snapshot.units.filter(u => tasksByUnit.has(u.id));
    const unitIds = new Set(visibleUnits.map(u => u.id));
    const unitGroups = visibleUnits.map(unit => ({ unit, tasks: tasksByUnit.get(unit.id) ?? [] }));
    const unitEdges = visibleUnits.flatMap(u =>
      u.dependsOn
        .filter(dep => unitIds.has(dep))
        .map(dep => ({ id: `unit:${dep}->${u.id}`, source: groupNodeId(dep), target: groupNodeId(u.id) })),
    );
    const intraTaskEdges: { id: string; source: string; target: string }[] = [];
    const crossTaskEdges: { id: string; source: string; target: string }[] = [];
    for (const task of visibleTasks) {
      for (const dep of task.dependsOn) {
        const source = taskById.get(dep);
        if (!source) continue;
        const edge = { id: `task:${dep}->${task.id}`, source: dep, target: task.id };
        if (source.unitId === task.unitId) intraTaskEdges.push(edge);
        else crossTaskEdges.push(edge);
      }
    }
    return {
      visibleUnits,
      visibleTasks,
      unitGroups,
      layoutNodes: visibleTasks.map(t => ({ id: t.id, width: TASK_W, height: TASK_H })),
      layoutEdges: [...unitEdges, ...intraTaskEdges, ...crossTaskEdges],
      unitEdges,
      intraTaskEdges,
      crossTaskEdges,
    };
  }, [snapshot.units, snapshot.tasks, mode, statusFilter, query]);

  const topologyKey = `${mode}|${rawGraph.visibleUnits.map(u => u.id).join(',')}|${rawGraph.layoutNodes.map(n => `${n.id}:${n.width}x${n.height}`).join(',')}|${rawGraph.layoutEdges.map(e => e.id).join(',')}`;
  const rawGraphRef = useRef(rawGraph);
  rawGraphRef.current = rawGraph;

  useEffect(() => {
    let active = true;
    const current = rawGraphRef.current;
    if (mode === 'unit') {
      layoutGraphWithRoutes(current.layoutNodes, current.layoutEdges, 'RIGHT', OUTER_LAYOUT).then(
        next => {
          if (active) {
            setLayoutState({
              key: topologyKey,
              positions: next.positions,
              routes: next.routes,
              groups: new Map(),
              bounds: computeBounds(current.layoutNodes, next.positions, next.routes),
            });
          }
        },
        () => {
          if (active) {
            setLayoutState({ key: topologyKey, positions: new Map(), routes: new Map(), groups: new Map(), bounds: null });
          }
        },
      );
      return () => { active = false; };
    }

    const computeGrouped = async () => {
      const groupEntries = await Promise.all(current.unitGroups.map(async ({ unit, tasks }) => {
        const taskIds = new Set(tasks.map(t => t.id));
        const taskNodes = tasks.map(t => ({ id: t.id, width: TASK_W, height: TASK_H }));
        const taskEdges = current.intraTaskEdges.filter(e => taskIds.has(e.source) && taskIds.has(e.target));
        const inner = await layoutGraphWithRoutes(taskNodes, taskEdges, 'RIGHT', INNER_LAYOUT);
        let maxRight = TASK_W;
        let maxBottom = TASK_H;
        for (const task of tasks) {
          const pos = inner.positions.get(task.id) ?? { x: 0, y: 0 };
          if (pos.x + TASK_W > maxRight) maxRight = pos.x + TASK_W;
          if (pos.y + TASK_H > maxBottom) maxBottom = pos.y + TASK_H;
        }
        return [
          unit.id,
          {
            unit,
            tasks,
            width: Math.max(UNIT_MIN_W, UNIT_PAD_X * 2 + maxRight),
            height: Math.max(UNIT_MIN_H, UNIT_HEADER_H + maxBottom + UNIT_PAD_BOTTOM),
            taskPositions: inner.positions,
            taskRoutes: inner.routes,
          } satisfies PositionedUnitGroup,
        ] as const;
      }));
      const outerNodes = groupEntries.map(([unitId, group]) => ({
        id: groupNodeId(unitId),
        width: group.width,
        height: group.height,
      }));
      const outer = await layoutGraphWithRoutes(outerNodes, current.unitEdges, 'RIGHT', OUTER_LAYOUT);
      if (active) {
        setLayoutState({
          key: topologyKey,
          positions: outer.positions,
          routes: outer.routes,
          groups: new Map(groupEntries),
          bounds: computeBounds(outerNodes, outer.positions, outer.routes),
        });
      }
    };

    computeGrouped().catch(() => {
      if (active) {
        setLayoutState({ key: topologyKey, positions: new Map(), routes: new Map(), groups: new Map(), bounds: null });
      }
    });
    return () => { active = false; };
  }, [topologyKey, mode]);

  const { positions, routes, groups, bounds } = layoutState;

  const { nodes, edges } = useMemo(() => {
    if (mode === 'unit') {
      const computedNodes: Node[] = rawGraph.visibleUnits.map(u => {
        const palette = statusColors[u.status] ?? statusColors.pending;
        const pos = positions.get(u.id) ?? { x: 0, y: 0 };
        return {
          id: u.id,
          position: pos,
          sourcePosition: Position.Right,
          targetPosition: Position.Left,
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
      });
      const computedEdges: Edge[] = rawGraph.unitEdges.map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'orthogonal',
        data: { points: routes.get(edge.id) },
        markerEnd: { type: MarkerType.ArrowClosed, color: '#8b949e', width: 14, height: 14 },
        style: { stroke: '#6e7681', strokeWidth: 1.6 },
      }));
      return { nodes: computedNodes, edges: computedEdges };
    }

    const computedNodes: Node[] = [];
    const intraPointsByEdge = new Map<string, readonly Point[]>();
    for (const { unit, tasks } of rawGraph.unitGroups) {
      const palette = statusColors[unit.status] ?? statusColors.pending;
      const group = groups.get(unit.id);
      const gid = groupNodeId(unit.id);
      const outerPos = positions.get(gid) ?? { x: 0, y: 0 };
      if (group) {
        const offsetX = outerPos.x + UNIT_PAD_X;
        const offsetY = outerPos.y + UNIT_HEADER_H;
        for (const [edgeId, pts] of group.taskRoutes) {
          intraPointsByEdge.set(edgeId, pts.map(pt => ({ x: pt.x + offsetX, y: pt.y + offsetY })));
        }
      }
      const width = group?.width ?? UNIT_MIN_W;
      const height = group?.height ?? UNIT_MIN_H;
      computedNodes.push({
        id: gid,
        position: outerPos,
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        className: 'rf-unit-group',
        data: {
          label: (
            <div className="rf-unit-group-head">
              <div className="rf-unit-group-title">
                <strong>{unit.id}</strong>
                <span className="rf-unit-group-root">{unit.root}</span>
              </div>
              <div className="rf-unit-group-meta">
                <span>{unit.taskDone}/{unit.taskTotal}</span>
                <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{unit.status}</span>
              </div>
            </div>
          ),
        },
        style: {
          width,
          height,
          background: 'rgba(22, 27, 34, 0.72)',
          border: `1.5px solid ${selectedId === unit.id ? '#ffffff' : palette.border}`,
          borderRadius: 10,
          color: '#e6edf3',
        },
      });
      for (const task of tasks) {
        const taskPalette = statusColors[task.status] ?? statusColors.pending;
        const localPos = group?.taskPositions.get(task.id) ?? { x: 0, y: 0 };
        computedNodes.push({
          id: task.id,
          parentId: gid,
          extent: 'parent',
          position: { x: UNIT_PAD_X + localPos.x, y: UNIT_HEADER_H + localPos.y },
          sourcePosition: Position.Right,
          targetPosition: Position.Left,
          data: {
            label: (
              <div className="rf-node-body">
                <div className="rf-node-head">
                  <strong>{task.id}</strong>
                  <span className="badge" style={{ color: taskPalette.text, borderColor: taskPalette.border }}>{task.status}</span>
                </div>
                <div className="rf-node-meta">
                  <span>{task.commitSha ? task.commitSha.slice(0, 7) : `att ${task.attempts}`}</span>
                  <span>{task.sources.length} src</span>
                </div>
              </div>
            ),
          },
          style: {
            width: TASK_W,
            height: TASK_H,
            background: taskPalette.bg,
            border: `2px solid ${selectedId === task.id ? '#ffffff' : taskPalette.border}`,
            borderRadius: 8,
            color: '#e6edf3',
            padding: 8,
          },
        });
      }
    }

    const computedEdges: Edge[] = [
      ...rawGraph.unitEdges.map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'orthogonal',
        data: { points: routes.get(edge.id) },
        zIndex: 1,
        markerEnd: { type: MarkerType.ArrowClosed, color: '#8b949e', width: 14, height: 14 },
        style: { stroke: '#6e7681', strokeWidth: 1.75 },
      })),
      ...rawGraph.intraTaskEdges.map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'orthogonal',
        data: { points: intraPointsByEdge.get(edge.id) },
        zIndex: 10,
        markerEnd: { type: MarkerType.ArrowClosed, color: '#58a6ff', width: 14, height: 14 },
        style: { stroke: '#58a6ff', strokeWidth: 1.6 },
      })),
      ...rawGraph.crossTaskEdges.map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'orthogonal',
        zIndex: 10,
        markerEnd: { type: MarkerType.ArrowClosed, color: '#d29922', width: 14, height: 14 },
        style: { stroke: '#d29922', strokeWidth: 1.4, strokeDasharray: '4 3' },
      })),
    ];
    return { nodes: computedNodes, edges: computedEdges };
  }, [rawGraph, mode, positions, routes, groups, selectedId]);

  if (!rawGraph.layoutNodes.length) {
    return <div className="empty-pane">No {mode === 'unit' ? 'units' : 'tasks'} match the current view.</div>;
  }

  return (
    <div className="flow-pane">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        minZoom={0.1}
        fitViewOptions={{ padding: 0.14 }}
        onNodeClick={(_event, node) => {
          if (node.id.startsWith('group:')) onSelect('unit', node.id.slice(6));
          else onSelect(mode, node.id);
        }}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={layoutState.key} bounds={bounds} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.7)" />
      </ReactFlow>
    </div>
  );
}
