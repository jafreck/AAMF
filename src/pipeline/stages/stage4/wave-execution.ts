/**
 * Stage 4 parallel wave worker execution, pipelined serialized 3-way merge
 * reconciliation, lint-rescue, and span/cache management.
 *
 * @module pipeline/stages/stage4/wave-execution
 */

import { randomUUID } from 'node:crypto';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import type { GateFinding, Stage4OwnershipBlockedFinding } from '../../../spec/contracts.js';
import { bestEffortCleanup } from '../../../util/error-policy.js';
import type { DiagnosticPack, NormalizedDiagnosticFinding } from '../../../verification/index.js';
import { boundLine } from '../../../verification/workspace/diagnostics.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import type { SpanStatus } from '../../../workspace/run-ledger.js';
import {
  RepairPromotionCoordinator,
  buildSourceContextSection,
  mergeCandidateWithResolution,
  snapshotRepairCandidate,
  verifyRepairCandidate,
} from '../../convergence/remediation.js';
import type {
  SignalContext,
  SpanLifecycleContext,
  Stage4WaveContext,
  StartSpanInputParams,
} from '../../runtime/capabilities.js';
import { launchStageAgent, runWithSpan } from '../../runtime/context.js';
import {
  MAX_FINDINGS_PER_CLUSTER_PROMPT,
  filterFindingsForCluster,
  findSiblingOwnedViolations,
  mergeOwnershipBlockedFindings,
  resolveClusterPathBoundaries,
  summarizeWorkerText,
  validateOwnershipBlockedFindings,
  type Stage4FailureCluster,
} from './wave-clustering.js';

export type Stage4WaveClusterOutcomeStatus =
  | 'merged'
  | 'conflicted'
  | 'regressed'
  | 'no-edits'
  | 'failed';

export interface Stage4WaveClusterOutcome {
  readonly clusterId: string;
  readonly clusterIndex: number;
  readonly label: string;
  readonly status: Stage4WaveClusterOutcomeStatus;
  readonly invocationId?: string;
  readonly model?: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly conflictedPaths?: readonly string[];
  readonly failedGates?: readonly string[];
  readonly lintRescued?: boolean;
  readonly mergeResolved?: boolean;
  readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
  readonly summary?: string;
  readonly error?: string;
}

export interface Stage4ParallelWaveInput {
  readonly ctx: Stage4WaveContext;
  readonly attempt: number;
  readonly sessionAttempt?: number;
  readonly maxAttempts: number;
  readonly roundLabel?: string;
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly clusters: readonly Stage4FailureCluster[];
  readonly pack: DiagnosticPack;
  readonly allFindings?: readonly NormalizedDiagnosticFinding[];
  readonly roundDiagDir: string;
  readonly diagLogPath: string;
  readonly failureSummaryPath: string;
  readonly failureManifestPath: string;
  readonly stage4CacheKey: string;
  readonly parentSpanId?: string;
}

export interface Stage4ParallelWaveResult {
  readonly mergedCommit: string;
  readonly mergedTree: string;
  readonly promotedCount: number;
  readonly skippedCount: number;
  readonly noEditCount: number;
  readonly failedCount: number;
  readonly candidateCount: number;
  readonly ownershipBlockedFindings: readonly Stage4OwnershipBlockedFinding[];
  readonly outcomes: readonly Stage4WaveClusterOutcome[];
}

type WaveWorkerOutcome =
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'candidate';
      readonly candidateTreeOid: string;
      readonly assignedFindings: readonly GateFinding[];
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
      readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
      readonly summary?: string;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'no-edits';
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
      readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
      readonly summary?: string;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'failed';
      readonly error: string;
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'cancelled';
      readonly error: string;
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
    };

type SpanResultSetter = (res: {
  readonly status?: Exclude<SpanStatus, 'running'>;
  readonly meta?: Record<string, unknown>;
}) => void;

