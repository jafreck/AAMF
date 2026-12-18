import { defineFlow, fanOut, step, type FlowExecutionContext, type FlowFanOutJob } from '@cadre-dev/framework/flow';
import type {
  GateResult, RemediationBatch, RemediationFindingAttempt, RemediationPackage, Stage5ResolverFeedback,
} from '../../spec/contracts.js';
import type { Logger } from '../../logging/logger.js';
import { UnrecordedPublicationError, type RunLedger, type TreeDiffEntry, type WorkspaceGitRepo } from '../../workspace/index.js';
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

export function startRemediationBatch(input: NewRemediationBatch): Promise<ExecuteRemediationBatchResult> {
  const batch = buildDeterministicRemediationBatch(input);
  input.onPersist(batch);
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
  batch: RemediationBatch,
): Promise<ExecuteRemediationBatchResult | undefined> {
  const { ctx, stage, scopeLabel, commitOid, treeOid } = input;
  const recovered = await recoverRemediationBatchFence(ctx, batch, commitOid, treeOid);
  if (!recovered) {
    ctx.logger.warn(
      `Stage ${stage} (${scopeLabel}): discarding stale remediation batch ${batch.batchId} (expected ${batch.lastPromotedCommit.slice(0, 12)}/${batch.lastPromotedTree.slice(0, 12)}, current tip is ${commitOid.slice(0, 12)}/${treeOid.slice(0, 12)})`,
    );
    return undefined;
  }
  const pending = recovered.batch.packages.filter((pkg) => pkg.status === 'pending').length;
  ctx.logger.info(`Stage ${stage} (${scopeLabel}): resuming ${batch.batchId} (${pending} pending package(s))`);
  return executeRemediationBatch(input, recovered.batch, recovered.recoveredPackageIds);
}

function remediationPackageKey(batchId: string, packageId: string): string {
  return `remediation:${batchId}:package:${packageId}`;
}

function remediationWaveKey(batchId: string, packageIds: readonly string[]): string {
  return `remediation:${batchId}:wave:${[...packageIds].sort().join(',')}`;
}

export interface RemediationFenceContext extends RunPlanContext {
  readonly gitRepo: Pick<WorkspaceGitRepo, 'getCommitTree' | 'isAncestor'>;
  readonly ledger: Pick<RunLedger, 'listReceiptsSince'>;
  readonly logger: Pick<Logger, 'info'>;
}

