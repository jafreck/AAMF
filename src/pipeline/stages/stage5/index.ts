/**
 * Stage 5: Cross-Unit Parity Audit, Certification & Finalization
 * (`safe/verified` -> `safe/final`).
 *
 * Hydrates durably from SQLite (`safe_points`, `gate_results`, and Cadre
 * `flow_snapshots`) + Git `integration` tip — never reads `ctx.stage4`.
 *
 * @module pipeline/stages/stage5
 */

import { join } from 'node:path';
import {
  defineFlow,
  step,
  type FlowCheckpointSnapshot,
} from '@cadre-dev/framework/flow';
import { ReportGenerator } from '../../../observability/report.js';
import {
  Stage5FlowStateSchema,
  type Stage5AuditShardSnapshot,
  type UnitCertificate,
} from '../../../spec/contracts.js';
import { bestEffortObservability } from '../../../util/error-policy.js';
import {
  evaluateObligationClosure,
  formatObligationClosureReason,
  openAuditDebtUnits,
} from '../../../verification/index.js';
import {
  flushStageCheckpointMetadata,
  hasBehavioralOracleOnTree,
  hasColdCertificationOnTree,
  readIntegrationTip,
  recordStageGates,
  runCadreFlowUnwrapped,
  verificationProfileId,
} from '../../convergence/helpers.js';
import {
  runWithSpan,
  type PipelineContext,
  type WorkspaceStageInput,
} from '../../runtime/context.js';
import { parseStopBoundary, type Stage5Output } from '../../runtime/contracts.js';
import {
  MAX_STAGE5_ZERO_BURNDOWN_ROUNDS,
  STAGE5_STATE_METADATA_KEY,
  evaluateStage5BurndownProgress,
  runStage5AuditConvergenceLoop,
  stage5ScopeFlowId,
  type EvaluateStage5BurndownInput,
  type EvaluateStage5BurndownResult,
} from './convergence-loop.js';
import { runGuardedStage5Finalization } from './finalization.js';
import { settleRemainingObligations } from './obligations.js';

export {
  MAX_STAGE5_ZERO_BURNDOWN_ROUNDS,
  STAGE5_STATE_METADATA_KEY,
  evaluateStage5BurndownProgress,
  settleRemainingObligations,
  stage5ScopeFlowId,
};
export type { EvaluateStage5BurndownInput, EvaluateStage5BurndownResult };

export const STAGE5_TOP_FLOW_ID = 'aamf-migration/stage5';

/**
 * Execute Stage 5: Cross-Unit Parity Audit, Certification & Finalization
 * (`safe/verified` -> `safe/final`).
 */
export async function runStage5(
  ctx: PipelineContext,
  input?: WorkspaceStageInput,
): Promise<Stage5Output> {
  return runWithSpan(
    ctx,
    { stage: 5, kind: 'stage', label: 'Stage 5: Cross-Unit Parity Audit & Finalization' },
    (stageSpanId) => runStage5Impl(ctx, stageSpanId, input),
  );
}

