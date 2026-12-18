/**
 * Stage 4 convergence loop steps: verification, mandatory cold certification,
 * and serial / parallel-wave / remediation-batch repair strategies.
 *
 * @module pipeline/stages/stage4/convergence-loop
 */

import { join } from 'node:path';
import { loop, step, type FlowExecutionContext, type FlowNode } from '@cadre-dev/framework/flow';
import { getMigrationPolicy } from '../../../policy/index.js';
import type {
  GateResult,
  Stage4FlowState,
  Stage4OwnershipBlockedFinding,
  Stage4PendingSerialHandoff,
} from '../../../spec/contracts.js';
import { ensureDir } from '../../../util/fs.js';
import { buildDiagnosticPack } from '../../../verification/index.js';
import {
  evaluateFailureSignatureProgress,
  isOracleGateRow,
  runFullVerification,
  type ConvergenceRounds,
  type FullVerifyOutcome,
} from '../../convergence/helpers.js';
import { startRemediationBatch } from '../../convergence/repair-batch.js';
import { collectVerificationRepairFindings } from '../../convergence/repair-planning.js';
import { createWavePackages, ownershipReportValidator, recordOwnershipHandoff } from './wave-packages.js';
import {
  type IntegrationCursor,
  type PipelineContext,
} from '../../runtime/context.js';
import {
  formatPendingOwnershipHandoffSection,
  reconcileStage4PendingHandoff,
} from './handoff.js';
import {
  areDeterministicGatesPassing,
  partitionStage4FailureClusters,
  type Stage4FailurePartition,
} from './waves.js';

export interface Stage4LoopStateHolder {
  flowState: Stage4FlowState;
  lastVerifyOutcome: FullVerifyOutcome | undefined;
  pendingSerialHandoff: Stage4PendingSerialHandoff | undefined;
}

export interface Stage4ConvergenceLoopDeps {
  readonly ctx: PipelineContext;
  readonly scopeLabel: string;
  readonly generation: number;
  readonly rounds: ConvergenceRounds;
  readonly hasCacheSeed: boolean;
  readonly stage4DiagRoot: string;
  readonly integration: IntegrationCursor;
  readonly currentTip: () => Promise<{ readonly activeCommit: string; readonly activeTree: string }>;
  readonly holder: Stage4LoopStateHolder;
  readonly checkpointState: (
    execCtx: FlowExecutionContext<PipelineContext>,
    batch?: Stage4FlowState['activeBatch'],
  ) => void;
  readonly writeRoundDiagnostics: (input: {
    readonly diagLogPath: string;
    readonly failureSummaryPath: string;
    readonly failureManifestPath: string;
    readonly roundResults: readonly GateResult[];
    readonly failurePartition: Stage4FailurePartition;
  }) => Promise<void>;

}

