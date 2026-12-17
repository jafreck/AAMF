import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { verificationService } from '../../../verification/workspace/gates.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensureDir } from '../../../util/fs.js';
import {
  bestEffortCleanup,
  bestEffortObservability,
  formatErrorMessage,
} from '../../../util/error-policy.js';
import {
  buildScipSharedTypeInventory, normalizeSourcePath, type Stage3SchedulePriorities, type WorkPriorityKey, } from '../../../analysis/index.js';
import type { Stage3WorkerLease, Stage3WorkerPool } from './ready-units.js';
import { type ApiChangeRequest } from '../../../agents/index.js';
import {
  type CompilationUnitSpec, type DeclarativeWiringDelta, type FrozenPlan, type TaskSpec, type UnitCertificate, type UnitAuditWip, type UnitWipState, type UnitWipWiringEntry, } from '../../../spec/index.js';
import { buildDiagnosticPack, formatDiagnosticExcerpt, recordGateResultsToLedger, withVerificationTree } from '../../../verification/index.js';
import {
  CandidateWorkspace, UnitLocalMergeQueue, type UnitRebaseVerifyContext, type UnitRebaseVerifyResult, type WorktreeLease, } from '../../../workspace/index.js';
import {
  type ApiEvolutionCoordinator, computeUnitApiEvolutionCeiling, ApiEvolutionBudget, } from '../../units/api-evolution.js';
import { applyDeclarativeWiring, buildUnitWiringDepConstraints, type DeclarativeWiringOptions } from '../../../languages/wiring.js';
import { applyTemporaryUnitWiring } from '../../units/wiring.js';
import { overlayScopedDelta } from '../../../workspace/paths.js';
import { registerUnitPrefixesForPlan } from '../../../agents/unit-prefix.js';
import {
  StepBDrainStopError,
  runTaskOnUnitBranch,
  finalizeVerifiedTask,
  runAndMergeStepBLeaf,
} from './task.js';
import { runUnitDeterministicGates, runUnitGateOnBranch } from './certification.js';
import { UnitBranch } from '../../units/branch.js';
import { UnitRepairEngine } from '../../units/repair.js';
import {
  readTargetApiSignaturesForPrefixes,
} from './shared.js';

const MAX_COALESCED_SPINE_EVOLUTIONS = 4;

