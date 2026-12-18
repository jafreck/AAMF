import { randomUUID } from 'node:crypto';
import type { PipelineContext } from '../../runtime/context.js';
import {
  ApiEvolutionBudget,
  computeUnitApiEvolutionCeiling,
  type ApiEvolutionCoordinator,
} from '../../units/api-evolution.js';
import { UnitBranch } from '../../units/branch.js';
import type { Stage3SchedulePriorities, WorkPriorityKey } from '../../../analysis/index.js';
import { buildUnitWiringDepConstraints } from '../../../languages/wiring.js';
import { getMigrationPolicy, type UnitPhase } from '../../../policy/index.js';
import type { CompilationUnitSpec, FrozenPlan, UnitCertificate } from '../../../spec/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import { ensureDir } from '../../../util/fs.js';
import { bestEffortCleanup } from '../../../util/error-policy.js';
import { runUnitGateOnBranch } from './certification.js';
import type { Stage3WorkerLease, Stage3WorkerPool } from './ready-units.js';
import { finalizeVerifiedTask, runTaskOnUnitBranch } from './task.js';
import {
  backfillDependencyVersions,
  readUnitDependencyVersions,
  rebaseUnitWorktreeOntoFreshTip,
  recoverLoadedUnitWip,
  refreshUnitUpstreamTargetContext,
  type LoadedUnitWip,
  type UnitExecutionHandle,
} from './unit-lifecycle.js';
import { publishCertifiedUnit, type PublishableUnitGateOutcome } from './unit-publish.js';
import {
  runWideUnitIntegratePhase,
  runWideUnitLeavesPhase,
  runWideUnitSpinePhase,
} from './unit-wide.js';

export type { LoadedUnitWip };

interface UnitExecutionInput {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly safeCuts: string[];
  readonly cutCounter: { value: number };
  readonly workspacePackageNames: readonly string[];
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly loadedWip?: LoadedUnitWip;
}

