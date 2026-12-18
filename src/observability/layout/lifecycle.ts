/**
 * Wide-unit execution-mode inference, synthetic spine/integrate lifecycle
 * task materialization, and effective task visual state resolution.
 *
 * @module observability/layout/lifecycle
 */

import {
  projectUnitExecutionModes,
  type UnitExecutionModeDecision,
  type WideUnitModeThresholds,
} from "../../analysis/index.js";
import {
  isSyntheticLifecycleTaskId,
  type ProgressSnapshot,
  type TaskProgressEntry,
  type UnitProgressEntry,
} from "../progress-types.js";
import {
  cmp,
  type TaskNodeKind,
  type TaskVisualState,
  type UnitExecutionModeVisual,
  type UnitExecutionView,
} from "./types.js";

export function getTaskNodeKind(taskId: string): TaskNodeKind {
  if (taskId.startsWith('spine:')) return 'spine';
  if (taskId.startsWith('integrate:')) return 'integrate';
  return 'task';
}


/**
 * Infer each compilation unit's Stage 3 execution mode (`stateful-unit-branch`
 * vs `wide-unit`) using the same intra-unit max-parallel-width, critical-path,
 * and estimated-lines rule as `classifyUnitExecutionMode`.
 */
export function inferUnitExecutionModes(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  thresholds?: WideUnitModeThresholds,
): ReadonlyMap<string, UnitExecutionModeVisual> {
  return new Map([...inferUnitExecutionModeDecisions(tasks, units, thresholds)].map(([id, decision]) => [id, decision.mode]));
}

export function inferUnitExecutionModeDecisions(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  thresholds?: WideUnitModeThresholds,
): ReadonlyMap<string, UnitExecutionModeDecision> {
  return projectUnitExecutionModes(
    tasks.map(({ taskId, unitId, dependsOn, estimatedLines, ownedPaths }) =>
      ({ id: taskId, unitId, dependsOn, estimatedLines, ownedPaths })),
    units.map(u => u.unitId),
    thresholds,
  );
}

type GraphSnapshot = Pick<ProgressSnapshot,
  'tasks' | 'units' | 'unitExecutions' | 'lifecycleTasks' | 'wideUnitThresholds' | 'wideUnit'>;

/**
 * Resolve unit execution modes for a snapshot: recorded runs project the
 * scheduler's recorded selections exactly, while plan previews classify the
 * frozen plan hypothetically.
 */
export function resolveSnapshotUnitExecutions(snapshot: GraphSnapshot): ReadonlyMap<string, UnitExecutionView> {
  const selections = snapshot.unitExecutions
    ? new Map(Object.entries(snapshot.unitExecutions))
    : inferUnitExecutionModeDecisions(snapshot.tasks, snapshot.units, snapshot.wideUnitThresholds ?? snapshot.wideUnit);
  return new Map(snapshot.units.map(({ unitId }) => [unitId, selections.get(unitId) ?? { mode: 'unrecorded' }]));
}

/**
 * Materialize wide-unit lifecycle nodes (`spine:<unitId>` and
 * `integrate:<unitId>`) and wire their dependencies so:
 * - every leaf task in a wide unit depends on `spine:<unitId>`,
 * - `integrate:<unitId>` depends on every leaf task in that unit, and
 * - downstream unit entry tasks depend on upstream `integrate:<depUnit>` nodes.
 */
