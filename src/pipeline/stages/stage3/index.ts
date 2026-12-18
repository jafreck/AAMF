/**
 * Stage 3: Priority-Based Unit-Scoped Execution, Two-Tier Concurrency,
 * Versioned API Evolution, Sharded Bounded Causal Auditing & Safe Cuts.
 *
 * - Schedules compilation units strictly bottom-up by weighted critical-path
 *   tail (`runReadyUnits`), eliminating cross-unit speculation and hub
 *   starvation.
 * - Executes each unit on an isolated unit branch (`stateful-unit-branch`
 *   default with full `unit.targetPath/**` write ownership and local task
 *   checkpoints; or `wide-unit` JIT spine + parallel leaf sub-branches via
 *   `UnitLocalMergeQueue` + final integration pass).
 * - Handles cross-unit `apiChangeRequest` via per-unit `ApiEvolutionCoordinator`
 *   (zero global-lock blocking) and publishes atomically via
 *   `MergeQueue.submitUnitBranch` with zero-TOCTOU dependency-vector rebase.
 * - Runs sharded, bounded, causal Unit Gate audits with host-enforced finding
 *   routing, frozen queue `F_0`, progressive oracle slices, and three-state
 *   certification (`certified` | `provisional` | `blocked`).
 *
 * @module pipeline/stages/stage3
 */

