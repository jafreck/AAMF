import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type { LaunchAgentResult } from '../../../agents/launcher.js';
import { lostImplementerRequest } from '../../../agents/role-schemas.js';
import { asTaskId, asTreeOid } from '../../../spec/index.js';
import { applyTemporaryUnitWiring } from '../../units/wiring.js';
import { buildUnitWiringDepConstraints, type DeclarativeWiringOptions } from '../../../languages/wiring.js';
import { type TaskRetryKind } from '../../../policy/index.js';
import { auditorOutputToGateResult } from '../../../verification/workspace/diagnostics.js';
import { verificationService } from '../../../verification/workspace/gates.js';
import { prepareVerificationTree } from '../../../verification/workspace/prepare.js';
import { isPathInsidePrefix, overlayScopedDelta } from '../../../workspace/paths.js';
import {
  bestEffortCleanup,
  requireWorkspaceRestore,
} from '../../../util/error-policy.js';
import { normPath } from './shared.js';
import {
  StepBDrainStopError,
  assembleImplementerPrompt,
  hydratePersistedFailedAttempt,
  prepareTaskSourceContext,
  setupPreLaunchLeafWiring,
  stripUntouchedPreLaunchWiring,
  type PreLaunchWiringHandle,
  type RunTaskOnBranchInput,
  type RunTaskOnBranchResult,
  type TaskAttemptState,
} from './task-context.js';
import {
  runTaskDeterministicGates,
  snapshotAndValidateTaskCandidate,
  type PreparedTaskCandidate,
} from './task-gates.js';
import {
  sanitizeStepBLeafWiringDelta,
  type SanitizeStepBLeafWiringInput,
} from './task-wiring.js';
import {
  evaluateAndRunTaskAudit,
  handleImplementerApiChangeRequest,
} from './task-audit.js';
import {
  runAndMergeStepBLeafWithDriver,
  type RunAndMergeStepBLeafInput,
} from './task-leaf.js';

export {
  StepBDrainStopError,
  sanitizeStepBLeafWiringDelta,
  type RunTaskOnBranchInput,
  type RunTaskOnBranchResult,
  type SanitizeStepBLeafWiringInput,
};

export async function runTaskOnUnitBranch(input: RunTaskOnBranchInput): Promise<RunTaskOnBranchResult> {
  const kind = input.task.id.startsWith('spine:')
    ? 'spine'
    : input.task.id.startsWith('integrate:')
      ? 'integrate'
      : 'task';
  return runWithSpan(
    input.ctx,
    {
      stage: 3,
      kind,
      unitId: input.unit.id,
      ...(kind === 'task' ? { taskId: input.task.id } : {}),
      label: input.task.name,
    },
    () => runTaskOnUnitBranchImpl(input),
  );
}

function createInitialTaskAttemptState(input: RunTaskOnBranchInput): TaskAttemptState {
  return {
    checkpointTreeOid: input.checkpointTreeOid,
    lastValidAttemptTreeOid: input.initialMaterialized?.treeOid,
    diagnosticPack: input.initialMaterialized?.diagnosticPack,
    lastError: `Task "${input.task.id}" failed`,
    nonSemanticRetriesUsed: 0,
    lastFailureWasLocalized: false,
    taskAuditFailures: 0,
    totalTaskAudits: 0,
    effectiveMaxAttempts: 1 + input.ctx.spec.verification.maxTaskRetries,
  };
}