export function augmentWideUnitLifecycleTasks(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  unitExecutions?: ReadonlyMap<string, UnitExecutionView>,
  lifecycleStatuses?: Readonly<Record<string, TaskProgressEntry['status']>>,
  thresholds?: WideUnitModeThresholds,
): readonly TaskProgressEntry[] {
  if (units.length === 0 || tasks.length === 0) return tasks;

  const executions = unitExecutions ?? inferUnitExecutionModeDecisions(tasks, units, thresholds);
  const leaves = Map.groupBy(tasks.filter(t => !isSyntheticLifecycleTaskId(t.taskId)), t => t.unitId);
  const wideUnits = new Set(units.map(u => u.unitId).filter(id =>
    executions.get(id)?.mode === 'wide-unit' && leaves.has(id)));
  if (wideUnits.size === 0) return tasks;

  const exits = new Map<string, string[]>();
  for (const { unitId } of units) {
    if (wideUnits.has(unitId)) {
      exits.set(unitId, [`integrate:${unitId}`]);
      continue;
    }
    const local = leaves.get(unitId) ?? [];
    const required = new Set(local.flatMap(t => t.dependsOn.filter(dep => dep !== t.taskId)));
    const ids = local.map(t => t.taskId);
    const sinks = ids.filter(id => !required.has(id));
    exits.set(unitId, sinks.length ? sinks : ids);
  }

  const taskById = new Map(tasks.map(t => [t.taskId, t]));
  const unitById = new Map(units.map(u => [u.unitId, u]));
  const lifecycle = new Map<string, TaskProgressEntry>();
  const dependencies = (id: string, added: readonly string[]) => {
    const deps = new Set([...(taskById.get(id)?.dependsOn ?? []), ...added]);
    deps.delete(id);
    return [...deps].sort(cmp);
  };
  for (const unitId of wideUnits) {
    const unit = unitById.get(unitId)!;
    for (const kind of ['spine', 'integrate'] as const) {
      const taskId = `${kind}:${unitId}`;
      const existing = taskById.get(taskId);
      const spine = kind === 'spine';
      const zeroSpine = spine && executions.get(unitId)?.zeroSpine;
      const name = spine ? (zeroSpine ? 'No LLM Spine' : 'JIT Unit Spine') : 'Final Unit Integration';
      const added = spine ? unit.dependsOn.flatMap(id => exits.get(id) ?? []) : leaves.get(unitId)!.map(t => t.taskId);
      lifecycle.set(taskId, {
        taskId,
        unitId,
        name: existing?.name && existing.name !== taskId ? existing.name : name,
        dependsOn: dependencies(taskId, added),
        ...(existing?.difficulty !== undefined ? { difficulty: existing.difficulty } : {}),
        estimatedLines: existing?.estimatedLines ?? (spine ? 200 : 150),
        status: lifecycleStatuses?.[taskId] ?? existing?.status ?? (zeroSpine ? 'integrated' : 'pending'),
        ...(existing?.lastError !== undefined ? { lastError: existing.lastError } : {}),
      });
    }
  }

  const result = [...lifecycle.values()];
  for (const task of tasks) {
    if (lifecycle.has(task.taskId)) continue;
    const added = wideUnits.has(task.unitId)
      ? (isSyntheticLifecycleTaskId(task.taskId) ? [] : [`spine:${task.unitId}`])
      : (unitById.get(task.unitId)?.dependsOn ?? []).filter(id => wideUnits.has(id)).map(id => `integrate:${id}`);
    result.push({ ...task, dependsOn: dependencies(task.taskId, added) });
  }

  return result;
}


export interface ResolvedTaskStateInfo {
  readonly state: TaskVisualState;
  readonly waitReason?: string;
}


/**
 * With `recorded`, pending tasks whose recorded dependencies are settled stay
 * `pending`: readiness and queue position belong to the scheduler, which does
 * not record them, so only plan previews show hypothetical readiness.
 */
