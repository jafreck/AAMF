/**
 * Stage 5: Cross-Unit Parity Audit, Certification & Finalization
 * (`safe/verified` -> `safe/final`).
 *
 * Hydrates durably from SQLite (`safe_points`, `gate_results`, and Cadre
 * `flow_snapshots`) + the run.db head — never reads `ctx.stage4`.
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
import { parseScalarWithSchema, Stage5AssuranceReceiptSchema } from '../../../workspace/ledger-schemas.js';
import {
  flushStageCheckpointMetadata,
  hasColdCertificationOnTree,
  readIntegrationTip,
  verificationProfileId,
} from '../../convergence/helpers.js';
import {
  runCadreFlowUnwrapped,
  runWithSpan,
  type PipelineContext,
  type WorkspaceStageInput,
} from '../../runtime/context.js';
import { parseStopBoundary, type Stage5Output } from '../../runtime/contracts.js';
import {
  STAGE5_STATE_METADATA_KEY,
  runStage5AuditConvergenceLoop,
  stage5ScopeFlowId,
} from './convergence-loop.js';
import { runGuardedStage5Finalization } from './finalization.js';
import { requireClosedObligations, settleRemainingObligations } from './obligations.js';
import { createSourceParityEvidenceCheck, registerStage4SourceParity, sourceParityWitnessVerdict } from './source-parity.js';

export {
  STAGE5_STATE_METADATA_KEY,
  settleRemainingObligations,
  stage5ScopeFlowId,
};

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
    async (stageSpanId, setResult) => {
      const output = await runStage5Impl(ctx, stageSpanId, input);
      setResult({ meta: { assurance: parseScalarWithSchema({
        assuranceLevel: output.report.assuranceLevel,
        assuranceReasons: output.report.assuranceReasons,
        obligationClosed: output.report.obligations.closure.closed,
        treeOid: output.report.finalTreeOid,
        sourceRevision: output.report.revision,
      }, Stage5AssuranceReceiptSchema, 'Stage 5 assurance') } });
      return output;
    },
  );
}

async function runStage5Impl(
  ctx: PipelineContext,
  stageSpanId: string,
  input?: WorkspaceStageInput,
): Promise<Stage5Output> {
  ctx.logger.info('Starting Stage 5: Cross-Unit Parity Audit, Certification & Finalization');

  const generation = ctx.getGeneration();
  const boundary = parseStopBoundary(ctx.until);

  let { activeCommit: verifiedCommit, activeTree: verifiedTree } = input?.integration
    ? { activeCommit: input.integration.commitOid, activeTree: input.integration.treeOid }
    : await readIntegrationTip(ctx);
  const existingVerifiedSp = ctx.ledger.getSafePoint('verified');
  const recovery = ctx.ledger.getRecovery();
  const existingFinal = ctx.ledger.getActiveLineSafePoint('final');
  const accepted = existingFinal?.generation === generation ? existingFinal : undefined;
  const pending = ctx.ledger.getFinalization(generation);
  if (pending) {
    ctx.ledger.openFinalization(generation, { verifiedCommit, verifiedTree, profileId: verificationProfileId(ctx.spec) });
  }
  if (accepted) {
    // SQLite may have accepted the final tree immediately before a crash writing reports or the outer checkpoint.
    if (accepted.commitOid !== verifiedCommit || accepted.treeOid !== verifiedTree
      || existingVerifiedSp?.generation !== generation
      || !await ctx.gitRepo.isAncestor(existingVerifiedSp.commitOid, accepted.commitOid)
      || !hasColdCertificationOnTree(ctx, generation, accepted.treeOid)) {
      throw new Error('Stage 5 accepted finalization no longer matches the current integration or verification profile');
    }
    requireClosedObligations(ctx, 'final', accepted.treeOid, accepted.unitCerts);
    verifiedCommit = existingVerifiedSp.commitOid;
    verifiedTree = existingVerifiedSp.treeOid;
  }
  const sourceParityScopes = await registerStage4SourceParity(ctx, verifiedCommit, pending || accepted ? 'validate' : 'register');
  const evidenceTree = accepted?.treeOid ?? verifiedTree;
  const checkParityEvidence = createSourceParityEvidenceCheck(ctx, evidenceTree);

  const rewoundToVerified =
    recovery?.kind === 'rewind' && recovery.target === 'verified' && recovery.generation === generation
    && recovery.commitOid === verifiedCommit && recovery.targetCommit === existingVerifiedSp?.commitOid;
  const alreadyAtCurrentGenVerified =
    existingVerifiedSp !== undefined
    && existingVerifiedSp.treeOid === verifiedTree
    && (existingVerifiedSp.generation === generation || rewoundToVerified)
    && hasColdCertificationOnTree(ctx, existingVerifiedSp.generation, verifiedTree)
    && (await Promise.all(ctx.obligationLedger.list({ kind: 'stage4-source-parity' }).map(async (ob) =>
      ob.evidenceTreeOid === evidenceTree && await checkParityEvidence(ob, sourceParityWitnessVerdict(ob), sourceParityScopes.get(ob.id)),
    ))).every(Boolean);
  if ((pending || accepted) && !alreadyAtCurrentGenVerified) throw new Error('Stage 5 finalization lost its verified base');

  let verifiedAuditShards: readonly Stage5AuditShardSnapshot[] = [];
  let unitCerts: UnitCertificate[] = ctx.ledger
    .listUnits()
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);

  let finalCommit = accepted?.commitOid ?? verifiedCommit;
  let finalTree = accepted?.treeOid ?? verifiedTree;
  const stoppedAtVerified = boundary.kind === 'verified';
  let stage5Output: Stage5Output | undefined;

  const topStage5Flow = defineFlow<PipelineContext>(
    STAGE5_TOP_FLOW_ID,
    [
      step<PipelineContext>({
        id: 'stage5-verified-certification',
        name: 'Stage 5: Cross-Unit Parity Audit & safe/verified',
        run: async () => {
          if (accepted) return { verifiedCommit, verifiedTree, skipped: true };
          if (alreadyAtCurrentGenVerified) {
            const sourceGen = existingVerifiedSp.generation;
            if (rewoundToVerified && sourceGen !== generation) {
              ctx.ledger.reuseVerifiedSafePoint(generation, verifiedTree);
              await ctx.gitRepo.recordSafePoint(ctx.ledger, {
                generation,
                name: 'verified',
                kind: 'stage',
                commitOid: verifiedCommit,
                treeOid: verifiedTree,
                unitCerts,
              });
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
          ctx.obligationLedger.edit(generation, draft => {
            for (const ob of draft.list({ kind: 'audit-debt' })) {
              if (ob.status !== 'open' && (provisional.has(ob.id) || ob.id.startsWith('routed-audit:'))) {
                draft.reopen(ob.id);
              }
            }
          });

          const verifiedConvergence = await runStage5AuditConvergenceLoop({
            ctx,
            scopeLabel: 'verified',
            initialCommit: verifiedCommit,
            initialTree: verifiedTree,
            sourceParityScopes,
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

          await settleRemainingObligations(ctx, verifiedTree, verifiedAuditShards);

          unitCerts = ctx.ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);
          requireClosedObligations(ctx, 'verified', verifiedTree, unitCerts);

          await ctx.gitRepo.recordSafePoint(ctx.ledger, {
            generation,
            name: 'verified',
            kind: 'stage',
            commitOid: verifiedCommit,
            treeOid: verifiedTree,
            unitCerts,
          });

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
                if (accepted) return { finalCommit, finalTree };
                const res = await runGuardedStage5Finalization({
                  ctx,
                  generation,
                  verifiedCommit,
                  verifiedTree,
                  verifiedAuditShards,
                  sourceParityScopes,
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

          const written = await reportGenerator.writeReports(reportsDir, {
            verificationProfileId: verificationProfileId(ctx.spec),
            projectName: ctx.spec.projectName,
            ledger: ctx.ledger,
            finalTreeOid: finalTree,
          });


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

  return stage5Output!;
}
