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
import { layoutGraphWithRoutes, type GraphLayout, type LayoutEdgeInput, type Point } from './layout.ts';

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

const COLLAPSED_W = 240;
const COLLAPSED_H = 84;
const COLLAPSED_FLAGS_H = 98;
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

interface PositionedUnit {
  readonly unitId: string;
  readonly taskIds: readonly string[];
  readonly expanded: boolean;
  readonly width: number;
  readonly height: number;
  readonly taskPositions: ReadonlyMap<string, Point>;
  readonly taskRoutes: ReadonlyMap<string, readonly Point[]>;
}

interface LayoutResult {
  readonly key: string;
  readonly positions: ReadonlyMap<string, Point>;
  readonly routes: ReadonlyMap<string, readonly Point[]>;
  readonly units: readonly PositionedUnit[];
  readonly unitEdges: readonly LayoutEdgeInput[];
  readonly intraTaskEdges: readonly LayoutEdgeInput[];
  readonly crossTaskEdges: readonly LayoutEdgeInput[];
  readonly bounds: Rect | null;
}

const EMPTY_LAYOUT: LayoutResult = {
  key: '',
  positions: new Map(),
  routes: new Map(),
  units: [],
  unitEdges: [],
  intraTaskEdges: [],
  crossTaskEdges: [],
  bounds: null,
};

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

