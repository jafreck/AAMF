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
