import { createHash } from 'node:crypto';
import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type {
  GitRepoContext,
  LedgerContext,
  LoggerContext,
  PlanReadContext,
  SpecContext,
  UnitTargetSignatureContext,
} from '../../runtime/capabilities.js';
import type { PromptAssembler } from '../../../agents/index.js';
import type { ApiEvolutionBudget, ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import type { UnitBranch } from '../../units/branch.js';
import { UnitRepairEngine } from '../../units/repair.js';
import { applyTemporaryUnitWiring } from '../../units/wiring.js';
import type { Stage3SchedulePriorities, WorkPriorityKey } from '../../../analysis/index.js';
import { registerUnitPrefixesForPlan } from '../../../agents/unit-prefix.js';
import type { DeclarativeWiringOptions } from '../../../languages/wiring.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  TaskSpec,
  UnitWipState,
  UnitWipWiringEntry,
} from '../../../spec/index.js';
import {
  buildDiagnosticPack,
  formatDiagnosticExcerpt,
  withVerificationTree,
} from '../../../verification/index.js';
import { runRecordedGateExecution } from '../../../verification/workspace/ledger.js';
import { verificationService, workspaceTreeGuard } from '../../../verification/workspace/gates.js';
import { CandidateWorkspace, type WorktreeLease } from '../../../workspace/index.js';
import { overlayScopedDelta } from '../../../workspace/paths.js';
import { bestEffortCleanup, formatErrorMessage } from '../../../util/error-policy.js';
import type { Stage3WorkerLease, Stage3WorkerPool } from './ready-units.js';
import { readTargetApiSignaturesForPrefixes } from './shared.js';

export type LoadedUnitWip = {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly state: UnitWipState;
};

export interface UnitMutableState {
  pinnedDependencyVersions: Record<string, string>;
  currentUnitCommit: string;
  currentUnitTreeOid: string;
}

export interface UnitExecutionHandle {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly generation: number;
  readonly runPlanHash: string;
  readonly effectiveMode: UnitWipState['mode'];
  readonly effectiveZeroSpine: boolean;
  readonly unitTasks: readonly TaskSpec[];
  readonly unitTaskIdSet: ReadonlySet<string>;
  readonly branch: UnitBranch;
  readonly state: UnitMutableState;
  readonly wiringOptions: DeclarativeWiringOptions;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly unitApiBudget: ApiEvolutionBudget;
  readonly workspacePackageNames: readonly string[];
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly safeCuts: string[];
  readonly cutCounter: { value: number };
  readonly getUnitLease: () => WorktreeLease | undefined;
  readonly ensureBaseInitialized: () => Promise<void>;
  readonly ensureUnitLease: (overrideTreeOid?: string) => Promise<WorktreeLease>;
  readonly releaseUnitLease: () => Promise<void>;
  readonly acquireOrYieldUnitSlot: (
    priority: WorkPriorityKey,
    onBeforeWait?: () => Promise<void> | void,
  ) => Promise<Stage3WorkerLease>;
  readonly releaseUnitSlot: () => void;
  readonly withTempUnitLease: <T>(
    baseCommit: string,
    tag: string,
    fn: (tempLease: WorktreeLease) => Promise<T>,
  ) => Promise<T>;
  readonly persistWipCheckpoint: (
    treeOid: string,
    subject: string,
    overrides?: Parameters<UnitBranch['save']>[2],
  ) => Promise<string>;
  readonly refreshUpstreamLayer2Signatures: (treeOid: string) => Promise<void>;
  readonly onUnitRebased: (activeTreeOid: string) => Promise<{ readonly rebasedTreeOid: string }>;
}

export function computeProfileFingerprint(ctx: SpecContext): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        language: ctx.spec.target.language,
        framework: ctx.spec.target.framework ?? null,
        offlineVerify: ctx.spec.verification.offlineVerify,
        buildProfiles: ctx.spec.source.buildProfiles.map((p) => p.name).sort(),
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export async function readUnitDependencyVersions(
  ctx: GitRepoContext & LedgerContext,
  unit: CompilationUnitSpec,
  fallbackCommit: string,
): Promise<Record<string, string>> {
  const versions: Record<string, string> = {};
  for (const depId of unit.dependsOn) {
    const unitTip = await ctx.gitRepo.getUnitTip(depId);
    const ledgerRow = ctx.ledger.getUnit(depId);
    versions[depId] = unitTip ?? ledgerRow?.unitCommit ?? ledgerRow?.certCommit ?? fallbackCommit;
  }
  return versions;
}

