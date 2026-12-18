/**
 * Stage 3 adapter from the frozen plan to Cadre's ready-DAG, keyed fan-out,
 * and shared worker pool. AAMF supplies eligibility and priority.
 */

import {
  PriorityWorkerPool, defineFlow, fanOut, step, type FlowFanOutJob,
  type PriorityWorkerLease as CadrePriorityWorkerLease,
} from '@cadre-dev/framework/flow';
import { compareWorkPriority, type Stage3SchedulePriorities, type WorkPriorityKey } from '../../../analysis/migration-scheduling.js';
import type { CompilationUnitSpec, FrozenPlan, TaskSpec } from '../../../spec/index.js';
import type { SignalContext } from '../../runtime/capabilities.js';
import { runCadreFlowUnwrapped } from '../../runtime/context.js';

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

// Cadre requires single path segments; encode the full durable ID losslessly.
const jobKey = (id: string): string => `job-${Buffer.from(id, 'utf16le').toString('base64url')}`;

function requireEntry<T>(entries: ReadonlyMap<string, T>, id: string, label: string): T {
  const entry = entries.get(id);
  if (entry === undefined) throw new Error(`Missing ${label} for "${id}"`);
  return entry;
}

export async function runReadyUnits<TUnitOut>(
  plan: FrozenPlan,
  runUnit: (unit: CompilationUnitSpec, signal: AbortSignal) => Promise<TUnitOut>,
  { schedulePriorities, preCompletedUnitIds, concurrency, signal }: ReadyUnitOptions,
): Promise<Map<string, TUnitOut>> {
  const units = new Map(plan.units.map(unit => [unit.id, unit]));
  const ranks = new Map(schedulePriorities.unitPriorities.map(({ unitId }, rank) => [unitId, rank]));
  const jobs = plan.units.filter(unit => !preCompletedUnitIds?.has(unit.id)).map(unit => ({
    key: jobKey(unit.id),
    payload: unit.id,
    priority: requireEntry(ranks, unit.id, 'Stage 3 unit priority'),
    dependsOn: [...new Set(unit.dependsOn.filter(dep => !preCompletedUnitIds?.has(dep)).map(jobKey))],
  }));
  return runStage3FanOut(jobs, (id, jobSignal) => runUnit(requireEntry(units, id, 'planned unit'), jobSignal), {
    flowName: 'Stage 3 ready-unit flow', concurrency, signal,
  });
}

interface UnitTaskDagOptions {
  readonly unitId: string;
  readonly signal?: AbortSignal;
  readonly completed: ReadonlySet<string>;
  readonly admission?: {
    readonly workerPool: Stage3WorkerPool;
    readonly schedulePriorities: Stage3SchedulePriorities;
    readonly spine?: () => Promise<void>;
    readonly integrate?: () => Promise<void>;
  };
}

export async function runUnitTaskDag(
  tasks: readonly TaskSpec[],
  run: (task: TaskSpec, signal: AbortSignal) => Promise<void>,
  { unitId, signal, completed, admission }: UnitTaskDagOptions,
): Promise<void> {
  const pending = tasks.filter(task => !completed.has(task.id));
  const pendingById = new Map(pending.map(task => [task.id, task]));
  const requireTask = (taskId: string): TaskSpec => requireEntry(pendingById, taskId, 'pending task');
  // The frozen plan and retained unit work already record the manifest and completed tasks.
  await runStage3FanOut(pending.map(task => ({
    key: jobKey(task.id),
    payload: task.id,
    dependsOn: [...new Set(task.dependsOn.filter(dep => pendingById.has(dep)).map(jobKey))],
  })), (taskId, jobSignal) => run(requireTask(taskId), jobSignal), {
    flowName: `Unit "${unitId}" task DAG`,
    signal,
    admission: admission && {
      workerPool: admission.workerPool,
      getPriority: taskId => admission.schedulePriorities.getWideLeafPriority(unitId, taskId),
      before: admission.spine && {
        id: 'spine', run: admission.spine, priority: admission.schedulePriorities.getWideSpinePriority(unitId),
      },
      after: admission.integrate && {
        id: 'integrate', run: admission.integrate, priority: admission.schedulePriorities.getWideIntegratePriority(unitId),
      },
    },
  });
}

interface AdmittedStep {
  readonly id: string;
  readonly run: () => Promise<void>;
  readonly priority: WorkPriorityKey;
}

export async function runStage3FanOut<T extends string | number, TResult>(
  jobs: readonly FlowFanOutJob<T>[],
  run: (payload: T, signal: AbortSignal) => Promise<TResult>,
  options: {
    readonly flowName: string;
    readonly signal?: AbortSignal;
    readonly concurrency?: number;
    readonly admission?: {
      readonly workerPool: Stage3WorkerPool;
      readonly getPriority: (payload: T) => WorkPriorityKey;
      readonly before?: AdmittedStep;
      readonly after?: AdmittedStep;
    };
  },
): Promise<Map<T, TResult>> {
  const { flowName, signal, admission, concurrency = 1 } = options;
  const { before, after } = admission ?? {};
  const jobsByKey = new Map(jobs.map(job => [job.key, job]));
  const results = new Map<T, TResult>();
  const flow = defineFlow<SignalContext>('aamf-stage3-work', [
    ...(before ? [step<SignalContext>({ id: before.id, run: before.run })] : []),
    fanOut<SignalContext, T>({
      id: 'jobs',
      dependsOn: before ? [before.id] : [],
      expand: () => jobs,
      run: async ({ signal: jobSignal }, { payload }) => {
        results.set(payload, await run(payload, jobSignal));
      },
    }),
    ...(after ? [step<SignalContext>({ id: after.id, dependsOn: ['jobs'], run: after.run })] : []),
  ]);
  const outcome = await runCadreFlowUnwrapped(flow, { signal }, {
    concurrentNodes: true, concurrency, cancelMessage: `${flowName} aborted`,
    workerPool: admission?.workerPool,
    admissionPriority: admission && (node => {
      if (node.id === before?.id) return before.priority;
      if (node.id === after?.id) return after.priority;
      return admission.getPriority(requireEntry(jobsByKey, node.id, `${flowName} job`).payload);
    }),
  });
  if (outcome.status !== 'completed') {
    throw outcome.error ?? new Error(`${flowName} ended with status "${outcome.status}"`);
  }
  return results;
}
