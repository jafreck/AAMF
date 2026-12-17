import { randomUUID } from 'node:crypto';
import type { PipelineContext } from '../../runtime/context.js';
import type { ApiEvolutionBudget, ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import { UnitRepairEngine } from '../../units/repair.js';
import { applyTemporaryUnitWiring } from '../../units/wiring.js';
import type { ApiChangeRequest } from '../../../agents/index.js';
import { buildUnitWiringDepConstraints, type DeclarativeWiringOptions } from '../../../languages/wiring.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import {
  asTreeOid,
  type CompilationUnitSpec,
  type DeclarativeWiringDelta,
  type FrozenPlan,
  type GateResult,
  type TaskSpec,
} from '../../../spec/index.js';
import {
  buildDiagnosticPack,
  formatDiagnosticExcerpt,
  withVerificationTree,
} from '../../../verification/index.js';
import { runRecordedGateExecution } from '../../../verification/workspace/ledger.js';
import { runWithSpan } from '../../runtime/context.js';
import { verificationService, workspaceTreeGuard } from '../../../verification/workspace/gates.js';
import { CandidateWorkspace, StaleUnitEpochError, UnitLocalMergeQueue } from '../../../workspace/index.js';
import { authoredDeltaFromDiffs, isPathInsidePrefix, overlayScopedDelta } from '../../../workspace/paths.js';
import { ensureDir } from '../../../util/fs.js';
import {
  StepBDrainStopError,
  type RunTaskOnBranchInput,
  type RunTaskOnBranchResult,
} from './task-context.js';
import { baselineRepairs } from './task-wiring.js';

export interface RunAndMergeStepBLeafInput {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly task: TaskSpec;
  readonly generation: number;
  readonly localQueue: UnitLocalMergeQueue;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly apiBudget: ApiEvolutionBudget;
  readonly workspacePackageNames: readonly string[];
  readonly getPriorLeafWiringDeltas: () => readonly DeclarativeWiringDelta[];
  readonly rebaseUnitStepB: () => Promise<{ readonly treeOid: string; readonly epoch: number }>;
  readonly evolveLocalSpine: (
    requestingTaskId: string,
    req: ApiChangeRequest,
  ) => Promise<{
    readonly merged: boolean;
    readonly treeOid?: string;
    readonly epoch?: number;
    readonly changelogDiff?: string;
    readonly error?: string;
  }>;
  readonly onPersistLeafMerge: (leafRes: RunTaskOnBranchResult, nextTreeOid: string) => Promise<string>;
  readonly onPersistBaselineRepair?: (treeOid: string) => Promise<string>;
  readonly shouldStop?: () => boolean;
}

