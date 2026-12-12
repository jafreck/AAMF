/**
 * Stage 3 Priority-Inversion-Free Unit DAG Scheduler & Width Metrics.
 *
 * Schedules compilation units strictly bottom-up by weighted critical-path
 * tail, classifies units into `stateful-unit-branch` vs `wide-unit` mode,
 * and computes effective parallel width metrics for frozen plans.
 *
 * @module analysis/dag-scheduler
 */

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

/** Compute effective parallel width, max concurrent tasks, critical path length, and serialization ratio. */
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
  const rawSer = totalTasks <= 1 ? 0 : 1 - rawWidth / totalTasks;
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
  thresholds: { readonly minParallelWidth?: number; readonly minEstimatedLines?: number } = {},
): UnitExecutionModeDecision {
  const minParallelWidth = thresholds.minParallelWidth ?? 3;
  const minEstimatedLines = thresholds.minEstimatedLines ?? 10_000;
  const unitTaskIds = new Set(unitTasks.map((t) => t.id));
  const intraUnitTasks: TaskSpec[] = unitTasks.map((t) => ({
    ...t,
    dependsOn: t.dependsOn.filter((d) => unitTaskIds.has(d)),
  }));
  const width = computeEffectiveParallelWidth(intraUnitTasks);
  const totalEstimatedLines = unitTasks.reduce((sum, t) => sum + t.estimatedLines, 0);
  const mode: UnitExecutionMode =
    width.maxConcurrentTasks >= minParallelWidth && totalEstimatedLines >= minEstimatedLines
      ? 'wide-unit'
      : 'stateful-unit-branch';

  return {
    mode,
    maxParallelWidth: width.maxConcurrentTasks,
    totalEstimatedLines,
    taskCount: unitTasks.length,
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
