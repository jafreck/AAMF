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

import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineFlow, step, type FlowExecutionContext } from '@cadre-dev/framework/flow';
import {
  Stage4FlowStateSchema,
  type CompilationUnitSpec,
  type GateFinding,
  type GateResult,
  type Stage4FlowState,
  type UnitCertificate,
} from '../../../spec/contracts.js';
import { resolveSourceAssetRole } from '../../../spec/schema.js';
import { bestEffortCleanup, bestEffortObservability } from '../../../util/error-policy.js';
import {
  extractStage4FailureItems,
  formatFullStage4Diagnostics,
} from '../../../verification/workspace/diagnostics.js';
import { materializeDeclaredAssets } from '../../../workspace/assets.js';
import { authoredDeltaFromDiffs } from '../../../workspace/paths.js';
import {
  ConvergenceRounds,
  flushStageCheckpointMetadata,
  prepareStageCheckpointForResume,
  readIntegrationTip,
  resolveConvergenceCacheKey,
} from '../../convergence/helpers.js';
import { resumeRemediationBatch } from '../../convergence/remediation.js';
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
import {
  reconcileStage4PendingHandoff,
  type ReconcileStage4PendingHandoffResult,
} from './handoff.js';
import {
  buildStage4FailureManifestJson,
  formatStage4FailureSummaryMarkdown,
} from './waves.js';

export { reconcileStage4PendingHandoff, type ReconcileStage4PendingHandoffResult };

export const STAGE4_FLOW_ID = 'aamf-migration/stage4';
export const STAGE4_STATE_METADATA_KEY = 'stage4State';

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
  const { maxAttempts } = rounds;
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

  const pendingSerialHandoff = ctx.ledger.loadStage4PendingHandoff(generation, scopeLabel);
  if (pendingSerialHandoff) {
    ctx.logger.info(
      `Stage 4 (${scopeLabel}): restored ${pendingSerialHandoff.blockedFindings.length} pending ownership-blocked finding(s) from round ${pendingSerialHandoff.sourceRound}`,
    );
  }

  const holder: Stage4LoopStateHolder = {
    flowState: prepareStageCheckpointForResume({
      ctx,
      generation,
      flowId: STAGE4_FLOW_ID,
      metadataKey: STAGE4_STATE_METADATA_KEY,
      schema: Stage4FlowStateSchema,
      createDefault: createDefaultStage4FlowState,
      stageLabel: 'Stage 4',
      keepCompletedId: (id) => id.endsWith('/stage4-materialize-assets'),
    }),
    lastVerifyOutcome: undefined,
    pendingSerialHandoff,
  };
  let stage4Output: Stage4Output | undefined;

  const checkpointState = (
    execCtx: FlowExecutionContext<PipelineContext>,
    batch?: Stage4FlowState['activeBatch'],
  ): void => {
    const state = Stage4FlowStateSchema.parse(batch ? { ...holder.flowState, activeBatch: batch } : holder.flowState);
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

      step<PipelineContext>({
        id: 'stage4-resume-active-batch',
        name: 'Stage 4: Resume Active Remediation Batch',
        dependsOn: ['stage4-materialize-assets'],
        run: async (execCtx) => {
          const batch = holder.flowState.activeBatch;
          holder.flowState = {
            ...holder.flowState,
            activeBatch: undefined,
            previousFailureSig: undefined,
            consecutiveSameFailureWithEdits: 0,
            consecutiveZeroEditRounds: 0,
            converged: false,
          };
          let resumed = false;
          if (batch?.packages.some((pkg) => pkg.status === 'pending')) {
            const { activeCommit, activeTree } = await currentTip();
            const result = await resumeRemediationBatch(
              {
                ctx,
                stage: 4,
                scopeLabel,
                commitOid: activeCommit,
                treeOid: activeTree,
                findingHistory: holder.flowState.findingHistory,
                onPersist: (updated) => checkpointState(execCtx, updated),
                parentSpanId: stageSpanId,
              },
              batch,
            );
            resumed = result !== undefined;
            if (result?.promotedCount) integration.advance(result.commitOid, result.treeOid);
          }
          checkpointState(execCtx);
          return { resumed };
        },
      }),

      buildStage4ConvergenceLoop({
        ctx,
        scopeLabel,
        generation,
        runPlanHash,
        rounds,
        cacheKey,
        hasCacheSeed,
        stage4DiagRoot,
        integration,
        currentTip,
        holder,
        checkpointState,
        collectOracleFindings: collectOracleRemediationFindings,
        writeRoundDiagnostics: async ({
          diagLogPath,
          failureSummaryPath,
          failureManifestPath,
          roundResults,
          failurePartition,
        }) => {
          await Promise.all([
            writeFile(diagLogPath, formatFullStage4Diagnostics(roundResults), 'utf-8'),
            writeFile(failureSummaryPath, formatStage4FailureSummaryMarkdown(failurePartition, roundResults), 'utf-8'),
            writeFile(
              failureManifestPath,
              `${JSON.stringify(buildStage4FailureManifestJson(failurePartition, roundResults), null, 2)}\n`,
              'utf-8',
            ),
          ]);
        },
      }),

      step<PipelineContext>({
        id: 'stage4-record-safe-oracle',
        name: 'Stage 4: Record safe/oracle',
        dependsOn: ['stage4-convergence-loop'],
        run: async () => {
          if (!holder.flowState.converged) {
            throw new Error(`Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s)`);
          }
          if (holder.pendingSerialHandoff) {
            ctx.ledger.clearStage4PendingHandoff(generation, scopeLabel);
            holder.pendingSerialHandoff = undefined;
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
            operatorOraclePassed: holder.flowState.operatorOraclePassed,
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
