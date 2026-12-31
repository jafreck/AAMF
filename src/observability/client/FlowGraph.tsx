import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import type {
  DashboardSnapshot,
  DashboardStageStep,
  DashboardTask,
  DashboardUnit,
  RetryPreview,
  StageStepStatus,
} from '../model.ts';
import { formatOracleStatus, formatStepStatus, shortCommit } from './format.ts';
import {
  buildGraphModel,
  FINALIZATION_NODE_ID,
  GRAPH_GEOMETRY,
  ORACLE_NODE_ID,
  oracleSuiteNodeId,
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
import { EMPTY_GRAPH_LAYOUT, layoutGraph, type NodeLayout, type Point } from './layout.ts';
import type { GraphSelection } from './selection.ts';

export interface FlowGraphProps {
  readonly snapshot: DashboardSnapshot;
  readonly statusFilter: ReadonlySet<string>;
  readonly search: string;
  readonly selected: GraphSelection | null;
  readonly expandedContainers: ReadonlySet<string>;
  readonly retryPreview?: RetryPreview | null;
  readonly onToggleContainer: (containerId: string) => void;
  readonly onCollapseAll?: () => void;
  readonly onSelect: (selection: GraphSelection) => void;
  readonly onOpenTaskCode?: (taskId: string) => void;
}

const MAX_GRAPH_CONTAINERS = 150;
const MAX_GRAPH_TOTAL_NODES = 400;
const LARGE_GRAPH_PAGE_SIZE = 100;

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

interface FlagTag { readonly text: string; readonly tone: 'warn' | 'review'; }
interface OracleTag { readonly status: StageStepStatus; readonly label: string; }
type SearchRole = 'match' | 'contains' | 'dim' | null;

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
  readonly retryRole?: 'target' | 'impact' | null;
  readonly searchRole?: SearchRole;
  readonly searchChildMatches?: number;
}

interface LeafCardData extends Record<string, unknown> {
  readonly selection: GraphSelection;
  readonly title: string;
  readonly status: string;
  readonly statusLabel: string;
  readonly metaLeft: string;
  readonly metaRight: string;
  readonly metaRightMono?: boolean;
  readonly isOracle?: boolean;
  readonly isSelected: boolean;
  readonly retryRole?: 'target' | 'impact' | null;
  readonly searchRole?: 'match' | 'dim' | null;
}

const ToggleContainerContext = createContext<(containerId: string) => void>(() => undefined);

function isEntityData(data: Record<string, unknown>): data is { readonly selection: GraphSelection } {
  return typeof data.selection === 'object' && data.selection !== null && 'kind' in data.selection;
}

