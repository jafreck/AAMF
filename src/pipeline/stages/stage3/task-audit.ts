import { launchStageAgent, runWithSpan } from '../../runtime/context.js';
import { usableAuditOutput } from '../../../agents/launcher.js';
import { STAGE3_MAX_DYNAMIC_BYTES, type ApiChangeRequest, type AuditorOutput } from '../../../agents/index.js';
import { isBlockingFinding } from '../../../policy/index.js';
import { asTaskId, asTreeOid, resolvePolicySpec, type GateResult } from '../../../spec/index.js';
import {
  GateRunner,
  auditAssignmentError,
  buildDiagnosticPack,
  evaluateTaskRisk,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  reconcileAuditVerdicts,
  recordGateResultsToLedger,
  verifyPlaceholderWitnesses,
  withVerificationTree,
  type ChangedDiffInfo,
} from '../../../verification/index.js';
import { matchPathToCompilationUnit, overlayScopedDelta } from '../../../workspace/paths.js';
import { recordGateDispositionToLedger, runRecordedGateExecution, taskVerificationScope } from '../../../verification/workspace/ledger.js';
import { bestEffortObservability, formatErrorMessage } from '../../../util/error-policy.js';
import { buildUnitStructuralGuidance, candidateTextReadOptions } from './shared.js';
import {
  StepBDrainStopError,
  isUnmergedLeafSelfReference,
  writeAttemptOutput,
  type RunTaskOnBranchInput,
  type TaskAttemptState,
  type TaskSourceContext,
} from './task-context.js';
import type { PreparedTaskCandidate } from './task-gates.js';

export type AuditGateResultFormatter = (
  gateName: string,
  tier: 1 | 2 | 3,
  treeOid: string,
  durationMs: number,
  output: AuditorOutput,
) => GateResult;

export interface ApiChangeDispatchResult {
  readonly merged: boolean;
  readonly nextCheckpointTreeOid: string;
  readonly summaryNote: string;
  readonly changelogDiff?: string;
  readonly error?: string;
}

export async function dispatchTaskApiChangeRequest(
  input: RunTaskOnBranchInput,
  checkpointTreeOid: string,
  req: ApiChangeRequest,
  attempt: number,
): Promise<ApiChangeDispatchResult> {
  const { ctx, unit, task } = input;
  if (input.shouldStop?.()) {
    throw new StepBDrainStopError();
  }
  if (req.targetUnit === unit.id && input.onLocalSpineEvolution) {
    const res = await input.onLocalSpineEvolution(req, attempt);
    if (!res.merged) {
      return {
        merged: false,
        nextCheckpointTreeOid: checkpointTreeOid,
        summaryNote: '',
        ...(res.error ? { error: res.error } : {}),
      };
    }
    return {
      merged: true,
      nextCheckpointTreeOid: res.rebasedTreeOid ?? checkpointTreeOid,
      summaryNote: `Local spine for wide unit "${unit.id}" evolved`,
      ...(res.changelogDiff ? { changelogDiff: res.changelogDiff } : {}),
    };
  }
  const evo = await runWithSpan(
    ctx,
    {
      stage: 3,
      kind: 'api-evolution',
      unitId: unit.id,
      taskId: task.id,
      label: `API evolution: ${unit.id} -> ${req.targetUnit}`,
      meta: { targetUnit: req.targetUnit, attempt },
    },
    () => input.apiEvolution.evolve(unit.id, req, attempt),
  );
  if (!evo.merged) {
    return {
      merged: false,
      nextCheckpointTreeOid: checkpointTreeOid,
      summaryNote: '',
      ...(evo.error ? { error: evo.error } : {}),
    };
  }
  let nextCheckpointTreeOid = checkpointTreeOid;
  if (input.onUnitRebased) {
    const rebased = await input.onUnitRebased(checkpointTreeOid);
    nextCheckpointTreeOid = rebased.rebasedTreeOid;
  }
  return {
    merged: true,
    nextCheckpointTreeOid,
    summaryNote: `Upstream unit "${evo.targetUnit}" evolved to v${evo.newVersion} (${evo.path})`,
    ...(evo.changelogDiff ? { changelogDiff: evo.changelogDiff } : {}),
  };
}

