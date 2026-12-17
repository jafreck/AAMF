/**
 * Migration scheduling policy and planning metrics.
 *
 * Defines task costs, unit execution modes, and weighted priorities used by
 * Stage 3. Cadre supplies graph planning and execution primitives.
 *
 * @module analysis/migration-scheduling
 */

import { posix } from 'node:path';
import { FlowCycleError, planDag, type DagNode, type DagPlan } from '@cadre-dev/framework/flow';
import type { FrozenPlan, TaskSpec } from '../spec/index.js';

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

interface IntraUnitTaskPriority {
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

function intraUnitDependencies(unitTasks: readonly TaskSpec[]): { id: string; dependsOn: string[] }[] {
  const ids = new Set(unitTasks.map((task) => task.id));
  return unitTasks.map((task) => ({ id: task.id, dependsOn: task.dependsOn.filter((id) => ids.has(id)) }));
}

function planUnitTasks(unitTasks: readonly TaskSpec[]): DagPlan {
  return planDag({
    label: 'Intra-unit task DAG',
    nodes: intraUnitDependencies(unitTasks).map((node, i) => ({
      ...node,
      weight: computeTaskDurationWeight(unitTasks[i]!),
    })),
  });
}

function toIntraUnitPriorities(plan: DagPlan): Map<string, IntraUnitTaskPriority> {
  return new Map([...plan.nodes].map(([id, node]) => [id, {
    taskId: id, selfWeight: node.weight, intraCriticalPathTail: node.criticalPathTail,
    intraSerialSteps: node.remainingSerialSteps, intraDownstreamCount: node.downstreamCount,
  }]));
}

type DagShape = Pick<DagPlan, 'maxConcurrentNodes' | 'maxDependencyDepth'>;

/** Unweighted Kahn traversal without descendant metrics: FIFO for width, min-heap for lexical order. */
function measureDagShape(
  nodes: readonly Pick<DagNode, 'id' | 'dependsOn'>[],
  label: string,
  order?: string[],
): DagShape {
  interface Node {
    readonly id: string;
    readonly children: Node[];
    degree: number;
    depth: number;
  }
  const byId = new Map<string, Node>();
  for (const { id } of nodes) {
    if (byId.has(id)) throw new Error(`${label}: duplicate node "${id}"`);
    byId.set(id, { id, children: [], degree: 0, depth: 1 });
  }
  for (const { id, dependsOn } of nodes) {
    const node = byId.get(id)!;
    let unknown: string | undefined;
    for (const dep of new Set(dependsOn)) {
      const parent = byId.get(dep);
      if (parent) {
        parent.children.push(node);
        node.degree++;
      } else if (unknown === undefined || cmp(dep, unknown) < 0) {
        unknown = dep;
      }
    }
    if (unknown !== undefined) throw new Error(`${label}: node "${id}" depends on unknown node "${unknown}"`);
  }

  const ready: Node[] = [];
  const enqueue = (node: Node): void => {
    let i = ready.length;
    ready.push(node);
    if (!order) return;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (cmp(ready[parent]!.id, node.id) <= 0) break;
      ready[i] = ready[parent]!;
      i = parent;
    }
    ready[i] = node;
  };
  const popMin = (): Node => {
    const min = ready[0]!;
    const last = ready.pop()!;
    if (ready.length > 0) {
      let i = 0;
      while (2 * i + 1 < ready.length) {
        let child = 2 * i + 1;
        if (child + 1 < ready.length && cmp(ready[child + 1]!.id, ready[child]!.id) < 0) child++;
        if (cmp(last.id, ready[child]!.id) <= 0) break;
        ready[i] = ready[child]!;
        i = child;
      }
      ready[i] = last;
    }
    return min;
  };
  for (const node of byId.values()) {
    if (node.degree === 0) enqueue(node);
  }
  const levelCounts: number[] = [];
  let maxDependencyDepth = 0;
  let maxConcurrentNodes = 0;
  let visited = 0;
  while (order ? ready.length > 0 : visited < ready.length) {
    const node = order ? popMin() : ready[visited]!;
    visited++;
    order?.push(node.id);
    const count = (levelCounts[node.depth] ?? 0) + 1;
    levelCounts[node.depth] = count;
    maxDependencyDepth = Math.max(maxDependencyDepth, node.depth);
    maxConcurrentNodes = Math.max(maxConcurrentNodes, count);
    for (const child of node.children) {
      child.depth = Math.max(child.depth, node.depth + 1);
      if (--child.degree === 0) enqueue(child);
    }
  }
  if (visited !== byId.size) {
    const blocked = [...byId.values()].filter((node) => node.degree > 0).map((node) => node.id).sort(cmp);
    throw new FlowCycleError(`${label} contains a dependency cycle involving: ${blocked.join(', ')}`);
  }
  return { maxDependencyDepth, maxConcurrentNodes };
}

