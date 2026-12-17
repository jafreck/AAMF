/**
 * Stage 3 Priority-Inversion-Free Unit DAG Scheduler & Width Metrics.
 *
 * Schedules compilation units strictly bottom-up by weighted critical-path
 * tail, classifies units into `stateful-unit-branch` vs `wide-unit` mode,
 * and computes effective parallel width metrics for frozen plans.
 *
 * @module analysis/dag-scheduler
 */

import { posix } from 'node:path';
import { FlowCycleError } from '@cadre-dev/framework/flow';
import type { CompilationUnitSpec, FrozenPlan, TaskSpec } from '../spec/index.js';

export interface ParallelWidthReport {
  readonly totalTasks: number;
  readonly maxConcurrentTasks: number;
  readonly criticalPathLength: number;
  readonly effectiveParallelWidth: number;
  readonly serializationRatio: number;
}

export type UnitExecutionMode = 'stateful-unit-branch' | 'wide-unit';

export interface UnitExecutionModeDecision {
  readonly mode: UnitExecutionMode;
  readonly maxParallelWidth: number;
  readonly totalEstimatedLines: number;
  readonly taskCount: number;
  /**
   * True when a `wide-unit` has independent disjoint leaves that can execute in
   * parallel without a Step A LLM spine (and skip the Step C LLM pass when
   * deterministic wiring + build/test pass cleanly).
   */
  readonly zeroSpine?: boolean;
}

export interface WideUnitModeThresholds {
  readonly minParallelWidth?: number;
  readonly minEstimatedLines?: number;
  readonly zeroSpineMinEstimatedLines?: number;
}

export interface UnitExecutionTask {
  readonly id: string;
  readonly unitId: string;
  readonly dependsOn: readonly string[];
  readonly estimatedLines?: number;
  readonly ownedPaths?: readonly string[];
}

/**
 * Per-unit breakdown in an execution-aware unit-DAG critical-path projection.
 *
 * NOTE: `estimatedCost` is an execution-aware unit-cost lower-bound proxy
 * (in task-step equivalents), NOT an elapsed wall-clock time prediction.
 */
export interface UnitDagCriticalPathUnitEstimate {
  readonly unitId: string;
  readonly mode: UnitExecutionMode;
  /** Execution-aware unit-cost lower-bound proxy (not an elapsed-time prediction). */
  readonly estimatedCost: number;
  readonly estimatedLines: number;
  readonly taskCount: number;
  readonly intraUnitCriticalPathLength: number;
  readonly maxParallelWidth: number;
  /** True iff this unit lies on EVERY tied longest path in the unit DAG. */
  readonly onAllCriticalPaths: boolean;
  /** Ratio `estimatedCost / totalEstimatedCost` (0 when totalEstimatedCost === 0). */
  readonly cpShare: number;
  /** Ratio `estimatedLines / totalEstimatedLines` (0 when totalEstimatedLines === 0). */
  readonly lineShare: number;
}

/**
 * Deterministic execution-aware unit-DAG critical-path projection report.
 *
 * All cost values are lower-bound unit-step proxies (not wall-clock duration
 * predictions) used to detect critical-path concentration across units.
 */
export interface UnitDagCriticalPathReport {
  /** Longest path sum of execution-aware unit-cost proxies across the unit DAG. */
  readonly totalEstimatedCost: number;
  readonly totalEstimatedLines: number;
  readonly totalTasks: number;
  /** Exact intersection of units lying on ALL tied longest unit-DAG paths. */
  readonly unitsOnAllCriticalPaths: readonly string[];
  /** Deterministic sample of tied longest unit-DAG paths (capped for safety on diamond chains). */
  readonly criticalPaths: readonly (readonly string[])[];
  /** Per-unit breakdown sorted by `estimatedCost DESC, unitId ASC`. */
  readonly units: readonly UnitDagCriticalPathUnitEstimate[];
}

export interface UnitPriorityInfo {
  readonly unitId: string;
  readonly mode: UnitExecutionMode;
  readonly unitEstimatedLines: number;
  readonly unitSerializedCost: number;
  readonly unitSerialSteps: number;
  readonly downstreamTransitiveLines: number;
  readonly downstreamTransitiveTasks: number;
  readonly criticalPathWeight: number;
  readonly remainingSerialSteps: number;
  readonly downstreamUnitCount: number;
}

export interface WorkPriorityKey {
  readonly criticalPathTail: number;
  readonly remainingSerialSteps: number;
  readonly downstreamTransitiveWork: number;
  readonly selfWeight: number;
  readonly workId: string;
}

export interface IntraUnitTaskPriority {
  readonly taskId: string;
  readonly selfWeight: number;
  readonly intraCriticalPathTail: number;
  readonly intraSerialSteps: number;
  readonly intraDownstreamCount: number;
}

export interface Stage3UnitScheduleInfo {
  readonly unitId: string;
  readonly modeDecision: UnitExecutionModeDecision;
  readonly orderedTasks: readonly TaskSpec[];
  readonly unitCriticalPathTail: number;
  readonly unitSerialStepsTail: number;
}

export interface Stage3SchedulePriorities {
  readonly unitPriorities: readonly UnitPriorityInfo[];
  readonly unitsById: ReadonlyMap<string, Stage3UnitScheduleInfo>;
  getStatefulTaskPriority(
    unitId: string,
    taskId: string,
    completedTaskIds?: ReadonlySet<string>,
  ): WorkPriorityKey;
  getWideSpinePriority(unitId: string): WorkPriorityKey;
  getWideLeafPriority(unitId: string, taskId: string): WorkPriorityKey;
  getWideIntegratePriority(unitId: string): WorkPriorityKey;
  getUnitGatePriority(unitId: string, suffix?: string): WorkPriorityKey;
}