export async function runAndMergeStepBLeafWithDriver(
  input: RunAndMergeStepBLeafInput,
  drivers: {
    readonly runTask: (taskInput: RunTaskOnBranchInput) => Promise<RunTaskOnBranchResult>;
    readonly finalizeTask: (params: {
      readonly ctx: PipelineContext;
      readonly generation: number;
      readonly unitId: string;
      readonly taskId: string;
      readonly res: RunTaskOnBranchResult;
      readonly checkpointTreeOid: string;
    }) => Promise<void>;
  },
): Promise<void> {
  const {
    ctx, plan, unit, task, generation, localQueue, apiEvolution, apiBudget,
    workspacePackageNames, getPriorLeafWiringDeltas, rebaseUnitStepB,
    evolveLocalSpine, onPersistLeafMerge, onPersistBaselineRepair, shouldStop,
  } = input;
  const policyEngine = getMigrationPolicy(ctx);
  const wiringOptions = buildUnitWiringDepConstraints(plan, unit);
  const maxEpochRetries = apiBudget.maxEvolutions + 2;
  const tip = localQueue.getTip();
  const leafState = { epoch: tip.epoch, baseTreeOid: tip.treeOid };
  const leafAllowedPaths = task.ownedPaths.length > 0 ? task.ownedPaths : [unit.targetPath];
  const leafLease = await ctx.worktreePool.acquire(tip.forkCommit, {
    leaseId: `leaf-${task.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-${randomUUID().slice(0, 6)}`,
    cacheSeed: ctx.languagePack.cacheSeed,
    cacheKey: ctx.cacheKey,
  });
  if (leafLease.cacheDir) await ensureDir(leafLease.cacheDir);

  try {
    const stepBOnUnitRebased = async (): Promise<{ readonly rebasedTreeOid: string }> => {
      const res = await rebaseUnitStepB();
      leafState.baseTreeOid = res.treeOid;
      leafState.epoch = res.epoch;
      await ctx.gitRepo.materializeTreeToDir(leafState.baseTreeOid, leafLease.path);
      return { rebasedTreeOid: leafState.baseTreeOid };
    };
    const stepBOnLocalSpineEvolution = async (req: ApiChangeRequest) => {
      const res = await evolveLocalSpine(task.id, req);
      if (!res.merged || !res.treeOid || res.epoch === undefined) {
        return { merged: false, ...(res.error ? { error: res.error } : {}) };
      }
      leafState.baseTreeOid = res.treeOid;
      leafState.epoch = res.epoch;
      await ctx.gitRepo.materializeTreeToDir(leafState.baseTreeOid, leafLease.path);
      return {
        merged: true,
        rebasedTreeOid: res.treeOid,
        ...(res.changelogDiff ? { changelogDiff: res.changelogDiff } : {}),
      };
    };

    const runLeafTask = (
      initialMaterialized?: RunTaskOnBranchInput['initialMaterialized'],
      withBaselineRepair = false,
    ) => drivers.runTask({
      ctx,
      plan,
      unit,
      task,
      worktreePath: leafLease.path,
      env: leafLease.env,
      cacheDir: leafLease.cacheDir,
      allowedWritePaths: leafAllowedPaths,
      checkpointTreeOid: leafState.baseTreeOid,
      apiEvolution,
      apiBudget,
      onUnitRebased: stepBOnUnitRebased,
      onLocalSpineEvolution: stepBOnLocalSpineEvolution,
      workspacePackageNames,
      getPriorLeafWiringDeltas,
      shouldStop,
      ...(initialMaterialized ? { initialMaterialized } : {}),
      ...(withBaselineRepair
        ? {
            onBaselineRepair: createStepBBaselineRepairHandler({
              ctx, plan, unit, task, localQueue, leafLease, leafState,
              getPriorLeafWiringDeltas, wiringOptions, onPersistBaselineRepair,
            }),
          }
        : {}),
    });

    await ctx.gitRepo.materializeTreeToDir(leafState.baseTreeOid, leafLease.path);
    let activeLeafRes = await runLeafTask(undefined, true);

    for (let epochAttempt = 0; epochAttempt <= maxEpochRetries; epochAttempt++) {
      try {
        const merged = await localQueue.mergeLeafDelta({
          taskId: task.id,
          baseTreeOid: leafState.baseTreeOid,
          leafTreeOid: activeLeafRes.treeOid,
          ownedPaths: task.ownedPaths,
          expectedEpoch: leafState.epoch,
          onBeforeAdvance: ({ nextTreeOid }) => onPersistLeafMerge(activeLeafRes, nextTreeOid),
        });
        await drivers.finalizeTask({
          ctx, generation, unitId: unit.id, taskId: task.id, res: activeLeafRes, checkpointTreeOid: merged.treeOid,
        });
        return;
      } catch (err) {
        const staleDecision = policyEngine.unit.decideStepBStaleEpoch({
          isStaleEpochError: err instanceof StaleUnitEpochError,
          epochAttempt,
          maxEpochRetries,
        });
        if (staleDecision.kind === 'fail') throw err;
        const staleErr = err as StaleUnitEpochError;
        ctx.logger.info(
          `Step B leaf "${task.id}" in unit "${unit.id}" hit stale unit epoch (expected=${staleErr.expectedEpoch}, actual=${staleErr.actualEpoch}); rebasing and re-verifying against updated unit tip`,
        );
        const rebased = await rebaseAndVerifyStaleLeaf({
          ctx, unit, task, generation, leafLease, leafAllowedPaths,
          leafBaseTreeOid: leafState.baseTreeOid, activeLeafRes, freshTip: staleErr.currentTip,
          getPriorLeafWiringDeltas, wiringOptions,
        });
        leafState.baseTreeOid = staleErr.currentTip.treeOid;
        leafState.epoch = staleErr.currentTip.epoch;

        const healthDecision = policyEngine.unit.decideStepBPostRebaseHealth({
          healthPassed: rebased.passed,
          shouldStop: Boolean(shouldStop?.()),
        });
        if (healthDecision.kind === 'retry-merge') {
          activeLeafRes = rebased.updatedLeafRes!;
          continue;
        }
        if (healthDecision.kind === 'stop-drain') {
          ctx.logger.info(`Step B leaf "${task.id}" skipping bounded re-adaptation during unit "${unit.id}" drain`);
          return;
        }
        activeLeafRes = await runLeafTask(rebased.readaptMaterialized);
      }
    }
  } catch (err) {
    if (err instanceof StepBDrainStopError) {
      ctx.logger.info(`Step B leaf "${task.id}" in unit "${unit.id}" stopped cooperatively during sibling drain`);
      return;
    }
    throw err;
  } finally {
    await leafLease.release();
  }
}

