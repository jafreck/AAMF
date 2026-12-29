import { useMemo, type ReactNode } from 'react';
import { Position, type Edge, type Node } from '@xyflow/react';
import type { DashboardSnapshot, DashboardTask, DashboardUnit } from '../model.ts';
import { shortCommit } from './format.ts';
import {
  buildGraphModel,
  taskNodeId,
  unitNodeId,
  type GraphModel,
} from './graph-model.ts';
import {
  buildOrthogonalEdges,
  cardStyle,
  GraphCanvas,
  paletteFor,
  useAsyncLayout,
  type EdgeStyleConfig,
} from './graph-shared.tsx';
import {
  layoutGraph,
  type GraphNodeInput,
  type NodeLayout,
  type Point,
} from './layout.ts';

const COLLAPSED_W = 248;
const COLLAPSED_H = 98;
const COLLAPSED_FLAGS_H = 112;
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

const edgeStyles = {
  unit: { color: '#6e7681', marker: '#8b949e', strokeWidth: 1.75, zIndex: 1 },
  intra: { color: '#58a6ff', marker: '#58a6ff', strokeWidth: 1.6, zIndex: 10 },
  cross: { color: '#d29922', marker: '#d29922', strokeWidth: 1.4, zIndex: 10, dash: '4 3' },
} satisfies Record<string, EdgeStyleConfig>;

interface NodeEntityData extends Record<string, unknown> {
  readonly kind: 'unit' | 'task';
  readonly entityId: string;
}

function isEntityData(data: Record<string, unknown>): data is NodeEntityData {
  return (data.kind === 'unit' || data.kind === 'task') && typeof data.entityId === 'string';
}

function toLayoutInputs(model: GraphModel): GraphNodeInput[] {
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

function buildCollapsedUnitNode(
  unit: DashboardUnit,
  box: NodeLayout,
  toggleButton: ReactNode,
  isSelected: boolean,
): Node {
  const palette = paletteFor(unit.status);
  return {
    id: box.id,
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
            <span>{unit.planState === 'planned' ? `${unit.taskDone}/${unit.taskTotal} tasks` : 'JIT pending'}</span>
          </div>
          <div className="rf-node-meta">
            <span>{unit.sourceCount} files</span>
            <span>{unit.sourceLines} LOC</span>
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
    style: cardStyle(box.width, box.height, palette.bg, palette.border, isSelected),
  };
}

function buildExpandedUnitNode(
  unit: DashboardUnit,
  box: NodeLayout,
  toggleButton: ReactNode,
  isSelected: boolean,
): Node {
  const palette = paletteFor(unit.status);
  return {
    id: box.id,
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
    style: cardStyle(box.width, box.height, 'rgba(22, 27, 34, 0.72)', palette.border, isSelected, {
      borderWidth: 1.5,
      borderRadius: 10,
      padding: 0,
    }),
  };
}

function buildTaskNode(task: DashboardTask, parentId: string, position: Point, isSelected: boolean): Node {
  const palette = paletteFor(task.status);
  return {
    id: taskNodeId(task.id),
    parentId,
    extent: 'parent',
    position,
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
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{task.status}</span>
          </div>
          <div className="rf-node-meta">
            <span>{task.commitSha ? shortCommit(task.commitSha, 7) : `att ${task.attempts}`}</span>
            <span>{task.sources.length} src</span>
          </div>
        </div>
      ),
    },
    style: cardStyle(TASK_W, TASK_H, palette.bg, palette.border, isSelected),
  };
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

  const committed = useAsyncLayout(model.topologyKey, model, current =>
    layoutGraph(toLayoutInputs(current), [...current.unitEdges, ...current.crossTaskEdges], OUTER_LAYOUT),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (!activeModel) return { nodes: [], edges: [] };

    const computedNodes: Node[] = [];
    for (const entry of activeModel.entries) {
      const unit = unitById.get(entry.unit.id);
      if (!unit) continue;
      const box = committed.layout.nodes.get(unitNodeId(unit.id));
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
        computedNodes.push(buildCollapsedUnitNode(unit, box, toggleButton, isSelectedUnit));
        continue;
      }

      computedNodes.push(buildExpandedUnitNode(unit, box, toggleButton, isSelectedUnit));
      for (const entryTask of entry.tasks) {
        const task = taskById.get(entryTask.id);
        if (!task) continue;
        const pos = box.children.get(taskNodeId(task.id)) ?? { x: UNIT_PADDING.left, y: UNIT_PADDING.top };
        const isSelectedTask = selected?.kind === 'task' && selected.id === task.id;
        computedNodes.push(buildTaskNode(task, box.id, pos, isSelectedTask));
      }
    }

    const intraTaskEdges = activeModel.entries.flatMap(entry => entry.intraTaskEdges);
    const computedEdges: Edge[] = [
      ...buildOrthogonalEdges(activeModel.unitEdges, committed.layout.routes, edgeStyles.unit),
      ...buildOrthogonalEdges(intraTaskEdges, committed.layout.routes, edgeStyles.intra),
      ...buildOrthogonalEdges(activeModel.crossTaskEdges, committed.layout.routes, edgeStyles.cross),
    ];
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, unitById, taskById, selected, onToggleUnit]);

  if (!model.entries.length) {
    return <div className="empty-pane">No units or tasks match the current view.</div>;
  }

  return (
    <GraphCanvas
      nodes={nodes}
      edges={edges}
      layoutKey={committed.key}
      bounds={committed.layout.bounds}
      layoutError={committed.error}
      onNodeClick={node => {
        if (isEntityData(node.data)) onSelect(node.data.kind, node.data.entityId);
      }}
    />
  );
}