export interface UnitDagSchedulerOptions {
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  /** Units already certified or provisional on resume (skipped cleanly). */
  readonly preCompletedUnitIds?: ReadonlySet<string>;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  /** Optional precomputed Stage 3 schedule priorities to avoid recomputing unit priorities. */
  readonly schedulePriorities?: Stage3SchedulePriorities;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const TASK_BASE_OVERHEAD_LINES = 400;
const DIFFICULTY_WEIGHT_MULTIPLIER: Readonly<Record<TaskSpec['difficulty'], number>> = {
  low: 0.85,
  medium: 1.0,
  high: 1.35,
};
const WIDE_UNIT_SPINE_WEIGHT = TASK_BASE_OVERHEAD_LINES + 200;
const WIDE_UNIT_INTEGRATE_WEIGHT = TASK_BASE_OVERHEAD_LINES + 150;
const ZERO_SPINE_INTEGRATE_WEIGHT = 200;

/**
 * Duration-weight proxy (in line-equivalents) for a single Stage 3 task.
 *
 * Includes a fixed base overhead (`400`) capturing per-task LLM, build/test,
 * and audit latency so a multi-step serialized chain of small tasks outweighs
 * a single medium standalone leaf.
 */
export function computeTaskDurationWeight(
  task: Pick<TaskSpec, 'estimatedLines' | 'difficulty'>,
): number {
  return Math.round(
    TASK_BASE_OVERHEAD_LINES
      + DIFFICULTY_WEIGHT_MULTIPLIER[task.difficulty] * Math.max(1, task.estimatedLines),
  );
}

/**
 * Strict total ordering over Stage 3 work items (negative means `a` has higher
 * scheduling priority than `b`):
 * 1. `criticalPathTail` DESC (most serialized remaining path to global completion)
 * 2. `remainingSerialSteps` DESC (deepest remaining serial hop count)
 * 3. `downstreamTransitiveWork` DESC (unblocks most downstream tasks/units)
 * 4. `selfWeight` DESC (LPT: launch heavier/slower task first to prevent stragglers)
 * 5. `workId` ASC (deterministic tie-break)
 */
export function compareWorkPriority(a: WorkPriorityKey, b: WorkPriorityKey): number {
  return (
    (b.criticalPathTail - a.criticalPathTail)
    || (b.remainingSerialSteps - a.remainingSerialSteps)
    || (b.downstreamTransitiveWork - a.downstreamTransitiveWork)
    || (b.selfWeight - a.selfWeight)
    || cmp(a.workId, b.workId)
  );
}

/**
 * Reverse-topological critical-path DP over a unit's intra-unit task DAG.
 */
export function computeIntraUnitTaskPriorities(
  unitTasks: readonly TaskSpec[],
): Map<string, IntraUnitTaskPriority> {
  const result = new Map<string, IntraUnitTaskPriority>();
  if (unitTasks.length === 0) return result;

  const byId = new Map(unitTasks.map((t) => [t.id, t]));
  const deps = new Map<string, readonly string[]>();
  const succs = new Map<string, string[]>(unitTasks.map((t) => [t.id, []]));

  for (const t of unitTasks) {
    const intraDeps = [...new Set(t.dependsOn)].filter((d) => byId.has(d)).sort(cmp);
    deps.set(t.id, intraDeps);
    for (const d of intraDeps) {
      succs.get(d)!.push(t.id);
    }
  }

  const topo = topologicalOrderOrThrow(unitTasks.map((t) => t.id), deps, 'Intra-unit task DAG');
  const descendantsByTask = new Map<string, Set<string>>();

  for (let i = topo.length - 1; i >= 0; i--) {
    const id = topo[i]!;
    const selfWeight = computeTaskDurationWeight(byId.get(id)!);
    let maxSuccTail = 0;
    let maxSuccSteps = 0;
    const descendants = new Set<string>();

    for (const succId of succs.get(id) ?? []) {
      const sp = result.get(succId)!;
      if (sp.intraCriticalPathTail > maxSuccTail) maxSuccTail = sp.intraCriticalPathTail;
      if (sp.intraSerialSteps > maxSuccSteps) maxSuccSteps = sp.intraSerialSteps;
      descendants.add(succId);
      for (const d of descendantsByTask.get(succId) ?? []) {
        descendants.add(d);
      }
    }

    descendantsByTask.set(id, descendants);
    result.set(id, {
      taskId: id,
      selfWeight,
      intraCriticalPathTail: selfWeight + maxSuccTail,
      intraSerialSteps: 1 + maxSuccSteps,
      intraDownstreamCount: descendants.size,
    });
  }

  return result;
}

function orderUnitTasksWithPriorities(
  unitTasks: readonly TaskSpec[],
  intra: ReadonlyMap<string, IntraUnitTaskPriority>,
): TaskSpec[] {
  if (unitTasks.length <= 1) return [...unitTasks];

  const byId = new Map(unitTasks.map((t) => [t.id, t]));
  const inDegree = new Map<string, number>(unitTasks.map((t) => [t.id, 0]));
  const succs = new Map<string, string[]>(unitTasks.map((t) => [t.id, []]));

  for (const t of unitTasks) {
    const intraDeps = [...new Set(t.dependsOn)].filter((d) => byId.has(d));
    inDegree.set(t.id, intraDeps.length);
    for (const d of intraDeps) {
      succs.get(d)!.push(t.id);
    }
  }

  const cmpTaskId = (aId: string, bId: string): number => {
    const a = intra.get(aId)!;
    const b = intra.get(bId)!;
    return (
      (b.intraCriticalPathTail - a.intraCriticalPathTail)
      || (b.intraSerialSteps - a.intraSerialSteps)
      || (b.intraDownstreamCount - a.intraDownstreamCount)
      || (b.selfWeight - a.selfWeight)
      || cmp(aId, bId)
    );
  };

  const ready = unitTasks
    .filter((t) => (inDegree.get(t.id) ?? 0) === 0)
    .map((t) => t.id)
    .sort(cmpTaskId);

  const ordered: TaskSpec[] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    ordered.push(byId.get(cur)!);
    for (const next of succs.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        ready.sort(cmpTaskId);
      }
    }
  }
  return ordered;
}

/**
 * Priority-ordered Kahn's topological sort of intra-unit tasks, always picking
 * the ready task with highest `intraCriticalPathTail DESC, intraSerialSteps DESC,
 * intraDownstreamCount DESC, selfWeight DESC, id ASC`.
 */
export function orderUnitTasksByCriticalPath(unitTasks: readonly TaskSpec[]): TaskSpec[] {
  if (unitTasks.length <= 1) return [...unitTasks];
  return orderUnitTasksWithPriorities(unitTasks, computeIntraUnitTaskPriorities(unitTasks));
}

/** Kahn's topological sort with upfront cycle & unknown-dependency validation. */
export function topologicalOrderOrThrow(
  nodeIds: readonly string[],
  depsByNode: ReadonlyMap<string, readonly string[]>,
  label: string,
): string[] {
  const inDegree = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  const dependents = new Map<string, string[]>(nodeIds.map((id) => [id, []]));
  const nodeSet = new Set(nodeIds);

  for (const id of nodeIds) {
    for (const dep of depsByNode.get(id) ?? []) {
      if (!nodeSet.has(dep)) throw new Error(`${label}: node "${id}" depends on unknown node "${dep}"`);
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }

  const ready = nodeIds.filter((id) => inDegree.get(id) === 0).sort(cmp);
  const order: string[] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    order.push(cur);
    for (const next of dependents.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        ready.sort(cmp);
      }
    }
  }

  if (order.length !== nodeIds.length) {
    const cycleNodes = nodeIds.filter((id) => (inDegree.get(id) ?? 0) > 0).sort(cmp);
    throw new FlowCycleError(`${label} contains a dependency cycle involving: ${cycleNodes.join(', ')}`);
  }
  return order;
}

/**
 * Compute effective parallel width, max concurrent tasks, critical path length,
 * and normalized critical-path serialization ratio for a task DAG.
 *
 * - `effectiveParallelWidth = totalTasks / criticalPathLength`
 * - `serializationRatio = totalTasks <= 1 ? 0 : (criticalPathLength - 1) / (totalTasks - 1)`
 *   ranging cleanly from `0` (fully parallel, `criticalPathLength === 1`) to `1`
 *   (fully serial chain, `criticalPathLength === totalTasks`).
 */