export async function handleImplementerApiChangeRequest(
  input: RunTaskOnBranchInput,
  sourceCtx: TaskSourceContext,
  state: TaskAttemptState,
  req: ApiChangeRequest,
  attempt: number,
): Promise<void> {
  const { ctx, unit, task, worktreePath, allowedWritePaths, apiBudget } = input;
  const policyEngine = ctx.migrationPolicy;
  const selfRefError =
    !sourceCtx.ownsFullUnit && req.targetUnit === unit.id
      ? isUnmergedLeafSelfReference(req, allowedWritePaths)
      : undefined;
  const budgetCheck = selfRefError
    ? { allowed: false, reason: selfRefError }
    : apiBudget.tryAcquire(req, task.id);
  const decision = policyEngine.task.decideImplementerApiRequest({
    request: req,
    ...(selfRefError ? { selfRefError } : {}),
    budgetAllowed: budgetCheck.allowed,
    ...(budgetCheck.reason ? { budgetReason: budgetCheck.reason } : {}),
    allowedWritePaths,
  });

  if (decision.kind !== 'evolve-api') {
    const reason = decision.kind === 'retry' ? decision.reason : 'API change request rejected';
    state.lastError = selfRefError ?? budgetCheck.reason ?? reason;
    ctx.logger.warn(
      selfRefError
        ? `Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts}: host rejected invalid local spine request at $0: ${selfRefError}`
        : `Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts}: ${state.lastError}`,
    );
    await ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid ?? state.checkpointTreeOid, worktreePath);
    state.diagnosticPack = { attempt, reason };
    return;
  }

  const oldCheckpointTreeOid = state.checkpointTreeOid;
  const evo = await dispatchTaskApiChangeRequest(input, state.checkpointTreeOid, req, attempt);
  apiBudget.recordOutcome(evo.merged, task.id);
  if (evo.merged) {
    state.checkpointTreeOid = evo.nextCheckpointTreeOid;
    if (state.lastValidAttemptTreeOid) {
      const rebasedPriorTree = await overlayScopedDelta(
        ctx.gitRepo,
        oldCheckpointTreeOid,
        state.lastValidAttemptTreeOid,
        state.checkpointTreeOid,
        allowedWritePaths,
      );
      await ctx.gitRepo.materializeTreeToDir(rebasedPriorTree, worktreePath);
      state.lastValidAttemptTreeOid = rebasedPriorTree;
      if (state.lastAuditedTreeOid) {
        state.lastAuditedTreeOid = rebasedPriorTree;
      }
    } else {
      await ctx.gitRepo.materializeTreeToDir(state.checkpointTreeOid, worktreePath);
      state.lastAuditedTreeOid = undefined;
      state.frozenTaskAuditQueue = undefined;
    }
    state.effectiveMaxAttempts += 1;
    state.diagnosticPack = {
      attempt,
      reason: `${evo.summaryNote}. Continue implementing "${task.id}" against the updated API.`,
      ...(evo.changelogDiff ? { failedDiff: evo.changelogDiff } : {}),
    };
  } else {
    await ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid ?? state.checkpointTreeOid, worktreePath);
    state.lastError = `API change request for "${req.targetUnit}" rejected: ${evo.error ?? 'unknown error'}`;
    ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts}: ${state.lastError}`);
    state.diagnosticPack = { attempt, reason: state.lastError };
  }
}

export type TaskAuditPhaseOutcome =
  | {
      readonly kind: 'accept';
      readonly audited: boolean;
      readonly auditedPaths?: readonly string[];
      readonly dischargedObligationIds: readonly string[];
      readonly skipTempWiringRestore: false;
    }
  | {
      readonly kind: 'retry';
      readonly skipTempWiringRestore: boolean;
    };

export async function evaluateAndRunTaskAudit(params: {
  readonly input: RunTaskOnBranchInput;
  readonly sourceCtx: TaskSourceContext;
  readonly state: TaskAttemptState;
  readonly prepared: PreparedTaskCandidate;
  readonly allResults: GateResult[];
  readonly verificationTreeOid: string;
  readonly attempt: number;
  readonly generation: number;
  readonly formatAuditResult: AuditGateResultFormatter;
}): Promise<TaskAuditPhaseOutcome> {
  const {
    input,
    sourceCtx,
    state,
    prepared,
    allResults,
    verificationTreeOid,
    attempt,
    generation,
    formatAuditResult,
  } = params;
  const { ctx, plan, unit, task, worktreePath, allowedWritePaths, apiBudget } = input;
  const { candidateTreeOid, diffs, authoredDelta, unifiedDiff } = prepared;
  const policy = resolvePolicySpec(ctx.spec.policy);
  const policyEngine = ctx.migrationPolicy;
  const recordedScope = taskVerificationScope(ctx, unit.id, task.id);
  const placeholders = ctx.obligationLedger.list({
    kind: 'skeleton-placeholder', ownerTaskId: task.id, unitId: unit.id, status: 'open',
  });

  const taskChangedFiles = [...authoredDelta.added, ...authoredDelta.modified];
  const risk = evaluateTaskRisk({
    planHash: plan.planHash,
    treeOid: candidateTreeOid,
    task,
    sampleRate: ctx.spec.verification.sampleRate,
    authoredDelta,
    unifiedDiff,
    priorFailure: attempt > 1 || state.diagnosticPack !== undefined,
    usedWaiver: policy.waivers.length > 0,
    requiresTaskEvidence: placeholders.length > 0 || prepared.effectiveWiringDelta !== undefined,
    publicBoundaryPaths: unit.isPublicBoundary || unit.externalContract ? [unit.targetPath] : [],
  });

  const downstreamCanCover = !risk.requiresImmediateAudit && (await Promise.all(taskChangedFiles.map(async path =>
    matchPathToCompilationUnit(path, plan.units)?.id === unit.id
      && !ctx.languagePack.manifestNames.includes(basename(path))
      && await prepared.candidate.read(path, 'pure', candidateTextReadOptions(ctx, path)) !== undefined,
  ))).every(Boolean);
  if (downstreamCanCover) {
    const deferred = withVerificationTree({
      gateName: `task-audit:${task.id}`,
      tier: 1,
      passed: false,
      treeOid: candidateTreeOid,
      durationMs: 0,
      findings: [],
      deferred: true,
      ...(risk.deferralReason ? { deferralReason: risk.deferralReason } : {}),
      evidence: {
        gateKind: 'semantic-audit',
        status: 'deferred',
        requiredDownstreamFiles: taskChangedFiles,
        sampleHashValue: risk.sampleHashValue,
      },
    }, verificationTreeOid);
    recordGateDispositionToLedger(ctx, generation, recordedScope.kind, recordedScope.id, deferred,
      'deferral', 'Task audit risk and sampling decision', 3);
    recordGateResultsToLedger(ctx, generation, recordedScope.kind, recordedScope.id, allResults);
    allResults.push(deferred);
    return { kind: 'accept', audited: false, dischargedObligationIds: [], skipTempWiringRestore: false };
  }

  state.totalTaskAudits += 1;
  const auditStart = Date.now();
  const assigned = state.frozenTaskAuditQueue ?? [];
  const isTaskReaudit = assigned.length > 0;
  const retryDiffs = isTaskReaudit && state.lastAuditedTreeOid
    ? await ctx.gitRepo.diffTrees(state.lastAuditedTreeOid, candidateTreeOid)
    : diffs;
  let retryPatch = '';
  if (isTaskReaudit && state.lastAuditedTreeOid) {
    try {
      retryPatch = await ctx.gitRepo.diffTreesPatch(state.lastAuditedTreeOid, candidateTreeOid);
    } catch (patchErr) {
      ctx.logger.warn(`Task "${task.id}" causal re-audit diff unavailable: ${formatErrorMessage(patchErr)}`);
    }
  }
  const requiredSections: Record<string, string> = {
    'Tree OID': candidateTreeOid,
    'Required Task Coverage': [
      'Inspect each changed target file and list it in `coverage.checkedFiles`:',
      ...taskChangedFiles.map(path => `- \`${path}\``),
    ].join('\n'),
  };
  if (placeholders.length > 0) {
    requiredSections['Tracked Placeholder Obligations'] = [
      'For each verified implementation, return a `placeholderWitnesses` entry with its exact `obligationId` and a changed `targetPath` also in `coverage.checkedFiles`. Do not attest to a placeholder that still lacks its implementation.',
      ...placeholders.map((item) => `- ${JSON.stringify(item.id)}: ${item.subject}`),
    ].join('\n');
  }
  if (!sourceCtx.ownsFullUnit) {
    requiredSections['Wide-Unit Leaf Wiring'] =
      `This task is a parallel Wide-Unit Step B leaf restricted to its owned files (\`${allowedWritePaths.join('`, `')}\`). Crate-root module declarations have been temporarily wired in this worktree for leaf build/test verification and will be finalized in Step C. Do NOT fail this task for crate-root re-exports or barrel edits outside its owned paths.`;
  }
  if (isTaskReaudit) {
    requiredSections['Task Re-Audit Scope'] =
      'Re-audit the frozen finding queue F_0. Return one verdict per assigned ID citing an exact checked repair file. For a newly introduced regression, set `causedByChange` to the exact changed target `filePath` and, when available, the new-side changed `line`. Do not report unrelated observations.';
    requiredSections['Prior Task Audit Findings (Frozen Queue F_0)'] = assigned
      .map((f) => `- ${JSON.stringify(f)}`)
      .join('\n');
  }
  const auditPrompt = await ctx.promptAssembler.assemble({
    role: 'auditor',
    auditProfile: 'task',
    unitId: unit.id,
    maxDynamicBytes: STAGE3_MAX_DYNAMIC_BYTES,
    ...(isTaskReaudit ? { diagnosticPack: {
      attempt, reason: 'Changes since the last audited tree', failedDiff: retryPatch,
    } } : {}),
    taskContext: {
      task,
      ...(sourceCtx.sourceFiles.length > 0 ? { sourceFiles: [...sourceCtx.sourceFiles] } : {}),
      sourceCoverage: [...sourceCtx.sourceCoverage],
      targetFiles: taskChangedFiles,
      requiredSections,
      extraSections: {
        'Audit Risk Triggers': risk.reasons.join(', ') || 'Files outside downstream certification scope',
        ...buildUnitStructuralGuidance(unit),
      },
    },
  });
  const executeAudit = async () => {
    const launchAudit = (retryCause?: 'schema') => launchStageAgent(ctx, {
      role: 'auditor',
      stage: 3,
      generation,
      scope: 'task-audit',
      retryCause,
      subjectTree: verificationTreeOid,
      prompt: auditPrompt,
      workspace: worktreePath,
      taskId: task.id,
      unitId: unit.id,
      attempt,
    });
    const auditInfrastructureFailure = async (reason: string): Promise<never> => {
      await bestEffortObservability(`pin unverified task "${task.id}" after auditor failure`,
        () => ctx.gitRepo.pinAttemptTree(ctx.ledger, task.id, candidateTreeOid), ctx.logger);
      throw new Error(`Task "${task.id}" auditor infrastructure failure on ${verificationTreeOid}: ${reason}`);
    };
    let auditRes = await launchAudit();
    if (!auditRes.ok && auditRes.errorKind === 'schema') {
      ctx.signal?.throwIfAborted();
      const currentTree = await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher);
      if (currentTree !== verificationTreeOid) {
        return auditInfrastructureFailure(`audit retry refused: verification tree changed to ${currentTree}`);
      }
      ctx.logger.warn(`Task "${task.id}" auditor ${auditRes.errorKind} failure; retrying once on ${verificationTreeOid}: ${auditRes.error}`);
      auditRes = await launchAudit('schema');
      if (await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher) !== verificationTreeOid) {
        return auditInfrastructureFailure('audit retry changed the verification tree');
      }
    }
    if (!auditRes.ok && auditRes.errorKind !== 'semantic') {
      return auditInfrastructureFailure(`${auditRes.errorKind}: ${auditRes.error}`);
    }
    const auditOutput = usableAuditOutput(auditRes);
    if (!auditOutput) return auditInfrastructureFailure(!auditRes.ok ? auditRes.error : 'missing evidence');
    let rawAudit: GateResult = withVerificationTree(
      formatAuditResult(`task-audit:${task.id}`, 1, candidateTreeOid, Date.now() - auditStart, auditOutput),
      verificationTreeOid,
    );

    if (isTaskReaudit) {
      const diffInfo: ChangedDiffInfo | undefined = retryPatch ? extractChangedDiffInfo(retryPatch) : undefined;
      const retryChangedFiles = new Set(retryDiffs.map((d) => d.path));
      const frozenIds = new Set(assigned.map((f) => f.id));
      const causal = filterCausalReauditFindings(
        rawAudit.findings,
        frozenIds,
        retryChangedFiles,
        diffInfo,
      );
      const findings = reconcileAuditVerdicts(assigned, causal.retainedFindings, auditOutput);
      rawAudit = {
        ...rawAudit,
        passed: auditOutput.status === 'completed' && !findings.some(isBlockingFinding)
          && !auditOutput.verdicts?.some(verdict => verdict.status === 'incomplete'),
        findings,
      };
    }

    const assignmentError = auditAssignmentError(auditOutput, assigned);
    if (assignmentError || auditOutput.apiChangeRequest) {
      rawAudit = {
        ...rawAudit, passed: false, evidence: { ...rawAudit.evidence, status: 'failed' },
        findings: [...rawAudit.findings, {
          id: `${rawAudit.gateName}:pending`, severity: 'critical', category: 'audit-error',
          message: assignmentError ?? `Pending API change: ${auditOutput.apiChangeRequest!.reason}`,
        }],
      };
    }
    const placeholderEvidence = verifyPlaceholderWitnesses(
      placeholders, new Set(taskChangedFiles), auditRes.ok && rawAudit.passed ? auditOutput : undefined,
    );
    if (placeholderEvidence.findings.length > 0) {
      rawAudit = { ...rawAudit, passed: false, findings: [...rawAudit.findings, ...placeholderEvidence.findings] };
    } else if (placeholderEvidence.witnesses.length > 0) {
      rawAudit = { ...rawAudit, evidence: { ...rawAudit.evidence, placeholderWitnesses: placeholderEvidence.witnesses } };
    }
    const auditRunner = new GateRunner({ waivers: policy.waivers });
    const evaluated = await auditRunner.runAll(candidateTreeOid, [
      { name: rawAudit.gateName, tier: 1, gateKind: 'semantic-audit', expectedCheckedFiles: taskChangedFiles, run: async () => rawAudit },
    ]);
    return { ...evaluated, auditOutput, assignmentError, dischargedObligationIds: placeholderEvidence.witnesses.map((witness) => witness.obligationId) };
  };
  const enforcedAudit = await runRecordedGateExecution(ctx, generation,
    { ...recordedScope, treeOid: candidateTreeOid, verificationTreeOid }, executeAudit);
  const { auditOutput } = enforcedAudit;
  allResults.push(...enforcedAudit.results);
  recordGateResultsToLedger(ctx, generation, recordedScope.kind, recordedScope.id, allResults);

  if (!auditOutput.apiChangeRequest && enforcedAudit.passed) {
    return {
      kind: 'accept', audited: true, auditedPaths: auditOutput.coverage.checkedFiles,
      dischargedObligationIds: enforcedAudit.dischargedObligationIds, skipTempWiringRestore: false,
    };
  }

  const auditorApiReq = enforcedAudit.assignmentError ? undefined : auditOutput.apiChangeRequest;
  const auditorSelfRefErr =
    auditorApiReq && !sourceCtx.ownsFullUnit && auditorApiReq.targetUnit === unit.id
      ? isUnmergedLeafSelfReference(auditorApiReq, allowedWritePaths)
      : undefined;
  const auditorApiDecision = policyEngine.task.decideAuditorApiRequest({
    ...(auditorApiReq ? { request: auditorApiReq } : {}),
    ...(auditorSelfRefErr ? { selfRefError: auditorSelfRefErr } : {}),
  });

  let apiEvoNote = '';
  let apiEvoChangelogDiff: string | undefined;
  let rebasedOnAuditorRequest = false;
  let effectiveCandidateTreeOid = candidateTreeOid;

  if (auditorApiDecision.kind === 'reject-self-ref') {
    ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts}: rejected invalid auditor local spine request at $0: ${auditorApiDecision.reason}`);
    apiEvoNote = ` ${auditorApiDecision.reason}`;
  } else if (auditorApiDecision.kind === 'evolve-api') {
    const budgetCheck = apiBudget.tryAcquire(auditorApiDecision.request, task.id);
    if (!budgetCheck.allowed) {
      ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts}: auditor apiChangeRequest not dispatched: ${budgetCheck.reason}`);
      apiEvoNote = ` ${budgetCheck.reason!}. Resolve the audit findings strictly within your owned files.`;
    } else {
      const oldCheckpointTreeOid = state.checkpointTreeOid;
      const evo = await dispatchTaskApiChangeRequest(input, state.checkpointTreeOid, auditorApiDecision.request, attempt);
      apiBudget.recordOutcome(evo.merged, task.id);
      if (evo.merged) {
        state.checkpointTreeOid = evo.nextCheckpointTreeOid;
        const rebasedCandidateTreeOid = await overlayScopedDelta(
          ctx.gitRepo,
          oldCheckpointTreeOid,
          candidateTreeOid,
          state.checkpointTreeOid,
          allowedWritePaths,
        );
        await ctx.gitRepo.materializeTreeToDir(rebasedCandidateTreeOid, worktreePath);
        effectiveCandidateTreeOid = asTreeOid(rebasedCandidateTreeOid);
        rebasedOnAuditorRequest = true;
        apiEvoChangelogDiff = evo.changelogDiff;
        state.effectiveMaxAttempts += 1;
        apiEvoNote = ` ${evo.summaryNote} per auditor request.`;
      } else {
        const rejectMsg = `Auditor API change request for "${auditorApiDecision.request.targetUnit}" rejected: ${evo.error ?? 'unknown error'}. Resolve the audit findings strictly within your owned files.`;
        ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts}: ${rejectMsg}`);
        apiEvoNote = ` ${rejectMsg}`;
      }
    }
  }

  const pack = buildDiagnosticPack(enforcedAudit.failedResults, { unifiedDiff });
  state.lastError = pack.summary;
  const findingCount = enforcedAudit.failedResults.reduce((s, r) => s + r.findings.length, 0);
  const blocking = enforcedAudit.failedResults
    .flatMap((r) => r.findings)
    .filter((f) => isBlockingFinding(f) && f.category !== 'audit-error' && f.category !== 'unverified-placeholder'
      && !f.category.startsWith('semantic-audit-'));

  const auditDecision = policyEngine.task.decideAuditOutcome({
    enforcedPassed: false,
    auditOk: !enforcedAudit.assignmentError,
    rebasedOnAuditorRequest,
    blockingFindings: blocking,
    findingCount,
    taskAuditFailures: state.taskAuditFailures,
    totalTaskAudits: state.totalTaskAudits,
    maxTaskAuditRounds: ctx.spec.verification.maxAuditRounds,
    attempt,
    effectiveMaxAttempts: state.effectiveMaxAttempts,
    hasFrozenQueue: state.frozenTaskAuditQueue !== undefined,
    failureSummary: pack.summary,
  });

  if (auditDecision.kind !== 'accept') {
    state.lastFailureWasLocalized = auditDecision.isLocalizedFailure;
    state.taskAuditFailures = auditDecision.nextTaskAuditFailures;
    if (auditDecision.shouldFreezeQueue) {
      state.frozenTaskAuditQueue = [...blocking];
    }
    state.lastAuditedTreeOid = effectiveCandidateTreeOid;
  }

  if (auditDecision.kind === 'defer-audit' && !auditorApiReq && placeholders.length === 0) {
    ctx.obligationLedger.edit(generation, draft => {
      for (const f of auditDecision.blockingFindings) {
      const obId = `audit-debt:${unit.id}:task:${task.id}:${f.id}`;
      if (!draft.get(obId)) {
        draft.seed([
          {
            id: obId,
            kind: 'audit-debt',
            subject: `[${f.category}] ${f.filePath ?? unit.targetPath}: ${f.message}`,
            targetPath: f.filePath ?? unit.targetPath,
            ownerTaskId: task.id,
            unitId: unit.id,
          },
        ]);
      }
      }
    });
    ctx.logger.warn(
      `Task "${task.id}" deterministic gates passed; deferring ${auditDecision.blockingFindings.length} contested task-audit finding(s) to unit "${unit.id}" Unit Gate as tracked audit-debt after ${state.taskAuditFailures} audit sweep(s)`,
    );
    return { kind: 'accept', audited: true, dischargedObligationIds: [], skipTempWiringRestore: false };
  }

  ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts} failed task-audit: ${pack.summary}`);
  await bestEffortObservability(
    `pin attempt tree for task ${task.id}`,
    () => ctx.gitRepo.pinAttemptTree(ctx.ledger, task.id, effectiveCandidateTreeOid),
    ctx.logger,
  );
  const attemptId = ctx.getActivity?.()?.attemptId;
  if (attemptId !== undefined) ctx.ledger.recordAttempt(generation, {
    attemptId,
    taskId: asTaskId(task.id),
    baseTreeOid: asTreeOid(state.checkpointTreeOid),
    authoredTree: asTreeOid(effectiveCandidateTreeOid),
    status: 'failed',
    diagnosticPath: await writeAttemptOutput(ctx, attemptId, pack.commandOutput),
    diagnostic: {
      reason: `${pack.summary}${apiEvoNote}`,
      summary: pack.summary,
      failureKind: 'task-audit',
      ownedPaths: task.ownedPaths,
      findings: pack.findings,
      ...(state.frozenTaskAuditQueue ? { frozenTaskAuditQueue: state.frozenTaskAuditQueue } : {}),
    },
  });
  state.lastValidAttemptTreeOid = effectiveCandidateTreeOid;
  state.diagnosticPack = {
    attempt,
    reason: `${pack.summary}${apiEvoNote}`,
    commandOutput: pack.commandOutput ?? pack.summary,
    findings: pack.findings,
    ...(apiEvoChangelogDiff ? { failedDiff: apiEvoChangelogDiff } : {}),
  };
  return { kind: 'retry', skipTempWiringRestore: rebasedOnAuditorRequest };
}
import { basename } from 'node:path';