export function backfillDependencyVersions(
  versions: Readonly<Record<string, string>>,
  fallbackCommit: string,
): Record<string, string> {
  const filled: Record<string, string> = {};
  for (const [depId, ver] of Object.entries(versions)) {
    filled[depId] = ver || fallbackCommit;
  }
  return filled;
}

export async function rebaseUnitWorktreeOntoFreshTip(
  ctx: GitRepoContext,
  unit: CompilationUnitSpec,
  previousBaseTreeOid: string,
  currentUnitTreeOid: string,
  worktreePath: string,
): Promise<{ readonly newBaseCommit: string; readonly newBaseTreeOid: string; readonly rebasedTreeOid: string }> {
  const newBaseCommit = await ctx.gitRepo.getTipCommit();
  const newBaseTreeOid = await ctx.gitRepo.getCommitTree(newBaseCommit);
  const rebasedTreeOid = await overlayScopedDelta(
    ctx.gitRepo,
    previousBaseTreeOid,
    currentUnitTreeOid,
    newBaseTreeOid,
    [unit.targetPath],
  );
  await ctx.gitRepo.materializeTreeToDir(rebasedTreeOid, worktreePath);
  return { newBaseCommit, newBaseTreeOid, rebasedTreeOid };
}

export async function refreshUnitUpstreamLayer2Signatures(
  ctx: UnitTargetSignatureContext & LoggerContext & PlanReadContext & {
    readonly promptAssembler: PromptAssembler;
    readonly charterMd?: string;
    readonly patternsMd?: string;
  },
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  treeOid: string,
): Promise<void> {
  if (unit.dependsOn.length === 0) return;
  const upstreamPaths = unit.dependsOn
    .map((depId) => plan.units.find((u) => u.id === depId)?.targetPath)
    .filter((p): p is string => Boolean(p));
  if (upstreamPaths.length === 0) return;
  let sigs: string | undefined;
  try {
    sigs = await readTargetApiSignaturesForPrefixes(ctx, treeOid, upstreamPaths, {
      maxBytes: 16 * 1024,
      includePackageInternal: false,
    });
  } catch (err) {
    ctx.logger.debug(
      `Optional upstream Layer 2 signature extraction failed for unit "${unit.id}": ${formatErrorMessage(err)}`,
    );
  }
  if (!sigs) return;
  registerUnitPrefixesForPlan(
    ctx.promptAssembler,
    {
      units: [unit],
      cycleBreaks: plan.cycleBreaks,
      boundaryContracts: plan.boundaryContracts,
    },
    {
      charterMd: ctx.charterMd,
      patternsMd: ctx.patternsMd,
      fallbackCycleBreaks: ctx.proposal?.cycleBreaks,
      upstreamApiSignaturesByUnit: new Map([[unit.id, sigs]]),
    },
  );
}

export interface WipHealthInput {
  readonly ctx: PipelineContext;
  readonly unit: CompilationUnitSpec;
  readonly mode: UnitWipState['mode'];
  readonly integrateDone: boolean;
  readonly worktreePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
  readonly pureTreeOid: string;
  readonly wiringEntries: readonly UnitWipWiringEntry[];
  readonly wiringOptions?: DeclarativeWiringOptions;
  readonly upstreamChangelogDiff?: string;
}

export async function verifyAndRepairWipUnit(
  input: WipHealthInput,
): Promise<{ readonly treeOid: string; readonly repaired: boolean }> {
  return runWithSpan(
    input.ctx,
    {
      stage: 3,
      kind: 'unit-wip-health',
      unitId: input.unit.id,
      label: `WIP health: ${input.unit.id}`,
    },
    () => verifyAndRepairWipUnitImpl(input),
  );
}