export async function executeUnitBranch(input: UnitExecutionInput): Promise<UnitCertificate> {
  const handle = createUnitExecutionHandle(input);
  const policy = getMigrationPolicy(handle.ctx);

  try {
    if (input.loadedWip) {
      await recoverLoadedUnitWip(handle, input.loadedWip);
    }

    const phases: readonly UnitPhase[] = [
      ...policy.unit.transitions({
        mode: handle.effectiveMode,
        tasks: handle.unitTasks,
        completedTasks: handle.branch.completedTaskIds,
        spineDone: handle.branch.spineDone,
        integrateDone: handle.branch.integrateDone,
      }),
      'publish',
    ];

    let gateOutcome: PublishableUnitGateOutcome | undefined;
    let certificate: UnitCertificate | undefined;

    for (const phase of phases) {
      switch (phase) {
        case 'spine':
          await runWideUnitSpinePhase(handle);
          break;
        case 'leaves':
          if (handle.effectiveMode === 'stateful-unit-branch') {
            await runStatefulUnitLeavesPhase(handle);
          } else {
            await runWideUnitLeavesPhase(handle);
          }
          break;
        case 'integrate':
          await runWideUnitIntegratePhase(handle);
          break;
        case 'certify':
          gateOutcome = await runUnitCertifyPhase(handle);
          break;
        case 'publish':
          await handle.acquireOrYieldUnitSlot(
            handle.schedulePriorities.getUnitGatePriority(handle.unit.id, 'publish'),
            handle.releaseUnitLease,
          );
          certificate = await publishCertifiedUnit(handle, gateOutcome!);
          break;
      }
    }

    return certificate!;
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
    ctx, plan, unit, apiEvolution, safeCuts, cutCounter,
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
  const unitTaskIdSet = new Set(unitTasks.map((t) => t.id));
  const modeDecision = unitScheduleInfo.modeDecision;

  const policy = getMigrationPolicy(ctx);
  const effectiveMode = policy.unit.resolveMode(modeDecision.mode, loadedWip?.state.mode);
  const effectiveZeroSpine =
    effectiveMode === 'wide-unit'
    && modeDecision.mode === 'wide-unit'
    && modeDecision.zeroSpine === true;

  const state = {
    pinnedDependencyVersions: {} as Record<string, string>,
    currentUnitCommit: loadedWip ? loadedWip.commitOid : '',
    currentUnitTreeOid: loadedWip ? loadedWip.treeOid : '',
  };
  const branch = new UnitBranch({ saveUnitWip: input => ctx.gitRepo.saveUnitWip({ ...input, ledger: ctx.ledger }) }, unit.id, effectiveMode, loadedWip, {
    runId: ctx.runId,
    generation,
    planHash: runPlanHash,
    forkCommit: loadedWip ? loadedWip.state.forkCommit : '',
    forkTreeOid: loadedWip ? loadedWip.state.forkTreeOid : '',
    spineDone: effectiveZeroSpine,
  });

  const persistWipCheckpoint: UnitExecutionHandle['persistWipCheckpoint'] = async (treeOid, subject, overrides) => {
    branch.setFork(overrides?.forkCommit ?? branch.forkCommit, overrides?.forkTreeOid ?? branch.forkTreeOid);
    return branch.save(treeOid, subject, overrides);
  };

  const refreshUpstreamTargetContext = (treeOid: string) =>
    refreshUnitUpstreamTargetContext(ctx, plan, unit, treeOid);

  let unitLease: WorktreeLease | undefined;
  let unitSlot: Stage3WorkerLease | undefined;
  let baseInitialized = loadedWip !== undefined;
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

        if (!baseInitialized) {
          const rawPinned = await readUnitDependencyVersions(ctx, unit, '');
          branch.setForkCommit(await ctx.gitRepo.getTipCommit());
          branch.setForkTree(await ctx.gitRepo.getCommitTree(branch.forkCommit));
          state.pinnedDependencyVersions = backfillDependencyVersions(rawPinned, branch.forkCommit);
          state.currentUnitCommit = branch.forkCommit;
          state.currentUnitTreeOid = branch.forkTreeOid;
          baseInitialized = true;
        }
        await refreshUpstreamTargetContext(state.currentUnitTreeOid);
      })();
    }
    return baseInitPromise;
  };

  const ensureUnitLease = async (overrideTreeOid?: string): Promise<WorktreeLease> => {
    await ensureBaseInitialized();
    const targetTreeOid = overrideTreeOid || state.currentUnitTreeOid;
    if (unitLease) return unitLease;
    const acquired = await ctx.worktreePool.acquire(branch.forkCommit, {
      leaseId: `unit-${unit.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-${randomUUID().slice(0, 6)}`,
      cacheSeed: ctx.languagePack.cacheSeed,
      cacheKey: ctx.cacheKey,
    });
    try {
      if (acquired.cacheDir) await ensureDir(acquired.cacheDir);
      if (targetTreeOid !== branch.forkTreeOid) {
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
    const preRebaseDeps = await readUnitDependencyVersions(ctx, unit, '');
    const rebased = await rebaseUnitWorktreeOntoFreshTip(
      ctx, unit, branch.forkTreeOid, activeTreeOid, activeLease.path,
    );
    branch.setForkCommit(rebased.newBaseCommit);
    branch.setForkTree(rebased.newBaseTreeOid);
    state.currentUnitTreeOid = rebased.rebasedTreeOid;
    state.pinnedDependencyVersions = backfillDependencyVersions(preRebaseDeps, branch.forkCommit);
    state.currentUnitCommit = branch.checkpoint.commit !== undefined
      ? await persistWipCheckpoint(state.currentUnitTreeOid, `aamf: unit-wip ${unit.id} rebase on api evolution`)
      : rebased.newBaseCommit;
    await refreshUpstreamTargetContext(state.currentUnitTreeOid);
    return { rebasedTreeOid: state.currentUnitTreeOid };
  };

  const unitApiBudget = new ApiEvolutionBudget(
    unit.id,
    computeUnitApiEvolutionCeiling(unit, ctx.spec.verification.maxApiEvolutionsPerUnit),
  );

  return {
    ctx, plan, unit, generation, runPlanHash, effectiveMode, effectiveZeroSpine,
    unitTasks, unitTaskIdSet, branch, state, wiringOptions, apiEvolution, unitApiBudget,
    workspacePackageNames, workerPool, schedulePriorities, safeCuts, cutCounter,
    getUnitLease: () => unitLease,
    ensureBaseInitialized,
    ensureUnitLease,
    releaseUnitLease,
    acquireOrYieldUnitSlot,
    releaseUnitSlot,
    withTempUnitLease,
    persistWipCheckpoint,
    refreshUpstreamTargetContext,
    onUnitRebased,
  };
}

async function runStatefulUnitLeavesPhase(handle: UnitExecutionHandle): Promise<void> {
  const {
    ctx, plan, unit, generation, unitTasks, branch, state, apiEvolution, unitApiBudget,
    workspacePackageNames, schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease,
    ensureUnitLease, persistWipCheckpoint, onUnitRebased,
  } = handle;
  const completedTaskSet = branch.completedTaskIds;

  for (const task of unitTasks) {
    if (completedTaskSet.has(task.id)) continue;
    const taskPriority = schedulePriorities.getStatefulTaskPriority(unit.id, task.id, completedTaskSet);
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
      checkpointTreeOid: state.currentUnitTreeOid,
      apiEvolution,
      apiBudget: unitApiBudget,
      onUnitRebased,
      workspacePackageNames,
    });
    const candidateCompleted = [...completedTaskSet, task.id];
    const candidateDischarged = new Set(branch.dischargedObligations);
    for (const obId of taskRes.dischargedObligationIds) candidateDischarged.add(obId);
    const candidateAuditedBlobs = taskRes.auditedFileBlobs
      ? { ...branch.auditedFileBlobs, ...taskRes.auditedFileBlobs }
      : { ...branch.auditedFileBlobs };
    state.currentUnitCommit = await persistWipCheckpoint(
      taskRes.treeOid,
      `aamf: unit ${unit.id} task ${task.id}`,
      {
        completedTaskIds: candidateCompleted,
        dischargedObligationIds: [...candidateDischarged],
        auditedFileBlobs: candidateAuditedBlobs,
      },
    );
    branch.completeTask(task.id);
    for (const obId of taskRes.dischargedObligationIds) branch.discharge(obId);
    if (taskRes.auditedFileBlobs) branch.recordAuditedBlobs(taskRes.auditedFileBlobs);
    state.currentUnitTreeOid = taskRes.treeOid;
    await finalizeVerifiedTask({
      ctx,
      generation,
      unitId: unit.id,
      taskId: task.id,
      res: taskRes,
      checkpointTreeOid: state.currentUnitTreeOid,
    });
  }
}