export function computeEffectiveParallelWidth(tasks: readonly Pick<TaskSpec, 'id' | 'dependsOn'>[]): ParallelWidthReport {
  const totalTasks = tasks.length;
  if (totalTasks === 0) {
    return {
      totalTasks: 0,
      maxConcurrentTasks: 0,
      criticalPathLength: 0,
      effectiveParallelWidth: 0,
      serializationRatio: 0,
    };
  }

  const depsByTask = new Map<string, readonly string[]>();
  for (const task of tasks) {
    depsByTask.set(task.id, [...new Set(task.dependsOn)].sort(cmp));
  }

  const topo = topologicalOrderOrThrow(tasks.map((t) => t.id), depsByTask, 'Task DAG');
  const levelByTask = new Map<string, number>();
  const countByLevel = new Map<number, number>();
  let maxLevel = 0;

  for (const id of topo) {
    let level = 0;
    for (const dep of depsByTask.get(id) ?? []) level = Math.max(level, (levelByTask.get(dep) ?? 0) + 1);
    levelByTask.set(id, level);
    countByLevel.set(level, (countByLevel.get(level) ?? 0) + 1);
    if (level > maxLevel) maxLevel = level;
  }

  const criticalPathLength = maxLevel + 1;
  const maxConcurrentTasks = Math.max(...countByLevel.values());
  const rawWidth = totalTasks / criticalPathLength;
  const effectiveParallelWidth = Math.round(rawWidth * 1000) / 1000;
  const rawSer = totalTasks <= 1 ? 0 : (criticalPathLength - 1) / (totalTasks - 1);
  const serializationRatio = Math.min(1, Math.max(0, Math.round(rawSer * 1000) / 1000));

  return { totalTasks, maxConcurrentTasks, criticalPathLength, effectiveParallelWidth, serializationRatio };
}

/**
 * Classify a unit into `'stateful-unit-branch'` (default) vs `'wide-unit'`
 * (JIT spine + parallel leaf sub-branches + final integration pass).
 *
 * Wide-unit mode is automatically selected ONLY when the unit has genuine
 * intra-unit parallelism (`maxParallelWidth >= minParallelWidth` AND
 * `totalEstimatedLines >= minEstimatedLines`).
 */
export function classifyUnitExecutionMode(
  unitTasks: readonly UnitExecutionTask[],
  thresholds: WideUnitModeThresholds = {},
): UnitExecutionModeDecision {
  const minParallelWidth = thresholds.minParallelWidth ?? 3;
  const minEstimatedLines = thresholds.minEstimatedLines ?? 10_000;
  const zeroSpineMinLines = thresholds.zeroSpineMinEstimatedLines ?? 3_000;
  const unitTaskIds = new Set(unitTasks.map((t) => t.id));
  const intraUnitTasks = unitTasks.map((t) => ({
    ...t,
    dependsOn: t.dependsOn.filter((d) => unitTaskIds.has(d)),
  }));
  const width = computeEffectiveParallelWidth(intraUnitTasks);
  const totalEstimatedLines = unitTasks.reduce((sum, t) => sum + (t.estimatedLines ?? 0), 0);

  const rootCount = intraUnitTasks.filter((t) => t.dependsOn.length === 0).length;
  const intraEdgeCount = intraUnitTasks.reduce((sum, t) => sum + t.dependsOn.length, 0);
  const ownedByTask: Array<{ readonly taskIdx: number; readonly path: string }> = [];
  let hasDisjointOwnedPaths = unitTasks.length > 0;
  for (let i = 0; i < unitTasks.length; i++) {
    const t = unitTasks[i]!;
    if (!t.ownedPaths?.length) {
      hasDisjointOwnedPaths = false;
      break;
    }
    for (const p of t.ownedPaths) {
      const normP = posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
      if (!normP || normP === '.') {
        hasDisjointOwnedPaths = false;
        break;
      }
      ownedByTask.push({ taskIdx: i, path: normP });
    }
    if (!hasDisjointOwnedPaths) break;
  }
  if (hasDisjointOwnedPaths) {
    for (let i = 0; i < ownedByTask.length && hasDisjointOwnedPaths; i++) {
      const a = ownedByTask[i]!;
      for (let j = i + 1; j < ownedByTask.length; j++) {
        const b = ownedByTask[j]!;
        if (a.taskIdx === b.taskIdx) continue;
        if (
          a.path === b.path
          || a.path.startsWith(`${b.path}/`)
          || b.path.startsWith(`${a.path}/`)
        ) {
          hasDisjointOwnedPaths = false;
          break;
        }
      }
    }
  }

  // Full wide-unit (Step A JIT spine + Step B parallel leaves + Step C integration):
  // require both width/size thresholds AND that Step A + Step C (+2) does not regress
  // critical-path step count vs running serially (`2 + criticalPathLength <= taskCount`).
  const qualifiesFullWide =
    width.maxConcurrentTasks >= minParallelWidth
    && totalEstimatedLines >= minEstimatedLines
    && (2 + width.criticalPathLength <= unitTasks.length);

  // Zero-Spine Parallel Leaf Mode: mid-sized units (`>= 3k LOC` below full wide threshold)
  // with >= 3 independent disjoint roots can run Step B leaves in parallel directly without
  // paying Step A LLM overhead (and only run Step C LLM if deterministic wiring/build fails).
  const qualifiesZeroSpine =
    !qualifiesFullWide
    && minEstimatedLines >= zeroSpineMinLines
    && unitTasks.length >= 3
    && rootCount >= minParallelWidth
    && width.criticalPathLength < unitTasks.length
    && totalEstimatedLines >= zeroSpineMinLines
    && hasDisjointOwnedPaths
    && intraEdgeCount <= Math.floor(unitTasks.length / 2);

  const mode: UnitExecutionMode =
    qualifiesFullWide || qualifiesZeroSpine ? 'wide-unit' : 'stateful-unit-branch';

  return {
    mode,
    maxParallelWidth: width.maxConcurrentTasks,
    totalEstimatedLines,
    taskCount: unitTasks.length,
    ...(qualifiesZeroSpine ? { zeroSpine: true } : {}),
  };
}

