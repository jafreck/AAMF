/**
 * Stage 5 post-`safe/verified` finalization (`e2e-tester`, `doc-writer`,
 * final cross-unit audit, obligation re-verification, and `catchError` rollback).
 *
 * @module pipeline/stages/stage5/finalization
 */

import { formatErrorMessage } from '../../../util/error-policy.js';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  FlowExecutionError,
  FlowRunner,
  catchError,
  defineFlow,
  step,
} from '@cadre-dev/framework/flow';
import { buildUnitPrefix } from '../../../agents/unit-prefix.js';
import { e2eTestGlobs } from '../../../languages/index.js';
import { RemediationBatchSchema, type RemediationBatch, type Stage5AuditShardSnapshot, type UnitCertificate } from '../../../spec/contracts.js';
import {
  buildDiagnosticPack,
  evaluateObligationClosure,
  formatObligationClosureReason,
  openAuditDebtUnits,
} from '../../../verification/index.js';
import { authoredDeltaFromDiffs, normalizeRepoRelativePath } from '../../../workspace/paths.js';
import { publish } from '../../../workspace/publication-gateway.js';
import {
  flushStageCheckpointMetadata,
  hasBehavioralOracleOnTree,
  hasColdCertificationOnTree,
  prepareStageCheckpointForResume,
  readIntegrationTip,
  resolveConvergenceCacheKey,
  rollbackIntegrationToTree,
  runFullVerification,
} from '../../convergence/helpers.js';
import { checkRecordedManifestPolicy } from '../../../verification/workspace/gates.js';
import { isManifestPath, snapshotWithManifestAwareLockfiles } from '../../../workspace/manifests.js';
import { repairFailedColdVerification } from '../../convergence/repair-batch.js';
import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import {
  runStage5AuditConvergenceLoop,
  stage5ScopeFlowId,
} from './convergence-loop.js';
import { restoreObligationSnapshot, settleRemainingObligations } from './obligations.js';
import type { Stage4SourceParityScopes } from './source-parity.js';

export type FinalizationRole = 'e2e-tester' | 'doc-writer';

interface FinalizationResult {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly failingTest?: RemediationBatch['failingTest'];
}

const finalRoleRepairFlowId = (role: FinalizationRole) => `aamf-migration/stage5-final-${role}-repair`;
const DOCUMENTATION_PATHS = ['README.md', 'ARCHITECTURE.md', 'API.md', 'MIGRATION.md', 'migration-notes.md', 'docs/**/*.md'];

