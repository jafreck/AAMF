import { randomUUID } from 'node:crypto';
import { defineFlow, fanOut, step, type FlowExecutionContext, type FlowFanOutJob } from '@cadre-dev/framework/flow';
import type {
  GateResult, RemediationBatch, RemediationDecision, RemediationFindingAttempt, RemediationPackage, RemediationReference, Stage5ResolverFeedback,
} from '../../spec/contracts.js';
import type { RunLedger, TreeDiffEntry, WorkspaceGitRepo } from '../../workspace/index.js';
import { normalizeUniqueRepoPrefixes, overlayScopedDelta } from '../../workspace/paths.js';
import type { RunPlanContext } from '../runtime/capabilities.js';
import { runCadreFlowUnwrapped, runWithSpan } from '../runtime/context.js';
import { isOracleGateRow } from './helpers.js';
import {
  probeStage5RepairDeterministicGates, RepairPromotionCoordinator, verifyMergedRepair, type CandidateVerificationResult,
} from './repair-merge.js';
import {
  buildDeterministicRemediationBatch, collectVerificationRepairFindings, MAX_FINDING_HISTORY_ENTRIES, unownedRepairPaths,
  type NewRemediationBatch, type RemediationContext,
} from './repair-planning.js';
import { runRepairWorker, type WorkPackageWorkerOutcome } from './repair-worker.js';

function appendHistory(history: RemediationContext['findingHistory'], decisions: readonly RemediationDecision[]) {
  for (const { findings, feedback: _feedback, scopeRequests: _requests, verificationFailure: _failure, invocationId: _invocation, ...attempt } of decisions) {
    for (const { id, ...details } of findings) {
      const prior = Object.hasOwn(history, id) ? history[id]! : [];
      Object.defineProperty(history, id, {
        value: [...prior, { ...attempt, ...details }].slice(-MAX_FINDING_HISTORY_ENTRIES), enumerable: true, writable: true, configurable: true,
      });
    }
  }
}

export function remediationHistory(ctx: RemediationContext['ctx'], stage: 4 | 5, scope: string, previousBatchId?: string) {
  const history: RemediationContext['findingHistory'] = {};
  if (previousBatchId) appendHistory(history, ctx.ledger.priorRemediationDecisions(ctx.getGeneration(), stage, scope, previousBatchId));
  return history;
}

export function startRemediationBatch(input: NewRemediationBatch): Promise<ExecuteRemediationBatchResult> {
  const batch = buildDeterministicRemediationBatch(input);
  // A fresh execution can reuse a display round, particularly in finalization.
  batch.batchId += `-${randomUUID()}`;
  input.ctx.ledger.openRemediationBatch(input.ctx.getGeneration(), input.stage, input.scopeLabel, batch, input.ctx.finalization?.id);
  return executeRemediationBatch(input, batch);
}

export async function repairFailedColdVerification(input: RemediationContext & {
  readonly globalRound: number;
  readonly initialResults: readonly GateResult[];
  readonly activeBatch?: RemediationBatch;
  readonly maxAttempts: number;
}): Promise<ExecuteRemediationBatchResult> {
  let result = input.activeBatch
    ? await resumeRemediationBatch(input, input.activeBatch)
    : await startRemediationBatch({
      ...input,
      blockingFindings: collectVerificationRepairFindings(input.initialResults),
      verification: 'cold',
      coldAttempt: 1,
    });
  if (!result) throw new Error(`Cold repair ${input.activeBatch?.batchId} no longer owns the integration tip`);
  while (result.promotedCount === 0 && (result.batch.coldAttempt ?? 1) < input.maxAttempts) {
    const { batch } = result;
    const retryFindings = batch.combinedVerificationFailure?.findings
      ?? batch.packages.flatMap((pkg) => pkg.verificationFailure?.findings ?? []);
    const findings = new Map([...retryFindings, ...batch.findings].map((finding) => [finding.id, finding]));
    for (const pkg of batch.packages) {
      for (const [id, paths] of Object.entries(pkg.scopeRequests ?? {})) {
        const finding = findings.get(id);
        if (finding?.repairPaths?.length) {
          findings.set(id, { ...finding, repairPaths: normalizeUniqueRepoPrefixes([...finding.repairPaths, ...paths]) });
        }
      }
    }
    result = await startRemediationBatch({
      ...input,
      previousBatchId: batch.batchId,
      failingTest: batch.failingTest,
      blockingFindings: [...findings.values()],
      verification: 'cold',
      coldAttempt: (batch.coldAttempt ?? 1) + 1,
    });
  }
  return result;
}

