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
import {
  FlowExecutionError, FlowRunner, PriorityWorkerPool as CadrePriorityWorkerPool, defineFlow, planDag, step,
  type DagPlan,
  type PriorityWorkerLease as CadrePriorityWorkerLease,
} from '@cadre-dev/framework/flow';
import type { CompilationUnitSpec, FrozenPlan, TaskSpec } from '../spec/index.js';

export interface ParallelWidthReport {
  readonly totalTasks: number;
  readonly maxConcurrentTasks: number;
  /** Structural dependency depth in task nodes, independent of task cost. */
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

function planUnitTasks(unitTasks: readonly TaskSpec[]): DagPlan {
  const ids = new Set(unitTasks.map((task) => task.id));
  return planDag({
    label: 'Intra-unit task DAG',
    nodes: unitTasks.map((task) => ({
      id: task.id,
      dependsOn: task.dependsOn.filter((id) => ids.has(id)),
      weight: computeTaskDurationWeight(task),
    })),
  });
}

function toIntraUnitPriorities(plan: DagPlan): Map<string, IntraUnitTaskPriority> {
  return new Map([...plan.nodes].map(([id, node]) => [id, {
    taskId: id, selfWeight: node.weight, intraCriticalPathTail: node.criticalPathTail,
    intraSerialSteps: node.remainingSerialSteps, intraDownstreamCount: node.downstreamCount,
  }]));
}

/** Reverse-topological critical-path priorities over a unit's intra-unit task DAG. */
export function computeIntraUnitTaskPriorities(unitTasks: readonly TaskSpec[]): Map<string, IntraUnitTaskPriority> {
  return toIntraUnitPriorities(planUnitTasks(unitTasks));
}

/**
 * Priority-ordered Kahn's topological sort of intra-unit tasks, always picking
 * the ready task with highest `intraCriticalPathTail DESC, intraSerialSteps DESC,
 * intraDownstreamCount DESC, selfWeight DESC, id ASC`.
 */
export function orderUnitTasksByCriticalPath(unitTasks: readonly TaskSpec[]): TaskSpec[] {
  if (unitTasks.length <= 1) return [...unitTasks];
  const byId = new Map(unitTasks.map((task) => [task.id, task]));
  return planUnitTasks(unitTasks).readyOrder.map((id) => byId.get(id)!);
}

/** Kahn's topological sort with upfront cycle & unknown-dependency validation. */
export function topologicalOrderOrThrow(
  nodeIds: readonly string[],
  depsByNode: ReadonlyMap<string, readonly string[]>,
  label: string,
): string[] {
  return [...planDag({ label, nodes: nodeIds.map((id) => ({ id, dependsOn: depsByNode.get(id) })) }).topologicalOrder];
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
export function computeEffectiveParallelWidth(tasks: readonly TaskSpec[]): ParallelWidthReport {
  const plan = planDag({ label: 'Task DAG', nodes: tasks.map((task) => ({ id: task.id, dependsOn: task.dependsOn })) });
  return {
    totalTasks: tasks.length,
    maxConcurrentTasks: plan.maxConcurrentNodes,
    criticalPathLength: plan.maxDependencyDepth,
    effectiveParallelWidth: plan.effectiveParallelWidth,
    serializationRatio: plan.serializationRatio,
  };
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
  unitTasks: readonly TaskSpec[],
  thresholds: WideUnitModeThresholds = {},
): UnitExecutionModeDecision {
  const minParallelWidth = thresholds.minParallelWidth ?? 3;
  const minEstimatedLines = thresholds.minEstimatedLines ?? 10_000;
  const zeroSpineMinLines = thresholds.zeroSpineMinEstimatedLines ?? 3_000;
  const unitTaskIds = new Set(unitTasks.map((t) => t.id));
  const intraUnitTasks: TaskSpec[] = unitTasks.map((t) => ({
    ...t,
    dependsOn: t.dependsOn.filter((d) => unitTaskIds.has(d)),
  }));
  const width = computeEffectiveParallelWidth(intraUnitTasks);
  const totalEstimatedLines = unitTasks.reduce((sum, t) => sum + t.estimatedLines, 0);

  const rootCount = intraUnitTasks.filter((t) => t.dependsOn.length === 0).length;
  const intraEdgeCount = intraUnitTasks.reduce((sum, t) => sum + t.dependsOn.length, 0);
  const ownedByTask: Array<{ readonly taskIdx: number; readonly path: string }> = [];
  let hasDisjointOwnedPaths = unitTasks.length > 0;
  for (let i = 0; i < unitTasks.length; i++) {
    const t = unitTasks[i]!;
    if (t.ownedPaths.length === 0) {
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
  const tasksByUnit = new Map<string, TaskSpec[]>(unitIds.map((id) => [id, []]));
  for (const task of plan.tasks) {
    const list = tasksByUnit.get(task.unitId);
    if (list) list.push(task);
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

  const dag = planDag({
    label: 'Unit DAG',
    nodes: unitIds.map((id) => ({ id, dependsOn: unitDeps.get(id), weight: metricsByUnit.get(id)!.estimatedCost })),
    maxCriticalPaths: MAX_ENUMERATED_CRITICAL_PATHS,
  });
  const totalEstimatedCost = dag.criticalPathWeight;
  const units: UnitDagCriticalPathUnitEstimate[] = dag.topologicalOrder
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
        onAllCriticalPaths: dag.nodes.get(id)!.onAllCriticalPaths,
        cpShare: totalEstimatedCost > 0 ? m.estimatedCost / totalEstimatedCost : 0,
        lineShare: totalEstimatedLines > 0 ? m.estimatedLines / totalEstimatedLines : 0,
      };
    })
    .sort((a, b) => (b.estimatedCost - a.estimatedCost) || cmp(a.unitId, b.unitId));

  return {
    totalEstimatedCost,
    totalEstimatedLines,
    totalTasks,
    unitsOnAllCriticalPaths: dag.nodesOnAllCriticalPaths,
    criticalPaths: dag.criticalPaths,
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
  const tasksByUnit = new Map<string, TaskSpec[]>(unitIds.map((id) => [id, []]));
  for (const task of plan.tasks) {
    tasksByUnit.get(task.unitId)?.push(task);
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
    const intraPlan = planUnitTasks(rawTasks);
    const intraTaskPriorities = toIntraUnitPriorities(intraPlan);
    const byTask = new Map(rawTasks.map((task) => [task.id, task]));
    const orderedTasks = intraPlan.readyOrder.map((id) => byTask.get(id)!);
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

  const unitDag = planDag({
    label: 'Unit DAG',
    nodes: plan.units.map((unit) => ({
      id: unit.id, dependsOn: unitDeps.get(unit.id),
      weight: internalByUnit.get(unit.id)!.unitSerializedCost,
    })),
    maxCriticalPaths: 0,
  });
  const unitSerialDag = planDag({
    label: 'Unit DAG serial steps',
    nodes: plan.units.map((unit) => ({
      id: unit.id, dependsOn: unitDeps.get(unit.id),
      weight: internalByUnit.get(unit.id)!.unitSerialSteps,
    })),
    maxCriticalPaths: 0,
  });
  const unitsById = new Map<string, Stage3UnitScheduleInfo>();

  for (const id of unitDag.topologicalOrder) {
    const u = internalByUnit.get(id)!;
    const metrics = unitDag.nodes.get(id)!;
    const serialTail = unitSerialDag.nodes.get(id)!.criticalPathTail;
    let downstreamTransitiveTasks = 0;
    let downstreamTransitiveLines = 0;
    for (const descId of metrics.downstreamIds) {
      const desc = internalByUnit.get(descId)!;
      downstreamTransitiveTasks += desc.orderedTasks.length;
      downstreamTransitiveLines += desc.modeDecision.totalEstimatedLines;
    }

    u.downstreamUnitTail = metrics.criticalPathTail - u.unitSerializedCost;
    u.downstreamUnitSerialSteps = serialTail - u.unitSerialSteps;
    u.downstreamTransitiveTasks = downstreamTransitiveTasks;
    u.downstreamTransitiveLines = downstreamTransitiveLines;
    u.downstreamUnitCount = metrics.downstreamCount;
    u.unitCriticalPathTail = metrics.criticalPathTail;
    u.unitSerialStepsTail = serialTail;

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

export type Stage3WorkerPool = CadrePriorityWorkerPool<WorkPriorityKey>;
export type PriorityWorkerLease = CadrePriorityWorkerLease<WorkPriorityKey>;

export function createStage3WorkerPool(capacity: number): Stage3WorkerPool {
  return new CadrePriorityWorkerPool<WorkPriorityKey>({ capacity, compare: compareWorkPriority });
}

/**
 * Adapt frozen migration units to Cadre's ready-DAG. AAMF owns weighted unit
 * ordering and resume eligibility; Cadre owns admission and dependency completion.
 */
export async function runUnitDagStage3<TUnitOut>(
  plan: FrozenPlan,
  runUnit: (unit: CompilationUnitSpec, priority: UnitPriorityInfo) => Promise<TUnitOut>,
  options: UnitDagSchedulerOptions,
): Promise<Map<string, TUnitOut>> {
  const priorities = options.schedulePriorities?.unitPriorities
    ?? computeUnitPriorities(plan, options.wideUnitThresholds);
  const priorityById = new Map(priorities.map((p) => [p.unitId, p]));
  const preCompleted = options.preCompletedUnitIds ?? new Set<string>();
  const eligibleIds = preCompleted.size > 0
    ? new Set(planDag({
        label: 'Unit DAG',
        nodes: plan.units.map((unit) => ({ id: unit.id, dependsOn: unit.dependsOn })),
        completed: preCompleted,
        maxCriticalPaths: 0,
      }).readyOrder)
    : undefined;
  const eligible = eligibleIds ? plan.units.filter((unit) => eligibleIds.has(unit.id)) : plan.units;
  const nodeIds = new Map(eligible.map((u, idx) => [u.id, `unit-${idx}`]));
  const ranks = new Map(priorities.map((p, idx) => [p.unitId, idx]));
  const nodeUnits = new Map(eligible.map((u) => [nodeIds.get(u.id)!, u]));
  const results = new Map<string, TUnitOut>();
  const flow = defineFlow('aamf-stage3-unit-dag', eligible.map((unit) => step({
    id: nodeIds.get(unit.id)!,
    dependsOn: unit.dependsOn.flatMap((dep) => {
      const id = nodeIds.get(dep);
      return id ? [id] : [];
    }),
    run: async () => {
      const info = priorityById.get(unit.id);
      if (!info) throw new Error(`Missing Stage 3 schedule info for unit "${unit.id}"`);
      results.set(unit.id, await runUnit(unit, info));
    },
  })));

  try {
    const outcome = await new FlowRunner().run(flow, {}, {
      concurrentNodes: true,
      concurrency: options.concurrency,
      signal: options.signal,
      readyNodeComparator: (a, b) => {
        const aUnit = nodeUnits.get(a.id)!;
        const bUnit = nodeUnits.get(b.id)!;
        const aRank = ranks.get(aUnit.id) ?? Number.POSITIVE_INFINITY;
        const bRank = ranks.get(bUnit.id) ?? Number.POSITIVE_INFINITY;
        return aRank === bRank ? 0 : aRank < bRank ? -1 : 1;
      },
    });
    if (outcome.status === 'cancelled' || options.signal?.aborted) throw new Error('Stage 3 unit scheduler aborted');
    if (outcome.status !== 'completed') {
      throw outcome.error?.cause instanceof Error ? outcome.error.cause : (outcome.error ?? new Error(`Stage 3 unit scheduler ended with status "${outcome.status}"`));
    }
  } catch (error) {
    if (options.signal?.aborted) throw new Error('Stage 3 unit scheduler aborted');
    if (error instanceof FlowExecutionError && error.cause instanceof Error) throw error.cause;
    throw error;
  }
  return results;
}
