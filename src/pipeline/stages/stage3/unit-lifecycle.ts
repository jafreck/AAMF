import { createHash } from 'node:crypto';
import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type {
  GitRepoContext,
  LedgerContext,
  SpecContext,
} from '../../runtime/capabilities.js';
import type { ApiEvolutionBudget, ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import type { UnitRevisions } from '../../units/revision.js';
import { runBoundedUnitResolver, runUnitHealth } from '../../units/repair.js';
import { wireUnitCandidate } from '../../units/wiring.js';
import type { Stage3SchedulePriorities, WorkPriorityKey } from '../../../analysis/index.js';
import type { DeclarativeWiringOptions } from '../../../languages/wiring.js';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  TaskSpec,
  UnitWipState,
  UnitRevision,
  DeclarativeWiringDelta,
} from '../../../spec/index.js';
import {
  buildDiagnosticPack,
  formatDiagnosticExcerpt,
} from '../../../verification/index.js';
import { CandidateWorkspace, type WorktreeLease } from '../../../workspace/index.js';
import { overlayScopedDelta } from '../../../workspace/paths.js';
import type { Stage3WorkerLease, Stage3WorkerPool } from './ready-units.js';

export type LoadedUnitWip = UnitRevision;

export interface UnitExecutionHandle {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly generation: number;
  readonly runPlanHash: string;
  readonly effectiveMode: UnitWipState['mode'];
  readonly effectiveZeroSpine: boolean;
  readonly unitTasks: readonly TaskSpec[];
  readonly revisions: UnitRevisions;
  readonly wiringOptions: DeclarativeWiringOptions;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly unitApiBudget: ApiEvolutionBudget;
  readonly workspacePackageNames: readonly string[];
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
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
  ctx: LedgerContext,
  unit: CompilationUnitSpec,
): Promise<Record<string, string>> {
  return Object.fromEntries(unit.dependsOn.map((depId) => {
    const commit = ctx.ledger.getUnit(depId)?.unitCommit;
    if (!commit) throw new Error(`Unit "${unit.id}" requires a published commit for prerequisite "${depId}"`);
    return [depId, commit];
  }));
}

export async function rebaseUnitWorktreeOntoFreshTip(
  ctx: GitRepoContext & LedgerContext,
  unit: CompilationUnitSpec,
  previousBaseTreeOid: string,
  currentUnitTreeOid: string,
  worktreePath: string,
): Promise<{ readonly newBaseCommit: string; readonly newBaseTreeOid: string; readonly rebasedTreeOid: string }> {
  const newBaseCommit = ctx.ledger.getHead();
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

export interface WipHealthInput {
  readonly ctx: PipelineContext;
  readonly unit: CompilationUnitSpec;
  readonly mode: UnitWipState['mode'];
  readonly integrateDone: boolean;
  readonly worktreePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
  readonly pureTreeOid: string;
  readonly wiringDeltas: readonly DeclarativeWiringDelta[];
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
  const { ctx, unit, mode, integrateDone, worktreePath, env, cacheDir, pureTreeOid, wiringDeltas, wiringOptions, upstreamChangelogDiff } = input;
  const generation = ctx.getGeneration();
  const needsTempWiring = mode === 'wide-unit' && !integrateDone;

  const candidate = needsTempWiring
    ? (await wireUnitCandidate(ctx, worktreePath, unit.targetPath, pureTreeOid, wiringDeltas, wiringOptions)).candidate
    : new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, pureTreeOid);
  if (!needsTempWiring) await candidate.restore();
  const { wiredTreeOid } = candidate;
  const initialHealth = await runUnitHealth(ctx, generation, unit, candidate, input, { kind: 'unit', id: unit.id }, 'wip-health');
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

  const repairedPureTreeOid = await runBoundedUnitResolver({
    ctx, unit,
    label: 'WIP health repair',
    gatePrefix: 'wip-health',
    base: candidate,
    env,
    cacheDir,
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
    ctx, unit, effectiveMode, unitTasks, revisions, wiringOptions,
    schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease, ensureUnitLease,
  } = handle;
  const policy = ctx.migrationPolicy;
  const progress = revisions.progress;
  const { tasks: completedTaskSet, spineDone, wiringDeltas } = progress;
  const integrateDone = effectiveMode === 'stateful-unit-branch'
    ? unitTasks.every(task => completedTaskSet.has(task.id))
    : progress.integrateDone;
  const { forkCommit, forkTreeOid } = loadedWip.state;

  const initialLiveTip = ctx.ledger.getHead();
  const resumeAction = policy.unit.resume({
    liveTip: initialLiveTip,
    forkCommit,
    completedTaskCount: completedTaskSet.size,
    spineDone, integrateDone,
  });

  if (resumeAction === 'skip') {
    ctx.logger.info(
      `Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}) — skipping ${completedTaskSet.size} verified task(s)`
      + (spineDone ? ', spine done' : '')
      + (integrateDone ? ', integration done' : ''),
    );
    return;
  }

  const firstRemainingTask = unitTasks.find((t) => !completedTaskSet.has(t.id));
  const resumePriority: WorkPriorityKey =
    effectiveMode === 'stateful-unit-branch'
      ? firstRemainingTask
        ? schedulePriorities.getStatefulTaskPriority(unit.id, firstRemainingTask.id, completedTaskSet)
        : schedulePriorities.getUnitGatePriority(unit.id, 'wip-resume')
      : !spineDone
        ? schedulePriorities.getWideSpinePriority(unit.id)
        : firstRemainingTask
          ? schedulePriorities.getWideLeafPriority(unit.id, firstRemainingTask.id)
          : !integrateDone
            ? schedulePriorities.getWideIntegratePriority(unit.id)
            : schedulePriorities.getUnitGatePriority(unit.id, 'wip-resume');

  await acquireOrYieldUnitSlot(resumePriority, releaseUnitLease);
  const lease = await ensureUnitLease();
  const liveTip = ctx.ledger.getHead();
  const currentResumeAction = policy.unit.resume({
    liveTip,
    forkCommit,
    completedTaskCount: completedTaskSet.size,
    spineDone, integrateDone,
  });

  if (currentResumeAction === 'skip') return;
  const deps = await readUnitDependencyVersions(ctx, unit);
  const rebased = currentResumeAction === 'rebase-and-health'
    ? await rebaseUnitWorktreeOntoFreshTip(ctx, unit, forkTreeOid, loadedWip.treeOid, lease.path)
    : undefined;
  ctx.logger.info(`Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}, ${completedTaskSet.size} verified task(s)): ${currentResumeAction}`);
  const health = await verifyAndRepairWipUnit({
    ctx, unit, mode: effectiveMode, integrateDone,
    worktreePath: lease.path, env: lease.env, cacheDir: lease.cacheDir,
    pureTreeOid: rebased?.rebasedTreeOid ?? loadedWip.treeOid,
    wiringDeltas, wiringOptions,
    upstreamChangelogDiff: rebased && await ctx.gitRepo.diffTreesPatch(forkTreeOid, rebased.newBaseTreeOid),
  });
  if (rebased) {
    await revisions.rebase(health.treeOid, `aamf: unit-wip ${unit.id} rebase${health.repaired ? ' and repair' : ''} on resume`, {
      forkCommit: rebased.newBaseCommit, forkTreeOid: rebased.newBaseTreeOid, dependencyVersions: deps,
    });
  } else if (health.repaired) {
    await revisions.repair(health.treeOid, `aamf: unit-wip ${unit.id} repair on resume`);
  }
}