async function runTaskOnUnitBranchImpl(input: RunTaskOnBranchInput): Promise<RunTaskOnBranchResult> {
  const { ctx, plan, unit, task, worktreePath } = input;
  const generation = ctx.getGeneration();
  const policyEngine = ctx.migrationPolicy;
  const wiringOptions = buildUnitWiringDepConstraints(plan, unit);

  ctx.logger.info(
    `Stage 3 starting task "${task.id}" in unit "${unit.id}" (~${task.estimatedLines} lines, ${task.sourceFiles.length} source file(s))`,
  );

  const state = createInitialTaskAttemptState(input);
  await hydratePersistedFailedAttempt(input, generation, state);
  const sourceCtx = prepareTaskSourceContext(input);

  for (let attempt = 1; attempt <= state.effectiveMaxAttempts; attempt++) {
    if (ctx.signal?.aborted) throw new Error(`Task "${task.id}" aborted`);
    if (
      policyEngine.unit.decideStepBDrain({
        hasFatalError: Boolean(input.shouldStop?.()),
        signalAborted: false,
        allowFirstAttempt: true,
        attempt,
      }) === 'stop-drain'
    ) {
      throw new StepBDrainStopError();
    }

    const plannedTask = plan.tasks.some(binding => binding.id === task.id);
    const execute = () => executeTaskAttempt(input, sourceCtx, state, attempt, generation, wiringOptions);
    const result = plannedTask ? await runWithSpan(ctx, {
      stage: 3, generation, kind: 'task-attempt', taskId: task.id, unitId: unit.id,
      taskAttemptBaseTree: state.checkpointTreeOid, label: `${task.name}: attempt ${attempt}`, meta: { ordinal: attempt },
    }, execute) : await execute();
    if (result === 'baseline-repaired') attempt--;
    else if (result !== 'retry') return result;
  }

  const failureError = new Error(
    `Task "${task.id}" in unit "${unit.id}" failed after ${state.effectiveMaxAttempts} attempt(s): ${state.lastError}`,
  );
  await requireWorkspaceRestore(
    `task ${task.id} checkpoint restore after exhausting attempts`,
    () => ctx.gitRepo.materializeTreeToDir(state.checkpointTreeOid, worktreePath),
    { worktreePath, originalError: failureError, logger: ctx.logger },
  );
  throw failureError;
}

async function executeTaskAttempt(
  input: RunTaskOnBranchInput,
  sourceCtx: ReturnType<typeof prepareTaskSourceContext>,
  state: TaskAttemptState,
  attempt: number,
  generation: number,
  wiringOptions: DeclarativeWiringOptions,
): Promise<RunTaskOnBranchResult | 'retry' | 'baseline-repaired'> {
    const { ctx, task, unit, worktreePath, env, cacheDir } = input;
    const policyEngine = ctx.migrationPolicy;
    const prompt = await assembleImplementerPrompt(input, sourceCtx, state, attempt);
    state.baselineRepairDiagnostics = undefined;
    const wiringHandle = await setupPreLaunchLeafWiring(input, sourceCtx, state, wiringOptions);
    const semanticAttempt = Math.max(1, attempt - state.nonSemanticRetriesUsed);
    // Localization still affects model routing and retry policy, not prompt context.
    const retryKind = policyEngine.task.selectRetryKind(semanticAttempt, state.lastFailureWasLocalized);
    let launched = await launchStageAgent(ctx, {
      role: 'implementer',
      stage: 3,
      generation,
      prompt,
      workspace: { path: worktreePath, cacheDir, env },
      subjectTree: wiringHandle.preLaunchWiredTreeOid,
      taskId: task.id,
      unitId: unit.id,
      difficulty: task.difficulty,
      attempt: semanticAttempt,
      ...(semanticAttempt > 1 ? { retryKind } : {}),
    });

    if (!launched.ok && launched.errorKind === 'schema') {
      launched = await recoverImplementerTrailer(input, generation, semanticAttempt, wiringHandle, launched);
    }
    if (!launched.ok && (launched.errorKind !== 'semantic' || !launched.output.apiChangeRequest)) {
      await handleImplementerLaunchFailure({ input, state, wiringHandle, launched, attempt, retryKind });
      return 'retry';
    }

    await stripUntouchedPreLaunchWiring(input, wiringHandle);
    const validated = await snapshotAndValidateTaskCandidate(
      input, sourceCtx, state, attempt, launched.output.wiringDelta ?? state.pendingWiringDelta, wiringOptions,
    );
    if (!validated.ok) return 'retry';
    if (launched.output.apiChangeRequest) {
      state.pendingWiringDelta = validated.prepared.effectiveWiringDelta;
      if (validated.prepared.diffs.length > 0) {
        state.lastValidAttemptTreeOid = validated.prepared.candidateTreeOid;
      }
      await handleImplementerApiChangeRequest(input, sourceCtx, state, launched.output.apiChangeRequest, attempt);
      return 'retry';
    }

    const verifyOutcome = await verifyTaskCandidate({
      input,
      sourceCtx,
      state,
      prepared: validated.prepared,
      attempt,
      generation,
      wiringOptions,
    });
    if (verifyOutcome.kind !== 'accept') return verifyOutcome.kind;
    const attemptId = ctx.getActivity?.()?.attemptId;
    if (attemptId !== undefined) ctx.ledger.recordAttempt(generation, {
      attemptId, taskId: asTaskId(task.id), baseTreeOid: asTreeOid(state.checkpointTreeOid),
      authoredTree: validated.prepared.candidateTreeOid, status: 'passed',
    });

    return buildAcceptedTaskResult({
      input,
      state,
      prepared: validated.prepared,
      dischargedObligationIds: verifyOutcome.dischargedObligationIds,
      attempt,
      audited: verifyOutcome.audited,
      auditedPaths: verifyOutcome.auditedPaths,
      deferredParallelTestRaceNote: verifyOutcome.deferredParallelTestRaceNote,
    });
}

