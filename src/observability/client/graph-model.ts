import type { DashboardSnapshot, DashboardTask, DashboardUnit } from '../model.ts';
import type { LayoutEdgeInput } from './layout.ts';

const ACTIVE_UNIT_STATES = new Set(['running', 'verifying', 'reviewing', 'paused', 'failed']);
export const AUTO_EXPAND_TASK_LIMIT = 20;

export function unitNodeId(unitId: string): string {
  return `group:${unitId}`;
}

export function taskNodeId(taskId: string): string {
  return `task:${taskId}`;
}

export function expandableUnitIds(snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'>): readonly string[] {
  const unitsWithTasks = new Set(snapshot.tasks.map(task => task.unitId));
  return snapshot.units
    .filter(unit => unitsWithTasks.has(unit.id))
    .map(unit => unit.id);
}

export function defaultExpandedUnits(snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'>): ReadonlySet<string> {
  const unitsWithTasks = new Set(snapshot.tasks.map(task => task.unitId));
  const expandAll = snapshot.tasks.length <= AUTO_EXPAND_TASK_LIMIT;
  const initial = new Set<string>();
  for (const unit of snapshot.units) {
    if (unitsWithTasks.has(unit.id) && (expandAll || ACTIVE_UNIT_STATES.has(unit.status))) {
      initial.add(unit.id);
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

export interface GraphModel {
  readonly entries: readonly GraphUnitEntry[];
  readonly unitEdges: readonly LayoutEdgeInput[];
  readonly intraTaskEdges: readonly LayoutEdgeInput[];
  readonly crossTaskEdges: readonly LayoutEdgeInput[];
  readonly topologyKey: string;
}

export function buildGraphModel(
  snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'>,
  expandedUnits: ReadonlySet<string>,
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

  const draftEntries: {
    readonly unit: DashboardUnit;
    readonly tasks: readonly DashboardTask[];
    readonly expanded: boolean;
    readonly toggleable: boolean;
  }[] = [];
  const visibleTaskById = new Map<string, DashboardTask>();

  for (const unit of snapshot.units) {
    const allTasks = tasksByUnit.get(unit.id) ?? [];
    const unitTextMatch = !query || unit.id.toLowerCase().includes(query) || unit.root.toLowerCase().includes(query);
    const unitStatusMatch = statusFilter.size === 0 || statusFilter.has(unit.status);
    const unitMatch = unitTextMatch && unitStatusMatch;
    const matchingTasks = allTasks.filter(task => {
      if (statusFilter.size > 0 && !statusFilter.has(task.status)) return false;
      if (
        query
        && !task.id.toLowerCase().includes(query)
        && !task.unitId.toLowerCase().includes(query)
        && !task.description.toLowerCase().includes(query)
      ) {
        return false;
      }
      return true;
    });
    if (!unitMatch && matchingTasks.length === 0) continue;

    const candidateTasks = statusFilter.size > 0 || (query && !unitTextMatch) ? matchingTasks : allTasks;
    const forcedExpanded = !unitMatch && candidateTasks.length > 0;
    const expanded = candidateTasks.length > 0 && (expandedUnits.has(unit.id) || forcedExpanded);
    const shownTasks = expanded ? candidateTasks : [];
    const toggleable = candidateTasks.length > 0 && !forcedExpanded;

    for (const task of shownTasks) visibleTaskById.set(task.id, task);
    draftEntries.push({ unit, tasks: shownTasks, expanded, toggleable });
  }

  const visibleUnitIds = new Set(draftEntries.map(entry => entry.unit.id));
  const unitEdges: LayoutEdgeInput[] = draftEntries.flatMap(({ unit }) =>
    unit.dependsOn
      .filter(dep => visibleUnitIds.has(dep))
      .map(dep => ({
        id: `unit:${dep}->${unit.id}`,
        source: unitNodeId(dep),
        target: unitNodeId(unit.id),
      })),
  );

  const intraByUnit = new Map<string, LayoutEdgeInput[]>();
  const intraTaskEdges: LayoutEdgeInput[] = [];
  const crossTaskEdges: LayoutEdgeInput[] = [];
  for (const task of visibleTaskById.values()) {
    for (const dep of task.dependsOn) {
      const source = visibleTaskById.get(dep);
      if (!source) continue;
      const edge: LayoutEdgeInput = {
        id: `task:${dep}->${task.id}`,
        source: taskNodeId(dep),
        target: taskNodeId(task.id),
      };
      if (source.unitId === task.unitId) {
        intraTaskEdges.push(edge);
        const bucket = intraByUnit.get(task.unitId);
        if (bucket) bucket.push(edge);
        else intraByUnit.set(task.unitId, [edge]);
      } else {
        crossTaskEdges.push(edge);
      }
    }
  }

  const entries: GraphUnitEntry[] = draftEntries.map(entry => ({
    ...entry,
    intraTaskEdges: intraByUnit.get(entry.unit.id) ?? [],
  }));

  const topologyKey = [
    entries.map(entry => {
      const flags = entry.unit.repairAttempts > 0 || entry.unit.needsReverify ? 'F' : '';
      return `${entry.unit.id}:${entry.expanded ? 'E' : 'C'}${flags}:${entry.tasks.map(t => t.id).join('/')}`;
    }).join(','),
    unitEdges.map(edge => edge.id).join(','),
    intraTaskEdges.map(edge => edge.id).join(','),
    crossTaskEdges.map(edge => edge.id).join(','),
  ].join('|');

  return { entries, unitEdges, intraTaskEdges, crossTaskEdges, topologyKey };
}
