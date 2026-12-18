import type { ApiChangeRequest } from '../../../agents/index.js';
import { asTaskId, asTreeOid, resolvePolicySpec, type GateResult } from '../../../spec/index.js';
import { bestEffortObservability, formatErrorMessage } from '../../../util/error-policy.js';
import {
  buildDiagnosticPack, evaluateTaskRisk, extractChangedDiffInfo, recordGateDispositionToLedger,
  recordGateResultsToLedger, taskVerificationScope, withVerificationTree,
} from '../../../verification/index.js';
import { overlayScopedDelta } from '../../../workspace/paths.js';
import { runWithSpan } from '../../runtime/context.js';
import { NON_CODE_AUDIT_CATEGORIES, readAuditFile, runStage3Audits } from './audit.js';
import {
  StepBDrainStopError, isUnmergedLeafSelfReference, writeAttemptOutput,
  type RunTaskOnBranchInput, type TaskAttemptState, type TaskSourceContext,
} from './task-context.js';
import type { PreparedTaskCandidate } from './task-gates.js';

/** Both issuers rebase only the owned delta. The auditor's candidate may still have temporary wiring on disk. */
async function requestTaskApiChange(
  input: RunTaskOnBranchInput, sourceCtx: TaskSourceContext, state: TaskAttemptState,
  req: ApiChangeRequest, attempt: number, auditedCandidate?: string,
) {
  const { ctx, task, unit, worktreePath, apiBudget, allowedWritePaths } = input;
  const policy = ctx.migrationPolicy.task;
  const selfRefError = !sourceCtx.ownsFullUnit && req.targetUnit === unit.id
    ? isUnmergedLeafSelfReference(req, allowedWritePaths) : undefined;
  const warn = (reason: string) => ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts}: ${reason}`);
  const withinScope = 'Resolve the audit findings strictly within your owned files.';
  const rejected = (reason: string, error = reason, warning = error) => {
    warn(warning);
    return { merged: false, reason, error, changelogDiff: undefined };
  };
  if (auditedCandidate) {
    const decision = policy.decideAuditorApiRequest({ request: req, selfRefError });
    if (decision.kind === 'reject-self-ref') {
      return rejected(decision.reason, `rejected invalid auditor local spine request at $0: ${decision.reason}`);
    }
    if (decision.kind !== 'evolve-api') return rejected('Auditor API request rejected');
    const budget = apiBudget.tryAcquire(decision.request, task.id);
    if (!budget.allowed) return rejected(`${budget.reason}. ${withinScope}`, `auditor apiChangeRequest not dispatched: ${budget.reason}`);
  } else {
    const budget = selfRefError ? { allowed: false, reason: selfRefError } : apiBudget.tryAcquire(req, task.id);
    const decision = policy.decideImplementerApiRequest({
      request: req, selfRefError, budgetAllowed: budget.allowed, budgetReason: budget.reason, allowedWritePaths,
    });
    if (decision.kind !== 'evolve-api') {
      const reason = decision.kind === 'retry' ? decision.reason : 'API change request rejected';
      const warning = selfRefError ? `host rejected invalid local spine request at $0: ${selfRefError}` : undefined;
      return rejected(reason, selfRefError ?? budget.reason ?? reason, warning);
    }
  }

  if (input.shouldStop?.()) throw new StepBDrainStopError();
  const base = state.checkpointTreeOid;
  const local = req.targetUnit === unit.id && input.onLocalSpineEvolution;
  const evo = local ? await local(req, attempt) : await runWithSpan(ctx, {
    stage: 3, kind: 'api-evolution', unitId: unit.id, taskId: task.id,
    label: `API evolution: ${unit.id} -> ${req.targetUnit}`, meta: { targetUnit: req.targetUnit, attempt },
  }, () => input.apiEvolution.evolve(unit.id, req, attempt));
  if (!evo.merged) {
    apiBudget.recordOutcome(false, task.id);
    const error = `API change request for "${req.targetUnit}" rejected: ${evo.error ?? 'unknown error'}`;
    return rejected(auditedCandidate ? `Auditor ${error}. ${withinScope}` : error);
  }
  const upstream = 'targetUnit' in evo;
  const summary = upstream
    ? `Upstream unit "${evo.targetUnit}" evolved to v${evo.newVersion} (${evo.path})`
    : `Local spine for wide unit "${unit.id}" evolved`;
  const rebased = upstream ? await input.onUnitRebased?.(base) : evo;
  apiBudget.recordOutcome(true, task.id);
  state.checkpointTreeOid = rebased?.rebasedTreeOid ?? base;
  const prior = auditedCandidate ?? state.lastValidAttemptTreeOid;
  if (prior) {
    state.lastValidAttemptTreeOid = await overlayScopedDelta(ctx.gitRepo, base, prior, state.checkpointTreeOid, allowedWritePaths);
    if (state.lastAuditedTreeOid) state.lastAuditedTreeOid = state.lastValidAttemptTreeOid;
  } else {
    state.lastAuditedTreeOid = undefined;
    state.frozenTaskAuditQueue = undefined;
  }
  await ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid ?? state.checkpointTreeOid, worktreePath);
  state.effectiveMaxAttempts++;
  const reason = auditedCandidate
    ? `${summary} per auditor request.`
    : `${summary}. Continue implementing "${task.id}" against the updated API.`;
  return { merged: true, reason, error: undefined, changelogDiff: evo.changelogDiff };
}

export async function handleImplementerApiChangeRequest(
  input: RunTaskOnBranchInput, sourceCtx: TaskSourceContext, state: TaskAttemptState, req: ApiChangeRequest, attempt: number,
): Promise<void> {
  const { reason, error, changelogDiff } = await requestTaskApiChange(input, sourceCtx, state, req, attempt);
  if (error) {
    state.lastError = error;
    await input.ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid ?? state.checkpointTreeOid, input.worktreePath);
  }
  state.diagnosticPack = { attempt, reason, ...(changelogDiff ? { failedDiff: changelogDiff } : {}) };
}

type TaskAuditPhaseOutcome =
  | {
      readonly kind: 'accept';
      readonly audited: boolean;
      readonly auditedPaths?: readonly string[];
      readonly dischargedObligationIds: readonly string[];
      readonly skipTempWiringRestore: false;
    }
  | { readonly kind: 'retry'; readonly skipTempWiringRestore: boolean };

export async function evaluateAndRunTaskAudit(params: {
  readonly input: RunTaskOnBranchInput;
  readonly sourceCtx: TaskSourceContext;
  readonly state: TaskAttemptState;
  readonly prepared: PreparedTaskCandidate;
  readonly allResults: GateResult[];
  readonly verificationTreeOid: string;
  readonly attempt: number;
  readonly generation: number;
}): Promise<TaskAuditPhaseOutcome> {
  const { input, sourceCtx, state, prepared, allResults, verificationTreeOid, attempt, generation } = params;
  const { ctx, plan, unit, task, worktreePath, allowedWritePaths } = input;
  const { candidateTreeOid: treeOid, diffs, authoredDelta, unifiedDiff } = prepared;
  const scope = taskVerificationScope(ctx, unit.id, task.id);
  const gateName = `task-audit:${task.id}`;
  const obligations = ctx.obligationLedger.list({
    kind: 'skeleton-placeholder', ownerTaskId: task.id, unitId: unit.id, status: 'open',
  });
  const files = [...authoredDelta.added, ...authoredDelta.modified];
  const risk = evaluateTaskRisk({
    planHash: plan.planHash,
    treeOid,
    task,
    sampleRate: ctx.spec.verification.sampleRate,
    authoredDelta,
    unifiedDiff,
    priorFailure: attempt > 1 || state.diagnosticPack !== undefined,
    usedWaiver: resolvePolicySpec(ctx.spec.policy).waivers.length > 0,
    requiresTaskEvidence: obligations.length > 0 || prepared.effectiveWiringDelta !== undefined,
    publicBoundaryPaths: unit.isPublicBoundary || unit.externalContract ? [unit.targetPath] : [],
  });
  const downstreamCanCover = !risk.requiresImmediateAudit && (await Promise.all(files.map(path =>
    readAuditFile(ctx, plan, unit, prepared.candidate, path),
  ))).every(text => text !== undefined);
  if (downstreamCanCover) {
    const deferred = withVerificationTree({
      gateName, tier: 1, passed: false, treeOid, durationMs: 0, findings: [],
      deferred: true, deferralReason: risk.deferralReason,
      evidence: {
        gateKind: 'semantic-audit', status: 'deferred',
        requiredDownstreamFiles: files, sampleHashValue: risk.sampleHashValue,
      },
    }, verificationTreeOid);
    recordGateDispositionToLedger(ctx, generation, scope.kind, scope.id, deferred, 'deferral', 'Task audit risk and sampling decision', 3);
    recordGateResultsToLedger(ctx, generation, scope.kind, scope.id, allResults);
    allResults.push(deferred);
    return { kind: 'accept', audited: false, dischargedObligationIds: [], skipTempWiringRestore: false };
  }

  state.totalTaskAudits++;
  const assigned = state.frozenTaskAuditQueue ?? [];
  const base = assigned.length ? state.lastAuditedTreeOid : undefined;
  const retryDiffs = base ? await ctx.gitRepo.diffTrees(base, treeOid) : diffs;
  const patch = base ? await ctx.gitRepo.diffTreesPatch(base, treeOid).catch(error => {
    ctx.logger.warn(`Task "${task.id}" causal re-audit diff unavailable: ${formatErrorMessage(error)}`);
    return '';
  }) : '';
  const changes = assigned.length
    ? { ...extractChangedDiffInfo(patch), changedFiles: new Set(retryDiffs.map(d => d.path)) }
    : undefined;
  const [audit] = await runStage3Audits(ctx, { unit, plan, worktreePath, treeOid, generation, attempt, changes }, {
    task,
    gateName,
    verificationTreeOid,
    files,
    assigned,
    obligations,
    diagnosticPack: changes ? { attempt, reason: 'Changes since the last audited tree', failedDiff: patch } : undefined,
    context: {
      sourceFiles: sourceCtx.sourceFiles, sourceCoverage: sourceCtx.sourceCoverage,
      requiredSections: sourceCtx.ownsFullUnit ? {} : {
        'Wide-Unit Leaf Wiring': `This task is a parallel Wide-Unit Step B leaf restricted to its owned files (\`${allowedWritePaths.join('`, `')}\`). Crate-root module declarations have been temporarily wired in this worktree for leaf build/test verification and will be finalized in Step C. Do NOT fail this task for crate-root re-exports or barrel edits outside its owned paths.`,
      },
      extraSections: { 'Audit Risk Triggers': risk.reasons.join(', ') || 'Files outside downstream certification scope' },
    },
  });
  if (!audit?.review) throw new Error(`Task "${task.id}" missing audit evidence`);
  const { checkedFiles, discharged, error, request, blocking } = audit.review;
  allResults.push(...audit.results);
  recordGateResultsToLedger(ctx, generation, scope.kind, scope.id, allResults);
  if (audit.passed) {
    return { kind: 'accept', audited: true, auditedPaths: checkedFiles, dischargedObligationIds: discharged, skipTempWiringRestore: false };
  }

  const evolution = request ? await requestTaskApiChange(input, sourceCtx, state, request, attempt, treeOid) : undefined;
  const rebasedOnAuditorRequest = evolution?.merged ?? false;
  const candidate = rebasedOnAuditorRequest ? state.lastValidAttemptTreeOid! : treeOid;
  const pack = buildDiagnosticPack(audit.failedResults, { unifiedDiff });
  state.lastError = pack.summary;
  const blockingFindings = blocking.filter(f => !NON_CODE_AUDIT_CATEGORIES.has(f.category)
    && f.category !== 'unverified-placeholder' && !f.category.startsWith('semantic-audit-'));
  const decision = ctx.migrationPolicy.task.decideAuditOutcome({
    enforcedPassed: false,
    auditOk: !error,
    rebasedOnAuditorRequest,
    blockingFindings,
    findingCount: audit.failedResults[0]!.findings.length,
    taskAuditFailures: state.taskAuditFailures,
    totalTaskAudits: state.totalTaskAudits,
    maxTaskAuditRounds: ctx.spec.verification.maxAuditRounds,
    attempt,
    effectiveMaxAttempts: state.effectiveMaxAttempts,
    hasFrozenQueue: state.frozenTaskAuditQueue !== undefined,
    failureSummary: pack.summary,
  });
  if (decision.kind !== 'accept') {
    state.lastFailureWasLocalized = decision.isLocalizedFailure;
    state.taskAuditFailures = decision.nextTaskAuditFailures;
    if (decision.shouldFreezeQueue) state.frozenTaskAuditQueue = blockingFindings;
    state.lastAuditedTreeOid = candidate;
  }
  if (decision.kind === 'defer-audit' && !request && !obligations.length) {
    ctx.obligationLedger.edit(generation, draft => {
      for (const f of decision.blockingFindings) {
        const id = `audit-debt:${unit.id}:task:${task.id}:${f.id}`;
        if (!draft.get(id)) draft.seed([{
          id, kind: 'audit-debt', subject: `[${f.category}] ${f.filePath ?? unit.targetPath}: ${f.message}`,
          targetPath: f.filePath ?? unit.targetPath, ownerTaskId: task.id, unitId: unit.id,
        }]);
      }
    });
    ctx.logger.warn(
      `Task "${task.id}" deterministic gates passed; deferring ${decision.blockingFindings.length} contested task-audit finding(s) to unit "${unit.id}" Unit Gate as tracked audit-debt after ${state.taskAuditFailures} audit sweep(s)`,
    );
    return { kind: 'accept', audited: true, dischargedObligationIds: [], skipTempWiringRestore: false };
  }

  ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts} failed task-audit: ${pack.summary}`);
  await bestEffortObservability(`pin attempt tree for task ${task.id}`,
    () => ctx.gitRepo.pinAttemptTree(ctx.ledger, task.id, candidate), ctx.logger);
  const reason = evolution ? `${pack.summary} ${evolution.reason}` : pack.summary;
  const attemptId = ctx.getActivity?.()?.attemptId;
  if (attemptId !== undefined) ctx.ledger.recordAttempt(generation, {
    attemptId,
    taskId: asTaskId(task.id),
    baseTreeOid: asTreeOid(state.checkpointTreeOid),
    authoredTree: asTreeOid(candidate),
    status: 'failed',
    diagnosticPath: await writeAttemptOutput(ctx, attemptId, pack.commandOutput),
    diagnostic: {
      reason,
      summary: pack.summary,
      failureKind: 'task-audit',
      ownedPaths: task.ownedPaths,
      findings: pack.findings,
      ...(state.frozenTaskAuditQueue ? { frozenTaskAuditQueue: state.frozenTaskAuditQueue } : {}),
    },
  });
  state.lastValidAttemptTreeOid = candidate;
  state.diagnosticPack = {
    attempt, reason, commandOutput: pack.commandOutput ?? pack.summary, findings: pack.findings,
    ...(evolution?.changelogDiff ? { failedDiff: evolution.changelogDiff } : {}),
  };
  return { kind: 'retry', skipTempWiringRestore: rebasedOnAuditorRequest };
}
