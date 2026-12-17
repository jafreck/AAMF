/**
 * Stage 3 adapter from frozen migration units to Cadre's ready-DAG and worker
 * pool. Eligibility and priority are supplied by AAMF; execution is Cadre's.
 */

import {
  FlowExecutionError, FlowRunner, PriorityWorkerPool, defineFlow, planDag, step,
  type PriorityWorkerLease as CadrePriorityWorkerLease,
} from '@cadre-dev/framework/flow';
import {
  compareWorkPriority, computeUnitPriorities,
  type Stage3SchedulePriorities, type UnitPriorityInfo, type WideUnitModeThresholds, type WorkPriorityKey,
} from '../../../analysis/migration-scheduling.js';
import type { CompilationUnitSpec, FrozenPlan } from '../../../spec/index.js';

export interface ReadyUnitOptions {
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  readonly preCompletedUnitIds?: ReadonlySet<string>;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly schedulePriorities?: Stage3SchedulePriorities;
}

export type Stage3WorkerPool = PriorityWorkerPool<WorkPriorityKey>;
export type Stage3WorkerLease = CadrePriorityWorkerLease<WorkPriorityKey>;

export function createStage3WorkerPool(capacity: number): Stage3WorkerPool {
  return new PriorityWorkerPool<WorkPriorityKey>({ capacity, compare: compareWorkPriority });
}

export async function runReadyUnits<TUnitOut>(
  plan: FrozenPlan,
  runUnit: (unit: CompilationUnitSpec, priority: UnitPriorityInfo) => Promise<TUnitOut>,
  options: ReadyUnitOptions,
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
    if (outcome.status === 'cancelled' || options.signal?.aborted) throw new Error('Stage 3 ready-unit flow aborted');
    if (outcome.status !== 'completed') {
      throw outcome.error?.cause instanceof Error ? outcome.error.cause : (outcome.error ?? new Error(`Stage 3 ready-unit flow ended with status "${outcome.status}"`));
    }
  } catch (error) {
    if (options.signal?.aborted) throw new Error('Stage 3 ready-unit flow aborted');
    if (error instanceof FlowExecutionError && error.cause instanceof Error) throw error.cause;
    throw error;
  }
  return results;
}