async function verifyAndRepairWipUnitImpl(
  input: WipHealthInput,
): Promise<{ readonly treeOid: string; readonly repaired: boolean }> {
  const { ctx, unit, mode, integrateDone, worktreePath, env, cacheDir, pureTreeOid, wiringEntries, wiringOptions, upstreamChangelogDiff } = input;
  const generation = ctx.getGeneration();
  const needsTempWiring = mode === 'wide-unit' && !integrateDone;

  const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, pureTreeOid);
  await candidate.restore();
  let wiredTreeOid = pureTreeOid;
  if (needsTempWiring) {
    const wired = await candidate.snapshotVerificationView(() => applyTemporaryUnitWiring({
      ctx,
      worktreePath,
      unitTargetPath: unit.targetPath,
      treeOid: pureTreeOid,
      wiringDeltas: wiringEntries.map((e) => e.delta),
      options: wiringOptions,
    }));
    wiredTreeOid = wired.treeOid;
  }

  const initialHealth = await runRecordedGateExecution(ctx, generation, {
    stage: 3, kind: 'unit', id: unit.id, treeOid: pureTreeOid, verificationTreeOid: wiredTreeOid,
  },
    () => verificationService(ctx).unit({
    ctx,
    unit,
    worktreePath,
    treeOid: pureTreeOid,
    assertTreeUnchanged: workspaceTreeGuard(ctx, { path: worktreePath }, wiredTreeOid),
    readUnitFile: (path) => candidate.readUnitFile(unit.targetPath, path, 'wired'),
    env,
    cacheDir,
    namePrefix: 'wip-health',
    tier: 1,
    }), summary => summary.results.map(result => withVerificationTree(result, wiredTreeOid)));
  if (initialHealth.passed) {
    if (needsTempWiring && wiredTreeOid !== pureTreeOid) {
      await candidate.restore();
    }
    return { treeOid: pureTreeOid, repaired: false };
  }

  const initialPack = buildDiagnosticPack(initialHealth.failedResults);
  const initialExcerpt = formatDiagnosticExcerpt(initialPack);
  ctx.logger.warn(
    `WIP health check failed for unit "${unit.id}" (mode=${mode}); running bounded unit-scoped repair: ${initialPack.summary}${initialExcerpt ? ` | ${initialExcerpt}` : ''}`,
  );
  const extraSections: Record<string, string> = {
    'WIP Health Repair Policy': [
      `Unit \`${unit.id}\` (\`${unit.targetPath}\`) failed \`unitBuild\`/\`unitTest\` health verification on its in-progress WIP tree.`,
      `Any upstream API evolution has ALREADY been published; do NOT emit \`apiChangeRequest\`. All fixes MUST stay strictly inside \`${unit.targetPath}\`.`,
      ...(needsTempWiring
        ? ['Root barrel declarations have been temporarily wired for build/test health verification; fix the unit source files rather than modifying temporary barrel wiring.']
        : []),
    ].join('\n'),
    ...(upstreamChangelogDiff && upstreamChangelogDiff.trim().length > 0
      ? { 'Upstream API Evolution Changelog': upstreamChangelogDiff }
      : {}),
  };

  const repairedPureTreeOid = await new UnitRepairEngine(ctx).bounded({
    unit,
    label: 'WIP health repair',
    gatePrefix: 'wip-health',
    worktreePath,
    env,
    cacheDir,
    pureTreeOid,
    wiredTreeOid,
    extraSections,
    initialReason: initialPack.summary,
    initialCommandOutput: initialPack.commandOutput ?? initialPack.summary,
    initialFindings: initialPack.findings,
  });
  ctx.logger.info(`WIP health repair succeeded for unit "${unit.id}"`);
  return { treeOid: repairedPureTreeOid, repaired: true };
}