export function projectTasks(
  snapshot: GraphSnapshot,
  executions = resolveSnapshotUnitExecutions(snapshot),
  unitById = new Map(snapshot.units.map(u => [u.unitId, u])),
) {
  const { units, lifecycleTasks } = snapshot;
  const recorded = snapshot.unitExecutions !== undefined;
  const tasks = augmentWideUnitLifecycleTasks(snapshot.tasks, units, executions, lifecycleTasks);
  const byId = new Map(tasks.map(t => [t.taskId, t]));
  const runningByUnit = new Map<string, string>();
  if (!recorded) {
    const running = Map.groupBy(tasks.filter(t => t.status === 'running'), t => t.unitId);
    for (const [id, active] of running) runningByUnit.set(id, active.map(t => t.taskId).sort(cmp).join(', '));
  }

  const failedUpstreamUnitsCache = new Map<string, string[]>();
  const visitingUnits = new Set<string>();
  const getFailedUpstreamUnits = (unitId: string): string[] => {
    const cached = failedUpstreamUnitsCache.get(unitId);
    if (cached) return cached;
    if (visitingUnits.has(unitId)) return [];
    visitingUnits.add(unitId);
    const failed = new Set<string>();
    for (const depUnitId of unitById.get(unitId)?.dependsOn ?? []) {
      const depUnit = unitById.get(depUnitId);
      if (!depUnit) continue;
      if (depUnit.status === 'failed') failed.add(depUnitId);
      else for (const anc of getFailedUpstreamUnits(depUnitId)) failed.add(anc);
    }
    visitingUnits.delete(unitId);
    const sorted = [...failed].sort(cmp);
    failedUpstreamUnitsCache.set(unitId, sorted);
    return sorted;
  };

  const resolved = new Map<string, ResolvedTaskStateInfo>();
  const visiting = new Set<string>();

  const compute = (taskId: string): ResolvedTaskStateInfo => {
    const cached = resolved.get(taskId);
    if (cached !== undefined) return cached;

    const entry = byId.get(taskId);
    if (!entry) return { state: 'pending' };

    const finish = (info: ResolvedTaskStateInfo): ResolvedTaskStateInfo => {
      visiting.delete(taskId);
      resolved.set(taskId, info);
      return info;
    };

    if (entry.status !== 'pending') {
      return finish({ state: entry.status });
    }
    if (visiting.has(taskId)) return { state: 'pending' };
    visiting.add(taskId);

    const owningUnit = unitById.get(entry.unitId);
    if (owningUnit?.status === 'failed') {
      return finish({ state: 'blocked', waitReason: `Blocked: owning unit "${entry.unitId}" failed` });
    }
    const failedUnits = getFailedUpstreamUnits(entry.unitId);
    if (failedUnits.length > 0) {
      return finish({ state: 'blocked', waitReason: `Blocked by failed upstream unit(s): ${failedUnits.join(', ')}` });
    }

    const failedDeps: string[] = [];
    const incompleteDeps: string[] = [];
    for (const depId of entry.dependsOn) {
      if (!byId.has(depId)) continue;
      const depState = compute(depId).state;
      if (depState === 'failed' || depState === 'blocked') failedDeps.push(depId);
      else if (depState !== 'integrated') incompleteDeps.push(depId);
    }

    if (failedDeps.length > 0) {
      return finish({ state: 'blocked', waitReason: `Blocked by failed task(s): ${failedDeps.sort(cmp).join(', ')}` });
    }

    const uncertifiedUpstreamUnits = (owningUnit?.dependsOn ?? [])
      .map((depId) => unitById.get(depId))
      .filter((u): u is UnitProgressEntry =>
        u !== undefined && u.status !== 'certified' && u.status !== 'provisional',
      );
    if (uncertifiedUpstreamUnits.length > 0) {
      const desc = uncertifiedUpstreamUnits.map((u) => `${u.unitId} (${u.status})`).sort(cmp).join(', ');
      return finish({ state: 'pending', waitReason: `Waiting on upstream unit(s): ${desc}` });
    }

    if (incompleteDeps.length > 0) {
      return finish({ state: 'pending', waitReason: `Waiting on task(s): ${incompleteDeps.sort(cmp).join(', ')}` });
    }

    if (recorded) {
      return finish({ state: 'pending', waitReason: 'Not started; scheduler readiness is not recorded' });
    }

    if (units.length > 0) {
      const unitMode = executions.get(entry.unitId)?.mode ?? 'stateful-unit-branch';
      const activeInUnit = runningByUnit.get(entry.unitId);
      if (unitMode === 'stateful-unit-branch' && activeInUnit) {
        return finish({
          state: 'pending',
          waitReason: `Queued on sequential unit branch (${entry.unitId}): waiting for ${activeInUnit}`,
        });
      }
    }

    return finish({ state: 'ready', waitReason: 'Eligible to run immediately' });
  };

  for (const task of tasks) compute(task.taskId);
  return { byId, resolved };
}

/**
 * Derive effective visual state for each task, accounting for task-level
 * dependencies, wide-unit spine/integration lifecycle gates, unit-DAG
 * publication gates, and sequential unit-branch serialization.
 */
export function resolveEffectiveTaskStates(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[] = [],
  thresholds?: WideUnitModeThresholds,
): ReadonlyMap<string, TaskVisualState> {
  const { resolved } = projectTasks({ tasks, units, wideUnitThresholds: thresholds });
  return new Map([...resolved].map(([id, info]) => [id, info.state]));
}