function ToggleButton({ containerId, expanded, label }: { readonly containerId: string; readonly expanded: boolean; readonly label: string }) {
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

function retryClass(role: 'target' | 'impact' | null | undefined): string {
  if (role === 'target') return ' rf-retry-target';
  if (role === 'impact') return ' rf-retry-impact';
  return '';
}

function searchClass(role: SearchRole | undefined): string {
  if (role === 'match') return ' rf-search-match';
  if (role === 'contains') return ' rf-search-contains';
  if (role === 'dim') return ' rf-search-dim';
  return '';
}

function ContainerCardNode({ data }: NodeProps<Node<ContainerNodeData>>) {
  const childMatches = data.searchChildMatches ?? 0;
  return (
    <div className={`rf-card${data.dashed ? ' rf-stage-dashed' : ''}${data.isSelected ? ' rf-selected' : ''}${retryClass(data.retryRole)}${searchClass(data.searchRole)}`} data-status={data.status}>
      <Handle type="target" position={Position.Left} />
      <div className="rf-node-body">
        <div className="rf-node-head">
          <div className="rf-unit-group-title">
            {data.toggleable ? <ToggleButton containerId={data.containerId} expanded={false} label={data.title} /> : null}
            <strong>{data.title}</strong>
          </div>
          <StatusBadge status={data.status} />
        </div>
        <div className="rf-node-meta">
          <span className="rf-step-meta">{data.subtitle}</span>
          <span className={data.metaRightMono ? 'mono' : undefined}>{data.metaRight}</span>
        </div>
        {data.oracle || data.flags.length || childMatches > 0 ? (
          <div className="rf-node-flags">
            {childMatches > 0 ? (
              <span className="badge rf-search-badge">
                {childMatches} {childMatches === 1 ? 'match' : 'matches'}
              </span>
            ) : null}
            {data.oracle ? <StatusBadge status={data.oracle.status} label={`◆ oracle: ${data.oracle.label}`} /> : null}
            {data.flags.map(flag => (
              <span key={flag.text} className={flag.tone === 'review' ? 'rf-flag-review' : 'rf-flag-warn'}>{flag.text}</span>
            ))}
          </div>
        ) : null}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function ContainerGroupNode({ data }: NodeProps<Node<ContainerNodeData>>) {
  return (
    <div className={`rf-group${data.dashed ? ' rf-stage-dashed' : ''}${data.isSelected ? ' rf-selected' : ''}${retryClass(data.retryRole)}${searchClass(data.searchRole)}`} data-status={data.status}>
      <Handle type="target" position={Position.Left} />
      <div className="rf-unit-group-head">
        <div className="rf-unit-group-title">
          {data.toggleable ? <ToggleButton containerId={data.containerId} expanded={true} label={data.title} /> : null}
          <strong>{data.title}</strong>
          <span className="rf-unit-group-root">{data.subtitle}</span>
          {data.oracle ? <StatusBadge status={data.oracle.status} label={`◆ oracle: ${data.oracle.label}`} /> : null}
        </div>
        <div className="rf-unit-group-meta">
          {data.flags.map(flag => (
            <span key={flag.text} className={flag.tone === 'review' ? 'rf-flag-review' : 'rf-flag-warn'}>{flag.text}</span>
          ))}
          {data.metaRight ? (data.metaRightMono ? <code>{data.metaRight}</code> : <span>{data.metaRight}</span>) : null}
          <StatusBadge status={data.status} />
        </div>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function LeafCardNode({ data }: NodeProps<Node<LeafCardData>>) {
  return (
    <div className={`rf-card${data.isOracle ? ' rf-oracle-card' : ''}${data.isSelected ? ' rf-selected' : ''}${retryClass(data.retryRole)}${searchClass(data.searchRole)}`} data-status={data.status}>
      <Handle type="target" position={Position.Left} />
      <div className="rf-node-body">
        <div className="rf-node-head">
          <strong className="rf-step-title">{data.title}</strong>
          <StatusBadge status={data.status} label={data.statusLabel} />
        </div>
        <div className="rf-node-meta">
          <span className="rf-step-meta">{data.metaLeft}</span>
          <span className={data.metaRightMono ? 'mono' : undefined}>{data.metaRight}</span>
        </div>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const flowNodeTypes: NodeTypes = {
  containerCard: ContainerCardNode,
  containerGroup: ContainerGroupNode,
  leafCard: LeafCardNode,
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

function buildLeafNode(id: string, parentId: string, position: Point, width: number, height: number, data: LeafCardData): Node<LeafCardData> {
  return {
    id,
    type: 'leafCard',
    parentId,
    extent: 'parent',
    position,
    width,
    height,
    style: { width, height },
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data,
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
  retryPreview,
  onToggleContainer,
  onCollapseAll,
  onSelect,
  onOpenTaskCode,
}: FlowGraphProps) {
  const [listPage, setListPage] = useState(0);

  const unitById = useMemo(() => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])), [snapshot.units]);
  const taskById = useMemo(() => new Map<string, DashboardTask>(snapshot.tasks.map(t => [t.id, t])), [snapshot.tasks]);
  const oracleStepById = useMemo(() => new Map<string, DashboardStageStep>(snapshot.oracle.steps.map(s => [s.id, s])), [snapshot.oracle.steps]);
  const oracleSuiteById = useMemo(() => new Map<string, DashboardUnit>(snapshot.oracle.suites.map(u => [u.id, u])), [snapshot.oracle.suites]);
  const setupStepById = useMemo(() => new Map<string, DashboardStageStep>(snapshot.setup.steps.map(s => [s.id, s])), [snapshot.setup.steps]);
  const finStepById = useMemo(() => new Map<string, DashboardStageStep>(snapshot.finalization.steps.map(s => [s.id, s])), [snapshot.finalization.steps]);

  const model = useMemo(
    () => buildGraphModel(snapshot, expandedContainers, statusFilter, search),
    [snapshot, expandedContainers, statusFilter, search],
  );

  const totalGraphNodes = useMemo(() => {
    let count = model.layoutInputs.length;
    for (const input of model.layoutInputs) {
      if ('children' in input) count += input.children.length;
    }
    return count;
  }, [model.layoutInputs]);

  const overScaleLimit = model.layoutInputs.length > MAX_GRAPH_CONTAINERS || totalGraphNodes > MAX_GRAPH_TOTAL_NODES;

  useEffect(() => {
    setListPage(0);
  }, [search, statusFilter, overScaleLimit]);

  const committed = useAsyncLayout(
    overScaleLimit ? '__scale_fallback__' : model.topologyKey,
    model,
    current => (overScaleLimit
      ? Promise.resolve(EMPTY_GRAPH_LAYOUT)
      : layoutGraph(
          current.layoutInputs,
          [...current.stageEdges, ...current.unitEdges, ...current.crossTaskEdges],
          GRAPH_GEOMETRY.outerLayout,
        )),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (overScaleLimit || !activeModel) return { nodes: [], edges: [] };

    const { searchActive, matchedNodeIds, ancestorMatchCounts } = model;
    const containerSearchRole = (nodeId: string): SearchRole => {
      if (!searchActive) return null;
      if (matchedNodeIds.has(nodeId)) return 'match';
      if ((ancestorMatchCounts.get(nodeId) ?? 0) > 0) return 'contains';
      return 'dim';
    };
    const leafSearchRole = (nodeId: string): 'match' | 'dim' | null => {
      if (!searchActive) return null;
      return matchedNodeIds.has(nodeId) ? 'match' : 'dim';
    };

    const computedNodes: Node[] = [];
    const fallbackPos: Point = { x: GRAPH_GEOMETRY.unitPadding.left, y: GRAPH_GEOMETRY.unitPadding.top };

    const emitSteps = (
      box: NodeLayout,
      steps: readonly DashboardStageStep[],
      byId: ReadonlyMap<string, DashboardStageStep>,
      stage: 'setup' | 'oracle' | 'finalization',
    ) => {
      for (const entryStep of steps) {
        const step = byId.get(entryStep.id) ?? entryStep;
        const nodeId = stageStepNodeId(step.id);
        const pos = box.children.get(nodeId) ?? fallbackPos;
        const isOracle = step.kind === 'oracle';
        computedNodes.push(buildLeafNode(nodeId, box.id, pos, GRAPH_GEOMETRY.stepWidth, GRAPH_GEOMETRY.stepHeight, {
          selection: { kind: 'stage-step', stage, id: step.id },
          title: `${isOracle ? '◆ ' : ''}${step.label}`,
          status: step.status,
          statusLabel: formatStepStatus(step.status),
          metaLeft: step.meta,
          metaRight: stepKindTags[step.kind],
          isOracle,
          isSelected: selected?.kind === 'stage-step' && selected.stage === stage && selected.id === step.id,
          searchRole: leafSearchRole(nodeId),
        }));
      }
    };

    if (activeModel.oracleEntry) {
      const box = committed.layout.nodes.get(ORACLE_NODE_ID);
      if (box) {
        const oracle = snapshot.oracle;
        const expanded = activeModel.oracleEntry.expanded;
        const subtitle = oracle.action === 'reused'
          ? 'Reused'
          : oracle.action === 'recertified'
            ? 'Re-certified'
            : 'Stage 1';
        const metaRight = oracle.digest
          ? shortCommit(oracle.digest, 8)
          : oracle.suiteTotal > 0
            ? `${oracle.suiteDone}/${oracle.suiteTotal} suites`
            : `${oracle.steps.length} steps`;
        computedNodes.push(buildContainerNode(box, {
          selection: { kind: 'oracle' },
          containerId: ORACLE_NODE_ID,
          title: '◆ Oracle',
          subtitle,
          status: oracle.status,
          metaRight,
          metaRightMono: Boolean(oracle.digest),
          flags: stageFlags(oracle.repairCount, oracle.reviewCount),
          toggleable: activeModel.oracleEntry.toggleable,
          expanded,
          dashed: true,
          isSelected: selected?.kind === 'oracle',
          searchRole: containerSearchRole(ORACLE_NODE_ID),
          searchChildMatches: !expanded && searchActive ? (ancestorMatchCounts.get(ORACLE_NODE_ID) ?? 0) : 0,
        }));
        if (expanded) {
          emitSteps(box, activeModel.oracleEntry.steps, oracleStepById, 'oracle');
          for (const entrySuite of activeModel.oracleEntry.suites) {
            const suite = oracleSuiteById.get(entrySuite.id) ?? entrySuite;
            const nodeId = oracleSuiteNodeId(suite.id);
            const pos = box.children.get(nodeId) ?? fallbackPos;
            computedNodes.push(buildLeafNode(nodeId, box.id, pos, GRAPH_GEOMETRY.stepWidth, GRAPH_GEOMETRY.stepHeight, {
              selection: { kind: 'oracle-suite', id: suite.id },
              title: suite.id,
              status: suite.status,
              statusLabel: suite.status,
              metaLeft: suite.root,
              metaRight: suite.taskTotal > 0 ? `${suite.taskDone}/${suite.taskTotal}` : 'suite',
              isOracle: true,
              isSelected: selected?.kind === 'oracle-suite' && selected.id === suite.id,
              searchRole: leafSearchRole(nodeId),
            }));
          }
        }
      }
    }

    if (activeModel.setupEntry) {
      const box = committed.layout.nodes.get(SETUP_NODE_ID);
      if (box) {
        const setup = snapshot.setup;
        const expanded = activeModel.setupEntry.expanded;
        computedNodes.push(buildContainerNode(box, {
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
          searchRole: containerSearchRole(SETUP_NODE_ID),
          searchChildMatches: !expanded && searchActive ? (ancestorMatchCounts.get(SETUP_NODE_ID) ?? 0) : 0,
        }));
        if (expanded) emitSteps(box, activeModel.setupEntry.steps, setupStepById, 'setup');
      }
    }

    const retryUnits = retryPreview ? new Set(retryPreview.invalidatedUnits) : null;
    const retryTasks = retryPreview ? new Set(retryPreview.invalidatedTasks) : null;

    for (const entry of activeModel.entries) {
      const unit = unitById.get(entry.unit.id);
      const uNodeId = unit ? unitNodeId(unit.id) : '';
      const box = unit ? committed.layout.nodes.get(uNodeId) : undefined;
      if (!unit || !box) continue;
      const unitRetryRole = retryPreview
        ? retryPreview.targetKind === 'unit' && retryPreview.unitId === unit.id
          ? 'target'
          : retryUnits?.has(unit.id)
            ? 'impact'
            : null
        : null;
      const isJitPending = unit.jitPending;
      computedNodes.push(buildContainerNode(box, {
        selection: { kind: 'unit', id: unit.id },
        containerId: unit.id,
        title: unit.id,
        subtitle: unit.root,
        status: unit.status,
        metaRight: isJitPending
          ? 'JIT pending'
          : entry.expanded
            ? `${unit.taskDone}/${unit.taskTotal}`
            : `${unit.taskDone}/${unit.taskTotal} tasks`,
        flags: stageFlags(unit.repairAttempts, unit.reviewRounds, unit.needsReverify),
        toggleable: entry.toggleable,
        expanded: entry.expanded,
        dashed: false,
        isSelected: selected?.kind === 'unit' && selected.id === unit.id,
        retryRole: unitRetryRole,
        searchRole: containerSearchRole(uNodeId),
        searchChildMatches: !entry.expanded && searchActive ? (ancestorMatchCounts.get(uNodeId) ?? 0) : 0,
      }));
      if (entry.expanded) {
        for (const entryTask of entry.tasks) {
          const task = taskById.get(entryTask.id);
          if (!task) continue;
          const tNodeId = taskNodeId(task.id);
          const pos = box.children.get(tNodeId) ?? fallbackPos;
          const taskRetryRole = retryPreview
            ? retryPreview.targetKind === 'task' && retryPreview.taskId === task.id
              ? 'target'
              : retryTasks?.has(task.id)
                ? 'impact'
                : null
            : null;
          computedNodes.push(buildLeafNode(tNodeId, box.id, pos, GRAPH_GEOMETRY.taskWidth, GRAPH_GEOMETRY.taskHeight, {
            selection: { kind: 'task', id: task.id },
            title: task.id,
            status: task.status,
            statusLabel: task.status,
            metaLeft: task.paths[0] ?? 'no files',
            metaRight: shortCommit(task.commitSha, 7),
            metaRightMono: true,
            isSelected: selected?.kind === 'task' && selected.id === task.id,
            retryRole: taskRetryRole,
            searchRole: leafSearchRole(tNodeId),
          }));
        }
      }
    }

    if (activeModel.finalizationEntry) {
      const box = committed.layout.nodes.get(FINALIZATION_NODE_ID);
      if (box) {
        const fin = snapshot.finalization;
        const expanded = activeModel.finalizationEntry.expanded;
        const oracle = fin.oracleConfigured && fin.oracleStatus
          ? { status: fin.oracleStatus, label: formatOracleStatus(fin.oracleStatus) }
          : null;
        computedNodes.push(buildContainerNode(box, {
          selection: { kind: 'finalization' },
          containerId: FINALIZATION_NODE_ID,
          title: 'Finalization',
          subtitle: 'Stage 4',
          status: fin.status,
          metaRight: fin.checkpointCommit ? shortCommit(fin.checkpointCommit, 7) : expanded ? '' : `${fin.steps.length} steps`,
          metaRightMono: Boolean(fin.checkpointCommit),
          flags: stageFlags(fin.repairCount, fin.reviewCount),
          oracle,
          toggleable: activeModel.finalizationEntry.toggleable,
          expanded,
          dashed: true,
          isSelected: selected?.kind === 'finalization',
          searchRole: containerSearchRole(FINALIZATION_NODE_ID),
          searchChildMatches: !expanded && searchActive ? (ancestorMatchCounts.get(FINALIZATION_NODE_ID) ?? 0) : 0,
        }));
        if (expanded) emitSteps(box, activeModel.finalizationEntry.steps, finStepById, 'finalization');
      }
    }

    const intraTaskEdges = activeModel.entries.flatMap(entry => entry.intraTaskEdges);
    const intraStepEdges = [
      ...(activeModel.oracleEntry?.intraEdges ?? []),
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
  }, [
    overScaleLimit,
    committed,
    model.searchActive,
    model.matchedNodeIds,
    model.ancestorMatchCounts,
    snapshot.oracle,
    snapshot.setup,
    snapshot.finalization,
    oracleStepById,
    oracleSuiteById,
    setupStepById,
    finStepById,
    unitById,
    taskById,
    selected,
    retryPreview,
  ]);

  const fallbackEntries = useMemo(() => {
    if (!overScaleLimit) return [];
    if (!model.searchActive) return model.entries;
    return model.entries.filter(entry => {
      const uNodeId = unitNodeId(entry.unit.id);
      return model.matchedNodeIds.has(uNodeId) || (model.ancestorMatchCounts.get(uNodeId) ?? 0) > 0;
    });
  }, [overScaleLimit, model.searchActive, model.entries, model.matchedNodeIds, model.ancestorMatchCounts]);

  if (!model.oracleEntry && !model.setupEntry && !model.entries.length && !model.finalizationEntry) {
    return <div className="empty-pane">No stages, units, or tasks match the current view.</div>;
  }

  if (overScaleLimit) {
    const pageCount = Math.max(1, Math.ceil(fallbackEntries.length / LARGE_GRAPH_PAGE_SIZE));
    const safePage = Math.min(listPage, pageCount - 1);
    const start = safePage * LARGE_GRAPH_PAGE_SIZE;
    const pageEntries = fallbackEntries.slice(start, start + LARGE_GRAPH_PAGE_SIZE);
    return (
      <div className="ledger-pane">
        <div className="graph-scale-banner tabular-nums" role="status">
          <span>
            DAG layout paused for {model.entries.length} units ({totalGraphNodes} visible nodes, limit {MAX_GRAPH_CONTAINERS} containers / {MAX_GRAPH_TOTAL_NODES} nodes). Filter by status or collapse units to return to graph view.
          </span>
          {expandedContainers.size > 0 && onCollapseAll ? (
            <button type="button" className="inspector-action" onClick={onCollapseAll}>
              Collapse all
            </button>
          ) : null}
        </div>
        {fallbackEntries.length === 0 ? (
          <div className="empty-pane">No units match the current filter.</div>
        ) : (
          <>
            {fallbackEntries.length > LARGE_GRAPH_PAGE_SIZE ? (
              <div className="pager tabular-nums">
                <span>Showing {start + 1}-{Math.min(fallbackEntries.length, start + pageEntries.length)} of {fallbackEntries.length} units</span>
                <div className="pager-actions">
                  <button type="button" className="inspector-action" disabled={safePage <= 0} onClick={() => setListPage(safePage - 1)}>
                    Prev
                  </button>
                  <span>Page {safePage + 1} / {pageCount}</span>
                  <button type="button" className="inspector-action" disabled={safePage + 1 >= pageCount} onClick={() => setListPage(safePage + 1)}>
                    Next
                  </button>
                </div>
              </div>
            ) : null}
            <table className="ledger-table tabular-nums">
              <thead>
                <tr>
                  <th>Unit</th>
                  <th>Root</th>
                  <th>Status</th>
                  <th>Tasks</th>
                  <th>Repairs / Reviews</th>
                  <th>Depends On</th>
                </tr>
              </thead>
              <tbody>
                {pageEntries.map(entry => {
                  const unit = entry.unit;
                  const isSelected = selected?.kind === 'unit' && selected.id === unit.id;
                  return (
                    <tr
                      key={unit.id}
                      className={`clickable${isSelected ? ' selected' : ''}`}
                      onClick={() => onSelect({ kind: 'unit', id: unit.id })}
                    >
                      <td><strong>{unit.id}</strong></td>
                      <td><code>{unit.root}</code></td>
                      <td><span className="pill" data-status={unit.status}>{unit.status}</span></td>
                      <td>{unit.jitPending ? 'JIT pending' : `${unit.taskDone}/${unit.taskTotal}`}</td>
                      <td>{unit.repairAttempts} / {unit.reviewRounds}</td>
                      <td className="truncate">{unit.dependsOn.join(', ') || '-'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
      </div>
    );
  }

  return (
    <ToggleContainerContext.Provider value={onToggleContainer}>
      <div className="flow-pane">
        {model.searchActive ? (
          <div className="graph-search-summary tabular-nums" role="status" aria-live="polite">
            {model.matchCount === 0
              ? 'No matches'
              : `${model.matchCount} ${model.matchCount === 1 ? 'match' : 'matches'}`}
          </div>
        ) : null}
        <GraphCanvas
          nodes={nodes}
          edges={edges}
          nodeTypes={flowNodeTypes}
          fitKey={committed.model?.fitKey ?? committed.key}
          bounds={committed.layout.bounds}
          layoutError={committed.error}
          onNodeClick={node => {
            if (isEntityData(node.data)) onSelect(node.data.selection);
          }}
          onNodeDoubleClick={onOpenTaskCode ? node => {
            if (isEntityData(node.data) && node.data.selection.kind === 'task') {
              onOpenTaskCode(node.data.selection.id);
            }
          } : undefined}
        />
      </div>
    </ToggleContainerContext.Provider>
  );
}