export interface FlowGraphProps {
  readonly snapshot: DashboardSnapshot;
  readonly statusFilter: ReadonlySet<string>;
  readonly search: string;
  readonly selectedId: string | null;
  readonly expandedUnits: ReadonlySet<string>;
  readonly onToggleUnit: (unitId: string) => void;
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

export function FlowGraph({
  snapshot,
  statusFilter,
  search,
  selectedId,
  expandedUnits,
  onToggleUnit,
  onSelect,
}: FlowGraphProps) {
  const innerCacheRef = useRef(new Map<string, { key: string; layout: GraphLayout }>());
  const [layoutState, setLayoutState] = useState<LayoutResult>(EMPTY_LAYOUT);

  const query = search.trim().toLowerCase();

  const unitById = useMemo(
    () => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])),
    [snapshot.units],
  );
  const taskById = useMemo(
    () => new Map<string, DashboardTask>(snapshot.tasks.map(t => [t.id, t])),
    [snapshot.tasks],
  );

  const rawGraph = useMemo(() => {
    const tasksByUnit = new Map<string, DashboardTask[]>();
    for (const task of snapshot.tasks) {
      const bucket = tasksByUnit.get(task.unitId);
      if (bucket) bucket.push(task);
      else tasksByUnit.set(task.unitId, [task]);
    }

    const entries: { unit: DashboardUnit; tasks: DashboardTask[]; expanded: boolean }[] = [];
    const expandedUnitIds = new Set<string>();
    const visibleTaskById = new Map<string, DashboardTask>();

    for (const unit of snapshot.units) {
      const allTasks = tasksByUnit.get(unit.id) ?? [];
      const unitTextMatch = !query || unit.id.toLowerCase().includes(query) || unit.root.toLowerCase().includes(query);
      const unitStatusMatch = !statusFilter.size || statusFilter.has(unit.status);
      const matchingTasks = allTasks.filter(t => {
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
      const matchedOnlyViaTasks = (Boolean(query) && !unitTextMatch && matchingTasks.length > 0)
        || (statusFilter.size > 0 && !unitStatusMatch && matchingTasks.length > 0);
      if (!((unitTextMatch && unitStatusMatch) || matchingTasks.length > 0)) continue;

      const isExpanded = allTasks.length > 0 && (expandedUnits.has(unit.id) || matchedOnlyViaTasks);
      const shownTasks = isExpanded
        ? (query && !unitTextMatch) || (statusFilter.size > 0 && !unitStatusMatch)
          ? matchingTasks
          : allTasks
        : [];
      if (isExpanded) {
        expandedUnitIds.add(unit.id);
        for (const task of shownTasks) visibleTaskById.set(task.id, task);
      }
      entries.push({ unit, tasks: shownTasks, expanded: isExpanded });
    }

    const visibleUnitIds = new Set(entries.map(e => e.unit.id));
    const unitEdges: LayoutEdgeInput[] = entries.flatMap(({ unit }) =>
      unit.dependsOn
        .filter(dep => visibleUnitIds.has(dep))
        .map(dep => ({ id: `unit:${dep}->${unit.id}`, source: groupNodeId(dep), target: groupNodeId(unit.id) })),
    );

    const intraTaskEdges: LayoutEdgeInput[] = [];
    const crossTaskEdges: LayoutEdgeInput[] = [];
    for (const task of visibleTaskById.values()) {
      for (const dep of task.dependsOn) {
        const source = visibleTaskById.get(dep);
        if (!source) continue;
        if (!expandedUnitIds.has(source.unitId) || !expandedUnitIds.has(task.unitId)) continue;
        const edge: LayoutEdgeInput = { id: `task:${dep}->${task.id}`, source: dep, target: task.id };
        if (source.unitId === task.unitId) intraTaskEdges.push(edge);
        else crossTaskEdges.push(edge);
      }
    }

    return { entries, unitEdges, intraTaskEdges, crossTaskEdges };
  }, [snapshot.units, snapshot.tasks, expandedUnits, statusFilter, query]);

  const topologyKey = [
    rawGraph.entries.map(e => {
      const flags = e.unit.repairAttempts > 0 || e.unit.needsReverify ? 'F' : '';
      return `${e.unit.id}:${e.expanded ? 'E' : 'C'}${flags}:${e.tasks.map(t => t.id).join('/')}`;
    }).join(','),
    rawGraph.unitEdges.map(e => e.id).join(','),
    rawGraph.intraTaskEdges.map(e => e.id).join(','),
    rawGraph.crossTaskEdges.map(e => e.id).join(','),
  ].join('|');

  const rawGraphRef = useRef(rawGraph);
  rawGraphRef.current = rawGraph;

  useEffect(() => {
    let active = true;
    const current = rawGraphRef.current;

    if (!current.entries.length) {
      setLayoutState({ ...EMPTY_LAYOUT, key: topologyKey });
      return () => { active = false; };
    }

    const compute = async () => {
      const unitEntries: PositionedUnit[] = await Promise.all(current.entries.map(async ({ unit, tasks, expanded }) => {
        if (!expanded || !tasks.length) {
          const hasFlags = unit.repairAttempts > 0 || unit.needsReverify;
          return {
            unitId: unit.id,
            taskIds: [],
            expanded: false,
            width: COLLAPSED_W,
            height: hasFlags ? COLLAPSED_FLAGS_H : COLLAPSED_H,
            taskPositions: new Map<string, Point>(),
            taskRoutes: new Map<string, readonly Point[]>(),
          } satisfies PositionedUnit;
        }
        const taskIds = new Set(tasks.map(t => t.id));
        const taskNodes = tasks.map(t => ({ id: t.id, width: TASK_W, height: TASK_H }));
        const taskEdges = current.intraTaskEdges.filter(e => taskIds.has(e.source) && taskIds.has(e.target));
        const innerKey = `${tasks.map(t => t.id).join(',')}|${taskEdges.map(e => e.id).join(',')}`;
        const cached = innerCacheRef.current.get(unit.id);
        let inner: GraphLayout;
        if (cached && cached.key === innerKey) {
          inner = cached.layout;
        } else {
          inner = await layoutGraphWithRoutes(taskNodes, taskEdges, 'RIGHT', INNER_LAYOUT);
          innerCacheRef.current.set(unit.id, { key: innerKey, layout: inner });
        }
        let maxRight = TASK_W;
        let maxBottom = TASK_H;
        for (const task of tasks) {
          const pos = inner.positions.get(task.id) ?? { x: 0, y: 0 };
          if (pos.x + TASK_W > maxRight) maxRight = pos.x + TASK_W;
          if (pos.y + TASK_H > maxBottom) maxBottom = pos.y + TASK_H;
        }
        return {
          unitId: unit.id,
          taskIds: tasks.map(t => t.id),
          expanded: true,
          width: Math.max(UNIT_MIN_W, UNIT_PAD_X * 2 + maxRight),
          height: Math.max(UNIT_MIN_H, UNIT_HEADER_H + maxBottom + UNIT_PAD_BOTTOM),
          taskPositions: inner.positions,
          taskRoutes: inner.routes,
        } satisfies PositionedUnit;
      }));
      const outerNodes = unitEntries.map(entry => ({
        id: groupNodeId(entry.unitId),
        width: entry.width,
        height: entry.height,
      }));
      const outer = await layoutGraphWithRoutes(outerNodes, current.unitEdges, 'RIGHT', OUTER_LAYOUT);
      if (active) {
        setLayoutState({
          key: topologyKey,
          positions: outer.positions,
          routes: outer.routes,
          units: unitEntries,
          unitEdges: current.unitEdges,
          intraTaskEdges: current.intraTaskEdges,
          crossTaskEdges: current.crossTaskEdges,
          bounds: computeBounds(outerNodes, outer.positions, outer.routes),
        });
      }
    };

    compute().catch(() => {
      if (active) setLayoutState({ ...EMPTY_LAYOUT, key: topologyKey });
    });
    return () => { active = false; };
  }, [topologyKey]);

  const { nodes, edges } = useMemo(() => {
    const computedNodes: Node[] = [];
    const intraPointsByEdge = new Map<string, readonly Point[]>();

    for (const entry of layoutState.units) {
      const unit = unitById.get(entry.unitId);
      if (!unit) continue;
      const palette = statusColors[unit.status] ?? statusColors.pending;
      const gid = groupNodeId(unit.id);
      const outerPos = layoutState.positions.get(gid) ?? { x: 0, y: 0 };
      const hasTasks = unit.taskTotal > 0;

      const toggleButton = hasTasks ? (
        <button
          type="button"
          className="rf-unit-toggle"
          aria-label={entry.expanded ? `Collapse unit ${unit.id}` : `Expand unit ${unit.id}`}
          title={entry.expanded ? 'Collapse tasks' : 'Expand tasks'}
          onClick={event => {
            event.stopPropagation();
            onToggleUnit(unit.id);
          }}
        >
          {entry.expanded ? '▾' : '▸'}
        </button>
      ) : null;

      if (!entry.expanded) {
        computedNodes.push({
          id: gid,
          position: outerPos,
          sourcePosition: Position.Right,
          targetPosition: Position.Left,
          data: {
            label: (
              <div className="rf-node-body">
                <div className="rf-node-head">
                  <div className="rf-unit-group-title">
                    {toggleButton}
                    <strong>{unit.id}</strong>
                  </div>
                  <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{unit.status}</span>
                </div>
                <div className="rf-node-meta">
                  <span>{unit.root}</span>
                  <span>{unit.taskDone}/{unit.taskTotal} tasks</span>
                </div>
                {(unit.repairAttempts > 0 || unit.needsReverify) ? (
                  <div className="rf-node-flags">
                    {unit.repairAttempts > 0 ? <span>repairs: {unit.repairAttempts}</span> : null}
                    {unit.needsReverify ? <span>reverify</span> : null}
                  </div>
                ) : null}
              </div>
            ),
          },
          style: {
            width: entry.width,
            height: entry.height,
            background: palette.bg,
            border: `2px solid ${selectedId === unit.id ? '#ffffff' : palette.border}`,
            borderRadius: 8,
            color: '#e6edf3',
            padding: 8,
          },
        });
        continue;
      }

      const offsetX = outerPos.x + UNIT_PAD_X;
      const offsetY = outerPos.y + UNIT_HEADER_H;
      for (const [edgeId, pts] of entry.taskRoutes) {
        intraPointsByEdge.set(edgeId, pts.map(pt => ({ x: pt.x + offsetX, y: pt.y + offsetY })));
      }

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
                {toggleButton}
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
          width: entry.width,
          height: entry.height,
          background: 'rgba(22, 27, 34, 0.72)',
          border: `1.5px solid ${selectedId === unit.id ? '#ffffff' : palette.border}`,
          borderRadius: 10,
          color: '#e6edf3',
        },
      });

      for (const taskId of entry.taskIds) {
        const task = taskById.get(taskId);
        if (!task) continue;
        const taskPalette = statusColors[task.status] ?? statusColors.pending;
        const localPos = entry.taskPositions.get(task.id) ?? { x: 0, y: 0 };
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
      ...layoutState.unitEdges.map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'orthogonal',
        data: { points: layoutState.routes.get(edge.id) },
        zIndex: 1,
        markerEnd: { type: MarkerType.ArrowClosed, color: '#8b949e', width: 14, height: 14 },
        style: { stroke: '#6e7681', strokeWidth: 1.75 },
      })),
      ...layoutState.intraTaskEdges.map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'orthogonal',
        data: { points: intraPointsByEdge.get(edge.id) },
        zIndex: 10,
        markerEnd: { type: MarkerType.ArrowClosed, color: '#58a6ff', width: 14, height: 14 },
        style: { stroke: '#58a6ff', strokeWidth: 1.6 },
      })),
      ...layoutState.crossTaskEdges.map(edge => ({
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
  }, [layoutState, unitById, taskById, selectedId, onToggleUnit]);

  if (!rawGraph.entries.length) {
    return <div className="empty-pane">No units or tasks match the current view.</div>;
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
          else onSelect('task', node.id);
        }}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={layoutState.key} bounds={layoutState.bounds} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.7)" />
      </ReactFlow>
    </div>
  );
}
