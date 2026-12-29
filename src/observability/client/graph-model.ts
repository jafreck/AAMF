import type {
  DashboardFinalization,
  DashboardSetup,
  DashboardSnapshot,
  DashboardStageStep,
  DashboardTask,
  DashboardUnit,
} from '../model.ts';
import type { GraphNodeInput, LayoutEdgeInput } from './layout.ts';

const ACTIVE_STATES = new Set(['running', 'verifying', 'reviewing', 'paused', 'failed']);
const SETUP_STAGE_KEYWORDS = ['setup', 'stages 0-2', 'stage 0', 'stage 1', 'stage 2', 'skeleton'] as const;
const FINALIZATION_STAGE_KEYWORDS = ['finalization', 'finalize', 'final', 'stage 4', 'workspace'] as const;

export const AUTO_EXPAND_TASK_LIMIT = 20;
export const SETUP_NODE_ID = 'stage:setup';
export const FINALIZATION_NODE_ID = 'stage:finalization';

export const GRAPH_GEOMETRY = {
  collapsedUnitWidth: 256,
  collapsedUnitHeight: 84,
  collapsedUnitFlagsHeight: 106,
  collapsedStageWidth: 268,
  collapsedStageHeight: 86,
  collapsedStageTallHeight: 112,
  collapsedStageXTallHeight: 132,
  taskWidth: 220,
  taskHeight: 70,
  stepWidth: 204,
  stepHeight: 70,
  unitPadding: { top: 48, right: 20, bottom: 20, left: 20 },
  containerMinWidth: 256,
  containerFlagsMinWidth: 344,
  containerMinHeight: 136,
  outerLayout: { layerGap: 96, nodeGap: 48, edgeNodeGap: 24, edgeLayerGap: 28, edgeEdgeGap: 16 },
  innerLayout: { layerGap: 60, nodeGap: 32, edgeNodeGap: 20, edgeLayerGap: 24, edgeEdgeGap: 12 },
} as const;

export function unitNodeId(unitId: string): string {
  return `group:${unitId}`;
}

export function taskNodeId(taskId: string): string {
  return `task:${taskId}`;
}

export function stageStepNodeId(stepId: string): string {
  return `step:${stepId}`;
}

export function normalizeSearchQuery(search: string): string {
  return search.trim().toLowerCase().replaceAll('–', '-').replaceAll('—', '-');
}

export function expandableUnitIds(snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'>): readonly string[] {
  const unitsWithTasks = new Set(snapshot.tasks.map(task => task.unitId));
  return snapshot.units
    .filter(unit => unitsWithTasks.has(unit.id))
    .map(unit => unit.id);
}

export function defaultExpandedUnits(snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'>): ReadonlySet<string> {
  const expandable = expandableUnitIds(snapshot);
  if (snapshot.tasks.length <= AUTO_EXPAND_TASK_LIMIT) {
    return new Set(expandable);
  }
  const initial = new Set<string>();
  const expandableSet = new Set(expandable);
  for (const unit of snapshot.units) {
    if (expandableSet.has(unit.id) && ACTIVE_STATES.has(unit.status)) {
      initial.add(unit.id);
    }
  }
  return initial;
}

export function hasVisibleFinalization(
  snapshot: Pick<DashboardSnapshot, 'units'> & Partial<Pick<DashboardSnapshot, 'finalization'>>,
): boolean {
  const fin = snapshot.finalization;
  if (!fin || !fin.steps.length) return false;
  return snapshot.units.length > 0 || fin.attemptIds.length > 0 || fin.status !== 'pending';
}

export function expandableContainerIds(
  snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'> & Partial<Pick<DashboardSnapshot, 'setup' | 'finalization'>>,
): readonly string[] {
  const ids: string[] = [];
  if (snapshot.setup?.steps.length) ids.push(SETUP_NODE_ID);
  ids.push(...expandableUnitIds(snapshot));
  if (hasVisibleFinalization(snapshot)) ids.push(FINALIZATION_NODE_ID);
  return ids;
}

