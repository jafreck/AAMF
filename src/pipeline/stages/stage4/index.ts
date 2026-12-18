/**
 * Stage 4: Functional & Oracle Convergence (`safe/oracle`).
 *
 * Decomposed into real checkpointed Cadre steps (`aamf-migration/stage4`) with
 * explicit serializable `Stage4FlowState` stored in Cadre checkpoint metadata:
 *   1. `stage4-materialize-assets`: materialize missing `deliverable` assets.
 *   2. `stage4-resume-active-batch`: drain any interrupted flat remediation batch.
 *   3. `stage4-convergence-loop`: discrete `stage4-verify`, `stage4-cold-certify`,
 *      and `stage4-remediate` steps (one durable batch of disjoint write scopes).
 *   4. `stage4-record-safe-oracle`: clear transient state and record `safe/oracle`.
 *
 * @module pipeline/stages/stage4
 */

import { randomUUID } from 'node:crypto';
import { defineFlow, step, type FlowExecutionContext } from '@cadre-dev/framework/flow';
import {
  Stage4FlowStateSchema,
  type Stage4FlowState,
  type UnitCertificate,
} from '../../../spec/contracts.js';
import { resolveSourceAssetRole } from '../../../spec/schema.js';
import { requireSourceSnapshot } from '../../../analysis/source-index.js';
import { materializeDeclaredAssets } from '../../../workspace/assets.js';
import { authoredDeltaFromDiffs } from '../../../workspace/paths.js';
import { publish } from '../../../workspace/publication-gateway.js';
import {
  ConvergenceRounds,
  flushStageCheckpointMetadata,
  prepareStageCheckpointForResume,
  readIntegrationTip,
} from '../../convergence/helpers.js';
import { remediationHistory, resumeRemediationBatch } from '../../convergence/repair-batch.js';
import {
  IntegrationCursor,
  runWithSpan,
  type PipelineContext,
  type WorkspaceStageInput,
} from '../../runtime/context.js';
import type { Stage4Output } from '../../runtime/contracts.js';
import {
  buildStage4ConvergenceLoop,
  type Stage4LoopStateHolder,
} from './convergence-loop.js';

export const STAGE4_FLOW_ID = 'aamf-migration/stage4';
export const STAGE4_STATE_METADATA_KEY = 'stage4State';

function createDefaultStage4FlowState(): Stage4FlowState {
  return Stage4FlowStateSchema.parse({});
}

/**
 * Execute Stage 4: Functional & Oracle Convergence (`safe/oracle`).
 */
export async function runStage4(ctx: PipelineContext, input?: WorkspaceStageInput): Promise<Stage4Output> {
  return runWithSpan(
    ctx,
    { stage: 4, kind: 'stage', label: 'Stage 4: Functional & Oracle Convergence' },
    (stageSpanId) => runStage4Impl(ctx, stageSpanId, input),
  );
}

