/**
 * Stage 4 convergence loop steps: verification, mandatory cold certification,
 * and repair packages for the current failures.
 *
 * @module pipeline/stages/stage4/convergence-loop
 */

import { loop, step, type FlowExecutionContext, type FlowNode } from '@cadre-dev/framework/flow';
import type { Stage4FlowState } from '../../../spec/contracts.js';
import { buildDiagnosticPack } from '../../../verification/index.js';
import {
  evaluateFailureSignatureProgress,
  isOracleGateRow,
  runFullVerification,
  type ConvergenceRounds,
  type FullVerifyOutcome,
} from '../../convergence/helpers.js';
import { startRemediationBatch, type remediationHistory } from '../../convergence/repair-batch.js';
import { collectVerificationRepairFindings } from '../../convergence/repair-planning.js';
import {
  type IntegrationCursor,
  type PipelineContext,
} from '../../runtime/context.js';

export interface Stage4LoopStateHolder {
  flowState: Stage4FlowState;
  readonly findingHistory: ReturnType<typeof remediationHistory>;
  lastVerifyOutcome: FullVerifyOutcome | undefined;
}

export interface Stage4ConvergenceLoopDeps {
  readonly ctx: PipelineContext;
  readonly scopeLabel: string;
  readonly rounds: ConvergenceRounds;
  readonly hasCacheSeed: boolean;
  readonly integration: IntegrationCursor;
  readonly currentTip: () => Promise<{ readonly activeCommit: string; readonly activeTree: string }>;
  readonly holder: Stage4LoopStateHolder;
  readonly checkpointState: (
    execCtx: FlowExecutionContext<PipelineContext>,
    batch?: Stage4FlowState['activeBatch'],
  ) => void;
}

export function buildStage4ConvergenceLoop(deps: Stage4ConvergenceLoopDeps): FlowNode<PipelineContext> {
  const { ctx, scopeLabel, rounds, hasCacheSeed, integration, currentTip, holder, checkpointState } = deps;
  const { maxAttempts, priorRounds } = rounds;
  const { repair } = ctx.migrationPolicy;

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

            // A red baseline can admit manifest-checked progress, but only full
            // verification on the next tree can certify it.
            const redBaseline = roundResults.some((gate) => !gate.passed && !isOracleGateRow(gate));
            const batchRes = await startRemediationBatch({
              ctx,
              stage: 4,
              scopeLabel,
              commitOid: activeCommit,
              treeOid: activeTree,
              globalRound,
              roundLabel,
              blockingFindings: collectVerificationRepairFindings(roundResults),
              verification: redBaseline ? 'manifest-only' : undefined,
              previousBatchId: holder.flowState.lastBatchId,
              findingHistory: holder.findingHistory,
              onPersist: (updated) => checkpointState(execCtx, updated),
              ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
            });

            if (batchRes.promotedCount > 0) integration.advance(batchRes.commitOid, batchRes.treeOid);
            const progress = repair.convergence.progress(holder.flowState.consecutiveZeroEditRounds, batchRes.promotedCount > 0 || batchRes.expandedScope);
            holder.flowState = {
              ...holder.flowState,
              lastBatchId: batchRes.batch.batchId,
              consecutiveZeroEditRounds: progress.consecutiveZeroEditRounds,
            };
            checkpointState(execCtx);
            if (progress.stalled) throw new Error(
              `Stage 4 convergence stalled after ${progress.consecutiveZeroEditRounds} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
            );
            return { promotedCount: batchRes.promotedCount };
          } finally {
            rounds.end(ctx.signal?.aborted ? 'cancelled' : 'ok');
          }
        },
      }),
    ],
  });
}
