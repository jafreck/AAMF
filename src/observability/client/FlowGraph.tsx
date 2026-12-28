import { createContext, memo, useContext, useMemo } from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import type {
  DashboardSnapshot,
  DashboardStageStep,
  DashboardTask,
  DashboardUnit,
  StageStepStatus,
} from '../model.ts';
import { formatOracleStatus, formatStepStatus, shortCommit } from './format.ts';
import {
  buildGraphModel,
  FINALIZATION_NODE_ID,
  GRAPH_GEOMETRY,
  SETUP_NODE_ID,
  stageStepNodeId,
  taskNodeId,
  unitNodeId,
} from './graph-model.ts';
import {
  buildOrthogonalEdges,
  GraphCanvas,
  isActiveNodeStatus,
  useAsyncLayout,
  type EdgeStyleConfig,
} from './graph-shared.tsx';
import { layoutGraph, type NodeLayout, type Point } from './layout.ts';
import type { GraphSelection } from './selection.ts';

export type { GraphSelection };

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

const stepKindTags: Record<DashboardStageStep['kind'], string> = {
  checkpoint: 'stage',
  plan: 'planner',
  scaffold: 'worker',
  check: 'checks',
  oracle: 'oracle',
  repair: 'worker',
  review: 'reviewer',
};

interface FlagTag {
  readonly text: string;
  readonly tone: 'warn' | 'review';
}

interface OracleTag {
  readonly status: StageStepStatus;
  readonly label: string;
}

interface ContainerNodeData extends Record<string, unknown> {
  readonly selection: GraphSelection;
  readonly containerId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly status: string;
  readonly metaRight: string;
  readonly metaRightMono?: boolean;
  readonly flags: readonly FlagTag[];
  readonly oracle?: OracleTag | null;
  readonly toggleable: boolean;
  readonly expanded: boolean;
  readonly dashed: boolean;
  readonly isSelected: boolean;
}

interface StepNodeData extends Record<string, unknown> {
  readonly selection: GraphSelection;
  readonly label: string;
  readonly meta: string;
  readonly status: StageStepStatus;
  readonly kindTag: string;
  readonly isOracle: boolean;
  readonly isSelected: boolean;
}

interface TaskNodeData extends Record<string, unknown> {
  readonly selection: GraphSelection;
  readonly taskId: string;
  readonly status: string;
  readonly primaryPath: string;
  readonly commitLabel: string;
  readonly isSelected: boolean;
}

type ToggleHandler = (containerId: string) => void;
const ToggleContainerContext = createContext<ToggleHandler>(() => undefined);

function isEntityData(data: Record<string, unknown>): data is { readonly selection: GraphSelection } {
  return typeof data.selection === 'object' && data.selection !== null && 'kind' in data.selection;
}

function ToggleButton({
  containerId,
  expanded,
  label,
}: {
  readonly containerId: string;
  readonly expanded: boolean;
  readonly label: string;
}) {
  const onToggle = useContext(ToggleContainerContext);
  return (
    <button
      type="button"
      className="rf-unit-toggle"
      aria-label={expanded ? `Collapse ${label}` : `Expand ${label}`}
      title={expanded ? `Collapse ${label}` : `Expand ${label}`}
      onClick={event => {
        event.stopPropagation();
        onToggle(containerId);
      }}
    >
      {expanded ? '▾' : '▸'}
    </button>
  );
}

function StatusBadge({ status, label }: { readonly status: string; readonly label?: string }) {
  return (
    <span className="badge" data-status={status}>
      {isActiveNodeStatus(status) ? <span className="status-dot" aria-hidden="true" /> : null}
      {label ?? status}
    </span>
  );
}

