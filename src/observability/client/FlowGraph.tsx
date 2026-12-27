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
import { formatOracleStatus, formatStepStatus, shortCommit } from './format.ts';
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
  type LayoutEdgeInput,
  type NodeLayout,
  type Point,
} from './layout.ts';

const COLLAPSED_W = 256;
const COLLAPSED_H = 84;
const COLLAPSED_FLAGS_H = 104;
const STAGE_COLLAPSED_W = 264;
const STAGE_COLLAPSED_H = 86;
const STAGE_COLLAPSED_TALL_H = 110;
const STAGE_COLLAPSED_XTALL_H = 128;
const TASK_W = 216;
const TASK_H = 68;
const STEP_W = 196;
const STEP_H = 68;
const UNIT_PADDING = { top: 48, right: 20, bottom: 20, left: 20 } as const;
const UNIT_MIN_W = 256;
const UNIT_FLAGS_MIN_W = 340;
const FIN_HEADER_MIN_W = 380;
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

function finalizationCollapsedHeight(fin: DashboardFinalization): number {
  let flags = 0;
  if (fin.oracleConfigured && fin.oracleStatus) flags++;
  if (fin.repairCount > 0) flags++;
  if (fin.reviewCount > 0) flags++;
  if (flags >= 3) return STAGE_COLLAPSED_XTALL_H;
  if (flags > 0) return STAGE_COLLAPSED_TALL_H;
  return STAGE_COLLAPSED_H;
}

function toContainerLayoutInput(
  id: string,
  childIds: readonly string[],
  childWidth: number,
  childHeight: number,
  edges: readonly LayoutEdgeInput[],
  minWidth: number,
): GraphNodeInput {
  return {
    id,
    children: childIds.map(childId => ({ id: childId, width: childWidth, height: childHeight })),
    edges,
    padding: UNIT_PADDING,
    minWidth,
    minHeight: UNIT_MIN_H,
    layoutOptions: INNER_LAYOUT,
  };
}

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
      inputs.push(
        toContainerLayoutInput(
          SETUP_NODE_ID,
          model.setupEntry.steps.map(step => stageStepNodeId(step.id)),
          STEP_W,
          STEP_H,
          model.setupEntry.intraStepEdges,
          setup.repairCount > 0 ? UNIT_FLAGS_MIN_W : UNIT_MIN_W,
        ),
      );
    }
  }

  for (const { unit, tasks, expanded, intraTaskEdges } of model.entries) {
    const id = unitNodeId(unit.id);
    const hasFlags = unit.repairAttempts > 0 || unit.reviewRounds > 0 || unit.needsReverify;
    if (!expanded || !tasks.length) {
      inputs.push({ id, width: COLLAPSED_W, height: hasFlags ? COLLAPSED_FLAGS_H : COLLAPSED_H });
    } else {
      inputs.push(
        toContainerLayoutInput(
          id,
          tasks.map(task => taskNodeId(task.id)),
          TASK_W,
          TASK_H,
          intraTaskEdges,
          hasFlags ? UNIT_FLAGS_MIN_W : UNIT_MIN_W,
        ),
      );
    }
  }

  if (model.finalizationEntry) {
    if (!model.finalizationEntry.expanded || !model.finalizationEntry.steps.length) {
      inputs.push({
        id: FINALIZATION_NODE_ID,
        width: STAGE_COLLAPSED_W,
        height: finalizationCollapsedHeight(finalization),
      });
    } else {
      const hasRichHeader = finalization.oracleConfigured
        || finalization.repairCount > 0
        || finalization.reviewCount > 0
        || finalization.checkpointCommit !== null;
      inputs.push(
        toContainerLayoutInput(
          FINALIZATION_NODE_ID,
          model.finalizationEntry.steps.map(step => stageStepNodeId(step.id)),
          STEP_W,
          STEP_H,
          model.finalizationEntry.intraStepEdges,
          hasRichHeader ? FIN_HEADER_MIN_W : UNIT_MIN_W,
        ),
      );
    }
  }

  return inputs;
}