export async function resumeRemediationBatch(
  input: RemediationContext,
  reference: RemediationReference,
): Promise<ExecuteRemediationBatchResult | undefined> {
  const { ctx, stage, scopeLabel, commitOid, treeOid } = input;
  const batch = await activeRemediationBatch(ctx, stage, scopeLabel, reference, commitOid, treeOid);
  if (!batch) {
    ctx.logger.warn(`Stage ${stage} (${scopeLabel}): discarding stale remediation batch ${reference.batchId}`);
    return undefined;
  }
  const pending = batch.packages.filter((pkg) => pkg.status === 'pending').length;
  if (batch.verification === 'cold' && batch.previousBatchId) {
    appendHistory(input.findingHistory, ctx.ledger.priorRemediationDecisions(ctx.getGeneration(), stage, scopeLabel, batch.previousBatchId));
  }
  ctx.logger.info(`Stage ${stage} (${scopeLabel}): resuming ${batch.batchId} (${pending} pending package(s))`);
  return executeRemediationBatch(input, batch);
}

function remediationPackageKey(batchId: string, packageId: string): string {
  return `remediation:${batchId}:package:${packageId}`;
}

function remediationWaveKey(batchId: string, packageIds: readonly string[]): string {
  return `remediation:${batchId}:wave:${[...packageIds].sort().join(',')}`;
}

export async function activeRemediationBatch(
  ctx: RunPlanContext & {
    readonly gitRepo: Pick<WorkspaceGitRepo, 'getCommitTree' | 'isAncestor'>;
    readonly ledger: Pick<RunLedger, 'getRemediationBatch' | 'getRunMeta'>;
  },
  stage: 4 | 5,
  scope: string,
  reference: RemediationReference,
  commitOid: string,
  treeOid: string,
): Promise<RemediationBatch | undefined> {
  const meta = ctx.ledger.getRunMeta();
  if (!meta || meta.generation !== ctx.getGeneration() || meta.planHash !== ctx.getRunPlanHash()
    || (ctx.finalization?.read().commitOid ?? meta.activeCommit) !== commitOid) return undefined;
  const state = ctx.ledger.getRemediationBatch(meta.generation, reference.batchId);
  if (!state || state.stage !== stage || state.scope !== scope || state.planHash !== meta.planHash
    || state.finalizationId !== ctx.finalization?.id) return undefined;
  const { batch } = state;
  if (batch.lastPromotedCommit !== commitOid || batch.lastPromotedTree !== treeOid
    || await ctx.gitRepo.getCommitTree(commitOid) !== treeOid
    || (batch.preBatchCommit !== commitOid && (!await ctx.gitRepo.isAncestor(batch.preBatchCommit, commitOid)
      || await ctx.gitRepo.getCommitTree(batch.preBatchCommit) !== batch.preBatchTree))) return undefined;
  return { ...batch, executionSpanId: reference.executionSpanId };
}

export interface ExecuteRemediationBatchResult {
  readonly batch: RemediationBatch;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly promotedCount: number;
  readonly failedCount: number;
  readonly resolverFeedback: readonly Stage5ResolverFeedback[];
  readonly expandedScope: boolean;
}

async function executeRemediationBatch(
  input: RemediationContext,
  batch: RemediationBatch,
): Promise<ExecuteRemediationBatchResult> {
  const { ctx, stage, parentSpanId, scopeLabel } = input;
  return runWithSpan(ctx, {
    stage, generation: ctx.getGeneration(), kind: stage === 4 ? 'stage4-wave' : 'stage5-repair-wave',
    parentSpanId, previousSpanId: batch.executionSpanId,
    label: `Stage ${stage} repair batch`, meta: {
      batchId: batch.batchId, scopeLabel, round: batch.sourceRound, clusterCount: batch.packages.length, verifiedTree: batch.preBatchTree,
      ...(stage === 4 ? { outcomes: batch.packages.flatMap(pkg => pkg.status === 'pending' ? [] : [{
        clusterId: pkg.id, status: pkg.status === 'promoted' ? 'merged' : 'failed',
      }]) } : {}),
    },
  }, async (spanId, outcome) => {
    const executionBatch = { ...batch, executionSpanId: spanId || undefined };
    input.onPersist(executionBatch);
    const result = await executeRemediationBatchImpl({ ...input, parentSpanId: spanId || parentSpanId }, executionBatch);
    outcome({ meta: {
      promotedCount: result.promotedCount, failedCount: result.failedCount,
    } });
    return result;
  });
}