/** run.db is authoritative: recognize only this batch's own recorded promotions beyond its checkpoint fence. */
export async function recoverRemediationBatchFence(
  ctx: RemediationFenceContext,
  batch: RemediationBatch,
  commitOid: string,
  treeOid: string,
): Promise<{ batch: RemediationBatch; recoveredPackageIds: string[]; gateEvidence: GateResult[] } | undefined> {
  if (batch.lastPromotedCommit === commitOid && batch.lastPromotedTree !== treeOid) return undefined;
  if (batch.lastPromotedCommit !== commitOid && !await ctx.gitRepo.isAncestor(batch.lastPromotedCommit, commitOid)) return undefined;
  if (await ctx.gitRepo.getCommitTree(batch.lastPromotedCommit) !== batch.lastPromotedTree) return undefined;
  if (batch.lastPromotedCommit === commitOid) return { batch, recoveredPackageIds: [], gateEvidence: [] };
  let receipts: ReturnType<RunLedger['listReceiptsSince']>;
  try {
    receipts = ctx.ledger.listReceiptsSince(batch.lastPromotedCommit, commitOid);
  } catch (err) {
    if (err instanceof UnrecordedPublicationError) return undefined;
    throw err;
  }
  if (receipts.length === 0) return undefined;
  const packages = [...batch.packages];
  let parent = batch.lastPromotedCommit;
  const recoveredPackageIds: string[] = [];
  const gateEvidence: GateResult[] = [];
  for (const { commitOid: landedCommit, receipt } of receipts) {
    if (receipt.kind !== 'repair' || receipt.generation !== ctx.getGeneration()
      || receipt.planHash !== ctx.getRunPlanHash()
      || receipt.expectedParentCommit !== parent
      || await ctx.gitRepo.getCommitTree(landedCommit) !== receipt.resultTreeOid) return undefined;
    if (receipt.remediation?.batchId !== batch.batchId) return undefined;
    const packageFiles = Object.entries(receipt.remediation.packageFiles);
    if (packageFiles.length === 0) return undefined;
    for (const [id, modifiedFiles] of packageFiles) {
      const index = packages.findIndex(pkg => pkg.id === id && pkg.status === 'pending');
      if (index < 0) return undefined;
      packages[index] = { ...packages[index]!, status: 'promoted', commitOid: landedCommit, modifiedFiles };
      recoveredPackageIds.push(id);
    }
    gateEvidence.push(...receipt.gateEvidence);
    parent = landedCommit;
  }
  if (parent !== commitOid || await ctx.gitRepo.getCommitTree(commitOid) !== treeOid) return undefined;
  ctx.logger.info(`Recovered ${recoveredPackageIds.length} committed remediation package(s) for ${batch.batchId} beyond the checkpoint fence`);
  return { batch: { ...batch, packages, lastPromotedCommit: commitOid, lastPromotedTree: treeOid }, recoveredPackageIds, gateEvidence };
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
  recoveredPackageIds: readonly string[] = [],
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
    const result = await executeRemediationBatchImpl({ ...input, parentSpanId: spanId || parentSpanId }, executionBatch, recoveredPackageIds);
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
  recoveredPackageIds: readonly string[],
): Promise<ExecuteRemediationBatchResult> {
  const { ctx, stage, scopeLabel, findingHistory, onPersist, parentSpanId } = input;
  const round = batch.sourceRound;
  const packages = [...batch.packages];
  const resolverFeedback: Stage5ResolverFeedback[] = [];
  const promotion = new RepairPromotionCoordinator(ctx);
  let commitOid = batch.lastPromotedCommit;
  let treeOid = batch.lastPromotedTree;
  let combinedVerificationFailure = batch.combinedVerificationFailure;

  const snapshot = (): RemediationBatch => ({
    ...batch, lastPromotedCommit: commitOid, lastPromotedTree: treeOid, packages: [...packages], combinedVerificationFailure,
  });
  const persist = () => onPersist(snapshot());
  const cancelMessage = `Stage ${stage} remediation (${scopeLabel}) cancelled`;
  const cancelled = (signal = ctx.signal) => {
    if (signal?.aborted) throw new Error(cancelMessage);
  };
  const note = (
    pkg: RemediationPackage,
    outcome: RemediationFindingAttempt['outcome'],
    summary: string,
    modifiedFiles: readonly string[],
    failureReason?: string,
    verification?: RemediationFindingAttempt['retryVerification'],
  ): void => {
    for (const id of pkg.findingIds) {
      const prior = Object.hasOwn(findingHistory, id) ? findingHistory[id]! : [];
      const previous = prior.at(-1);
      const requiredPaths = [...new Set([...(previous?.requiredPaths ?? []), ...(Object.hasOwn(pkg.scopeRequests ?? {}, id) ? pkg.scopeRequests![id]! : [])])].sort();
      const retryVerification = outcome === 'promoted' ? undefined
        : id === pkg.findingIds[0] && verification ? verification : previous?.retryVerification;
      const entry: RemediationFindingAttempt = {
        round, workPackageId: pkg.id, outcome, summary, modifiedFiles: [...modifiedFiles],
        ...(failureReason ? { failureReason } : {}),
        ...(requiredPaths.length > 0 ? { requiredPaths } : {}),
        ...(retryVerification ? { retryVerification } : {}),
      };
      Object.defineProperty(findingHistory, id, { value: [...prior, entry].slice(-MAX_FINDING_HISTORY_ENTRIES), enumerable: true, writable: true, configurable: true });
    }
  };

  const captureFeedback = (pkg: RemediationPackage, report: WorkPackageWorkerOutcome) => {
    if (stage !== 5 || batch.verification === 'cold') return;
    const findingIds = [...new Set(report.unresolvedFindingIds.map((id) => id.trim()).filter((id) => pkg.findingIds.includes(id)))];
    const summary = [report.summary.trim(), report.notes?.trim()].filter(Boolean).join(' — ');
    if (findingIds.length && summary) resolverFeedback.push({ findingIds, summary, round });
  };
  for (const pkg of packages) {
    if (recoveredPackageIds.includes(pkg.id)) {
      note(pkg, 'promoted', 'Recovered committed remediation after interruption', pkg.modifiedFiles ?? []);
    }
  }
  if (recoveredPackageIds.length > 0) persist();

  const fail = (
    index: number,
    status: Exclude<RemediationFindingAttempt['outcome'], 'promoted'>,
    reason: string,
    report: WorkPackageWorkerOutcome,
    verification?: RemediationFindingAttempt['retryVerification'],
  ) => {
    const pkg = packages[index]!;
    if (status === 'no-edits') captureFeedback(pkg, report);
    packages[index] = { ...pkg, status: 'failed', failureReason: reason, modifiedFiles: [...report.modifiedFiles] };
    note(pkg, status, report.summary || reason, report.modifiedFiles, reason, verification);
    ctx.logger.warn(`Stage ${stage} remediation ${pkg.id} not promoted: ${reason}`);
  };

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
        packageFiles: Object.fromEntries(staged.map(({ index, outcome }) => [packages[index]!.id, [...outcome.modifiedFiles]])),
      },
    });
    commitOid = result.commitOid;
    treeOid = result.treeOid;
    for (const { index, outcome } of staged) {
      const pkg = packages[index]!;
      captureFeedback(pkg, outcome);
      packages[index] = { ...pkg, status: 'promoted', commitOid, modifiedFiles: [...outcome.modifiedFiles] };
      note(pkg, 'promoted', outcome.summary, outcome.modifiedFiles);
    }
  };

  // Workers see the pinned reproducer. Publication is still fenced against the real integration tip.
  const baseCommit = batch.failingTest?.commitOid ?? commitOid;
  const baseTree = batch.failingTest?.treeOid ?? treeOid;
  const concurrency = Math.min(ctx.spec.agents.concurrency, stage === 4 ? ctx.spec.verification.stage4ParallelWidth : ctx.spec.agents.concurrency);
  const workerInput = { ...input, findingHistory: { ...findingHistory } };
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
    fail(index, 'gate-failed', reason, outcome, evidence.findings);
    if (stage === 5 || batch.verification === 'cold') packages[index] = { ...packages[index]!, verificationFailure: evidence };
  };
  const admit = async (
    staged: readonly StagedRepair[],
    nextTree: string,
    { diffs, verification }: Awaited<ReturnType<typeof verifyCandidate>>,
  ) => {
    if (verification.passed) {
      await promote(staged, nextTree, diffs, verification);
    } else {
      const failures = verification.results.filter(({ passed }) => !passed);
      if (staged.length === 1) {
        failPackageVerification(staged[0]!, nextTree, failures);
      } else {
        const packageIds = staged.map(({ index }) => packages[index]!.id);
        combinedVerificationFailure = { ...verificationFailure(nextTree, failures), packageIds };
        const reason = `Combined candidate failed host verification [${failures.map(({ gateName }) => gateName).join(', ')}] on tree ${nextTree}`;
        for (const { index, outcome } of staged) fail(index, 'batch-rejected', reason, outcome);
      }
    }
    for (const { index, outcome } of staged) {
      outcomes.push({ clusterId: packages[index]!.id, status: verification.passed ? 'merged' : 'regressed', invocationId: outcome.invocationId, error: packages[index]!.failureReason });
    }
    persist();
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
          persist();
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
    if (outcome.scopeRequests.size > 0) {
      const requests = new Map(Object.entries(pkg.scopeRequests ?? {}));
      for (const [id, paths] of outcome.scopeRequests) requests.set(id, [...new Set([...(requests.get(id) ?? []), ...paths])].sort());
      packages[index] = { ...pkg, scopeRequests: Object.fromEntries(requests) };
    }
    if (outcome.status !== 'candidate') {
      fail(index, outcome.status, outcome.reason, outcome);
      outcomes.push({ clusterId: pkg.id, status: outcome.status === 'agent-failed' ? 'failed' : outcome.status === 'gate-failed' ? 'conflicted' : 'no-edits', invocationId: outcome.invocationId, error: outcome.reason });
      persist();
      return undefined;
    }
    // Keep scope requests durable even when publication stops at the receipt fence.
    if (outcome.scopeRequests.size > 0) persist();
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
            return runRepairWorker({ ...workerInput, ctx: { ...ctx, signal } }, batch, index, baseCommit, baseTree);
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
  return {
    batch: snapshot(),
    commitOid,
    treeOid,
    promotedCount: packages.filter(({ status }) => status === 'promoted').length,
    failedCount: packages.filter(({ status }) => status === 'failed').length,
    resolverFeedback,
    expandedScope: packages.some((pkg) => Object.keys(pkg.scopeRequests ?? {}).length > 0),
  };
}