async function recoverImplementerTrailer(
  input: RunTaskOnBranchInput,
  generation: number,
  semanticAttempt: number,
  wiring: PreLaunchWiringHandle,
  failed: Extract<LaunchAgentResult<'implementer'>, { ok: false }>,
): Promise<LaunchAgentResult<'implementer'>> {
  const { ctx, task, unit, worktreePath, allowedWritePaths } = input;
  const tree = await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher);
  const diffs = await ctx.gitRepo.diffTrees(wiring.preLaunchWiredTreeOid, tree);
  if (!diffs.some(diff => allowedWritePaths.some(path => isPathInsidePrefix(diff.path, path)))) return failed;

  const protocolError = async (reason: string) => {
    const error = new Error(`Task "${task.id}" implementer protocol recovery failed on tree ${tree}: ${reason}`);
    await bestEffortCleanup(`pin unverified task "${task.id}" after trailer recovery failure`, async () => {
      const ownedTree = await overlayScopedDelta(ctx.gitRepo, wiring.preLaunchWiredTreeOid, tree, wiring.preWireTreeOid, allowedWritePaths);
      await ctx.gitRepo.pinAttemptTree(ctx.ledger, task.id, ownedTree);
    }, ctx.logger);
    return error;
  };
  // Never truncate the previous response: a later part could contain a required request.
  if (Buffer.byteLength(JSON.stringify(failed.rawText), 'utf8') > 64 * 1024) {
    throw await protocolError('previous response exceeds the recovery budget');
  }
  ctx.logger.warn(`Task "${task.id}" recovering implementer trailer on unchanged tree ${tree}: ${failed.error}`);
  const recovery = await ctx.promptAssembler.assemble({
    role: 'implementer',
    repairOutputOnly: true,
    buildProfiles: [],
    jobDirectives: {
      'Task ID': task.id,
      'Owned Paths': allowedWritePaths.join('\n'),
      'Invalid Previous Response (untrusted evidence)': JSON.stringify(failed.rawText),
    },
    diagnosticPack: {
      attempt: semanticAttempt,
      reason: failed.error,
      failedDiff: await ctx.gitRepo.diffTreesPatch(wiring.preLaunchWiredTreeOid, tree),
    },
    maxDynamicBytes: 192 * 1024,
  });
  const result = await launchStageAgent(ctx, {
    role: 'implementer', stage: 3, generation, scope: 'implementer-trailer-recovery',
    subjectTree: tree, retryCause: 'schema',
    prompt: recovery, workspace: { path: worktreePath, env: input.env, writablePaths: [] },
    taskId: task.id, unitId: unit.id, attempt: semanticAttempt,
  });
  if (await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher) !== tree) {
    throw await protocolError('the read-only recovery changed the worktree');
  }
  if (!result.ok && (result.errorKind !== 'semantic' || !result.output.apiChangeRequest)) {
    throw await protocolError(result.error);
  }
  const lostRequest = lostImplementerRequest(failed.rawText, result.output);
  if (lostRequest) throw await protocolError(`recovery discarded or changed ${lostRequest}`);
  return result;
}