/** Pure projection shared by the scheduler and graph; explicit lifecycle rows identify already-selected wide units. */
export function projectUnitExecutionModes(
  tasks: readonly UnitExecutionTask[],
  unitIds: readonly string[],
  thresholds: WideUnitModeThresholds = {},
): ReadonlyMap<string, UnitExecutionModeDecision> {
  const byUnit = new Map<string, UnitExecutionTask[]>(unitIds.map((id) => [id, []]));
  const explicitWide = new Set<string>();
  for (const task of tasks) {
    if (task.id.startsWith('spine:') || task.id.startsWith('integrate:')) {
      explicitWide.add(task.unitId);
      continue;
    }
    const list = byUnit.get(task.unitId);
    if (list) list.push(task);
    else byUnit.set(task.unitId, [task]);
  }
  return new Map([...byUnit].map(([id, leaves]) => {
    let decision: UnitExecutionModeDecision;
    try {
      decision = classifyUnitExecutionMode(leaves, thresholds);
    } catch (error) {
      if (!(error instanceof FlowCycleError)) throw error;
      decision = { mode: 'stateful-unit-branch', maxParallelWidth: 0,
        totalEstimatedLines: leaves.reduce((sum, t) => sum + (t.estimatedLines ?? 0), 0), taskCount: leaves.length };
    }
    return [id, explicitWide.has(id) && decision.mode !== 'wide-unit'
      ? { ...decision, mode: 'wide-unit' as const } : decision];
  }));
}

const MAX_ENUMERATED_CRITICAL_PATHS = 16;

/**
 * Compute an execution-aware unit-DAG critical-path projection for a frozen plan.
 *
 * IMPORTANT: Each unit's `estimatedCost` is a deterministic **execution-aware
 * unit-cost lower-bound proxy** (in task-step equivalents), NOT an elapsed
 * wall-clock time prediction:
 * - `stateful-unit-branch`: `taskCount` (tasks execute serially on the unit branch)
 * - `wide-unit`: `2 + Math.max(intraUnitCriticalPathLength, Math.ceil(taskCount / Math.max(1, concurrency)))`
 *   (the `+2` accounts for Step A JIT spine and Step C final integration pass)
 *
 * Handles tied longest paths via exact `BigInt` forward/backward critical-DAG
 * path counting so `onAllCriticalPaths` is true ONLY for units lying on EVERY
 * tied longest path.
 */
export function estimateUnitDagCriticalPath(
  plan: FrozenPlan,
  concurrency: number,
  wideUnitThresholds: WideUnitModeThresholds = {},
): UnitDagCriticalPathReport {
  if (plan.units.length === 0) {
    return {
      totalEstimatedCost: 0,
      totalEstimatedLines: 0,
      totalTasks: 0,
      unitsOnAllCriticalPaths: [],
      criticalPaths: [],
      units: [],
    };
  }

  const effectiveConcurrency = Math.max(1, Math.floor(concurrency));
  const unitIds = plan.units.map((u) => u.id);
  const unitDeps = new Map<string, readonly string[]>(
    plan.units.map((u) => [u.id, [...new Set(u.dependsOn)].sort(cmp)]),
  );
  const topo = topologicalOrderOrThrow(unitIds, unitDeps, 'Unit DAG');

  const tasksByUnit = new Map<string, TaskSpec[]>(unitIds.map((id) => [id, []]));
  for (const task of plan.tasks) {
    const list = tasksByUnit.get(task.unitId);
    if (list) list.push(task);
  }

  const unitChildren = new Map<string, string[]>(unitIds.map((id) => [id, []]));
  for (const id of topo) {
    for (const dep of unitDeps.get(id) ?? []) {
      unitChildren.get(dep)!.push(id);
    }
  }
  for (const children of unitChildren.values()) {
    children.sort(cmp);
  }

  interface UnitMetrics {
    readonly unitId: string;
    readonly mode: UnitExecutionMode;
    readonly estimatedCost: number;
    readonly estimatedLines: number;
    readonly taskCount: number;
    readonly intraUnitCriticalPathLength: number;
    readonly maxParallelWidth: number;
  }

  const metricsByUnit = new Map<string, UnitMetrics>();
  let totalEstimatedLines = 0;
  let totalTasks = 0;

  for (const unit of plan.units) {
    const unitTasks = tasksByUnit.get(unit.id) ?? [];
    const unitTaskIds = new Set(unitTasks.map((t) => t.id));
    const intraUnitTasks: TaskSpec[] = unitTasks.map((t) => ({
      ...t,
      dependsOn: t.dependsOn.filter((d) => unitTaskIds.has(d)),
    }));
    const width = computeEffectiveParallelWidth(intraUnitTasks);
    const modeDecision = classifyUnitExecutionMode(unitTasks, wideUnitThresholds);
    const estimatedCost =
      modeDecision.mode === 'wide-unit'
        ? (modeDecision.zeroSpine ? 0 : 2)
          + Math.max(width.criticalPathLength, Math.ceil(unitTasks.length / effectiveConcurrency))
        : unitTasks.length;

    metricsByUnit.set(unit.id, {
      unitId: unit.id,
      mode: modeDecision.mode,
      estimatedCost,
      estimatedLines: modeDecision.totalEstimatedLines,
      taskCount: unitTasks.length,
      intraUnitCriticalPathLength: width.criticalPathLength,
      maxParallelWidth: modeDecision.maxParallelWidth,
    });
    totalEstimatedLines += modeDecision.totalEstimatedLines;
    totalTasks += unitTasks.length;
  }

  // Forward topological DP: longest path ending at u (inclusive of cost(u))
  const dIn = new Map<string, number>();
  let totalEstimatedCost = 0;
  for (const id of topo) {
    const cost = metricsByUnit.get(id)!.estimatedCost;
    let bestPred = 0;
    for (const dep of unitDeps.get(id) ?? []) {
      const cand = dIn.get(dep) ?? 0;
      if (cand > bestPred) bestPred = cand;
    }
    const val = cost + bestPred;
    dIn.set(id, val);
    if (val > totalEstimatedCost) totalEstimatedCost = val;
  }

  // Backward topological DP: longest path starting at u (inclusive of cost(u))
  const dOut = new Map<string, number>();
  for (let i = topo.length - 1; i >= 0; i--) {
    const id = topo[i]!;
    const cost = metricsByUnit.get(id)!.estimatedCost;
    let bestSucc = 0;
    for (const child of unitChildren.get(id) ?? []) {
      const cand = dOut.get(child) ?? 0;
      if (cand > bestSucc) bestSucc = cand;
    }
    dOut.set(id, cost + bestSucc);
  }

  // Critical-path DAG: tight nodes and tight edges
  const tightNodes = new Set<string>();
  for (const id of topo) {
    const cost = metricsByUnit.get(id)!.estimatedCost;
    if ((dIn.get(id) ?? 0) + (dOut.get(id) ?? 0) - cost === totalEstimatedCost) {
      tightNodes.add(id);
    }
  }

  const tightPreds = new Map<string, string[]>(topo.map((id) => [id, []]));
  const tightSuccs = new Map<string, string[]>(topo.map((id) => [id, []]));
  for (const id of topo) {
    if (!tightNodes.has(id)) continue;
    for (const dep of unitDeps.get(id) ?? []) {
      if (!tightNodes.has(dep)) continue;
      if ((dIn.get(dep) ?? 0) + (dOut.get(id) ?? 0) === totalEstimatedCost) {
        tightPreds.get(id)!.push(dep);
        tightSuccs.get(dep)!.push(id);
      }
    }
  }

  // Exact BigInt path counting over the critical-path DAG (roots = DAG in-degree 0, leaves = DAG out-degree 0)
  const waysFromSource = new Map<string, bigint>();
  for (const id of topo) {
    if (!tightNodes.has(id)) {
      waysFromSource.set(id, 0n);
      continue;
    }
    const deps = unitDeps.get(id) ?? [];
    if (deps.length === 0) {
      waysFromSource.set(id, 1n);
    } else {
      let sum = 0n;
      for (const p of tightPreds.get(id) ?? []) {
        sum += waysFromSource.get(p) ?? 0n;
      }
      waysFromSource.set(id, sum);
    }
  }

  const waysToSink = new Map<string, bigint>();
  for (let i = topo.length - 1; i >= 0; i--) {
    const id = topo[i]!;
    if (!tightNodes.has(id)) {
      waysToSink.set(id, 0n);
      continue;
    }
    const children = unitChildren.get(id) ?? [];
    if (children.length === 0) {
      waysToSink.set(id, 1n);
    } else {
      let sum = 0n;
      for (const c of tightSuccs.get(id) ?? []) {
        sum += waysToSink.get(c) ?? 0n;
      }
      waysToSink.set(id, sum);
    }
  }

  let totalCriticalPathWays = 0n;
  const tightRoots: string[] = [];
  for (const id of topo) {
    if ((unitDeps.get(id)?.length ?? 0) === 0 && tightNodes.has(id)) {
      tightRoots.push(id);
      totalCriticalPathWays += waysToSink.get(id) ?? 0n;
    }
  }
  tightRoots.sort(cmp);

  const onAllSet = new Set<string>();
  if (totalCriticalPathWays > 0n) {
    for (const id of tightNodes) {
      const through = (waysFromSource.get(id) ?? 0n) * (waysToSink.get(id) ?? 0n);
      if (through === totalCriticalPathWays) {
        onAllSet.add(id);
      }
    }
  }

  // Deterministic capped enumeration of tied longest paths for diagnostics/inspection
  const criticalPaths: string[][] = [];
  const stack: string[] = [];
  const dfsEnum = (nodeId: string): void => {
    if (criticalPaths.length >= MAX_ENUMERATED_CRITICAL_PATHS) return;
    stack.push(nodeId);
    const children = unitChildren.get(nodeId) ?? [];
    if (children.length === 0) {
      criticalPaths.push([...stack]);
    } else {
      const nexts = [...(tightSuccs.get(nodeId) ?? [])].sort(cmp);
      for (const nxt of nexts) {
        dfsEnum(nxt);
        if (criticalPaths.length >= MAX_ENUMERATED_CRITICAL_PATHS) break;
      }
    }
    stack.pop();
  };
  for (const root of tightRoots) {
    dfsEnum(root);
    if (criticalPaths.length >= MAX_ENUMERATED_CRITICAL_PATHS) break;
  }

  const units: UnitDagCriticalPathUnitEstimate[] = topo
    .map((id) => {
      const m = metricsByUnit.get(id)!;
      return {
        unitId: m.unitId,
        mode: m.mode,
        estimatedCost: m.estimatedCost,
        estimatedLines: m.estimatedLines,
        taskCount: m.taskCount,
        intraUnitCriticalPathLength: m.intraUnitCriticalPathLength,
        maxParallelWidth: m.maxParallelWidth,
        onAllCriticalPaths: onAllSet.has(id),
        cpShare: totalEstimatedCost > 0 ? m.estimatedCost / totalEstimatedCost : 0,
        lineShare: totalEstimatedLines > 0 ? m.estimatedLines / totalEstimatedLines : 0,
      };
    })
    .sort((a, b) => (b.estimatedCost - a.estimatedCost) || cmp(a.unitId, b.unitId));

  return {
    totalEstimatedCost,
    totalEstimatedLines,
    totalTasks,
    unitsOnAllCriticalPaths: [...onAllSet].sort(cmp),
    criticalPaths,
    units,
  };
}

