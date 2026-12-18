import { randomUUID } from 'node:crypto';
import type { PipelineContext } from '../../runtime/context.js';
import {
  ApiEvolutionBudget,
  computeUnitApiEvolutionCeiling,
  type ApiEvolutionCoordinator,
} from '../../units/api-evolution.js';
import { UnitRevisions } from '../../units/revision.js';
import type { Stage3SchedulePriorities, WorkPriorityKey } from '../../../analysis/index.js';
import { buildUnitWiringDepConstraints } from '../../../languages/wiring.js';
import type { CompilationUnitSpec, FrozenPlan, UnitCertificate } from '../../../spec/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import { ensureDir } from '../../../util/fs.js';
import { bestEffortCleanup } from '../../../util/error-policy.js';
import { runUnitGateOnBranch } from './certification.js';
import { runUnitTaskDag, type Stage3WorkerLease, type Stage3WorkerPool } from './ready-units.js';
import { acceptVerifiedTask, runTaskOnUnitBranch } from './task.js';
import {
  readUnitDependencyVersions,
  rebaseUnitWorktreeOntoFreshTip,
  recoverLoadedUnitWip,
  type LoadedUnitWip,
  type UnitExecutionHandle,
} from './unit-lifecycle.js';
import { publishCertifiedUnit, type PublishableUnitGateOutcome } from './unit-publish.js';
import { runWideUnitPhases } from './unit-wide.js';

export type { LoadedUnitWip };

interface UnitExecutionInput {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly workspacePackageNames: readonly string[];
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly loadedWip?: LoadedUnitWip;
}

export async function executeUnitBranch(input: UnitExecutionInput): Promise<UnitCertificate> {
  const handle = createUnitExecutionHandle(input);
  const policy = handle.ctx.migrationPolicy;

  try {
    if (input.loadedWip) {
      await recoverLoadedUnitWip(handle, input.loadedWip);
    }

    const progress = handle.revisions.progress;
    const phases = policy.unit.transitions({
      mode: handle.effectiveMode,
      tasks: handle.unitTasks,
      completedTasks: progress.tasks,
      spineDone: progress.spineDone,
      integrateDone: progress.integrateDone,
    });
    if (phases.at(-1) !== 'certify') throw new Error(`Unit "${handle.unit.id}" has no certification phase`);
    if (handle.effectiveMode === 'wide-unit') {
      if (phases.length > 1) await runWideUnitPhases(handle, phases);
    } else if (phases.includes('leaves')) {
      await runStatefulUnitLeavesPhase(handle);
    }

    const gateOutcome = await runUnitCertifyPhase(handle);
    await handle.acquireOrYieldUnitSlot(
      handle.schedulePriorities.getUnitGatePriority(handle.unit.id, 'publish'),
      handle.releaseUnitLease,
    );
    return await publishCertifiedUnit(handle, gateOutcome);
  } finally {
    try {
      await handle.releaseUnitLease();
    } finally {
      handle.releaseUnitSlot();
    }
  }
}

