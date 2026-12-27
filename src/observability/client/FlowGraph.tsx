import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import type { DashboardSnapshot, DashboardTask, DashboardUnit } from '../model.ts';
import {
  buildGraphModel,
  taskNodeId,
  unitNodeId,
  type GraphModel,
} from './graph-model.ts';
import { edgeTypes, FitViewOnLayout } from './graph-shared.tsx';
import {
  layoutCompoundGraph,
  type CompoundGraphLayout,
  type CompoundNodeInput,
  type LayoutEdgeInput,
} from './layout.ts';

const COLLAPSED_W = 240;
const COLLAPSED_H = 84;
const COLLAPSED_FLAGS_H = 98;
const TASK_W = 216;
const TASK_H = 68;
const UNIT_PADDING = { top: 48, right: 20, bottom: 20, left: 20 } as const;
const UNIT_MIN_W = 256;
const UNIT_MIN_H = 136;

const OUTER_LAYOUT = { layerGap: 96, nodeGap: 48, edgeNodeGap: 24, edgeLayerGap: 28, edgeEdgeGap: 16 };
const INNER_LAYOUT = { layerGap: 72, nodeGap: 32, edgeNodeGap: 20, edgeLayerGap: 24, edgeEdgeGap: 12 };

export interface GraphSelection {
  readonly kind: 'unit' | 'task';
  readonly id: string;
}

export interface FlowGraphProps {
  readonly snapshot: DashboardSnapshot;
  readonly statusFilter: ReadonlySet<string>;
  readonly search: string;
  readonly selected: GraphSelection | null;
  readonly expandedUnits: ReadonlySet<string>;
  readonly onToggleUnit: (unitId: string) => void;
  readonly onSelect: (kind: 'unit' | 'task', id: string) => void;
}

const statusColors: Record<string, { readonly bg: string; readonly border: string; readonly text: string }> = {
  done: { bg: '#0f2d1f', border: '#2ea043', text: '#7ee787' },
  running: { bg: '#0c2640', border: '#388bfd', text: '#79c0ff' },
  verifying: { bg: '#2c2008', border: '#d29922', text: '#e3b341' },
  reviewing: { bg: '#22143a', border: '#a371f7', text: '#d2a8ff' },
  paused: { bg: '#331d0c', border: '#db6d28', text: '#ffa657' },
  failed: { bg: '#3a1114', border: '#f85149', text: '#ff7b72' },
  pending: { bg: '#1c2128', border: '#444c56', text: '#adbac7' },
};

const edgeStyles = {
  unit: { color: '#6e7681', marker: '#8b949e', strokeWidth: 1.75, zIndex: 1 },
  intra: { color: '#58a6ff', marker: '#58a6ff', strokeWidth: 1.6, zIndex: 10 },
  cross: { color: '#d29922', marker: '#d29922', strokeWidth: 1.4, zIndex: 10, dash: '4 3' },
} as const;

type EdgeKind = keyof typeof edgeStyles;

interface CommittedLayout {
  readonly key: string;
  readonly layout: CompoundGraphLayout;
  readonly units: readonly {
    readonly unitId: string;
    readonly taskIds: readonly string[];
    readonly expanded: boolean;
    readonly toggleable: boolean;
  }[];
  readonly unitEdges: readonly LayoutEdgeInput[];
  readonly intraTaskEdges: readonly LayoutEdgeInput[];
  readonly crossTaskEdges: readonly LayoutEdgeInput[];
}

const EMPTY_COMMITTED: CommittedLayout = {
  key: '',
  layout: { nodes: new Map(), routes: new Map(), bounds: null },
  units: [],
  unitEdges: [],
  intraTaskEdges: [],
  crossTaskEdges: [],
};

function toCompoundInputs(model: GraphModel): CompoundNodeInput[] {
  return model.entries.map(({ unit, tasks, expanded, intraTaskEdges }) => {
    const id = unitNodeId(unit.id);
    if (!expanded || !tasks.length) {
      const hasFlags = unit.repairAttempts > 0 || unit.needsReverify;
      return { id, width: COLLAPSED_W, height: hasFlags ? COLLAPSED_FLAGS_H : COLLAPSED_H };
    }
    return {
      id,
      children: tasks.map(task => ({ id: taskNodeId(task.id), width: TASK_W, height: TASK_H })),
      edges: intraTaskEdges,
      padding: UNIT_PADDING,
      minWidth: UNIT_MIN_W,
      minHeight: UNIT_MIN_H,
      layoutOptions: INNER_LAYOUT,
    };
  });
}

function makeEdges(
  edges: readonly LayoutEdgeInput[],
  kind: EdgeKind,
  routes: ReadonlyMap<string, readonly { readonly x: number; readonly y: number }[]>,
): Edge[] {
  const cfg = edgeStyles[kind];
  return edges.map(edge => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'orthogonal',
    data: { points: routes.get(edge.id) },
    zIndex: cfg.zIndex,
    markerEnd: { type: MarkerType.ArrowClosed, color: cfg.marker, width: 14, height: 14 },
    style: {
      stroke: cfg.color,
      strokeWidth: cfg.strokeWidth,
      ...('dash' in cfg ? { strokeDasharray: cfg.dash } : {}),
    },
  }));
}

interface NodeEntityData extends Record<string, unknown> {
  readonly kind: 'unit' | 'task';
  readonly entityId: string;
}