export async function runFinalizationRole(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  parentSpanId?: string,
): Promise<FinalizationResult> {
  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind: role === 'e2e-tester' ? 'stage5-e2e' : 'stage5-docs',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 5 ${role}`,
    },
    (roleSpanId) => runFinalizationRoleImpl(ctx, role, description, roleSpanId),
  );
}

async function runFinalizationRoleImpl(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  roleSpanId: string,
): Promise<FinalizationResult> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = 1 + ctx.spec.verification.maxFinalRetries;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const { activeCommit: baseCommit, activeTree: baseTree } = await readIntegrationTip(ctx);

  const scopeLabel = `final-${role}`;
  const ownedGlobs = role === 'e2e-tester' ? e2eTestGlobs(ctx.languagePack) : DOCUMENTATION_PATHS;
  const flowId = finalRoleRepairFlowId(role);
  const metadataKey = 'activeBatch';
  const activeBatch = prepareStageCheckpointForResume({
    ctx, generation, flowId, metadataKey, schema: RemediationBatchSchema.optional(),
    createDefault: () => undefined, stageLabel: `Stage 5 ${scopeLabel}`,
  });
  const persistBatch = (batch: RemediationBatch) => flushStageCheckpointMetadata({ ctx, generation, flowId, metadataKey, state: batch });

  let activeCommit = baseCommit;
  let activeTree = baseTree;
  let failingTest = activeBatch?.failingTest;
  let previousRoleError: string | undefined;

  for (let roleAttempt = 1; !activeBatch && roleAttempt <= maxRoleAttempts; roleAttempt++) {
    const lease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `stage5-${role}-a${roleAttempt}-${randomUUID().slice(0, 8)}`,
      ...(hasCacheSeed ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey } : {}),
    });

    try {
      const extraSections: Record<string, string> = {};
      if (previousRoleError) {
        extraSections['Previous Attempt Feedback'] =
          `Attempt ${roleAttempt - 1} failed (${previousRoleError}). Complete the task cleanly and return a valid \`aamf-json\` block.`;
      }
      const publicUnits = ctx.frozenPlan?.units.filter(unit => unit.isPublicBoundary || unit.externalContract);
      const workspaceUnit = buildUnitPrefix(ctx, publicUnits?.map(unit => unit.id));
      const prompt = await ctx.promptAssembler.assemble({
        role,
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { requiredSections: {
          'Finalization Scope': `${description}\nCreate or update regular files only. Assigned paths: ${ownedGlobs.join(', ')}. List every edit in outputFiles.`,
          ...extraSections,
          'Configured Target Commands': JSON.stringify({
            build: ctx.spec.target.commands.build, test: ctx.spec.target.commands.test,
          }),
        } },
      });

      const launched = await launchStageAgent(ctx, {
        role,
        stage: 5,
        generation,
        prompt,
        workspace: lease,
        subjectTree: baseTree,
        attempt: roleAttempt,
      });

      const defect = role === 'e2e-tester' && !launched.ok && launched.errorKind === 'semantic'
        ? launched.output.notes?.trim() : undefined;
      if (!launched.ok && (!launched.output || !defect || !launched.output.outputFiles.length || ctx.signal?.aborted)) {
        if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
          throw new Error(`Stage 5 ${role} cancelled: ${launched.error}`);
        }
        previousRoleError = launched.error;
        if (roleAttempt >= maxRoleAttempts) {
          throw new Error(`Stage 5 ${role} failed after ${maxRoleAttempts} attempt(s): ${launched.error}`);
        }
        ctx.logger.warn(
          `Stage 5 ${role} failed on attempt ${roleAttempt}/${maxRoleAttempts} (${launched.error}); retrying`,
        );
        continue;
      }

      const outputFiles = launched.output.outputFiles;
      const { treeOid: nextTree, changedManifestPaths, revertedLockfiles } = await snapshotWithManifestAwareLockfiles(
        ctx,
        baseTree,
        lease.path,
        { expectedPaths: outputFiles },
      );

      const diffs = await ctx.gitRepo.diffTrees(baseTree, nextTree);
      const declared = new Set(outputFiles.map(normalizeRepoRelativePath));
      const violations = diffs.filter(({ status, newMode, oldMode, path }) =>
        (status !== 'A' && status !== 'M') || newMode !== '100644' || (status === 'M' && oldMode !== newMode)
        || !declared.has(path) || isManifestPath(path, ctx.languagePack)
        || !ownedGlobs.some(glob => posix.matchesGlob(path, glob)),
      ).map(d => d.path);
      violations.push(...revertedLockfiles);
      if (violations.length) {
        previousRoleError = `Out-of-scope or undeclared edit(s): ${violations.join(', ')}`;
        if (roleAttempt >= maxRoleAttempts) throw new Error(`Stage 5 ${role} ${previousRoleError}`);
        continue;
      }
      if (defect && nextTree === baseTree) throw new Error('Stage 5 e2e-tester reported a defect without a changed test');
      if (nextTree !== baseTree) {
        const rejected = await checkRecordedManifestPolicy(ctx, generation, 5, `final-${role}`, nextTree, changedManifestPaths);
        if (rejected.length > 0) {
          previousRoleError = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
          if (roleAttempt >= maxRoleAttempts) {
            throw new Error(`Stage 5 ${role} violated manifest policy: ${previousRoleError}`);
          }
          ctx.logger.warn(`Stage 5 ${role} rejected before promotion: ${previousRoleError}; retrying`);
          continue;
        }
        if (defect) {
          const commitOid = await ctx.gitRepo.pinAttemptTree(ctx.ledger, scopeLabel, nextTree);
          failingTest = { commitOid, treeOid: nextTree, paths: diffs.map(d => d.path), notes: defect };
          break;
        }
        const promoted = await publish(ctx.gitRepo, ctx.ledger, {
          type: 'administrative', purpose: 'stage-input', request: {
            generation,
            planHash: runPlanHash,
            kind: 'stage',
            expectedParentCommit: baseCommit,
            resultTreeOid: nextTree,
            authoredDelta: authoredDeltaFromDiffs(diffs),
            subject: `aamf: stage5 ${role}`,
          },
        });
        activeCommit = promoted.commitOid;
        activeTree = promoted.treeOid;
      }
      break;
    } finally {
      await lease.release();
    }
  }

  if (!activeBatch && !failingTest && activeTree === baseTree && hasColdCertificationOnTree(ctx, generation, activeTree)) {
    return { commitOid: activeCommit, treeOid: activeTree };
  }
  if (activeBatch && activeBatch.lastPromotedCommit !== activeCommit
    && activeBatch.packages.some((pkg) => pkg.status === 'promoted')
    && activeBatch.packages.every((pkg) => pkg.status !== 'pending')
    && await ctx.gitRepo.isAncestor(activeBatch.lastPromotedCommit, activeCommit)) {
    // A later finalization step already advanced past this completed repair.
    return { commitOid: activeCommit, treeOid: activeTree, failingTest };
  }
  const verify = activeBatch ? undefined : await runFullVerification(ctx, failingTest?.commitOid ?? activeCommit, failingTest?.treeOid ?? activeTree, scopeLabel, {
    stage: 5, warmCache: false, parentSpanId: roleSpanId,
  });
  if (failingTest && verify && !verify.results.some(gate => !gate.passed && gate.evidence?.['gateKind'] === 'test'
    && gate.evidence['testEvidenceStatus'] === 'verified' && Number(gate.evidence['testsFailed']) > 0)) {
    throw new Error(`Stage 5 e2e-tester defect not reproduced by a failing test on ${failingTest.treeOid}`);
  }
  if (verify?.passed) return { commitOid: activeCommit, treeOid: activeTree };
  if (!activeBatch && maxRoleAttempts <= 1) {
    throw new Error(`Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s): ${buildDiagnosticPack(verify?.results ?? []).summary}`);
  }
  const repaired = await repairFailedColdVerification({
    ctx, stage: 5, scopeLabel, commitOid: activeCommit, treeOid: activeTree, activeBatch, failingTest,
    globalRound: 1, maxAttempts: Math.max(1, maxRoleAttempts - 1), initialResults: verify?.results ?? [],
    findingHistory: {}, onPersist: persistBatch, parentSpanId: roleSpanId,
  });
  if (repaired.promotedCount === 0) {
    throw new Error(`Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s): ${repaired.batch.packages.map((pkg) => pkg.failureReason).join('; ')}`);
  }
  return { commitOid: repaired.commitOid, treeOid: repaired.treeOid, failingTest };
}