type StagedRepair = { readonly index: number; readonly outcome: Extract<WorkPackageWorkerOutcome, { status: 'candidate' }> };
type RepairJob = { readonly index: number; readonly kind: 'resolve' | 'admit' };

function verificationFailure(treeOid: string, failures: readonly GateResult[]): NonNullable<RemediationPackage['verificationFailure']> {
  return {
    treeOid,
    gateReceiptIds: failures.map((gate) => {
      if (gate.treeOid !== treeOid || !gate.gateReceiptId) throw new Error(`Unrecorded repair failure for tree ${treeOid}`);
      return gate.gateReceiptId;
    }),
    findings: collectVerificationRepairFindings(failures),
  };
}

async function executeRemediationBatchImpl(
  input: RemediationContext,
  batch: RemediationBatch,
): Promise<ExecuteRemediationBatchResult> {
  const { ctx, stage, scopeLabel, findingHistory, parentSpanId } = input;
  const round = batch.sourceRound;
  const packages = batch.packages;
  const promotion = new RepairPromotionCoordinator(ctx);
  let commitOid = batch.lastPromotedCommit;
  let treeOid = batch.lastPromotedTree;
  const cancelMessage = `Stage ${stage} remediation (${scopeLabel}) cancelled`;
  const cancelled = (signal = ctx.signal) => {
    if (signal?.aborted) throw new Error(cancelMessage);
  };
  const decision = (
    index: number,
    report: WorkPackageWorkerOutcome,
    outcome: RemediationFindingAttempt['outcome'],
    failureReason?: string,
    verificationFailure?: RemediationPackage['verificationFailure'],
  ): RemediationDecision => {
    const pkg = packages[index]!;
    const findings = pkg.findingIds.map(id => {
      const previous = Object.hasOwn(findingHistory, id) ? findingHistory[id]?.at(-1) : undefined;
      const requiredPaths = [...new Set([...(previous?.requiredPaths ?? []), ...(report.scopeRequests.get(id) ?? [])])].sort();
      const retryVerification = outcome === 'promoted' ? undefined
        : id === pkg.findingIds[0] && verificationFailure ? verificationFailure.findings : previous?.retryVerification;
      return { id, requiredPaths: requiredPaths.length ? requiredPaths : undefined, retryVerification };
    });
    const findingIds = [...new Set(report.unresolvedFindingIds.map((id) => id.trim()).filter((id) => pkg.findingIds.includes(id)))];
    const summary = [report.summary.trim(), report.notes?.trim()].filter(Boolean).join(' — ');
    const feedback = stage === 5 && batch.verification !== 'cold' && (outcome === 'promoted' || outcome === 'no-edits')
      && findingIds.length && summary ? { findingIds, summary, round } : undefined;
    if (failureReason) ctx.logger.warn(`Stage ${stage} remediation ${pkg.id} not promoted: ${failureReason}`);
    return {
      round, workPackageId: pkg.id, invocationId: report.invocationId, outcome, summary: report.summary || failureReason || '',
      modifiedFiles: [...report.modifiedFiles], failureReason, verificationFailure, findings, feedback,
      scopeRequests: report.scopeRequests.size ? Object.fromEntries([...report.scopeRequests].map(([id, paths]) => [id, [...paths]])) : undefined,
    };
  };
  const reject = (decisions: RemediationDecision[], combined?: RemediationBatch['combinedVerificationFailure']) =>
    ctx.ledger.rejectRemediationPackages(ctx.getGeneration(), batch.batchId, decisions, combined, ctx.finalization?.id);

  const promote = async (staged: readonly StagedRepair[], nextTree: string, diffs: readonly TreeDiffEntry[], verification: CandidateVerificationResult) => {
    const ids = staged.map(({ index }) => packages[index]!.id);
    const combined = ids.length > 1;
    const result = await promotion.promote({
      operationKey: combined ? remediationWaveKey(batch.batchId, ids) : remediationPackageKey(batch.batchId, ids[0]!),
      baseCommit: commitOid,
      baseTree: treeOid,
      resultTree: nextTree,
      subject: `aamf: stage${stage} remediation ${ids.join(', ').slice(0, 60)} (round ${round})`,
      diffs,
      verification,
      remediation: {
        batchId: batch.batchId,
        packages: staged.map(({ index, outcome }) => decision(index, outcome, 'promoted')),
      },
    });
    commitOid = result.commitOid;
    treeOid = result.treeOid;
  };

  // Workers see the pinned reproducer. Publication is fenced against the current scope's tip.
  const baseCommit = batch.failingTest?.commitOid ?? commitOid;
  const baseTree = batch.failingTest?.treeOid ?? treeOid;
  const concurrency = Math.min(ctx.spec.agents.concurrency, stage === 4 ? ctx.spec.verification.stage4ParallelWidth : ctx.spec.agents.concurrency);
  const pending = packages.flatMap((pkg, index) => pkg.status === 'pending' ? [{ id: pkg.id, index }] : []);
  const flowId = `stage${stage}-repair-batch`;

  const outcomes: { clusterId: string; status: string; invocationId: string; error?: string }[] = [];
  const verifyCandidate = async (nextTree: string, signal = ctx.signal) => {
    cancelled(signal);
    const diffs = await ctx.gitRepo.diffTrees(treeOid, nextTree);
    const verification = await verifyMergedRepair({ ...ctx, signal }, stage, batch.verification, scopeLabel, commitOid, nextTree, diffs, parentSpanId);
    cancelled(signal);
    return { diffs, verification };
  };
  const failPackageVerification = ({ index, outcome }: StagedRepair, candidateTree: string, failures: readonly GateResult[]) => {
    const evidence = verificationFailure(candidateTree, failures);
    const reason = `Candidate failed host verification [${failures.map(({ gateName }) => gateName).join(', ')}] on tree ${candidateTree}`;
    reject([decision(index, outcome, 'gate-failed', reason, evidence)]);
    return reason;
  };
  const admit = async (
    staged: readonly StagedRepair[],
    nextTree: string,
    { diffs, verification }: Awaited<ReturnType<typeof verifyCandidate>>,
  ) => {
    let error: string | undefined;
    if (verification.passed) {
      await promote(staged, nextTree, diffs, verification);
    } else {
      const failures = verification.results.filter(({ passed }) => !passed);
      if (staged.length === 1) {
        error = failPackageVerification(staged[0]!, nextTree, failures);
      } else {
        const packageIds = staged.map(({ index }) => packages[index]!.id);
        error = `Combined candidate failed host verification [${failures.map(({ gateName }) => gateName).join(', ')}] on tree ${nextTree}`;
        reject(staged.map(({ index, outcome }) => decision(index, outcome, 'batch-rejected', error)),
          { ...verificationFailure(nextTree, failures), packageIds });
      }
    }
    for (const { index, outcome } of staged) {
      outcomes.push({ clusterId: packages[index]!.id, status: verification.passed ? 'merged' : 'regressed', invocationId: outcome.invocationId, error });
    }
  };

  const overlay = async (onto: string, { index, outcome }: StagedRepair) => {
    const pkg = packages[index]!;
    const next = onto === baseTree ? outcome.treeOid
      : await overlayScopedDelta(ctx.gitRepo, baseTree, outcome.treeOid, onto, outcome.modifiedFiles);
    const authored = (await ctx.gitRepo.diffTrees(onto, next)).map(({ path }) => path);
    const workerFiles = new Set(outcome.modifiedFiles);
    if (authored.length !== outcome.modifiedFiles.length || unownedRepairPaths(pkg, authored).length > 0
      || authored.some((path) => !workerFiles.has(path))) {
      throw new Error(`Overlay changed the write footprint of repair package ${pkg.id}`);
    }
    return next;
  };

  const admitStage5 = async (staged: readonly StagedRepair[], stagedTree: string, signal: AbortSignal) => {
    const combined = await verifyCandidate(stagedTree, signal);
    if (staged.length > 1 && batch.verification !== 'cold' && !combined.verification.passed
      && combined.verification.results.some((gate) => !gate.passed && !isOracleGateRow(gate))) {
      // Check each delta on the same baseline. Oracle failures on the overlay
      // aren't package evidence, and a cold baseline may already be red.
      const retained: StagedRepair[] = [];
      for (const repair of staged) {
        cancelled(signal);
        const key = remediationPackageKey(batch.batchId, packages[repair.index]!.id);
        const failures = await probeStage5RepairDeterministicGates({ ...ctx, signal }, scopeLabel, key, baseCommit, baseTree, repair.outcome.treeOid);
        cancelled(signal);
        if (failures.length > 0) {
          failPackageVerification(repair, repair.outcome.treeOid, failures);
        } else {
          retained.push(repair);
        }
      }
      if (retained.length === 0) return;
      if (retained.length < staged.length) {
        let retainedTree = baseTree;
        for (const repair of retained) retainedTree = await overlay(retainedTree, repair);
        await admit(retained, retainedTree, await verifyCandidate(retainedTree, signal));
        return;
      }
    }
    await admit(staged, stagedTree, combined);
  };

  const collect = (execution: FlowExecutionContext<typeof ctx>, index: number): StagedRepair | undefined => {
    const pkg = packages[index]!;
    const outcome = execution.getExecutionOutput<WorkPackageWorkerOutcome>(`${flowId}/repairs/resolve-${pkg.id}`);
    if (!outcome) throw new Error(`Missing resolver outcome for ${batch.batchId}/${pkg.id}`);
    if (outcome.status !== 'candidate') {
      reject([decision(index, outcome, outcome.status, outcome.reason)]);
      outcomes.push({ clusterId: pkg.id, status: outcome.status === 'agent-failed' ? 'failed' : outcome.status === 'gate-failed' ? 'conflicted' : 'no-edits', invocationId: outcome.invocationId, error: outcome.reason });
      return undefined;
    }
    return { index, outcome };
  };

  const runPackages = async (): Promise<void> => {
    const jobs: FlowFanOutJob<RepairJob>[] = pending.flatMap(({ id, index }, position) => {
      const key = `resolve-${id}`;
      const resolver: FlowFanOutJob<RepairJob> = { key, payload: { index, kind: 'resolve' } };
      if (stage === 5) return [resolver];
      const previous = pending[position - 1];
      return [resolver, {
        key: `admit-${id}`,
        payload: { index, kind: 'admit' },
        dependsOn: previous ? [key, `admit-${previous.id}`] : [key],
        priority: -1,
      }];
    });
    const flow = defineFlow(flowId, [
      fanOut<typeof ctx, RepairJob>({
        id: 'repairs',
        expand: () => jobs,
        run: async (execution, { payload: { index, kind } }) => {
          const { signal } = execution;
          cancelled(signal);
          if (kind === 'resolve') {
            return runRepairWorker({ ...input, ctx: { ...ctx, signal } }, batch, index, baseCommit, baseTree);
          }
          const repair = collect(execution, index);
          if (!repair) return;
          const next = await overlay(treeOid, repair);
          await admit([repair], next, await verifyCandidate(next, signal));
        },
      }),
      ...(stage === 5 ? [step<typeof ctx>({
        id: 'admit-combined',
        dependsOn: ['repairs'],
        run: async (execution) => {
          let stagedTree = baseTree;
          const staged: StagedRepair[] = [];
          for (const { index } of pending) {
            cancelled(execution.signal);
            const repair = collect(execution, index);
            if (!repair) continue;
            stagedTree = await overlay(stagedTree, repair);
            staged.push(repair);
          }
          if (staged.length > 0) await admitStage5(staged, stagedTree, execution.signal);
        },
      })] : []),
    ]);
    // The active batch in run.db already freezes the package identities and their dispositions.
    await runCadreFlowUnwrapped(flow, ctx, { concurrentNodes: true, concurrency, cancelMessage });
  };

  if (stage === 4 && pending.length > 0) {
    await runWithSpan(ctx, {
      stage, kind: 'stage4-wave-merge', parentSpanId, label: 'Ordered repair overlay and verification',
      meta: { round, clusterCount: packages.length },
    }, async (_span, result) => {
      try { await runPackages(); }
      finally { result({ meta: { outcomes } }); }
    });
  } else if (pending.length > 0) {
    await runPackages();
  }
  const state = ctx.ledger.getRemediationBatch(ctx.getGeneration(), batch.batchId);
  if (!state || state.decisions.length !== packages.length || state.batch.lastPromotedCommit !== commitOid) {
    throw new Error(`Incomplete remediation ${batch.batchId}`);
  }
  appendHistory(findingHistory, state.decisions);
  const promotedCount = state.decisions.filter(({ outcome }) => outcome === 'promoted').length;
  return {
    batch: state.batch, commitOid, treeOid, promotedCount, failedCount: packages.length - promotedCount,
    resolverFeedback: state.decisions.flatMap(d => d.feedback ?? []),
    expandedScope: state.decisions.some(d => d.scopeRequests),
  };
}