function createUnitExecutionHandle(input: UnitExecutionInput): UnitExecutionHandle {
  const {
    ctx, plan, unit, apiEvolution,
    workspacePackageNames, workerPool, schedulePriorities, loadedWip,
  } = input;
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const wiringOptions = buildUnitWiringDepConstraints(plan, unit);
  const unitScheduleInfo = schedulePriorities.unitsById.get(unit.id);
  if (!unitScheduleInfo) {
    throw new Error(`Missing Stage 3 schedule info for unit "${unit.id}"`);
  }
  const unitTasks = unitScheduleInfo.orderedTasks;
  const modeDecision = unitScheduleInfo.modeDecision;

  const effectiveMode = modeDecision.mode;
  const effectiveZeroSpine = loadedWip?.state.zeroSpine ?? modeDecision.zeroSpine ?? false;
  const revisions = new UnitRevisions(
    input => ctx.gitRepo.saveUnitWip({ ...input, ledger: ctx.ledger }), effectiveZeroSpine, loadedWip,
  );

  let unitLease: WorktreeLease | undefined;
  let unitSlot: Stage3WorkerLease | undefined;
  let baseInitPromise: Promise<void> | undefined;

  const releaseUnitSlot = (): void => {
    const active = unitSlot;
    unitSlot = undefined;
    active?.release();
  };

  const acquireOrYieldUnitSlot = async (
    priority: WorkPriorityKey,
    onBeforeWait?: () => Promise<void> | void,
  ): Promise<Stage3WorkerLease> => {
    if (unitSlot) {
      try {
        await unitSlot.yieldTo(priority, ctx.signal, onBeforeWait);
        return unitSlot;
      } catch (err) {
        unitSlot = undefined;
        throw err;
      }
    }
    const acquired = await workerPool.acquire(priority, ctx.signal, onBeforeWait);
    unitSlot = acquired;
    return acquired;
  };

  const ensureBaseInitialized = (): Promise<void> => {
    if (!baseInitPromise) {
      baseInitPromise = (async () => {
        ctx.logger.info(
          `Stage 3 starting unit "${unit.id}" in ${effectiveMode} mode (${unitTasks.length} task(s), ~${modeDecision.totalEstimatedLines} lines, maxWidth=${modeDecision.maxParallelWidth}, cpTail=${unitScheduleInfo.unitCriticalPathTail}, serialSteps=${unitScheduleInfo.unitSerialStepsTail})`,
        );
        const existingUnitRow = ctx.ledger.getUnit(unit.id);
        ctx.ledger.upsertUnit(generation, {
          unitId: unit.id,
          packageName: existingUnitRow?.packageName ?? unit.packageName,
          targetPath: unit.targetPath,
          status: 'in-progress',
          ...(existingUnitRow?.unitVersion ? { unitVersion: existingUnitRow.unitVersion } : {}),
          ...(existingUnitRow?.unitCommit ? { unitCommit: existingUnitRow.unitCommit } : {}),
          execution: {
            mode: effectiveMode,
            maxParallelWidth: modeDecision.maxParallelWidth,
            zeroSpine: effectiveZeroSpine,
          },
        });

        if (!loadedWip) {
          const dependencyVersions = await readUnitDependencyVersions(ctx, unit);
          const forkCommit = ctx.ledger.getHead();
          revisions.start({
            version: 1, runId: ctx.runId, generation, planHash: runPlanHash, unitId: unit.id,
            mode: effectiveMode, zeroSpine: effectiveZeroSpine, dependencyVersions,
            forkCommit, forkTreeOid: await ctx.gitRepo.getCommitTree(forkCommit), updatedAt: new Date().toISOString(),
          });
        }
      })();
    }
    return baseInitPromise;
  };

  const ensureUnitLease = async (overrideTreeOid?: string): Promise<WorktreeLease> => {
    await ensureBaseInitialized();
    const targetTreeOid = overrideTreeOid || revisions.treeOid;
    if (unitLease) return unitLease;
    const acquired = await ctx.worktreePool.acquire(revisions.state.forkCommit, {
      leaseId: `unit-${unit.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-${randomUUID().slice(0, 6)}`,
      cacheSeed: ctx.languagePack.cacheSeed,
      cacheKey: ctx.cacheKey,
    });
    try {
      if (acquired.cacheDir) await ensureDir(acquired.cacheDir);
      if (targetTreeOid !== revisions.state.forkTreeOid) {
        await ctx.gitRepo.materializeTreeToDir(targetTreeOid, acquired.path);
      }
      unitLease = acquired;
      return acquired;
    } catch (err) {
      await bestEffortCleanup(
        `release unit lease for ${unit.id} after acquisition failure`,
        () => acquired.release(),
        ctx.logger,
      );
      throw err;
    }
  };

  const releaseUnitLease = async (): Promise<void> => {
    const active = unitLease;
    unitLease = undefined;
    if (active) await active.release();
  };

  const withTempUnitLease = async <T>(
    baseCommit: string,
    tag: string,
    fn: (tempLease: WorktreeLease) => Promise<T>,
  ): Promise<T> => {
    const tempLease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `unit-${unit.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-${tag}-${randomUUID().slice(0, 6)}`,
      cacheSeed: ctx.languagePack.cacheSeed,
      cacheKey: ctx.cacheKey,
    });
    try {
      if (tempLease.cacheDir) await ensureDir(tempLease.cacheDir);
      return await fn(tempLease);
    } finally {
      await tempLease.release();
    }
  };

  const onUnitRebased = async (activeTreeOid: string): Promise<{ readonly rebasedTreeOid: string }> => {
    const activeLease = await ensureUnitLease(activeTreeOid);
    const preRebaseDeps = await readUnitDependencyVersions(ctx, unit);
    const rebased = await rebaseUnitWorktreeOntoFreshTip(
      ctx, unit, revisions.state.forkTreeOid, activeTreeOid, activeLease.path,
    );
    await revisions.rebase(rebased.rebasedTreeOid, `aamf: unit-wip ${unit.id} rebase on api evolution`, {
      forkCommit: rebased.newBaseCommit, forkTreeOid: rebased.newBaseTreeOid, dependencyVersions: preRebaseDeps,
    });
    return { rebasedTreeOid: rebased.rebasedTreeOid };
  };

  const unitApiBudget = new ApiEvolutionBudget(
    unit.id,
    computeUnitApiEvolutionCeiling(unit, ctx.spec.verification.maxApiEvolutionsPerUnit),
  );

  return {
    ctx, plan, unit, generation, runPlanHash, effectiveMode, effectiveZeroSpine,
    unitTasks, revisions, wiringOptions, apiEvolution, unitApiBudget,
    workspacePackageNames, workerPool, schedulePriorities,
    getUnitLease: () => unitLease,
    ensureBaseInitialized,
    ensureUnitLease,
    releaseUnitLease,
    acquireOrYieldUnitSlot,
    releaseUnitSlot,
    withTempUnitLease,
    onUnitRebased,
  };
}

