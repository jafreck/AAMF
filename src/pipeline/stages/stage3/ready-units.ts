/**
 * Stage 3 adapter from the frozen plan to Cadre's ready-DAG, keyed fan-out,
 * and shared worker pool. AAMF supplies eligibility and priority.
 */

import {
  FlowExecutionError, FlowRunner, PriorityWorkerPool, defineFlow, fanOut, planDag, step,
  type FlowDefinition,
  type FlowFanOutJob,
  type FlowRunnerOptions,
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

interface UnitTaskDagOptions {
  readonly unitId: string;
  readonly signal?: AbortSignal;
  readonly completed: ReadonlySet<string>;
  readonly admission?: {
    readonly workerPool: Stage3WorkerPool;
    readonly getPriority: (task: TaskSpec) => WorkPriorityKey;
  };
}

export async function runUnitTaskDag(
  tasks: readonly TaskSpec[],
  run: (task: TaskSpec, signal: AbortSignal) => Promise<void>,
  { unitId, signal, completed, admission }: UnitTaskDagOptions,
): Promise<void> {
  const flowName = admission ? `Unit "${unitId}" Step B` : `Unit "${unitId}" task DAG`;
  // Cadre needs single path segments; encode the entire durable ID without losing separators.
  const jobKey = (taskId: string): string => `task-${Buffer.from(taskId, 'utf16le').toString('base64url')}`;
  const pending = tasks.filter(task => !completed.has(task.id));
  const pendingById = new Map(pending.map(task => [task.id, task]));
  const requireTask = (taskId: string): TaskSpec => {
    const task = pendingById.get(taskId);
    if (!task) throw new Error(`${flowName} has no pending task "${taskId}"`);
    return task;
  };
  // The frozen plan and UnitBranch WIP already record the manifest and completed tasks.
  await runStage3FanOut(pending.map(task => ({
    key: jobKey(task.id),
    payload: task.id,
    dependsOn: [...new Set(task.dependsOn.filter(dep => pendingById.has(dep)).map(jobKey))],
  })), (taskId, jobSignal) => run(requireTask(taskId), jobSignal), {
    flowName,
    signal,
    admission: admission && {
      workerPool: admission.workerPool,
      getPriority: taskId => admission.getPriority(requireTask(taskId)),
    },
    cancelMessage: admission ? `Unit "${unitId}" aborted during Step B` : undefined,
  });
}

export async function runStage3FanOut<T>(
  jobs: readonly FlowFanOutJob<T>[],
  run: (payload: T, signal: AbortSignal) => Promise<void>,
  options: {
    readonly flowName: string;
    readonly signal?: AbortSignal;
    readonly cancelMessage?: string;
    readonly admission?: {
      readonly workerPool: Stage3WorkerPool;
      readonly getPriority: (payload: T) => WorkPriorityKey;
    };
  },
): Promise<void> {
  const { flowName, signal, admission, cancelMessage } = options;
  const jobsByKey = new Map(jobs.map(job => [job.key, job]));
  const flow = defineFlow('aamf-stage3-task-dag', [
    fanOut<Record<string, never>, T>({
      id: 'tasks',
      expand: () => jobs,
      run: ({ signal: jobSignal }, { payload }) => run(payload, jobSignal),
    }),
  ]);
  await runStage3Dag(flow, {}, {
    concurrentNodes: true,
    signal,
    ...(admission ? {
      workerPool: admission.workerPool,
      admissionPriority: (node): WorkPriorityKey => {
        const job = jobsByKey.get(node.id);
        if (!job) throw new Error(`${flowName} has no job "${node.id}"`);
        return admission.getPriority(job.payload);
      },
    } : { concurrency: 1 }),
  }, flowName, cancelMessage);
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
    await runStage3Dag(flow, {}, {
      concurrentNodes: true,
      concurrency: options.concurrency,
      signal: options.signal,
      readyNodeComparator: compare && ((a, b) => compare(items.get(a.id)!, items.get(b.id)!)),
    }, flowName);
  } catch (error) {
    if (options.signal?.aborted) throw new Error(`${flowName} aborted`);
    throw error;
  }
  return results;
}

async function runStage3Dag<TContext>(
  flow: FlowDefinition<TContext>,
  context: TContext,
  options: FlowRunnerOptions<TContext>,
  flowName: string,
  cancelMessage = `${flowName} aborted`,
): Promise<void> {
  try {
    const outcome = await new FlowRunner<TContext>().run(flow, context, options);
    if (outcome.status === 'cancelled') throw new Error(cancelMessage, { cause: outcome.error });
    if (outcome.status !== 'completed') {
      throw outcome.error ?? new Error(`${flowName} ended with status "${outcome.status}"`);
    }
    if (options.signal?.aborted) throw new Error(cancelMessage);
  } catch (error) {
    if (error instanceof FlowExecutionError && error.cause instanceof Error) throw error.cause;
    throw error;
  }
}
