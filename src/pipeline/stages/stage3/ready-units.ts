/**
 * Stage 3 adapter from frozen migration units to Cadre's ready-DAG and worker
 * pool. Eligibility and priority are supplied by AAMF; execution is Cadre's.
 */

import {
  FlowExecutionError, FlowRunner, PriorityWorkerPool, defineFlow, planDag, step,
  type PriorityWorkerLease as CadrePriorityWorkerLease,
} from '@cadre-dev/framework/flow';
import { compareWorkPriority, type Stage3SchedulePriorities, type UnitPriorityInfo, type WorkPriorityKey } from '../../../analysis/migration-scheduling.js';
import type { CompilationUnitSpec, FrozenPlan, TaskSpec } from '../../../spec/index.js';

export interface ReadyUnitOptions {
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  readonly preCompletedUnitIds?: ReadonlySet<string>;
  readonly schedulePriorities: Stage3SchedulePriorities;
}

export type Stage3WorkerPool = PriorityWorkerPool<WorkPriorityKey>;
export type Stage3WorkerLease = CadrePriorityWorkerLease<WorkPriorityKey>;

export function createStage3WorkerPool(capacity: number): Stage3WorkerPool {
  return new PriorityWorkerPool<WorkPriorityKey>({ capacity, compare: compareWorkPriority });
}

export function runReadyUnits<TUnitOut>(
  plan: FrozenPlan,
  runUnit: (unit: CompilationUnitSpec, priority: UnitPriorityInfo) => Promise<TUnitOut>,
  options: ReadyUnitOptions,
): Promise<Map<string, TUnitOut>> {
  const priorities = options.schedulePriorities.unitPriorities;
  const priorityById = new Map(priorities.map((p) => [p.unitId, p]));
  const ranks = new Map(priorities.map((p, idx) => [p.unitId, idx]));
  return runReadyDag(plan.units, (unit) => {
    const priority = priorityById.get(unit.id);
    if (!priority) throw new Error(`Missing Stage 3 schedule info for unit "${unit.id}"`);
    return runUnit(unit, priority);
  }, {
    ...options,
    flowName: 'Stage 3 ready-unit flow',
    completed: options.preCompletedUnitIds,
    compare: (a, b) => ranks.get(a.id)! - ranks.get(b.id)!,
  });
}

interface Stage3DagOptions<T> {
  readonly flowName: string;
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  readonly completed?: ReadonlySet<string>;
  readonly compare?: (left: T, right: T) => number;
}

export async function runUnitTaskDag(
  tasks: readonly TaskSpec[],
  run: (task: TaskSpec) => Promise<void>,
  options: Stage3DagOptions<TaskSpec>,
): Promise<void> {
  const taskIds = new Set(tasks.map(task => task.id));
  const work = tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn.filter(dep => taskIds.has(dep)), task }));
  const { compare } = options;
  await runReadyDag(work, ({ task }) => run(task), {
    ...options, compare: compare && ((left, right) => compare(left.task, right.task)),
  });
}

async function runReadyDag<T extends { readonly id: string; readonly dependsOn: readonly string[] }, U>(
  work: readonly T[],
  run: (item: T) => Promise<U>,
  options: Stage3DagOptions<T>,
): Promise<Map<string, U>> {
  const { completed, flowName, compare } = options;
  const eligibleIds = completed?.size
    ? new Set(planDag({
        label: flowName, nodes: work, completed,
      }).readyOrder)
    : undefined;
  const eligible = eligibleIds ? work.filter((item) => eligibleIds.has(item.id)) : work;
  const nodeIds = new Map(work.map((item, index) => [item.id, `work-${index}`]));
  const items = new Map(eligible.map((item) => [nodeIds.get(item.id)!, item]));
  const results = new Map<string, U>();
  const flow = defineFlow('aamf-stage3-dag', eligible.map((item) => step({
    id: nodeIds.get(item.id)!,
    dependsOn: item.dependsOn.flatMap((dep) => {
      if (completed?.has(dep)) return [];
      const id = nodeIds.get(dep);
      if (!id) throw new Error(`${flowName} has unknown prerequisite "${dep}" for "${item.id}"`);
      return [id];
    }),
    run: async () => { results.set(item.id, await run(item)); },
  })));

  try {
    const outcome = await new FlowRunner().run(flow, {}, {
      concurrentNodes: true,
      concurrency: options.concurrency,
      signal: options.signal,
      readyNodeComparator: compare && ((a, b) => compare(items.get(a.id)!, items.get(b.id)!)),
    });
    if (outcome.status === 'cancelled' || options.signal?.aborted) throw new Error(`${flowName} aborted`);
    if (outcome.status !== 'completed') {
      throw outcome.error?.cause instanceof Error ? outcome.error.cause : (outcome.error ?? new Error(`${flowName} ended with status "${outcome.status}"`));
    }
  } catch (error) {
    if (options.signal?.aborted) throw new Error(`${flowName} aborted`);
    if (error instanceof FlowExecutionError && error.cause instanceof Error) throw error.cause;
    throw error;
  }
  return results;
}
