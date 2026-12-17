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
 * @module pipeline/stages/stage4
 */

import { IntegrationCursor, launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type { Stage4Output } from '../../runtime/contracts.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  defineFlow, loop, step, type FlowExecutionContext, } from '@cadre-dev/framework/flow';
import {
  Stage4FlowStateSchema, type CompilationUnitSpec, type GateFinding, type GateResult, type Stage4FlowState, type Stage4OwnershipBlockedFinding, type Stage4PendingSerialHandoff, type UnitCertificate, } from '../../../spec/contracts.js';
import { resolveSourceAssetRole } from '../../../spec/schema.js';
import { ensureDir } from '../../../util/fs.js';
import { bestEffortCleanup, bestEffortObservability } from '../../../util/error-policy.js';
import { normalizeRepoRelativePath } from '../../../workspace/paths.js';
import {
  buildDiagnosticPack, computeFindingId, normalizeDiagnosticMessage, } from '../../../verification/index.js';
import {
  ConvergenceRounds, readIntegrationTip, evaluateFailureSignatureProgress, flushStageCheckpointMetadata, isOracleGateRow, prepareStageCheckpointForResume, resolveConvergenceCacheKey, runFullVerification, type FullVerifyOutcome, } from '../../convergence/helpers.js';
import { checkManifestPolicy, snapshotWithManifestAwareLockfiles } from '../../convergence/policy.js';
import {
  buildSourceContextSection, resumeRemediationBatch, startRemediationBatch, } from '../../convergence/remediation.js';
import {
  areDeterministicGatesPassing, buildStage4FailureManifestJson, formatStage4FailureSummaryMarkdown, mergeOwnershipBlockedFindings, partitionStage4FailureClusters, runStage4ParallelWave, } from './waves.js';
import { extractStage4FailureItems, formatFullStage4Diagnostics } from '../../../verification/workspace/diagnostics.js';
import { authoredDeltaFromDiffs } from '../../../workspace/paths.js';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import { materializeDeclaredAssets } from '../../../workspace/assets.js';

export const STAGE4_FLOW_ID = 'aamf-migration/stage4';
export const STAGE4_STATE_METADATA_KEY = 'stage4State';

const MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS = 2;
const MAX_STAGE4_SAME_FAILURE_WITH_EDITS = 4;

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
    const normalized = normalizeRepoRelativePath(subject) ?? subject;
    let set = activeSubjectsByGate.get(gateName);
    if (!set) {
      set = new Set<string>();
      activeSubjectsByGate.set(gateName, set);
    }
    set.add(normalized);
    allActiveSubjects.add(normalized);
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
      && Boolean(gateSubjects?.has(normalizeRepoRelativePath(b.subject) ?? b.subject));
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
export async function runStage4(ctx: PipelineContext, input?: import('../../runtime/context.js').WorkspaceStageInput): Promise<Stage4Output> {
  return runWithSpan(
    ctx,
    { stage: 4, kind: 'stage', label: 'Stage 4: Functional & Oracle Convergence' },
    (stageSpanId) => runStage4Impl(ctx, stageSpanId, input),
  );
}

function createDefaultStage4FlowState(): Stage4FlowState {
  return Stage4FlowStateSchema.parse({});
}

async function runStage4Impl(ctx: PipelineContext, stageSpanId: string, input?: import('../../runtime/context.js').WorkspaceStageInput): Promise<Stage4Output> {
  if (input?.plan) ctx.frozenPlan = input.plan;
  ctx.progress.setStage(4, 'Stage 4: Functional & Oracle Convergence');
  await bestEffortObservability(
    'Stage 4 start progress snapshot',
    () => ctx.progress.writeSnapshot(ctx.stateDir),
    ctx.logger,
  );
  ctx.logger.info('Starting Stage 4: Functional & Oracle Convergence (safe/oracle)');

  const scopeLabel = 'oracle';
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const rounds = new ConvergenceRounds(ctx, scopeLabel, stageSpanId);
  const { maxAttempts, priorRounds } = rounds;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const stage4DiagRoot = join(ctx.stateDir, 'stage4-diagnostics', randomUUID().slice(0, 8));
  const integration = new IntegrationCursor(async () => {
    const tip = await readIntegrationTip(ctx);
    return { commitOid: tip.activeCommit, treeOid: tip.activeTree };
  }, input?.integration);
  const currentTip = async () => {
    const tip = await integration.read();
    return { activeCommit: tip.commitOid, activeTree: tip.treeOid };
  };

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
  let stage4Output: Stage4Output | undefined;

  const checkpointState = (
    execCtx: FlowExecutionContext<PipelineContext>,
    batch?: Stage4FlowState['activeBatch'],
  ): void => {
    // Validate a snapshot, not the live history being updated by the batch.
    const state = Stage4FlowStateSchema.parse(batch ? { ...flowState, activeBatch: batch } : flowState);
    flushStageCheckpointMetadata({
      ctx,
      generation,
      flowId: STAGE4_FLOW_ID,
      metadataKey: STAGE4_STATE_METADATA_KEY,
      state,
      execCtx,
      flushToLedger: batch !== undefined,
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
          const { activeCommit, activeTree } = await currentTip();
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
                const promoted = await ctx.gitRepo.promote(ctx.ledger, {
                  generation,
                  planHash: runPlanHash,
                  kind: 'stage',
                  expectedParentCommit: activeCommit,
                  resultTreeOid: nextTree,
                  authoredDelta: authoredDeltaFromDiffs(diffs),
                  subject: 'aamf: materialize declared source assets',
                });
                integration.advance(promoted.commitOid, promoted.treeOid);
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
          const batch = flowState.activeBatch;
          flowState = {
            ...flowState,
            activeBatch: undefined,
            previousFailureSig: undefined,
            consecutiveSameFailureWithEdits: 0,
            consecutiveZeroEditRounds: 0,
            converged: false,
          };
          let resumed = false;
          if (batch?.packages.some((pkg) => pkg.status === 'pending')) {
            const { activeCommit, activeTree } = await currentTip();
            const result = await resumeRemediationBatch({
              ctx, stage: 4, scopeLabel, commitOid: activeCommit, treeOid: activeTree,
              findingHistory: flowState.findingHistory,
              onPersist: (updated) => checkpointState(execCtx, updated),
              parentSpanId: stageSpanId,
            }, batch);
            resumed = result !== undefined;
            if (result?.promotedCount) integration.advance(result.commitOid, result.treeOid);
          }
          checkpointState(execCtx);
          return { resumed };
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
              rounds.begin();
              const { activeCommit, activeTree } = await currentTip();
              const useWarmVerify = rounds.sessionAttempt > 1 && hasCacheSeed;

              const treeChanged = flowState.lastVerifiedTree !== activeTree;
              if (!lastVerifyOutcome || treeChanged) {
                lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
                  stage: 4,
                  warmCache: useWarmVerify,
                  parentSpanId: rounds.spanId,
                });
                flowState = {
                  ...flowState,
                  lastVerifiedTree: activeTree,
                  ...(!useWarmVerify && lastVerifyOutcome.passed
                    ? {
                        lastColdCertifiedTree: activeTree,
                        operatorOraclePassed: lastVerifyOutcome.operatorOraclePassed,
                      }
                    : {}),
                };
              }

              if (!lastVerifyOutcome.passed && (treeChanged || !flowState.previousFailureSig)) {
                const sigEval = evaluateFailureSignatureProgress({
                  results: lastVerifyOutcome.results,
                  previousFailureSig: flowState.previousFailureSig,
                  consecutiveSameFailureWithEdits: flowState.consecutiveSameFailureWithEdits,
                  maxSameFailureWithEdits: MAX_STAGE4_SAME_FAILURE_WITH_EDITS,
                  stage: 4,
                  scopeLabel,
                  roundLabel: rounds.label,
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
              const { activeCommit, activeTree } = await currentTip();

              if (flowState.lastVerifiedTree !== activeTree) {
                throw new Error('Stage 4 integration changed during verification; resume to verify the new tree');
              }
              if (hasCacheSeed && flowState.lastColdCertifiedTree !== activeTree) {
                ctx.logger.info(
                  `Stage 4 ${rounds.label} warm verification (${scopeLabel}) passed; running mandatory cold-cache certification`,
                );
                lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
                  stage: 4,
                  warmCache: false,
                  parentSpanId: rounds.spanId,
                });
                if (!lastVerifyOutcome.passed) {
                  ctx.logger.warn(
                    `Stage 4 cold-cache certification (${scopeLabel}) failed after warm pass (${rounds.label}); continuing convergence loop`,
                  );
                  checkpointState(execCtx);
                  return { converged: false };
                }
              }

              flowState = {
                ...flowState,
                lastColdCertifiedTree: activeTree,
                operatorOraclePassed: lastVerifyOutcome.operatorOraclePassed,
                converged: true,
              };
              checkpointState(execCtx);
              rounds.end('ok');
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

              const roundSpanId = rounds.spanId;
              const globalRound = rounds.globalRound;
              const roundLabel = rounds.label;

              try {
                let { activeCommit, activeTree } = await currentTip();
                const { sessionAttempt } = rounds;

                if (!lastVerifyOutcome || flowState.lastVerifiedTree !== activeTree) {
                  throw new Error('Stage 4 remediation requires verification of the current integration tree; resume to reverify');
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
                const failedOracleGates = getMigrationPolicy(ctx).repair.failedOracleGates(roundResults, isOracleGateRow);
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
                const repairDecision = getMigrationPolicy(ctx).repair.selectWorkspace({
                  deterministicGatesPassing: deterministicGatesPassed,
                  forceSerial: flowState.forceSerialNextRound,
                  ownershipHandoff: hasActiveOwnershipHandoff,
                  waveWidth: effectiveWaveWidth,
                  clusterCount: failurePartition.clusters.length,
                  dominantGlobalBlocker: failurePartition.fallbackReason === 'dominant-global-blocker',
                });
                const ownershipHandoffSection = hasActiveOwnershipHandoff
                  ? formatPendingOwnershipHandoffSection(
                      pendingHandoffSourceRound ?? globalRound,
                      activeBlockedFindings,
                    )
                  : undefined;

                // Branch A: Deterministic gates (build/lint/test) failed -> direct full-workspace serial resolver
                if (repairDecision.strategy === 'serial') {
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
                        const resolved = await launchStageAgent(ctx, {
                          role: 'resolver',
                          stage: 4,
                          generation,
                          prompt,
                          workspace: repairLease,
                          readOnlyDirs: [roundDiagDir],
                          attempt: globalRound,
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
                          integration.advance(activeCommit, activeTree);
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
                        await bestEffortObservability(
                          'Stage 4 serial repair progress snapshot',
                          () => ctx.progress.writeSnapshot(ctx.stateDir),
                          ctx.logger,
                        );
                      }
                    },
                  );
                  checkpointState(execCtx);
                  return { branch: 'serial' };
                }

                // Branch B: Deterministic gates passed, oracle failed -> parallel wave when cleanly disjoint
                if (repairDecision.strategy === 'wave') {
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
                      await bestEffortObservability(
                        'Stage 4 parallel wave progress snapshot',
                        () => ctx.progress.writeSnapshot(ctx.stateDir),
                        ctx.logger,
                      );

                      if (waveRes.promotedCount > 0) {
                        activeCommit = waveRes.mergedCommit;
                        activeTree = waveRes.mergedTree;
                        integration.advance(activeCommit, activeTree);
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
                const wasForcedSerial = repairDecision.forceSerial;
                flowState = { ...flowState, forceSerialNextRound: false };
                const rawOracleFindings = collectOracleRemediationFindings(
                  failedOracleGates.length > 0 ? failedOracleGates : roundResults.filter((r) => !r.passed),
                  ctx.frozenPlan?.units,
                );
                // Merge ownership-blocked `requiredPaths` from prior parallel wave into matching
                // findings so connected-component union-find groups cross-boundary repairs together.
                const oracleFindings = getMigrationPolicy(ctx).repair.mergeHandoff(rawOracleFindings, activeBlockedFindings);
                const batchRes = await startRemediationBatch({
                  ctx,
                  stage: 4,
                  scopeLabel,
                  commitOid: activeCommit,
                  treeOid: activeTree,
                  globalRound,
                  roundLabel,
                  blockingFindings: oracleFindings,
                  findingHistory: flowState.findingHistory,
                  onPersist: (updated) => checkpointState(execCtx, updated),
                  forceSerial: wasForcedSerial,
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

                if (batchRes.promotedCount > 0) {
                  integration.advance(batchRes.commitOid, batchRes.treeOid);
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
                rounds.end(ctx.signal?.aborted ? 'cancelled' : 'ok');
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
          const { activeCommit, activeTree } = await currentTip();
          if (input?.integration) await integration.assertAuthoritative();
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
          await bestEffortObservability(
            'Stage 4 oracle safe-point progress snapshot',
            () => ctx.progress.writeSnapshot(ctx.stateDir),
            ctx.logger,
          );

          stage4Output = {
            oracleCommit: activeCommit,
            oracleTree: activeTree,
            operatorOraclePassed: flowState.operatorOraclePassed,
          };
          return stage4Output;
        },
      }),
    ],
    'Stage 4 checkpointed Cadre oracle convergence flow',
  );

  try {
    await rounds.run(stage4Flow, `Stage 4 verification (${scopeLabel}) cancelled`);
  } finally {
    await bestEffortCleanup(
      'remove Stage 4 diagnostics directory',
      () => rm(stage4DiagRoot, { recursive: true, force: true }),
      ctx.logger,
    );
  }

  if (!stage4Output) {
    throw new Error(`Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s)`);
  }

  ctx.ledger.deleteFlowSnapshot(generation, STAGE4_FLOW_ID);
  ctx.stage4 = stage4Output;
  return stage4Output;
}