export async function runGuardedStage5Finalization(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly verifiedAuditShards: readonly Stage5AuditShardSnapshot[];
  readonly sourceParityScopes: Stage4SourceParityScopes;
  readonly unitCerts: UnitCertificate[];
  readonly stageSpanId: string;
}): Promise<{
  readonly finalCommit: string;
  readonly finalTree: string;
  readonly unitCerts: UnitCertificate[];
}> {
  const { ctx, generation, verifiedCommit, verifiedTree, verifiedAuditShards, stageSpanId } = input;
  let finalCommit = verifiedCommit;
  let finalTree = verifiedTree;
  let failingTest: RemediationBatch['failingTest'];
  let unitCerts = [...input.unitCerts];
  let finalizationSucceeded = false;
  let finalizationError: Error | undefined;
  let rollbackError: unknown;
  const preFinalObligations = ctx.obligationLedger.list();
  let mutatedObligationsInFinal = false;

  const roleStep = (role: FinalizationRole, description: string, dependsOn: string[]) =>
    step<PipelineContext>({
      id: `stage5-final-${role}`,
      name: `Stage 5: ${role}`,
      dependsOn,
      run: async () => {
        const result = await runFinalizationRole(ctx, role, description, stageSpanId);
        if (role === 'e2e-tester') failingTest = result.failingTest;
        finalCommit = result.commitOid;
        finalTree = result.treeOid;
        return result;
      },
    });

  const finalizationNodes = [
    roleStep('e2e-tester', 'Author and execute cross-unit end-to-end integration tests.', []),
    roleStep('doc-writer', 'Generate migration documentation, architecture overview, and usage notes.', [
      'stage5-final-e2e-tester',
    ]),
    step<PipelineContext>({
      id: 'stage5-final-audit',
      name: 'Stage 5: Final Cross-Unit Audit',
      dependsOn: ['stage5-final-doc-writer'],
      run: async () => {
        let finalAuditShards = verifiedAuditShards;
        if (finalTree !== verifiedTree) {
          const finalConvergence = await runStage5AuditConvergenceLoop({
            ctx,
            scopeLabel: 'final',
            initialCommit: finalCommit,
            initialTree: finalTree,
            sourceParityScopes: input.sourceParityScopes,
            parentSpanId: stageSpanId,
            ...(verifiedAuditShards.length > 0 ? { initialAuditShards: verifiedAuditShards } : {}),
            resetInvalidatedShardsFromTree: verifiedTree,
            auditFailurePrefix: 'Stage 5 final cross-unit audit failed',
            verifyFailurePrefix: 'Stage 5 final verification failed',
            stallPrefix: 'Stage 5 final cross-unit audit failed (convergence stalled)',
          });
          finalCommit = finalConvergence.commitOid;
          finalTree = finalConvergence.treeOid;
          finalAuditShards = finalConvergence.auditShards;

          unitCerts = ctx.ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);
          const safePointsBeforeFinal = ctx.ledger.listSafePoints();
          const preFinalClosure = evaluateObligationClosure({
            obligations: ctx.obligationLedger.list(),
            expectedTreeOid: finalTree,
            unitCertificates: unitCerts,
            safePoints: safePointsBeforeFinal,
          });
          if (!preFinalClosure.closed) {
            mutatedObligationsInFinal = true;
            await settleRemainingObligations(
              ctx,
              finalTree,
              hasBehavioralOracleOnTree(ctx, generation, finalTree),
              finalAuditShards,
              { reverifyIds: new Set(preFinalClosure.mismatchedTreeIds) },
            );
          }
          const finalObligations = ctx.obligationLedger.list();
          const finalClosure = evaluateObligationClosure({
            obligations: finalObligations,
            expectedTreeOid: finalTree,
            unitCertificates: unitCerts,
            safePoints: safePointsBeforeFinal,
          });
          if (!finalClosure.closed) {
            throw new Error(
              `Stage 5 Obligation Ledger not closed before safe/final: ${formatObligationClosureReason(finalClosure)}`,
            );
          }
          const finalUnsettledUnits = openAuditDebtUnits(unitCerts, finalObligations, finalTree);
          if (finalUnsettledUnits.length > 0) {
            throw new Error(
              `Stage 5 cannot certify safe/final while provisional unit(s) carry unwaived open audit debt: ${finalUnsettledUnits.join(', ')}`,
            );
          }
        }
        if (failingTest) {
          const changes = await ctx.gitRepo.diffTrees(failingTest.treeOid, finalTree);
          const changedTest = changes.find(change => failingTest?.paths.includes(change.path));
          if (changedTest) throw new Error(`Stage 5 finalization changed a reproduced E2E test: ${changedTest.path}`);
        }
        ctx.ledger.deleteFlowSnapshot(generation, stage5ScopeFlowId('final'));
        finalizationSucceeded = true;
        return { finalCommit, finalTree };
      },
    }),
  ];

  const finalizationFlow = defineFlow<PipelineContext>('stage5-finalization', [
    catchError<PipelineContext>({
      id: 'stage5-finalization-guard',
      try: finalizationNodes,
      catch: (_execCtx, err) => {
        finalizationError = err instanceof FlowExecutionError && err.cause instanceof Error ? err.cause : err;
        return { failed: true };
      },
      finally: [
        step<PipelineContext>({
          id: 'stage5-finalization-rollback-if-needed',
          run: async () => {
            if (!finalizationSucceeded) {
              if (mutatedObligationsInFinal) {
                restoreObligationSnapshot(ctx, generation, preFinalObligations);
                mutatedObligationsInFinal = false;
              }
              try {
                await rollbackIntegrationToTree(ctx, verifiedTree, 'final', { stage: 5, clearScopeState: true });
                ctx.ledger.deleteFlowSnapshot(generation, finalRoleRepairFlowId('e2e-tester'));
                ctx.ledger.deleteFlowSnapshot(generation, finalRoleRepairFlowId('doc-writer'));
              } catch (error) {
                rollbackError = error;
              }
            }
          },
        }),
      ],
    }),
  ]);

  const finalRunner = new FlowRunner<PipelineContext>();
  const finalFlowRes = await finalRunner.run(finalizationFlow, ctx, { signal: ctx.signal });
  if (rollbackError && finalizationError) {
    throw new AggregateError(
      [finalizationError, rollbackError],
      `${finalizationError.message}; ${formatErrorMessage(rollbackError)}`,
    );
  }
  if (rollbackError) throw rollbackError;
  if (finalizationError) throw finalizationError;
  if (!finalizationSucceeded || finalFlowRes.status === 'cancelled' || ctx.signal?.aborted) {
    if (finalFlowRes.error) {
      throw finalFlowRes.error.cause instanceof Error ? finalFlowRes.error.cause : finalFlowRes.error;
    }
    throw new Error('Stage 5 finalization cancelled');
  }

  await ctx.gitRepo.recordSafePoint(ctx.ledger, {
    generation,
    name: 'final',
    kind: 'stage',
    commitOid: finalCommit,
    treeOid: finalTree,
    unitCerts,
  });
  ctx.ledger.deleteFlowSnapshot(generation, finalRoleRepairFlowId('e2e-tester'));
  ctx.ledger.deleteFlowSnapshot(generation, finalRoleRepairFlowId('doc-writer'));

  return { finalCommit, finalTree, unitCerts };
}
