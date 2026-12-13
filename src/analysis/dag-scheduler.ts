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
  readonly unitEstimatedLines: number;
  readonly downstreamTransitiveLines: number;
  readonly criticalPathWeight: number;
  readonly downstreamUnitCount: number;
  readonly unitTopoRank: number;
}

export interface UnitDagSchedulerOptions {
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  /** Units already certified or provisional on resume (skipped cleanly). */
  readonly preCompletedUnitIds?: ReadonlySet<string>;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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
export function computeEffectiveParallelWidth(tasks: readonly TaskSpec[]): ParallelWidthReport {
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
 * Compute priority-inversion-free unit priorities weighted by critical-path
 * tail (`criticalPathWeight DESC`, `downstreamTransitiveLines DESC`,
 * `downstreamUnitCount DESC`, `unitId ASC`).
 *
 * Guarantees hub units (e.g. `core`, `extension-api`) ALWAYS launch ahead of
 * independent leaf units when concurrency slots are contested.
 */
export function computeUnitPriorities(plan: FrozenPlan): UnitPriorityInfo[] {
  const unitIds = plan.units.map((u) => u.id);
  const unitDeps = new Map<string, readonly string[]>(
    plan.units.map((u) => [u.id, [...u.dependsOn].sort(cmp)]),
  );
  const unitTopo = topologicalOrderOrThrow(unitIds, unitDeps, 'Unit DAG');

  const unitLines = new Map<string, number>(plan.units.map((u) => [u.id, 0]));
  for (const task of plan.tasks) {
    unitLines.set(task.unitId, (unitLines.get(task.unitId) ?? 0) + Math.max(1, task.estimatedLines));
  }
  for (const unit of plan.units) {
    if ((unitLines.get(unit.id) ?? 0) === 0) unitLines.set(unit.id, 1);
  }

  const unitTopoRank = new Map<string, number>();
  const unitRev = new Map<string, Set<string>>(unitIds.map((id) => [id, new Set()]));
  for (const id of unitTopo) {
    let rank = 0;
    for (const dep of unitDeps.get(id) ?? []) {
      rank = Math.max(rank, (unitTopoRank.get(dep) ?? 0) + 1);
      unitRev.get(dep)?.add(id);
    }
    unitTopoRank.set(id, rank);
  }

  const downstreamUnits = new Map<string, Set<string>>();
  const criticalPathWeight = new Map<string, number>();
  for (let i = unitTopo.length - 1; i >= 0; i--) {
    const id = unitTopo[i]!;
    const reach = new Set<string>();
    let maxChildTail = 0;
    for (const child of unitRev.get(id) ?? []) {
      reach.add(child);
      for (const gc of downstreamUnits.get(child) ?? []) reach.add(gc);
      maxChildTail = Math.max(maxChildTail, criticalPathWeight.get(child) ?? 0);
    }
    downstreamUnits.set(id, reach);
    const selfLines = unitLines.get(id) ?? 1;
    criticalPathWeight.set(id, selfLines + maxChildTail + reach.size * 500);
  }

  return plan.units
    .map((unit) => {
      const reach = downstreamUnits.get(unit.id) ?? new Set<string>();
      let downstreamTransitiveLines = 0;
      for (const childId of reach) {
        downstreamTransitiveLines += unitLines.get(childId) ?? 0;
      }
      return {
        unitId: unit.id,
        unitEstimatedLines: unitLines.get(unit.id) ?? 1,
        downstreamTransitiveLines,
        criticalPathWeight: criticalPathWeight.get(unit.id) ?? 1,
        downstreamUnitCount: reach.size,
        unitTopoRank: unitTopoRank.get(unit.id) ?? 0,
      };
    })
    .sort(
      (a, b) =>
        (b.criticalPathWeight - a.criticalPathWeight)
        || (b.downstreamTransitiveLines - a.downstreamTransitiveLines)
        || (b.downstreamUnitCount - a.downstreamUnitCount)
        || cmp(a.unitId, b.unitId),
    );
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
  const priorities = computeUnitPriorities(plan);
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
