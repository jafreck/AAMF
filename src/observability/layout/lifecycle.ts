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
import type {
  ProgressSnapshot,
  TaskProgressEntry,
  UnitProgressEntry,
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


export function isLifecycleTaskId(taskId: string): boolean {
  return getTaskNodeKind(taskId) !== 'task';
}


function groupLeafTasksByUnit(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
): {
  readonly leavesByUnit: Map<string, TaskProgressEntry[]>;
  readonly explicitWideUnits: Set<string>;
} {
  const leavesByUnit = new Map<string, TaskProgressEntry[]>(units.map((u) => [u.unitId, []]));
  const explicitWideUnits = new Set<string>();
  for (const task of tasks) {
    if (isLifecycleTaskId(task.taskId)) {
      explicitWideUnits.add(task.unitId);
      continue;
    }
    const list = leavesByUnit.get(task.unitId);
    if (list) list.push(task);
    else leavesByUnit.set(task.unitId, [task]);
  }
  return { leavesByUnit, explicitWideUnits };
}

function buildLifecycleEntry(opts: {
  readonly taskId: string;
  readonly unitId: string;
  readonly defaultName: string;
  readonly defaultLines: number;
  readonly dependsOn: readonly string[];
  readonly status: TaskProgressEntry['status'];
  readonly existing?: TaskProgressEntry;
}): TaskProgressEntry {
  const { existing } = opts;
  return {
    taskId: opts.taskId,
    unitId: opts.unitId,
    name: existing?.name && existing.name !== opts.taskId ? existing.name : opts.defaultName,
    dependsOn: opts.dependsOn,
    ...(existing?.difficulty !== undefined ? { difficulty: existing.difficulty } : {}),
    estimatedLines: existing?.estimatedLines ?? opts.defaultLines,
    status: opts.status,
    ...(existing?.lastError !== undefined ? { lastError: existing.lastError } : {}),
  };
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
  return projectUnitExecutionModes(tasks.map((t) => ({
    id: t.taskId, unitId: t.unitId, dependsOn: t.dependsOn,
    ...(t.estimatedLines !== undefined ? { estimatedLines: t.estimatedLines } : {}),
    ...(t.ownedPaths !== undefined ? { ownedPaths: t.ownedPaths } : {}),
  })), units.map((u) => u.unitId), thresholds);
}

export interface UnitExecutionProjection {
  /** True when modes come from run.db; the graph then must not infer readiness. */
  readonly recorded: boolean;
  readonly byUnit: ReadonlyMap<string, UnitExecutionView>;
}

/**
 * Resolve unit execution modes for a snapshot: recorded runs project the
 * scheduler's recorded selections exactly, while plan previews classify the
 * frozen plan hypothetically.
 */
export function resolveSnapshotUnitExecutions(snapshot: ProgressSnapshot): UnitExecutionProjection {
  const recorded = snapshot.unitExecutions;
  if (recorded) {
    return {
      recorded: true,
      byUnit: new Map(snapshot.units.map((u): [string, UnitExecutionView] => {
        const execution = Object.hasOwn(recorded, u.unitId) ? recorded[u.unitId] : undefined;
        return [u.unitId, execution
          ? { mode: execution.mode, maxParallelWidth: execution.maxParallelWidth, ...(execution.zeroSpine ? { zeroSpine: true } : {}) }
          : { mode: 'unrecorded' }];
      })),
    };
  }
  const decisions = inferUnitExecutionModeDecisions(
    snapshot.tasks, snapshot.units, snapshot.wideUnitThresholds ?? snapshot.wideUnit,
  );
  const views = decisionViews(decisions);
  return {
    recorded: false,
    byUnit: new Map(snapshot.units.map((u): [string, UnitExecutionView] => [
      u.unitId, views.get(u.unitId) ?? { mode: 'stateful-unit-branch' },
    ])),
  };
}

function decisionViews(decisions: ReadonlyMap<string, UnitExecutionModeDecision>): ReadonlyMap<string, UnitExecutionView> {
  return new Map([...decisions].map(([id, d]): [string, UnitExecutionView] => [id, {
    mode: d.mode, maxParallelWidth: d.maxParallelWidth, ...(d.zeroSpine ? { zeroSpine: true } : {}),
  }]));
}

function executionModes(executions: ReadonlyMap<string, UnitExecutionView>): ReadonlyMap<string, UnitExecutionModeVisual> {
  return new Map([...executions].map(([id, e]) => [id, e.mode]));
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

  const executions = unitExecutions ?? decisionViews(inferUnitExecutionModeDecisions(tasks, units, thresholds));
  const modes = executionModes(executions);
  const taskById = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const { leavesByUnit } = groupLeafTasksByUnit(tasks, units);

  const wideUnits = new Set(
    units
      .filter((u) => modes.get(u.unitId) === 'wide-unit' && (leavesByUnit.get(u.unitId)?.length ?? 0) > 0)
      .map((u) => u.unitId),
  );
  if (wideUnits.size === 0) return tasks;

  const nonWideSinks = new Map<string, readonly string[]>();
  for (const unit of units) {
    if (wideUnits.has(unit.unitId)) continue;
    const uTasks = leavesByUnit.get(unit.unitId) ?? [];
    if (uTasks.length === 0) continue;
    const inUnit = new Set(uTasks.map((t) => t.taskId));
    const dependedOn = new Set<string>();
    for (const t of uTasks) {
      for (const dep of t.dependsOn) {
        if (inUnit.has(dep) && dep !== t.taskId) dependedOn.add(dep);
      }
    }
    const sinks = uTasks.filter((t) => !dependedOn.has(t.taskId)).map((t) => t.taskId);
    nonWideSinks.set(unit.unitId, (sinks.length > 0 ? sinks : uTasks.map((t) => t.taskId)).sort(cmp));
  }

  const result: TaskProgressEntry[] = [];
  const emittedLifecycleIds = new Set<string>();

  for (const unit of units) {
    if (!wideUnits.has(unit.unitId)) continue;
    const leaves = leavesByUnit.get(unit.unitId)!;
    const spineId = `spine:${unit.unitId}`;
    const integrateId = `integrate:${unit.unitId}`;

    const existingSpine = taskById.get(spineId);
    const spineDeps = new Set<string>(existingSpine?.dependsOn ?? []);
    for (const depUnitId of unit.dependsOn) {
      if (wideUnits.has(depUnitId)) {
        spineDeps.add(`integrate:${depUnitId}`);
      } else {
        for (const sinkId of nonWideSinks.get(depUnitId) ?? []) spineDeps.add(sinkId);
      }
    }
    spineDeps.delete(spineId);

    const spineStatus: TaskProgressEntry['status'] = lifecycleStatuses?.[spineId] ?? existingSpine?.status
      ?? (executions.get(unit.unitId)?.zeroSpine ? 'integrated' : 'pending');

    result.push(
      buildLifecycleEntry({
        taskId: spineId,
        unitId: unit.unitId,
        defaultName: executions.get(unit.unitId)?.zeroSpine ? 'No LLM Spine' : 'JIT Unit Spine',
        defaultLines: 200,
        dependsOn: [...spineDeps].sort(cmp),
        status: spineStatus,
        existing: existingSpine,
      }),
    );

    const existingIntegrate = taskById.get(integrateId);
    const integrateDeps = new Set<string>([
      ...(existingIntegrate?.dependsOn ?? []),
      ...leaves.map((l) => l.taskId),
    ]);
    integrateDeps.delete(integrateId);

    const integrateStatus: TaskProgressEntry['status'] = lifecycleStatuses?.[integrateId] ?? existingIntegrate?.status ?? 'pending';

    result.push(
      buildLifecycleEntry({
        taskId: integrateId,
        unitId: unit.unitId,
        defaultName: 'Final Unit Integration',
        defaultLines: 150,
        dependsOn: [...integrateDeps].sort(cmp),
        status: integrateStatus,
        existing: existingIntegrate,
      }),
    );

    emittedLifecycleIds.add(spineId);
    emittedLifecycleIds.add(integrateId);
  }

  for (const task of tasks) {
    if (emittedLifecycleIds.has(task.taskId)) continue;
    const deps = new Set<string>(task.dependsOn);
    if (wideUnits.has(task.unitId) && !isLifecycleTaskId(task.taskId)) {
      deps.add(`spine:${task.unitId}`);
    } else if (!wideUnits.has(task.unitId)) {
      for (const depUnitId of unitById.get(task.unitId)?.dependsOn ?? []) {
        if (wideUnits.has(depUnitId)) deps.add(`integrate:${depUnitId}`);
      }
    }
    deps.delete(task.taskId);
    result.push({ ...task, dependsOn: [...deps].sort(cmp) });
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
export function resolveEffectiveTaskStateDetails(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[] = [],
  unitModes?: ReadonlyMap<string, UnitExecutionModeVisual>,
  recorded = false,
): ReadonlyMap<string, ResolvedTaskStateInfo> {
  const byId = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const modes = unitModes ?? inferUnitExecutionModes(tasks, units);

  const runningByUnit = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.status === 'running') {
      const list = runningByUnit.get(t.unitId) ?? [];
      list.push(t.taskId);
      runningByUnit.set(t.unitId, list);
    }
  }
  for (const list of runningByUnit.values()) list.sort(cmp);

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
      const unitMode = modes.get(entry.unitId) ?? 'stateful-unit-branch';
      const activeInUnit = runningByUnit.get(entry.unitId) ?? [];
      if (unitMode === 'stateful-unit-branch' && activeInUnit.length > 0) {
        return finish({
          state: 'pending',
          waitReason: `Queued on sequential unit branch (${entry.unitId}): waiting for ${activeInUnit.join(', ')}`,
        });
      }
    }

    return finish({ state: 'ready', waitReason: 'Eligible to run immediately' });
  };

  for (const task of tasks) compute(task.taskId);
  return resolved;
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
  const executions = decisionViews(inferUnitExecutionModeDecisions(tasks, units, thresholds));
  const effectiveTasks = augmentWideUnitLifecycleTasks(tasks, units, executions, undefined, thresholds);
  const details = resolveEffectiveTaskStateDetails(effectiveTasks, units, executionModes(executions));
  return new Map([...details.entries()].map(([id, info]) => [id, info.state]));
}