function createStepBBaselineRepairHandler(params: {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly task: TaskSpec;
  readonly localQueue: UnitLocalMergeQueue;
  readonly leafLease: { readonly path: string; readonly env: Readonly<Record<string, string>>; readonly cacheDir?: string };
  readonly leafState: { epoch: number; baseTreeOid: string };
  readonly getPriorLeafWiringDeltas: () => readonly DeclarativeWiringDelta[];
  readonly wiringOptions: DeclarativeWiringOptions;
  readonly onPersistBaselineRepair?: (treeOid: string) => Promise<string>;
}) {
  const { ctx, plan, unit, task, localQueue, leafLease, leafState, getPriorLeafWiringDeltas, wiringOptions, onPersistBaselineRepair } = params;
  return async (key: string, result: GateResult, paths: readonly string[]): Promise<string | undefined> => {
    let repairs = baselineRepairs.get(ctx);
    if (!repairs) { repairs = new Map(); baselineRepairs.set(ctx, repairs); }
    const existing = repairs.get(key);
    if (existing) {
      return existing.then((repaired) => {
        if (repaired) { leafState.baseTreeOid = repaired; leafState.epoch = localQueue.getTip().epoch; }
        return repaired;
      });
    }
    const repair = (async () => {
      const owner = plan.tasks.find((candidate) => candidate.unitId === unit.id && candidate.id !== task.id && candidate.ownedPaths.some((owned) => paths.some((path) => isPathInsidePrefix(path, owned))));
      const seam = paths.filter((path) => isPathInsidePrefix(path, unit.targetPath) && /(?:^|\/)(?:lib|mod)\.[^/]+$/.test(path));
      if (!owner && seam.length === 0) return undefined;
      const ownedPaths = owner?.ownedPaths.filter((owned) => paths.some((path) => isPathInsidePrefix(path, owned))) ?? seam;
      const base = localQueue.getTip();
      await ctx.gitRepo.materializeTreeToDir(base.treeOid, leafLease.path);
      await applyTemporaryUnitWiring({ ctx, worktreePath: leafLease.path, unitTargetPath: unit.targetPath, treeOid: base.treeOid, wiringDeltas: getPriorLeafWiringDeltas(), options: wiringOptions });
      const wired = await ctx.gitRepo.writeTreeFromDir(leafLease.path, ctx.excludeMatcher);
      const pack = buildDiagnosticPack([result]);
      const repaired = await new UnitRepairEngine(ctx).bounded({
        unit, label: 'Shared baseline repair', gatePrefix: 'baseline-repair', worktreePath: leafLease.path,
        env: leafLease.env, cacheDir: leafLease.cacheDir, pureTreeOid: base.treeOid, wiredTreeOid: wired,
        extraSections: { 'Shared Baseline': 'Repair only the attributed owning task or shared seam; do not modify the innocent leaf.' },
        initialReason: `Shared baseline failure: ${pack.summary}`, initialCommandOutput: pack.commandOutput ?? '',
        initialFindings: result.findings, requireDiff: true, allowedPaths: ownedPaths,
      });
      const merged = await localQueue.mergeLeafDelta({
        taskId: owner?.id ?? `spine:${unit.id}`, baseTreeOid: base.treeOid, leafTreeOid: repaired, ownedPaths,
        ...(onPersistBaselineRepair ? { onBeforeAdvance: ({ nextTreeOid }) => onPersistBaselineRepair(nextTreeOid) } : {}),
      });
      leafState.baseTreeOid = merged.treeOid;
      leafState.epoch = localQueue.getTip().epoch;
      return merged.treeOid;
    })();
    repairs.set(key, repair);
    return repair;
  };
}