function computeProfileFingerprint(ctx: PipelineContext): string {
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

async function readUnitDependencyVersions(
  ctx: PipelineContext,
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

function backfillDependencyVersions(
  versions: Readonly<Record<string, string>>,
  fallbackCommit: string,
): Record<string, string> {
  const filled: Record<string, string> = {};
  for (const [depId, ver] of Object.entries(versions)) {
    filled[depId] = ver || fallbackCommit;
  }
  return filled;
}

/**
 * Rebase a unit worktree onto the latest integration tip after an upstream API
 * evolution (keeping the unit's own accumulated files inside `unit.targetPath`).
 */
async function rebaseUnitWorktreeOntoFreshTip(
  ctx: PipelineContext,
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

/**
 * Verify a unit's WIP tree with `unitBuild` + `unitTest` (temporarily applying
 * Wide-Unit Step B wiring when `mode === 'wide-unit' && !integrateDone`), and
 * if broken run a bounded unit-scoped resolver. Fails closed on error.
 */
interface WipHealthInput {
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

async function verifyAndRepairWipUnit(input: WipHealthInput): Promise<{ readonly treeOid: string; readonly repaired: boolean }> {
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

async function verifyAndRepairWipUnitImpl(input: WipHealthInput): Promise<{ readonly treeOid: string; readonly repaired: boolean }> {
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

  const initialHealth = await verificationService(ctx).unit({
    ctx,
    unit,
    worktreePath,
    treeOid: pureTreeOid,
    readUnitFile: (path) => candidate.readUnitFile(unit.targetPath, path, 'wired'),
    env,
    cacheDir,
    namePrefix: 'wip-health',
    tier: 1,
  });
  if (initialHealth.results.length > 0) {
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, initialHealth.results.map((r) => withVerificationTree(r, wiredTreeOid)));
  }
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

/**
 * Evolve the shared local spine inside a Wide-Unit Step B branch under
 * `localQueue.applyUnitEvolution` when a scoped leaf (or its auditor) emits
 * `apiChangeRequest` with `targetUnit === unit.id`.
 */
interface SpineEvolutionItem {
  readonly requestingTaskId: string;
  readonly request: ApiChangeRequest;
}

type SpineEvolutionResult = {
  readonly merged: boolean;
  readonly treeOid?: string;
  readonly epoch?: number;
  readonly changelogDiff?: string;
  readonly error?: string;
};

interface SpineEvolutionInput {
  readonly ctx: PipelineContext;
  readonly unit: CompilationUnitSpec;
  readonly items: readonly SpineEvolutionItem[];
  readonly withWorktreeLease: <T>(fn: (lease: WorktreeLease) => Promise<T>) => Promise<T>;
  readonly getLocalQueue: () => Promise<UnitLocalMergeQueue>;
  readonly getWiringEntries: () => readonly UnitWipWiringEntry[];
  readonly wiringOptions?: DeclarativeWiringOptions;
  readonly persistWipCheckpoint: (treeOid: string, subject: string) => Promise<string>;
}

async function evolveWideUnitSpineBatch(input: SpineEvolutionInput): Promise<SpineEvolutionResult> {
  return runWithSpan(
    input.ctx,
    {
      stage: 3,
      kind: 'api-evolution',
      unitId: input.unit.id,
      label: `Spine evolution: ${input.unit.id}`,
      meta: { targetUnit: input.unit.id, requests: input.items.length },
    },
    () => evolveWideUnitSpineBatchImpl(input),
  );
}

async function evolveWideUnitSpineBatchImpl(input: SpineEvolutionInput): Promise<SpineEvolutionResult> {
  const { ctx, unit, items, withWorktreeLease, getLocalQueue, getWiringEntries, wiringOptions, persistWipCheckpoint } = input;
  const taskList = items.map((it) => it.requestingTaskId).join(', ');
  const requestLines =
    items.length === 1
      ? [
          `Wide-Unit Step B leaf task \`${items[0]!.requestingTaskId}\` requested a \`${items[0]!.request.kind}\` local spine update inside \`${unit.targetPath}\`.`,
          `Reason: ${items[0]!.request.reason}`,
          `Proposed API:\n${items[0]!.request.proposedApi}`,
        ]
      : [
          `${items.length} concurrent Wide-Unit Step B leaf tasks (${taskList}) requested local spine updates inside \`${unit.targetPath}\`. Apply all requested shared spine updates together:`,
          ...items.flatMap((it, idx) => [
            `### Request ${idx + 1} (from \`${it.requestingTaskId}\`, kind=\`${it.request.kind}\`)`,
            `Reason: ${it.request.reason}`,
            `Proposed API:\n${it.request.proposedApi}`,
          ]),
        ];

  try {
    const localQueue = await getLocalQueue();
    const evolved = await localQueue.applyUnitEvolution({
      evolve: async ({ currentTreeOid }) =>
        withWorktreeLease(async (tempLease) => {
          await ctx.gitRepo.materializeTreeToDir(currentTreeOid, tempLease.path);
          const candidate = new CandidateWorkspace(ctx.gitRepo, tempLease.path, ctx.excludeMatcher, currentTreeOid);
          const wired = await candidate.snapshotVerificationView(() => applyTemporaryUnitWiring({
            ctx,
            worktreePath: tempLease.path,
            unitTargetPath: unit.targetPath,
            treeOid: currentTreeOid,
            wiringDeltas: getWiringEntries().map((e) => e.delta),
            options: wiringOptions,
          }));
          const wiredTreeOid = wired.treeOid;

          const evolvedPureTreeOid = await new UnitRepairEngine(ctx).bounded({
            unit,
            label: 'Intra-unit spine evolution',
            gatePrefix: 'spine-evo',
            worktreePath: tempLease.path,
            env: tempLease.env,
            cacheDir: tempLease.cacheDir,
            pureTreeOid: currentTreeOid,
            wiredTreeOid,
            requireDiff: true,
            extraSections: {
              'Intra-Unit Spine Evolution Request': [
                ...requestLines,
                `Apply ONLY the requested shared spine types, interfaces/traits, methods, fields, or package-internal visibility changes strictly inside \`${unit.targetPath}\` while keeping all already-merged leaf files compiling and passing tests.`,
                'The requesting leaf\'s own unmerged files are intentionally absent from this Step B checkout — do NOT block or fail because those leaf files do not exist yet, and do NOT attempt to import or wire unmerged leaf modules into the spine (final leaf-to-spine wiring happens in Step C after all leaves merge).',
                'Do NOT emit `apiChangeRequest`. Root barrel declarations are temporarily wired for build/test verification; edit spine/unit source files rather than temporary barrel wiring.',
              ].join('\n'),
            },
            initialReason: `requested by ${taskList}: ${items.map((it) => it.request.reason).join('; ')}`,
            initialCommandOutput: items
              .map((it) => `[${it.requestingTaskId}] Proposed API:\n${it.request.proposedApi}`)
              .join('\n\n'),
          });
          const wipCommit = await persistWipCheckpoint(
            evolvedPureTreeOid,
            `aamf: unit-wip ${unit.id} spine-evolution`,
          );
          const changelogDiff = await ctx.gitRepo.diffTreesPatch(currentTreeOid, evolvedPureTreeOid);
          return { treeOid: evolvedPureTreeOid, commitOid: wipCommit, changelogDiff };
        }),
    });
    ctx.logger.info(
      `Stage 3 evolved local spine for wide unit "${unit.id}" (epoch=${evolved.epoch}, requested by ${taskList})`,
    );
    return {
      merged: true,
      treeOid: evolved.treeOid,
      epoch: evolved.epoch,
      ...(evolved.changelogDiff ? { changelogDiff: evolved.changelogDiff } : {}),
    };
  } catch (err) {
    if (ctx.signal?.aborted || (err instanceof Error && err.message.includes('cancelled'))) {
      throw err;
    }
    return { merged: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function createSpineEvolutionCoalescer(base: Omit<SpineEvolutionInput, 'items'> & {
  readonly shouldStop?: () => boolean;
}): (requestingTaskId: string, request: ApiChangeRequest) => Promise<SpineEvolutionResult> {
  interface QueuedRequest {
    readonly item: SpineEvolutionItem;
    readonly resolve: (res: SpineEvolutionResult) => void;
    readonly reject: (err: unknown) => void;
  }
  const queue: QueuedRequest[] = [];
  let draining = false;

  const rejectAll = (entries: readonly QueuedRequest[], err: Error): void => {
    for (const entry of entries) entry.reject(err);
  };

  const stopError = (): Error | undefined => {
    if (base.ctx.signal?.aborted) {
      return new Error(`Intra-unit spine evolution for "${base.unit.id}" cancelled: aborted`);
    }
    if (base.shouldStop?.()) {
      return new StepBDrainStopError();
    }
    return undefined;
  };

  const drain = async (): Promise<void> => {
    draining = true;
    try {
      while (queue.length > 0) {
        const earlyStop = stopError();
        if (earlyStop) {
          rejectAll(queue.splice(0), earlyStop);
          return;
        }
        const batch = queue.splice(0, MAX_COALESCED_SPINE_EVOLUTIONS);
        try {
          const res = await evolveWideUnitSpineBatch({
            ...base,
            items: batch.map((b) => b.item),
          });
          if (res.merged || batch.length === 1) {
            for (const entry of batch) entry.resolve(res);
          } else {
            // Isolate failures when a coalesced batch fails: retry each request individually
            // so one invalid request never fails valid sibling leaf requests.
            for (let i = 0; i < batch.length; i++) {
              const entry = batch[i]!;
              const fallbackStop = stopError();
              if (fallbackStop) {
                rejectAll(batch.slice(i), fallbackStop);
                rejectAll(queue.splice(0), fallbackStop);
                return;
              }
              try {
                const singleRes = await evolveWideUnitSpineBatch({
                  ...base,
                  items: [entry.item],
                });
                entry.resolve(singleRes);
              } catch (singleErr) {
                entry.reject(singleErr);
              }
            }
          }
        } catch (err) {
          for (const entry of batch) entry.reject(err);
        }
      }
    } finally {
      draining = false;
    }
  };

  return (requestingTaskId: string, request: ApiChangeRequest): Promise<SpineEvolutionResult> =>
    new Promise<SpineEvolutionResult>((resolve, reject) => {
      const earlyStop = stopError();
      if (earlyStop) {
        reject(earlyStop);
        return;
      }
      queue.push({ item: { requestingTaskId, request }, resolve, reject });
      if (!draining) {
        void drain();
      }
    });
}

export type LoadedUnitWip = {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly state: UnitWipState;
};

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

  const forkCommit = loadedWip ? loadedWip.state.forkCommit : '';
  const forkTreeOid = loadedWip ? loadedWip.state.forkTreeOid : '';
  let pinnedDependencyVersions: Record<string, string> = {};
  let currentUnitCommit = loadedWip ? loadedWip.commitOid : '';
  let currentUnitTreeOid = loadedWip ? loadedWip.treeOid : '';
  const branch = new UnitBranch(ctx.gitRepo, unit.id, effectiveMode, loadedWip, { runId: ctx.runId, generation, planHash: runPlanHash, forkCommit, forkTreeOid, spineDone: effectiveZeroSpine });
  const checkpoint = branch.checkpoint;

  const completedTaskSet = branch.completedTaskIds;
  const transitions = () => policy.unit.transitions({
    mode: effectiveMode, tasks: unitTasks, completedTasks: completedTaskSet, spineDone: branch.spineDone, integrateDone: branch.integrateDone,
  });

  const persistWipCheckpoint = async (
    treeOid: string,
    subject: string,
    overrides?: {
      readonly forkCommit?: string;
      readonly forkTreeOid?: string;
      readonly completedTaskIds?: readonly string[];
      readonly spineDone?: boolean;
      readonly integrateDone?: boolean;
      readonly wiringDeltas?: readonly UnitWipWiringEntry[];
      readonly dischargedObligationIds?: readonly string[];
      readonly auditedFileBlobs?: Readonly<Record<string, string>>;
      readonly parallelTestRaceNotes?: readonly string[];
      readonly auditWip?: UnitAuditWip;
    },
  ): Promise<string> => {
    branch.setFork(overrides?.forkCommit ?? branch.forkCommit, overrides?.forkTreeOid ?? branch.forkTreeOid);
    return branch.save(treeOid, subject, overrides);
  };

  // Extract live compiled upstream `pub` API signatures into this unit's immutable Layer 2 prefix
  // (preserving Layer 1+2 prompt caching across all tasks and retries within the unit).
  const refreshUpstreamLayer2Signatures = async (treeOid: string): Promise<void> => {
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
    registerUnitPrefixesForPlan(ctx.promptAssembler, {
      units: [unit],
      cycleBreaks: plan.cycleBreaks,
      boundaryContracts: plan.boundaryContracts,
    }, {
      charterMd: ctx.charterMd,
      patternsMd: ctx.patternsMd,
      fallbackCycleBreaks: ctx.proposal?.cycleBreaks,
      upstreamApiSignaturesByUnit: new Map([[unit.id, sigs]]),
    });
  };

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
        });
        ctx.progress.onUnitStarted(unit.id);
        await ctx.progress.writeSnapshot(ctx.stateDir);

        if (!baseInitialized) {
          const rawPinned = await readUnitDependencyVersions(ctx, unit, '');
          branch.setForkCommit(await ctx.gitRepo.getTipCommit());
          branch.setForkTree(await ctx.gitRepo.getCommitTree(branch.forkCommit));
          pinnedDependencyVersions = backfillDependencyVersions(rawPinned, branch.forkCommit);
          currentUnitCommit = branch.forkCommit;
          currentUnitTreeOid = branch.forkTreeOid;
          baseInitialized = true;
        }
        await refreshUpstreamLayer2Signatures(currentUnitTreeOid);
      })();
    }
    return baseInitPromise;
  };

  const ensureUnitLease = async (overrideTreeOid?: string): Promise<WorktreeLease> => {
    await ensureBaseInitialized();
    const targetTreeOid = overrideTreeOid || currentUnitTreeOid;
    if (unitLease) return unitLease;
    const acquired = await ctx.worktreePool.acquire(branch.forkCommit, {
      leaseId: `unit-${unit.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-${randomUUID().slice(0, 6)}`,
      cacheSeed: ctx.languagePack.cacheSeed,
      cacheKey: ctx.cacheKey,
    });
    try {
      if (acquired.cacheDir) {
        await ensureDir(acquired.cacheDir);
      }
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
    if (active) {
      await active.release();
    }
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
      if (tempLease.cacheDir) {
        await ensureDir(tempLease.cacheDir);
      }
      return await fn(tempLease);
    } finally {
      await tempLease.release();
    }
  };

  try {
    if (loadedWip) {
      // Idempotently re-discharge placeholder obligations recorded in the WIP checkpoint
      for (const obId of branch.dischargedObligations) {
        const ob = ctx.obligationLedger.get(obId);
        if (ob && ob.status === 'open') {
          const updated = ctx.obligationLedger.discharge(ob.id, {
            kind: 'task-completion',
            treeOid: currentUnitTreeOid,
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
        ctx.progress.onTaskCompleted(completedId, unit.id);
        await bestEffortCleanup(
          `clear attempt ref for recovered task ${completedId}`,
          () => ctx.gitRepo.clearAttemptRef(completedId),
          ctx.logger,
        );
      }
      await ctx.progress.writeSnapshot(ctx.stateDir);

      // Capture dependency versions BEFORE checking live tip so queued WIP resumes
      // never silently absorb a concurrent upstream API evolution without rebasing.
      pinnedDependencyVersions = await readUnitDependencyVersions(ctx, unit, branch.forkCommit);
      // Defer worktree acquisition for resume rebase/WIP-health until the unit wins a slot.
      const initialLiveTip = await ctx.gitRepo.getTipCommit();
      const resumeAction = policy.unit.resume({
        liveTip: initialLiveTip, forkCommit: branch.forkCommit, completedTaskCount: completedTaskSet.size,
        spineDone: branch.spineDone, integrateDone: branch.integrateDone,
      });

      if (resumeAction !== 'skip') {
        const firstRemainingTask = unitTasks.find((t) => !completedTaskSet.has(t.id));
        const resumePriority: WorkPriorityKey =
          effectiveMode === 'stateful-unit-branch'
            ? firstRemainingTask
              ? schedulePriorities.getStatefulTaskPriority(
                  unit.id,
                  firstRemainingTask.id,
                  completedTaskSet,
                )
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
        if (policy.unit.resume({ liveTip, forkCommit: branch.forkCommit, completedTaskCount: completedTaskSet.size, spineDone: branch.spineDone, integrateDone: branch.integrateDone }) === 'rebase-and-health') {
          ctx.logger.info(
            `Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}, ${completedTaskSet.size} verified task(s)) — rebasing onto latest integration tip`,
          );
          const oldForkTreeOid = branch.forkTreeOid;
          const preRebaseDeps = await readUnitDependencyVersions(ctx, unit, '');
          const rebased = await rebaseUnitWorktreeOntoFreshTip(
            ctx,
            unit,
            branch.forkTreeOid,
            currentUnitTreeOid,
            lease.path,
          );
          const upstreamChangelogDiff = await ctx.gitRepo.diffTreesPatch(
            oldForkTreeOid,
            rebased.newBaseTreeOid,
          );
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
          currentUnitTreeOid = health.treeOid;
          pinnedDependencyVersions = backfillDependencyVersions(preRebaseDeps, branch.forkCommit);
          currentUnitCommit = await persistWipCheckpoint(
            currentUnitTreeOid,
            health.repaired
              ? `aamf: unit-wip ${unit.id} rebase and repair on resume`
              : `aamf: unit-wip ${unit.id} rebase on resume`,
          );
          await refreshUpstreamLayer2Signatures(currentUnitTreeOid);
        } else {
          ctx.logger.info(
            `Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}) — skipping ${completedTaskSet.size} verified task(s)`
            + (branch.spineDone ? ', spine done' : '')
            + (branch.integrateDone ? ', integration done' : ''),
          );
          if (policy.unit.resume({ liveTip, forkCommit: branch.forkCommit, completedTaskCount: completedTaskSet.size, spineDone: branch.spineDone, integrateDone: branch.integrateDone }) === 'health') {
            const health = await verifyAndRepairWipUnit({
              ctx,
              unit,
              mode: effectiveMode,
              integrateDone: branch.integrateDone,
              worktreePath: lease.path,
              env: lease.env,
              cacheDir: lease.cacheDir,
              pureTreeOid: currentUnitTreeOid,
              wiringEntries: branch.wiringEntries,
              wiringOptions,
            });
            if (health.repaired) {
              currentUnitTreeOid = health.treeOid;
              currentUnitCommit = await persistWipCheckpoint(
                currentUnitTreeOid,
                `aamf: unit-wip ${unit.id} repair on resume`,
              );
            }
          }
        }
      } else {
        ctx.logger.info(
          `Resuming unit "${unit.id}" from WIP checkpoint (${loadedWip.commitOid.slice(0, 12)}) — skipping ${completedTaskSet.size} verified task(s)`
          + (branch.spineDone ? ', spine done' : '')
          + (branch.integrateDone ? ', integration done' : ''),
        );
      }
    }

    const onUnitRebased = async (activeTreeOid: string): Promise<{ readonly rebasedTreeOid: string }> => {
      const activeLease = await ensureUnitLease(activeTreeOid);
      const preRebaseDeps = await readUnitDependencyVersions(ctx, unit, '');
      const rebased = await rebaseUnitWorktreeOntoFreshTip(
        ctx,
        unit,
        branch.forkTreeOid,
        activeTreeOid,
        activeLease.path,
      );
      branch.setForkCommit(rebased.newBaseCommit);
      branch.setForkTree(rebased.newBaseTreeOid);
      currentUnitTreeOid = rebased.rebasedTreeOid;
      pinnedDependencyVersions = backfillDependencyVersions(preRebaseDeps, branch.forkCommit);
      if (checkpoint.commit !== undefined) {
        currentUnitCommit = await persistWipCheckpoint(
          currentUnitTreeOid,
          `aamf: unit-wip ${unit.id} rebase on api evolution`,
        );
      } else {
        currentUnitCommit = rebased.newBaseCommit;
      }
      await refreshUpstreamLayer2Signatures(currentUnitTreeOid);
      return { rebasedTreeOid: currentUnitTreeOid };
    };

    const unitApiBudget = new ApiEvolutionBudget(
      unit.id,
      computeUnitApiEvolutionCeiling(unit, ctx.spec.verification.maxApiEvolutionsPerUnit),
    );

    if (effectiveMode === 'stateful-unit-branch') {
      // Default Mode: sequential tasks on unit branch with full `unit.targetPath/**` ownership
      for (const task of unitTasks) {
        if (completedTaskSet.has(task.id)) continue;
        const taskPriority = schedulePriorities.getStatefulTaskPriority(
          unit.id,
          task.id,
          completedTaskSet,
        );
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
          checkpointTreeOid: currentUnitTreeOid,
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
        currentUnitCommit = await persistWipCheckpoint(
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
        currentUnitTreeOid = taskRes.treeOid;
        await finalizeVerifiedTask({
          ctx,
          generation,
          unitId: unit.id,
          taskId: task.id,
          res: taskRes,
          checkpointTreeOid: currentUnitTreeOid,
        });
      }
    } else {
      // Wide-Unit Mode: Step A (JIT Unit Spine) -> Step B (Parallel Leaf Sub-Branches) -> Step C (Final Integration Pass)
      // Step A: JIT Unit Spine against real compiled upstream APIs (skipped automatically in Zero-Spine Parallel Leaf Mode)
      if (transitions().includes('spine')) {
        const sortedLeaves = [...unitTasks].sort((a, b) => a.id.localeCompare(b.id));
        const leafOwnershipLines = sortedLeaves.map((t) => {
          const paths = t.ownedPaths.length > 0 ? [...t.ownedPaths].sort() : [unit.targetPath];
          return `- \`${t.id}\`: ${paths.map((p) => `\`${p}\``).join(', ')}`;
        });
        const scipSharedTypes = buildScipSharedTypeInventory(ctx.sourceIndex?.graph, unit);
        const spineExtraSections: Record<string, string> = {
          'Wide-Unit Step B Leaf Ownership & Spine Visibility Contract': [
            'Planned Step B leaf tasks and their exclusive `ownedPaths`:',
            ...leafOwnershipLines,
            '',
            'Spine contract rules:',
            '1. **Package/unit-internal visibility**: Expose all shared spine types, state fields/accessors, traits/interfaces, and helper functions at package/crate-internal visibility (e.g., `pub(crate)` in Rust, exported in TypeScript/Python/Go) so Step B leaves located in ANY of the planned `ownedPaths` subdirectories can access them without visibility errors.',
            '2. **No path collisions with planned leaf files**: Do NOT pre-create conflicting sibling or directory module structures that collide with leaf `ownedPaths` (e.g., never create `<dir>/mod.rs` when a leaf owns `<dir>.rs`, and do not place stub handler implementations in a different directory than the planned leaf paths).',
            '3. **Minimal compiling spine**: Keep shared spine definitions minimal and compiling so Step B leaves can implement their owned modules concurrently.',
            '4. **Defer source-level dead-code hard-errors to Step C / Unit Gate**: Do NOT place source-level dead-code-as-error pragmas or attributes in the unit root during Step A, because Step B leaves implement unit-internal handlers whose callers are wired in Step C; the host Unit Gate lint enforces dead-code policy on the completed unit.',
          ].join('\n'),
          ...(scipSharedTypes ? { 'SCIP Intra-Unit Shared Types & Constants': scipSharedTypes } : {}),
        };
        const spineTask: TaskSpec = {
          id: `spine:${unit.id}`,
          unitId: unit.id,
          name: `JIT Unit Spine: ${unit.name}`,
          description: `Author internal state/dispatch spine for wide unit "${unit.id}" against live compiled upstream APIs so parallel leaf tasks can implement concurrently.`,
          sourceFiles: unit.sourceFiles.slice(0, 8),
          symbolNames: [],
          ownedPaths: [unit.targetPath],
          dependsOn: [],
          difficulty: 'high',
          estimatedLines: 200,
          acceptanceCriteria: [`Unit "${unit.id}" compiles cleanly with internal state/dispatch spine ready for leaf tasks`],
        };
        const spinePriority = schedulePriorities.getWideSpinePriority(unit.id);
        ctx.logger.debug(
          `Stage 3 scheduling wide-unit spine for "${unit.id}" (cpTail=${spinePriority.criticalPathTail}, serialSteps=${spinePriority.remainingSerialSteps})`,
        );
        await acquireOrYieldUnitSlot(spinePriority, releaseUnitLease);
        const spineLease = await ensureUnitLease();
        const spineRes = await runTaskOnUnitBranch({
          ctx,
          plan,
          unit,
          task: spineTask,
          worktreePath: spineLease.path,
          env: spineLease.env,
          cacheDir: spineLease.cacheDir,
          allowedWritePaths: [unit.targetPath],
          checkpointTreeOid: currentUnitTreeOid,
          apiEvolution,
          apiBudget: unitApiBudget,
          onUnitRebased,
          extraTaskSections: spineExtraSections,
          workspacePackageNames,
        });
        const candidateDischarged = new Set(branch.dischargedObligations);
        for (const obId of spineRes.dischargedObligationIds) candidateDischarged.add(obId);
        currentUnitCommit = await persistWipCheckpoint(
          spineRes.treeOid,
          `aamf: unit ${unit.id} jit-spine`,
          {
            spineDone: true,
            dischargedObligationIds: [...candidateDischarged],
          },
        );
        branch.setSpineDone(true);
        for (const obId of spineRes.dischargedObligationIds) branch.discharge(obId);
        currentUnitTreeOid = spineRes.treeOid;
        await finalizeVerifiedTask({
          ctx,
          generation,
          unitId: unit.id,
          taskId: spineTask.id,
          res: spineRes,
          checkpointTreeOid: currentUnitTreeOid,
        });
      }

      // Step B: Parallel leaf sub-branches merged via UnitLocalMergeQueue (never blocking other units!)
      // Release both the unit worktree and unit worker slot before Step B so wide units never hold
      // an idle worktree or deadlock at concurrency=1 while Step B leaves acquire their own slots.
      const hasRemainingStepBLeaves = transitions().includes('leaves');
      if (hasRemainingStepBLeaves) {
        await releaseUnitLease();
        releaseUnitSlot();

        let localQueuePromise: Promise<UnitLocalMergeQueue> | undefined;
        const ensureStepBQueue = (): Promise<UnitLocalMergeQueue> => {
          if (!localQueuePromise) {
            localQueuePromise = (async () => {
              await ensureBaseInitialized();
              return new UnitLocalMergeQueue({
                gitRepo: ctx.gitRepo,
                unitId: unit.id,
                unitTargetPath: unit.targetPath,
                initialCommit: currentUnitCommit,
                initialTreeOid: currentUnitTreeOid,
                initialForkCommit: branch.forkCommit,
                initialForkTreeOid: branch.forkTreeOid,
              });
            })();
          }
          return localQueuePromise;
        };

        const getPriorLeafWiringDeltas = (): readonly DeclarativeWiringDelta[] =>
          branch.wiringEntries.map((entry) => entry.delta);
        // Serialize Step B rebases per unit across the entire read-tip -> rebaseOntoFreshTip
        // critical section so concurrent upstream API evolutions can never regress `branch.forkCommit`.
        let stepBRebaseChain: Promise<void> = Promise.resolve();
        const rebaseUnitStepB = (): Promise<{ readonly treeOid: string; readonly epoch: number }> => {
          const run = async (): Promise<{ readonly treeOid: string; readonly epoch: number }> => {
            const localQueue = await ensureStepBQueue();
            const preRebaseDeps = await readUnitDependencyVersions(ctx, unit, '');
            const liveTip = await ctx.gitRepo.getTipCommit();
            const liveTipTree = await ctx.gitRepo.getCommitTree(liveTip);
            const res = await localQueue.rebaseOntoFreshTip({
              newBaseCommit: liveTip,
              newBaseTreeOid: liveTipTree,
              onRebased: async ({ prevForkTreeOid, newBaseCommit, newBaseTreeOid, rebasedTreeOid }) => {
                const upstreamChangelogDiff = await ctx.gitRepo.diffTreesPatch(
                  prevForkTreeOid,
                  newBaseTreeOid,
                );
                const health = await withTempUnitLease(newBaseCommit, 'rebase', (tempLease) =>
                  verifyAndRepairWipUnit({
                    ctx,
                    unit,
                    mode: effectiveMode,
                    integrateDone: branch.integrateDone,
                    worktreePath: tempLease.path,
                    env: tempLease.env,
                    cacheDir: tempLease.cacheDir,
                    pureTreeOid: rebasedTreeOid,
                    wiringEntries: branch.wiringEntries,
                    wiringOptions,
                    upstreamChangelogDiff,
                  }),
                );
                const savedCommit = await persistWipCheckpoint(
                  health.treeOid,
                  health.repaired
                    ? `aamf: unit-wip ${unit.id} step-b rebase and repair`
                    : `aamf: unit-wip ${unit.id} step-b rebase`,
                  { forkCommit: newBaseCommit, forkTreeOid: newBaseTreeOid },
                );
                branch.setForkCommit(newBaseCommit);
                branch.setForkTree(newBaseTreeOid);
                pinnedDependencyVersions = backfillDependencyVersions(preRebaseDeps, branch.forkCommit);
                await refreshUpstreamLayer2Signatures(health.treeOid);
                return { treeOid: health.treeOid, commitOid: savedCommit };
              },
            });
            return { treeOid: res.treeOid, epoch: res.epoch };
          };
          const chained = stepBRebaseChain.then(run, run);
          stepBRebaseChain = chained.then(
            () => undefined,
            () => undefined,
          );
          return chained;
        };

        const intraRemainingDeps = new Map<string, Set<string>>();
        const intraDependents = new Map<string, TaskSpec[]>(unitTasks.map((t) => [t.id, []]));
        for (const task of unitTasks) {
          if (completedTaskSet.has(task.id)) continue;
          const pending = new Set<string>();
          for (const dep of new Set(task.dependsOn)) {
            if (!unitTaskIdSet.has(dep)) continue;
            intraDependents.get(dep)!.push(task);
            if (!completedTaskSet.has(dep)) pending.add(dep);
          }
          intraRemainingDeps.set(task.id, pending);
        }

        const activeLeafPromises = new Set<Promise<void>>();
        let stepBFatalError: unknown;
        const stepBQueueAbort = new AbortController();
        const stepBQueueSignal = ctx.signal
          ? AbortSignal.any([ctx.signal, stepBQueueAbort.signal])
          : stepBQueueAbort.signal;
        const recordStepBFatalError = (err: unknown): void => {
          if (stepBFatalError === undefined) {
            stepBFatalError = err;
            stepBQueueAbort.abort(new StepBDrainStopError());
          }
        };
        const shouldStopStepB = (): boolean =>
          stepBFatalError !== undefined || Boolean(ctx.signal?.aborted);
        const evolveLocalSpine = createSpineEvolutionCoalescer({
          ctx,
          unit,
          withWorktreeLease: async (fn) => {
            const localQueue = await ensureStepBQueue();
            return withTempUnitLease(localQueue.getTip().forkCommit, 'spine-evo', fn);
          },
          getLocalQueue: ensureStepBQueue,
          getWiringEntries: () => branch.wiringEntries,
          wiringOptions,
          persistWipCheckpoint: (treeOid, subject) => persistWipCheckpoint(treeOid, subject),
          shouldStop: shouldStopStepB,
        });

        const submitStepBLeaf = (task: TaskSpec): void => {
          if (shouldStopStepB()) return;
          const leafPriority = schedulePriorities.getWideLeafPriority(unit.id, task.id);
          ctx.logger.debug(
            `Stage 3 scheduling wide-unit leaf "${task.id}" in unit "${unit.id}" (cpTail=${leafPriority.criticalPathTail}, serialSteps=${leafPriority.remainingSerialSteps})`,
          );
          const wrapped = workerPool
            .run(
              leafPriority,
              async () => {
                if (shouldStopStepB()) return;
                const localQueue = await ensureStepBQueue();
                try {
                  await runAndMergeStepBLeaf({
                    ctx,
                    plan,
                    unit,
                    task,
                    generation,
                    localQueue,
                    apiEvolution,
                    apiBudget: unitApiBudget,
                    workspacePackageNames,
                    getPriorLeafWiringDeltas,
                    rebaseUnitStepB,
                    evolveLocalSpine,
                    shouldStop: shouldStopStepB,
                    onPersistBaselineRepair: (treeOid) => persistWipCheckpoint(treeOid, `aamf: unit ${unit.id} shared baseline repair`),
                    onPersistLeafMerge: async (leafRes, nextTreeOid) => {
                      const candidateCompleted = completedTaskSet.has(task.id)
                        ? [...completedTaskSet]
                        : [...completedTaskSet, task.id];
                      const candidateWiring = leafRes.wiringDelta
                        ? [...branch.wiringEntries, { taskId: task.id, delta: leafRes.wiringDelta }]
                        : [...branch.wiringEntries];
                      const candidateDischarged = new Set(branch.dischargedObligations);
                      for (const obId of leafRes.dischargedObligationIds) candidateDischarged.add(obId);
                      const candidateAuditedBlobs = leafRes.auditedFileBlobs
                        ? { ...branch.auditedFileBlobs, ...leafRes.auditedFileBlobs }
                        : { ...branch.auditedFileBlobs };
                      const newRaceNote =
                        leafRes.deferredParallelTestRaceNote
                        && !branch.parallelTestRaceNotes.includes(leafRes.deferredParallelTestRaceNote)
                          ? leafRes.deferredParallelTestRaceNote
                          : undefined;

                      const commitOid = await persistWipCheckpoint(
                        nextTreeOid,
                        `aamf: unit ${unit.id} leaf ${task.id}`,
                        {
                          completedTaskIds: candidateCompleted,
                          wiringDeltas: candidateWiring,
                          dischargedObligationIds: [...candidateDischarged],
                          auditedFileBlobs: candidateAuditedBlobs,
                          parallelTestRaceNotes: newRaceNote
                            ? [...branch.parallelTestRaceNotes, newRaceNote]
                            : branch.parallelTestRaceNotes,
                        },
                      );

                      branch.completeTask(task.id);
                      if (leafRes.wiringDelta) {
                        branch.addWiring({ taskId: task.id, delta: leafRes.wiringDelta });
                      }
                      for (const obId of leafRes.dischargedObligationIds) branch.discharge(obId);
                      if (leafRes.auditedFileBlobs) branch.recordAuditedBlobs(leafRes.auditedFileBlobs);
                      if (newRaceNote) branch.recordRaceNote(newRaceNote);
                      return commitOid;
                    },
                  });
                } catch (err) {
                  recordStepBFatalError(err);
                  throw err;
                }
                // Enqueue newly unblocked intra-unit dependents BEFORE releasing this workerPool
                // slot so critical-path chain successors win the very next slot handoff.
                if (!shouldStopStepB()) {
                  for (const depTask of intraDependents.get(task.id) ?? []) {
                    const pending = intraRemainingDeps.get(depTask.id);
                    if (!pending) continue;
                    pending.delete(task.id);
                    if (pending.size === 0) {
                      submitStepBLeaf(depTask);
                    }
                  }
                }
              },
              stepBQueueSignal,
            )
            .catch((err) => {
              if (
                err instanceof StepBDrainStopError
                || (stepBQueueAbort.signal.aborted && stepBFatalError !== undefined)
              ) {
                return;
              }
              recordStepBFatalError(err);
            })
            .finally(() => {
              activeLeafPromises.delete(wrapped);
            });
          activeLeafPromises.add(wrapped);
        };

        for (const task of unitTasks) {
          if (completedTaskSet.has(task.id)) continue;
          if ((intraRemainingDeps.get(task.id)?.size ?? 0) === 0) {
            submitStepBLeaf(task);
          }
        }
        while (activeLeafPromises.size > 0) {
          await Promise.all([...activeLeafPromises]);
        }
        if (stepBFatalError !== undefined) {
          throw stepBFatalError;
        }
        if (ctx.signal?.aborted) {
          throw new Error(`Unit "${unit.id}" aborted during Step B`);
        }

        if (localQueuePromise) {
          const mergedTip = (await localQueuePromise).getTip();
          branch.setForkCommit(mergedTip.forkCommit);
          branch.setForkTree(mergedTip.forkTreeOid);
          currentUnitCommit = mergedTip.commitOid;
          currentUnitTreeOid = mergedTip.treeOid;
        }
      }

      // Step C: Apply deterministic merge-ordered leaf wiring deltas + Final Unit Integration Pass
      if (transitions().includes('integrate')) {
        const integratePriority = schedulePriorities.getWideIntegratePriority(unit.id);
        ctx.logger.debug(
          `Stage 3 scheduling wide-unit integration for "${unit.id}" (cpTail=${integratePriority.criticalPathTail}, serialSteps=${integratePriority.remainingSerialSteps})`,
        );
        await acquireOrYieldUnitSlot(integratePriority, releaseUnitLease);
        const lease = await ensureUnitLease();
        let stepCPreWired = false;
        if (branch.wiringEntries.length > 0) {
          for (const entry of branch.wiringEntries) {
            await applyDeclarativeWiring(
              lease.path,
              entry.delta,
              { added: [], modified: [], deleted: [] },
              ctx.languagePack,
              unit.targetPath,
              ctx.logger,
              wiringOptions,
            );
          }
          stepCPreWired = true;
        }
        if (ctx.languagePack.syncModuleTree) {
          const syncRes = await ctx.languagePack.syncModuleTree(
            join(lease.path, unit.targetPath),
            ctx.logger,
          );
          if (syncRes.filesUpdated.length > 0) {
            stepCPreWired = true;
          }
        }
        if (stepCPreWired) {
          currentUnitTreeOid = await new CandidateWorkspace(ctx.gitRepo, lease.path, ctx.excludeMatcher).snapshot();
        }

        // In Zero-Spine Parallel Leaf Mode, skip the Step C LLM pass ONLY when the language pack
        // provides deterministic module-tree wiring (never for TS/JS barrel re-exports), no
        // Step B parallel test races were deferred, and deterministic build/tests pass cleanly.
        let deterministicStepCPassed = false;
        const canSkipStepCLlm = policy.unit.skipWideIntegration({
          zeroSpine: effectiveZeroSpine, raceNotes: branch.parallelTestRaceNotes,
          hasModuleSync: Boolean(ctx.languagePack.syncModuleTree), languageId: ctx.languagePack.id,
        });
        if (canSkipStepCLlm) {
          const detStepC = await verificationService(ctx).unit({
            ctx,
            unit,
            worktreePath: lease.path,
            treeOid: currentUnitTreeOid,
            env: lease.env,
            cacheDir: lease.cacheDir,
            namePrefix: 'zero-spine-integrate',
            tier: 1,
          });
          if (detStepC.results.length > 0) {
            recordGateResultsToLedger(ctx, generation, 'unit', unit.id, detStepC.results);
          }
          if (detStepC.passed) {
            ctx.logger.info(
              `Stage 3 unit "${unit.id}" Zero-Spine deterministic Step C passed build/tests; skipping LLM integration pass`,
            );
            currentUnitCommit = await persistWipCheckpoint(
              currentUnitTreeOid,
              `aamf: unit ${unit.id} zero-spine deterministic integration`,
              { integrateDone: true },
            );
            branch.setIntegrateDone(true);
            deterministicStepCPassed = true;
          }
        }

        if (!deterministicStepCPassed) {
          const integrateExtraSections: Record<string, string> | undefined =
            branch.parallelTestRaceNotes.length > 0
              ? {
                  'Deferred Cross-Module Parallel Test Races': [
                    'One or more Step B leaf tasks encountered a cross-module parallel `task-test` race (passing serially with single-threaded execution and passing in leaf-scoped parallel execution, while failing under full parallel unit tests).',
                    'Locate and serialize all unguarded process-global state mutations in this unit\'s tests (including `src/lib.rs` / spine tests and sibling leaf tests, e.g. via a shared `Mutex` test guard) so full parallel unit tests pass reliably at Step C and Unit Gate:',
                    ...branch.parallelTestRaceNotes.map((note) => `- ${note}`),
                  ].join('\n'),
                }
              : undefined;
          const integrateTask: TaskSpec = {
            id: `integrate:${unit.id}`,
            unitId: unit.id,
            name: `Final Unit Integration: ${unit.name}`,
            description: `Wire and clean up all internal seams across "${unit.targetPath}" after parallel leaf merges so the unit builds and passes all unit tests cohesively.`,
            sourceFiles: unit.sourceFiles.slice(0, 8),
            symbolNames: [],
            ownedPaths: [unit.targetPath],
            dependsOn: unitTasks.map((t) => t.id),
            difficulty: 'medium',
            estimatedLines: 150,
            acceptanceCriteria: [`All leaf modules in "${unit.id}" are wired and pass unit tests`],
          };
          const intRes = await runTaskOnUnitBranch({
            ctx,
            plan,
            unit,
            task: integrateTask,
            worktreePath: lease.path,
            env: lease.env,
            cacheDir: lease.cacheDir,
            allowedWritePaths: [unit.targetPath],
            checkpointTreeOid: currentUnitTreeOid,
            apiEvolution,
            apiBudget: unitApiBudget,
            onUnitRebased,
            ...(integrateExtraSections ? { extraTaskSections: integrateExtraSections } : {}),
            workspacePackageNames,
          });
          const candidateDischarged = new Set(branch.dischargedObligations);
          for (const obId of intRes.dischargedObligationIds) candidateDischarged.add(obId);
          currentUnitCommit = await persistWipCheckpoint(
            intRes.treeOid,
            `aamf: unit ${unit.id} final-integration`,
            {
              integrateDone: true,
              dischargedObligationIds: [...candidateDischarged],
            },
          );
          branch.setIntegrateDone(true);
          for (const obId of intRes.dischargedObligationIds) branch.discharge(obId);
          currentUnitTreeOid = intRes.treeOid;
          await finalizeVerifiedTask({
            ctx,
            generation,
            unitId: unit.id,
            taskId: integrateTask.id,
            res: intRes,
            checkpointTreeOid: currentUnitTreeOid,
          });
        }
      }
    }

    // Transition smoothly into Unit Gate (zero-gap continuation if already holding `unitSlot`
    // and no strictly higher-priority waiter is queued; otherwise yield/acquire cleanly).
    await acquireOrYieldUnitSlot(
      schedulePriorities.getUnitGatePriority(unit.id, 'gate-init'),
      releaseUnitLease,
    );
    await ensureBaseInitialized();

    // Run Sharded, Bounded, Causal Unit Gate on the unit branch
    const gateOutcome = await runUnitGateOnBranch({
      ctx,
      plan,
      unit,
      ensureLease: ensureUnitLease,
      releaseLease: releaseUnitLease,
      acquireOrYieldSlot: acquireOrYieldUnitSlot,
      releaseSlot: releaseUnitSlot,
      currentTreeOid: currentUnitTreeOid,
      apiEvolution,
      apiBudget: unitApiBudget,
      onUnitRebased,
      onUnitTreeUpdated: async (updatedTreeOid, reason, state) => {
        currentUnitTreeOid = updatedTreeOid;
        if (state) branch.setAuditWip(state);
        currentUnitCommit = await persistWipCheckpoint(
          updatedTreeOid,
          `aamf: unit-wip ${unit.id} ${reason}`,
          state ? { auditWip: state } : undefined,
        );
      },
      ...(branch.auditWip ? { auditWip: branch.auditWip } : {}),
      saveAuditWip: async (state) => {
        branch.setAuditWip(state);
        currentUnitCommit = await persistWipCheckpoint(currentUnitTreeOid, `aamf: unit-wip ${unit.id} audit-${state.round}`, { auditWip: state });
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
    currentUnitTreeOid = gateOutcome.treeOid;

    // Ensure unit slot is held through atomic publication so certified unit state is
    // visible to subsequent units before releasing capacity (at concurrency=1, this
    // guarantees strict unit publication ordering without re-entering workerPool in
    // `reverifyAfterRebase`).
    await acquireOrYieldUnitSlot(
      schedulePriorities.getUnitGatePriority(unit.id, 'publish'),
      releaseUnitLease,
    );

    // Publish atomically onto integration + refs/aamf/runs/<runId>/units/<unitId>
    // with ZERO TOCTOU dependency-vector rebase/re-verify!
    const existingRow = ctx.ledger.getUnit(unit.id);
    const unitVersion = Math.max(1, (existingRow?.unitVersion ?? 0) + 1);
    const profileFingerprint = computeProfileFingerprint(ctx);
    const prereqContracts: Record<string, string> = {};
    for (const depId of unit.dependsOn) {
      const depRow = ctx.ledger.getUnit(depId);
      if (depRow?.certTree) prereqContracts[depId] = depRow.certTree;
    }

    let publishedCert: UnitCertificate | undefined;

    const publish = await runWithSpan(
      ctx,
      {
        stage: 3,
        kind: 'unit-publish',
        unitId: unit.id,
        label: `Unit publish: ${unit.id}`,
      },
      () =>
        ctx.mergeQueue.submitUnitBranch({
      generation,
      planHash: runPlanHash,
      kind: 'unit-publish',
      unitId: unit.id,
      unitVersion,
      baseCommit: branch.forkCommit,
      authoredTreeOid: currentUnitTreeOid,
      ownedUnitPaths: [unit.targetPath],
      pinnedDependencyVersions,
      initialGateResults: gateOutcome.checks,
      cacheKey: ctx.cacheKey,
      subject: `aamf: unit ${unit.id}@v${unitVersion} (${gateOutcome.certStatus})`,
      getCurrentUpstreamTips: () => readUnitDependencyVersions(ctx, unit, branch.forkCommit),
      buildUnitMeta: ({ dependencyVersions }) => ({
        status: gateOutcome.certStatus,
        unitVersion,
        dependencyVersions: { ...dependencyVersions },
        profileFingerprint,
        evidenceClass: gateOutcome.evidenceClass,
        ...(gateOutcome.openAuditDebt.length > 0 ? { openAuditDebt: [...gateOutcome.openAuditDebt] } : {}),
        prerequisiteContracts: prereqContracts,
      }),
      recordSafeCut: {
        nextCutName: () => {
          cutCounter.value += 1;
          return `cut-${cutCounter.value}`;
        },
        onRecorded: (sp) => {
          safeCuts.push(sp.name);
          ctx.progress.onSafePointRecorded(sp.name, sp.kind);
        },
      },
      reverifyAfterRebase: async (rebaseCtx: UnitRebaseVerifyContext): Promise<UnitRebaseVerifyResult> => {
        ctx.logger.info(
          `Unit "${unit.id}" detected upstream API evolution (${rebaseCtx.staleUpstreamUnits.join(', ')}) while in flight; re-verifying on rebased tree`,
        );
        const detCheck = await runUnitDeterministicGates(
          ctx,
          unit,
          rebaseCtx.worktreePath,
          rebaseCtx.treeOid,
          rebaseCtx.env,
          rebaseCtx.cacheDir,
          workspacePackageNames,
        );
        if (detCheck.passed) {
          return { passed: true, gateResults: detCheck.results };
        }
        // Bounded resolver retry injected with compact upstream git diff API changelog!
        const pack = buildDiagnosticPack(detCheck.failedResults);
        const prompt = await ctx.promptAssembler.assemble({
          role: 'resolver',
          unitId: unit.id,
          taskContext: {
            targetFiles: [unit.targetPath],
            extraSections: {
              'Upstream API Evolution Changelog':
                rebaseCtx.upstreamChangelogDiff || `Upstream unit(s) evolved: ${rebaseCtx.staleUpstreamUnits.join(', ')}`,
            },
          },
          diagnosticPack: {
            attempt: 1,
            reason: `Unit "${unit.id}" failed build/test after rebasing onto evolved upstream unit(s): ${rebaseCtx.staleUpstreamUnits.join(', ')}`,
            commandOutput: pack.commandOutput ?? pack.summary,
            findings: pack.findings,
          },
        });
        const resolved = await new UnitRepairEngine(ctx).launch({
          unitId: unit.id,
          generation,
          prompt,
          worktreePath: rebaseCtx.worktreePath,
          cacheDir: rebaseCtx.cacheDir,
          env: rebaseCtx.env,
          attempt: 1,
          label: `Unit rebase resolver: ${unit.id}`,
          meta: { phase: 'publish-rebase' },
        });
        if (!resolved.ok) {
          return { passed: false, gateResults: detCheck.results, summary: resolved.error };
        }
        const resolvedCandidate = new CandidateWorkspace(ctx.gitRepo, rebaseCtx.worktreePath, ctx.excludeMatcher);
        const resolvedTreeOid = await resolvedCandidate.snapshot({
          baseTreeOid: rebaseCtx.treeOid, manifestPack: ctx.languagePack,
          lockfiles: { ownedPaths: [unit.targetPath], expectedPaths: [unit.targetPath] },
        });
        const recheck = await runUnitDeterministicGates(
          ctx,
          unit,
          rebaseCtx.worktreePath,
          resolvedTreeOid,
          rebaseCtx.env,
          rebaseCtx.cacheDir,
          workspacePackageNames,
        );
        return {
          passed: recheck.passed,
          gateResults: recheck.results,
          ...(recheck.passed ? { resolvedTreeOid } : { summary: buildDiagnosticPack(recheck.failedResults).summary }),
        };
      },
      onProject: ({ commitOid, treeOid, receipt, dependencyVersions }) => {
        // Persist tasks, full UnitCertificate, and provisional audit-debt atomically in SQLite (Issue 3)
        for (const t of unitTasks) {
          const existing = ctx.ledger.getTask(t.id);
          ctx.ledger.upsertTask(generation, {
            taskId: t.id,
            unitId: unit.id,
            ownedPaths: existing?.ownedPaths ?? t.ownedPaths,
            dependsOn: existing?.dependsOn ?? t.dependsOn,
            status: 'integrated',
            integratedCommit: commitOid,
            authoredTree: currentUnitTreeOid,
            lastAttemptId: existing?.lastAttemptId,
            wipCompleted: false,
          });
        }

        const cert: UnitCertificate = {
          unitId: unit.id,
          generation,
          planHash: plan.planHash,
          treeOid,
          commitOid,
          status: gateOutcome.certStatus,
          unitVersion,
          dependencyVersions: { ...dependencyVersions },
          profileFingerprint,
          evidenceClass: gateOutcome.evidenceClass,
          ...(gateOutcome.openAuditDebt.length > 0 ? { openAuditDebt: [...gateOutcome.openAuditDebt] } : {}),
          prerequisiteContracts: prereqContracts,
          checks: [...receipt.gateEvidence],
          certifiedAt: receipt.timestamp,
        };
        publishedCert = cert;
        ctx.ledger.recordUnitCertificate(generation, cert);

        // Retire task-deferred audit-debt rows now that the authoritative Unit Gate
        // audit has completed (either certified clean or replaced by Unit Gate debt).
        const taskDebtPrefix = `audit-debt:${unit.id}:task:`;
        for (const ob of ctx.obligationLedger.list({ kind: 'audit-debt', status: 'open', unitId: unit.id })) {
          if (ob.id.startsWith(taskDebtPrefix)) {
            const updated = ctx.obligationLedger.discharge(ob.id, {
              kind: 'unit-certificate',
              treeOid,
              unitId: unit.id,
              unitVersion: cert.unitVersion,
              certCommitOid: cert.commitOid,
              evidenceClass: cert.evidenceClass,
              status: cert.status,
              summary: `Superseded by Unit Gate audit (${gateOutcome.certStatus}) for unit "${unit.id}"`,
            });
            ctx.ledger.upsertObligation(generation, updated);
          }
        }

        for (const debt of gateOutcome.openAuditDebt) {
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
            for (const rec of seeded) ctx.ledger.upsertObligation(generation, rec);
          }
        }
      },
        }),
    );

    const sessionMergeMetrics = ctx.mergeQueue.getMetrics();
    if (ctx.sessionId) {
      try {
        ctx.ledger.heartbeatSession(ctx.sessionId, { mergeMetrics: sessionMergeMetrics });
        const cumulative = ctx.ledger.getCumulativeMergeMetrics();
        ctx.progress.updateMergeMetrics({
          mergeQueueWaitMs: Math.max(cumulative.mergeQueueWaitMs, sessionMergeMetrics.mergeQueueWaitMs),
          rebaseRetries: Math.max(cumulative.rebaseRetries, sessionMergeMetrics.rebaseRetries),
          discardedCandidates: Math.max(cumulative.discardedCandidates, sessionMergeMetrics.discardedCandidates),
        });
      } catch {
        ctx.progress.updateMergeMetrics(sessionMergeMetrics);
      }
    } else {
      ctx.progress.updateMergeMetrics(sessionMergeMetrics);
    }
    if (publish.status !== 'merged') {
      throw new Error(`Unit "${unit.id}" publication rejected: ${publish.reason}`);
    }

    // Delete durable WIP ref ONLY after publication succeeded (CAS-fenced).
    await bestEffortCleanup(
      `clear published WIP ref for unit ${unit.id}`,
      () => ctx.gitRepo.clearUnitWip(unit.id, generation, checkpoint.commit),
      ctx.logger,
    );

    const cert: UnitCertificate = publishedCert ?? ctx.ledger.getUnit(unit.id)!.cert!;

    // Promote warm CoW build-cache seed after unit certification
    if (ctx.languagePack.cacheSeed && ctx.cacheKey && unitLease?.cacheDir) {
      await ctx.worktreePool.promoteSeed(unitLease.cacheDir, ctx.cacheKey, ctx.languagePack.cacheSeed);
    }

    // Discharge unit source-file obligations and certify task-discharged placeholders at the published unit tree
    const unitSourceSet = new Set(unit.sourceFiles.map((f) => normalizeSourcePath(f)));
    for (const ob of ctx.obligationLedger.list()) {
      const belongsSource =
        ob.status === 'open'
        && ob.kind === 'source-file'
        && (ob.unitId === unit.id || unitSourceSet.has(normalizeSourcePath(ob.subject)));
      if (belongsSource) {
        const updated = ctx.obligationLedger.discharge(ob.id, {
          kind: 'unit-certificate',
          treeOid: publish.treeOid,
          unitId: unit.id,
          unitVersion: cert.unitVersion,
          certCommitOid: cert.commitOid,
          evidenceClass: cert.evidenceClass,
          status: cert.status,
          summary: `Unit "${unit.id}@v${cert.unitVersion}" reached ${cert.status} (${cert.evidenceClass})`,
        });
        ctx.ledger.upsertObligation(generation, updated);
        continue;
      }
      if (
        ob.kind === 'skeleton-placeholder'
        && ob.unitId === unit.id
        && ob.status === 'discharged'
        && ob.evidenceTreeOid !== publish.treeOid
      ) {
        const originTask = ob.witness?.kind === 'task-completion' ? ob.witness.taskId : ob.ownerTaskId;
        const updated = ctx.obligationLedger.discharge(ob.id, {
          kind: 'unit-certificate',
          treeOid: publish.treeOid,
          unitId: unit.id,
          unitVersion: cert.unitVersion,
          certCommitOid: cert.commitOid,
          evidenceClass: cert.evidenceClass,
          status: cert.status,
          ...(originTask ? { provenance: `task:${originTask}` } : {}),
          summary: `Placeholder certified in unit "${unit.id}@v${cert.unitVersion}" (${cert.status})`,
        });
        ctx.ledger.upsertObligation(generation, updated);
      }
    }

    // Trigger async generation-pinned advisory target index update
    if (ctx.targetIndex) {
      const changed = [
        ...publish.receipt.authoredDelta.added,
        ...publish.receipt.authoredDelta.modified,
      ];
      void bestEffortObservability(
        `schedule target index update for unit ${unit.id}`,
        () => ctx.targetIndex!.scheduleUpdate({ generation, commitOid: publish.commitOid, changedFiles: changed }),
        ctx.logger,
      );
    }

    ctx.progress.onUnitCertified(
      unit.id,
      cert.status === 'provisional' ? 'provisional' : 'certified',
    );
    ctx.logger.info(
      `Stage 3 published unit "${unit.id}@v${unitVersion}" (${cert.status}, evidence=${cert.evidenceClass}, commit=${publish.commitOid.slice(0, 8)})`,
    );
    await ctx.progress.writeSnapshot(ctx.stateDir);
    return cert;
  } finally {
    try {
      await releaseUnitLease();
    } finally {
      releaseUnitSlot();
    }
  }
}