/**
 * Precompute execution-aware Stage 3 unit and task critical-path priorities
 * and provide exact remaining-serialized-tail `WorkPriorityKey` constructors
 * for every Stage 3 work item (stateful task, wide Step A spine, wide Step B
 * leaf, wide Step C integration, and Unit Gate).
 */
export function computeStage3SchedulePriorities(
  plan: FrozenPlan,
  wideUnitThresholds?: WideUnitModeThresholds,
  unitModeOverrides?: ReadonlyMap<string, UnitExecutionMode>,
): Stage3SchedulePriorities {
  const unitIds = plan.units.map((u) => u.id);
  const unitDeps = new Map<string, readonly string[]>(
    plan.units.map((u) => [u.id, [...new Set(u.dependsOn)].sort(cmp)]),
  );
  const unitTopo = topologicalOrderOrThrow(unitIds, unitDeps, 'Unit DAG');

  const tasksByUnit = new Map<string, TaskSpec[]>(unitIds.map((id) => [id, []]));
  for (const task of plan.tasks) {
    tasksByUnit.get(task.unitId)?.push(task);
  }

  const unitChildren = new Map<string, string[]>(unitIds.map((id) => [id, []]));
  for (const id of unitTopo) {
    for (const dep of unitDeps.get(id) ?? []) {
      unitChildren.get(dep)!.push(id);
    }
  }

  interface InternalUnitSchedule {
    readonly unitId: string;
    readonly modeDecision: UnitExecutionModeDecision;
    readonly zeroSpine: boolean;
    readonly orderedTasks: readonly TaskSpec[];
    readonly intraTaskPriorities: ReadonlyMap<string, IntraUnitTaskPriority>;
    readonly statefulIndexByTaskId: ReadonlyMap<string, number>;
    readonly statefulSuffixWeight: readonly number[];
    readonly maxIntraTail: number;
    readonly maxIntraSteps: number;
    readonly wideSpineWeight: number;
    readonly wideIntegrateWeight: number;
    readonly gateWeight: number;
    readonly unitSerializedCost: number;
    readonly unitSerialSteps: number;
    downstreamUnitTail: number;
    downstreamUnitSerialSteps: number;
    downstreamTransitiveTasks: number;
    downstreamTransitiveLines: number;
    downstreamUnitCount: number;
    unitCriticalPathTail: number;
    unitSerialStepsTail: number;
  }

  const internalByUnit = new Map<string, InternalUnitSchedule>();
  for (const unit of plan.units) {
    const rawTasks = tasksByUnit.get(unit.id) ?? [];
    const intraTaskPriorities = computeIntraUnitTaskPriorities(rawTasks);
    const orderedTasks = orderUnitTasksWithPriorities(rawTasks, intraTaskPriorities);
    const rawModeDecision = classifyUnitExecutionMode(orderedTasks, wideUnitThresholds);
    const overrideMode = unitModeOverrides?.get(unit.id);
    const effectiveMode: UnitExecutionMode = overrideMode ?? rawModeDecision.mode;
    const zeroSpine =
      effectiveMode === 'wide-unit'
      && rawModeDecision.mode === 'wide-unit'
      && rawModeDecision.zeroSpine === true;
    const modeDecision: UnitExecutionModeDecision =
      overrideMode && overrideMode !== rawModeDecision.mode
        ? {
            mode: effectiveMode,
            maxParallelWidth: rawModeDecision.maxParallelWidth,
            totalEstimatedLines: rawModeDecision.totalEstimatedLines,
            taskCount: rawModeDecision.taskCount,
          }
        : rawModeDecision;
    const wideSpineWeight = zeroSpine ? 0 : WIDE_UNIT_SPINE_WEIGHT;
    const wideIntegrateWeight = zeroSpine ? ZERO_SPINE_INTEGRATE_WEIGHT : WIDE_UNIT_INTEGRATE_WEIGHT;
    const gateWeight = TASK_BASE_OVERHEAD_LINES + Math.round(0.15 * modeDecision.totalEstimatedLines);

    const statefulIndexByTaskId = new Map<string, number>();
    const statefulSuffixWeight = new Array<number>(orderedTasks.length + 1).fill(0);
    let maxIntraTail = 0;
    let maxIntraSteps = 0;
    for (let i = orderedTasks.length - 1; i >= 0; i--) {
      const t = orderedTasks[i]!;
      const ip = intraTaskPriorities.get(t.id)!;
      statefulIndexByTaskId.set(t.id, i);
      statefulSuffixWeight[i] = ip.selfWeight + statefulSuffixWeight[i + 1]!;
      if (ip.intraCriticalPathTail > maxIntraTail) maxIntraTail = ip.intraCriticalPathTail;
      if (ip.intraSerialSteps > maxIntraSteps) maxIntraSteps = ip.intraSerialSteps;
    }

    let unitSerializedCost: number;
    let unitSerialSteps: number;
    if (effectiveMode === 'stateful-unit-branch') {
      unitSerializedCost = statefulSuffixWeight[0]! + gateWeight;
      unitSerialSteps = orderedTasks.length + 1;
    } else {
      unitSerializedCost = wideSpineWeight + maxIntraTail + wideIntegrateWeight + gateWeight;
      unitSerialSteps = (zeroSpine ? 0 : 1) + maxIntraSteps + 1 + 1;
    }

    internalByUnit.set(unit.id, {
      unitId: unit.id,
      modeDecision,
      zeroSpine,
      orderedTasks,
      intraTaskPriorities,
      statefulIndexByTaskId,
      statefulSuffixWeight,
      maxIntraTail,
      maxIntraSteps,
      wideSpineWeight,
      wideIntegrateWeight,
      gateWeight,
      unitSerializedCost,
      unitSerialSteps,
      downstreamUnitTail: 0,
      downstreamUnitSerialSteps: 0,
      downstreamTransitiveTasks: 0,
      downstreamTransitiveLines: 0,
      downstreamUnitCount: 0,
      unitCriticalPathTail: unitSerializedCost,
      unitSerialStepsTail: unitSerialSteps,
    });
  }

  const downstreamUnitsByUnit = new Map<string, Set<string>>();
  const unitsById = new Map<string, Stage3UnitScheduleInfo>();

  for (let i = unitTopo.length - 1; i >= 0; i--) {
    const id = unitTopo[i]!;
    const u = internalByUnit.get(id)!;
    const reach = new Set<string>();
    let downstreamUnitTail = 0;
    let downstreamUnitSerialSteps = 0;

    for (const childId of unitChildren.get(id) ?? []) {
      const child = internalByUnit.get(childId)!;
      reach.add(childId);
      for (const desc of downstreamUnitsByUnit.get(childId) ?? []) {
        reach.add(desc);
      }
      if (child.unitCriticalPathTail > downstreamUnitTail) {
        downstreamUnitTail = child.unitCriticalPathTail;
      }
      if (child.unitSerialStepsTail > downstreamUnitSerialSteps) {
        downstreamUnitSerialSteps = child.unitSerialStepsTail;
      }
    }

    downstreamUnitsByUnit.set(id, reach);
    let downstreamTransitiveTasks = 0;
    let downstreamTransitiveLines = 0;
    for (const descId of reach) {
      const desc = internalByUnit.get(descId)!;
      downstreamTransitiveTasks += desc.orderedTasks.length;
      downstreamTransitiveLines += desc.modeDecision.totalEstimatedLines;
    }

    u.downstreamUnitTail = downstreamUnitTail;
    u.downstreamUnitSerialSteps = downstreamUnitSerialSteps;
    u.downstreamTransitiveTasks = downstreamTransitiveTasks;
    u.downstreamTransitiveLines = downstreamTransitiveLines;
    u.downstreamUnitCount = reach.size;
    u.unitCriticalPathTail = u.unitSerializedCost + downstreamUnitTail;
    u.unitSerialStepsTail = u.unitSerialSteps + downstreamUnitSerialSteps;

    unitsById.set(id, {
      unitId: id,
      modeDecision: u.modeDecision,
      orderedTasks: u.orderedTasks,
      unitCriticalPathTail: u.unitCriticalPathTail,
      unitSerialStepsTail: u.unitSerialStepsTail,
    });
  }

  const unitPriorities: UnitPriorityInfo[] = plan.units
    .map((unit) => {
      const u = internalByUnit.get(unit.id)!;
      return {
        unitId: unit.id,
        mode: u.modeDecision.mode,
        unitEstimatedLines: u.modeDecision.totalEstimatedLines,
        unitSerializedCost: u.unitSerializedCost,
        unitSerialSteps: u.unitSerialSteps,
        downstreamTransitiveLines: u.downstreamTransitiveLines,
        downstreamTransitiveTasks: u.downstreamTransitiveTasks,
        criticalPathWeight: u.unitCriticalPathTail,
        remainingSerialSteps: u.unitSerialStepsTail,
        downstreamUnitCount: u.downstreamUnitCount,
      };
    })
    .sort(
      (a, b) =>
        (b.criticalPathWeight - a.criticalPathWeight)
        || (b.remainingSerialSteps - a.remainingSerialSteps)
        || (b.downstreamTransitiveTasks - a.downstreamTransitiveTasks)
        || (b.downstreamTransitiveLines - a.downstreamTransitiveLines)
        || (b.downstreamUnitCount - a.downstreamUnitCount)
        || (b.unitSerializedCost - a.unitSerializedCost)
        || cmp(a.unitId, b.unitId),
    );

  const requireUnit = (unitId: string): InternalUnitSchedule => {
    const u = internalByUnit.get(unitId);
    if (!u) {
      throw new Error(`Unknown unit "${unitId}" in Stage 3 schedule priorities`);
    }
    return u;
  };

  const getUnitGatePriority = (unitId: string, suffix?: string): WorkPriorityKey => {
    const u = requireUnit(unitId);
    return {
      criticalPathTail: u.gateWeight + u.downstreamUnitTail,
      remainingSerialSteps: 1 + u.downstreamUnitSerialSteps,
      downstreamTransitiveWork: u.downstreamTransitiveTasks,
      selfWeight: u.gateWeight,
      workId: suffix ? `gate:${unitId}:${suffix}` : `gate:${unitId}`,
    };
  };

  const getStatefulTaskPriority = (
    unitId: string,
    taskId: string,
    completedTaskIds?: ReadonlySet<string>,
  ): WorkPriorityKey => {
    const u = requireUnit(unitId);
    const idx = u.statefulIndexByTaskId.get(taskId);
    if (idx === undefined) {
      return getUnitGatePriority(unitId, `task:${taskId}`);
    }
    const selfWeight = u.intraTaskPriorities.get(taskId)!.selfWeight;
    let remainingTasksWeight: number;
    let remainingTaskCount: number;
    if (!completedTaskIds || completedTaskIds.size === 0) {
      remainingTasksWeight = u.statefulSuffixWeight[idx]!;
      remainingTaskCount = u.orderedTasks.length - idx;
    } else {
      remainingTasksWeight = selfWeight;
      remainingTaskCount = 1;
      for (let j = idx + 1; j < u.orderedTasks.length; j++) {
        const t = u.orderedTasks[j]!;
        if (completedTaskIds.has(t.id)) continue;
        remainingTasksWeight += u.intraTaskPriorities.get(t.id)!.selfWeight;
        remainingTaskCount += 1;
      }
    }
    return {
      criticalPathTail: remainingTasksWeight + u.gateWeight + u.downstreamUnitTail,
      remainingSerialSteps: remainingTaskCount + 1 + u.downstreamUnitSerialSteps,
      downstreamTransitiveWork: (remainingTaskCount - 1) + u.downstreamTransitiveTasks,
      selfWeight,
      workId: `task:${unitId}:${taskId}`,
    };
  };

  const getWideSpinePriority = (unitId: string): WorkPriorityKey => {
    const u = requireUnit(unitId);
    return {
      criticalPathTail:
        u.wideSpineWeight + u.maxIntraTail + u.wideIntegrateWeight + u.gateWeight + u.downstreamUnitTail,
      remainingSerialSteps:
        (u.zeroSpine ? 0 : 1) + u.maxIntraSteps + 1 + 1 + u.downstreamUnitSerialSteps,
      downstreamTransitiveWork: u.orderedTasks.length + u.downstreamTransitiveTasks,
      selfWeight: u.wideSpineWeight,
      workId: `spine:${unitId}`,
    };
  };

  const getWideLeafPriority = (unitId: string, taskId: string): WorkPriorityKey => {
    const u = requireUnit(unitId);
    const ip = u.intraTaskPriorities.get(taskId);
    if (!ip) {
      return getUnitGatePriority(unitId, `leaf:${taskId}`);
    }
    return {
      criticalPathTail: ip.intraCriticalPathTail + u.wideIntegrateWeight + u.gateWeight + u.downstreamUnitTail,
      remainingSerialSteps: ip.intraSerialSteps + 1 + 1 + u.downstreamUnitSerialSteps,
      downstreamTransitiveWork: ip.intraDownstreamCount + u.downstreamTransitiveTasks,
      selfWeight: ip.selfWeight,
      workId: `leaf:${unitId}:${taskId}`,
    };
  };

  const getWideIntegratePriority = (unitId: string): WorkPriorityKey => {
    const u = requireUnit(unitId);
    return {
      criticalPathTail: u.wideIntegrateWeight + u.gateWeight + u.downstreamUnitTail,
      remainingSerialSteps: 2 + u.downstreamUnitSerialSteps,
      downstreamTransitiveWork: u.downstreamTransitiveTasks,
      selfWeight: u.wideIntegrateWeight,
      workId: `integrate:${unitId}`,
    };
  };

  return {
    unitPriorities,
    unitsById,
    getStatefulTaskPriority,
    getWideSpinePriority,
    getWideLeafPriority,
    getWideIntegratePriority,
    getUnitGatePriority,
  };
}