async function runStage4Impl(
  ctx: PipelineContext,
  stageSpanId: string,
  input?: WorkspaceStageInput,
): Promise<Stage4Output> {
  ctx.logger.info('Starting Stage 4: Functional & Oracle Convergence (safe/oracle)');

  const scopeLabel = 'oracle';
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const rounds = new ConvergenceRounds(ctx, scopeLabel, stageSpanId);
  const { maxAttempts } = rounds;
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const integration = new IntegrationCursor(async () => {
    const tip = await readIntegrationTip(ctx);
    return { commitOid: tip.activeCommit, treeOid: tip.activeTree };
  }, input?.integration);
  const currentTip = async () => {
    const tip = await integration.read();
    return { activeCommit: tip.commitOid, activeTree: tip.treeOid };
  };

  const flowState = prepareStageCheckpointForResume({
    ctx,
    generation,
    flowId: STAGE4_FLOW_ID,
    metadataKey: STAGE4_STATE_METADATA_KEY,
    schema: Stage4FlowStateSchema,
    createDefault: createDefaultStage4FlowState,
    stageLabel: 'Stage 4',
    keepCompletedId: (id) => id.endsWith('/stage4-materialize-assets'),
  });
  const holder: Stage4LoopStateHolder = {
    flowState,
    findingHistory: remediationHistory(ctx, 4, scopeLabel, flowState.lastBatchId),
    lastVerifyOutcome: undefined,
  };
  let stage4Output: Stage4Output | undefined;

  const checkpointState = (
    execCtx: FlowExecutionContext<PipelineContext>,
    batch?: Stage4FlowState['activeBatch'],
  ): void => {
    const state = Stage4FlowStateSchema.parse(batch ? {
      ...holder.flowState, activeBatch: { batchId: batch.batchId, executionSpanId: batch.executionSpanId },
    } : holder.flowState);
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
              requireSourceSnapshot(ctx.sourceIndex),
              targetAssets,
              assetLease.path,
              ctx.logger,
            );
            if (copied.length > 0) {
              const nextTree = await ctx.gitRepo.writeTreeFromDir(assetLease.path, ctx.excludeMatcher);
              if (nextTree !== activeTree) {
                const diffs = await ctx.gitRepo.diffTrees(activeTree, nextTree);
                const promoted = await publish(ctx.gitRepo, ctx.ledger, {
                  type: 'administrative', purpose: 'stage-input', request: {
                    generation,
                    planHash: runPlanHash,
                    kind: 'stage',
                    expectedParentCommit: activeCommit,
                    resultTreeOid: nextTree,
                    authoredDelta: authoredDeltaFromDiffs(diffs),
                    subject: 'aamf: materialize declared source assets',
                  },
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

      step<PipelineContext>({
        id: 'stage4-resume-active-batch',
        name: 'Stage 4: Resume Active Remediation Batch',
        dependsOn: ['stage4-materialize-assets'],
        run: async (execCtx) => {
          const batch = holder.flowState.activeBatch;
          holder.flowState = {
            ...holder.flowState,
            activeBatch: undefined,
            converged: false,
          };
          let resumed = false;
          if (batch) {
            const { activeCommit, activeTree } = await currentTip();
            const result = await resumeRemediationBatch(
              {
                ctx,
                stage: 4,
                scopeLabel,
                commitOid: activeCommit,
                treeOid: activeTree,
                findingHistory: holder.findingHistory,
                onPersist: (updated) => checkpointState(execCtx, updated),
                parentSpanId: stageSpanId,
              },
              batch,
            );
            resumed = result !== undefined;
            if (result) {
              if (result.promotedCount > 0) integration.advance(result.commitOid, result.treeOid);
              const progress = ctx.migrationPolicy.repair.convergence.progress(holder.flowState.consecutiveZeroEditRounds, result.promotedCount > 0 || result.expandedScope);
              holder.flowState = {
                ...holder.flowState,
                lastBatchId: result.batch.batchId,
                consecutiveZeroEditRounds: progress.consecutiveZeroEditRounds,
              };
            }
          }
          checkpointState(execCtx);
          return { resumed };
        },
      }),

      buildStage4ConvergenceLoop({
        ctx,
        scopeLabel,
        rounds,
        hasCacheSeed,
        integration,
        currentTip,
        holder,
        checkpointState,
      }),

      step<PipelineContext>({
        id: 'stage4-record-safe-oracle',
        name: 'Stage 4: Record safe/oracle',
        dependsOn: ['stage4-convergence-loop'],
        run: async () => {
          if (!holder.flowState.converged) {
            throw new Error(`Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s)`);
          }
          const { activeCommit, activeTree } = await currentTip();
          if (input?.integration) await integration.assertAuthoritative();
          if (activeTree !== holder.flowState.lastColdCertifiedTree) {
            throw new Error('Stage 4 integration changed after cold certification; resume to verify the new tree');
          }
          const unitCerts: UnitCertificate[] = ctx.ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);

          await ctx.gitRepo.recordSafePoint(ctx.ledger, {
            generation,
            name: 'oracle',
            kind: 'stage',
            commitOid: activeCommit,
            treeOid: activeTree,
            unitCerts,
          });

          stage4Output = {
            oracleCommit: activeCommit,
            oracleTree: activeTree,
            operatorOraclePassed: holder.flowState.operatorOraclePassed,
          };
          return stage4Output;
        },
      }),
    ],
    'Stage 4 checkpointed Cadre oracle convergence flow',
  );

  await rounds.run(stage4Flow, `Stage 4 verification (${scopeLabel}) cancelled`);
  if (!stage4Output) {
    throw new Error(`Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s)`);
  }

  ctx.ledger.deleteFlowSnapshot(generation, STAGE4_FLOW_ID);
  return stage4Output;
}