export function defaultExpandedContainers(
  snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'> & Partial<Pick<DashboardSnapshot, 'setup' | 'finalization'>>,
): ReadonlySet<string> {
  const initial = new Set<string>(defaultExpandedUnits(snapshot));
  const setup = snapshot.setup;
  if (setup?.steps.length && (setup.status !== 'done' || snapshot.units.length === 0)) {
    initial.add(SETUP_NODE_ID);
  }
  const fin = snapshot.finalization;
  if (hasVisibleFinalization(snapshot) && fin) {
    const allUnitsDone = snapshot.units.length > 0 && snapshot.units.every(u => u.status === 'done');
    if (ACTIVE_STATES.has(fin.status) || fin.attemptIds.length > 0 || allUnitsDone) {
      initial.add(FINALIZATION_NODE_ID);
    }
  }
  return initial;
}

export interface ContainerExpansionState {
  readonly runId: string | null;
  readonly expanded: ReadonlySet<string>;
  readonly hadTasks: boolean;
  readonly setupWasActive: boolean;
  readonly finalizationAutoExpanded: boolean;
}

type ExpansionSnapshot = Pick<DashboardSnapshot, 'run' | 'units' | 'tasks' | 'setup' | 'finalization'>;

export function createContainerExpansionState(snapshot: ExpansionSnapshot): ContainerExpansionState {
  return {
    runId: snapshot.run?.id ?? null,
    expanded: defaultExpandedContainers(snapshot),
    hadTasks: snapshot.tasks.length > 0,
    setupWasActive: snapshot.setup.status !== 'done' || snapshot.units.length === 0,
    finalizationAutoExpanded: snapshot.finalization.status !== 'pending',
  };
}

export function reconcileContainerExpansion(
  prev: ContainerExpansionState,
  snapshot: ExpansionSnapshot,
): ContainerExpansionState {
  const runId = snapshot.run?.id ?? null;
  if (prev.runId !== runId) {
    return createContainerExpansionState(snapshot);
  }

  let expanded = prev.expanded;
  let hadTasks = prev.hadTasks;
  let setupWasActive = prev.setupWasActive;
  let finalizationAutoExpanded = prev.finalizationAutoExpanded;

  const hasTasks = snapshot.tasks.length > 0;
  if (hasTasks !== hadTasks) {
    hadTasks = hasTasks;
    const defaults = new Set(defaultExpandedContainers(snapshot));
    if (snapshot.setup.steps.length && !prev.expanded.has(SETUP_NODE_ID)) {
      defaults.delete(SETUP_NODE_ID);
    }
    expanded = defaults;
  }

  if (snapshot.setup.status !== 'done') {
    setupWasActive = true;
  } else if (setupWasActive && snapshot.units.length > 0) {
    setupWasActive = false;
    if (expanded.has(SETUP_NODE_ID)) {
      const next = new Set(expanded);
      next.delete(SETUP_NODE_ID);
      expanded = next;
    }
  }

  if (snapshot.finalization.status === 'pending') {
    finalizationAutoExpanded = false;
  } else if (!finalizationAutoExpanded && hasVisibleFinalization(snapshot)) {
    finalizationAutoExpanded = true;
    if (!expanded.has(FINALIZATION_NODE_ID)) {
      const next = new Set(expanded);
      next.add(FINALIZATION_NODE_ID);
      expanded = next;
    }
  }

  if (
    expanded === prev.expanded
    && hadTasks === prev.hadTasks
    && setupWasActive === prev.setupWasActive
    && finalizationAutoExpanded === prev.finalizationAutoExpanded
  ) {
    return prev;
  }

  return { runId, expanded, hadTasks, setupWasActive, finalizationAutoExpanded };
}

export interface GraphUnitEntry {
  readonly unit: DashboardUnit;
  readonly tasks: readonly DashboardTask[];
  readonly expanded: boolean;
  readonly toggleable: boolean;
  readonly intraTaskEdges: readonly LayoutEdgeInput[];
}

export interface GraphStageEntry {
  readonly id: typeof SETUP_NODE_ID | typeof FINALIZATION_NODE_ID;
  readonly stage: 'setup' | 'finalization';
  readonly steps: readonly DashboardStageStep[];
  readonly expanded: boolean;
  readonly toggleable: boolean;
  readonly intraStepEdges: readonly LayoutEdgeInput[];
}