export function buildStage4ConvergenceLoop(deps: Stage4ConvergenceLoopDeps): FlowNode<PipelineContext> {
  const { ctx, scopeLabel, generation, rounds, hasCacheSeed, stage4DiagRoot, integration, currentTip, holder, checkpointState, writeRoundDiagnostics } = deps;
  const { maxAttempts, priorRounds } = rounds;
  const { repair } = getMigrationPolicy(ctx);

  return loop<PipelineContext>({
    id: 'stage4-convergence-loop',
    name: 'Stage 4: Oracle Convergence Loop',
    dependsOn: ['stage4-resume-active-batch'],
    maxIterations: maxAttempts,
    until: () => holder.flowState.converged,
    do: [
      step<PipelineContext>({
        id: 'stage4-verify',
        name: 'Stage 4: Verify Workspace & Oracle',
        run: async (execCtx) => {
          rounds.begin();
          const { activeCommit, activeTree } = await currentTip();
          const useWarmVerify = rounds.sessionAttempt > 1 && hasCacheSeed;

          const treeChanged = holder.flowState.lastVerifiedTree !== activeTree;
          if (!holder.lastVerifyOutcome || treeChanged) {
            holder.lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
              stage: 4,
              warmCache: useWarmVerify,
              parentSpanId: rounds.spanId,
            });
            holder.flowState = {
              ...holder.flowState,
              lastVerifiedTree: activeTree,
              ...(!useWarmVerify && holder.lastVerifyOutcome.passed
                ? {
                    lastColdCertifiedTree: activeTree,
                    operatorOraclePassed: holder.lastVerifyOutcome.operatorOraclePassed,
                  }
                : {}),
            };
          }

          if (!holder.lastVerifyOutcome.passed && (treeChanged || !holder.flowState.previousFailureSig)) {
            const sigEval = evaluateFailureSignatureProgress({
              results: holder.lastVerifyOutcome.results,
              previousFailureSig: holder.flowState.previousFailureSig,
              consecutiveSameFailureWithEdits: holder.flowState.consecutiveSameFailureWithEdits,
              maxSameFailureWithEdits: repair.convergence.maxSameFailureWithEdits,
              stage: 4,
              scopeLabel,
              roundLabel: rounds.label,
              stallPrefix: 'Stage 4 convergence stalled',
              logger: ctx.logger,
            });
            holder.flowState = {
              ...holder.flowState,
              consecutiveSameFailureWithEdits: sigEval.consecutiveSameFailureWithEdits,
              previousFailureSig: sigEval.currentSig,
            };
            if (sigEval.stallError) {
              checkpointState(execCtx);
              throw new Error(sigEval.stallError);
            }
          }

          checkpointState(execCtx);
          return { passed: holder.lastVerifyOutcome.passed, treeOid: activeTree };
        },
      }),

      step<PipelineContext>({
        id: 'stage4-cold-certify',
        name: 'Stage 4: Mandatory Cold Certification',
        dependsOn: ['stage4-verify'],
        run: async (execCtx) => {
          if (!holder.lastVerifyOutcome?.passed) return { converged: false };
          const { activeCommit, activeTree } = await currentTip();

          if (holder.flowState.lastVerifiedTree !== activeTree) {
            throw new Error('Stage 4 integration changed during verification; resume to verify the new tree');
          }
          if (hasCacheSeed && holder.flowState.lastColdCertifiedTree !== activeTree) {
            ctx.logger.info(
              `Stage 4 ${rounds.label} warm verification (${scopeLabel}) passed; running mandatory cold-cache certification`,
            );
            holder.lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
              stage: 4,
              warmCache: false,
              parentSpanId: rounds.spanId,
            });
            if (!holder.lastVerifyOutcome.passed) {
              ctx.logger.warn(
                `Stage 4 cold-cache certification (${scopeLabel}) failed after warm pass (${rounds.label}); continuing convergence loop`,
              );
              checkpointState(execCtx);
              return { converged: false };
            }
          }

          holder.flowState = {
            ...holder.flowState,
            lastColdCertifiedTree: activeTree,
            operatorOraclePassed: holder.lastVerifyOutcome.operatorOraclePassed,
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
          if (holder.flowState.converged) return { skipped: true };

          const roundSpanId = rounds.spanId;
          const globalRound = rounds.globalRound;
          const roundLabel = rounds.label;

          try {
            const { activeCommit, activeTree } = await currentTip();
            const { sessionAttempt } = rounds;

            if (!holder.lastVerifyOutcome || holder.flowState.lastVerifiedTree !== activeTree) {
              throw new Error('Stage 4 remediation requires verification of the current integration tree; resume to reverify');
            }

            const roundResults = holder.lastVerifyOutcome.results;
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
            const failedOracleGates = repair.failedOracleGates(roundResults, isOracleGateRow);
            const failurePartition = partitionStage4FailureClusters({
              results: roundResults,
              maxClusters: effectiveWaveWidth,
              units: ctx.frozenPlan?.units,
            });

            await writeRoundDiagnostics({
              diagLogPath,
              failureSummaryPath,
              failureManifestPath,
              roundResults,
              failurePartition,
            });

            let activeBlockedFindings: readonly Stage4OwnershipBlockedFinding[] = [];
            let pendingHandoffSourceRound: number | undefined;
            if (holder.pendingSerialHandoff) {
              const reconciled = reconcileStage4PendingHandoff(
                holder.pendingSerialHandoff,
                roundResults,
                ctx.frozenPlan?.units,
              );
              activeBlockedFindings = reconciled.activeInCurrentRound;
              pendingHandoffSourceRound = holder.pendingSerialHandoff.sourceRound;
              const remaining = [...reconciled.activeInCurrentRound, ...reconciled.deferredUntilGateRuns];
              if (remaining.length === 0) {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared all ${reconciled.cleared.length} pending ownership-blocked finding(s); clearing serial handoff`,
                );
                ctx.ledger.clearStage4PendingHandoff(generation, scopeLabel);
                holder.pendingSerialHandoff = undefined;
              } else if (reconciled.cleared.length > 0) {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared ${reconciled.cleared.length} pending ownership-blocked finding(s); ${remaining.length} remain pending`,
                );
                holder.pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(generation, {
                  scopeLabel,
                  sourceRound: holder.pendingSerialHandoff.sourceRound,
                  baseTreeOid: activeTree,
                  blockedFindings: remaining,
                });
              }
            }

            const hasActiveOwnershipHandoff = activeBlockedFindings.length > 0;
            const repairDecision = repair.selectWorkspace({
              deterministicGatesPassing: deterministicGatesPassed,
              forceSerial: holder.flowState.forceSerialNextRound,
              ownershipHandoff: hasActiveOwnershipHandoff,
              waveWidth: effectiveWaveWidth,
              clusterCount: failurePartition.clusters.length,
              hasUnscopedFailure: failurePartition.fallbackReason === 'unscoped-finding',
            });
            const ownershipHandoffSection = hasActiveOwnershipHandoff
              ? formatPendingOwnershipHandoffSection(
                  pendingHandoffSourceRound ?? globalRound,
                  activeBlockedFindings,
                )
              : undefined;

            const wave = repairDecision.strategy === 'wave'
              ? createWavePackages(ctx, failurePartition.clusters, roundResults)
              : undefined;
            const promptSections: Record<string, string> = {};
            if (repairDecision.strategy === 'serial') {
              promptSections['Stage 4 Full-Workspace Repair Contract'] =
                'Restore failing deterministic gates across all units while preserving behavioral parity. Clean incremental progress may be promoted for the next verification round.';
            }
            if (ownershipHandoffSection) promptSections['Ownership-Blocked Findings From Prior Parallel Wave'] = ownershipHandoffSection;
            if (holder.flowState.previousStallReminder) promptSections['Previous Round Stall Reminder'] = holder.flowState.previousStallReminder;
            holder.flowState = { ...holder.flowState, forceSerialNextRound: false, previousStallReminder: undefined };
            const failures = repairDecision.strategy === 'serial' || failedOracleGates.length === 0
              ? roundResults : failedOracleGates;
            const findings = wave?.findings ?? repair.mergeHandoff(collectVerificationRepairFindings(failures), activeBlockedFindings);
            const batchRes = await startRemediationBatch({
              ctx,
              stage: 4,
              scopeLabel,
              commitOid: activeCommit,
              treeOid: activeTree,
              globalRound,
              roundLabel,
              blockingFindings: findings,
              workspacePackages: wave?.packages,
              verification: repairDecision.strategy === 'serial' ? 'manifest-only' : undefined,
              maxAttempts: repairDecision.strategy === 'serial' ? 1 : undefined,
              promptSections,
              validateOwnershipReport: ownershipReportValidator(ctx),
              findingHistory: holder.flowState.findingHistory,
              onPersist: (updated) => checkpointState(execCtx, updated),
              forceSerial: repairDecision.forceSerial,
              roundDiagDir,
              diagLogPath,
              failureSummaryPath,
              failureManifestPath,
              oracleCommandOutput: pack.commandOutput ?? pack.summary,
              ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
            });

            recordOwnershipHandoff(ctx, holder, scopeLabel, batchRes.batch);
            if (batchRes.promotedCount > 0) integration.advance(batchRes.commitOid, batchRes.treeOid);
            const progress = repair.convergence.progress(holder.flowState.consecutiveZeroEditRounds, batchRes.promotedCount > 0);
            holder.flowState = {
              ...holder.flowState,
              consecutiveZeroEditRounds: progress.consecutiveZeroEditRounds,
              forceSerialNextRound: repairDecision.strategy === 'wave' && batchRes.promotedCount === 0,
              previousStallReminder: batchRes.promotedCount === 0
                ? `The previous repair produced zero promotable file edits: ${batchRes.batch.packages.map((pkg) => pkg.failureReason).filter(Boolean).join('; ')}`
                : undefined,
            };
            checkpointState(execCtx);
            if (progress.stalled) throw new Error(
              `Stage 4 convergence stalled after ${progress.consecutiveZeroEditRounds} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
            );
            return { branch: repairDecision.strategy, promotedCount: batchRes.promotedCount };
          } finally {
            rounds.end(ctx.signal?.aborted ? 'cancelled' : 'ok');
          }
        },
      }),
    ],
  });
}