async function runStatefulUnitLeavesPhase(handle: UnitExecutionHandle): Promise<void> {
  const {
    ctx, plan, unit, unitTasks, revisions, apiEvolution, unitApiBudget,
    workspacePackageNames, schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease,
    ensureUnitLease, onUnitRebased,
  } = handle;
  await runUnitTaskDag(unitTasks, async (task) => {
    const taskPriority = schedulePriorities.getStatefulTaskPriority(unit.id, task.id, revisions.progress.tasks);
    ctx.logger.debug(
      `Stage 3 scheduling stateful task "${task.id}" in unit "${unit.id}" (cpTail=${taskPriority.criticalPathTail}, serialSteps=${taskPriority.remainingSerialSteps})`,
    );
    await acquireOrYieldUnitSlot(taskPriority, releaseUnitLease);
    const lease = await ensureUnitLease();
    const taskRes = await runTaskOnUnitBranch({
      ctx,
      plan,
      unit,
      task,
      worktreePath: lease.path,
      env: lease.env,
      cacheDir: lease.cacheDir,
      allowedWritePaths: [unit.targetPath],
      checkpointTreeOid: revisions.treeOid,
      apiEvolution,
      apiBudget: unitApiBudget,
      onUnitRebased,
      workspacePackageNames,
    });
    await acceptVerifiedTask(handle, 'task', task.id, taskRes);
  }, { unitId: unit.id, signal: ctx.signal, completed: revisions.progress.tasks });
}

async function runUnitCertifyPhase(handle: UnitExecutionHandle): Promise<PublishableUnitGateOutcome> {
  const {
    ctx, plan, unit, revisions, apiEvolution, unitApiBudget, workspacePackageNames,
    workerPool, schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease,
    ensureBaseInitialized, ensureUnitLease, releaseUnitSlot, withTempUnitLease,
    onUnitRebased,
  } = handle;
  await acquireOrYieldUnitSlot(
    schedulePriorities.getUnitGatePriority(unit.id, 'gate-init'),
    releaseUnitLease,
  );
  await ensureBaseInitialized();

  const { auditedFileBlobs } = revisions.progress;
  return runUnitGateOnBranch({
    ctx,
    plan,
    unit,
    ensureLease: ensureUnitLease,
    releaseLease: releaseUnitLease,
    acquireOrYieldSlot: acquireOrYieldUnitSlot,
    releaseSlot: releaseUnitSlot,
    currentTreeOid: revisions.treeOid,
    apiEvolution,
    apiBudget: unitApiBudget,
    onUnitRebased,
    onUnitTreeUpdated: async (updatedTreeOid, reason, auditState) => {
      await revisions.repair(updatedTreeOid, `aamf: unit-wip ${unit.id} ${reason}`, auditState);
    },
    auditWip: revisions.state.auditWip,
    saveAuditWip: async (auditState) => {
      await revisions.repair(revisions.treeOid, `aamf: unit-wip ${unit.id} audit-${auditState.round}`, auditState);
    },
    withIsolatedLease: (baseTreeOid, fn) => withTempUnitLease(revisions.state.forkCommit, 'audit-repair', async (lease) => {
      await ctx.gitRepo.materializeTreeToDir(baseTreeOid, lease.path);
      return fn(lease);
    }),
    workspacePackageNames,
    ...(Object.keys(auditedFileBlobs).length > 0 ? { auditedFileBlobs } : {}),
    workerPool,
    schedulePriorities,
  });
}