export interface GraphModel {
  readonly setupEntry: GraphStageEntry | null;
  readonly finalizationEntry: GraphStageEntry | null;
  readonly entries: readonly GraphUnitEntry[];
  readonly stageEdges: readonly LayoutEdgeInput[];
  readonly unitEdges: readonly LayoutEdgeInput[];
  readonly crossTaskEdges: readonly LayoutEdgeInput[];
  readonly layoutInputs: readonly GraphNodeInput[];
  readonly topologyKey: string;
  readonly fitKey: string;
  readonly searchActive: boolean;
  readonly matchedNodeIds: ReadonlySet<string>;
  readonly ancestorMatchCounts: ReadonlyMap<string, number>;
  readonly matchCount: number;
}

interface ContainerVisibility<T> {
  readonly candidateItems: readonly T[];
  readonly shown: readonly T[];
  readonly expanded: boolean;
  readonly toggleable: boolean;
}

function resolveContainerVisibility<T>(params: {
  readonly containerId: string;
  readonly containerStatus: string;
  readonly allItems: readonly T[];
  readonly itemStatus: (item: T) => string;
  readonly expandedContainers: ReadonlySet<string>;
  readonly statusFilter: ReadonlySet<string>;
}): ContainerVisibility<T> | null {
  const containerStatusMatch = params.statusFilter.size === 0 || params.statusFilter.has(params.containerStatus);
  const matchingItems = params.statusFilter.size === 0
    ? params.allItems
    : params.allItems.filter(item => params.statusFilter.has(params.itemStatus(item)));

  if (!containerStatusMatch && matchingItems.length === 0) return null;

  const candidateItems = params.statusFilter.size > 0 ? matchingItems : params.allItems;
  const forcedExpanded = !containerStatusMatch && candidateItems.length > 0;
  const expanded = candidateItems.length > 0 && (params.expandedContainers.has(params.containerId) || forcedExpanded);
  const shown = expanded ? candidateItems : [];
  const toggleable = candidateItems.length > 0 && !forcedExpanded;

  return { candidateItems, shown, expanded, toggleable };
}

function unitMatchesQuery(unit: DashboardUnit, query: string): boolean {
  return unit.id.toLowerCase().includes(query)
    || unit.root.toLowerCase().includes(query)
    || (unit.packageName ?? '').toLowerCase().includes(query)
    || unit.contract.toLowerCase().includes(query);
}

function taskMatchesQuery(task: DashboardTask, query: string): boolean {
  return task.id.toLowerCase().includes(query)
    || task.description.toLowerCase().includes(query)
    || task.sources.some(s => s.toLowerCase().includes(query))
    || task.paths.some(p => p.toLowerCase().includes(query));
}

function stageMatchesQuery(stageKeywords: readonly string[], query: string): boolean {
  return stageKeywords.some(keyword => keyword.includes(query));
}

function stepMatchesQuery(step: DashboardStageStep, query: string): boolean {
  return step.label.toLowerCase().includes(query)
    || step.meta.toLowerCase().includes(query)
    || step.kind.toLowerCase().includes(query)
    || (step.trigger ?? '').toLowerCase().includes(query)
    || (step.summary ?? '').toLowerCase().includes(query)
    || step.checks.some(c => c.name.toLowerCase().includes(query));
}

function adjacentStepEdges(
  prefix: string,
  allSteps: readonly DashboardStageStep[],
  shownSteps: readonly DashboardStageStep[],
): LayoutEdgeInput[] {
  const indexById = new Map(allSteps.map((step, index) => [step.id, index]));
  const edges: LayoutEdgeInput[] = [];
  for (let i = 1; i < shownSteps.length; i++) {
    const prev = shownSteps[i - 1]!;
    const curr = shownSteps[i]!;
    const prevIndex = indexById.get(prev.id);
    const currIndex = indexById.get(curr.id);
    if (prevIndex !== undefined && currIndex === prevIndex + 1) {
      edges.push({
        id: `${prefix}:${prev.id}->${curr.id}`,
        source: stageStepNodeId(prev.id),
        target: stageStepNodeId(curr.id),
      });
    }
  }
  return edges;
}