import { planDag } from '@cadre-dev/framework/flow';
import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { parseStopBoundary, type Stage3Output } from '../../runtime/contracts.js';
import { computeEffectiveParallelWidth, computeStage3SchedulePriorities, type UnitExecutionMode } from '../../../analysis/index.js';
import type { FrozenPlan } from '../../../spec/index.js';
import { ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import { createStage3WorkerPool, runReadyUnits } from './ready-units.js';
import { type LoadedUnitWip, executeUnitBranch } from './unit.js';

function filterPlanForTargetUnit(plan: FrozenPlan, targetUnitId: string): FrozenPlan {
  const dag = planDag({ nodes: plan.units });
  if (!dag.nodes.has(targetUnitId)) {
    throw new Error(`Stop boundary unit "${targetUnitId}" does not exist in frozen plan`);
  }
  const units = plan.units.filter(u => u.id === targetUnitId || dag.nodes.get(u.id)!.downstreamIds.includes(targetUnitId));
  const neededUnits = new Set(units.map(u => u.id));
  const tasks = plan.tasks.filter((t) => neededUnits.has(t.unitId));
  const width = computeEffectiveParallelWidth(tasks);
  return {
    ...plan,
    units,
    tasks,
    effectiveParallelWidth: width.effectiveParallelWidth,
    serializationRatio: width.serializationRatio,
  };
}

/**
 * Execute Stage 3 via the Cadre ready-unit adapter (`runReadyUnits`)
 * with unit-scoped Git branches, two-tier
 * concurrency, per-unit API evolution, and sharded causal unit certification.
 */
export async function runStage3(ctx: PipelineContext): Promise<Stage3Output> {
  const { frozenPlan: plan } = ctx;
  if (!plan) throw new Error('Stage 3 requires Stage 2 frozenPlan');
  return runWithSpan(
    ctx,
    { stage: 3, kind: 'stage', label: 'Stage 3: Unit-Scoped DAG Build & Certification' },
    (stageSpanId) => runStage3Impl(ctx, plan, stageSpanId),
  );
}

async function runStage3Impl(ctx: PipelineContext, plan: FrozenPlan, stageSpanId: string): Promise<Stage3Output> {
  ctx.logger.info('Starting Stage 3: Priority-based unit-scoped build & certification');

  const boundary = parseStopBoundary(ctx.until);
  const effectivePlan =
    boundary.kind === 'unit' && boundary.unitId
      ? filterPlanForTargetUnit(plan, boundary.unitId)
      : plan;

  const preCompletedUnitIds = new Set<string>();
  for (const unit of effectivePlan.units) {
    const cert = ctx.ledger.getUnit(unit.id)?.cert;
    if (cert?.status === 'certified' || cert?.status === 'provisional') {
      preCompletedUnitIds.add(unit.id);
    }
  }
  const workspacePackageNames = effectivePlan.units
    .map((u) => u.packageName ?? u.id)
    .filter((n): n is string => Boolean(n));

  // Preload durable WIP checkpoints for non-precompleted units so resume mode overrides
  // feed directly into `computeStage3SchedulePriorities` without double-reading Git refs.
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const taskIdsByUnit = new Map<string, Set<string>>(effectivePlan.units.map((u) => [u.id, new Set()]));
  for (const t of effectivePlan.tasks) {
    taskIdsByUnit.get(t.unitId)?.add(t.id);
  }
  const preloadedWipByUnit = new Map<string, LoadedUnitWip>();
  const unitModeOverrides = new Map<string, UnitExecutionMode>();
  for (const unit of effectivePlan.units) {
    if (preCompletedUnitIds.has(unit.id)) continue;
    const rawWip = await ctx.gitRepo.loadUnitWip(unit.id, { generation, planHash: runPlanHash }, ctx.ledger);
    const unitTaskIdSet = taskIdsByUnit.get(unit.id) ?? new Set<string>();
    if (rawWip) {
      if (rawWip.work.some(item => item.kind === 'task' && !unitTaskIdSet.has(item.taskId))) {
        throw new Error(`Unit WIP task binding mismatch for ${unit.id}`);
      }
      preloadedWipByUnit.set(unit.id, rawWip);
      unitModeOverrides.set(unit.id, rawWip.state.mode);
    }
  }

  // Shared global priority work-slot pool across all concurrent Stage 3 units so
  // total running tasks + unit-gate agents never exceeds `spec.agents.concurrency` and
  // the most-serialized remaining critical-path work always wins contested slots.
  const schedulePriorities = computeStage3SchedulePriorities(
    effectivePlan,
    ctx.spec.pipeline.wideUnit,
    unitModeOverrides.size > 0 ? unitModeOverrides : undefined,
  );
  const workerPool = createStage3WorkerPool(ctx.spec.agents.concurrency);
  const apiEvolution = new ApiEvolutionCoordinator(ctx, effectivePlan, schedulePriorities.unitDag);

  // Decouple ready-unit admission from worker capacity for multi-worker runs (`concurrency > 1`):
  // Stage 3 concurrency is globally bounded by `workerPool` and worktrees are acquired lazily upon
  // winning a slot, so every dependency-ready unit can enqueue its next work item immediately.
  // At `concurrency === 1`, keep unit admission serial so a single worker never thrashes warm
  // worktrees/build caches mid-unit between sibling units with zero parallelism gain.
  const unitAdmissionConcurrency =
    ctx.spec.agents.concurrency <= 1 ? 1 : Math.max(1, effectivePlan.units.length);
  await runReadyUnits(
    effectivePlan,
    (unit, signal) => runWithSpan(
      ctx,
      { stage: 3, kind: 'unit', parentSpanId: stageSpanId, unitId: unit.id, label: `Unit ${unit.id}` },
      () => executeUnitBranch({
        ctx: { ...ctx, signal },
        plan: effectivePlan,
        unit,
        apiEvolution,
        workspacePackageNames,
        workerPool,
        schedulePriorities,
        loadedWip: preloadedWipByUnit.get(unit.id),
      }),
    ),
    {
      concurrency: unitAdmissionConcurrency,
      signal: ctx.signal,
      preCompletedUnitIds,
      schedulePriorities,
    },
  );

  const certifiedUnits = effectivePlan.units.map(unit => {
    const cert = ctx.ledger.getUnit(unit.id)?.cert;
    if (!cert || cert.status === 'blocked') throw new Error(`Missing accepted certificate for unit "${unit.id}"`);
    return cert;
  });

  const integratedTasks = effectivePlan.tasks
    .filter((t) => ctx.ledger.getTask(t.id)?.status === 'integrated')
    .map((t) => t.id)
    .sort();

  return {
    integratedTasks,
    certifiedUnits: certifiedUnits.sort((a, b) => a.unitId.localeCompare(b.unitId)),
    safeCuts: ctx.ledger.listSafeCutNames(),
    ...(boundary.kind === 'unit' && boundary.unitId ? { stoppedAtUnit: boundary.unitId } : {}),
  };
}