async function runSpanWithMeta<T>(
  ctx: SpanLifecycleContext & SignalContext,
  input: StartSpanInputParams,
  fn: (spanId: string, setResult: SpanResultSetter) => Promise<T>,
): Promise<T> {
  if (ctx.startSpan && ctx.endSpan) {
    const spanId = ctx.startSpan(input);
    let endStatus: Exclude<SpanStatus, 'running'> = 'ok';
    let endMeta: Record<string, unknown> | undefined;
    try {
      const value = await fn(spanId, (res) => {
        if (res.status) endStatus = res.status;
        if (res.meta) endMeta = { ...(endMeta ?? {}), ...res.meta };
      });
      ctx.endSpan(spanId, endStatus, endMeta);
      return value;
    } catch (err) {
      const isCancelled =
        Boolean(ctx.signal?.aborted)
        || (err instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(err.message));
      ctx.endSpan(spanId, isCancelled ? 'cancelled' : 'failed', {
        ...(endMeta ?? {}),
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
  return runWithSpan(ctx, input, (spanId) => fn(spanId, () => undefined));
}

export async function runStage4ParallelWave(
  input: Stage4ParallelWaveInput,
): Promise<Stage4ParallelWaveResult> {
  const { ctx, attempt, maxAttempts, verifiedCommit, verifiedTree, clusters, parentSpanId } = input;
  const sessionAttempt = input.sessionAttempt ?? attempt;
  const roundLabel = input.roundLabel ?? `round ${attempt}/${maxAttempts}`;
  const generation = ctx.getGeneration();
  const totalWorkers = clusters.length;
  const boundariesByCluster = resolveClusterPathBoundaries(clusters, ctx.frozenPlan?.units);
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
  const promotion = new RepairPromotionCoordinator(ctx);

  ctx.logger.info(
    `Stage 4 ${roundLabel}: launching parallel convergence wave with ${totalWorkers} cluster worker(s) [${clusters.map((c) => `${c.label}(${c.items.length})`).join(', ')}]`,
  );
  ctx.progress.notify();

  let mergedCommit = verifiedCommit;
  let mergedTree = verifiedTree;
  let promotedCount = 0;
  let skippedCount = 0;
  let noEditCount = 0;
  let failedCount = 0;
  let candidateCount = 0;
  let lastCheckLeasePromoted = false;
  let checkLease: WorktreeLease | undefined;
  let mergeSpanId: string | undefined;
  let mergeError: unknown;
  let nextMergeIndex = 0;
  let mergeChain: Promise<void> = Promise.resolve();
  const completedByIndex = new Map<number, WaveWorkerOutcome>();
  const outcomeByCluster = new Map<number, Stage4WaveClusterOutcome>();

  const ensureMergeSpanStarted = (): void => {
    if (mergeSpanId || !ctx.startSpan) return;
    mergeSpanId = ctx.startSpan({
      stage: 4,
      kind: 'stage4-wave-merge',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: 'Serialized 3-way merge & verification',
      meta: { round: attempt, attempt, sessionAttempt, maxAttempts, clusterCount: totalWorkers },
    });
    ctx.progress.notify();
  };

  const getCheckLease = async (): Promise<WorktreeLease> => {
    if (!checkLease) {
      checkLease = await ctx.worktreePool.acquire(verifiedCommit, {
        leaseId: `stage4-wave-check-r${attempt}-${randomUUID().slice(0, 6)}`,
        ...(ctx.languagePack.cacheSeed
          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
          : {}),
      });
    }
    return checkLease;
  };

  const processCandidate = async (
    candidate: Extract<WaveWorkerOutcome, { status: 'candidate' }>,
  ): Promise<void> => {
    if (mergeError !== undefined) return;
    if (ctx.signal?.aborted) throw new Error('Stage 4 parallel wave cancelled');

    ensureMergeSpanStarted();
    const boundaries = boundariesByCluster.get(candidate.cluster.clusterIndex) ?? {
      ownedPaths: [],
      siblingOwnedPaths: [],
    };
    const authoredDiffs = await ctx.gitRepo.diffTrees(verifiedTree, candidate.candidateTreeOid);
    const authoredPaths = authoredDiffs.map((d) => d.path);

    const ownershipBlocked =
      candidate.ownershipBlockedFindings && candidate.ownershipBlockedFindings.length > 0
        ? { ownershipBlockedFindings: candidate.ownershipBlockedFindings }
        : {};

    const siblingViolations = findSiblingOwnedViolations(authoredPaths, boundaries.siblingOwnedPaths);
    if (siblingViolations.length > 0) {
      ctx.logger.warn(
        `Stage 4 wave round ${attempt} cluster ${candidate.cluster.label} edited sibling-cluster owned path(s) (${siblingViolations.join(', ')}); deferring cleanly`,
      );
      skippedCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'conflicted',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: candidate.durationMs,
        costUsd: candidate.costUsd,
        conflictedPaths: siblingViolations,
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
        error: `Out-of-scope sibling path(s): ${siblingViolations.slice(0, 4).join(', ')}`,
      });
      return;
    }

    lastCheckLeasePromoted = false;
    const mergeOutcome = await mergeCandidateWithResolution({
      ctx,
      stage: 4,
      kind: 'oracle',
      label: candidate.cluster.label,
      candidateId: candidate.cluster.clusterId,
      scopeLabel: 'oracle',
      round: attempt,
      baseTree: verifiedTree,
      mergedCommit,
      mergedTree,
      candidateTree: candidate.candidateTreeOid,
      getCheckLease,
      verifyInLease: async (lease, treeOid, changedManifestPaths, suffix) =>
        verifyRepairCandidate(
          ctx, 4, 'oracle', lease, treeOid, changedManifestPaths,
          `wave-r${attempt}-${candidate.cluster.clusterId}${suffix}`, false,
        ),
      lockfileOptions: { expectedPaths: boundaries.ownedPaths, findings: candidate.assignedFindings },
      assignedFindings: candidate.assignedFindings,
      targetUnitIds: candidate.cluster.targetUnits,
      extraContextPaths: boundaries.ownedPaths,
      diagDir: input.roundDiagDir,
      extraReadOnlyDirs: [input.roundDiagDir],
      ...(mergeSpanId ? { parentSpanId: mergeSpanId } : parentSpanId ? { parentSpanId } : {}),
      extraContractLines:
        boundaries.siblingOwnedPaths.length > 0
          ? [`**DO NOT EDIT sibling-owned paths:** ${boundaries.siblingOwnedPaths.map((p) => `\`${p}\``).join(', ')}`]
          : [],
      validateResolvedPaths: (deltaPaths) => {
        const violations = findSiblingOwnedViolations(deltaPaths, boundaries.siblingOwnedPaths);
        return violations.length > 0
          ? `Merge-resolution strayed into sibling-owned path(s): ${violations.join(', ')}`
          : undefined;
      },
      cancelMessage: 'Stage 4 parallel wave cancelled',
    });

    const totalDurationMs = candidate.durationMs + mergeOutcome.durationMs;
    const totalCostUsd = candidate.costUsd + mergeOutcome.costUsd;

    if (mergeOutcome.status === 'no-edits') {
      noEditCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'no-edits',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: totalDurationMs,
        costUsd: totalCostUsd,
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
      });
      return;
    }

    if (mergeOutcome.status === 'merged') {
      const promoted = await promotion.promote({
        operationKey: `remediation:stage4-wave:${attempt}:${candidate.cluster.clusterId}`,
        baseCommit: mergedCommit,
        baseTree: mergedTree,
        resultTree: mergeOutcome.treeOid,
        subject: `aamf: stage4 wave round ${attempt} cluster ${candidate.cluster.label}`,
        verification: mergeOutcome.verify,
        diffs: mergeOutcome.diffs,
      });
      mergedCommit = promoted.commitOid;
      mergedTree = promoted.treeOid;
      promotedCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'merged',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: totalDurationMs,
        costUsd: totalCostUsd,
        ...(mergeOutcome.resolvedByAgent && mergeOutcome.initialFailureWasLintOnly ? { lintRescued: true } : {}),
        ...(mergeOutcome.resolvedByAgent ? { mergeResolved: true } : {}),
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
      });
      const buildGate = mergeOutcome.verify.results.find((r) => r.evidence?.['gateKind'] === 'build');
      lastCheckLeasePromoted = !buildGate || buildGate.passed;
      return;
    }

    skippedCount += 1;
    outcomeByCluster.set(candidate.cluster.clusterIndex, {
      clusterId: candidate.cluster.clusterId,
      clusterIndex: candidate.cluster.clusterIndex,
      label: candidate.cluster.label,
      status: mergeOutcome.status,
      invocationId: candidate.invocationId,
      model: candidate.model,
      durationMs: totalDurationMs,
      costUsd: totalCostUsd,
      ...(mergeOutcome.conflictedPaths && mergeOutcome.conflictedPaths.length > 0
        ? { conflictedPaths: mergeOutcome.conflictedPaths }
        : {}),
      ...(mergeOutcome.failedGates && mergeOutcome.failedGates.length > 0
        ? { failedGates: mergeOutcome.failedGates }
        : {}),
      ...ownershipBlocked,
      ...(candidate.summary ? { summary: candidate.summary } : {}),
      error: mergeOutcome.error,
    });
  };

  const drainReadyOutcomes = (): void => {
    while (completedByIndex.has(nextMergeIndex)) {
      const idx = nextMergeIndex;
      nextMergeIndex += 1;
      const wo = completedByIndex.get(idx)!;
      if (wo.status === 'candidate') {
        candidateCount += 1;
        mergeChain = mergeChain
          .then(() => processCandidate(wo))
          .catch((err) => {
            if (mergeError === undefined) mergeError = err;
          });
      } else if (wo.status === 'no-edits') {
        noEditCount += 1;
        outcomeByCluster.set(wo.cluster.clusterIndex, {
          clusterId: wo.cluster.clusterId,
          clusterIndex: wo.cluster.clusterIndex,
          label: wo.cluster.label,
          status: 'no-edits',
          invocationId: wo.invocationId,
          model: wo.model,
          durationMs: wo.durationMs,
          costUsd: wo.costUsd,
          ...(wo.ownershipBlockedFindings && wo.ownershipBlockedFindings.length > 0
            ? { ownershipBlockedFindings: wo.ownershipBlockedFindings }
            : {}),
          ...(wo.summary ? { summary: wo.summary } : {}),
        });
      } else if (wo.status === 'failed') {
        failedCount += 1;
        outcomeByCluster.set(wo.cluster.clusterIndex, {
          clusterId: wo.cluster.clusterId,
          clusterIndex: wo.cluster.clusterIndex,
          label: wo.cluster.label,
          status: 'failed',
          invocationId: wo.invocationId,
          model: wo.model,
          durationMs: wo.durationMs,
          costUsd: wo.costUsd,
          error: boundLine(wo.error),
        });
      }
    }
  };

  const settledOutcomes = await Promise.allSettled(
    clusters.map(async (cluster, idx): Promise<WaveWorkerOutcome> => {
      try {
        const outcome = await runSpanWithMeta(
          ctx,
          {
            stage: 4,
            kind: 'stage4-wave-worker',
            ...(parentSpanId ? { parentSpanId } : {}),
            label: `Cluster ${idx + 1}/${totalWorkers}: ${cluster.label}`,
            meta: {
              round: attempt,
              attempt,
              sessionAttempt,
              maxAttempts,
              clusterId: cluster.clusterId,
              clusterIndex: idx,
              totalClusters: totalWorkers,
              label: cluster.label,
              families: cluster.families,
              itemCount: cluster.items.length,
              targetUnits: cluster.targetUnits,
            },
          },
          async (_workerSpanId, setSpanResult): Promise<WaveWorkerOutcome> => {
            const lease = await ctx.worktreePool.acquire(verifiedCommit, {
              leaseId: `stage4-wave-r${attempt}-w${idx}-${randomUUID().slice(0, 6)}`,
              ...(ctx.languagePack.cacheSeed
                ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
                : {}),
            });

            try {
              const boundaries = boundariesByCluster.get(cluster.clusterIndex) ?? {
                ownedPaths: [],
                siblingOwnedPaths: [],
              };
              const clusterFindings = filterFindingsForCluster(
                input.allFindings ?? input.pack.findings,
                cluster,
                boundaries.ownedPaths,
                boundaries.siblingOwnedPaths,
              );
              const promptFindings = clusterFindings.slice(0, MAX_FINDINGS_PER_CLUSTER_PROMPT);
              const sourceContextSection = buildSourceContextSection(ctx, {
                targetUnitIds: cluster.targetUnits,
                findings: promptFindings,
                extraPaths: boundaries.ownedPaths,
              });

              const contractLines = [
                '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!**',
                'Compare failing target behavior directly against the mapped upstream source files and preserve behavioral parity — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants just to turn an oracle test green.',
                ...(boundaries.ownedPaths.length > 0
                  ? [`Primary owned path(s) for this cluster: ${boundaries.ownedPaths.map((p) => `\`${p}\``).join(', ')}.`]
                  : ['Stay strictly within your assigned subsystem files.']),
                ...(boundaries.siblingOwnedPaths.length > 0
                  ? [
                      `**Sibling-cluster owned path(s) — DO NOT EDIT:** ${boundaries.siblingOwnedPaths.map((p) => `\`${p}\``).join(', ')}. Edits to sibling-owned paths or files also modified by sibling workers will be rejected during merge; if a fix genuinely requires editing sibling-owned or out-of-scope paths, leave that finding in \`unresolvedFindingIds\` AND report it in \`blockedFindings\` with \`reason: "ownership"\` and the repository-relative \`requiredPaths\` so the host schedules a guaranteed full-workspace serial follow-up round.`,
                    ]
                  : []),
                'Run fast targeted repro commands (single test / filtered case) while iterating.',
                ...(ctx.spec.target.commands.lint
                  ? [
                      `Before finishing, you MUST run workspace lint (\`${ctx.spec.target.commands.lint}\`) and ensure build/lint/tests pass cleanly so your patch is not rejected during merge.`,
                    ]
                  : []),
              ];

              const extraSections: Record<string, string> = {
                'Stage 4 Parallel Wave Repair Contract': contractLines.join('\n'),
                'Stage 4 Parallel Wave Assignment': [
                  `You are worker ${idx + 1}/${totalWorkers} in a parallel Stage 4 convergence wave.`,
                  'Focus strictly on fixing your assigned failure cluster; do not modify sibling-owned crates or unrelated files so your patch merges cleanly via 3-way Git merge.',
                  'Do NOT emit `apiChangeRequest`.',
                  '',
                  cluster.summary,
                ].join('\n'),
                'Full Untruncated Verification Log & Failure Map': [
                  `- Grouped failure summary: \`${input.failureSummaryPath}\` (structured JSON: \`${input.failureManifestPath}\`)`,
                  `- Full untruncated verification/oracle log: \`${input.diagLogPath}\``,
                ].join('\n'),
              };

              if (sourceContextSection) extraSections['Upstream Source Context'] = sourceContextSection;

              const prompt = await ctx.promptAssembler.assemble({
                role: 'resolver',
                ...(workspaceUnit ? { unit: workspaceUnit } : {}),
                taskContext: { extraSections },
                diagnosticPack: {
                  attempt,
                  reason: `Stage 4 parallel wave worker ${idx + 1}/${totalWorkers} (cluster ${cluster.label}, ${roundLabel})`,
                  commandOutput: input.pack.commandOutput ?? input.pack.summary,
                  findings: promptFindings.map((f) => ({
                    id: f.id,
                    severity: f.severity,
                    category: f.category,
                    message: f.message,
                    ...(f.filePath ? { filePath: f.filePath } : {}),
                    ...(f.line !== undefined ? { line: f.line } : {}),
                    ...(f.repairPaths && f.repairPaths.length > 0 ? { repairPaths: [...f.repairPaths] } : {}),
                    ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
                  })),
                },
              });

              ctx.progress.notify();
              const resolved = await launchStageAgent(ctx, {
                role: 'resolver',
                stage: 4,
                generation,
                prompt,
                workspace: lease,
                readOnlyDirs: [input.roundDiagDir],
                attempt,
              });

              const invocationId = resolved.invocation.id;
              const model = resolved.model.model;
              const durationMs = resolved.invocation.durationMs;
              const costUsd = resolved.invocation.costUsd;
              const summary = summarizeWorkerText(resolved.output?.summary);
              const baseMeta = { invocationId, model, durationMs, costUsd, ...(summary ? { summary } : {}) };

              if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
                setSpanResult({
                  status: 'cancelled',
                  meta: { ...baseMeta, workerStatus: 'cancelled', error: resolved.error },
                });
                return { cluster, status: 'cancelled', error: resolved.error, invocationId, model, durationMs, costUsd };
              }
              const canPreservePartial =
                !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
              if (!resolved.ok && !canPreservePartial) {
                ctx.logger.warn(
                  `Stage 4 wave round ${attempt} worker ${idx + 1}/${totalWorkers} (${cluster.label}) failed: ${resolved.error}`,
                );
                setSpanResult({
                  status: 'failed',
                  meta: { ...baseMeta, workerStatus: 'failed', error: resolved.error },
                });
                return { cluster, status: 'failed', error: resolved.error, invocationId, model, durationMs, costUsd };
              }

              const blockedValidation = validateOwnershipBlockedFindings({
                output: resolved.output,
                cluster,
                clusterFindings,
                boundaries,
              });
              if (blockedValidation.rejectedReasons.length > 0) {
                ctx.logger.warn(
                  `Stage 4 wave round ${attempt} cluster ${cluster.label} ignored ${blockedValidation.rejectedReasons.length} invalid ownership blockedFindings entry/entries: ${blockedValidation.rejectedReasons.join('; ')}`,
                );
              }
              const ownershipBlockedFindings = blockedValidation.accepted;
              const blockedMeta =
                ownershipBlockedFindings.length > 0
                  ? {
                      ownershipBlockedCount: ownershipBlockedFindings.length,
                      ownershipBlockedFindingIds: ownershipBlockedFindings.map((b) => b.findingId),
                    }
                  : {};

              const snap = await snapshotRepairCandidate(ctx, verifiedTree, lease, {
                expectedPaths: boundaries.ownedPaths,
                findings: promptFindings,
              });
              const candidateTreeOid = snap.treeOid;
              if (candidateTreeOid === verifiedTree) {
                setSpanResult({ status: 'ok', meta: { ...baseMeta, ...blockedMeta, workerStatus: 'no-edits' } });
                return {
                  cluster,
                  status: 'no-edits',
                  invocationId,
                  model,
                  durationMs,
                  costUsd,
                  ...(ownershipBlockedFindings.length > 0 ? { ownershipBlockedFindings } : {}),
                  ...(summary ? { summary } : {}),
                };
              }
              setSpanResult({ status: 'ok', meta: { ...baseMeta, ...blockedMeta, workerStatus: 'candidate' } });
              return {
                cluster,
                status: 'candidate',
                candidateTreeOid,
                assignedFindings: promptFindings,
                invocationId,
                model,
                durationMs,
                costUsd,
                ...(ownershipBlockedFindings.length > 0 ? { ownershipBlockedFindings } : {}),
                ...(summary ? { summary } : {}),
              };
            } finally {
              await lease.release();
            }
          },
        );
        completedByIndex.set(cluster.clusterIndex, outcome);
        drainReadyOutcomes();
        return outcome;
      } finally {
        ctx.progress.notify();
      }
    }),
  );

  await mergeChain;

  const firstRejected = settledOutcomes.find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
  );
  const workerOutcomes: WaveWorkerOutcome[] = firstRejected
    ? []
    : settledOutcomes.map((outcome) => (outcome as PromiseFulfilledResult<WaveWorkerOutcome>).value);
  const cancelled = workerOutcomes.find((o) => o.status === 'cancelled');

  const finalError =
    firstRejected?.reason
    ?? (cancelled
      ? new Error(`Stage 4 parallel wave cancelled on attempt ${attempt}: ${cancelled.error}`)
      : undefined)
    ?? mergeError
    ?? (ctx.signal?.aborted ? new Error('Stage 4 parallel wave cancelled') : undefined);

  const orderedOutcomes = [...outcomeByCluster.values()].sort((a, b) => a.clusterIndex - b.clusterIndex);
  const ownershipBlockedFindings = mergeOwnershipBlockedFindings(
    orderedOutcomes.map((o) => o.ownershipBlockedFindings),
  );

  try {
    const waveCacheDir = checkLease?.cacheDir;
    const waveCacheSeed = ctx.languagePack.cacheSeed;
    if (!finalError && lastCheckLeasePromoted && waveCacheDir && waveCacheSeed) {
      await bestEffortCleanup(
        'promote Stage 4 wave cache seed',
        () => ctx.worktreePool.promoteSeed(waveCacheDir, input.stage4CacheKey, waveCacheSeed),
        ctx.logger,
      );
    }
  } finally {
    if (checkLease) await checkLease.release();
    if (!finalError) ensureMergeSpanStarted();
    if (mergeSpanId && ctx.endSpan) {
      const blockedCountMeta =
        ownershipBlockedFindings.length > 0
          ? { ownershipBlockedCount: ownershipBlockedFindings.length }
          : {};
      if (finalError) {
        const isCancelled =
          Boolean(ctx.signal?.aborted)
          || (finalError instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(finalError.message));
        ctx.endSpan(mergeSpanId, isCancelled ? 'cancelled' : 'failed', {
          promotedCount,
          skippedCount,
          noEditCount,
          failedCount,
          candidateCount,
          ...blockedCountMeta,
          outcomes: orderedOutcomes,
          error: finalError instanceof Error ? finalError.message : String(finalError),
        });
      } else {
        ctx.endSpan(mergeSpanId, 'ok', {
          promotedCount,
          skippedCount,
          noEditCount,
          failedCount,
          candidateCount,
          ...blockedCountMeta,
          outcomes: orderedOutcomes,
        });
      }
    }
    ctx.progress.notify();
  }

  if (finalError) throw finalError;

  const blockedSuffix =
    ownershipBlockedFindings.length > 0
      ? `, ${ownershipBlockedFindings.length} ownership-blocked`
      : '';
  ctx.logger.info(
    `Stage 4 ${roundLabel} parallel wave: ${promotedCount}/${candidateCount} cluster(s) merged cleanly (${skippedCount} conflicted/regressed, ${noEditCount} zero-edit, ${failedCount} failed${blockedSuffix})`,
  );

  return {
    mergedCommit,
    mergedTree,
    promotedCount,
    skippedCount,
    noEditCount,
    failedCount,
    candidateCount,
    ownershipBlockedFindings,
    outcomes: orderedOutcomes,
  };
}