function buildStageEntry(
  id: typeof SETUP_NODE_ID | typeof FINALIZATION_NODE_ID,
  stage: 'setup' | 'finalization',
  data: Pick<DashboardSetup | DashboardFinalization, 'status' | 'steps'>,
  stageKeywords: readonly string[],
  expandedContainers: ReadonlySet<string>,
  statusFilter: ReadonlySet<string>,
  query: string,
  matchedNodeIds: Set<string>,
  ancestorMatchCounts: Map<string, number>,
): GraphStageEntry | null {
  if (!data.steps.length) return null;
  const visibility = resolveContainerVisibility({
    containerId: id,
    containerStatus: data.status,
    allItems: data.steps,
    itemStatus: step => step.status,
    expandedContainers,
    statusFilter,
  });
  if (!visibility) return null;

  if (query) {
    if (stageMatchesQuery(stageKeywords, query)) {
      matchedNodeIds.add(id);
    }
    let childMatches = 0;
    for (const step of visibility.candidateItems) {
      if (stepMatchesQuery(step, query)) {
        matchedNodeIds.add(stageStepNodeId(step.id));
        childMatches++;
      }
    }
    if (childMatches > 0) {
      ancestorMatchCounts.set(id, childMatches);
    }
  }

  return {
    id,
    stage,
    steps: visibility.shown,
    expanded: visibility.expanded,
    toggleable: visibility.toggleable,
    intraStepEdges: visibility.expanded ? adjacentStepEdges(stage, data.steps, visibility.shown) : [],
  };
}

function containerLayoutInput(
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
    padding: GRAPH_GEOMETRY.unitPadding,
    minWidth,
    minHeight: GRAPH_GEOMETRY.containerMinHeight,
    layoutOptions: GRAPH_GEOMETRY.innerLayout,
  };
}

function finalizationExpandedMinWidth(fin: DashboardFinalization | undefined): number {
  if (!fin) return GRAPH_GEOMETRY.containerMinWidth;
  let width = 260;
  if (fin.oracleConfigured && fin.oracleStatus) width += 130;
  if (fin.repairCount > 0) width += 76;
  if (fin.reviewCount > 0) width += 76;
  if (fin.checkpointCommit) width += 68;
  return Math.max(GRAPH_GEOMETRY.containerMinWidth, width);
}

function buildLayoutInputs(
  setupEntry: GraphStageEntry | null,
  entries: readonly GraphUnitEntry[],
  finalizationEntry: GraphStageEntry | null,
  setup: DashboardSetup | undefined,
  finalization: DashboardFinalization | undefined,
): GraphNodeInput[] {
  const inputs: GraphNodeInput[] = [];

  if (setupEntry) {
    const hasFlags = (setup?.repairCount ?? 0) > 0;
    if (!setupEntry.expanded || !setupEntry.steps.length) {
      inputs.push({
        id: SETUP_NODE_ID,
        width: GRAPH_GEOMETRY.collapsedStageWidth,
        height: hasFlags ? GRAPH_GEOMETRY.collapsedStageTallHeight : GRAPH_GEOMETRY.collapsedStageHeight,
      });
    } else {
      inputs.push(
        containerLayoutInput(
          SETUP_NODE_ID,
          setupEntry.steps.map(step => stageStepNodeId(step.id)),
          GRAPH_GEOMETRY.stepWidth,
          GRAPH_GEOMETRY.stepHeight,
          setupEntry.intraStepEdges,
          hasFlags ? GRAPH_GEOMETRY.containerFlagsMinWidth : GRAPH_GEOMETRY.containerMinWidth,
        ),
      );
    }
  }

  for (const { unit, tasks, expanded, intraTaskEdges } of entries) {
    const id = unitNodeId(unit.id);
    const hasFlags = unit.repairAttempts > 0 || unit.reviewRounds > 0 || unit.needsReverify;
    if (!expanded || !tasks.length) {
      inputs.push({
        id,
        width: GRAPH_GEOMETRY.collapsedUnitWidth,
        height: hasFlags ? GRAPH_GEOMETRY.collapsedUnitFlagsHeight : GRAPH_GEOMETRY.collapsedUnitHeight,
      });
    } else {
      inputs.push(
        containerLayoutInput(
          id,
          tasks.map(task => taskNodeId(task.id)),
          GRAPH_GEOMETRY.taskWidth,
          GRAPH_GEOMETRY.taskHeight,
          intraTaskEdges,
          hasFlags ? GRAPH_GEOMETRY.containerFlagsMinWidth : GRAPH_GEOMETRY.containerMinWidth,
        ),
      );
    }
  }

  if (finalizationEntry) {
    if (!finalizationEntry.expanded || !finalizationEntry.steps.length) {
      const flags = Number(Boolean(finalization?.oracleConfigured && finalization?.oracleStatus))
        + Number((finalization?.repairCount ?? 0) > 0)
        + Number((finalization?.reviewCount ?? 0) > 0);
      const height = flags >= 3
        ? GRAPH_GEOMETRY.collapsedStageXTallHeight
        : flags > 0
          ? GRAPH_GEOMETRY.collapsedStageTallHeight
          : GRAPH_GEOMETRY.collapsedStageHeight;
      inputs.push({ id: FINALIZATION_NODE_ID, width: GRAPH_GEOMETRY.collapsedStageWidth, height });
    } else {
      inputs.push(
        containerLayoutInput(
          FINALIZATION_NODE_ID,
          finalizationEntry.steps.map(step => stageStepNodeId(step.id)),
          GRAPH_GEOMETRY.stepWidth,
          GRAPH_GEOMETRY.stepHeight,
          finalizationEntry.intraStepEdges,
          finalizationExpandedMinWidth(finalization),
        ),
      );
    }
  }

  return inputs;
}

