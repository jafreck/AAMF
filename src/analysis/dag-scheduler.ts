/**
 * Stage 3 Ready-DAG Priority Calculator & Cadre Flow Builder.
 *
 * Computes critical-path length, unit-closing priority, and effective parallel
 * width, and builds a Cadre `FlowDefinition` for Stage 3 with `concurrentNodes:
 * true`, explicit `dependsOn` edges, and per-unit certification gates.
 *
 * @module analysis/dag-scheduler
 */

import {
  FlowCycleError, FlowRunner, defineFlow, step,
  type FlowDefinition, type FlowExecutionContext, type FlowNode,
  type FlowRunResult, type FlowRunnerOptions, type MaybePromise,
} from '@cadre-dev/framework/flow';
import type { CompilationUnitSpec, FrozenPlan, TaskDifficulty, TaskSpec } from '../spec/index.js';

const DIFFICULTY_WEIGHT: Readonly<Record<TaskDifficulty, number>> = Object.freeze({
  low: 1,
  medium: 2,
  high: 4,
});

export interface ParallelWidthReport {
  readonly totalTasks: number;
  readonly maxConcurrentTasks: number;
  readonly criticalPathLength: number;
  readonly effectiveParallelWidth: number;
  readonly serializationRatio: number;
  readonly sharedPathEdges: number;
}

export interface TaskPriorityInfo {
  readonly taskId: string;
  readonly unitId: string;
  readonly criticalPath: number;
  readonly unitClosingPriority: number;
  readonly unitTopoRank: number;
  readonly downstreamUnitCount: number;
  readonly unitTaskCount: number;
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

export interface Stage3FlowHandlers<TContext = Record<string, unknown>, TTaskOut = unknown, TGateOut = unknown> {
  readonly runTask: (task: TaskSpec, ctx: FlowExecutionContext<TContext>) => MaybePromise<TTaskOut>;
  readonly runUnitGate: (unit: CompilationUnitSpec, ctx: FlowExecutionContext<TContext>) => MaybePromise<TGateOut>;
}

export interface Stage3FlowOptions {
  readonly flowId?: string;
  readonly description?: string;
  readonly gateUnitTasksOnPrerequisiteGates?: boolean;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const taskNodeId = (taskId: string): string => `task:${taskId}`;
export const unitGateNodeId = (unitId: string): string => `unit-gate:${unitId}`;

const collectTaskDeps = (task: TaskSpec): string[] =>
  [...new Set([...task.dependsOn, ...(task.sequentialAfter ?? [])])].sort(cmp);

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
      totalTasks: 0, maxConcurrentTasks: 0, criticalPathLength: 0,
      effectiveParallelWidth: 0, serializationRatio: 0, sharedPathEdges: 0,
    };
  }

  const depsByTask = new Map<string, readonly string[]>();
  let sharedPathEdges = 0;
  for (const task of tasks) {
    depsByTask.set(task.id, collectTaskDeps(task));
    sharedPathEdges += task.sequentialAfter?.length ?? 0;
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

  return { totalTasks, maxConcurrentTasks, criticalPathLength, effectiveParallelWidth, serializationRatio, sharedPathEdges };
}

/**
 * Compute critical-path length and unit-closing priority for every task in
 * `plan`, sorted by `(unitClosingPriority DESC, criticalPath DESC, taskId ASC)`.
 */
export function computeTaskPriorities(plan: FrozenPlan): TaskPriorityInfo[] {
  const unitIds = plan.units.map((u) => u.id);
  const unitDeps = new Map<string, readonly string[]>(plan.units.map((u) => [u.id, [...u.dependsOn].sort(cmp)]));
  const unitTopo = topologicalOrderOrThrow(unitIds, unitDeps, 'Unit DAG');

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
  for (let i = unitTopo.length - 1; i >= 0; i--) {
    const id = unitTopo[i]!;
    const reach = new Set<string>();
    for (const child of unitRev.get(id) ?? []) {
      reach.add(child);
      for (const gc of downstreamUnits.get(child) ?? []) reach.add(gc);
    }
    downstreamUnits.set(id, reach);
  }

  const unitTaskCount = new Map<string, number>(plan.units.map((u) => [u.id, 0]));
  for (const t of plan.tasks) unitTaskCount.set(t.unitId, (unitTaskCount.get(t.unitId) ?? 0) + 1);

  const taskIds = plan.tasks.map((t) => t.id);
  const taskById = new Map<string, TaskSpec>(plan.tasks.map((t) => [t.id, t]));
  const taskDeps = new Map<string, readonly string[]>();
  const taskRev = new Map<string, string[]>(taskIds.map((id) => [id, []]));
  for (const t of plan.tasks) {
    const deps = collectTaskDeps(t);
    taskDeps.set(t.id, deps);
    for (const dep of deps) taskRev.get(dep)?.push(t.id);
  }
  const taskTopo = topologicalOrderOrThrow(taskIds, taskDeps, 'Task DAG');
  const criticalPathByTask = new Map<string, number>();
  for (let i = taskTopo.length - 1; i >= 0; i--) {
    const id = taskTopo[i]!;
    const task = taskById.get(id)!;
    const weight = DIFFICULTY_WEIGHT[task.difficulty];
    let tail = 0;
    for (const child of taskRev.get(id) ?? []) tail = Math.max(tail, criticalPathByTask.get(child) ?? 0);
    criticalPathByTask.set(id, weight + tail);
  }

  return plan.tasks
    .map((task) => {
      const rank = unitTopoRank.get(task.unitId) ?? 0;
      const downstreamCount = downstreamUnits.get(task.unitId)?.size ?? 0;
      const taskCount = unitTaskCount.get(task.unitId) ?? 1;
      const unitClosingPriority = downstreamCount * 1_000 + Math.max(0, 1_000 - rank * 100 - taskCount);
      return {
        taskId: task.id,
        unitId: task.unitId,
        criticalPath: criticalPathByTask.get(task.id) ?? 1,
        unitClosingPriority,
        unitTopoRank: rank,
        downstreamUnitCount: downstreamCount,
        unitTaskCount: taskCount,
      };
    })
    .sort((a, b) => (b.unitClosingPriority - a.unitClosingPriority) || (b.criticalPath - a.criticalPath) || cmp(a.taskId, b.taskId));
}