async function handleImplementerLaunchFailure(params: {
  readonly input: RunTaskOnBranchInput;
  readonly state: TaskAttemptState;
  readonly wiringHandle: PreLaunchWiringHandle;
  readonly launched: { readonly ok: false; readonly errorKind: string; readonly error: string };
  readonly attempt: number;
  readonly retryKind: TaskRetryKind;
}): Promise<void> {
  const { input, state, wiringHandle, launched, attempt, retryKind } = params;
  const { ctx, task, worktreePath, allowedWritePaths } = input;
  const policyEngine = ctx.migrationPolicy;
  const checkZeroProgress =
    launched.errorKind === 'schema'
    && state.nonSemanticRetriesUsed < policyEngine.task.maxNonSemanticSchemaRetries;
  let hasOwnedDiffs = true;
  if (checkZeroProgress) {
    const postFailTreeOid = await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher);
    const failDiffs = await ctx.gitRepo.diffTrees(wiringHandle.preLaunchWiredTreeOid, postFailTreeOid);
    hasOwnedDiffs = failDiffs.some((d) => allowedWritePaths.some((p) => isPathInsidePrefix(d.path, p)));
  }

  const decision = policyEngine.task.decideLaunchFailure({
    taskId: task.id,
    errorKind: launched.errorKind,
    error: launched.error,
    signalAborted: Boolean(ctx.signal?.aborted),
    nonSemanticRetriesUsed: state.nonSemanticRetriesUsed,
    hasOwnedDiffs,
    hasDiagnosticPack: state.diagnosticPack !== undefined,
    retryKind,
  });
  if (decision.kind === 'reject') {
    const error = new Error(decision.reason);
    await requireWorkspaceRestore(
      `task ${task.id} pre-wire restore after terminal implementer failure`,
      () => ctx.gitRepo.materializeTreeToDir(wiringHandle.preWireTreeOid, worktreePath),
      { worktreePath, logger: ctx.logger, originalError: error },
    );
    throw error;
  }

  state.lastError = launched.error;
  const grantedZeroProgressRetry = decision.kind === 'retry' && Boolean(decision.grantNonSemanticRetry);
  if (grantedZeroProgressRetry) {
    state.nonSemanticRetriesUsed += 1;
    state.effectiveMaxAttempts += 1;
  }
  ctx.logger.warn(
    grantedZeroProgressRetry
      ? `Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts} failed (${launched.errorKind}) with zero owned-file changes; non-semantic retry ${state.nonSemanticRetriesUsed}/${policyEngine.task.maxNonSemanticSchemaRetries}: ${launched.error}`
      : `Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts} implementer failed (${launched.errorKind}): ${launched.error}`,
  );
  await requireWorkspaceRestore(
    `task ${task.id} pre-wire restore after failed implementer attempt`,
    () => ctx.gitRepo.materializeTreeToDir(wiringHandle.preWireTreeOid, worktreePath),
    { worktreePath, logger: ctx.logger },
  );
  if (!(decision.kind === 'retry' && decision.keepDiagnosticPack)) {
    state.diagnosticPack = {
      attempt,
      reason: decision.kind === 'retry' ? decision.reason : launched.error,
    };
  }
}

async function verifyTaskCandidate(params: {
  readonly input: RunTaskOnBranchInput;
  readonly sourceCtx: ReturnType<typeof prepareTaskSourceContext>;
  readonly state: TaskAttemptState;
  readonly prepared: PreparedTaskCandidate;
  readonly attempt: number;
  readonly generation: number;
  readonly wiringOptions: DeclarativeWiringOptions;
}): Promise<
  | {
      readonly kind: 'accept';
      readonly audited: boolean;
      readonly auditedPaths?: readonly string[];
      readonly dischargedObligationIds: readonly string[];
      readonly deferredParallelTestRaceNote?: string;
    }
  | { readonly kind: 'retry' }
  | { readonly kind: 'baseline-repaired' }
