/**
 * Stage 4: Functional & Oracle Convergence (`safe/oracle`).
 *
 * Decomposed into real checkpointed Cadre steps (`aamf-migration/stage4`) with
 * explicit serializable `Stage4FlowState` stored in Cadre checkpoint metadata:
 *   1. `stage4-materialize-assets`: materialize missing `deliverable` assets.
 *   2. `stage4-resume-active-batch`: drain any interrupted flat remediation batch.
 *   3. `stage4-convergence-loop`: discrete `stage4-verify`, `stage4-cold-certify`,
 *      and `stage4-remediate` steps (serial resolver, disjoint parallel wave, or
 *      `$0` connected-component parallel CoW remediation batch).
 *   4. `stage4-record-safe-oracle`: clear transient state and record `safe/oracle`.
 *
 * Also exports `runFullVerification`, `runVerificationInLease`,
 * `hasColdCertificationOnTree`, `recordStageGates`, and `rollbackIntegrationToTree`
 * for Stage 5 reuse.
 *
 * @module pipeline/stage4
 */

import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  defineFlow,
  loop,
  step,
  type FlowExecutionContext,
} from '@cadre-dev/framework/flow';
import {
  Stage4FlowStateSchema,
  type CompilationUnitSpec,
  type GateFinding,
  type GateResult,
  type Stage4FlowState,
  type Stage4OwnershipBlockedFinding,
  type Stage4PendingSerialHandoff,
  type UnitCertificate,
} from '../spec/contracts.js';
import { resolveSourceAssetRole } from '../spec/schema.js';
import { ensureDir } from '../util/fs.js';
import {
  buildDiagnosticPack,
  computeFindingId,
  normalizeDiagnosticMessage,
} from '../verification/index.js';
import { LedgerCheckpointAdapter } from './checkpoint-adapter.js';
import {
  countPriorStageRounds,
  evaluateFailureSignatureProgress,
  flushStageCheckpointMetadata,
  hydrateStageFlowState,
  isOracleGateName,
  prepareStageCheckpointForResume,
  resolveConvergenceCacheKey,
  runCadreFlowUnwrapped,
  runFullVerification,
  type FullVerifyOutcome,
} from './convergence-helpers.js';
import { checkManifestPolicy, snapshotWithManifestAwareLockfiles } from './convergence-policy.js';
import {
  buildDeterministicRemediationBatch,
  buildSourceContextSection,
  executeRemediationBatch,
} from './remediation-batch.js';
import {
  areDeterministicGatesPassing,
  buildStage4FailureManifestJson,
  extractStage4FailureItems,
  formatFullStage4Diagnostics,
  formatStage4FailureSummaryMarkdown,
  mergeOwnershipBlockedFindings,
  partitionStage4FailureClusters,
  runStage4ParallelWave,
} from './stage4-waves.js';
import {
  authoredDeltaFromDiffs,
  buildStage4WorkspaceUnitPrefix,
  materializeDeclaredAssets,
  runWithSpan,
  type PipelineContext,
  type Stage4Output,
} from './types.js';

export { normalizeStage4DiagnosticText } from './stage4-waves.js';
export {
  computeStage4FailureSignature,
  hasColdCertificationOnTree,
  recordStageGates,
  resolveConvergenceCacheKey,
  rollbackIntegrationToTree,
  runFullVerification,
  runVerificationInLease,
  type FullVerifyOutcome,
  type Stage4FailureSignature,
} from './convergence-helpers.js';

export const STAGE4_FLOW_ID = 'aamf-migration/stage4';
export const STAGE4_STATE_METADATA_KEY = 'stage4State';

const MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS = 2;
const MAX_STAGE4_SAME_FAILURE_WITH_EDITS = 4;
const STAGE4_ACTION_SPAN_KINDS = new Set(['stage4-resolver', 'stage4-wave', 'stage4-merge-resolve']);

export interface ReconcileStage4PendingHandoffResult {
  /** Blocked findings whose gate was evaluated and still reports them as failing. */
  readonly activeInCurrentRound: readonly Stage4OwnershipBlockedFinding[];
  /** Blocked findings whose gate was not evaluated in this round (retained durably). */
  readonly deferredUntilGateRuns: readonly Stage4OwnershipBlockedFinding[];
  /** Blocked findings empirically cleared by verification in this round. */
  readonly cleared: readonly Stage4OwnershipBlockedFinding[];
}

/**
 * Reconcile a persisted Stage 4 ownership-blocked handoff against live
 * verification results so ONLY verification — never a worker's self-reported
 * resolution — clears pending cross-boundary repairs.
 */
export function reconcileStage4PendingHandoff(
  handoff: Stage4PendingSerialHandoff,
  roundResults: readonly GateResult[],
  units?: readonly CompilationUnitSpec[],
): ReconcileStage4PendingHandoffResult {
  const evaluatedGateNames = new Set(roundResults.map((r) => r.gateName));
  const failedGatesByName = new Map(
    roundResults.filter((r) => !r.passed).map((r) => [r.gateName, r]),
  );

  const activeFindingIdsByGate = new Map<string, Set<string>>();
  const activeSubjectsByGate = new Map<string, Set<string>>();
  const allActiveFindingIds = new Set<string>();
  const allActiveSubjects = new Set<string>();

  const addGateId = (gateName: string, id: string): void => {
    let set = activeFindingIdsByGate.get(gateName);
    if (!set) {
      set = new Set<string>();
      activeFindingIdsByGate.set(gateName, set);
    }
    set.add(id);
    allActiveFindingIds.add(id);
  };
  const addGateSubject = (gateName: string, subject: string): void => {
    let set = activeSubjectsByGate.get(gateName);
    if (!set) {
      set = new Set<string>();
      activeSubjectsByGate.set(gateName, set);
    }
    set.add(subject);
    allActiveSubjects.add(subject);
  };

  for (const gate of failedGatesByName.values()) {
    if (gate.findings.length === 0) {
      addGateId(gate.gateName, `${gate.gateName}:fallback`);
    }
    for (const f of gate.findings) {
      addGateId(gate.gateName, f.id);
      addGateId(
        gate.gateName,
        computeFindingId(
          gate.gateName,
          f.category,
          f.filePath,
          normalizeDiagnosticMessage(f.message),
        ),
      );
    }
  }

  for (const item of extractStage4FailureItems(roundResults, units)) {
    addGateSubject(item.gateName, item.subject);
    if (item.findingId) addGateId(item.gateName, item.findingId);
    if (item.diagnosticFindingId) addGateId(item.gateName, item.diagnosticFindingId);
  }

  const activeInCurrentRound: Stage4OwnershipBlockedFinding[] = [];
  const deferredUntilGateRuns: Stage4OwnershipBlockedFinding[] = [];
  const cleared: Stage4OwnershipBlockedFinding[] = [];

  for (const b of handoff.blockedFindings) {
    if (b.gateName && !evaluatedGateNames.has(b.gateName)) {
      deferredUntilGateRuns.push(b);
      continue;
    }
    if (b.gateName && !failedGatesByName.has(b.gateName)) {
      cleared.push(b);
      continue;
    }

    const failedGate = b.gateName ? failedGatesByName.get(b.gateName) : undefined;
    const gateIds = b.gateName ? activeFindingIdsByGate.get(b.gateName) : allActiveFindingIds;
    const gateSubjects = b.gateName ? activeSubjectsByGate.get(b.gateName) : allActiveSubjects;

    const idMatch = Boolean(
      gateIds?.has(b.findingId)
      || (b.rawFindingId !== undefined && gateIds?.has(b.rawFindingId)),
    );
    const subjectMatch =
      b.rawFindingId === undefined
      && b.subject !== undefined
      && Boolean(gateSubjects?.has(b.subject));
    const coarseGateMatch = Boolean(
      failedGate
      && failedGate.findings.length === 0
      && (gateSubjects?.size ?? 0) === 0,
    );

    if (idMatch || subjectMatch || coarseGateMatch) {
      activeInCurrentRound.push(b);
    } else {
      cleared.push(b);
    }
  }

  return { activeInCurrentRound, deferredUntilGateRuns, cleared };
}