/**
 * Compute execution-aware, priority-inversion-free unit priorities derived
 * directly from `computeStage3SchedulePriorities`.
 */
export function computeUnitPriorities(
  plan: FrozenPlan,
  wideUnitThresholds?: WideUnitModeThresholds,
): UnitPriorityInfo[] {
  return [...computeStage3SchedulePriorities(plan, wideUnitThresholds).unitPriorities];
}

function createPriorityPoolAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error('PriorityWorkerPool work item aborted');
  err.name = 'AbortError';
  return err;
}

interface PriorityWaiter {
  readonly priority: WorkPriorityKey;
  readonly grant: () => void;
  readonly abort: () => void;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
}

export interface PriorityWorkerLease {
  /**
   * Transition an already-held slot to `nextPriority` with zero microtask gap
   * when no strictly higher-priority non-aborted waiter is queued. If a
   * strictly higher-priority waiter is waiting, awaits `onBeforeWait`, releases
   * the slot to the highest-priority waiter, and re-enqueues at `nextPriority`.
   */
  yieldTo(
    nextPriority: WorkPriorityKey,
    signal?: AbortSignal,
    onBeforeWait?: () => Promise<void> | void,
  ): Promise<void>;
  /** Idempotently release the held worker slot. */
  release(): void;
}