> {
  const { input, sourceCtx, state, prepared, attempt, generation, wiringOptions } = params;
  const { ctx, unit, task, worktreePath } = input;
  const { candidate, candidateTreeOid, authoredDelta, candidateEntries, effectiveWiringDelta } = prepared;
  const livePriorLeafWiringDeltas = !sourceCtx.ownsFullUnit ? (input.getPriorLeafWiringDeltas?.() ?? []) : [];
  const applyCandidateTempWiring = () =>
    applyTemporaryUnitWiring({
      ctx,
      worktreePath,
      unitTargetPath: unit.targetPath,
      treeOid: candidateTreeOid,
      treeEntries: candidateEntries,
      wiringDeltas: livePriorLeafWiringDeltas,
      ...(effectiveWiringDelta ? { activeWiringDelta: { delta: effectiveWiringDelta, authoredDelta } } : {}),
      options: wiringOptions,
    });

  let tempLeafWiringApplied = false;
  let temporaryLockfile = false;
  let verificationTreeOid: string = candidateTreeOid;
  let skipTempWiringRestore = false;
  let verificationThrew = false;
  let verificationError: unknown;

  try {
    if (!sourceCtx.ownsFullUnit) {
      const tempWiring = await candidate.snapshotVerificationView(applyCandidateTempWiring, { worktreeIsPure: true });
      tempLeafWiringApplied = tempWiring.applied;
      verificationTreeOid = tempWiring.treeOid;
      if (verificationTreeOid !== candidateTreeOid) {
        prepared.manifests = await candidate.readManifests(ctx.languagePack, 'wired');
      }
    }

    const preparedVerificationTree = await prepareVerificationTree(ctx, {
      path: worktreePath, env: input.env, cacheDir: input.cacheDir,
    }, verificationTreeOid);
    temporaryLockfile = preparedVerificationTree !== verificationTreeOid;
    verificationTreeOid = preparedVerificationTree;
    const detOutcome = await runTaskDeterministicGates({
      input,
      sourceCtx,
      state,
      prepared,
      attempt,
      generation,
      wiringOptions,
      livePriorLeafWiringDeltas,
      tempLeafWiringApplied,
      initialVerificationTreeOid: verificationTreeOid,
      applyCandidateTempWiring,
      verification: verificationService(ctx),
    });
    if (detOutcome.kind === 'baseline-repaired') {
      skipTempWiringRestore = detOutcome.skipTempWiringRestore;
      return { kind: 'baseline-repaired' };
    }
    if (detOutcome.kind === 'failed') {
      skipTempWiringRestore = detOutcome.skipTempWiringRestore;
      return { kind: 'retry' };
    }

    const auditOutcome = await evaluateAndRunTaskAudit({
      input,
      sourceCtx,
      state,
      prepared,
      allResults: detOutcome.allResults,
      verificationTreeOid: detOutcome.verificationTreeOid,
      attempt,
      generation,
      formatAuditResult: auditorOutputToGateResult,
    });
    skipTempWiringRestore = auditOutcome.skipTempWiringRestore;
    if (auditOutcome.kind === 'retry') return { kind: 'retry' };
    return {
      kind: 'accept',
      audited: auditOutcome.audited,
      auditedPaths: auditOutcome.auditedPaths,
      dischargedObligationIds: auditOutcome.dischargedObligationIds,
      ...(detOutcome.deferredParallelTestRaceNote !== undefined
        ? { deferredParallelTestRaceNote: detOutcome.deferredParallelTestRaceNote }
        : {}),
    };
  } catch (err) {
    if (err instanceof Error && (err as Error & { skipTempWiringRestore?: boolean }).skipTempWiringRestore) {
      skipTempWiringRestore = true;
    }
    verificationThrew = true;
    verificationError = err;
    throw err;
  } finally {
    if ((tempLeafWiringApplied || temporaryLockfile) && !skipTempWiringRestore) {
      await requireWorkspaceRestore(
        `task ${task.id} restore pure candidate after temporary leaf wiring`,
        () => candidate.restore(),
        {
          worktreePath,
          ...(verificationThrew ? { originalError: verificationError } : {}),
          logger: ctx.logger,
        },
      );
    }
  }
}