function makeToggleButton(expanded: boolean, label: string, onToggle: () => void): ReactNode {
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

function oracleBadge(status: DashboardFinalization['oracleStatus']): ReactNode {
  if (!status) return null;
  const palette = paletteFor(status);
  return (
    <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>
      ◆ oracle: {formatOracleStatus(status)}
    </span>
  );
}

interface CollapsedContainerSpec {
  readonly box: NodeLayout;
  readonly selection: GraphSelection;
  readonly status: string;
  readonly title: string;
  readonly toggleButton: ReactNode;
  readonly metaLeft: string;
  readonly metaRight: string;
  readonly flags?: ReactNode;
  readonly dashed?: boolean;
  readonly isSelected: boolean;
}

function buildCollapsedContainerNode(spec: CollapsedContainerSpec): Node {
  const palette = paletteFor(spec.status);
  return {
    id: spec.box.id,
    position: { x: spec.box.x, y: spec.box.y },
    width: spec.box.width,
    height: spec.box.height,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data: {
      selection: spec.selection,
      label: (
        <div className="rf-node-body">
          <div className="rf-node-head">
            <div className="rf-unit-group-title">
              {spec.toggleButton}
              <strong>{spec.title}</strong>
            </div>
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>
              {spec.status}
            </span>
          </div>
          <div className="rf-node-meta">
            <span>{spec.metaLeft}</span>
            <span>{spec.metaRight}</span>
          </div>
          {spec.flags ? <div className="rf-node-flags">{spec.flags}</div> : null}
        </div>
      ),
    },
    style: {
      ...cardStyle(spec.box.width, spec.box.height, palette.bg, palette.border, spec.isSelected),
      ...(spec.dashed ? { borderStyle: 'dashed' as const } : {}),
    },
  };
}

interface ExpandedContainerSpec {
  readonly box: NodeLayout;
  readonly selection: GraphSelection;
  readonly status: string;
  readonly title: string;
  readonly subtitle: string;
  readonly toggleButton: ReactNode;
  readonly titleExtra?: ReactNode;
  readonly meta: ReactNode;
  readonly dashed?: boolean;
  readonly isSelected: boolean;
}

function buildExpandedContainerNode(spec: ExpandedContainerSpec): Node {
  const palette = paletteFor(spec.status);
  return {
    id: spec.box.id,
    position: { x: spec.box.x, y: spec.box.y },
    width: spec.box.width,
    height: spec.box.height,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    className: 'rf-unit-group',
    data: {
      selection: spec.selection,
      label: (
        <div className="rf-unit-group-head">
          <div className="rf-unit-group-title">
            {spec.toggleButton}
            <strong>{spec.title}</strong>
            <span className="rf-unit-group-root">{spec.subtitle}</span>
            {spec.titleExtra}
          </div>
          <div className="rf-unit-group-meta">
            {spec.meta}
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>
              {spec.status}
            </span>
          </div>
        </div>
      ),
    },
    style: {
      ...cardStyle(spec.box.width, spec.box.height, 'rgba(22, 27, 34, 0.72)', palette.border, spec.isSelected, {
        borderWidth: 1.5,
        borderRadius: 10,
        padding: 0,
      }),
      ...(spec.dashed ? { borderStyle: 'dashed' as const } : {}),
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
            <span className="badge" style={{ color: palette.text, borderColor: palette.border }}>
              {formatStepStatus(step.status)}
            </span>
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
            <span>{task.paths[0] ?? 'no files'}</span>
            <span>{shortCommit(task.commitSha, 7)}</span>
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
        const setup = snapshot.setup;
        const isSelected = selected?.kind === 'setup';
        const toggleButton = activeModel.setupEntry.toggleable
          ? makeToggleButton(activeModel.setupEntry.expanded, 'Setup', () => onToggleContainer(SETUP_NODE_ID))
          : null;
        if (!activeModel.setupEntry.expanded) {
          computedNodes.push(
            buildCollapsedContainerNode({
              box,
              selection: { kind: 'setup' },
              status: setup.status,
              title: 'Setup',
              toggleButton,
              metaLeft: 'Stages 0–2',
              metaRight: `${setup.doneCount}/${setup.totalCount} steps`,
              flags: setup.repairCount > 0 ? <span>repairs: {setup.repairCount}</span> : null,
              dashed: true,
              isSelected,
            }),
          );
        } else {
          computedNodes.push(
            buildExpandedContainerNode({
              box,
              selection: { kind: 'setup' },
              status: setup.status,
              title: 'Setup',
              subtitle: 'Stages 0–2',
              toggleButton,
              meta: (
                <>
                  {setup.repairCount > 0 ? <span className="rf-flag-warn">repairs: {setup.repairCount}</span> : null}
                  <span>{setup.doneCount}/{setup.totalCount}</span>
                </>
              ),
              dashed: true,
              isSelected,
            }),
          );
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
      const hasUnitFlags = unit.repairAttempts > 0 || unit.reviewRounds > 0 || unit.needsReverify;

      if (!entry.expanded) {
        computedNodes.push(
          buildCollapsedContainerNode({
            box,
            selection: { kind: 'unit', id: unit.id },
            status: unit.status,
            title: unit.id,
            toggleButton,
            metaLeft: unit.root,
            metaRight: `${unit.taskDone}/${unit.taskTotal} tasks`,
            flags: hasUnitFlags ? (
              <>
                {unit.repairAttempts > 0 ? <span>repairs: {unit.repairAttempts}</span> : null}
                {unit.reviewRounds > 0 ? <span className="rf-flag-review">reviews: {unit.reviewRounds}</span> : null}
                {unit.needsReverify ? <span>reverify</span> : null}
              </>
            ) : null,
            isSelected: isSelectedUnit,
          }),
        );
      } else {
        computedNodes.push(
          buildExpandedContainerNode({
            box,
            selection: { kind: 'unit', id: unit.id },
            status: unit.status,
            title: unit.id,
            subtitle: unit.root,
            toggleButton,
            meta: (
              <>
                {unit.repairAttempts > 0 ? <span className="rf-flag-warn">repairs: {unit.repairAttempts}</span> : null}
                {unit.reviewRounds > 0 ? <span className="rf-flag-review">reviews: {unit.reviewRounds}</span> : null}
                {unit.needsReverify ? <span className="rf-flag-warn">reverify</span> : null}
                <span>{unit.taskDone}/{unit.taskTotal}</span>
              </>
            ),
            isSelected: isSelectedUnit,
          }),
        );
        for (const entryTask of entry.tasks) {
          const freshTask = taskById.get(entryTask.id);
          if (!freshTask) continue;
          const pos = box.children.get(taskNodeId(freshTask.id)) ?? { x: UNIT_PADDING.left, y: UNIT_PADDING.top };
          const isSelectedTask = selected?.kind === 'task' && selected.id === freshTask.id;
          computedNodes.push(buildTaskNode(freshTask, box.id, pos, isSelectedTask));
        }
      }
    }

    if (activeModel.finalizationEntry) {
      const box = committed.layout.nodes.get(FINALIZATION_NODE_ID);
      if (box) {
        const fin = snapshot.finalization;
        const isSelected = selected?.kind === 'finalization';
        const toggleButton = activeModel.finalizationEntry.toggleable
          ? makeToggleButton(activeModel.finalizationEntry.expanded, 'Finalization', () => onToggleContainer(FINALIZATION_NODE_ID))
          : null;
        const oraclePill = fin.oracleConfigured ? oracleBadge(fin.oracleStatus) : null;
        const hasFinFlags = Boolean(oraclePill) || fin.repairCount > 0 || fin.reviewCount > 0;
        if (!activeModel.finalizationEntry.expanded) {
          computedNodes.push(
            buildCollapsedContainerNode({
              box,
              selection: { kind: 'finalization' },
              status: fin.status,
              title: 'Finalization',
              toggleButton,
              metaLeft: 'Stage 4',
              metaRight: fin.checkpointCommit ? shortCommit(fin.checkpointCommit, 7) : `${fin.steps.length} steps`,
              flags: hasFinFlags ? (
                <>
                  {oraclePill}
                  {fin.repairCount > 0 ? <span>repairs: {fin.repairCount}</span> : null}
                  {fin.reviewCount > 0 ? <span className="rf-flag-review">reviews: {fin.reviewCount}</span> : null}
                </>
              ) : null,
              dashed: true,
              isSelected,
            }),
          );
        } else {
          computedNodes.push(
            buildExpandedContainerNode({
              box,
              selection: { kind: 'finalization' },
              status: fin.status,
              title: 'Finalization',
              subtitle: 'Stage 4',
              toggleButton,
              titleExtra: oraclePill,
              meta: (
                <>
                  {fin.repairCount > 0 ? <span className="rf-flag-warn">repairs: {fin.repairCount}</span> : null}
                  {fin.reviewCount > 0 ? <span className="rf-flag-review">reviews: {fin.reviewCount}</span> : null}
                  {fin.checkpointCommit ? <code>{shortCommit(fin.checkpointCommit, 7)}</code> : null}
                </>
              ),
              dashed: true,
              isSelected,
            }),
          );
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
      fitKey={committed.model?.fitKey ?? ''}
      bounds={committed.layout.bounds}
      layoutError={committed.error}
      onNodeClick={node => {
        if (isEntityData(node.data)) onSelect(node.data.selection);
      }}
    />
  );
}