function formatPendingOwnershipHandoffSection(
  sourceRound: number,
  blockedFindings: readonly Stage4OwnershipBlockedFinding[],
): string {
  const lines: string[] = [
    `A prior parallel convergence wave (round ${sourceRound}) deferred ${blockedFindings.length} ownership-blocked finding(s) that required edits outside their assigned cluster boundaries.`,
    'You now have **full-workspace write access** on the latest merged tree (preserving sibling workers\' promoted edits). Apply the cross-boundary fixes directly in the required paths below:',
  ];
  for (const b of blockedFindings) {
    const loc = b.subject ? ` (${b.subject})` : '';
    const note = b.note ? ` — ${b.note}` : '';
    lines.push(
      `- \`${b.findingId}\`${loc} [from cluster \`${b.clusterLabel}\`]: edit ${b.requiredPaths.map((p) => `\`${p}\``).join(', ')}${note}`,
    );
  }
  return lines.join('\n');
}

function collectOracleRemediationFindings(
  failedOracleGates: readonly GateResult[],
  units: readonly CompilationUnitSpec[] | undefined,
): GateFinding[] {
  const items = extractStage4FailureItems(failedOracleGates, units);
  const rawFindings = failedOracleGates.flatMap((g) => g.findings);
  const unitPathById = new Map((units ?? []).map((u) => [u.id, u.targetPath]));
  if (items.length > rawFindings.length) {
    return items.map((item) => {
      const unitRepairPaths = (item.targetUnits ?? (item.targetUnit ? [item.targetUnit] : []))
        .map((uid) => unitPathById.get(uid))
        .filter((p): p is string => Boolean(p));
      const derivedRepairPaths =
        item.repairPaths && item.repairPaths.length > 0
          ? [...item.repairPaths]
          : unitRepairPaths;
      return {
        id: item.findingId ?? `oracle:${item.subject}`,
        severity: 'critical' as const,
        category: 'oracle-failure',
        ...(item.filePath ? { filePath: item.filePath } : {}),
        ...(derivedRepairPaths.length > 0 ? { repairPaths: derivedRepairPaths } : {}),
        message: `${item.subject}: ${item.reason}`,
      };
    });
  }
  if (rawFindings.length > 0) return [...rawFindings];
  return failedOracleGates.map((g) => ({
    id: `${g.gateName}:failed`,
    severity: 'critical' as const,
    category: 'oracle-failure',
    message: `Oracle gate ${g.gateName} failed`,
  }));
}

/**
 * Execute Stage 4: Functional & Oracle Convergence (`safe/oracle`).
 */
export async function runStage4(ctx: PipelineContext): Promise<Stage4Output> {
  return runWithSpan(
    ctx,
    { stage: 4, kind: 'stage', label: 'Stage 4: Functional & Oracle Convergence' },
    (stageSpanId) => runStage4Impl(ctx, stageSpanId),
  );
}

function createDefaultStage4FlowState(): Stage4FlowState {
  return Stage4FlowStateSchema.parse({});
}

async function runStage4Impl(ctx: PipelineContext, stageSpanId: string): Promise<Stage4Output> {
  ctx.progress.setStage(4, 'Stage 4: Functional & Oracle Convergence');
  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
  ctx.logger.info('Starting Stage 4: Functional & Oracle Convergence (safe/oracle)');

  const scopeLabel = 'oracle';
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxAttempts = ctx.spec.verification.maxConvergenceRounds;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const stage4DiagRoot = join(ctx.stateDir, 'stage4-diagnostics', randomUUID().slice(0, 8));

  const priorRounds = countPriorStageRounds({
    ctx,
    stage: 4,
    generation,
    scopeLabel,
    excludeSpanId: stageSpanId,
    roundSpanKind: 'stage4-round',
    actionSpanKinds: STAGE4_ACTION_SPAN_KINDS,
  });
  if (priorRounds > 0) {
    ctx.logger.info(
      `Stage 4 resuming after ${priorRounds} prior round(s); per-invocation budget is ${maxAttempts} round(s)`,
    );
  }

  let pendingSerialHandoff: Stage4PendingSerialHandoff | undefined =
    ctx.ledger.loadStage4PendingHandoff(generation, scopeLabel);
  if (pendingSerialHandoff) {
    ctx.logger.info(
      `Stage 4 (${scopeLabel}): restored ${pendingSerialHandoff.blockedFindings.length} pending ownership-blocked finding(s) from round ${pendingSerialHandoff.sourceRound}`,
    );
  }

  let flowState: Stage4FlowState = prepareStageCheckpointForResume({
    ctx,
    generation,
    flowId: STAGE4_FLOW_ID,
    metadataKey: STAGE4_STATE_METADATA_KEY,
    schema: Stage4FlowStateSchema,
    createDefault: createDefaultStage4FlowState,
    stageLabel: 'Stage 4',
    keepCompletedId: (id) => id.endsWith('/stage4-materialize-assets'),
  });
  let lastVerifyOutcome: FullVerifyOutcome | undefined;
  let sessionAttempt = 0;
  let activeRoundSpanId: string | undefined;
  let activeGlobalRound = priorRounds;
  let activeRoundLabel = `round ${priorRounds}/${maxAttempts}`;
  let stage4Output: Stage4Output | undefined;

  const hydrateState = (raw: unknown): Stage4FlowState =>
    hydrateStageFlowState(
      Stage4FlowStateSchema,
      raw,
      createDefaultStage4FlowState,
      'Stage 4',
      (m) => ctx.logger.warn(m),
    );

  const checkpointState = (execCtx: FlowExecutionContext<PipelineContext>): void => {
    flowState = Stage4FlowStateSchema.parse(flowState);
    execCtx.setCheckpointMetadata(STAGE4_STATE_METADATA_KEY, flowState);
  };

  const persistBatchMidStep = (
    execCtx: FlowExecutionContext<PipelineContext>,
    updatedBatch: Stage4FlowState['activeBatch'],
  ): void => {
    flowState = Stage4FlowStateSchema.parse({
      ...flowState,
      ...(updatedBatch ? { activeBatch: updatedBatch } : { activeBatch: undefined }),
    });
    flushStageCheckpointMetadata({
      ctx,
      generation,
      flowId: STAGE4_FLOW_ID,
      metadataKey: STAGE4_STATE_METADATA_KEY,
      state: flowState,
      execCtx,
    });
  };

  const stage4Flow = defineFlow<PipelineContext>(
    STAGE4_FLOW_ID,
    [
      // Step 1: Materialize missing declared deliverable assets (checkpointed)
      step<PipelineContext>({
        id: 'stage4-materialize-assets',
        name: 'Stage 4: Materialize Deliverable Assets',
        run: async (execCtx) => {
          const targetAssets = ctx.spec.source.assets.filter(
            (a) => resolveSourceAssetRole(a) === 'deliverable' && Boolean(a.targetPath),
          );
          if (targetAssets.length === 0) {
            checkpointState(execCtx);
            return { materialized: 0 };
          }
          const activeCommit = await ctx.gitRepo.getTipCommit();
          const activeTree = await ctx.gitRepo.getCommitTree(activeCommit);
          const existingEntries = await ctx.gitRepo.readTreeEntries(activeTree);
          const hasMissingAsset = targetAssets.some((a) => {
            const norm = a.targetPath!.replaceAll('\\', '/').replace(/^\.\//, '');
            return !existingEntries.has(norm);
          });
          if (!hasMissingAsset) {
            checkpointState(execCtx);
            return { materialized: 0 };
          }
          const assetLease = await ctx.worktreePool.acquire(activeCommit, {
            leaseId: `stage4-assets-${randomUUID().slice(0, 8)}`,
          });
          try {
            const copied = await materializeDeclaredAssets(
              ctx.spec.source.path,
              targetAssets,
              assetLease.path,
              ctx.logger,
            );
            if (copied.length > 0) {
              const nextTree = await ctx.gitRepo.writeTreeFromDir(assetLease.path, ctx.excludeMatcher);
              if (nextTree !== activeTree) {
                const diffs = await ctx.gitRepo.diffTrees(activeTree, nextTree);
                await ctx.gitRepo.promote(ctx.ledger, {
                  generation,
                  planHash: runPlanHash,
                  kind: 'stage',
                  expectedParentCommit: activeCommit,
                  resultTreeOid: nextTree,
                  authoredDelta: authoredDeltaFromDiffs(diffs),
                  subject: 'aamf: materialize declared source assets',
                });
                ctx.logger.info(
                  `Stage 4 materialized ${copied.length} missing declared source asset(s): ${copied.join(', ')}`,
                );
              }
            }
            checkpointState(execCtx);
            return { materialized: copied.length };
          } finally {
            await assetLease.release();
          }
        },
      }),

      // Step 2: Drain any interrupted flat remediation batch matching current tip
      step<PipelineContext>({
        id: 'stage4-resume-active-batch',
        name: 'Stage 4: Resume Active Remediation Batch',
        dependsOn: ['stage4-materialize-assets'],
        run: async (execCtx) => {
          flowState = hydrateState(
            execCtx.getCheckpointMetadata(STAGE4_STATE_METADATA_KEY) ?? flowState,
          );
          if (sessionAttempt === 0) {
            flowState = {
              ...flowState,
              previousFailureSig: undefined,
              consecutiveSameFailureWithEdits: 0,
              consecutiveZeroEditRounds: 0,
              converged: false,
            };
          }
          const activeBatch = flowState.activeBatch;
          if (!activeBatch || !activeBatch.packages.some((p) => p.status === 'pending')) {
            if (activeBatch) {
              flowState = { ...flowState, activeBatch: undefined };
              checkpointState(execCtx);
            }
            return { resumed: false };
          }
          const activeCommit = await ctx.gitRepo.getTipCommit();
          const activeTree = await ctx.gitRepo.getCommitTree(activeCommit);
          if (
            activeBatch.lastPromotedCommit === activeCommit
            && activeBatch.lastPromotedTree === activeTree
          ) {
            const pendingCount = activeBatch.packages.filter((p) => p.status === 'pending').length;
            ctx.logger.info(
              `Stage 4 (${scopeLabel}): resuming active oracle remediation batch ${activeBatch.batchId} (${pendingCount} pending item(s) on tree ${activeTree.slice(0, 12)})`,
            );
            const resumedFindingsById = new Map<string, GateFinding>(
              (activeBatch.findings ?? []).map((f) => [f.id, f]),
            );
            await executeRemediationBatch({
              ctx,
              stage: 4,
              kind: 'oracle',
              scopeLabel,
              globalRound: activeBatch.sourceRound,
              batch: activeBatch,
              blockingFindingsById: resumedFindingsById,
              findingHistory: flowState.findingHistory,
              cacheKey,
              onPersist: (updatedBatch) => persistBatchMidStep(execCtx, updatedBatch),
              parentSpanId: stageSpanId,
            });
            flowState = { ...flowState, activeBatch: undefined };
            checkpointState(execCtx);
            return { resumed: true };
          }
          ctx.logger.warn(
            `Stage 4 (${scopeLabel}): discarding stale active oracle batch ${activeBatch.batchId} (expected ${activeBatch.lastPromotedCommit.slice(0, 12)}/${activeBatch.lastPromotedTree.slice(0, 12)}, current tip is ${activeCommit.slice(0, 12)}/${activeTree.slice(0, 12)})`,
          );
          flowState = { ...flowState, activeBatch: undefined };
          checkpointState(execCtx);
          return { resumed: false };
        },
      }),

      // Step 3: Checkpointed Cadre convergence loop with discrete verify / cold-certify / remediate steps
      loop<PipelineContext>({
        id: 'stage4-convergence-loop',
        name: 'Stage 4: Oracle Convergence Loop',
        dependsOn: ['stage4-resume-active-batch'],
        maxIterations: maxAttempts,
        until: () => flowState.converged,
        do: [
          step<PipelineContext>({
            id: 'stage4-verify',
            name: 'Stage 4: Verify Workspace & Oracle',
            run: async (execCtx) => {
              flowState = hydrateState(
                execCtx.getCheckpointMetadata(STAGE4_STATE_METADATA_KEY) ?? flowState,
              );
              sessionAttempt += 1;
              activeGlobalRound = priorRounds + sessionAttempt;
              activeRoundLabel =
                priorRounds > 0
                  ? `round ${activeGlobalRound} (session ${sessionAttempt}/${maxAttempts})`
                  : `round ${activeGlobalRound}/${maxAttempts}`;
              activeRoundSpanId = ctx.startSpan?.({
                stage: 4,
                kind: 'stage4-round',
                parentSpanId: stageSpanId,
                label: `Stage 4 ${activeRoundLabel}`,
                meta: { round: activeGlobalRound, attempt: activeGlobalRound, sessionAttempt, maxAttempts },
              });

              const activeCommit = await ctx.gitRepo.getTipCommit();
              const activeTree = await ctx.gitRepo.getCommitTree(activeCommit);
              const useWarmVerify = sessionAttempt > 1 && hasCacheSeed;

              const treeChanged = flowState.lastVerifiedTree !== activeTree;
              if (!lastVerifyOutcome || treeChanged) {
                lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
                  stage: 4,
                  warmCache: useWarmVerify,
                  ...(activeRoundSpanId ? { parentSpanId: activeRoundSpanId } : {}),
                });
                flowState = {
                  ...flowState,
                  lastVerifiedTree: activeTree,
                  ...( !useWarmVerify && lastVerifyOutcome.passed
                    ? {
                        lastColdCertifiedTree: activeTree,
                        operatorOraclePassed: lastVerifyOutcome.operatorOraclePassed,
                        synthesizedOracleVerified: lastVerifyOutcome.synthesizedOracleVerified,
                      }
                    : {}),
                };
                await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
                if (ctx.signal?.aborted) {
                  throw new Error(`Stage 4 verification (${scopeLabel}) cancelled (${activeRoundLabel})`);
                }
              }

              if (!lastVerifyOutcome.passed && (treeChanged || !flowState.previousFailureSig)) {
                const sigEval = evaluateFailureSignatureProgress({
                  results: lastVerifyOutcome.results,
                  previousFailureSig: flowState.previousFailureSig,
                  consecutiveSameFailureWithEdits: flowState.consecutiveSameFailureWithEdits,
                  maxSameFailureWithEdits: MAX_STAGE4_SAME_FAILURE_WITH_EDITS,
                  stage: 4,
                  scopeLabel,
                  roundLabel: activeRoundLabel,
                  stallPrefix: 'Stage 4 convergence stalled',
                  logger: ctx.logger,
                });
                flowState = {
                  ...flowState,
                  consecutiveSameFailureWithEdits: sigEval.consecutiveSameFailureWithEdits,
                  previousFailureSig: sigEval.currentSig,
                };
                if (sigEval.stallError) {
                  checkpointState(execCtx);
                  throw new Error(sigEval.stallError);
                }
              }

              checkpointState(execCtx);
              return { passed: lastVerifyOutcome.passed, treeOid: activeTree };
            },
          }),

          step<PipelineContext>({
            id: 'stage4-cold-certify',
            name: 'Stage 4: Mandatory Cold Certification',
            dependsOn: ['stage4-verify'],
            run: async (execCtx) => {
              if (!lastVerifyOutcome?.passed) {
                return { converged: false };
              }
              const activeCommit = await ctx.gitRepo.getTipCommit();
              const activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

              if (hasCacheSeed && flowState.lastColdCertifiedTree !== activeTree) {
                ctx.logger.info(
                  `Stage 4 ${activeRoundLabel} warm verification (${scopeLabel}) passed; running mandatory cold-cache certification`,
                );
                lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
                  stage: 4,
                  warmCache: false,
                  ...(activeRoundSpanId ? { parentSpanId: activeRoundSpanId } : {}),
                });
                await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

                if (ctx.signal?.aborted) {
                  throw new Error(
                    `Stage 4 cold-cache verification (${scopeLabel}) cancelled (${activeRoundLabel})`,
                  );
                }
                if (!lastVerifyOutcome.passed) {
                  ctx.logger.warn(
                    `Stage 4 cold-cache certification (${scopeLabel}) failed after warm pass (${activeRoundLabel}); continuing convergence loop`,
                  );
                  checkpointState(execCtx);
                  return { converged: false };
                }
              }

              flowState = {
                ...flowState,
                lastColdCertifiedTree: activeTree,
                operatorOraclePassed: lastVerifyOutcome.operatorOraclePassed,
                synthesizedOracleVerified: lastVerifyOutcome.synthesizedOracleVerified,
                converged: true,
              };
              checkpointState(execCtx);
              if (activeRoundSpanId) {
                ctx.endSpan?.(activeRoundSpanId, 'ok');
                activeRoundSpanId = undefined;
              }
              return { converged: true };
            },
          }),

          step<PipelineContext>({
            id: 'stage4-remediate',
            name: 'Stage 4: Remediate Verification / Oracle Failures',
            dependsOn: ['stage4-cold-certify'],
            run: async (execCtx) => {
              if (flowState.converged) {
                return { skipped: true };
              }

              const roundSpanId = activeRoundSpanId;
              const globalRound = activeGlobalRound;
              const roundLabel = activeRoundLabel;

              try {
                let activeCommit = await ctx.gitRepo.getTipCommit();
                let activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

                // If resumed mid-remediation with an activeBatch, drain it first.
                if (flowState.activeBatch && flowState.activeBatch.packages.some((p) => p.status === 'pending')) {
                  if (
                    flowState.activeBatch.lastPromotedCommit === activeCommit
                    && flowState.activeBatch.lastPromotedTree === activeTree
                  ) {
                    const resumedFindingsById = new Map<string, GateFinding>(
                      (flowState.activeBatch.findings ?? []).map((f) => [f.id, f]),
                    );
                    await executeRemediationBatch({
                      ctx,
                      stage: 4,
                      kind: 'oracle',
                      scopeLabel,
                      globalRound: flowState.activeBatch.sourceRound,
                      batch: flowState.activeBatch,
                      blockingFindingsById: resumedFindingsById,
                      findingHistory: flowState.findingHistory,
                      cacheKey,
                      onPersist: (updatedBatch) => persistBatchMidStep(execCtx, updatedBatch),
                      ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
                    });
                    flowState = { ...flowState, activeBatch: undefined };
                    checkpointState(execCtx);
                    return { drained: true };
                  }
                  flowState = { ...flowState, activeBatch: undefined };
                }

                // Re-verify if process resumed directly into stage4-remediate without in-memory lastVerifyOutcome
                if (!lastVerifyOutcome || flowState.lastVerifiedTree !== activeTree) {
                  lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
                    stage: 4,
                    warmCache: hasCacheSeed,
                    ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
                  });
                  flowState = { ...flowState, lastVerifiedTree: activeTree };
                  if (lastVerifyOutcome.passed) {
                    checkpointState(execCtx);
                    return { passedOnRecheck: true };
                  }
                }

                const roundResults = lastVerifyOutcome.results;
                const pack = buildDiagnosticPack(roundResults);
                if (sessionAttempt >= maxAttempts) {
                  throw new Error(
                    priorRounds > 0
                      ? `Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s) (${roundLabel}): ${pack.summary}`
                      : `Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s): ${pack.summary}`,
                  );
                }

                const roundDiagDir = join(stage4DiagRoot, `round-${globalRound}`);
                await ensureDir(roundDiagDir);
                const diagLogPath = join(roundDiagDir, 'verification-output.log');
                const failureSummaryPath = join(roundDiagDir, 'failure-summary.md');
                const failureManifestPath = join(roundDiagDir, 'failure-clusters.json');

                const effectiveWaveWidth = Math.min(
                  ctx.spec.verification.stage4ParallelWidth,
                  ctx.spec.agents.concurrency,
                );
                const deterministicGatesPassed = areDeterministicGatesPassing(roundResults);
                const failedOracleGates = roundResults.filter(
                  (r) =>
                    !r.passed
                    && (r.evidence?.['gateKind'] === 'oracle'
                      || (r.evidence?.['gateKind'] === undefined && isOracleGateName(r.gateName))),
                );
                const failurePartition = partitionStage4FailureClusters({
                  results: roundResults,
                  maxClusters: effectiveWaveWidth,
                  units: ctx.frozenPlan?.units,
                });

                await Promise.all([
                  writeFile(diagLogPath, formatFullStage4Diagnostics(roundResults), 'utf-8'),
                  writeFile(
                    failureSummaryPath,
                    formatStage4FailureSummaryMarkdown(failurePartition, roundResults),
                    'utf-8',
                  ),
                  writeFile(
                    failureManifestPath,
                    `${JSON.stringify(buildStage4FailureManifestJson(failurePartition, roundResults), null, 2)}\n`,
                    'utf-8',
                  ),
                ]);

                let activeBlockedFindings: readonly Stage4OwnershipBlockedFinding[] = [];
                let pendingHandoffSourceRound: number | undefined;
                if (pendingSerialHandoff) {
                  const reconciled = reconcileStage4PendingHandoff(
                    pendingSerialHandoff,
                    roundResults,
                    ctx.frozenPlan?.units,
                  );
                  activeBlockedFindings = reconciled.activeInCurrentRound;
                  pendingHandoffSourceRound = pendingSerialHandoff.sourceRound;
                  const remaining = [
                    ...reconciled.activeInCurrentRound,
                    ...reconciled.deferredUntilGateRuns,
                  ];
                  if (remaining.length === 0) {
                    ctx.logger.info(
                      `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared all ${reconciled.cleared.length} pending ownership-blocked finding(s); clearing serial handoff`,
                    );
                    ctx.ledger.clearStage4PendingHandoff(generation, scopeLabel);
                    pendingSerialHandoff = undefined;
                  } else if (reconciled.cleared.length > 0) {
                    ctx.logger.info(
                      `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared ${reconciled.cleared.length} pending ownership-blocked finding(s); ${remaining.length} remain pending`,
                    );
                    pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(generation, {
                      scopeLabel,
                      sourceRound: pendingSerialHandoff.sourceRound,
                      baseTreeOid: activeTree,
                      blockedFindings: remaining,
                    });
                  }
                }

                const hasActiveOwnershipHandoff = activeBlockedFindings.length > 0;
                const ownershipHandoffSection = hasActiveOwnershipHandoff
                  ? formatPendingOwnershipHandoffSection(
                      pendingHandoffSourceRound ?? globalRound,
                      activeBlockedFindings,
                    )
                  : undefined;

                // Branch A: Deterministic gates (build/lint/test) failed -> direct full-workspace serial resolver
                if (!deterministicGatesPassed) {
                  flowState = { ...flowState, forceSerialNextRound: false };
                  ctx.logger.warn(
                    `Stage 4 deterministic gates (${scopeLabel}) failed (${roundLabel}); invoking full-workspace serial resolver`,
                  );
                  const fullPack =
                    pack.truncatedFindings > 0
                      ? buildDiagnosticPack(roundResults, { maxFindings: Number.MAX_SAFE_INTEGER })
                      : pack;

                  await runWithSpan(
                    ctx,
                    {
                      stage: 4,
                      kind: 'stage4-resolver',
                      ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
                      label: `Stage 4 resolver round ${globalRound}`,
                      meta: {
                        round: globalRound,
                        attempt: globalRound,
                        sessionAttempt,
                        maxAttempts,
                        scopeLabel,
                        ...(hasActiveOwnershipHandoff
                          ? { ownershipHandoffCount: activeBlockedFindings.length }
                          : {}),
                      },
                    },
                    async () => {
                      const extraSections: Record<string, string> = {
                        'Stage 4 Full-Workspace Repair Contract': [
                          'You have write access to **ALL compilation units and packages** in this Stage 4 workspace.',
                          '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!** Edit upstream and downstream units directly.',
                          'Compare failing target behavior directly against the mapped upstream source files and preserve behavioral parity — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants.',
                          'For multi-subsystem repairs, land clean compiling incremental progress and note remaining work in `summary` for the next round.',
                          'Prefer fast targeted repro commands (single test / filtered case) while iterating before running the full test suite.',
                        ].join('\n'),
                        'Full Untruncated Verification Log & Failure Map': [
                          `- Grouped failure summary: \`${failureSummaryPath}\` (structured JSON: \`${failureManifestPath}\`). Start here to see all distinct failing families.`,
                          `- Read-only full verification/oracle output: \`${diagLogPath}\`. Inspect it directly if the summary below is truncated.`,
                        ].join('\n'),
                      };

                      if (ownershipHandoffSection) {
                        extraSections['Ownership-Blocked Findings From Prior Parallel Wave'] =
                          ownershipHandoffSection;
                      }
                      if (flowState.previousStallReminder) {
                        extraSections['Previous Round Stall Reminder'] = flowState.previousStallReminder;
                        flowState = { ...flowState, previousStallReminder: undefined };
                      }

                      let serialFindings = pack.findings;
                      if (hasActiveOwnershipHandoff) {
                        const activeBlockedIdSet = new Set<string>();
                        for (const b of activeBlockedFindings) {
                          activeBlockedIdSet.add(b.findingId);
                          if (b.rawFindingId) activeBlockedIdSet.add(b.rawFindingId);
                        }
                        const prioritized = fullPack.findings.filter(
                          (f) =>
                            activeBlockedIdSet.has(f.id)
                            || (f.rawId !== undefined && activeBlockedIdSet.has(f.rawId)),
                        );
                        const prioritizedIds = new Set(prioritized.map((f) => f.id));
                        const remainder = pack.findings.filter((f) => !prioritizedIds.has(f.id));
                        serialFindings = [...prioritized, ...remainder].slice(
                          0,
                          Math.max(pack.findings.length, prioritized.length),
                        );
                      }

                      const touchedUnits = new Set<string>(
                        failurePartition.families.flatMap((f) => f.targetUnits),
                      );
                      const serialSourceContext = buildSourceContextSection(ctx, {
                        targetUnitIds: [...touchedUnits],
                        findings: serialFindings,
                        extraPaths: activeBlockedFindings.flatMap((b) => b.requiredPaths),
                      });
                      if (serialSourceContext) {
                        extraSections['Upstream Source Context'] = serialSourceContext;
                      }

                      const repairLease = await ctx.worktreePool.acquire(activeCommit, {
                        leaseId: `stage4-resolver-${scopeLabel}-a${globalRound}-${randomUUID().slice(0, 6)}`,
                        ...(hasCacheSeed
                          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey }
                          : {}),
                      });

                      try {
                        const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
                        const prompt = await ctx.promptAssembler.assemble({
                          role: 'resolver',
                          ...(workspaceUnit ? { unit: workspaceUnit } : {}),
                          taskContext: { extraSections },
                          diagnosticPack: {
                            attempt: globalRound,
                            reason: `Stage 4 deterministic verification (${scopeLabel}) failed (${roundLabel})`,
                            commandOutput: pack.commandOutput ?? pack.summary,
                            findings: serialFindings.map((f) => ({
                              id: f.id,
                              severity: f.severity,
                              category: f.category,
                              message: f.message,
                              ...(f.filePath ? { filePath: f.filePath } : {}),
                              ...(f.line !== undefined ? { line: f.line } : {}),
                              ...(f.repairPaths && f.repairPaths.length > 0
                                ? { repairPaths: [...f.repairPaths] }
                                : {}),
                              ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
                            })),
                          },
                        });
                        ctx.progress.notify();
                        const resolved = await ctx.launcher.launch({
                          role: 'resolver',
                          stage: 'stage4',
                          generation,
                          prompt,
                          cwd: repairLease.path,
                          writableDirs: [
                            repairLease.path,
                            ...(repairLease.cacheDir ? [repairLease.cacheDir] : []),
                          ],
                          readOnlyDirs: [ctx.spec.source.path, roundDiagDir],
                          attempt: globalRound,
                          mcpServers: ctx.getMcpServers(),
                          signal: ctx.signal,
                          extraEnv: repairLease.env,
                        });
                        if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
                          throw new Error(`Stage 4 resolver cancelled on attempt ${globalRound}: ${resolved.error}`);
                        }
                        const canPreservePartial =
                          !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
                        if (!resolved.ok && !canPreservePartial) {
                          throw new Error(`Stage 4 resolver failed on attempt ${globalRound}: ${resolved.error}`);
                        }

                        const resolverOut = resolved.ok ? resolved.output : resolved.output!;
                        const emittedApiReq = Boolean(resolverOut.apiChangeRequest);
                        const snap = await snapshotWithManifestAwareLockfiles(
                          ctx,
                          activeTree,
                          repairLease.path,
                          { findings: roundResults.flatMap((g) => g.findings) },
                        );
                        const rejected = await checkManifestPolicy(ctx, snap.treeOid, snap.changedManifestPaths);
                        if (rejected.length > 0) {
                          const message = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
                          ctx.logger.warn(`Stage 4 rejected serial repair before promotion: ${message}`);
                          flowState = {
                            ...flowState,
                            previousStallReminder: `The previous repair was rejected by manifest policy: ${message}`,
                            consecutiveZeroEditRounds: flowState.consecutiveZeroEditRounds + 1,
                          };
                          if (flowState.consecutiveZeroEditRounds >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                            throw new Error(`Stage 4 serial repair repeatedly violated manifest policy: ${message}`);
                          }
                          return;
                        }
                        if (snap.treeOid !== activeTree) {
                          flowState = { ...flowState, consecutiveZeroEditRounds: 0 };
                          const diffs = await ctx.gitRepo.diffTrees(activeTree, snap.treeOid);
                          const promoted = await ctx.gitRepo.promote(ctx.ledger, {
                            generation,
                            planHash: runPlanHash,
                            kind: 'repair',
                            expectedParentCommit: activeCommit,
                            resultTreeOid: snap.treeOid,
                            authoredDelta: authoredDeltaFromDiffs(diffs),
                            subject: `aamf: stage4 repair attempt ${globalRound}`,
                          });
                          activeCommit = promoted.commitOid;
                          activeTree = promoted.treeOid;
                          if (emittedApiReq) {
                            ctx.logger.warn(
                              `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4); ignoring request and promoting ${diffs.length} workspace file edit(s)`,
                            );
                            flowState = {
                              ...flowState,
                              previousStallReminder:
                                'Your previous round emitted `apiChangeRequest`, which is ignored in Stage 4. Edit upstream and downstream units directly in this worktree.',
                            };
                          } else if (!resolved.ok) {
                            ctx.logger.info(
                              `Stage 4 resolver ${roundLabel} reported partial progress (status=${resolverOut.status}); promoted ${diffs.length} workspace file edit(s) for next convergence round`,
                            );
                          }
                        } else {
                          const nextZero = flowState.consecutiveZeroEditRounds + 1;
                          const lockNote =
                            snap.revertedLockfiles.length > 0
                              ? ` (only auto-generated lockfiles [${snap.revertedLockfiles.join(', ')}] changed and were reverted)`
                              : '';
                          flowState = {
                            ...flowState,
                            consecutiveZeroEditRounds: nextZero,
                            previousStallReminder: emittedApiReq
                              ? 'Your previous round emitted `apiChangeRequest` with zero file edits. There is NO ApiEvolutionCoordinator in Stage 4 — edit all required units directly in this worktree.'
                              : `Your previous round produced zero promotable file edits${lockNote}. Apply concrete compiling fixes directly across the workspace.`,
                          };
                          ctx.logger.warn(
                            emittedApiReq
                              ? `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4) with zero file edits — stall ${nextZero}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`
                              : `Stage 4 resolver ${roundLabel} produced zero promotable file edits${lockNote} — stall ${nextZero}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`,
                          );
                          if (nextZero >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                            checkpointState(execCtx);
                            throw new Error(
                              `Stage 4 convergence stalled after ${nextZero} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                            );
                          }
                        }
                      } finally {
                        await repairLease.release();
                        await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
                      }
                    },
                  );
                  checkpointState(execCtx);
                  return { branch: 'serial' };
                }

                // Branch B: Deterministic gates passed, oracle failed -> parallel wave when cleanly disjoint
                const canRunParallelWave =
                  !flowState.forceSerialNextRound
                  && !hasActiveOwnershipHandoff
                  && effectiveWaveWidth >= 2
                  && failurePartition.clusters.length >= 2;

                if (canRunParallelWave) {
                  const wavePack =
                    pack.truncatedFindings > 0
                      ? buildDiagnosticPack(roundResults, {
                          maxFindings: Math.max(pack.findings.length, pack.deduplicatedCount),
                        })
                      : pack;

                  await runWithSpan(
                    ctx,
                    {
                      stage: 4,
                      kind: 'stage4-wave',
                      ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
                      label: `Stage 4 parallel wave round ${globalRound} (${failurePartition.clusters.length} clusters)`,
                      meta: {
                        round: globalRound,
                        attempt: globalRound,
                        sessionAttempt,
                        maxAttempts,
                        scopeLabel,
                        clusterCount: failurePartition.clusters.length,
                        verifiedTree: activeTree,
                        clusters: failurePartition.clusters.map((c) => ({
                          clusterId: c.clusterId,
                          clusterIndex: c.clusterIndex,
                          label: c.label,
                          families: c.families,
                          itemCount: c.items.length,
                          targetUnits: c.targetUnits,
                        })),
                      },
                    },
                    async (waveSpanId) => {
                      const waveRes = await runStage4ParallelWave({
                        ctx,
                        attempt: globalRound,
                        sessionAttempt,
                        maxAttempts,
                        roundLabel,
                        verifiedCommit: activeCommit,
                        verifiedTree: activeTree,
                        clusters: failurePartition.clusters,
                        pack: wavePack,
                        allFindings: wavePack.findings,
                        roundDiagDir,
                        diagLogPath,
                        failureSummaryPath,
                        failureManifestPath,
                        stage4CacheKey: cacheKey,
                        ...(waveSpanId ? { parentSpanId: waveSpanId } : {}),
                      });
                      await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

                      if (waveRes.promotedCount > 0) {
                        activeCommit = waveRes.mergedCommit;
                        activeTree = waveRes.mergedTree;
                        flowState = {
                          ...flowState,
                          consecutiveZeroEditRounds: 0,
                          forceSerialNextRound: false,
                        };
                      }

                      if (waveRes.ownershipBlockedFindings.length > 0) {
                        const mergedBlocked = mergeOwnershipBlockedFindings([
                          pendingSerialHandoff?.blockedFindings,
                          waveRes.ownershipBlockedFindings,
                        ]);
                        pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(generation, {
                          scopeLabel,
                          sourceRound: globalRound,
                          baseTreeOid: activeTree,
                          blockedFindings: mergedBlocked,
                        });
                        ctx.logger.info(
                          `Stage 4 ${roundLabel} (${scopeLabel}): ${waveRes.ownershipBlockedFindings.length} finding(s) reported ownership-blocked across cluster boundaries; queued durable full-workspace follow-up on tree ${activeTree.slice(0, 12)}`,
                        );
                      }

                      if (waveRes.promotedCount === 0) {
                        const nextZero = flowState.consecutiveZeroEditRounds + 1;
                        flowState = {
                          ...flowState,
                          consecutiveZeroEditRounds: nextZero,
                          forceSerialNextRound: true,
                          previousStallReminder:
                            waveRes.ownershipBlockedFindings.length > 0
                              ? 'The previous parallel convergence wave produced zero promotions because cluster workers reported ownership-blocked findings requiring edits outside their assigned paths. Apply the cross-boundary fixes serially with full-workspace access.'
                              : 'The previous parallel convergence wave promoted zero candidates (workers made no edits, conflicted on 3-way merge, or regressed build/lint/test). Apply concrete compiling fixes serially in this worktree.',
                        };
                        if (nextZero >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                          checkpointState(execCtx);
                          throw new Error(
                            `Stage 4 convergence stalled after ${nextZero} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                          );
                        }
                      }
                    },
                  );
                  checkpointState(execCtx);
                  return { branch: 'wave' };
                }

                // Branch C: Deterministic gates passed, oracle failed (non-disjoint or ownership handoff)
                // -> $0 deterministic connected-component partitioning + parallel CoW / sequential execution.
                const wasForcedSerial = flowState.forceSerialNextRound || hasActiveOwnershipHandoff
                  || failurePartition.fallbackReason === 'dominant-global-blocker';
                flowState = { ...flowState, forceSerialNextRound: false };
                const rawOracleFindings = collectOracleRemediationFindings(
                  failedOracleGates.length > 0 ? failedOracleGates : roundResults.filter((r) => !r.passed),
                  ctx.frozenPlan?.units,
                );
                // Merge ownership-blocked `requiredPaths` from prior parallel wave into matching
                // findings so connected-component union-find groups cross-boundary repairs together.
                const oracleFindings =
                  activeBlockedFindings.length > 0
                    ? rawOracleFindings.map((f) => {
                        const matchedBlocks = activeBlockedFindings.filter(
                          (b) =>
                            b.findingId === f.id
                            || b.rawFindingId === f.id
                            || (b.subject !== undefined && f.id === `oracle:${b.subject}`),
                        );
                        if (matchedBlocks.length === 0) return f;
                        const mergedPaths = [
                          ...new Set([
                            ...(f.repairPaths ?? []),
                            ...matchedBlocks.flatMap((b) => b.requiredPaths),
                          ]),
                        ].sort();
                        return { ...f, repairPaths: mergedPaths };
                      })
                    : rawOracleFindings;
                const oracleFindingsById = new Map<string, GateFinding>(
                  oracleFindings.map((f) => [f.id, f]),
                );

                const batch = buildDeterministicRemediationBatch({
                  ctx,
                  stage: 4,
                  kind: 'oracle',
                  commitOid: activeCommit,
                  treeOid: activeTree,
                  scopeLabel,
                  globalRound,
                  blockingFindings: oracleFindings,
                  findingHistory: flowState.findingHistory,
                  ...(wasForcedSerial ? { maxGroups: 1 } : {}),
                });

                persistBatchMidStep(execCtx, batch);

                const batchRes = await executeRemediationBatch({
                  ctx,
                  stage: 4,
                  kind: 'oracle',
                  scopeLabel,
                  globalRound,
                  roundLabel,
                  batch,
                  blockingFindingsById: oracleFindingsById,
                  findingHistory: flowState.findingHistory,
                  cacheKey,
                  onPersist: (updatedBatch) => persistBatchMidStep(execCtx, updatedBatch),
                  ...(wasForcedSerial ? { forceSerial: true } : {}),
                  ...(ownershipHandoffSection
                    ? { pendingOwnershipHandoffSection: ownershipHandoffSection }
                    : {}),
                  roundDiagDir,
                  diagLogPath,
                  failureSummaryPath,
                  failureManifestPath,
                  oracleCommandOutput: pack.commandOutput ?? pack.summary,
                  ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
                });

                flowState = { ...flowState, activeBatch: undefined };
                if (batchRes.promotedCount > 0) {
                  flowState = { ...flowState, consecutiveZeroEditRounds: 0 };
                } else {
                  const nextZero = flowState.consecutiveZeroEditRounds + 1;
                  flowState = { ...flowState, consecutiveZeroEditRounds: nextZero };
                  ctx.logger.warn(
                    `Stage 4 oracle remediation batch ${batchRes.batch.batchId} (${roundLabel}) promoted 0 items — stall ${nextZero}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`,
                  );
                  if (nextZero >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                    checkpointState(execCtx);
                    throw new Error(
                      `Stage 4 convergence stalled after ${nextZero} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                    );
                  }
                }

                checkpointState(execCtx);
                return { branch: 'remediation', promotedCount: batchRes.promotedCount };
              } finally {
                if (activeRoundSpanId) {
                  ctx.endSpan?.(activeRoundSpanId, ctx.signal?.aborted ? 'cancelled' : 'ok');
                  activeRoundSpanId = undefined;
                }
              }
            },
          }),
        ],
      }),

      // Step 4: Record safe/oracle (checkpointed)
      step<PipelineContext>({
        id: 'stage4-record-safe-oracle',
        name: 'Stage 4: Record safe/oracle',
        dependsOn: ['stage4-convergence-loop'],
        run: async () => {
          if (!flowState.converged) {
            throw new Error(`Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s)`);
          }
          if (pendingSerialHandoff) {
            ctx.ledger.clearStage4PendingHandoff(generation, scopeLabel);
            pendingSerialHandoff = undefined;
          }
          const activeCommit = await ctx.gitRepo.getTipCommit();
          const activeTree = await ctx.gitRepo.getCommitTree(activeCommit);
          if (activeTree !== flowState.lastColdCertifiedTree) {
            throw new Error('Stage 4 integration changed after cold certification; resume to verify the new tree');
          }
          const unitCerts: UnitCertificate[] = ctx.ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);

          const oracleSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
            generation,
            name: 'oracle',
            kind: 'stage',
            commitOid: activeCommit,
            treeOid: activeTree,
            unitCerts,
          });
          ctx.progress.onSafePointRecorded(oracleSp.name, oracleSp.kind);
          await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

          stage4Output = {
            oracleCommit: activeCommit,
            oracleTree: activeTree,
            operatorOraclePassed: flowState.operatorOraclePassed,
            synthesizedOracleVerified: flowState.synthesizedOracleVerified,
          };
          return stage4Output;
        },
      }),
    ],
    'Stage 4 checkpointed Cadre oracle convergence flow',
  );

  const checkpoint = new LedgerCheckpointAdapter<PipelineContext>({
    ledger: ctx.ledger,
    gitRepo: ctx.gitRepo,
    getExpectedGeneration: () => ctx.getGeneration(),
  });

  try {
    await runCadreFlowUnwrapped(stage4Flow, ctx, {
      checkpoint,
      cancelMessage: `Stage 4 verification (${scopeLabel}) cancelled`,
    });
  } catch (err) {
    if (activeRoundSpanId) {
      ctx.endSpan?.(activeRoundSpanId, ctx.signal?.aborted ? 'cancelled' : 'failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      activeRoundSpanId = undefined;
    }
    throw err;
  } finally {
    await rm(stage4DiagRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  if (!stage4Output) {
    throw new Error(`Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s)`);
  }

  ctx.ledger.deleteFlowSnapshot(generation, STAGE4_FLOW_ID);
  ctx.stage4 = stage4Output;
  return stage4Output;
}