function isEntityData(data: Record<string, unknown>): data is NodeEntityData {
  return (data.kind === 'unit' || data.kind === 'task') && typeof data.entityId === 'string';
}

export function FlowGraph({
  snapshot,
  statusFilter,
  search,
  selected,
  expandedUnits,
  onToggleUnit,
  onSelect,
}: FlowGraphProps) {
  const [committed, setCommitted] = useState<CommittedLayout>(EMPTY_COMMITTED);

  const unitById = useMemo(
    () => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])),
    [snapshot.units],
  );
  const taskById = useMemo(
    () => new Map<string, DashboardTask>(snapshot.tasks.map(t => [t.id, t])),
    [snapshot.tasks],
  );

  const model = useMemo(
    () => buildGraphModel(snapshot, expandedUnits, statusFilter, search),
    [snapshot, expandedUnits, statusFilter, search],
  );

  const modelRef = useRef(model);
  modelRef.current = model;

  useEffect(() => {
    let active = true;
    const current = modelRef.current;

    if (!current.entries.length) {
      setCommitted({ ...EMPTY_COMMITTED, key: current.topologyKey });
      return () => { active = false; };
    }

    const inputs = toCompoundInputs(current);
    const rootEdges = [...current.unitEdges, ...current.crossTaskEdges];

    layoutCompoundGraph(inputs, rootEdges, 'RIGHT', OUTER_LAYOUT).then(
      layout => {
        if (!active) return;
        setCommitted({
          key: current.topologyKey,
          layout,
          units: current.entries.map(entry => ({
            unitId: entry.unit.id,
            taskIds: entry.tasks.map(t => t.id),
            expanded: entry.expanded,
            toggleable: entry.toggleable,
          })),
          unitEdges: current.unitEdges,
          intraTaskEdges: current.intraTaskEdges,
          crossTaskEdges: current.crossTaskEdges,
        });
      },
      () => {
        if (active) setCommitted({ ...EMPTY_COMMITTED, key: current.topologyKey });
      },
    );

    return () => { active = false; };
  }, [model.topologyKey]);

  const { nodes, edges } = useMemo(() => {
    const computedNodes: Node[] = [];

    for (const entry of committed.units) {
      const unit = unitById.get(entry.unitId);
      if (!unit) continue;
      const palette = statusColors[unit.status] ?? statusColors.pending;
      const gid = unitNodeId(unit.id);
      const box = committed.layout.nodes.get(gid);
      if (!box) continue;
      const isSelectedUnit = selected?.kind === 'unit' && selected.id === unit.id;

      const toggleButton = entry.toggleable ? (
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
          position: { x: box.x, y: box.y },
          width: box.width,
          height: box.height,
          sourcePosition: Position.Right,
          targetPosition: Position.Left,
          data: {
            kind: 'unit',
            entityId: unit.id,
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
            width: box.width,
            height: box.height,
            background: palette.bg,
            border: `2px solid ${isSelectedUnit ? '#ffffff' : palette.border}`,
            borderRadius: 8,
            color: '#e6edf3',
            padding: 8,
          },
        });
        continue;
      }

      computedNodes.push({
        id: gid,
        position: { x: box.x, y: box.y },
        width: box.width,
        height: box.height,
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        className: 'rf-unit-group',
        data: {
          kind: 'unit',
          entityId: unit.id,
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
          width: box.width,
          height: box.height,
          background: 'rgba(22, 27, 34, 0.72)',
          border: `1.5px solid ${isSelectedUnit ? '#ffffff' : palette.border}`,
          borderRadius: 10,
          color: '#e6edf3',
          padding: 0,
        },
      });

      for (const taskId of entry.taskIds) {
        const task = taskById.get(taskId);
        if (!task) continue;
        const tid = taskNodeId(task.id);
        const taskPalette = statusColors[task.status] ?? statusColors.pending;
        const localPos = box.children.get(tid) ?? { x: UNIT_PADDING.left, y: UNIT_PADDING.top };
        const isSelectedTask = selected?.kind === 'task' && selected.id === task.id;
        computedNodes.push({
          id: tid,
          parentId: gid,
          extent: 'parent',
          position: localPos,
          width: TASK_W,
          height: TASK_H,
          sourcePosition: Position.Right,
          targetPosition: Position.Left,
          data: {
            kind: 'task',
            entityId: task.id,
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
            border: `2px solid ${isSelectedTask ? '#ffffff' : taskPalette.border}`,
            borderRadius: 8,
            color: '#e6edf3',
            padding: 8,
          },
        });
      }
    }

    const computedEdges: Edge[] = [
      ...makeEdges(committed.unitEdges, 'unit', committed.layout.routes),
      ...makeEdges(committed.intraTaskEdges, 'intra', committed.layout.routes),
      ...makeEdges(committed.crossTaskEdges, 'cross', committed.layout.routes),
    ];
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, unitById, taskById, selected, onToggleUnit]);

  if (!model.entries.length) {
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
        elementsSelectable={false}
        minZoom={0.1}
        fitViewOptions={{ padding: 0.12 }}
        onNodeClick={(_event, node) => {
          if (isEntityData(node.data)) onSelect(node.data.kind, node.data.entityId);
        }}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={committed.key} bounds={committed.layout.bounds} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.7)" />
      </ReactFlow>
    </div>
  );
}