export async function recoverLoadedUnitWip(
  handle: UnitExecutionHandle,
  loadedWip: LoadedUnitWip,
): Promise<void> {
  const {
    ctx, unit, generation, effectiveMode, unitTasks, branch, state, wiringOptions,
    schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease, ensureUnitLease,
    persistWipCheckpoint, refreshUpstreamLayer2Signatures,
  } = handle;
  const policy = getMigrationPolicy(ctx);
  const completedTaskSet = branch.completedTaskIds;

  for (const obId of branch.dischargedObligations) {
    const ob = ctx.obligationLedger.get(obId);
    if (ob && ob.status === 'open') {
      const updated = ctx.obligationLedger.discharge(ob.id, {
        kind: 'task-completion',
        treeOid: state.currentUnitTreeOid,
        taskId: ob.ownerTaskId ?? 'wip-recovery',
        unitId: unit.id,
        provenance: `unit-wip:${loadedWip.commitOid}`,
        summary: `Recovered from unit WIP checkpoint (${loadedWip.commitOid.slice(0, 12)})`,
      });
      ctx.ledger.upsertObligation(generation, updated);
    }
  }
  for (const completedId of completedTaskSet) {
    ctx.ledger.markTaskWipCompleted(generation, completedId, unit.id, true);
    await bestEffortCleanup(
      `clear attempt ref for recovered task ${completedId}`,
      () => ctx.gitRepo.clearAttemptRef(completedId),
      ctx.logger,
    );
  }

  state.pinnedDependencyVersions = await readUnitDependencyVersions(ctx, unit, branch.forkCommit);
  const initialLiveTip = await ctx.gitRepo.getTipCommit();
  const resumeAction = policy.unit.resume({
    liveTip: initialLiveTip,
    forkCommit: branch.forkCommit,
    completedTaskCount: completedTaskSet.size,
    spineDone: branch.spineDone,
    integrateDone: branch.integrateDone,
  });

  if (resumeAction === 'skip') {
    ctx.logger.info(
      `Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}) — skipping ${completedTaskSet.size} verified task(s)`
      + (branch.spineDone ? ', spine done' : '')
      + (branch.integrateDone ? ', integration done' : ''),
    );
    return;
  }

  const firstRemainingTask = unitTasks.find((t) => !completedTaskSet.has(t.id));
  const resumePriority: WorkPriorityKey =
    effectiveMode === 'stateful-unit-branch'
      ? firstRemainingTask
        ? schedulePriorities.getStatefulTaskPriority(unit.id, firstRemainingTask.id, completedTaskSet)
        : schedulePriorities.getUnitGatePriority(unit.id, 'wip-resume')
      : !branch.spineDone
        ? schedulePriorities.getWideSpinePriority(unit.id)
        : firstRemainingTask
          ? schedulePriorities.getWideLeafPriority(unit.id, firstRemainingTask.id)
          : !branch.integrateDone
            ? schedulePriorities.getWideIntegratePriority(unit.id)
            : schedulePriorities.getUnitGatePriority(unit.id, 'wip-resume');

  await acquireOrYieldUnitSlot(resumePriority, releaseUnitLease);
  const lease = await ensureUnitLease();
  const liveTip = await ctx.gitRepo.getTipCommit();
  const currentResumeAction = policy.unit.resume({
    liveTip,
    forkCommit: branch.forkCommit,
    completedTaskCount: completedTaskSet.size,
    spineDone: branch.spineDone,
    integrateDone: branch.integrateDone,
  });

  if (currentResumeAction === 'rebase-and-health') {
    ctx.logger.info(
      `Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}, ${completedTaskSet.size} verified task(s)) — rebasing onto latest integration tip`,
    );
    const oldForkTreeOid = branch.forkTreeOid;
    const preRebaseDeps = await readUnitDependencyVersions(ctx, unit, '');
    const rebased = await rebaseUnitWorktreeOntoFreshTip(
      ctx, unit, branch.forkTreeOid, state.currentUnitTreeOid, lease.path,
    );
    const upstreamChangelogDiff = await ctx.gitRepo.diffTreesPatch(oldForkTreeOid, rebased.newBaseTreeOid);
    const health = await verifyAndRepairWipUnit({
      ctx,
      unit,
      mode: effectiveMode,
      integrateDone: branch.integrateDone,
      worktreePath: lease.path,
      env: lease.env,
      cacheDir: lease.cacheDir,
      pureTreeOid: rebased.rebasedTreeOid,
      wiringEntries: branch.wiringEntries,
      wiringOptions,
      upstreamChangelogDiff,
    });
    branch.setForkCommit(rebased.newBaseCommit);
    branch.setForkTree(rebased.newBaseTreeOid);
    state.currentUnitTreeOid = health.treeOid;
    state.pinnedDependencyVersions = backfillDependencyVersions(preRebaseDeps, branch.forkCommit);
    state.currentUnitCommit = await persistWipCheckpoint(
      state.currentUnitTreeOid,
      health.repaired ? `aamf: unit-wip ${unit.id} rebase and repair on resume` : `aamf: unit-wip ${unit.id} rebase on resume`,
    );
    await refreshUpstreamLayer2Signatures(state.currentUnitTreeOid);
    return;
  }

  ctx.logger.info(
    `Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}) — skipping ${completedTaskSet.size} verified task(s)`
    + (branch.spineDone ? ', spine done' : '')
    + (branch.integrateDone ? ', integration done' : ''),
  );
  if (currentResumeAction === 'health') {
    const health = await verifyAndRepairWipUnit({
      ctx,
      unit,
      mode: effectiveMode,
      integrateDone: branch.integrateDone,
      worktreePath: lease.path,
      env: lease.env,
      cacheDir: lease.cacheDir,
      pureTreeOid: state.currentUnitTreeOid,
      wiringEntries: branch.wiringEntries,
      wiringOptions,
    });
    if (health.repaired) {
      state.currentUnitTreeOid = health.treeOid;
      state.currentUnitCommit = await persistWipCheckpoint(
        state.currentUnitTreeOid,
        `aamf: unit-wip ${unit.id} repair on resume`,
      );
    }
  }
}