async function runUnitCertifyPhase(handle: UnitExecutionHandle): Promise<PublishableUnitGateOutcome> {
  const {
    ctx, plan, unit, branch, state, apiEvolution, unitApiBudget, workspacePackageNames,
    workerPool, schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease,
    ensureBaseInitialized, ensureUnitLease, releaseUnitSlot, withTempUnitLease,
    persistWipCheckpoint, onUnitRebased,
  } = handle;
  await acquireOrYieldUnitSlot(
    schedulePriorities.getUnitGatePriority(unit.id, 'gate-init'),
    releaseUnitLease,
  );
  await ensureBaseInitialized();

  const gateOutcome = await runUnitGateOnBranch({
    ctx,
    plan,
    unit,
    ensureLease: ensureUnitLease,
    releaseLease: releaseUnitLease,
    acquireOrYieldSlot: acquireOrYieldUnitSlot,
    releaseSlot: releaseUnitSlot,
    currentTreeOid: state.currentUnitTreeOid,
    apiEvolution,
    apiBudget: unitApiBudget,
    onUnitRebased,
    onUnitTreeUpdated: async (updatedTreeOid, reason, auditState) => {
      state.currentUnitTreeOid = updatedTreeOid;
      if (auditState) branch.setAuditWip(auditState);
      state.currentUnitCommit = await persistWipCheckpoint(
        updatedTreeOid,
        `aamf: unit-wip ${unit.id} ${reason}`,
        auditState ? { auditWip: auditState } : undefined,
      );
    },
    ...(branch.auditWip ? { auditWip: branch.auditWip } : {}),
    saveAuditWip: async (auditState) => {
      branch.setAuditWip(auditState);
      state.currentUnitCommit = await persistWipCheckpoint(
        state.currentUnitTreeOid,
        `aamf: unit-wip ${unit.id} audit-${auditState.round}`,
        { auditWip: auditState },
      );
    },
    withIsolatedLease: (baseTreeOid, fn) => withTempUnitLease(branch.forkCommit, 'audit-repair', async (lease) => {
      await ctx.gitRepo.materializeTreeToDir(baseTreeOid, lease.path);
      return fn(lease);
    }),
    workspacePackageNames,
    ...(Object.keys(branch.auditedFileBlobs).length > 0 ? { auditedFileBlobs: branch.auditedFileBlobs } : {}),
    workerPool,
    schedulePriorities,
  });
  state.currentUnitTreeOid = gateOutcome.treeOid;
  return gateOutcome;
}
