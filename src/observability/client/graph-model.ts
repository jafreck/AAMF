import type {
  DashboardFinalization,
  DashboardSetup,
  DashboardSnapshot,
  DashboardStageStep,
  DashboardTask,
  DashboardUnit,
} from '../model.ts';
import type { LayoutEdgeInput } from './layout.ts';

const ACTIVE_UNIT_STATES = new Set(['running', 'verifying', 'reviewing', 'paused', 'failed']);
const ACTIVE_STAGE_STATES = new Set(['running', 'verifying', 'reviewing', 'paused', 'failed']);
const SETUP_STAGE_KEYWORDS = ['setup', 'stages 0-2', 'stage 0', 'stage 1', 'stage 2', 'skeleton'] as const;
const FINALIZATION_STAGE_KEYWORDS = ['finalization', 'finalize', 'final', 'stage 4', 'workspace'] as const;

export const AUTO_EXPAND_TASK_LIMIT = 20;
export const SETUP_NODE_ID = 'stage:setup';
export const FINALIZATION_NODE_ID = 'stage:finalization';

export function unitNodeId(unitId: string): string {
  return `group:${unitId}`;
}

export function taskNodeId(taskId: string): string {
  return `task:${taskId}`;
}

export function stageStepNodeId(stepId: string): string {
  return `step:${stepId}`;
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
    if (expandableSet.has(unit.id) && ACTIVE_UNIT_STATES.has(unit.status)) {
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
    if (ACTIVE_STAGE_STATES.has(fin.status) || fin.attemptIds.length > 0 || allUnitsDone) {
      initial.add(FINALIZATION_NODE_ID);
    }
  }
  return initial;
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
  readonly topologyKey: string;
  readonly fitKey: string;
}

function stepMatchesQuery(step: DashboardStageStep, query: string): boolean {
  if (!query) return true;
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
): GraphStageEntry | null {
  if (!data.steps.length) return null;
  const stageTextMatch = !query || stageKeywords.some(k => k.includes(query));
  const stageStatusMatch = statusFilter.size === 0 || statusFilter.has(data.status);
  const stageMatch = stageTextMatch && stageStatusMatch;

  const matchingSteps = data.steps.filter(step => {
    if (statusFilter.size > 0 && !statusFilter.has(step.status)) return false;
    return stepMatchesQuery(step, query);
  });

  if (!stageMatch && matchingSteps.length === 0) return null;

  const candidateSteps = statusFilter.size > 0 || (query && !stageTextMatch) ? matchingSteps : data.steps;
  const forcedExpanded = !stageMatch && candidateSteps.length > 0;
  const expanded = candidateSteps.length > 0 && (expandedContainers.has(id) || forcedExpanded);
  const shownSteps = expanded ? candidateSteps : [];
  const toggleable = candidateSteps.length > 0 && !forcedExpanded;

  return {
    id,
    stage,
    steps: shownSteps,
    expanded,
    toggleable,
    intraStepEdges: expanded ? adjacentStepEdges(stage, data.steps, shownSteps) : [],
  };
}

function finalizationFlagTier(fin: DashboardFinalization | undefined): number {
  if (!fin) return 0;
  let count = 0;
  if (fin.oracleConfigured && fin.oracleStatus) count++;
  if (fin.repairCount > 0) count++;
  if (fin.reviewCount > 0) count++;
  return count;
}

