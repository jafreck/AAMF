/**
 * Stage 5 checkpointed Cadre audit convergence loop (`verified` / `final`)
 * and bounded in-lease cold-cache verification repair.
 *
 * @module pipeline/stages/stage5/convergence-loop
 */

import {
  defineFlow,
  loop,
  step,
  type FlowExecutionContext,
} from '@cadre-dev/framework/flow';
import { hasBlockingFindings, isBlockingFinding, MAX_AUDIT_BURNDOWN_ROUNDS } from '../../../policy/index.js';
import {
  Stage5FlowStateSchema,
  type GateFinding,
  type GateResult,
  type RemediationBatch,
  type Stage5AuditShardSnapshot,
  type Stage5FlowState,
  type Stage5InvalidFinding,
} from '../../../spec/contracts.js';
import {
  buildDiagnosticPack,
  findMatchingObligationWaiver,
} from '../../../verification/index.js';
import {
  ConvergenceRounds,
  flushStageCheckpointMetadata,
  hasBehavioralOracleOnTree,
  prepareStageCheckpointForResume,
  readIntegrationTip,
} from '../../convergence/helpers.js';
import { recordGateDispositionToLedger } from '../../../verification/workspace/ledger.js';
import {
  activeRemediationBatch,
  remediationHistory,
  resumeRemediationBatch,
  startRemediationBatch,
} from '../../convergence/repair-batch.js';
import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import {
  collectStage5UnitAuditFiles,
  createStage5CrossUnitAuditState,
  didChangesInvalidateShard,
  hydrateStage5AuditState,
  runShardedCrossUnitAudit,
  runStage5DiffConfirmation,
  serializeStage5AuditState,
  type Stage5CrossUnitAuditState,
} from './audit.js';
import { collectStage5VerdictObligations } from './audit-shards.js';
import { runStage5ColdCertification } from './cold-repair.js';
import { buildStage5ObligationVerdictItem } from './audit-verdicts.js';
import type { Stage4SourceParityScopes } from './source-parity.js';

export const STAGE5_STATE_METADATA_KEY = 'stage5State';

export function stage5ScopeFlowId(scopeLabel: string): string {
  return `aamf-migration/stage5/${scopeLabel}`;
}

export interface Stage5AuditConvergenceOptions {
  readonly ctx: PipelineContext;
  readonly scopeLabel: 'verified' | 'final';
  readonly initialCommit: string;
  readonly initialTree: string;
  readonly sourceParityScopes: Stage4SourceParityScopes;
  readonly parentSpanId?: string;
  readonly initialAuditShards?: readonly Stage5AuditShardSnapshot[];
  readonly resetInvalidatedShardsFromTree?: string;
  readonly auditFailurePrefix: string;
  readonly verifyFailurePrefix: string;
  readonly stallPrefix: string;
}

export interface Stage5AuditConvergenceResult {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly auditResult: GateResult;
  readonly auditShards: readonly Stage5AuditShardSnapshot[];
}

function countCriticalFindings(findings: readonly GateFinding[]): number {
  return findings.filter((finding) => finding.severity === 'critical').length;
}

function allShardsPassed(auditState: Stage5CrossUnitAuditState): boolean {
  for (const st of auditState.shardStates.values()) {
    if (!st.lastPassed) return false;
  }
  return true;
}

function makeOpenFindingsDiagnosticGate(
  scopeLabel: string,
  treeOid: string,
  findings: readonly GateFinding[],
): GateResult {
  return {
    gateName: `${scopeLabel}-cross-unit-audit`,
    tier: 3,
    passed: false,
    treeOid,
    durationMs: 0,
    findings: [...findings],
    evidence: { gateKind: 'semantic-audit', status: 'failed' },
  };
}

function createDefaultStage5FlowState(): Stage5FlowState {
  return Stage5FlowStateSchema.parse({});
}