const ContainerCardNode = memo(function ContainerCardNode({ data }: NodeProps<Node<ContainerNodeData>>) {
  const hasFlags = Boolean(data.oracle) || data.flags.length > 0;
  return (
    <div
      className={`rf-card${data.dashed ? ' rf-stage-dashed' : ''}${data.isSelected ? ' rf-selected' : ''}`}
      data-status={data.status}
    >
      <Handle type="target" position={Position.Left} />
      <div className="rf-node-body">
        <div className="rf-node-head">
          <div className="rf-unit-group-title">
            {data.toggleable ? (
              <ToggleButton containerId={data.containerId} expanded={false} label={data.title} />
            ) : null}
            <strong>{data.title}</strong>
          </div>
          <StatusBadge status={data.status} />
        </div>
        <div className="rf-node-meta">
          <span className="rf-step-meta">{data.subtitle}</span>
          <span className={data.metaRightMono ? 'mono' : undefined}>{data.metaRight}</span>
        </div>
        {hasFlags ? (
          <div className="rf-node-flags">
            {data.oracle ? (
              <StatusBadge status={data.oracle.status} label={`◆ oracle: ${data.oracle.label}`} />
            ) : null}
            {data.flags.map(flag => (
              <span key={flag.text} className={flag.tone === 'review' ? 'rf-flag-review' : 'rf-flag-warn'}>
                {flag.text}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

const ContainerGroupNode = memo(function ContainerGroupNode({ data }: NodeProps<Node<ContainerNodeData>>) {
  return (
    <div
      className={`rf-group${data.dashed ? ' rf-stage-dashed' : ''}${data.isSelected ? ' rf-selected' : ''}`}
      data-status={data.status}
    >
      <Handle type="target" position={Position.Left} />
      <div className="rf-unit-group-head">
        <div className="rf-unit-group-title">
          {data.toggleable ? (
            <ToggleButton containerId={data.containerId} expanded={true} label={data.title} />
          ) : null}
          <strong>{data.title}</strong>
          <span className="rf-unit-group-root">{data.subtitle}</span>
          {data.oracle ? (
            <StatusBadge status={data.oracle.status} label={`◆ oracle: ${data.oracle.label}`} />
          ) : null}
        </div>
        <div className="rf-unit-group-meta">
          {data.flags.map(flag => (
            <span key={flag.text} className={flag.tone === 'review' ? 'rf-flag-review' : 'rf-flag-warn'}>
              {flag.text}
            </span>
          ))}
          {data.metaRight ? (
            data.metaRightMono ? <code>{data.metaRight}</code> : <span>{data.metaRight}</span>
          ) : null}
          <StatusBadge status={data.status} />
        </div>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

const StepCardNode = memo(function StepCardNode({ data }: NodeProps<Node<StepNodeData>>) {
  return (
    <div
      className={`rf-card${data.isOracle ? ' rf-oracle-card' : ''}${data.isSelected ? ' rf-selected' : ''}`}
      data-status={data.status}
    >
      <Handle type="target" position={Position.Left} />
      <div className="rf-node-body">
        <div className="rf-node-head">
          <strong className="rf-step-title">
            {data.isOracle ? '◆ ' : ''}{data.label}
          </strong>
          <StatusBadge status={data.status} label={formatStepStatus(data.status)} />
        </div>
        <div className="rf-node-meta">
          <span className="rf-step-meta">{data.meta}</span>
          <span>{data.kindTag}</span>
        </div>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

const TaskCardNode = memo(function TaskCardNode({ data }: NodeProps<Node<TaskNodeData>>) {
  return (
    <div
      className={`rf-card${data.isSelected ? ' rf-selected' : ''}`}
      data-status={data.status}
    >
      <Handle type="target" position={Position.Left} />
      <div className="rf-node-body">
        <div className="rf-node-head">
          <strong className="rf-step-title">{data.taskId}</strong>
          <StatusBadge status={data.status} />
        </div>
        <div className="rf-node-meta">
          <span className="rf-step-meta">{data.primaryPath}</span>
          <span className="mono">{data.commitLabel}</span>
        </div>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

const flowNodeTypes: NodeTypes = {
  containerCard: ContainerCardNode,
  containerGroup: ContainerGroupNode,
  stepCard: StepCardNode,
  taskCard: TaskCardNode,
};

function buildContainerNode(box: NodeLayout, data: ContainerNodeData): Node<ContainerNodeData> {
  return {
    id: box.id,
    type: data.expanded ? 'containerGroup' : 'containerCard',
    position: { x: box.x, y: box.y },
    width: box.width,
    height: box.height,
    style: { width: box.width, height: box.height },
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data,
  };
}

function buildStepNode(
  step: DashboardStageStep,
  parentId: string,
  position: Point,
  isSelected: boolean,
): Node<StepNodeData> {
  return {
    id: stageStepNodeId(step.id),
    type: 'stepCard',
    parentId,
    extent: 'parent',
    position,
    width: GRAPH_GEOMETRY.stepWidth,
    height: GRAPH_GEOMETRY.stepHeight,
    style: { width: GRAPH_GEOMETRY.stepWidth, height: GRAPH_GEOMETRY.stepHeight },
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data: {
      selection: { kind: 'stage-step', stage: step.stage, id: step.id },
      label: step.label,
      meta: step.meta,
      status: step.status,
      kindTag: stepKindTags[step.kind],
      isOracle: step.kind === 'oracle',
      isSelected,
    },
  };
}

function buildTaskNode(
  task: DashboardTask,
  parentId: string,
  position: Point,
  isSelected: boolean,
): Node<TaskNodeData> {
  return {
    id: taskNodeId(task.id),
    type: 'taskCard',
    parentId,
    extent: 'parent',
    position,
    width: GRAPH_GEOMETRY.taskWidth,
    height: GRAPH_GEOMETRY.taskHeight,
    style: { width: GRAPH_GEOMETRY.taskWidth, height: GRAPH_GEOMETRY.taskHeight },
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data: {
      selection: { kind: 'task', id: task.id },
      taskId: task.id,
      status: task.status,
      primaryPath: task.paths[0] ?? 'no files',
      commitLabel: shortCommit(task.commitSha, 7),
      isSelected,
    },
  };
}

function stageFlags(repairCount: number, reviewCount = 0, needsReverify = false): readonly FlagTag[] {
  const flags: FlagTag[] = [];
  if (repairCount > 0) flags.push({ text: `repairs: ${repairCount}`, tone: 'warn' });
  if (reviewCount > 0) flags.push({ text: `reviews: ${reviewCount}`, tone: 'review' });
  if (needsReverify) flags.push({ text: 'reverify', tone: 'warn' });
  return flags;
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
      current.layoutInputs,
      [...current.stageEdges, ...current.unitEdges, ...current.crossTaskEdges],
      GRAPH_GEOMETRY.outerLayout,
    ),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (!activeModel) return { nodes: [], edges: [] };

    const computedNodes: Node[] = [];
    const fallbackPos: Point = { x: GRAPH_GEOMETRY.unitPadding.left, y: GRAPH_GEOMETRY.unitPadding.top };

    if (activeModel.setupEntry) {
      const box = committed.layout.nodes.get(SETUP_NODE_ID);
      if (box) {
        const setup = snapshot.setup;
        const expanded = activeModel.setupEntry.expanded;
        computedNodes.push(
          buildContainerNode(box, {
            selection: { kind: 'setup' },
            containerId: SETUP_NODE_ID,
            title: 'Setup',
            subtitle: 'Stages 0–2',
            status: setup.status,
            metaRight: expanded ? `${setup.doneCount}/${setup.totalCount}` : `${setup.doneCount}/${setup.totalCount} steps`,
            flags: stageFlags(setup.repairCount),
            toggleable: activeModel.setupEntry.toggleable,
            expanded,
            dashed: true,
            isSelected: selected?.kind === 'setup',
          }),
        );
        if (expanded) {
          for (const entryStep of activeModel.setupEntry.steps) {
            const step = setupStepById.get(entryStep.id) ?? entryStep;
            const pos = box.children.get(stageStepNodeId(step.id)) ?? fallbackPos;
            const isSelected = selected?.kind === 'stage-step' && selected.stage === 'setup' && selected.id === step.id;
            computedNodes.push(buildStepNode(step, box.id, pos, isSelected));
          }
        }
      }
    }

    for (const entry of activeModel.entries) {
      const unit = unitById.get(entry.unit.id);
      if (!unit) continue;
      const box = committed.layout.nodes.get(unitNodeId(unit.id));
      if (!box) continue;
      computedNodes.push(
        buildContainerNode(box, {
          selection: { kind: 'unit', id: unit.id },
          containerId: unit.id,
          title: unit.id,
          subtitle: unit.root,
          status: unit.status,
          metaRight: entry.expanded ? `${unit.taskDone}/${unit.taskTotal}` : `${unit.taskDone}/${unit.taskTotal} tasks`,
          flags: stageFlags(unit.repairAttempts, unit.reviewRounds, unit.needsReverify),
          toggleable: entry.toggleable,
          expanded: entry.expanded,
          dashed: false,
          isSelected: selected?.kind === 'unit' && selected.id === unit.id,
        }),
      );
      if (entry.expanded) {
        for (const entryTask of entry.tasks) {
          const task = taskById.get(entryTask.id);
          if (!task) continue;
          const pos = box.children.get(taskNodeId(task.id)) ?? fallbackPos;
          const isSelected = selected?.kind === 'task' && selected.id === task.id;
          computedNodes.push(buildTaskNode(task, box.id, pos, isSelected));
        }
      }
    }

    if (activeModel.finalizationEntry) {
      const box = committed.layout.nodes.get(FINALIZATION_NODE_ID);
      if (box) {
        const fin = snapshot.finalization;
        const expanded = activeModel.finalizationEntry.expanded;
        const oracle: OracleTag | null = fin.oracleConfigured && fin.oracleStatus
          ? { status: fin.oracleStatus, label: formatOracleStatus(fin.oracleStatus) }
          : null;
        computedNodes.push(
          buildContainerNode(box, {
            selection: { kind: 'finalization' },
            containerId: FINALIZATION_NODE_ID,
            title: 'Finalization',
            subtitle: 'Stage 4',
            status: fin.status,
            metaRight: fin.checkpointCommit
              ? shortCommit(fin.checkpointCommit, 7)
              : expanded
                ? ''
                : `${fin.steps.length} steps`,
            metaRightMono: Boolean(fin.checkpointCommit),
            flags: stageFlags(fin.repairCount, fin.reviewCount),
            oracle,
            toggleable: activeModel.finalizationEntry.toggleable,
            expanded,
            dashed: true,
            isSelected: selected?.kind === 'finalization',
          }),
        );
        if (expanded) {
          for (const entryStep of activeModel.finalizationEntry.steps) {
            const step = finStepById.get(entryStep.id) ?? entryStep;
            const pos = box.children.get(stageStepNodeId(step.id)) ?? fallbackPos;
            const isSelected = selected?.kind === 'stage-step' && selected.stage === 'finalization' && selected.id === step.id;
            computedNodes.push(buildStepNode(step, box.id, pos, isSelected));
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
  }, [committed, snapshot.setup, snapshot.finalization, setupStepById, finStepById, unitById, taskById, selected]);

  if (!model.setupEntry && !model.entries.length && !model.finalizationEntry) {
    return <div className="empty-pane">No stages, units, or tasks match the current view.</div>;
  }

  return (
    <ToggleContainerContext.Provider value={onToggleContainer}>
      <GraphCanvas
        nodes={nodes}
        edges={edges}
        nodeTypes={flowNodeTypes}
        layoutKey={committed.key}
        fitKey={committed.model?.fitKey ?? ''}
        bounds={committed.layout.bounds}
        layoutError={committed.error}
        onNodeClick={node => {
          if (isEntityData(node.data)) onSelect(node.data.selection);
        }}
      />
    </ToggleContainerContext.Provider>
  );
}
