import { useMemo, type ReactNode } from 'react';
import { Position, type Edge, type Node } from '@xyflow/react';
import type {
  DashboardFinalization,
  DashboardSetup,
  DashboardSnapshot,
  DashboardStageStep,
  DashboardTask,
  DashboardUnit,
} from '../model.ts';
import { shortCommit } from './format.ts';
import {
  buildGraphModel,
  FINALIZATION_NODE_ID,
  SETUP_NODE_ID,
  stageStepNodeId,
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

const COLLAPSED_W = 240;
const COLLAPSED_H = 84;
const COLLAPSED_FLAGS_H = 98;
const STAGE_COLLAPSED_W = 248;
const STAGE_COLLAPSED_H = 86;
const STAGE_COLLAPSED_TALL_H = 104;
const TASK_W = 216;
const TASK_H = 68;
const STEP_W = 196;
const STEP_H = 68;
const UNIT_PADDING = { top: 48, right: 20, bottom: 20, left: 20 } as const;
const UNIT_MIN_W = 256;
const UNIT_MIN_H = 136;

const OUTER_LAYOUT = { layerGap: 96, nodeGap: 48, edgeNodeGap: 24, edgeLayerGap: 28, edgeEdgeGap: 16 };
const INNER_LAYOUT = { layerGap: 60, nodeGap: 32, edgeNodeGap: 20, edgeLayerGap: 24, edgeEdgeGap: 12 };

export type GraphSelection =
  | { readonly kind: 'setup' }
  | { readonly kind: 'finalization' }
  | { readonly kind: 'stage-step'; readonly stage: 'setup' | 'finalization'; readonly id: string }
  | { readonly kind: 'unit'; readonly id: string }
  | { readonly kind: 'task'; readonly id: string };

export interface FlowGraphProps {
  readonly snapshot: DashboardSnapshot;
  readonly statusFilter: ReadonlySet<string>;
  readonly search: string;
  readonly selected: GraphSelection | null;
  readonly expandedContainers: ReadonlySet<string>;
  readonly onToggleContainer: (containerId: string) => void;
  readonly onSelect: (selection: GraphSelection) => void;
}

const edgeStyles = {
  stage: { color: '#8b949e', marker: '#8b949e', strokeWidth: 1.75, zIndex: 1, dash: '5 4' },
  unit: { color: '#6e7681', marker: '#8b949e', strokeWidth: 1.75, zIndex: 1 },
  intra: { color: '#58a6ff', marker: '#58a6ff', strokeWidth: 1.6, zIndex: 10 },
  step: { color: '#a371f7', marker: '#a371f7', strokeWidth: 1.6, zIndex: 10 },
  cross: { color: '#d29922', marker: '#d29922', strokeWidth: 1.4, zIndex: 10, dash: '4 3' },
} satisfies Record<string, EdgeStyleConfig>;

interface NodeEntityData extends Record<string, unknown> {
  readonly selection: GraphSelection;
}

function isEntityData(data: Record<string, unknown>): data is NodeEntityData {
  return typeof data.selection === 'object' && data.selection !== null && 'kind' in data.selection;
}

const stepKindTags: Record<DashboardStageStep['kind'], string> = {
  checkpoint: 'stage',
  plan: 'planner',
  scaffold: 'worker',
  check: 'checks',
  oracle: 'oracle',
  repair: 'worker',
  review: 'reviewer',
};

function toLayoutInputs(
  model: GraphModel,
  setup: DashboardSetup,
  finalization: DashboardFinalization,
): GraphNodeInput[] {
  const inputs: GraphNodeInput[] = [];

  if (model.setupEntry) {
    if (!model.setupEntry.expanded || !model.setupEntry.steps.length) {
      inputs.push({
        id: SETUP_NODE_ID,
        width: STAGE_COLLAPSED_W,
        height: setup.repairCount > 0 ? STAGE_COLLAPSED_TALL_H : STAGE_COLLAPSED_H,
      });
    } else {
      inputs.push({
        id: SETUP_NODE_ID,
        children: model.setupEntry.steps.map(step => ({ id: stageStepNodeId(step.id), width: STEP_W, height: STEP_H })),
        edges: model.setupEntry.intraStepEdges,
        padding: UNIT_PADDING,
        minWidth: UNIT_MIN_W,
        minHeight: UNIT_MIN_H,
        layoutOptions: INNER_LAYOUT,
      });
    }
  }

  for (const { unit, tasks, expanded, intraTaskEdges } of model.entries) {
    const id = unitNodeId(unit.id);
    if (!expanded || !tasks.length) {
      const hasFlags = unit.repairAttempts > 0 || unit.reviewRounds > 0 || unit.needsReverify;
      inputs.push({ id, width: COLLAPSED_W, height: hasFlags ? COLLAPSED_FLAGS_H : COLLAPSED_H });
    } else {
      inputs.push({
        id,
        children: tasks.map(task => ({ id: taskNodeId(task.id), width: TASK_W, height: TASK_H })),
        edges: intraTaskEdges,
        padding: UNIT_PADDING,
        minWidth: UNIT_MIN_W,
        minHeight: UNIT_MIN_H,
        layoutOptions: INNER_LAYOUT,
      });
    }
  }

  if (model.finalizationEntry) {
    if (!model.finalizationEntry.expanded || !model.finalizationEntry.steps.length) {
      const tall = finalization.oracleConfigured || finalization.repairCount > 0 || finalization.reviewCount > 0;
      inputs.push({
        id: FINALIZATION_NODE_ID,
        width: STAGE_COLLAPSED_W,
        height: tall ? STAGE_COLLAPSED_TALL_H : STAGE_COLLAPSED_H,
      });
    } else {
      inputs.push({
        id: FINALIZATION_NODE_ID,
        children: model.finalizationEntry.steps.map(step => ({ id: stageStepNodeId(step.id), width: STEP_W, height: STEP_H })),
        edges: model.finalizationEntry.intraStepEdges,
        padding: UNIT_PADDING,
        minWidth: UNIT_MIN_W,
        minHeight: UNIT_MIN_H,
        layoutOptions: INNER_LAYOUT,
      });
    }
  }

  return inputs;
}

function makeToggleButton(
  expanded: boolean,
  label: string,
  onToggle: () => void,
): ReactNode {
  return (
    <button
      type="button"
      className="rf-unit-toggle"
      aria-label={expanded ? `Collapse ${label}` : `Expand ${label}`}
      title={expanded ? `Collapse ${label}` : `Expand ${label}`}
      onClick={event => {
        event.stopPropagation();
        onToggle();
      }}
    >
      {expanded ? '▾' : '▸'}
    </button>
  );
}

function oracleBadgeText(status: DashboardFinalization['oracleStatus']): string {
  if (status === 'done') return '◆ oracle: pass';
  if (status === 'failed') return '◆ oracle: fail';
  return `◆ oracle: ${status ?? 'pending'}`;
}

function buildCollapsedSetupNode(
  setup: DashboardSetup,
  box: NodeLayout,
  toggleButton: ReactNode,
  isSelected: boolean,
): Node {
  const palette = paletteFor(setup.status);
  return {
    id: box.id,
    position: { x: box.x, y: box.y },
    width: box.width,
    height: box.height,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data: {
      selection: { kind: 'setup' } satisfies GraphSelection,
      label: (
        <div className="rf-node-body">
          <div className="rf-node-head">
            <div className="rf-unit-group-title">
              {toggleButton}
              <strong>Setup</strong>
            </div>
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{setup.status}</span>
          </div>
          <div className="rf-node-meta">
            <span>Stages 0–2</span>
            <span>{setup.doneCount}/{setup.totalCount} steps</span>
          </div>
          {setup.repairCount > 0 ? (
            <div className="rf-node-flags">
              <span>repairs: {setup.repairCount}</span>
            </div>
          ) : null}
        </div>
      ),
    },
    style: {
      ...cardStyle(box.width, box.height, palette.bg, palette.border, isSelected),
      borderStyle: 'dashed',
    },
  };
}

function buildExpandedSetupNode(
  setup: DashboardSetup,
  box: NodeLayout,
  toggleButton: ReactNode,
  isSelected: boolean,
): Node {
  const palette = paletteFor(setup.status);
  return {
    id: box.id,
    position: { x: box.x, y: box.y },
    width: box.width,
    height: box.height,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    className: 'rf-unit-group',
    data: {
      selection: { kind: 'setup' } satisfies GraphSelection,
      label: (
        <div className="rf-unit-group-head">
          <div className="rf-unit-group-title">
            {toggleButton}
            <strong>Setup</strong>
            <span className="rf-unit-group-root">Stages 0–2</span>
          </div>
          <div className="rf-unit-group-meta">
            {setup.repairCount > 0 ? <span className="rf-flag-warn">repairs: {setup.repairCount}</span> : null}
            <span>{setup.doneCount}/{setup.totalCount}</span>
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{setup.status}</span>
          </div>
        </div>
      ),
    },
    style: {
      ...cardStyle(box.width, box.height, 'rgba(22, 27, 34, 0.72)', palette.border, isSelected, {
        borderWidth: 1.5,
        borderRadius: 10,
        padding: 0,
      }),
      borderStyle: 'dashed',
    },
  };
}

function buildCollapsedFinalizationNode(
  fin: DashboardFinalization,
  box: NodeLayout,
  toggleButton: ReactNode,
  isSelected: boolean,
): Node {
  const palette = paletteFor(fin.status);
  const oraclePalette = fin.oracleStatus ? paletteFor(fin.oracleStatus) : null;
  return {
    id: box.id,
    position: { x: box.x, y: box.y },
    width: box.width,
    height: box.height,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data: {
      selection: { kind: 'finalization' } satisfies GraphSelection,
      label: (
        <div className="rf-node-body">
          <div className="rf-node-head">
            <div className="rf-unit-group-title">
              {toggleButton}
              <strong>Finalization</strong>
            </div>
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{fin.status}</span>
          </div>
          <div className="rf-node-meta">
            <span>Stage 4</span>
            <span>{fin.checkpointCommit ? shortCommit(fin.checkpointCommit, 7) : `${fin.steps.length} steps`}</span>
          </div>
          {(oraclePalette || fin.repairCount > 0 || fin.reviewCount > 0) ? (
            <div className="rf-node-flags">
              {oraclePalette ? (
                <span className="badge" style={{ color: oraclePalette.text, borderColor: oraclePalette.border }}>
                  {oracleBadgeText(fin.oracleStatus)}
                </span>
              ) : null}
              {fin.repairCount > 0 ? <span>repairs: {fin.repairCount}</span> : null}
              {fin.reviewCount > 0 ? <span className="rf-flag-review">reviews: {fin.reviewCount}</span> : null}
            </div>
          ) : null}
        </div>
      ),
    },
    style: {
      ...cardStyle(box.width, box.height, palette.bg, palette.border, isSelected),
      borderStyle: 'dashed',
    },
  };
}

function buildExpandedFinalizationNode(
  fin: DashboardFinalization,
  box: NodeLayout,
  toggleButton: ReactNode,
  isSelected: boolean,
): Node {
  const palette = paletteFor(fin.status);
  const oraclePalette = fin.oracleStatus ? paletteFor(fin.oracleStatus) : null;
  return {
    id: box.id,
    position: { x: box.x, y: box.y },
    width: box.width,
    height: box.height,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    className: 'rf-unit-group',
    data: {
      selection: { kind: 'finalization' } satisfies GraphSelection,
      label: (
        <div className="rf-unit-group-head">
          <div className="rf-unit-group-title">
            {toggleButton}
            <strong>Finalization</strong>
            <span className="rf-unit-group-root">Stage 4</span>
            {oraclePalette ? (
              <span className="badge" style={{ color: oraclePalette.text, borderColor: oraclePalette.border }}>
                {oracleBadgeText(fin.oracleStatus)}
              </span>
            ) : null}
          </div>
          <div className="rf-unit-group-meta">
            {fin.repairCount > 0 ? <span className="rf-flag-warn">repairs: {fin.repairCount}</span> : null}
            {fin.reviewCount > 0 ? <span className="rf-flag-review">reviews: {fin.reviewCount}</span> : null}
            {fin.checkpointCommit ? <code>{shortCommit(fin.checkpointCommit, 7)}</code> : null}
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{fin.status}</span>
          </div>
        </div>
      ),
    },
    style: {
      ...cardStyle(box.width, box.height, 'rgba(22, 27, 34, 0.72)', palette.border, isSelected, {
        borderWidth: 1.5,
        borderRadius: 10,
        padding: 0,
      }),
      borderStyle: 'dashed',
    },
  };
}

function buildStageStepNode(
  step: DashboardStageStep,
  parentId: string,
  position: Point,
  isSelected: boolean,
): Node {
  const palette = paletteFor(step.status);
  const badgeText = step.status === 'failed' ? 'fail' : step.status;
  return {
    id: stageStepNodeId(step.id),
    parentId,
    extent: 'parent',
    position,
    width: STEP_W,
    height: STEP_H,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data: {
      selection: { kind: 'stage-step', stage: step.stage, id: step.id } satisfies GraphSelection,
      label: (
        <div className="rf-node-body">
          <div className="rf-node-head">
            <strong className="rf-step-title">
              {step.kind === 'oracle' ? '◆ ' : ''}{step.label}
            </strong>
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>{badgeText}</span>
          </div>
          <div className="rf-node-meta">
            <span className="rf-step-meta">{step.meta}</span>
            <span>{stepKindTags[step.kind]}</span>
          </div>
        </div>
      ),
    },
    style: cardStyle(STEP_W, STEP_H, palette.bg, palette.border, isSelected),
  };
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
      selection: { kind: 'unit', id: unit.id } satisfies GraphSelection,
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
          {(unit.repairAttempts > 0 || unit.reviewRounds > 0 || unit.needsReverify) ? (
            <div className="rf-node-flags">
              {unit.repairAttempts > 0 ? <span>repairs: {unit.repairAttempts}</span> : null}
              {unit.reviewRounds > 0 ? <span className="rf-flag-review">reviews: {unit.reviewRounds}</span> : null}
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
      selection: { kind: 'unit', id: unit.id } satisfies GraphSelection,
      label: (
        <div className="rf-unit-group-head">
          <div className="rf-unit-group-title">
            {toggleButton}
            <strong>{unit.id}</strong>
            <span className="rf-unit-group-root">{unit.root}</span>
          </div>
          <div className="rf-unit-group-meta">
            {unit.repairAttempts > 0 ? <span className="rf-flag-warn">repairs: {unit.repairAttempts}</span> : null}
            {unit.reviewRounds > 0 ? <span className="rf-flag-review">reviews: {unit.reviewRounds}</span> : null}
            {unit.needsReverify ? <span className="rf-flag-warn">reverify</span> : null}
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
      selection: { kind: 'task', id: task.id } satisfies GraphSelection,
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
  expandedContainers,
  onToggleContainer,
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
  const setupStepById = useMemo(
    () => new Map<string, DashboardStageStep>(snapshot.setup.steps.map(s => [s.id, s])),
    [snapshot.setup.steps],
  );
  const finStepById = useMemo(
    () => new Map<string, DashboardStageStep>(snapshot.finalization.steps.map(s => [s.id, s])),
    [snapshot.finalization.steps],
  );

  const model = useMemo(
    () => buildGraphModel(snapshot, expandedContainers, statusFilter, search),
    [snapshot, expandedContainers, statusFilter, search],
  );

  const committed = useAsyncLayout(model.topologyKey, model, current =>
    layoutGraph(
      toLayoutInputs(current, snapshot.setup, snapshot.finalization),
      [...current.stageEdges, ...current.unitEdges, ...current.crossTaskEdges],
      OUTER_LAYOUT,
    ),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (!activeModel) return { nodes: [], edges: [] };

    const computedNodes: Node[] = [];

    if (activeModel.setupEntry) {
      const box = committed.layout.nodes.get(SETUP_NODE_ID);
      if (box) {
        const isSelected = selected?.kind === 'setup';
        const toggleButton = activeModel.setupEntry.toggleable
          ? makeToggleButton(activeModel.setupEntry.expanded, 'Setup', () => onToggleContainer(SETUP_NODE_ID))
          : null;
        if (!activeModel.setupEntry.expanded) {
          computedNodes.push(buildCollapsedSetupNode(snapshot.setup, box, toggleButton, isSelected));
        } else {
          computedNodes.push(buildExpandedSetupNode(snapshot.setup, box, toggleButton, isSelected));
          for (const entryStep of activeModel.setupEntry.steps) {
            const freshStep = setupStepById.get(entryStep.id) ?? entryStep;
            const pos = box.children.get(stageStepNodeId(freshStep.id)) ?? { x: UNIT_PADDING.left, y: UNIT_PADDING.top };
            const isStepSelected = selected?.kind === 'stage-step' && selected.stage === 'setup' && selected.id === freshStep.id;
            computedNodes.push(buildStageStepNode(freshStep, box.id, pos, isStepSelected));
          }
        }
      }
    }

    for (const entry of activeModel.entries) {
      const unit = unitById.get(entry.unit.id);
      if (!unit) continue;
      const box = committed.layout.nodes.get(unitNodeId(unit.id));
      if (!box) continue;
      const isSelectedUnit = selected?.kind === 'unit' && selected.id === unit.id;
      const toggleButton = entry.toggleable
        ? makeToggleButton(entry.expanded, `unit ${unit.id}`, () => onToggleContainer(unit.id))
        : null;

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

    if (activeModel.finalizationEntry) {
      const box = committed.layout.nodes.get(FINALIZATION_NODE_ID);
      if (box) {
        const isSelected = selected?.kind === 'finalization';
        const toggleButton = activeModel.finalizationEntry.toggleable
          ? makeToggleButton(activeModel.finalizationEntry.expanded, 'Finalization', () => onToggleContainer(FINALIZATION_NODE_ID))
          : null;
        if (!activeModel.finalizationEntry.expanded) {
          computedNodes.push(buildCollapsedFinalizationNode(snapshot.finalization, box, toggleButton, isSelected));
        } else {
          computedNodes.push(buildExpandedFinalizationNode(snapshot.finalization, box, toggleButton, isSelected));
          for (const entryStep of activeModel.finalizationEntry.steps) {
            const freshStep = finStepById.get(entryStep.id) ?? entryStep;
            const pos = box.children.get(stageStepNodeId(freshStep.id)) ?? { x: UNIT_PADDING.left, y: UNIT_PADDING.top };
            const isStepSelected = selected?.kind === 'stage-step' && selected.stage === 'finalization' && selected.id === freshStep.id;
            computedNodes.push(buildStageStepNode(freshStep, box.id, pos, isStepSelected));
          }
        }
      }
    }

    const intraTaskEdges = activeModel.entries.flatMap(entry => entry.intraTaskEdges);
    const intraStepEdges = [
      ...(activeModel.setupEntry?.intraStepEdges ?? []),
      ...(activeModel.finalizationEntry?.intraStepEdges ?? []),
    ];
    const computedEdges: Edge[] = [
      ...buildOrthogonalEdges(activeModel.stageEdges, committed.layout.routes, edgeStyles.stage),
      ...buildOrthogonalEdges(activeModel.unitEdges, committed.layout.routes, edgeStyles.unit),
      ...buildOrthogonalEdges(intraTaskEdges, committed.layout.routes, edgeStyles.intra),
      ...buildOrthogonalEdges(intraStepEdges, committed.layout.routes, edgeStyles.step),
      ...buildOrthogonalEdges(activeModel.crossTaskEdges, committed.layout.routes, edgeStyles.cross),
    ];
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, snapshot.setup, snapshot.finalization, setupStepById, finStepById, unitById, taskById, selected, onToggleContainer]);

  if (!model.setupEntry && !model.entries.length && !model.finalizationEntry) {
    return <div className="empty-pane">No stages, units, or tasks match the current view.</div>;
  }

  return (
    <GraphCanvas
      nodes={nodes}
      edges={edges}
      layoutKey={committed.key}
      bounds={committed.layout.bounds}
      layoutError={committed.error}
      onNodeClick={node => {
        if (isEntityData(node.data)) onSelect(node.data.selection);
      }}
    />
  );
}