function serializeLayoutNode(node: GraphNodeInput): string {
  if ('children' in node) {
    const kids = node.children.map(c => `${c.id}@${c.width}x${c.height}`).join('/');
    const edges = node.edges.map(e => e.id).join(',');
    return `${node.id}:G(${node.minWidth}x${node.minHeight}):${kids}:${edges}`;
  }
  return `${node.id}:L(${node.width}x${node.height})`;
}

export function buildGraphModel(
  snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'> & Partial<Pick<DashboardSnapshot, 'setup' | 'finalization'>>,
  expandedContainers: ReadonlySet<string>,
  statusFilter: ReadonlySet<string>,
  search: string,
): GraphModel {
  const query = normalizeSearchQuery(search);
  const tasksByUnit = new Map<string, DashboardTask[]>();
  for (const task of snapshot.tasks) {
    const bucket = tasksByUnit.get(task.unitId);
    if (bucket) bucket.push(task);
    else tasksByUnit.set(task.unitId, [task]);
  }

  const entries: GraphUnitEntry[] = [];
  const entryByUnitId = new Map<string, GraphUnitEntry>();
  const visibleTaskById = new Map<string, DashboardTask>();
  const matchedNodeIds = new Set<string>();
  const ancestorMatchCounts = new Map<string, number>();

  for (const unit of snapshot.units) {
    const allTasks = tasksByUnit.get(unit.id) ?? [];
    const visibility = resolveContainerVisibility({
      containerId: unit.id,
      containerStatus: unit.status,
      allItems: allTasks,
      itemStatus: task => task.status,
      expandedContainers,
      statusFilter,
    });
    if (!visibility) continue;

    if (query) {
      const containerNodeId = unitNodeId(unit.id);
      if (unitMatchesQuery(unit, query)) {
        matchedNodeIds.add(containerNodeId);
      }
      let childMatches = 0;
      for (const task of visibility.candidateItems) {
        if (taskMatchesQuery(task, query)) {
          matchedNodeIds.add(taskNodeId(task.id));
          childMatches++;
        }
      }
      if (childMatches > 0) {
        ancestorMatchCounts.set(containerNodeId, childMatches);
      }
    }

    const shownTaskIds = new Set(visibility.shown.map(task => task.id));
    for (const task of visibility.shown) visibleTaskById.set(task.id, task);

    const intraTaskEdges: LayoutEdgeInput[] = visibility.shown.flatMap(task =>
      task.dependsOn
        .filter(dep => shownTaskIds.has(dep))
        .map(dep => ({
          id: `task:${dep}->${task.id}`,
          source: taskNodeId(dep),
          target: taskNodeId(task.id),
        })),
    );

    const entry: GraphUnitEntry = {
      unit,
      tasks: visibility.shown,
      expanded: visibility.expanded,
      toggleable: visibility.toggleable,
      intraTaskEdges,
    };
    entries.push(entry);
    entryByUnitId.set(unit.id, entry);
  }

  const setupEntry = snapshot.setup
    ? buildStageEntry(
        SETUP_NODE_ID,
        'setup',
        snapshot.setup,
        SETUP_STAGE_KEYWORDS,
        expandedContainers,
        statusFilter,
        query,
        matchedNodeIds,
        ancestorMatchCounts,
      )
    : null;

  const finalizationEntry = hasVisibleFinalization(snapshot) && snapshot.finalization
    ? buildStageEntry(
        FINALIZATION_NODE_ID,
        'finalization',
        snapshot.finalization,
        FINALIZATION_STAGE_KEYWORDS,
        expandedContainers,
        statusFilter,
        query,
        matchedNodeIds,
        ancestorMatchCounts,
      )
    : null;

  const unitEdges: LayoutEdgeInput[] = entries.flatMap(({ unit }) =>
    unit.dependsOn
      .filter(dep => entryByUnitId.has(dep))
      .map(dep => ({
        id: `unit:${dep}->${unit.id}`,
        source: unitNodeId(dep),
        target: unitNodeId(unit.id),
      })),
  );

  const stageEdges: LayoutEdgeInput[] = [];
  if (entries.length > 0) {
    const hasIncoming = new Set(unitEdges.map(edge => edge.target));
    const hasOutgoing = new Set(unitEdges.map(edge => edge.source));
    if (setupEntry) {
      for (const { unit } of entries) {
        const target = unitNodeId(unit.id);
        if (!hasIncoming.has(target)) {
          stageEdges.push({ id: `stage:setup->${unit.id}`, source: SETUP_NODE_ID, target });
        }
      }
    }
    if (finalizationEntry) {
      for (const { unit } of entries) {
        const source = unitNodeId(unit.id);
        if (!hasOutgoing.has(source)) {
          stageEdges.push({ id: `stage:${unit.id}->finalization`, source, target: FINALIZATION_NODE_ID });
        }
      }
    }
  } else if (setupEntry && finalizationEntry) {
    stageEdges.push({ id: 'stage:setup->finalization', source: SETUP_NODE_ID, target: FINALIZATION_NODE_ID });
  }

  const crossTaskEdges: LayoutEdgeInput[] = [];
  for (const task of visibleTaskById.values()) {
    for (const dep of task.dependsOn) {
      const sourceTask = visibleTaskById.get(dep);
      if (!sourceTask || sourceTask.unitId === task.unitId) continue;
      crossTaskEdges.push({
        id: `task:${dep}->${task.id}`,
        source: taskNodeId(dep),
        target: taskNodeId(task.id),
      });
    }
  }

  const layoutInputs = buildLayoutInputs(setupEntry, entries, finalizationEntry, snapshot.setup, snapshot.finalization);

  const topologyKey = [
    layoutInputs.map(serializeLayoutNode).join(';'),
    stageEdges.map(edge => edge.id).join(','),
    unitEdges.map(edge => edge.id).join(','),
    crossTaskEdges.map(edge => edge.id).join(','),
  ].join('|');

  const fitKey = [
    setupEntry ? `S:${setupEntry.expanded ? 'E' : 'C'}` : '',
    entries.map(entry => `${entry.unit.id}:${entry.expanded ? 'E' : 'C'}:${entry.tasks.length}`).join(','),
    finalizationEntry ? `F:${finalizationEntry.expanded ? 'E' : 'C'}` : '',
    [...statusFilter].sort().join(','),
  ].join('|');

  return {
    setupEntry,
    finalizationEntry,
    entries,
    stageEdges,
    unitEdges,
    crossTaskEdges,
    layoutInputs,
    topologyKey,
    fitKey,
    searchActive: query.length > 0,
    matchedNodeIds,
    ancestorMatchCounts,
    matchCount: matchedNodeIds.size,
  };
}