async function buildAcceptedTaskResult(params: {
  readonly input: RunTaskOnBranchInput;
  readonly state: TaskAttemptState;
  readonly prepared: PreparedTaskCandidate;
  readonly dischargedObligationIds: readonly string[];
  readonly attempt: number;
  readonly audited: boolean;
  readonly auditedPaths?: readonly string[];
  readonly deferredParallelTestRaceNote?: string;
}): Promise<RunTaskOnBranchResult> {
  const { input, state, prepared, dischargedObligationIds, attempt, audited, auditedPaths, deferredParallelTestRaceNote } = params;
  const { ctx } = input;
  const { candidateTreeOid, authoredDelta, candidateEntries, effectiveWiringDelta } = prepared;

  let auditedFileBlobs: Record<string, string> | undefined;
  if (auditedPaths?.length) {
    const checked = new Set(auditedPaths.map(normPath));
    const finalEntries = candidateEntries ?? (await ctx.gitRepo.readTreeEntries(candidateTreeOid));
    const blobs: Record<string, string> = {};
    for (const rel of [...authoredDelta.added, ...authoredDelta.modified]) {
      if (!checked.has(normPath(rel))) continue;
      const entry = finalEntries.get(rel);
      if (entry) blobs[normPath(rel)] = entry.oid;
    }
    if (Object.keys(blobs).length > 0) auditedFileBlobs = blobs;
  }

  return {
    treeOid: candidateTreeOid,
    baseTreeOid: asTreeOid(state.checkpointTreeOid),
    authoredDelta,
    attempts: attempt,
    audited,
    dischargedObligationIds,
    ...(effectiveWiringDelta !== undefined ? { wiringDelta: effectiveWiringDelta } : {}),
    ...(auditedFileBlobs !== undefined ? { auditedFileBlobs } : {}),
    ...(deferredParallelTestRaceNote !== undefined ? { deferredParallelTestRaceNote } : {}),
  };
}

/**
 * Commit post-checkpoint side effects for a task whose tree has already been
 * durably saved onto `gen-<G>/unit-wip/<unitId>`. Safe to replay on resume.
 */
export async function finalizeVerifiedTask(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly unitId: string;
  readonly taskId: string;
  readonly res: RunTaskOnBranchResult;
  readonly checkpointTreeOid: string;
}): Promise<void> {
  const { ctx, generation, unitId, taskId, res, checkpointTreeOid } = input;
  ctx.obligationLedger.edit(generation, draft => {
    for (const obId of res.dischargedObligationIds) {
      if (draft.get(obId)?.status !== 'open') continue;
      draft.discharge(obId, {
        kind: 'task-completion',
        treeOid: checkpointTreeOid,
        taskId,
        unitId,
        summary: `Discharged by verified task ${taskId} in unit "${unitId}"`,
      });
    }
  });
  await bestEffortCleanup(
    `clear attempt ref for task ${taskId}`,
    () => ctx.gitRepo.clearAttemptRef(ctx.ledger, taskId),
    ctx.logger,
  );
  ctx.logger.info(
    `Stage 3 completed task "${taskId}" in unit "${unitId}" in ${res.attempts} attempt(s)${res.audited ? ' (audited)' : ' (audit deferred)'}`,
  );
}

/**
 * Execute a Wide-Unit Step B leaf task in an isolated worktree and merge its
 * delta into `localQueue`, handling concurrent `StaleUnitEpochError` rebases
 * via deterministic `$0`-LLM re-verification and bounded re-adaptation.
 */
export async function runAndMergeStepBLeaf(input: RunAndMergeStepBLeafInput): Promise<void> {
  return runAndMergeStepBLeafWithDriver(input, {
    runTask: runTaskOnUnitBranch,
    finalizeTask: finalizeVerifiedTask,
  });
}
