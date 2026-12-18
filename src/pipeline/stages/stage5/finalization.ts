/**
 * Stage 5 post-`safe/verified` finalization (`e2e-tester`, `doc-writer`,
 * final cross-unit audit, obligation re-verification, and `catchError` rollback).
 *
 * @module pipeline/stages/stage5/finalization
 */

import { formatErrorMessage } from '../../../util/error-policy.js';
import { randomUUID } from 'node:crypto';
import {
  FlowExecutionError,
  FlowRunner,
  catchError,
  defineFlow,
  step,
} from '@cadre-dev/framework/flow';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import type { Stage5AuditShardSnapshot, UnitCertificate } from '../../../spec/contracts.js';
import {
  buildDiagnosticPack,
  evaluateObligationClosure,
  formatObligationClosureReason,
  openAuditDebtUnits,
} from '../../../verification/index.js';
import { formatFullStage4Diagnostics } from '../../../verification/workspace/diagnostics.js';
import { authoredDeltaFromDiffs } from '../../../workspace/paths.js';
import { publish } from '../../../workspace/publication-gateway.js';
import {
  hasBehavioralOracleOnTree,
  hasColdCertificationOnTree,
  readIntegrationTip,
  resolveConvergenceCacheKey,
  rollbackIntegrationToTree,
  runFullVerification,
} from '../../convergence/helpers.js';
import { checkRecordedManifestPolicy, snapshotWithManifestAwareLockfiles } from '../../convergence/policy.js';
import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { MAX_STAGE5_REPAIR_DIAG_CHARS } from './cold-repair.js';
import {
  runStage5AuditConvergenceLoop,
  stage5ScopeFlowId,
} from './convergence-loop.js';
import { restoreObligationSnapshot, settleRemainingObligations } from './obligations.js';

export type FinalizationRole = 'e2e-tester' | 'doc-writer';