/** Kahn's topological sort with upfront cycle & unknown-dependency validation. */
export function topologicalOrderOrThrow(
  nodeIds: readonly string[],
  depsByNode: ReadonlyMap<string, readonly string[]>,
  label: string,
): string[] {
  const order: string[] = [];
  measureDagShape(nodeIds.map((id) => ({ id, dependsOn: depsByNode.get(id) })), label, order);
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
export function computeEffectiveParallelWidth(tasks: readonly TaskSpec[]): ParallelWidthReport {
  const { maxConcurrentNodes, maxDependencyDepth } = measureDagShape(tasks, 'Task DAG');
  return {
    totalTasks: tasks.length,
    maxConcurrentTasks: maxConcurrentNodes,
    criticalPathLength: maxDependencyDepth,
    effectiveParallelWidth: maxDependencyDepth ? Math.round((tasks.length / maxDependencyDepth) * 1000) / 1000 : 0,
    serializationRatio: tasks.length > 1 ? Math.round(((maxDependencyDepth - 1) / (tasks.length - 1)) * 1000) / 1000 : 0,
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
  return classifyUnitWithShape(unitTasks, thresholds);
}

function classifyUnitWithShape(
  unitTasks: readonly TaskSpec[],
  thresholds: WideUnitModeThresholds = {},
  existingShape?: DagShape,
): UnitExecutionModeDecision {
  const minParallelWidth = thresholds.minParallelWidth ?? 3;
  const minEstimatedLines = thresholds.minEstimatedLines ?? 10_000;
  const zeroSpineMinLines = thresholds.zeroSpineMinEstimatedLines ?? 3_000;
  let intraUnitTasks: ReturnType<typeof intraUnitDependencies> | undefined;
  const getIntraUnitTasks = () => intraUnitTasks ??= intraUnitDependencies(unitTasks);
  const shape = existingShape ?? measureDagShape(getIntraUnitTasks(), 'Task DAG');
  const totalEstimatedLines = unitTasks.reduce((sum, t) => sum + t.estimatedLines, 0);

  // Full wide-unit needs Step A + Step C not to regress the serial step count.
  const qualifiesFullWide =
    shape.maxConcurrentNodes >= minParallelWidth
    && totalEstimatedLines >= minEstimatedLines
    && (2 + shape.maxDependencyDepth <= unitTasks.length);

  // Mid-sized disjoint roots can skip the Step A spine.
  let qualifiesZeroSpine = false;
  if (
    !qualifiesFullWide
    && minEstimatedLines >= zeroSpineMinLines
    && unitTasks.length >= 3
    && shape.maxDependencyDepth < unitTasks.length
    && totalEstimatedLines >= zeroSpineMinLines
  ) {
    const deps = getIntraUnitTasks();
    qualifiesZeroSpine =
      deps.filter((t) => t.dependsOn.length === 0).length >= minParallelWidth
      && deps.reduce((sum, t) => sum + t.dependsOn.length, 0) <= Math.floor(unitTasks.length / 2)
      && haveDisjointOwnedPaths(unitTasks);
  }

  return {
    mode: qualifiesFullWide || qualifiesZeroSpine ? 'wide-unit' : 'stateful-unit-branch',
    maxParallelWidth: shape.maxConcurrentNodes,
    totalEstimatedLines,
    taskCount: unitTasks.length,
    ...(qualifiesZeroSpine ? { zeroSpine: true } : {}),
  };
}

function haveDisjointOwnedPaths(unitTasks: readonly TaskSpec[]): boolean {
  const ownedByTask: Array<{ readonly taskIdx: number; readonly path: string }> = [];
  for (let i = 0; i < unitTasks.length; i++) {
    const t = unitTasks[i]!;
    if (t.ownedPaths.length === 0) return false;
    for (const p of t.ownedPaths) {
      const normP = posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
      if (!normP || normP === '.') return false;
      ownedByTask.push({ taskIdx: i, path: normP });
    }
  }
  for (let i = 0; i < ownedByTask.length; i++) {
    const a = ownedByTask[i]!;
    for (let j = i + 1; j < ownedByTask.length; j++) {
      const b = ownedByTask[j]!;
      if (a.taskIdx === b.taskIdx) continue;
      if (a.path === b.path || a.path.startsWith(`${b.path}/`) || b.path.startsWith(`${a.path}/`)) {
        return false;
      }
    }
  }

  return true;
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
    const rawModeDecision = classifyUnitWithShape(orderedTasks, wideUnitThresholds, intraPlan);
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
  });
  // The longest tail in serial steps can follow a different path than the weighted tail.
  for (let i = unitDag.topologicalOrder.length - 1; i >= 0; i--) {
    const id = unitDag.topologicalOrder[i]!;
    const unit = internalByUnit.get(id)!;
    unit.unitSerialStepsTail = unit.unitSerialSteps + unit.downstreamUnitSerialSteps;
    for (const dependency of unitDeps.get(id)!) {
      const parent = internalByUnit.get(dependency)!;
      parent.downstreamUnitSerialSteps = Math.max(parent.downstreamUnitSerialSteps, unit.unitSerialStepsTail);
    }
  }
  const unitsById = new Map<string, Stage3UnitScheduleInfo>();

  for (const id of unitDag.topologicalOrder) {
    const u = internalByUnit.get(id)!;
    const metrics = unitDag.nodes.get(id)!;
    let downstreamTransitiveTasks = 0;
    let downstreamTransitiveLines = 0;
    for (const descId of metrics.downstreamIds) {
      const desc = internalByUnit.get(descId)!;
      downstreamTransitiveTasks += desc.orderedTasks.length;
      downstreamTransitiveLines += desc.modeDecision.totalEstimatedLines;
    }

    u.downstreamUnitTail = metrics.criticalPathTail - u.unitSerializedCost;
    u.downstreamTransitiveTasks = downstreamTransitiveTasks;
    u.downstreamTransitiveLines = downstreamTransitiveLines;
    u.downstreamUnitCount = metrics.downstreamCount;
    u.unitCriticalPathTail = metrics.criticalPathTail;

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
