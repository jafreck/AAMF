import { launchStageAgent, runWithSpan } from '../runtime/context.js';
import type { RemediationExecutionContext, RunPlanContext } from '../runtime/capabilities.js';
import { randomUUID } from 'node:crypto';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import pLimit from 'p-limit';
import { getMigrationPolicy } from '../../policy/index.js';
import type { GateFinding, GateResult, RemediationBatch, RemediationFindingAttempt, RemediationFindingAttemptOutcome, RemediationPackage, Stage5ResolverFeedback } from '../../spec/contracts.js';
import { buildDiagnosticPack } from '../../verification/index.js';
import { ReceiptValidationError, type TreeDiffEntry, type WorktreeLease } from '../../workspace/index.js';
import type { GitReceiptReader } from '../../workspace/git-repo.js';
import type { Logger } from '../../logging/logger.js';
import { resolveConvergenceCacheKey, runCadreFlowUnwrapped } from './helpers.js';
import { formatFullStage4Diagnostics } from '../../verification/workspace/diagnostics.js';
import { buildStage4WorkspaceUnitPrefix } from '../../agents/unit-prefix.js';
import { buildDeterministicRemediationBatch, buildRemediationSourceContext, collectVerificationRepairFindings, formatRawFindingBlock, MAX_FINDING_HISTORY_ENTRIES, MAX_GATE_ERROR_CHARS, resolveSourceRefSnippetsSection, siblingOwnedEdits, type RemediationContext, type NewRemediationBatch } from './repair-planning.js';
import { listChangedManifestPaths, mergeCandidateWithResolution, RepairPromotionCoordinator, repairPromotionKey, snapshotRepairCandidate, verifyRepairCandidate, verifyWorkspaceRepair, type CandidateVerificationResult } from './repair-merge.js';
import { runRepairWorker, type RepairWorkerInput, type WorkPackageWorkerOutcome } from './repair-worker.js';
import { bestEffortCleanup } from '../../util/error-policy.js';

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
  readonly promptSections: Readonly<Record<string, string>>;
}): Promise<ExecuteRemediationBatchResult> {
  if (input.activeBatch) {
    const resumed = await resumeRemediationBatch(input, input.activeBatch);
    if (!resumed) throw new Error(`Cold repair ${input.activeBatch.batchId} no longer owns the integration tip`);
    return resumed;
  }
  return startRemediationBatch({
    ...input,
    blockingFindings: collectVerificationRepairFindings(input.initialResults),
    verification: 'cold',
    forceSerial: true,
    oracleCommandOutput: formatFullStage4Diagnostics(input.initialResults, MAX_GATE_ERROR_CHARS),
  });
}

export async function resumeRemediationBatch(
  input: RemediationContext,
  batch: RemediationBatch,
): Promise<ExecuteRemediationBatchResult | undefined> {
  const { ctx, stage, scopeLabel, commitOid, treeOid } = input;
  const kind = stage === 4 ? 'oracle' : 'audit';
  const recovered = await recoverRemediationBatchFence(ctx, batch, commitOid, treeOid);
  if (!recovered) {
    ctx.logger.warn(
      `Stage ${stage} (${scopeLabel}): discarding stale active ${kind} batch ${batch.batchId} (expected ${batch.lastPromotedCommit.slice(0, 12)}/${batch.lastPromotedTree.slice(0, 12)}, current tip is ${commitOid.slice(0, 12)}/${treeOid.slice(0, 12)})`,
    );
    return undefined;
  }
  const pending = recovered.batch.packages.filter((pkg) => pkg.status === 'pending').length;
  ctx.logger.info(
    `Stage ${stage} (${scopeLabel}): resuming active ${kind} remediation batch ${batch.batchId} (${pending} pending item(s) on tree ${treeOid.slice(0, 12)})`,
  );
  return executeRemediationBatch(input, recovered.batch, recovered.recoveredPackageIds);
}

function remediationPackageKey(batchId: string, packageId: string): string {
  return `remediation:${batchId}:package:${packageId}`;
}

function remediationWaveKey(batchId: string, packageIds: readonly string[]): string {
  return `remediation:${batchId}:wave:${[...packageIds].sort().join(',')}`;
}

export interface RemediationFenceContext extends RunPlanContext {
  readonly gitRepo: GitReceiptReader;
  readonly logger: Pick<Logger, 'info'>;
}