async function rebaseAndVerifyStaleLeaf(params: {
  readonly ctx: PipelineContext;
  readonly unit: CompilationUnitSpec;
  readonly task: TaskSpec;
  readonly generation: number;
  readonly leafLease: { readonly path: string; readonly env: Readonly<Record<string, string>>; readonly cacheDir?: string };
  readonly leafAllowedPaths: readonly string[];
  readonly leafBaseTreeOid: string;
  readonly activeLeafRes: RunTaskOnBranchResult;
  readonly freshTip: { readonly treeOid: string; readonly epoch: number };
  readonly getPriorLeafWiringDeltas: () => readonly DeclarativeWiringDelta[];
  readonly wiringOptions: DeclarativeWiringOptions;
}): Promise<{
  readonly passed: boolean;
  readonly updatedLeafRes?: RunTaskOnBranchResult;
  readonly readaptMaterialized?: RunTaskOnBranchInput['initialMaterialized'];
}> {
  const { ctx, unit, task, generation, leafLease, leafAllowedPaths, leafBaseTreeOid, activeLeafRes, freshTip, getPriorLeafWiringDeltas, wiringOptions } = params;
  const rebasedLeafTreeOid = await overlayScopedDelta(
    ctx.gitRepo, leafBaseTreeOid, activeLeafRes.treeOid, freshTip.treeOid, leafAllowedPaths,
  );
  await ctx.gitRepo.materializeTreeToDir(rebasedLeafTreeOid, leafLease.path);
  const rebasedCandidate = new CandidateWorkspace(ctx.gitRepo, leafLease.path, ctx.excludeMatcher, rebasedLeafTreeOid);
  const wired = await rebasedCandidate.snapshotVerificationView(() => applyTemporaryUnitWiring({
    ctx, worktreePath: leafLease.path, unitTargetPath: unit.targetPath, treeOid: rebasedLeafTreeOid,
    wiringDeltas: getPriorLeafWiringDeltas(),
    ...(activeLeafRes.wiringDelta ? { activeWiringDelta: { delta: activeLeafRes.wiringDelta, authoredDelta: activeLeafRes.authoredDelta } } : {}),
    options: wiringOptions,
  }));

  const health = await runWithSpan(ctx, {
    stage: 3, kind: 'unit-wip-health', unitId: unit.id, taskId: task.id, generation, label: `Rebased leaf health: ${task.id}`,
  }, () => runRecordedGateExecution(ctx, generation, {
    stage: 3, kind: 'task', id: task.id, treeOid: rebasedLeafTreeOid, verificationTreeOid: wired.treeOid,
  },
    () => verificationService(ctx).unit({
    ctx, unit, worktreePath: leafLease.path, treeOid: rebasedLeafTreeOid,
    assertTreeUnchanged: workspaceTreeGuard(ctx, leafLease, wired.treeOid),
    readUnitFile: (path) => rebasedCandidate.readUnitFile(unit.targetPath, path, 'wired'),
    env: leafLease.env, cacheDir: leafLease.cacheDir, namePrefix: 'wip-health', tier: 1,
    }), summary => summary.results.map(result => withVerificationTree(result, wired.treeOid))));
  await rebasedCandidate.restore();

  if (health.passed) {
    const rebasedDiffs = await ctx.gitRepo.diffTrees(freshTip.treeOid, rebasedLeafTreeOid);
    return {
      passed: true,
      updatedLeafRes: {
        ...activeLeafRes,
        baseTreeOid: asTreeOid(freshTip.treeOid),
        treeOid: asTreeOid(rebasedLeafTreeOid),
        authoredDelta: authoredDeltaFromDiffs(rebasedDiffs),
      },
    };
  }

  const failPack = buildDiagnosticPack(health.failedResults);
  const failExcerpt = formatDiagnosticExcerpt(failPack);
  ctx.logger.warn(
    `Step B leaf "${task.id}" failed deterministic re-verification after unit rebase: ${failPack.summary}${failExcerpt ? ` | ${failExcerpt}` : ''}`,
  );
  return {
    passed: false,
    readaptMaterialized: {
      treeOid: rebasedLeafTreeOid,
      files: [...activeLeafRes.authoredDelta.added, ...activeLeafRes.authoredDelta.modified],
      diagnosticPack: {
        attempt: 1,
        reason: `Unit "${unit.id}" rebased onto evolved upstream API while leaf "${task.id}" was in flight; adapt your already-materialized files to pass build/test: ${failPack.summary}`,
        commandOutput: failPack.commandOutput ?? failPack.summary,
        findings: failPack.findings,
      },
    },
  };
}
