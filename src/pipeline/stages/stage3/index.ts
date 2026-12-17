/**
 * Stage 3: Priority-Inversion-Free Unit-Scoped Execution, Two-Tier Concurrency,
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

import { createHash } from 'node:crypto';
import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { parseStopBoundary, type Stage3Output } from '../../runtime/contracts.js';
import { computeEffectiveParallelWidth, computeStage3SchedulePriorities, normalizeSourcePath, type UnitExecutionMode, } from '../../../analysis/index.js';
import { type FrozenPlan, type PromotionReceipt, type UnitCertificate } from '../../../spec/index.js';
import { SandboxService } from '../../../workspace/index.js';
import { ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import { registerUnitPrefixesForPlan } from '../../../agents/unit-prefix.js';
import { createStage3WorkerPool, runReadyUnits } from './ready-units.js';
import { type LoadedUnitWip, executeUnitBranch } from './unit.js';

async function cleanupPublishedUnitWip(ctx: PipelineContext, unitId: string, generation: number): Promise<void> {
  const wip = await ctx.gitRepo.loadUnitWip(unitId, { generation, planHash: ctx.getRunPlanHash() });
  if (!wip) return;
  const operationId = `unit-publish:${createHash('sha256').update(JSON.stringify([ctx.runId, generation, unitId, wip.treeOid])).digest('hex')}`;
  const matches = (receipt: PromotionReceipt): boolean => receipt.kind === 'unit-publish' && receipt.unitId === unitId
    && (receipt.opId === operationId || receipt.gateEvidence.some((gate) => gate.evidence?.['operationId'] === operationId)
      || ctx.ledger.getIntent(receipt.opId)?.candidateTree === wip.treeOid);
  const cert = ctx.ledger.getUnit(unitId)?.cert;
  let published = cert?.treeOid === wip.treeOid;
  if (!published && cert?.commitOid) {
    try {
      published = matches(await ctx.gitRepo.readReceipt(cert.commitOid));
    } catch {
      // Certificates without a Git receipt can still match the legacy tree fallback.
    }
  }
  if (!published) {
    const tip = await ctx.gitRepo.getTipCommit();
    try {
      const receipts = await ctx.gitRepo.listReceiptsSince(wip.state.forkCommit, tip);
      published = receipts.some((entry) => matches(entry.receipt));
    } catch {
      return;
    }
  }
  if (published) await ctx.gitRepo.clearUnitWip(unitId, generation, wip.commitOid);
}

function filterPlanForTargetUnit(plan: FrozenPlan, targetUnitId: string): FrozenPlan {
  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  if (!unitById.has(targetUnitId)) {
    throw new Error(`Stop boundary unit "${targetUnitId}" does not exist in frozen plan`);
  }
  const neededUnits = new Set<string>();
  const visit = (id: string): void => {
    if (neededUnits.has(id)) return;
    neededUnits.add(id);
    for (const dep of unitById.get(id)?.dependsOn ?? []) visit(dep);
  };
  visit(targetUnitId);

  const units = plan.units.filter((u) => neededUnits.has(u.id));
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
export async function runStage3(ctx: PipelineContext, input?: import('../../runtime/context.js').Stage3Input): Promise<Stage3Output> {
  const plan = input?.plan ?? ctx.frozenPlan;
  if (!plan) throw new Error('Stage 3 requires Stage 2 frozenPlan');
  return runWithSpan(
    ctx,
    { stage: 3, kind: 'stage', label: 'Stage 3: Unit-Scoped DAG Build & Certification' },
    (stageSpanId) => runStage3Impl(ctx, plan, stageSpanId),
  );
}

async function runStage3Impl(ctx: PipelineContext, plan: FrozenPlan, stageSpanId: string): Promise<Stage3Output> {
  ctx.progress.setStage(3, 'Stage 3: Unit-Scoped DAG Build & Certification');
  ctx.logger.info('Starting Stage 3: Priority-inversion-free unit-scoped build & certification');

  const boundary = parseStopBoundary(ctx.until);
  const effectivePlan =
    boundary.kind === 'unit' && boundary.unitId
      ? filterPlanForTargetUnit(plan, boundary.unitId)
      : plan;

  // Ensure every unit's Layer 2 prefix carries relevant cross-unit cycleBreaks
  // and seam contracts (idempotent via fingerprint check when already registered
  // in Stage 2 or hydratePersistedState).
  registerUnitPrefixesForPlan(ctx.promptAssembler, plan, {
    charterMd: ctx.charterMd,
    patternsMd: ctx.patternsMd,
    fallbackCycleBreaks: ctx.proposal?.cycleBreaks,
  });

  const skeletonSp = ctx.ledger.getSafePoint('skeleton');
  const baselineCommit = skeletonSp?.commitOid ?? (await ctx.gitRepo.getTipCommit());

  // Start advisory target index (non-blocking if unavailable)
  if (ctx.targetIndex) {
    try {
      const targetMcpUrl = await ctx.targetIndex.start({
        generation: ctx.getGeneration(),
        commitOid: baselineCommit,
      });
      if (targetMcpUrl && ctx.sandbox instanceof SandboxService) {
        try {
          const parsed = new URL(targetMcpUrl);
          if (parsed.port) ctx.sandbox.addAllowedLoopbackPort(Number(parsed.port));
        } catch {
          // Ignore non-URL MCP strings
        }
      }
    } catch (err) {
      ctx.logger.warn(
        `Advisory target index (aamf-kb-target) failed to start; continuing Stage 3 without target KB: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Hydrate already-certified/provisional units & existing safe cuts on resume
  const preCompletedUnitIds = new Set<string>();
  const certifiedUnitsMap = new Map<string, UnitCertificate>();
  const safeCuts: string[] = [];
  const cutCounter = { value: 0 };

  for (const sp of ctx.ledger.listSafePoints()) {
    if (sp.kind === 'cut' && sp.name.startsWith('cut-')) {
      const idx = Number.parseInt(sp.name.slice('cut-'.length), 10);
      if (Number.isFinite(idx) && idx > cutCounter.value) cutCounter.value = idx;
      safeCuts.push(sp.name);
    }
  }

  for (const unit of effectivePlan.units) {
    const row = ctx.ledger.getUnit(unit.id);
    if (row?.cert && (row.status === 'certified' || row.status === 'provisional')) {
      const refCommit = await ctx.gitRepo.getUnitTip(unit.id);
      if (refCommit || row.certCommit) {
        await cleanupPublishedUnitWip(ctx, unit.id, ctx.getGeneration());
        // Ensure source-file obligations are discharged on resume (e.g. crash right after Git CAS)
        const unitSources = new Set(unit.sourceFiles.map((f) => normalizeSourcePath(f)));
        for (const ob of ctx.obligationLedger.list({ status: 'open' })) {
          if (ob.kind === 'source-file' && (ob.unitId === unit.id || unitSources.has(normalizeSourcePath(ob.subject)))) {
            const updated = ctx.obligationLedger.discharge(ob.id, {
              kind: 'unit-certificate',
              treeOid: row.cert.treeOid,
              unitId: unit.id,
              unitVersion: row.cert.unitVersion,
              certCommitOid: row.cert.commitOid,
              evidenceClass: row.cert.evidenceClass,
              status: row.cert.status,
              summary: `Recovered unit "${unit.id}@v${row.cert.unitVersion}" (${row.cert.status}) from authoritative certificate`,
            });
            ctx.ledger.upsertObligation(ctx.getGeneration(), updated);
          }
        }
        // Mirror any provisional openAuditDebt into in-memory ObligationLedger if missing
        for (const debt of row.cert.openAuditDebt ?? []) {
          const obId = `audit-debt:${unit.id}:${debt.id}`;
          if (!ctx.obligationLedger.get(obId)) {
            const seeded = ctx.obligationLedger.seed([
              {
                id: obId,
                kind: 'audit-debt',
                subject: `[${debt.category}] ${debt.filePath ?? unit.targetPath}: ${debt.message}`,
                unitId: unit.id,
              },
            ]);
            for (const rec of seeded) ctx.ledger.upsertObligation(ctx.getGeneration(), rec);
          }
        }
        preCompletedUnitIds.add(unit.id);
        certifiedUnitsMap.set(unit.id, row.cert);
        ctx.progress.onUnitCertified(
          unit.id,
          row.cert.status === 'provisional' ? 'provisional' : 'certified',
        );
      }
    }
  }
  for (const task of effectivePlan.tasks) {
    if (ctx.ledger.getTask(task.id)?.status === 'integrated') {
      ctx.progress.onTaskCompleted(task.id, task.unitId);
    }
  }
  await ctx.progress.writeSnapshot(ctx.stateDir);

  const apiEvolution = new ApiEvolutionCoordinator(ctx, effectivePlan);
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
    const rawWip = await ctx.gitRepo.loadUnitWip(unit.id, { generation, planHash: runPlanHash });
    const unitTaskIdSet = taskIdsByUnit.get(unit.id) ?? new Set<string>();
    if (rawWip && rawWip.state.completedTaskIds.every((id) => unitTaskIdSet.has(id))) {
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

  // Decouple ready-unit admission from worker capacity for multi-worker runs (`concurrency > 1`):
  // Stage 3 concurrency is globally bounded by `workerPool` and worktrees are acquired lazily upon
  // winning a slot, so every dependency-ready unit can enqueue its next work item immediately.
  // At `concurrency === 1`, keep unit admission serial so a single worker never thrashes warm
  // worktrees/build caches mid-unit between sibling units with zero parallelism gain.
  const unitAdmissionConcurrency =
    ctx.spec.agents.concurrency <= 1 ? 1 : Math.max(1, effectivePlan.units.length);
  const unitCerts = await runReadyUnits(
    effectivePlan,
    (unit) => runWithSpan(
      ctx,
      { stage: 3, kind: 'unit', parentSpanId: stageSpanId, unitId: unit.id, label: `Unit ${unit.id}` },
      () => executeUnitBranch({
        ctx,
        plan: effectivePlan,
        unit,
        apiEvolution,
        safeCuts,
        cutCounter,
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
      wideUnitThresholds: ctx.spec.pipeline.wideUnit,
      schedulePriorities,
    },
  );

  for (const [uid, cert] of unitCerts) {
    certifiedUnitsMap.set(uid, cert);
  }
  // Refresh from authoritative ledger so any upstream certificates upgraded via
  // ApiEvolutionCoordinator during downstream execution are reflected accurately.
  for (const unit of effectivePlan.units) {
    const latestCert = ctx.ledger.getUnit(unit.id)?.cert;
    if (latestCert) {
      certifiedUnitsMap.set(unit.id, latestCert);
    }
  }

  const integratedTasks = effectivePlan.tasks
    .filter((t) => ctx.ledger.getTask(t.id)?.status === 'integrated')
    .map((t) => t.id)
    .sort();

  const output: Stage3Output = {
    integratedTasks,
    certifiedUnits: [...certifiedUnitsMap.values()].sort((a, b) => a.unitId.localeCompare(b.unitId)),
    safeCuts,
    ...(boundary.kind === 'unit' && boundary.unitId ? { stoppedAtUnit: boundary.unitId } : {}),
  };
  ctx.stage3 = output;
  await ctx.progress.writeSnapshot(ctx.stateDir);
  return output;
}