/** Git is authoritative: recognize only this batch's own promotions beyond its checkpoint fence. */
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
  let receipts: Awaited<ReturnType<GitReceiptReader['listReceiptsSince']>>;
  try {
    receipts = await ctx.gitRepo.listReceiptsSince(batch.lastPromotedCommit, commitOid);
  } catch (err) {
    if (err instanceof ReceiptValidationError) return undefined;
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
    const pending = packages.filter((p) => p.status === 'pending');
    const operationKey = repairPromotionKey(receipt.opId);
    if (!operationKey) return undefined;
    const individual = pending.find((p) => operationKey === remediationPackageKey(batch.batchId, p.id));
    const prefix = `remediation:${batch.batchId}:wave:`;
    const waveIds = operationKey.startsWith(prefix) ? operationKey.slice(prefix.length).split(',') : [];
    const wave = waveIds.length > 0 && waveIds.every((id) => pending.some((p) => p.id === id))
      && new Set(waveIds).size === waveIds.length ? pending.filter((p) => waveIds.includes(p.id)) : [];
    if (!individual && wave.length === 0) return undefined;
    const packageFiles = receipt.repairPackageFiles;
    if (!individual && (!packageFiles || Object.keys(packageFiles).length !== wave.length)) return undefined;
    for (const pkg of individual ? [individual] : wave) {
      const modifiedFiles = individual
        ? [...receipt.authoredDelta.added, ...receipt.authoredDelta.modified, ...receipt.authoredDelta.deleted]
        : packageFiles && Object.hasOwn(packageFiles, pkg.id) ? packageFiles[pkg.id] : undefined;
      if (!modifiedFiles) return undefined;
      packages[packages.indexOf(pkg)] = { ...pkg, status: 'promoted', commitOid: landedCommit, modifiedFiles };
      recoveredPackageIds.push(pkg.id);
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
}

/**
 * Execute all `pending` Work Packages in `batch`:
 *   - Concurrently in isolated warm CoW worktrees via Cadre `map` when `>= 2`
 *     pending groups exist and `spec.agents.concurrency >= 2`, followed by
 *     serialized merge-and-promote via `mergeCandidateWithResolution` (never
 *     silently discarding valid work on merge conflict or post-merge regression).
 *   - Sequentially when only 1 pending group exists or `concurrency === 1`.
 *
 * - Stage 4 (`kind: 'oracle'`): verifies Tier 0 manifest policy checks + warm
 *   deterministic gates (`build`, `lint`, `test`) before promoting.
 * - Stage 5 (`kind: 'audit'`):
 *   - Parallel waves (`concurrency >= 2`, `>= 2` pending groups): workers and
 *     staged 3-way merges verify Tier 0 policy guards + `build`, `lint`, `test`,
 *     then run a single uncontended full verification (`build`, `lint`, `test`,
 *     `oracle`) once at wave end (with bounded post-wave repair retries) before
 *     promoting to `integration`.
 *   - Sequential mode (`concurrency === 1` or single pending group): verifies
 *     full warm verification (`runVerificationInLease`) per WP before promoting.
 *
 * Captures lightweight resolver bailout rationale from `unresolvedFindingIds`
 * so Stage 5 can forward it to the next regular audit sweep.
 */
async function executeRemediationBatch(
  input: RemediationContext,
  batch: RemediationBatch,
  recoveredPackageIds: readonly string[] = [],
): Promise<ExecuteRemediationBatchResult> {
  const { ctx, stage, parentSpanId, scopeLabel } = input;
  const scopedWave = batch.packages.some((pkg) => pkg.ownership !== undefined);
  return runWithSpan(ctx, {
    stage, generation: ctx.getGeneration(), kind: scopedWave ? 'stage4-wave' : `stage${stage}-repair-wave`,
    parentSpanId, previousSpanId: batch.executionSpanId,
    label: `Stage ${stage} repair batch`, meta: {
      batchId: batch.batchId, scopeLabel, round: batch.sourceRound,
      ...(scopedWave ? { clusterCount: batch.packages.length, verifiedTree: batch.preBatchTree } : {}),
    },
  }, async (spanId, outcome) => {
    const executionBatch = { ...batch, executionSpanId: spanId || undefined };
    input.onPersist(executionBatch);
    const result = await executeRemediationBatchImpl({ ...input, parentSpanId: spanId || parentSpanId }, executionBatch, recoveredPackageIds);
    outcome({ meta: {
      promotedCount: result.promotedCount, failedCount: result.failedCount,
      packages: result.batch.packages.map(pkg => ({ id: pkg.id, status: pkg.status })),
    } });
    return result;
  });
}

async function executeRemediationBatchImpl(
  input: RemediationContext,
  batch: RemediationBatch,
  recoveredPackageIds: readonly string[],
): Promise<ExecuteRemediationBatchResult> {
  const {
    ctx,
    stage,
    scopeLabel,
    findingHistory,
    onPersist,
    parentSpanId,
    roundDiagDir,
  } = input;

  const globalRound = batch.sourceRound;
  const kind = stage === 4 ? 'oracle' : 'audit';
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const stageTag = `stage${stage}`;
  const resolverSpanKind = stage === 4 ? 'stage4-resolver' : 'stage5-resolver';
  const generation = ctx.getGeneration();
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
  const { repair } = getMigrationPolicy(ctx);
  const maxGateRetries = repair.convergence.packageGateRetries;
  const mutablePackages: RemediationPackage[] = [...batch.packages];
  const collectedResolverFeedback: Stage5ResolverFeedback[] = [];
  const promotion = new RepairPromotionCoordinator(ctx);

  let activeCommit = batch.lastPromotedCommit;
  let activeTree = batch.lastPromotedTree;
  let promotedCount = mutablePackages.filter(({ status }) => status === 'promoted').length;
  let failedCount = mutablePackages.filter(({ status }) => status === 'failed').length;

  const snapshotBatch = (): RemediationBatch => ({
    ...batch,
    lastPromotedCommit: activeCommit,
    lastPromotedTree: activeTree,
    packages: mutablePackages,
  });

  const persistProgress = (): void => {
    onPersist(snapshotBatch());
  };

  const recordAttemptHistory = (
    pkg: RemediationPackage,
    outcome: RemediationFindingAttemptOutcome,
    summary: string,
    modifiedFiles: readonly string[],
    failureReason?: string,
  ): void => {
    const entry: RemediationFindingAttempt = {
      round: globalRound,
      workPackageId: pkg.id,
      outcome,
      summary,
      modifiedFiles: [...modifiedFiles],
      ...(failureReason ? { failureReason } : {}),
    };
    for (const key of pkg.findingIds) {
      const prev = findingHistory[key] ?? [];
      findingHistory[key] = [...prev, entry].slice(-MAX_FINDING_HISTORY_ENTRIES);
    }
  };

  const captureResolverBailoutFeedback = (
    pkg: RemediationPackage,
    unresolvedFindingIds: readonly string[],
    summary: string,
    notes?: string,
  ): void => {
    if (kind !== 'audit' || unresolvedFindingIds.length === 0) return;
    const eligibleIds = new Set<string>(pkg.findingIds);
    const matched = [
      ...new Set(
        unresolvedFindingIds
          .map((id) => id.trim())
          .filter((id) => id.length > 0 && eligibleIds.has(id)),
      ),
    ];
    if (matched.length === 0) return;
    const rationale = [summary.trim(), notes?.trim()].filter(Boolean).join(' — ');
    if (!rationale) return;
    collectedResolverFeedback.push({
      findingIds: matched,
      summary: rationale,
      round: globalRound,
    });
  };

  const pendingIndices = mutablePackages
    .map((pkg, idx) => (pkg.status === 'pending' ? idx : -1))
    .filter((idx) => idx >= 0);

  const workerConcurrency = Math.min(
    mutablePackages.length,
    ctx.spec.agents.concurrency,
    stage === 4 ? ctx.spec.verification.stage4ParallelWidth : ctx.spec.agents.concurrency,
  );
  const runInParallel = !batch.forceSerial && workerConcurrency >= 2;
  // Parallel Stage 5 waves run deterministic gates (build/lint/test) in workers
  // and during staged merges, then run a single uncontended oracle once at wave
  // end before promoting so parallel workers never oversubscribe CPU on oracle runs.
  const deferOracleToWaveEnd = runInParallel && stage === 5;
  const verifyCandidateOracle = stage === 5 && !deferOracleToWaveEnd;

  const verifyTreeInLease = (
    lease: WorktreeLease,
    treeOid: string,
    changedManifestPaths: readonly string[],
    pkgId: string,
    suffix: string,
    baseCommit = activeCommit,
  ): Promise<CandidateVerificationResult> => batch.verification
    ? verifyWorkspaceRepair(ctx, stage, batch.verification, scopeLabel, baseCommit, treeOid, changedManifestPaths, parentSpanId)
    : verifyRepairCandidate(ctx, stage, scopeLabel, lease, treeOid, changedManifestPaths,
      `${stageTag}-wp-r${globalRound}-${pkgId}${suffix}`, verifyCandidateOracle);

  const totalPackages = mutablePackages.length;
  const scopedWave = batch.packages.some((pkg) => pkg.ownership !== undefined);

  const workerInput: RepairWorkerInput = {
    ...input, batch: snapshotBatch(), deferOracleToWaveEnd, verifyTreeInLease,
    persistOwnershipReport: (wpIdx, findings) => {
      mutablePackages[wpIdx] = { ...mutablePackages[wpIdx]!, ownershipBlocked: [...findings] };
      persistProgress();
    },
  };

  if (recoveredPackageIds.length > 0) {
    for (const pkg of mutablePackages.filter((p: RemediationPackage) => recoveredPackageIds.includes(p.id) && !input.findingHistory[p.findingIds[0]!]?.some((a) => a.round === globalRound && a.workPackageId === p.id && a.outcome === 'promoted'))) {
      recordAttemptHistory(pkg, 'promoted', 'Recovered committed remediation promotion after interruption', pkg.modifiedFiles ?? []);
    }
    persistProgress();
  }

  const promotePackages = async (
    candidates: readonly { pkg: RemediationPackage; wpIdx: number; modifiedFiles?: readonly string[]; summary: string; notes?: string; unresolvedFindingIds?: readonly string[] }[],
    resultTree: string,
    verify: CandidateVerificationResult,
    wave: boolean,
    diffs?: readonly TreeDiffEntry[],
  ): Promise<string[]> => {
    const first = candidates[0]!.pkg;
    const ids = candidates.map((c) => c.pkg.id);
    const repairPackageFiles = wave ? Object.fromEntries(candidates.map(({ pkg, modifiedFiles }) => {
      if (!modifiedFiles) throw new Error(`Missing staged edits for remediation package ${pkg.id}`);
      return [pkg.id, modifiedFiles] as const;
    })) : undefined;
    const promoted = await promotion.promote({
      operationKey: wave ? remediationWaveKey(batch.batchId, ids) : remediationPackageKey(batch.batchId, first.id),
      baseCommit: activeCommit,
      baseTree: activeTree,
      resultTree,
      subject: wave
        ? `aamf: ${stageTag} remediation wave r${globalRound} (${ids.length} WP(s): ${ids.join(',').slice(0, 50)})`
        : `aamf: ${stageTag} remediation ${first.id} (${first.title.slice(0, 60)})`,
      ...(diffs ? { diffs } : {}),
      ...(repairPackageFiles ? { repairPackageFiles } : {}),
      verification: verify,
    });
    activeCommit = promoted.commitOid;
    activeTree = promoted.treeOid;
    for (const candidate of candidates) {
      const modifiedFiles = candidate.modifiedFiles ?? promoted.modifiedFiles;
      promotedCount += 1;
      captureResolverBailoutFeedback(candidate.pkg, candidate.unresolvedFindingIds ?? [], candidate.summary, candidate.notes);
      mutablePackages[candidate.wpIdx] = { ...mutablePackages[candidate.wpIdx]!, status: 'promoted', commitOid: activeCommit, modifiedFiles: [...modifiedFiles] };
      recordAttemptHistory(candidate.pkg, 'promoted', candidate.summary, modifiedFiles);
    }
    persistProgress();
    return promoted.modifiedFiles;
  };

  const recordNonCandidateOutcome = (outcome: Exclude<WorkPackageWorkerOutcome, { status: 'candidate' }>): void => {
    const { wpIdx, pkg } = outcome;
    if (outcome.status === 'agent-failed') {
      mutablePackages[wpIdx] = { ...mutablePackages[wpIdx]!, status: 'failed', failureReason: outcome.reason };
      failedCount += 1;
      recordAttemptHistory(pkg, 'agent-failed', outcome.reason, [], outcome.reason);
      persistProgress();
      ctx.logger.warn(
        `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) agent failed: ${outcome.reason}`,
      );
      return;
    }
    if (outcome.status === 'no-edits') {
      captureResolverBailoutFeedback(pkg, outcome.unresolvedFindingIds, outcome.summary, outcome.notes);
      mutablePackages[wpIdx] = { ...mutablePackages[wpIdx]!, status: 'failed', failureReason: outcome.reason };
      failedCount += 1;
      recordAttemptHistory(pkg, 'no-edits', outcome.summary || outcome.reason, [], outcome.reason);
      persistProgress();
      ctx.logger.warn(
        `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) produced no promotable edits (${outcome.reason}); continuing remaining items`,
      );
      return;
    }
    mutablePackages[wpIdx] = {
      ...mutablePackages[wpIdx]!,
      status: 'failed',
      modifiedFiles: [...outcome.attemptedFiles],
      failureReason: outcome.reason,
    };
    failedCount += 1;
    recordAttemptHistory(pkg, 'gate-failed', outcome.summary, outcome.attemptedFiles, outcome.reason);
    persistProgress();
    ctx.logger.warn(
      `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) discarded without promotion: ${outcome.reason}`,
    );
  };

  if (runInParallel) {
    const batchBaseCommit = activeCommit;
    const batchBaseTree = activeTree;
    ctx.logger.info(
      `Stage ${stage} ${kind} remediation batch ${batch.batchId}: executing ${pendingIndices.length} connected-component group(s) concurrently in isolated warm CoW worktrees (concurrency=${workerConcurrency})`,
    );

    const limit = pLimit(workerConcurrency);
    const workers = pendingIndices.map((idx) => limit(() => runRepairWorker(workerInput, idx, batchBaseCommit, batchBaseTree))
      .then((outcome) => ({ outcome } as const), (error: unknown) => ({ error } as const)));

    let checkLease: WorktreeLease | undefined;
    let lastCheckLeaseBuildPassed = false;
    const getCheckLease = async (): Promise<WorktreeLease> => {
      if (!checkLease) {
        checkLease = await ctx.worktreePool.acquire(batchBaseCommit, {
          leaseId: `${scopedWave ? 'stage4-wave-check' : `${stageTag}-batch-merge`}-${scopeLabel}-r${globalRound}-${randomUUID().slice(0, 6)}`,
          ...(ctx.languagePack.cacheSeed
            ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey }
            : {}),
        });
      }
      return checkLease;
    };

    let stagedTree = activeTree;
    interface StagedWaveOutcome {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly summary: string;
      readonly notes?: string;
      readonly unresolvedFindingIds: readonly string[];
      readonly modifiedFiles: readonly string[];
      readonly resolvedByAgent: boolean;
    }
    const stagedOutcomes: StagedWaveOutcome[] = [];

    const mergeReadyPackages = async (mergeSpanId: string, setResult: Parameters<Parameters<typeof runWithSpan>[2]>[1]): Promise<void> => {
      const outcomes: Array<{
        clusterId: string; clusterIndex: number; label: string; status: string;
        error?: string; lintRescued?: boolean; mergeResolved?: boolean; invocationId?: string;
      }> = [];
      try {
        for (const worker of workers) {
          const settled = await worker;
          if ('error' in settled) throw settled.error;
          const { outcome } = settled;
          const cancelMessage = scopedWave ? 'Stage 4 parallel wave cancelled' : `Stage ${stage} remediation batch (${scopeLabel}) cancelled`;
          if (ctx.signal?.aborted) throw new Error(cancelMessage);
          const cluster = { clusterId: outcome.pkg.id, clusterIndex: outcome.wpIdx, label: outcome.pkg.title, invocationId: outcome.invocationId };
          if (outcome.status !== 'candidate') {
            outcomes.push({ ...cluster, status: outcome.status === 'gate-failed' ? 'conflicted' : outcome.status === 'agent-failed' ? 'failed' : 'no-edits', error: outcome.reason });
            recordNonCandidateOutcome(outcome);
            continue;
          }
          const { wpIdx, pkg, assignedFindings } = outcome;
          const mergeOutcome = await mergeCandidateWithResolution({
            ctx,
            stage,
            kind,
            label: pkg.title,
            candidateId: pkg.id,
            scopeLabel,
            round: globalRound,
            baseTree: batchBaseTree,
            mergedCommit: activeCommit,
            mergedTree: deferOracleToWaveEnd ? stagedTree : activeTree,
            candidateTree: outcome.candidateTreeOid,
            preVerifiedCheck: outcome.verifyCheck,
            getCheckLease,
            verifyInLease: (lease, treeOid, changedManifestPaths, suffix) =>
              verifyTreeInLease(lease, treeOid, changedManifestPaths, pkg.id, suffix),
            lockfileOptions: {
              expectedPaths: pkg.affectedPaths,
              findings: assignedFindings,
            },
            assignedFindings,
            targetUnitIds: pkg.targetUnits,
            extraContextPaths: pkg.affectedPaths,
            ...(roundDiagDir ? { diagDir: roundDiagDir, extraReadOnlyDirs: [roundDiagDir] } : {}),
            parentSpanId: mergeSpanId || parentSpanId,
            cancelMessage,
            ...(pkg.ownership ? {
              extraContractLines: [`Do not edit sibling-owned paths: ${pkg.ownership.siblingPaths.join(', ')}`],
              validateResolvedPaths: (paths: readonly string[]) => {
                const violations = siblingOwnedEdits(pkg, paths);
                return violations.length ? `Merge-resolution changed sibling-owned path(s): ${violations.join(', ')}` : undefined;
              },
            } : {}),
            oracleInVerification: verifyCandidateOracle,
          });

          if (mergeOutcome.status === 'merged') {
            outcomes.push({ ...cluster, status: 'merged', lintRescued: mergeOutcome.resolvedByAgent && mergeOutcome.initialFailureWasLintOnly, mergeResolved: mergeOutcome.resolvedByAgent });
            const buildGate = mergeOutcome.verify.results.find((r) => r.evidence?.['gateKind'] === 'build');
            lastCheckLeaseBuildPassed = !buildGate || buildGate.passed;
            if (deferOracleToWaveEnd) {
              stagedTree = mergeOutcome.treeOid;
              stagedOutcomes.push({
                wpIdx,
                pkg,
                assignedFindings,
                summary: outcome.summary,
                ...(outcome.notes ? { notes: outcome.notes } : {}),
                unresolvedFindingIds: outcome.unresolvedFindingIds,
                modifiedFiles: mergeOutcome.modifiedFiles,
                resolvedByAgent: mergeOutcome.resolvedByAgent,
              });
              ctx.logger.info(
                `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) staged for end-of-wave oracle verification${mergeOutcome.resolvedByAgent ? ' via merge-resolution' : ''} (${mergeOutcome.modifiedFiles.length} file(s))`,
              );
            } else {
              await promotePackages([{ wpIdx, pkg, modifiedFiles: mergeOutcome.modifiedFiles, summary: outcome.summary, notes: outcome.notes, unresolvedFindingIds: outcome.unresolvedFindingIds }], mergeOutcome.treeOid, mergeOutcome.verify, false, mergeOutcome.diffs);
              ctx.logger.info(
                `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) promoted${mergeOutcome.resolvedByAgent ? ' via merge-resolution' : ''} (${mergeOutcome.modifiedFiles.length} file(s), commit ${activeCommit.slice(0, 12)})`,
              );
            }
          } else if (mergeOutcome.status === 'no-edits') {
            outcomes.push({ ...cluster, status: 'no-edits' });
            recordNonCandidateOutcome({
              wpIdx,
              pkg,
              assignedFindings,
              status: 'no-edits',
              reason: 'Candidate edits already subsumed by mergedTree',
              summary: outcome.summary,
              ...(outcome.notes ? { notes: outcome.notes } : {}),
              unresolvedFindingIds: outcome.unresolvedFindingIds,
            });
          } else {
            outcomes.push({ ...cluster, status: mergeOutcome.status, error: mergeOutcome.error });
            const attemptedFiles = (
              await ctx.gitRepo.diffTrees(batchBaseTree, outcome.candidateTreeOid)
            ).map((d) => d.path);
            mutablePackages[wpIdx] = {
              ...mutablePackages[wpIdx]!,
              status: 'failed',
              modifiedFiles: attemptedFiles,
              failureReason: mergeOutcome.error,
            };
            failedCount += 1;
            recordAttemptHistory(pkg, 'gate-failed', outcome.summary, attemptedFiles, mergeOutcome.error);
            persistProgress();
            ctx.logger.warn(
              `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) failed merge reconciliation: ${mergeOutcome.error}`,
            );
          }
        }
      } finally {
        setResult({ meta: {
          outcomes,
          promotedCount: outcomes.filter((entry) => entry.status === 'merged').length,
          skippedCount: outcomes.filter((entry) => entry.status === 'conflicted' || entry.status === 'regressed').length,
          noEditCount: outcomes.filter((entry) => entry.status === 'no-edits').length,
          ownershipBlockedCount: mutablePackages.reduce((total, pkg) => total + (pkg.ownershipBlocked?.length ?? 0), 0),
        } });
      }
    };

    try {
      if (scopedWave) {
        await runWithSpan(ctx, {
          stage, kind: 'stage4-wave-merge', parentSpanId, label: 'Serialized 3-way merge & verification',
          meta: { round: globalRound, clusterCount: totalPackages },
        }, mergeReadyPackages);
      } else {
        await mergeReadyPackages('', () => undefined);
      }
      if (deferOracleToWaveEnd && stagedOutcomes.length > 0 && stagedTree !== batchBaseTree) {
        const waveLease = await getCheckLease();
        await ctx.gitRepo.materializeTreeToDir(stagedTree, waveLease.path);
        let finalWaveTree = stagedTree;
        let finalWaveManifests = await listChangedManifestPaths(ctx, batchBaseTree, finalWaveTree);

        const runWaveOracleVerify = (
          treeOid: string,
          changedManifestPaths: readonly string[],
          labelSuffix: string,
        ): Promise<CandidateVerificationResult> =>
          runWithSpan(
            ctx,
            {
              stage,
              kind: 'stage5-verify',
              ...(parentSpanId ? { parentSpanId } : {}),
              label: `Warm end-of-wave verification (${scopeLabel}, r${globalRound}${labelSuffix})`,
              meta: {
                round: globalRound,
                attempt: globalRound,
                scopeLabel,
                warmCache: true,
                workPackageIds: stagedOutcomes.map((s) => s.pkg.id),
              },
            },
            () =>
              verifyRepairCandidate(ctx, stage, scopeLabel, waveLease, treeOid, changedManifestPaths, '', true),
          );

        ctx.logger.info(
          `Stage ${stage} remediation wave (r${globalRound}): running single uncontended end-of-wave verification + oracle across ${stagedOutcomes.length} staged WP(s) [${stagedOutcomes.map((s) => s.pkg.id).join(', ')}]`,
        );
        let waveVerify = await runWaveOracleVerify(finalWaveTree, finalWaveManifests, '');
        if (ctx.signal?.aborted) {
          throw new Error(`Stage ${stage} end-of-wave verification (${scopeLabel}) cancelled`);
        }

        const mergedFindings = stagedOutcomes.flatMap((s) => s.assignedFindings);
        const mergedAffectedPaths = [
          ...new Set(stagedOutcomes.flatMap((s) => [...s.pkg.affectedPaths, ...s.modifiedFiles])),
        ];
        const mergedTargetUnits = [
          ...new Set(stagedOutcomes.flatMap((s) => s.pkg.targetUnits)),
        ];
        const accumulatedWaveVerifyFindings: GateFinding[] = [];

        for (
          let retryIdx = 0;
          !waveVerify.passed && retryIdx < maxGateRetries;
          retryIdx++
        ) {
          accumulatedWaveVerifyFindings.push(
            ...waveVerify.results.filter((r) => !r.passed).flatMap((r) => r.findings),
          );
          const failedNames = waveVerify.results
            .filter((r) => !r.passed)
            .map((r) => r.gateName)
            .join(', ');
          ctx.logger.warn(
            `Stage ${stage} end-of-wave verification (r${globalRound}) failed gate(s) [${failedNames}]; launching post-wave repair resolver ${retryIdx + 1}/${maxGateRetries}`,
          );

          const gateErrorOutput = formatFullStage4Diagnostics(
            waveVerify.results,
            MAX_GATE_ERROR_CHARS,
          );
          const gatePack = buildDiagnosticPack(waveVerify.results);
          const waveSourceContext = buildRemediationSourceContext(ctx, kind, {
            targetUnitIds: mergedTargetUnits,
            findings: mergedFindings,
            extraPaths: mergedAffectedPaths,
          });
          const waveSourceRefSnippets = await resolveSourceRefSnippetsSection(
            ctx,
            mergedFindings,
          );
          const waveSummaryLines = stagedOutcomes.map(
            (s) => `- \`${s.pkg.id}\` (**${s.pkg.title}**): ${s.modifiedFiles.map((f) => `\`${f}\``).join(', ') || '(no diff)'}`,
          );
          const waveExtraSections: Record<string, string> = {
            [`Stage ${stage} Post-Wave Verification & Oracle Repair`]: [
              `The combined Stage ${stage} remediation wave (round ${globalRound}, ${stagedOutcomes.length} merged Work Package(s)) failed end-of-wave verification gate(s): ${failedNames || 'unknown'} (repair attempt ${retryIdx + 1}/${maxGateRetries}).`,
              'Fix the verification/oracle failures in-place **while preserving all merged Work Package fixes listed below** — never revert the parity fixes or weaken assertions just to make verification green.',
              '**Do NOT emit `apiChangeRequest`.**',
            ].join('\n'),
            'Merged Work Packages in This Wave': waveSummaryLines.join('\n'),
            'Assigned Raw Audit Findings in This Wave': mergedFindings
              .map(formatRawFindingBlock)
              .join('\n'),
          };
          if (waveSourceContext) {
            waveExtraSections['Upstream Source Context'] = waveSourceContext;
          }
          if (waveSourceRefSnippets) {
            waveExtraSections['Upstream Source Reference Snippets'] = waveSourceRefSnippets;
          }

          const repairPrompt = await ctx.promptAssembler.assemble({
            role: 'resolver',
            ...(workspaceUnit ? { unit: workspaceUnit } : {}),
            taskContext: { extraSections: waveExtraSections },
            diagnosticPack: {
              attempt: retryIdx + 1,
              reason: `Stage ${stage} wave r${globalRound} post-wave verification failure (${failedNames})`,
              commandOutput: gateErrorOutput || gatePack.summary,
              findings: gatePack.findings.map((f) => ({
                id: f.id,
                severity: f.severity,
                category: f.category,
                message: f.message,
                ...(f.filePath ? { filePath: f.filePath } : {}),
                ...(f.line !== undefined ? { line: f.line } : {}),
                ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
              })),
            },
          });

          const repaired = await runWithSpan(
            ctx,
            {
              stage,
              kind: resolverSpanKind,
              ...(parentSpanId ? { parentSpanId } : {}),
              label: `Stage ${stage} post-wave oracle repair (${retryIdx + 1}/${maxGateRetries})`,
              meta: {
                round: globalRound,
                attempt: globalRound,
                scopeLabel,
                kind,
                postWaveRepair: true,
                retryAttempt: retryIdx + 1,
                workPackageIds: stagedOutcomes.map((s) => s.pkg.id),
              },
            },
            async () => {
              return launchStageAgent(ctx, {
                role: 'resolver',
                stage,
                generation,
                prompt: repairPrompt,
                workspace: waveLease,
                readOnlyDirs: [...(roundDiagDir ? [roundDiagDir] : [])],
                attempt: retryIdx + 1,
                retryKind: 'localized-fix',
              });
            },
          );
          const decision = repair.disposition({ ...repaired, mode: 'workspace', cancelled: ctx.signal?.aborted });
          if (decision === 'cancelled') {
            throw new Error(`Stage ${stage} post-wave repair (${scopeLabel}) cancelled`);
          }
          if (decision !== 'candidate') continue;
          const snap = await snapshotRepairCandidate(ctx, batchBaseTree, waveLease, {
            expectedPaths: mergedAffectedPaths,
            findings: [...mergedFindings, ...accumulatedWaveVerifyFindings],
          });
          finalWaveTree = snap.treeOid;
          finalWaveManifests = snap.changedManifestPaths;
          if (finalWaveTree === batchBaseTree) break;
          waveVerify = await runWaveOracleVerify(
            finalWaveTree,
            finalWaveManifests,
            `-retry${retryIdx + 1}`,
          );
          if (ctx.signal?.aborted) {
            throw new Error(`Stage ${stage} post-wave repair verification (${scopeLabel}) cancelled`);
          }
        }

        if (waveVerify.passed && finalWaveTree !== batchBaseTree) {
          const waveModifiedFiles = await promotePackages(stagedOutcomes, finalWaveTree, waveVerify, true);
          const buildGate = waveVerify.results.find((r) => r.evidence?.['gateKind'] === 'build');
          lastCheckLeaseBuildPassed = !buildGate || buildGate.passed;

          ctx.logger.info(
            `Stage ${stage} remediation wave (r${globalRound}) passed end-of-wave verification and promoted ${stagedOutcomes.length} WP(s) (${waveModifiedFiles.length} file(s), commit ${activeCommit.slice(0, 12)})`,
          );
        } else {
          const failedNames = waveVerify.results
            .filter((r) => !r.passed)
            .map((r) => r.gateName)
            .join(', ');
          const gatePack = buildDiagnosticPack(waveVerify.results);
          const waveFailureReason =
            finalWaveTree === batchBaseTree
              ? 'Post-wave repair reverted all wave edits'
              : `Post-wave verification failed gate(s) [${failedNames || 'unknown'}]: ${gatePack.summary}`;
          for (const staged of stagedOutcomes) {
            mutablePackages[staged.wpIdx] = {
              ...staged.pkg,
              status: 'failed',
              modifiedFiles: [...staged.modifiedFiles],
              failureReason: waveFailureReason,
            };
            failedCount += 1;
            recordAttemptHistory(
              staged.pkg,
              'gate-failed',
              staged.summary,
              staged.modifiedFiles,
              waveFailureReason,
            );
          }
          persistProgress();
          ctx.logger.warn(
            `Stage ${stage} remediation wave (r${globalRound}) discarded without promoting to integration (${stagedOutcomes.length} staged WP(s)): ${waveFailureReason}`,
          );
        }
      }

      const checkCacheDir = checkLease?.cacheDir;
      const cacheSeed = ctx.languagePack.cacheSeed;
      if (lastCheckLeaseBuildPassed && checkCacheDir && cacheSeed) {
        await bestEffortCleanup(
          `promote Stage ${stage} batch check-lease cache seed`,
          () => ctx.worktreePool.promoteSeed(checkCacheDir, cacheKey, cacheSeed),
          ctx.logger,
        );
      }
    } finally {
      await Promise.all(workers);
      if (checkLease) {
        await checkLease.release();
      }
    }
  } else if (pendingIndices.length > 0) {
    const wpNodes = pendingIndices.map((wpIdx) => {
      const initialPkg = mutablePackages[wpIdx]!;
      return step<RemediationExecutionContext>({
        id: initialPkg.id,
        name: `Stage ${stage} WP ${wpIdx + 1}/${totalPackages}: ${initialPkg.title}`,
        run: async () => {
          const outcome = await runRepairWorker(workerInput, wpIdx, activeCommit, activeTree);
          if (outcome.status !== 'candidate') {
            recordNonCandidateOutcome(outcome);
            return 'failed';
          }
          const { pkg } = outcome;
          if (!outcome.verifyCheck) throw new Error(`Missing serial verification for ${pkg.id}`);
          await promotePackages([{ wpIdx, pkg, summary: outcome.summary, notes: outcome.notes, unresolvedFindingIds: outcome.unresolvedFindingIds }], outcome.candidateTreeOid, outcome.verifyCheck, false);
          ctx.logger.info(
            `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) promoted (${mutablePackages[wpIdx]!.modifiedFiles?.length ?? 0} file(s), commit ${activeCommit.slice(0, 12)})`,
          );
          return 'promoted';
        },
      });
    });

    const wpFlow = defineFlow<RemediationExecutionContext>(
      `${stageTag}-remediation-batch-${batch.batchId}`,
      wpNodes,
      `Stage ${stage} sequential remediation queue`,
    );
    await runCadreFlowUnwrapped(wpFlow, ctx, {
      concurrentNodes: false,
      concurrency: 1,
      continueOnError: false,
      cancelMessage: `Stage ${stage} remediation batch (${scopeLabel}) cancelled`,
    });
  }

  return {
    batch: snapshotBatch(),
    commitOid: activeCommit,
    treeOid: activeTree,
    promotedCount,
    failedCount,
    resolverFeedback: collectedResolverFeedback,
  };
}