async function runStage5Impl(
  ctx: PipelineContext,
  stageSpanId: string,
  input?: WorkspaceStageInput,
): Promise<Stage5Output> {
  if (input?.plan) ctx.frozenPlan = input.plan;
  ctx.progress.setStage(5, 'Stage 5: Cross-Unit Parity Audit & Finalization');
  await bestEffortObservability(
    'Stage 5 start progress snapshot',
    () => ctx.progress.writeSnapshot(ctx.stateDir),
    ctx.logger,
  );
  ctx.logger.info('Starting Stage 5: Cross-Unit Parity Audit, Certification & Finalization');

  const generation = ctx.getGeneration();
  const boundary = parseStopBoundary(ctx.until);

  let { activeCommit: verifiedCommit, activeTree: verifiedTree } = input?.integration
    ? { activeCommit: input.integration.commitOid, activeTree: input.integration.treeOid }
    : await readIntegrationTip(ctx);

  const existingVerifiedSp = ctx.ledger.getSafePoint('verified');
  const rewoundToVerified =
    ctx.fromSafePoint === 'verified'
    && existingVerifiedSp !== undefined
    && existingVerifiedSp.treeOid === verifiedTree;
  // A current-generation safe/verified that the integration tip descends from
  // means finalization was interrupted; finalization recovers its own progress.
  const resumingFinalization =
    existingVerifiedSp !== undefined
    && existingVerifiedSp.generation === generation
    && existingVerifiedSp.commitOid !== verifiedCommit
    && hasColdCertificationOnTree(ctx, generation, existingVerifiedSp.treeOid)
    && await ctx.gitRepo.isAncestor(existingVerifiedSp.commitOid, verifiedCommit);
  if (resumingFinalization) {
    verifiedCommit = existingVerifiedSp.commitOid;
    verifiedTree = existingVerifiedSp.treeOid;
  }
  const alreadyAtCurrentGenVerified =
    existingVerifiedSp !== undefined
    && existingVerifiedSp.treeOid === verifiedTree
    && (existingVerifiedSp.generation === generation || rewoundToVerified)
    && hasColdCertificationOnTree(ctx, existingVerifiedSp.generation, verifiedTree);

  let verifiedAuditShards: readonly Stage5AuditShardSnapshot[] = [];
  let unitCerts: UnitCertificate[] = ctx.ledger
    .listUnits()
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);

  let finalCommit = verifiedCommit;
  let finalTree = verifiedTree;
  const stoppedAtVerified = boundary.kind === 'verified';
  let stage5Output: Stage5Output | undefined;

  const topStage5Flow = defineFlow<PipelineContext>(
    STAGE5_TOP_FLOW_ID,
    [
      step<PipelineContext>({
        id: 'stage5-verified-certification',
        name: 'Stage 5: Cross-Unit Parity Audit & safe/verified',
        run: async () => {
          if (alreadyAtCurrentGenVerified) {
            const sourceGen = existingVerifiedSp.generation;
            if (rewoundToVerified && sourceGen !== generation) {
              const priorPassingGates = ctx.ledger
                .listGateResults({ generation: sourceGen, treeOid: verifiedTree })
                .filter((row) => row.passed);
              if (priorPassingGates.length > 0) {
                recordStageGates(
                  ctx,
                  5,
                  generation,
                  'verified',
                  priorPassingGates.map((row) => ({
                    gateName: row.gateName,
                    tier: 3 as const,
                    passed: true,
                    treeOid: row.treeOid,
                    durationMs: 0,
                    findings: [],
                    evidence: { ...(row.evidence ?? {}), carriedFromGeneration: sourceGen },
                  })),
                );
              }
              const refreshedSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
                generation,
                name: 'verified',
                kind: 'stage',
                commitOid: verifiedCommit,
                treeOid: verifiedTree,
                unitCerts,
              });
              ctx.progress.onSafePointRecorded(refreshedSp.name, refreshedSp.kind);
              await bestEffortObservability(
                'Stage 5 refreshed verified safe-point progress snapshot',
                () => ctx.progress.writeSnapshot(ctx.stateDir),
                ctx.logger,
              );
            }
            const savedFinalFlow = ctx.ledger.getFlowSnapshot(stage5ScopeFlowId('final'));
            const savedSnap =
              savedFinalFlow?.snapshot && typeof savedFinalFlow.snapshot === 'object'
                ? (savedFinalFlow.snapshot as FlowCheckpointSnapshot<PipelineContext>)
                : undefined;
            const savedMeta = savedSnap?.metadata?.[STAGE5_STATE_METADATA_KEY];
            const parsedSaved = savedMeta ? Stage5FlowStateSchema.safeParse(savedMeta) : undefined;
            if (parsedSaved?.success && parsedSaved.data.auditShards.length > 0) {
              verifiedAuditShards = parsedSaved.data.auditShards;
            }
            finalCommit = verifiedCommit;
            finalTree = verifiedTree;
            ctx.logger.info(
              `Stage 5 resuming directly after already-certified safe/verified on tree ${verifiedTree.slice(0, 12)}`,
            );
            return { verifiedCommit, verifiedTree, skipped: true };
          }

          const provisional = new Set(
            unitCerts.flatMap((cert) => (cert.openAuditDebt ?? []).map((f) => `audit-debt:${cert.unitId}:${f.id}`)),
          );
          for (const ob of ctx.obligationLedger.list({ kind: 'audit-debt' })) {
            if (ob.status !== 'open' && (provisional.has(ob.id) || ob.id.startsWith('routed-audit:'))) {
              ctx.ledger.upsertObligation(generation, ctx.obligationLedger.reopen(ob.id));
            }
          }

          const verifiedConvergence = await runStage5AuditConvergenceLoop({
            ctx,
            scopeLabel: 'verified',
            initialCommit: verifiedCommit,
            initialTree: verifiedTree,
            parentSpanId: stageSpanId,
            auditFailurePrefix: 'Stage 5 cross-unit audit failed before safe/verified',
            verifyFailurePrefix: 'Stage 5 cold-cache verification failed before safe/verified',
            stallPrefix: 'Stage 5 convergence stalled',
          });

          verifiedCommit = verifiedConvergence.commitOid;
          verifiedTree = verifiedConvergence.treeOid;
          verifiedAuditShards = verifiedConvergence.auditShards;

          ctx.ledger.deleteFlowSnapshot(generation, stage5ScopeFlowId('verified'));
          if (verifiedAuditShards.length > 0) {
            flushStageCheckpointMetadata({
              ctx,
              generation,
              flowId: stage5ScopeFlowId('final'),
              metadataKey: STAGE5_STATE_METADATA_KEY,
              state: Stage5FlowStateSchema.parse({ auditShards: [...verifiedAuditShards] }),
            });
          }

          await settleRemainingObligations(
            ctx,
            verifiedTree,
            hasBehavioralOracleOnTree(ctx, generation, verifiedTree),
            verifiedAuditShards,
          );

          unitCerts = ctx.ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);
          const safePointsBeforeVerified = ctx.ledger.listSafePoints();
          const verifiedObligations = ctx.obligationLedger.list();
          const closure = evaluateObligationClosure({
            obligations: verifiedObligations,
            expectedTreeOid: verifiedTree,
            unitCertificates: unitCerts,
            safePoints: safePointsBeforeVerified,
          });
          if (!closure.closed) {
            throw new Error(
              `Stage 5 Obligation Ledger not closed before safe/verified: ${formatObligationClosureReason(closure)}`,
            );
          }

          const unsettledUnits = openAuditDebtUnits(unitCerts, verifiedObligations, verifiedTree);
          if (unsettledUnits.length > 0) {
            throw new Error(
              `Stage 5 cannot certify safe/verified while provisional unit(s) carry unwaived open audit debt: ${unsettledUnits.join(', ')}`,
            );
          }

          const verifiedSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
            generation,
            name: 'verified',
            kind: 'stage',
            commitOid: verifiedCommit,
            treeOid: verifiedTree,
            unitCerts,
          });
          ctx.progress.onSafePointRecorded(verifiedSp.name, verifiedSp.kind);
          await bestEffortObservability(
            'Stage 5 verified safe-point progress snapshot',
            () => ctx.progress.writeSnapshot(ctx.stateDir),
            ctx.logger,
          );

          finalCommit = verifiedCommit;
          finalTree = verifiedTree;
          return { verifiedCommit, verifiedTree };
        },
      }),

      ...(!stoppedAtVerified
        ? [
            step<PipelineContext>({
              id: 'stage5-finalization',
              name: 'Stage 5: Finalization & safe/final',
              dependsOn: ['stage5-verified-certification'],
              run: async () => {
                const res = await runGuardedStage5Finalization({
                  ctx,
                  generation,
                  verifiedCommit,
                  verifiedTree,
                  verifiedAuditShards,
                  unitCerts,
                  stageSpanId,
                });
                finalCommit = res.finalCommit;
                finalTree = res.finalTree;
                unitCerts = res.unitCerts;
                return { finalCommit, finalTree };
              },
            }),
          ]
        : []),

      step<PipelineContext>({
        id: 'stage5-write-reports',
        name: 'Stage 5: Compute Assurance & Write Reports',
        dependsOn: [stoppedAtVerified ? 'stage5-verified-certification' : 'stage5-finalization'],
        run: async () => {
          const reportGenerator = new ReportGenerator();
          const reportsDir = join(ctx.stateDir, 'reports');
          const mergeMetrics = ctx.mergeQueue.getMetrics();
          const progressSnap = ctx.progress.getSnapshot();

          const terminalStatus = stoppedAtVerified ? 'stopped' : 'completed';
          ctx.ledger.updateRunStatus(generation, terminalStatus);
          if (stoppedAtVerified) {
            ctx.progress.setRunStatus('stopped', 'Stopped cleanly at --until verified');
          } else {
            ctx.progress.setRunStatus('completed');
          }

          const written = await reportGenerator.writeReports(reportsDir, {
            verificationProfileId: verificationProfileId(ctx.spec),
            projectName: ctx.spec.projectName,
            ledger: ctx.ledger,
            obligationLedger: ctx.obligationLedger,
            gitRepo: ctx.gitRepo,
            finalTreeOid: finalTree,
            wallTimeMs: progressSnap.wallTimeMs,
            mergeQueueMetrics: mergeMetrics,
            effectiveParallelWidth: ctx.frozenPlan?.effectiveParallelWidth ?? 0,
            serializationRatio: ctx.frozenPlan?.serializationRatio ?? 0,
          });

          await bestEffortObservability(
            'Stage 5 report progress snapshot',
            () => ctx.progress.writeSnapshot(ctx.stateDir),
            ctx.logger,
          );

          stage5Output = {
            verifiedCommit,
            verifiedTree,
            finalCommit,
            finalTree,
            assuranceLevel: written.report.assuranceLevel,
            assuranceReasons: written.report.assuranceReasons,
            report: written.report,
            reportJsonPath: written.jsonPath,
            reportMarkdownPath: written.markdownPath,
            stoppedAtVerified,
          };
          return stage5Output;
        },
      }),
    ],
    'Stage 5 top-level Cadre certification, finalization, and reporting flow',
  );

  await runCadreFlowUnwrapped(topStage5Flow, ctx, { cancelMessage: 'Stage 5 cancelled' });

  ctx.stage5 = stage5Output!;
  return stage5Output!;
}