/**
 * Global priority-ordered work-slot scheduler replacing FIFO `p-limit`.
 *
 * Bounds concurrent Stage 3 work items to `capacity` while always admitting
 * the highest-priority queued item according to `compareWorkPriority`.
 * Aborted waiters are removed immediately without acquiring a slot.
 */
export class PriorityWorkerPool {
  private readonly capacity: number;
  private active = 0;
  private readonly queue: PriorityWaiter[] = [];

  constructor(capacity: number) {
    const normalized = Number.isFinite(capacity) ? Math.floor(capacity) : 1;
    this.capacity = Math.max(1, normalized);
  }

  get activeCount(): number {
    return this.active;
  }

  get capacityCount(): number {
    return this.capacity;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  async acquire(
    priority: WorkPriorityKey,
    signal?: AbortSignal,
    onBeforeWait?: () => Promise<void> | void,
  ): Promise<PriorityWorkerLease> {
    if (signal?.aborted) {
      throw createPriorityPoolAbortError(signal);
    }
    if (this.active >= this.capacity && onBeforeWait) {
      await onBeforeWait();
      if (signal?.aborted) {
        throw createPriorityPoolAbortError(signal);
      }
    }
    await this.waitForSlot(priority, signal);
    if (signal?.aborted) {
      this.releaseSlot();
      throw createPriorityPoolAbortError(signal);
    }

    let released = false;
    let held = true;
    let yielding = false;

    const release = (): void => {
      released = true;
      if (!held) return;
      held = false;
      this.releaseSlot();
    };

    const yieldTo = async (
      nextPriority: WorkPriorityKey,
      yieldSignal?: AbortSignal,
      yieldOnBeforeWait?: () => Promise<void> | void,
    ): Promise<void> => {
      if (released) {
        throw new Error('PriorityWorkerLease has already been released');
      }
      if (!held || yielding) {
        throw new Error('PriorityWorkerLease cannot yield while already yielding or not holding a slot');
      }
      if (yieldSignal?.aborted) {
        release();
        throw createPriorityPoolAbortError(yieldSignal);
      }

      const topWaiter = this.peekBestWaiter();
      if (!topWaiter || compareWorkPriority(nextPriority, topWaiter.priority) <= 0) {
        return;
      }

      yielding = true;
      try {
        if (yieldOnBeforeWait) {
          try {
            await yieldOnBeforeWait();
          } catch (err) {
            release();
            throw err;
          }
        }
        if (released) {
          throw new Error('PriorityWorkerLease has already been released');
        }
        if (yieldSignal?.aborted) {
          release();
          throw createPriorityPoolAbortError(yieldSignal);
        }

        const topAfter = this.peekBestWaiter();
        if (!topAfter || compareWorkPriority(nextPriority, topAfter.priority) <= 0) {
          return;
        }

        held = false;
        this.releaseSlot();
        await this.waitForSlot(nextPriority, yieldSignal);
        if (released) {
          this.releaseSlot();
          throw new Error('PriorityWorkerLease has already been released');
        }
        if (yieldSignal?.aborted) {
          released = true;
          this.releaseSlot();
          throw createPriorityPoolAbortError(yieldSignal);
        }
        held = true;
      } finally {
        yielding = false;
      }
    };

    return { yieldTo, release };
  }

  async run<T>(
    priority: WorkPriorityKey,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const lease = await this.acquire(priority, signal);
    try {
      if (signal?.aborted) {
        throw createPriorityPoolAbortError(signal);
      }
      return await fn();
    } finally {
      lease.release();
    }
  }

  private async waitForSlot(
    priority: WorkPriorityKey,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw createPriorityPoolAbortError(signal);
    }

    if (this.active >= this.capacity) {
      await new Promise<void>((resolve, reject) => {
        const waiter: PriorityWaiter = {
          priority,
          grant: () => {
            if (signal && waiter.onAbort) {
              signal.removeEventListener('abort', waiter.onAbort);
            }
            resolve();
          },
          abort: () => {
            reject(createPriorityPoolAbortError(signal));
          },
          ...(signal ? { signal } : {}),
          ...(signal
            ? {
                onAbort: () => {
                  const idx = this.queue.indexOf(waiter);
                  if (idx >= 0) {
                    this.queue.splice(idx, 1);
                  }
                  waiter.abort();
                },
              }
            : {}),
        };
        this.queue.push(waiter);
        if (signal && waiter.onAbort) {
          signal.addEventListener('abort', waiter.onAbort, { once: true });
        }
      });
      if (signal?.aborted) {
        this.releaseSlot();
        throw createPriorityPoolAbortError(signal);
      }
    } else {
      this.active += 1;
    }
  }