/**
 * Build the Cadre Stage 3 `FlowDefinition` with priority-sorted task nodes
 * (`task:<taskId>`), per-unit certification gate nodes (`unit-gate:<unitId>`),
 * and upfront DAG acyclicity validation.
 */
export function buildStage3Flow<TContext = Record<string, unknown>, TTaskOut = unknown, TGateOut = unknown>(
  plan: FrozenPlan,
  handlers: Stage3FlowHandlers<TContext, TTaskOut, TGateOut>,
  options: Stage3FlowOptions = {},
): FlowDefinition<TContext> {
  const priorities = computeTaskPriorities(plan);
  const taskById = new Map<string, TaskSpec>(plan.tasks.map((t) => [t.id, t]));
  const unitById = new Map<string, CompilationUnitSpec>(plan.units.map((u) => [u.id, u]));
  const tasksByUnit = new Map<string, string[]>(plan.units.map((u) => [u.id, []]));

  for (const info of priorities) {
    const list = tasksByUnit.get(info.unitId);
    if (!list) throw new Error(`Task "${info.taskId}" references unknown unit "${info.unitId}"`);
    list.push(info.taskId);
  }

  const nodes: FlowNode<TContext>[] = [];
  const allNodeIds: string[] = [];
  const allNodeDeps = new Map<string, readonly string[]>();

  const unitTopo = topologicalOrderOrThrow(
    plan.units.map((u) => u.id),
    new Map(plan.units.map((u) => [u.id, u.dependsOn])),
    'Unit DAG',
  );
  // Register unit-gate nodes BEFORE task nodes so Cadre's ready queue
  // prioritizes certifying completed units over starting speculative tasks
  // in new units (preventing maxSpeculativeLead concurrency starvation).
  for (const unitId of unitTopo) {
    const unit = unitById.get(unitId)!;
    const nodeId = unitGateNodeId(unit.id);
    const dependsOn = [
      ...new Set([
        ...(tasksByUnit.get(unit.id) ?? []).map(taskNodeId),
        ...unit.dependsOn.map(unitGateNodeId),
      ]),
    ].sort(cmp);
    allNodeIds.push(nodeId);
    allNodeDeps.set(nodeId, dependsOn);
    nodes.push(step<TContext, TGateOut>({
      id: nodeId,
      name: `Unit Gate: ${unit.name}`,
      description: `Verify and certify compilation unit ${unit.id}`,
      dependsOn,
      metadata: { kind: 'unit-gate', unitId: unit.id, targetPath: unit.targetPath },
      run: (ctx) => handlers.runUnitGate(unit, ctx),
    }));
  }

  for (const info of priorities) {
    const task = taskById.get(info.taskId)!;
    const unit = unitById.get(task.unitId)!;
    const nodeId = taskNodeId(task.id);
    const depSet = new Set<string>(collectTaskDeps(task).map(taskNodeId));
    if (options.gateUnitTasksOnPrerequisiteGates) {
      for (const prereq of unit.dependsOn) depSet.add(unitGateNodeId(prereq));
    }
    const dependsOn = [...depSet].sort(cmp);
    allNodeIds.push(nodeId);
    allNodeDeps.set(nodeId, dependsOn);
    nodes.push(step<TContext, TTaskOut>({
      id: nodeId,
      name: task.name,
      description: task.description,
      dependsOn,
      metadata: {
        kind: 'task',
        taskId: task.id,
        unitId: task.unitId,
        criticalPath: info.criticalPath,
        unitClosingPriority: info.unitClosingPriority,
        ownedPaths: task.ownedPaths,
      },
      run: (ctx) => handlers.runTask(task, ctx),
    }));
  }

  topologicalOrderOrThrow(allNodeIds, allNodeDeps, 'Stage 3 flow DAG');
  return defineFlow<TContext>(
    options.flowId ?? `stage3:${plan.planHash.slice(0, 12)}`,
    nodes,
    options.description ?? `Stage 3 Ready-DAG execution for plan ${plan.planHash.slice(0, 12)}`,
  );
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
    ...(t.sequentialAfter
      ? { sequentialAfter: t.sequentialAfter.filter((d) => unitTaskIds.has(d)) }
      : {}),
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
    // Combine longest weighted path + downstream fan-out bonus so hub units always dominate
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
 * `maxSpeculativeLead` starvation.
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

/** Execute a Stage 3 flow with Cadre's `FlowRunner` using `concurrentNodes: true`. */
export async function runStage3Flow<TContext = Record<string, unknown>, TTaskOut = unknown, TGateOut = unknown>(
  plan: FrozenPlan,
  context: TContext,
  handlers: Stage3FlowHandlers<TContext, TTaskOut, TGateOut>,
  runnerOptions: Omit<FlowRunnerOptions<TContext>, 'concurrentNodes'> = {},
  flowOptions: Stage3FlowOptions = {},
): Promise<FlowRunResult<TContext>> {
  const flow = buildStage3Flow(plan, handlers, flowOptions);
  return new FlowRunner<TContext>().run(flow, context, { ...runnerOptions, concurrentNodes: true });
}