export async function runFinalizationRole(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  parentSpanId?: string,
): Promise<{ readonly commitOid: string; readonly treeOid: string }> {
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
): Promise<{ readonly commitOid: string; readonly treeOid: string }> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = 1 + ctx.spec.verification.maxFinalRetries;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const { activeCommit: baseCommit, activeTree: baseTree } = await readIntegrationTip(ctx);

  let activeCommit = baseCommit;
  let activeTree = baseTree;
  let previousRoleError: string | undefined;

  for (let roleAttempt = 1; roleAttempt <= maxRoleAttempts; roleAttempt++) {
    const lease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `stage5-${role}-a${roleAttempt}-${randomUUID().slice(0, 8)}`,
      ...(hasCacheSeed ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey } : {}),
    });

    try {
      const extraSections: Record<string, string> = { 'Finalization Scope': description };
      if (previousRoleError) {
        extraSections['Previous Attempt Feedback'] =
          `Attempt ${roleAttempt - 1} failed (${previousRoleError}). Complete the task cleanly and return a valid \`aamf-json\` block.`;
      }
      const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
      const prompt = await ctx.promptAssembler.assemble({
        role,
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { extraSections },
      });

      const launched = await launchStageAgent(ctx, {
        role,
        stage: 5,
        generation,
        prompt,
        workspace: lease,
        attempt: roleAttempt,
      });

      if (!launched.ok) {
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

      const { treeOid: nextTree, changedManifestPaths } = await snapshotWithManifestAwareLockfiles(
        ctx,
        baseTree,
        lease.path,
        { expectedPaths: launched.output.outputFiles },
      );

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
        const diffs = await ctx.gitRepo.diffTrees(baseTree, nextTree);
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

  if (activeTree === baseTree && hasColdCertificationOnTree(ctx, generation, activeTree)) {
    return { commitOid: activeCommit, treeOid: activeTree };
  }

  const scopeLabel = `final-${role}`;

  for (let attempt = 1; attempt <= maxRoleAttempts; attempt++) {
    let verifyRes = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
      stage: 5,
      warmCache: attempt > 1 && hasCacheSeed,
      parentSpanId: roleSpanId,
    });

    if (
      verifyRes.passed
      && attempt > 1
      && hasCacheSeed
      && !hasColdCertificationOnTree(ctx, generation, activeTree)
    ) {
      verifyRes = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
        stage: 5,
        warmCache: false,
        parentSpanId: roleSpanId,
      });
    }
    if (verifyRes.passed) {
      return { commitOid: activeCommit, treeOid: activeTree };
    }

    const pack = buildDiagnosticPack(verifyRes.results);
    if (attempt >= maxRoleAttempts) {
      throw new Error(`Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s): ${pack.summary}`);
    }

    const repairLease = await ctx.worktreePool.acquire(activeCommit, {
      leaseId: `stage5-resolver-${scopeLabel}-a${attempt}-${randomUUID().slice(0, 6)}`,
      ...(hasCacheSeed ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey } : {}),
    });
    try {
      const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: {
          extraSections: {
            'Stage 5 Post-Finalization Repair Contract': [
              `The Stage 5 \`${role}\` pass introduced a build, lint, test, or oracle regression.`,
              'Fix the regression cleanly while preserving the finalization changes and all existing tests/oracles. **Do NOT emit `apiChangeRequest`.**',
            ].join('\n'),
          },
        },
        diagnosticPack: {
          attempt,
          reason: `Stage 5 post-${role} verification failed (attempt ${attempt}/${maxRoleAttempts})`,
          commandOutput: formatFullStage4Diagnostics(verifyRes.results, MAX_STAGE5_REPAIR_DIAG_CHARS) || pack.summary,
          findings: pack.findings,
        },
      });
      const resolved = await runWithSpan(
        ctx,
        {
          stage: 5,
          kind: 'stage5-resolver',
          parentSpanId: roleSpanId,
          label: `Stage 5 post-${role} repair ${attempt}`,
          meta: { scopeLabel, attempt },
        },
        async () => {
          return launchStageAgent(ctx, {
            role: 'resolver',
            stage: 5,
            generation,
            prompt,
            workspace: repairLease,
            attempt,
          });
        },
      );
      if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Stage 5 post-${role} repair cancelled: ${resolved.error}`);
      }
      if (!resolved.ok && !(resolved.errorKind === 'semantic' && resolved.output)) {
        throw new Error(`Stage 5 post-${role} repair failed: ${resolved.error}`);
      }
      const snap = await snapshotWithManifestAwareLockfiles(ctx, activeTree, repairLease.path, {
        findings: verifyRes.results.flatMap((g) => g.findings),
      });
      if (snap.treeOid === activeTree) {
        throw new Error(`Stage 5 post-${role} verification failed (resolver produced zero edits): ${pack.summary}`);
      }
      const rejected = await checkRecordedManifestPolicy(ctx, generation, 5, scopeLabel, snap.treeOid, snap.changedManifestPaths);
      if (rejected.length > 0) {
        const message = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
        throw new Error(`Stage 5 post-${role} repair violated manifest policy: ${message}`);
      }
      const diffs = await ctx.gitRepo.diffTrees(activeTree, snap.treeOid);
      const promoted = await publish(ctx.gitRepo, ctx.ledger, {
        type: 'administrative', purpose: 'repair-input', request: {
          generation,
          planHash: runPlanHash,
          kind: 'repair',
          expectedParentCommit: activeCommit,
          resultTreeOid: snap.treeOid,
          authoredDelta: authoredDeltaFromDiffs(diffs),
          subject: `aamf: stage5 post-${role} repair attempt ${attempt}`,
        },
      });
      activeCommit = promoted.commitOid;
      activeTree = promoted.treeOid;
    } finally {
      await repairLease.release();
    }
  }

  throw new Error(`Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s)`);
}

export async function runGuardedStage5Finalization(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly verifiedAuditShards: readonly Stage5AuditShardSnapshot[];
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

  return { finalCommit, finalTree, unitCerts };
}