  private peekBestWaiter(): PriorityWaiter | undefined {
    let best: PriorityWaiter | undefined;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const w = this.queue[i]!;
      if (w.signal?.aborted) {
        this.queue.splice(i, 1);
        if (w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
        w.abort();
        continue;
      }
      if (!best || compareWorkPriority(w.priority, best.priority) < 0) {
        best = w;
      }
    }
    return best;
  }

  private releaseSlot(): void {
    while (this.queue.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < this.queue.length; i++) {
        if (compareWorkPriority(this.queue[i]!.priority, this.queue[bestIdx]!.priority) < 0) {
          bestIdx = i;
        }
      }
      const [next] = this.queue.splice(bestIdx, 1);
      if (!next) break;
      if (next.signal?.aborted) {
        if (next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
        next.abort();
        continue;
      }
      next.grant();
      return;
    }
    this.active -= 1;
  }
}

/**
 * Execute compilation units strictly bottom-up in priority-inversion-free
 * critical-path order up to `options.concurrency`.
 *
 * A unit becomes ready ONLY when every prerequisite in `unit.dependsOn` has
 * completed (certified or provisional), eliminating cross-unit speculation and
 * hub starvation.
 */
export async function runUnitDagStage3<TUnitOut>(
  plan: FrozenPlan,
  runUnit: (unit: CompilationUnitSpec, priority: UnitPriorityInfo) => Promise<TUnitOut>,
  options: UnitDagSchedulerOptions,
): Promise<Map<string, TUnitOut>> {
  const priorities =
    options.schedulePriorities?.unitPriorities
    ?? computeUnitPriorities(plan, options.wideUnitThresholds);
  const priorityById = new Map(priorities.map((p) => [p.unitId, p]));
  const priorityRank = new Map(priorities.map((p, idx) => [p.unitId, idx]));
  const unitById = new Map(plan.units.map((u) => [u.id, u]));

  const remainingDeps = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>(plan.units.map((u) => [u.id, []]));
  const preCompleted = options.preCompletedUnitIds ?? new Set<string>();

  for (const unit of plan.units) {
    const pending = new Set<string>();
    for (const dep of unit.dependsOn) {
      if (!unitById.has(dep)) continue;
      dependents.get(dep)!.push(unit.id);
      if (!preCompleted.has(dep)) pending.add(dep);
    }
    remainingDeps.set(unit.id, pending);
  }

  const readyQueue: string[] = plan.units
    .filter((u) => !preCompleted.has(u.id) && (remainingDeps.get(u.id)?.size ?? 0) === 0)
    .map((u) => u.id)
    .sort((a, b) => (priorityRank.get(a) ?? 0) - (priorityRank.get(b) ?? 0));

  const results = new Map<string, TUnitOut>();
  const maxConcurrency = Math.max(1, options.concurrency);
  const active = new Set<Promise<void>>();
  let fatalError: unknown;

  const scheduleNext = (): void => {
    while (!fatalError && !options.signal?.aborted && active.size < maxConcurrency && readyQueue.length > 0) {
      const nextUnitId = readyQueue.shift()!;
      const unit = unitById.get(nextUnitId)!;
      const info = priorityById.get(nextUnitId)!;

      const promise = (async () => {
        try {
          const out = await runUnit(unit, info);
          results.set(unit.id, out);
          for (const childId of dependents.get(unit.id) ?? []) {
            if (preCompleted.has(childId)) continue;
            const deps = remainingDeps.get(childId);
            if (!deps) continue;
            deps.delete(unit.id);
            if (deps.size === 0) {
              readyQueue.push(childId);
              readyQueue.sort((a, b) => (priorityRank.get(a) ?? 0) - (priorityRank.get(b) ?? 0));
            }
          }
        } catch (err) {
          if (fatalError === undefined) fatalError = err;
        }
      })();

      active.add(promise);
      void promise.finally(() => {
        active.delete(promise);
      });
    }
  };

  scheduleNext();
  while (active.size > 0) {
    await Promise.race(active);
    if (!fatalError && !options.signal?.aborted) {
      scheduleNext();
    }
  }

  if (fatalError !== undefined) {
    throw fatalError;
  }
  if (options.signal?.aborted) {
    throw new Error('Stage 3 unit scheduler aborted');
  }
  return results;
}