export function buildGraphModel(
  snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'> & Partial<Pick<DashboardSnapshot, 'setup' | 'finalization'>>,
  expandedContainers: ReadonlySet<string>,
  statusFilter: ReadonlySet<string>,
  search: string,
): GraphModel {
  const query = search.trim().toLowerCase();
  const tasksByUnit = new Map<string, DashboardTask[]>();
  for (const task of snapshot.tasks) {
    const bucket = tasksByUnit.get(task.unitId);
    if (bucket) bucket.push(task);
    else tasksByUnit.set(task.unitId, [task]);
  }

  const entries: GraphUnitEntry[] = [];
  const entryByUnitId = new Map<string, GraphUnitEntry>();
  const visibleTaskById = new Map<string, DashboardTask>();

  for (const unit of snapshot.units) {
    const allTasks = tasksByUnit.get(unit.id) ?? [];
    const unitTextMatch = !query
      || unit.id.toLowerCase().includes(query)
      || unit.root.toLowerCase().includes(query)
      || unit.contract.toLowerCase().includes(query);
    const unitStatusMatch = statusFilter.size === 0 || statusFilter.has(unit.status);
    const unitMatch = unitTextMatch && unitStatusMatch;

    const matchingTasks = allTasks.filter(task => {
      if (statusFilter.size > 0 && !statusFilter.has(task.status)) return false;
      if (!query) return true;
      return task.id.toLowerCase().includes(query)
        || task.description.toLowerCase().includes(query)
        || task.paths.some(p => p.toLowerCase().includes(query));
    });

    if (!unitMatch && matchingTasks.length === 0) continue;

    const candidateTasks = statusFilter.size > 0 || (query && !unitTextMatch) ? matchingTasks : allTasks;
    const forcedExpanded = !unitMatch && candidateTasks.length > 0;
    const expanded = candidateTasks.length > 0 && (expandedContainers.has(unit.id) || forcedExpanded);
    const shownTasks = expanded ? candidateTasks : [];
    const toggleable = candidateTasks.length > 0 && !forcedExpanded;

    const shownTaskIds = new Set(shownTasks.map(task => task.id));
    for (const task of shownTasks) visibleTaskById.set(task.id, task);

    const intraTaskEdges: LayoutEdgeInput[] = shownTasks.flatMap(task =>
      task.dependsOn
        .filter(dep => shownTaskIds.has(dep))
        .map(dep => ({
          id: `task:${dep}->${task.id}`,
          source: taskNodeId(dep),
          target: taskNodeId(task.id),
        })),
    );

    const entry: GraphUnitEntry = { unit, tasks: shownTasks, expanded, toggleable, intraTaskEdges };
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

  const setupKey = setupEntry
    ? `S:${setupEntry.expanded ? 'E' : 'C'}${snapshot.setup?.repairCount ? 'F' : ''}:${setupEntry.steps.map(s => s.id).join('/')}`
    : '';
  const finTier = finalizationFlagTier(snapshot.finalization);
  const finCommitFlag = snapshot.finalization?.checkpointCommit ? 'H' : '';
  const finKey = finalizationEntry
    ? `F:${finalizationEntry.expanded ? 'E' : 'C'}${finTier}${finCommitFlag}:${finalizationEntry.steps.map(s => s.id).join('/')}`
    : '';

  const topologyKey = [
    setupKey,
    entries.map(entry => {
      const flags = entry.unit.repairAttempts > 0 || entry.unit.reviewRounds > 0 || entry.unit.needsReverify ? 'F' : '';
      return `${entry.unit.id}:${entry.expanded ? 'E' : 'C'}${flags}:${entry.tasks.map(t => t.id).join('/')}`;
    }).join(','),
    finKey,
    stageEdges.map(edge => edge.id).join(','),
    unitEdges.map(edge => edge.id).join(','),
    setupEntry?.intraStepEdges.map(edge => edge.id).join(',') ?? '',
    entries.flatMap(entry => entry.intraTaskEdges.map(edge => edge.id)).join(','),
    finalizationEntry?.intraStepEdges.map(edge => edge.id).join(',') ?? '',
    crossTaskEdges.map(edge => edge.id).join(','),
  ].join('|');

  const fitKey = [
    setupEntry ? `S:${setupEntry.expanded ? 'E' : 'C'}` : '',
    entries.map(entry => `${entry.unit.id}:${entry.expanded ? 'E' : 'C'}:${entry.tasks.length}`).join(','),
    finalizationEntry ? `F:${finalizationEntry.expanded ? 'E' : 'C'}` : '',
    [...statusFilter].sort().join(','),
    query,
  ].join('|');

  return { setupEntry, finalizationEntry, entries, stageEdges, unitEdges, crossTaskEdges, topologyKey, fitKey };
}