export async function runStage5AuditConvergenceLoop(
  options: Stage5AuditConvergenceOptions,
): Promise<Stage5AuditConvergenceResult> {
  const { ctx, scopeLabel, parentSpanId, auditFailurePrefix, verifyFailurePrefix, stallPrefix } = options;
  if ((scopeLabel === 'final') !== Boolean(ctx.finalization)) throw new Error('Invalid Stage 5 publication scope');
  const readTip = async () => {
    if (!ctx.finalization) return readIntegrationTip(ctx);
    const revision = ctx.finalization.read();
    return { activeCommit: revision.commitOid, activeTree: revision.treeOid };
  };

  const rounds = new ConvergenceRounds(ctx, scopeLabel, parentSpanId);
  const { priorRounds, maxAttempts } = rounds;
  const generation = ctx.getGeneration();
  const flowId = stage5ScopeFlowId(scopeLabel);
  const maxDiscoveryPasses = scopeLabel === 'verified' ? 2 : 1;

  let activeCommit = options.initialCommit;
  let activeTree = options.initialTree;

  const buildAuditState = async () =>
    createStage5CrossUnitAuditState({
      plan: ctx.frozenPlan,
      spec: ctx.spec,
      routedAuditObs: ctx.obligationLedger.list({ kind: 'audit-debt' }).filter(
        (ob) =>
          (ob.status === 'open'
            || (options.resetInvalidatedShardsFromTree !== undefined
              && ob.status === 'discharged'
              && ob.evidenceTreeOid === options.resetInvalidatedShardsFromTree))
          && !findMatchingObligationWaiver(ctx.spec.policy.waivers, ob),
      ),
      unitAuditFiles: await collectStage5UnitAuditFiles(ctx, activeTree, ctx.frozenPlan?.units),
      sourceParityScopes: options.sourceParityScopes,
    });
  let auditState = await buildAuditState();
  let plannedTree = activeTree;
  const refreshShardMembership = async (): Promise<void> => {
    if (plannedTree === activeTree) return;
    const changes = await ctx.gitRepo.diffTrees(plannedTree, activeTree);
    if (changes.some((d) => d.status !== 'M')) {
      const next = await buildAuditState();
      hydrateStage5AuditState(next, serializeStage5AuditState(auditState));
      auditState = next;
    }
    plannedTree = activeTree;
  };

  if (options.initialAuditShards && options.initialAuditShards.length > 0) {
    hydrateStage5AuditState(auditState, options.initialAuditShards);
  }

  let flowState = prepareStageCheckpointForResume({
    ctx,
    generation,
    flowId,
    metadataKey: STAGE5_STATE_METADATA_KEY,
    schema: Stage5FlowStateSchema,
    createDefault: createDefaultStage5FlowState,
    stageLabel: 'Stage 5',
  });
  const resumedBatch = flowState.activeBatch
    ? await activeRemediationBatch(ctx, 5, scopeLabel, flowState.activeBatch, activeCommit, activeTree) : undefined;
  if (flowState.activeBatch ? !resumedBatch : (flowState.discoveryPass > 0 || flowState.converged) && flowState.checkpointTree !== activeTree) {
    if (ctx.finalization) throw new Error('Stage 5 final audit checkpoint does not match the private revision');
    ctx.logger.warn(`Stage 5 (${scopeLabel}): integration changed since the last checkpoint; restarting discovery`);
    ctx.ledger.deleteFlowSnapshot(generation, flowId);
    flowState = createDefaultStage5FlowState();
  }
  if (flowState.auditShards.length > 0) {
    hydrateStage5AuditState(auditState, flowState.auditShards);
  }

  let pendingColdBatch = resumedBatch?.verification === 'cold' ? resumedBatch : undefined;

  let lastBatchId = flowState.lastBatchId;
  const findingHistory = remediationHistory(ctx, 5, scopeLabel, lastBatchId);
  let openFindings: GateFinding[] = [...flowState.openFindings];
  let invalidFindings: Stage5InvalidFinding[] = [...flowState.invalidFindings];
  let discoveryPass = flowState.discoveryPass;
  let lastDiscoveryTree = flowState.lastDiscoveryTree;
  let preRoundTree: string | undefined = flowState.preRoundTree;
  let needsConfirmation = flowState.needsConfirmation;
  let combinedFailureBatchId = flowState.combinedFailureBatchId;
  const repairState = (id: string) => {
    const state = ctx.ledger.getRemediationBatch(generation, id);
    if (state?.stage !== 5 || state.scope !== scopeLabel || state.planHash !== ctx.getRunPlanHash() || state.finalizationId !== ctx.finalization?.id) {
      throw new Error(`Missing Stage 5 (${scopeLabel}) repair ${id}`);
    }
    return state;
  };
  const confirmationCheckedFiles = new Set<string>(flowState.confirmationCheckedFiles);
  const confirmationCheckedSymbols = new Set<string>(flowState.confirmationCheckedSymbols);
  let lastAuditedTree: string | undefined = flowState.lastAuditedTree;
  let auditResult: GateResult | undefined =
    flowState.lastAuditedTree === activeTree ? flowState.lastAuditResult : undefined;
  let consecutiveZeroBurndownRounds = flowState.consecutiveZeroBurndownRounds;
  let previousOpenBlockingCount = flowState.previousOpenBlockingCount;
  let previousOpenCriticalCount = flowState.previousOpenCriticalCount;

  if (
    options.resetInvalidatedShardsFromTree
    && options.resetInvalidatedShardsFromTree !== activeTree
    && discoveryPass === 0
  ) {
    const finalDiffs = await ctx.gitRepo.diffTrees(options.resetInvalidatedShardsFromTree, activeTree);
    const finalChangedFiles = new Set(finalDiffs.map((d) => d.path));
    for (const shard of auditState.shards) {
      const st = auditState.shardStates.get(shard.id);
      if (!st) continue;
      if (
        st.lastPassed
        && didChangesInvalidateShard(shard, finalChangedFiles, auditState.allUnitTargetPaths, st.lastCheckedFiles)
      ) {
        st.discoveryPassesRun = 0;
        st.lastAuditedTree = undefined;
        st.lastPassed = false;
        st.discoveryPassed = false;
      }
    }
  }

  const buildFlowStateSnapshot = (batchToSave = pendingColdBatch): Stage5FlowState =>
    Stage5FlowStateSchema.parse({
      checkpointTree: batchToSave?.lastPromotedTree ?? activeTree,
      auditShards: serializeStage5AuditState(auditState),
      openFindings,
      invalidFindings,
      discoveryPass,
      lastDiscoveryTree,
      ...(preRoundTree ? { preRoundTree } : {}),
      needsConfirmation,
      confirmationCheckedFiles: [...confirmationCheckedFiles],
      confirmationCheckedSymbols: [...confirmationCheckedSymbols],
      lastBatchId,
      ...(batchToSave ? { activeBatch: { batchId: batchToSave.batchId, executionSpanId: batchToSave.executionSpanId } } : {}),
      combinedFailureBatchId,
      ...(lastAuditedTree ? { lastAuditedTree } : {}),
      ...(auditResult && lastAuditedTree === activeTree ? { lastAuditResult: auditResult } : {}),
      consecutiveZeroBurndownRounds,
      ...(previousOpenBlockingCount !== undefined ? { previousOpenBlockingCount } : {}),
      ...(previousOpenCriticalCount !== undefined ? { previousOpenCriticalCount } : {}),
      converged: flowState.converged,
    });

  let currentExecCtx: FlowExecutionContext<PipelineContext> | undefined;

  const persistState = (batchOverride?: RemediationBatch, flushToLedger = true): void => {
    flowState = buildFlowStateSnapshot(batchOverride);
    flushStageCheckpointMetadata({
      ctx,
      generation,
      flowId,
      metadataKey: STAGE5_STATE_METADATA_KEY,
      state: flowState,
      execCtx: currentExecCtx,
      flushToLedger,
    });
  };

  const needsDiscovery = (): boolean => discoveryPass < maxDiscoveryPasses
    && (lastDiscoveryTree !== activeTree || !allShardsPassed(auditState));

  const updateCombinedVerificationFailure = (batch: RemediationBatch): void => {
    lastBatchId = batch.batchId;
    if (batch.combinedVerificationFailure || batch.lastPromotedTree !== batch.preBatchTree) {
      combinedFailureBatchId = batch.combinedVerificationFailure ? batch.batchId : undefined;
    }
  };

  const stage5ConvergenceFlow = defineFlow<PipelineContext>(
    flowId,
    [
      step<PipelineContext>({
        id: 'stage5-resume-active-batch',
        name: `Stage 5 (${scopeLabel}): Resume Active Remediation Batch`,
        run: async (execCtx) => {
          currentExecCtx = execCtx;
          const activeBatch = resumedBatch;
          if (pendingColdBatch) return { resumed: false };
          if (!activeBatch) {
            persistState(undefined, false);
            return { resumed: false };
          }
          ({ activeCommit, activeTree } = await readTip());
          const batchPreTree = preRoundTree ?? activeBatch.preBatchTree;
          const resumed = await resumeRemediationBatch(
            {
              ctx,
              stage: 5,
              scopeLabel,
              commitOid: activeCommit,
              treeOid: activeTree,
              findingHistory,
              onPersist: persistState,
              parentSpanId,
            },
            activeBatch,
          );
          if (resumed) {
            updateCombinedVerificationFailure(resumed.batch);
            preRoundTree = batchPreTree;
            activeCommit = resumed.commitOid;
            activeTree = resumed.treeOid;
            const promoted = resumed.promotedCount > 0 || activeTree !== batchPreTree;
            if (promoted || resumed.resolverFeedback.length > 0) needsConfirmation = true;
          }
          persistState(undefined, false);
          return { resumed: resumed !== undefined };
        },
      }),

      loop<PipelineContext>({
        id: `stage5-convergence-loop-${scopeLabel}`,
        name: `Stage 5 (${scopeLabel}): Audit and Repair`,
        dependsOn: ['stage5-resume-active-batch'],
        maxIterations: maxAttempts + 1,
        until: () => pendingColdBatch !== undefined
          || (hasBlockingFindings(openFindings) ? rounds.sessionAttempt >= maxAttempts : !needsDiscovery()),
        do: [
          step<PipelineContext>({
            id: 'stage5-discover',
            name: `Stage 5 (${scopeLabel}): Sharded Seam Discovery`,
            run: async (execCtx) => {
              currentExecCtx = execCtx;
              ({ activeCommit, activeTree } = await readTip());

              if (hasBlockingFindings(openFindings) || !needsDiscovery()) {
                return { skipped: true, discoveryPass, openFindings: openFindings.length };
              }

              const targetPass = discoveryPass + 1;
              await refreshShardMembership();
              rounds.begin(targetPass);
              const discoverRoundSpanId = rounds.spanId;

              try {
                const res = await runWithSpan(
                  ctx,
                  {
                    stage: 5,
                    kind: 'stage5-audit',
                    ...(discoverRoundSpanId ? { parentSpanId: discoverRoundSpanId } : {}),
                    label: `Cross-unit discovery pass ${targetPass} (${scopeLabel})`,
                    meta: {
                      scopeLabel,
                      attempt: rounds.globalRound,
                      discoveryPass: targetPass,
                      shardCount: auditState.shards.length,
                    },
                  },
                  async (auditSpanId) => {
                    const out = await runShardedCrossUnitAudit({
                      ctx,
                      commitOid: activeCommit,
                      treeOid: activeTree,
                      scopeLabel,
                      auditState,
                      operatorOraclePassed: hasBehavioralOracleOnTree(ctx, generation, activeTree),
                      attempt: Math.max(1, rounds.globalRound),
                      discoveryPass: targetPass,
                      ...(targetPass === 2 && invalidFindings.length > 0 ? { invalidFindings } : {}),
                      onlyInvalidatedSinceTree: lastDiscoveryTree,
                      ...(auditSpanId ? { auditSpanId } : {}),
                    });
                    return out;
                  },
                );

                if (ctx.signal?.aborted) {
                  throw new Error(`Stage 5 cross-unit discovery (${scopeLabel}) cancelled (${rounds.label})`);
                }

                const actionableBlocking = res.findings.filter(
                  (f) => f.category !== 'audit-error' && isBlockingFinding(f),
                );
                if (res.evidence?.['auditorInvocationFailed'] === true) {
                  if (actionableBlocking.length === 0) {
                    const auditErrPack = buildDiagnosticPack([res]);
                    const errors = res.findings
                      .filter((f) => f.category === 'audit-error')
                      .map((f) => `${f.id}: ${f.message}`)
                      .join('; ');
                    throw new Error(`${auditFailurePrefix}: ${auditErrPack.summary}; ${errors}`);
                  }
                  const erroredShardCount = res.findings.filter((f) => f.category === 'audit-error').length;
                  ctx.logger.warn(
                    `Stage 5 discovery pass ${targetPass} (${scopeLabel}) had ${erroredShardCount} failed shard(s) alongside ${actionableBlocking.length} actionable blocking finding(s); remediating healthy findings now`,
                  );
                }

                discoveryPass = targetPass;
                lastDiscoveryTree = activeTree;
                lastAuditedTree = activeTree;
                auditResult = res;
                openFindings = actionableBlocking;
                needsConfirmation = false;
                preRoundTree = activeTree;
                previousOpenBlockingCount = openFindings.length;
                previousOpenCriticalCount = countCriticalFindings(openFindings);
                consecutiveZeroBurndownRounds = 0;

                persistState(undefined, false);

                rounds.end('ok');
                return { discoveryPass, passed: openFindings.length === 0, findingCount: openFindings.length };
              } catch (err) {
                rounds.end(
                  ctx.signal?.aborted ? 'cancelled' : 'failed',
                  err instanceof Error ? err.message : String(err),
                );
                throw err;
              }
            },
          }),

          step<PipelineContext>({
            id: 'stage5-remediate',
            name: `Stage 5 (${scopeLabel}): Deterministic Partition & Verify-Before-Promote Remediation`,
            dependsOn: ['stage5-discover'],
            run: async (execCtx) => {
              currentExecCtx = execCtx;
              if (rounds.sessionAttempt >= maxAttempts) return { skipped: true };
              ({ activeCommit, activeTree } = await readTip());

              const action = ctx.migrationPolicy.repair.selectAudit({
                openBlockingFindings: hasBlockingFindings(openFindings),
                needsConfirmation,
              });
              if (action === 'skip') return { skipped: true };

              rounds.begin();
              if (action === 'confirm') return { skippedForConfirmation: true };

              preRoundTree = activeTree;
              const batchRes = await startRemediationBatch({
                ctx,
                stage: 5,
                scopeLabel,
                commitOid: activeCommit,
                treeOid: activeTree,
                globalRound: rounds.globalRound,
                previousBatchId: lastBatchId,
                blockingFindings: [
                  ...(combinedFailureBatchId ? repairState(combinedFailureBatchId).batch.combinedVerificationFailure!.findings : []),
                  ...openFindings.filter(isBlockingFinding),
                ],
                findingHistory,
                onPersist: persistState,
                parentSpanId: rounds.spanId,
              });
              activeCommit = batchRes.commitOid;
              activeTree = batchRes.treeOid;
              updateCombinedVerificationFailure(batchRes.batch);
              if (batchRes.promotedCount > 0) {
                needsConfirmation = true;
                persistState(undefined, false);
                return { promotedCount: batchRes.promotedCount };
              }

              if (batchRes.resolverFeedback.length > 0) {
                needsConfirmation = true;
                persistState(undefined, false);
                ctx.logger.info(
                  `Stage 5 remediation batch ${batchRes.batch.batchId} (${rounds.label}) promoted 0 edits with resolver feedback for ${batchRes.resolverFeedback.reduce((n, f) => n + f.findingIds.length, 0)} contested finding(s); forcing diff-anchored confirmation`,
                );
                return { promotedCount: 0, forcedConfirmation: true };
              }

              needsConfirmation = false;
              const burndown = ctx.migrationPolicy.repair.auditBurndown({
                openFindings, consecutiveZeroBurndownRounds, noEdits: true,
              });
              consecutiveZeroBurndownRounds = burndown.consecutiveZeroBurndownRounds;
              persistState();
              ctx.logger.warn(
                `Stage 5 remediation batch ${batchRes.batch.batchId} (${rounds.label}) promoted 0 items without resolver feedback — zero-burn-down ${consecutiveZeroBurndownRounds}/${MAX_AUDIT_BURNDOWN_ROUNDS}`,
              );
              if (burndown.stalled) {
                const pack = buildDiagnosticPack([
                  makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings),
                ]);
                rounds.end('failed', 'zero-burn-down stall');
                throw new Error(
                  `${stallPrefix} after ${consecutiveZeroBurndownRounds} consecutive zero-burn-down round(s) (${rounds.label}): ${pack.summary}`,
                );
              }
              rounds.end('ok');
              return { promotedCount: 0 };
            },
          }),

          step<PipelineContext>({
            id: 'stage5-confirm',
            name: `Stage 5 (${scopeLabel}): Diff-Anchored Confirmation`,
            dependsOn: ['stage5-remediate'],
            run: async (execCtx) => {
              currentExecCtx = execCtx;
              try {
                if (!needsConfirmation || !hasBlockingFindings(openFindings)) {
                  return { skipped: true };
                }

                ({ activeCommit, activeTree } = await readTip());
                const effectivePreRoundTree = preRoundTree ?? activeTree;
                const feedbackForConfirm = lastBatchId ? repairState(lastBatchId).decisions.flatMap(d => d.feedback ?? []) : [];
                const records = new Map(ctx.obligationLedger.list().map((ob) => [ob.id, ob]));
                const obligationsByShard = collectStage5VerdictObligations(records, auditState.shards, activeTree);
                const openIds = new Set(openFindings.map((f) => f.id));
                const obligationIds = new Set([...obligationsByShard.values()].flatMap((obs) =>
                  obs.filter((ob) => openIds.has(ob.id)).map((ob) => ob.id),
                ));
                const verdictItems = await Promise.all([...obligationsByShard].flatMap(([shardId, obligations]) =>
                  obligations.filter((ob) => openIds.has(ob.id))
                    .map((ob) => buildStage5ObligationVerdictItem(
                      ctx, ob, auditState.shardStates.get(shardId)?.obligationVerdicts?.[ob.id],
                      { scope: options.sourceParityScopes.get(ob.id), treeOid: activeTree },
                    )),
                ));

                const confirmRes = await runStage5DiffConfirmation({
                  ctx,
                  commitOid: activeCommit,
                  treeOid: activeTree,
                  preRoundTree: effectivePreRoundTree,
                  scopeLabel,
                  round: Math.max(1, rounds.globalRound),
                  openFindings,
                  obligationIds,
                  parityItems: verdictItems.filter(item => item.parityCitations),
                  requiredTargetPaths: new Map(verdictItems.flatMap(item =>
                    item.requiredTargetPaths ? [[item.obligation.id, item.requiredTargetPaths] as const] : [])),
                  operatorOraclePassed: hasBehavioralOracleOnTree(ctx, generation, activeTree),
                  ...(feedbackForConfirm.length > 0 ? { resolverFeedback: feedbackForConfirm } : {}),
                  parentSpanId: rounds.spanId,
                });

                if (ctx.signal?.aborted) {
                  throw new Error(`Stage 5 diff-anchored confirmation (${scopeLabel}) cancelled (${rounds.label})`);
                }
                if (!confirmRes.ok) {
                  throw new Error(
                    `${auditFailurePrefix}: ${confirmRes.errorMessage ?? 'Diff-anchored confirmation failed'}`,
                  );
                }

                needsConfirmation = false;
                preRoundTree = activeTree;
                lastAuditedTree = activeTree;
                const fixedIds = new Set(confirmRes.confirmedFixedIds);
                for (const [shardId, obligations] of obligationsByShard) {
                  const st = auditState.shardStates.get(shardId)!;
                  for (const ob of obligations) {
                    if (ob.kind === 'stage4-source-parity') {
                      const verdict = confirmRes.parityVerdicts?.get(ob.id);
                      if (verdict) st.obligationVerdicts = { ...st.obligationVerdicts, [ob.id]: verdict };
                      continue;
                    }
                    const evidence = confirmRes.resolvedEvidence?.get(ob.id);
                    if (evidence) {
                      st.obligationVerdicts = {
                        ...st.obligationVerdicts,
                        [ob.id]: { treeOid: activeTree, status: fixedIds.has(ob.id) ? 'confirmed-fixed' : 'invalid', evidence },
                      };
                    }
                  }
                }
                for (const cf of confirmRes.checkedFiles) confirmationCheckedFiles.add(cf);
                for (const cs of confirmRes.checkedSymbols) confirmationCheckedSymbols.add(cs);

                if (confirmRes.newlyInvalidFindings.length > 0) {
                  const existingInvalidIds = new Set(invalidFindings.map((i) => i.findingId));
                  for (const inv of confirmRes.newlyInvalidFindings) {
                    if (!existingInvalidIds.has(inv.findingId)) {
                      existingInvalidIds.add(inv.findingId);
                      invalidFindings.push(inv);
                    }
                  }
                }

                openFindings = [...confirmRes.remainingOpenFindings];
                if (!hasBlockingFindings(openFindings)) {
                  combinedFailureBatchId = undefined;
                  for (const st of auditState.shardStates.values()) {
                    if (st.pendingConfirmation) {
                      st.lastPassed = true;
                      st.discoveryPassed = true;
                      st.pendingConfirmation = false;
                    }
                  }
                  // The last permitted discovery pass can still promote edits. Refresh
                  // stale obligation evidence without reopening seam discovery.
                  const parityOnly = discoveryPass < maxDiscoveryPasses;
                  const hasStaleVerdicts = [...obligationsByShard].some(([shardId, obligations]) => {
                    const st = auditState.shardStates.get(shardId)!;
                    return obligations.some((ob) => (!parityOnly || ob.kind === 'stage4-source-parity')
                      && st.obligationVerdicts?.[ob.id]?.treeOid !== activeTree
                      && !findMatchingObligationWaiver(ctx.spec.policy.waivers, ob));
                  });
                  if (hasStaleVerdicts) {
                    const refreshed = await runShardedCrossUnitAudit({
                      ctx, commitOid: activeCommit, treeOid: activeTree, scopeLabel, auditState,
                      operatorOraclePassed: hasBehavioralOracleOnTree(ctx, generation, activeTree),
                      attempt: Math.max(1, rounds.globalRound), discoveryPass, verdictsOnly: true, parityOnly,
                      ...(rounds.spanId ? { auditSpanId: rounds.spanId } : {}),
                    });
                    openFindings = refreshed.findings.filter((f) => f.category !== 'audit-error' && isBlockingFinding(f));
                    if (!refreshed.passed && openFindings.length === 0) {
                      const pack = buildDiagnosticPack([refreshed]);
                      throw new Error(`${auditFailurePrefix}: ${pack.summary}`);
                    }
                  }
                }

                const burndown = ctx.migrationPolicy.repair.auditBurndown({
                  openFindings,
                  ...(previousOpenBlockingCount !== undefined ? { previousOpenBlockingCount } : {}),
                  ...(previousOpenCriticalCount !== undefined ? { previousOpenCriticalCount } : {}),
                  consecutiveZeroBurndownRounds,
                });
                if (burndown.burnedDown) {
                  previousOpenBlockingCount = burndown.openBlockingCount;
                  previousOpenCriticalCount = burndown.openCriticalCount;
                }
                consecutiveZeroBurndownRounds = burndown.consecutiveZeroBurndownRounds;

                if (openFindings.length > 0) {
                  const failedGate = makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings);
                  auditResult = failedGate;
                  recordGateDispositionToLedger(ctx, generation, 'stage', scopeLabel, {
                    ...failedGate, evidence: { ...failedGate.evidence, confirmationGateReceiptId: confirmRes.gateReceiptId },
                  },
                    'assurance', 'Cross-unit audit confirmation left unresolved findings', 5);
                }

                persistState(undefined, false);

                if (burndown.stalled) {
                  persistState();
                  const pack = buildDiagnosticPack([
                    makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings),
                  ]);
                  throw new Error(
                    `${stallPrefix} after ${consecutiveZeroBurndownRounds} consecutive zero-burn-down round(s) (${rounds.label}): ${pack.summary}`,
                  );
                }

                return {
                  remainingOpen: openFindings.length,
                  confirmedFixed: confirmRes.confirmedFixedIds.length,
                  invalidClosed: confirmRes.newlyInvalidFindings.length,
                  regressionsAdded: confirmRes.newlyAddedRegressions.length,
                };
              } finally {
                rounds.end(ctx.signal?.aborted ? 'cancelled' : 'ok');
              }
            },
          }),
        ],
      }),

      step<PipelineContext>({
        id: 'stage5-cold-certify',
        name: `Stage 5 (${scopeLabel}): Cold Certification & Positive Evidence Synthesis`,
        dependsOn: [`stage5-convergence-loop-${scopeLabel}`],
        run: async (execCtx) => {
          currentExecCtx = execCtx;
          ({ activeCommit, activeTree } = await readTip());

          if (hasBlockingFindings(openFindings)) {
            const pack = buildDiagnosticPack([makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings)]);
            throw new Error(
              priorRounds > 0
                ? `${auditFailurePrefix} after ${maxAttempts} attempt(s) (${rounds.label}): ${pack.summary}`
                : `${auditFailurePrefix} after ${maxAttempts} attempt(s): ${pack.summary}`,
            );
          }
          if (!pendingColdBatch && !allShardsPassed(auditState)) {
            throw new Error(`${auditFailurePrefix}: one or more cross-unit audit shards did not complete cleanly`);
          }

          const cert = await runStage5ColdCertification({
            ctx,
            generation,
            scopeLabel,
            activeCommit,
            activeTree,
            rounds,
            activeBatch: pendingColdBatch,
            onPersist: (batch) => {
              pendingColdBatch = batch;
              persistState();
            },
            auditState,
            discoveryPass,
            maxDiscoveryPasses,
            invalidFindings,
            confirmationCheckedFiles,
            confirmationCheckedSymbols,
            auditFailurePrefix,
            verifyFailurePrefix,
            parentSpanId,
            refreshShardMembership: async (commitOid, treeOid) => {
              activeCommit = commitOid;
              activeTree = treeOid;
              await refreshShardMembership();
              return auditState;
            },
            onPostRepairAuditFailed: ({ commitOid, treeOid, postRepairAudit, openFindings: remaining }) => {
              activeCommit = commitOid;
              activeTree = treeOid;
              auditResult = postRepairAudit;
              lastAuditedTree = treeOid;
              preRoundTree = treeOid;
              lastDiscoveryTree = undefined;
              openFindings = remaining;
              previousOpenBlockingCount = openFindings.length;
              previousOpenCriticalCount = countCriticalFindings(openFindings);
              consecutiveZeroBurndownRounds = 0;
              pendingColdBatch = undefined;
              persistState();
            },
          });

          activeCommit = cert.commitOid;
          activeTree = cert.treeOid;
          auditResult = cert.auditGate;
          lastDiscoveryTree = activeTree;
          lastAuditedTree = activeTree;
          pendingColdBatch = undefined;
          flowState = { ...flowState, converged: true };
          persistState(undefined, false);
          return { converged: true };
        },
      }),
    ],
    `Stage 5 Cadre audit convergence flow (${scopeLabel})`,
  );

  await rounds.run(stage5ConvergenceFlow, `Stage 5 cross-unit audit (${scopeLabel}) cancelled`);

  if (flowState.converged && auditResult) {
    return {
      commitOid: activeCommit,
      treeOid: activeTree,
      auditResult,
      auditShards: serializeStage5AuditState(auditState),
    };
  }

  throw new Error(`${auditFailurePrefix} after ${maxAttempts} attempt(s)`);
}
