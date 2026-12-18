/**
 * Stage 5 post-`safe/verified` finalization (`e2e-tester`, `doc-writer`,
 * final cross-unit audit and obligation re-verification on one private revision).
 *
 * @module pipeline/stages/stage5/finalization
 */

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { buildUnitPrefix } from '../../../agents/unit-prefix.js';
import { e2eTestGlobs } from '../../../languages/index.js';
import { RemediationReferenceSchema, type GateResult, type RemediationBatch, type Stage5AuditShardSnapshot, type UnitCertificate } from '../../../spec/contracts.js';
import { ObligationLedger } from '../../../verification/obligation-ledger.js';
import {
  buildDiagnosticPack,
  evaluateObligationClosure,
} from '../../../verification/index.js';
import { authoredDeltaFromDiffs, normalizeRepoRelativePath } from '../../../workspace/paths.js';
import { publish } from '../../../workspace/publication-gateway.js';
import {
  coldCertificationId,
  flushStageCheckpointMetadata,
  hasColdCertificationOnTree,
  prepareStageCheckpointForResume,
  resolveConvergenceCacheKey,
  runFullVerification,
  verificationProfileId,
} from '../../convergence/helpers.js';
import { checkRecordedManifestPolicy } from '../../../verification/workspace/gates.js';
import { isManifestPath, snapshotWithManifestAwareLockfiles } from '../../../workspace/manifests.js';
import { activeRemediationBatch, repairFailedColdVerification } from '../../convergence/repair-batch.js';
import { launchStageAgent, runCadreFlowUnwrapped, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type { FinalizationScope } from '../../runtime/capabilities.js';
import {
  runStage5AuditConvergenceLoop,
  stage5ScopeFlowId,
} from './convergence-loop.js';
import { requireClosedObligations, settleRemainingObligations } from './obligations.js';
import type { Stage4SourceParityScopes } from './source-parity.js';

export type FinalizationRole = 'e2e-tester' | 'doc-writer';

type FinalizationContext = PipelineContext & { readonly finalization: FinalizationScope };

const finalRoleRepairFlowId = (role: FinalizationRole) => `aamf-migration/stage5-final-${role}-repair`;
const DOCUMENTATION_PATHS = ['README.md', 'ARCHITECTURE.md', 'API.md', 'MIGRATION.md', 'migration-notes.md', 'docs/**/*.md'];

async function runFinalizationRole(
  ctx: FinalizationContext,
  role: FinalizationRole,
  description: string,
  parentSpanId?: string,
): Promise<void> {
  if (ctx.finalization.read().phase !== role) return;
  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind: role === 'e2e-tester' ? 'stage5-e2e' : 'stage5-docs',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 5 ${role}`,
    },
    async (roleSpanId) => {
      await runFinalizationRoleImpl(ctx, role, description, roleSpanId);
      const revision = ctx.finalization.read();
      if (!hasColdCertificationOnTree(ctx, revision.generation, revision.treeOid)) {
        throw new Error(`Stage 5 ${role} lacks cold certification on ${revision.treeOid}`);
      }
      ctx.ledger.checkpointFinalizationRole(revision);
    },
  );
}

async function runFinalizationRoleImpl(
  ctx: FinalizationContext,
  role: FinalizationRole,
  description: string,
  roleSpanId: string,
): Promise<void> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = 1 + ctx.spec.verification.maxFinalRetries;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const revision = ctx.finalization.read();
  const { commitOid: baseCommit, treeOid: baseTree } = revision;

  const scopeLabel = `final-${role}`;
  const ownedGlobs = role === 'e2e-tester' ? e2eTestGlobs(ctx.languagePack) : DOCUMENTATION_PATHS;
  const flowId = finalRoleRepairFlowId(role);
  const metadataKey = 'activeBatch';
  const reference = prepareStageCheckpointForResume({
    ctx, generation, flowId, metadataKey, schema: RemediationReferenceSchema.optional(),
    createDefault: () => undefined, stageLabel: `Stage 5 ${scopeLabel}`,
  });
  const activeBatch = reference && await activeRemediationBatch(ctx, 5, scopeLabel, reference, baseCommit, baseTree);
  const persistBatch = ({ batchId, executionSpanId }: RemediationBatch) =>
    flushStageCheckpointMetadata({ ctx, generation, flowId, metadataKey, state: { batchId, executionSpanId } });

  let activeCommit = baseCommit;
  let activeTree = baseTree;
  let failingTest = role === 'e2e-tester' ? revision.failingTest : undefined;
  if (reference && (!activeBatch || !revision.awaitingVerification || !isDeepStrictEqual(failingTest, activeBatch.failingTest))) {
    throw new Error(`Stage 5 ${role} checkpoint does not match the private revision`);
  }
  let previousRoleError: string | undefined;

  for (let roleAttempt = 1; !revision.awaitingVerification && !activeBatch && roleAttempt <= maxRoleAttempts; roleAttempt++) {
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
          ctx.ledger.checkpointFinalizationRole(revision, failingTest);
          break;
        }
        const promoted = await publish(ctx.gitRepo, ctx.ledger, {
          type: 'administrative', purpose: 'stage-input', request: {
            finalization: { kind: 'private', id: revision.id, phase: role },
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

  if (!activeBatch && !failingTest && activeTree === baseTree && hasColdCertificationOnTree(ctx, generation, activeTree)) return;
  const verify = activeBatch ? undefined : await runFullVerification(ctx, failingTest?.commitOid ?? activeCommit, failingTest?.treeOid ?? activeTree, scopeLabel, {
    stage: 5, warmCache: false, parentSpanId: roleSpanId,
  });
  if (failingTest && verify && !verify.results.some(gate => !gate.passed && gate.evidence?.['gateKind'] === 'test'
    && gate.evidence['testEvidenceStatus'] === 'verified' && Number(gate.evidence['testsFailed']) > 0)) {
    throw new Error(`Stage 5 e2e-tester defect not reproduced by a failing test on ${failingTest.treeOid}`);
  }
  if (verify?.passed) return;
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
  const { generation, verifiedCommit, verifiedTree, verifiedAuditShards, stageSpanId, unitCerts } = input;
  const { ledger, gitRepo, spec } = input.ctx;
  const base = ledger.openFinalization(generation, { verifiedCommit, verifiedTree, profileId: verificationProfileId(spec) });
  if (await gitRepo.getCommitTree(base.commitOid) !== base.treeOid
    || !await gitRepo.isAncestor(verifiedCommit, base.commitOid)
    || (base.failingTest && await gitRepo.getCommitTree(base.failingTest.commitOid) !== base.failingTest.treeOid)) {
    throw new Error('Stage 5 private revision does not match the pinned Git objects');
  }
  const flowIds = [stage5ScopeFlowId('final'), finalRoleRepairFlowId('e2e-tester'), finalRoleRepairFlowId('doc-writer')];
  const decisions = new Map(base.prepared?.decisions.map(ob => [ob.id, ob]));
  const ctx: FinalizationContext = {
    ...input.ctx,
    obligationLedger: new ObligationLedger({
      waivers: spec.policy.waivers, initialRecords: ledger.listObligations().map(ob => decisions.get(ob.id) ?? ob),
    }),
    finalization: {
      id: base.id,
      read() {
        const revision = ledger.getFinalization(generation);
        if (revision?.id !== base.id || ledger.getHead() !== verifiedCommit) throw new Error('Stale Stage 5 finalization');
        return revision;
      },
    },
  };
  const roleStep = (role: FinalizationRole, description: string, dependsOn: string[]) =>
    step<PipelineContext>({
      id: `stage5-final-${role}`,
      name: `Stage 5: ${role}`,
      dependsOn,
      run: () => runFinalizationRole(ctx, role, description, stageSpanId),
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
        const { commitOid, treeOid, failingTest, prepared } = ctx.finalization.read();
        let audit: GateResult | undefined = prepared?.audit;
        let finalTree = treeOid;
        let finalAuditShards = verifiedAuditShards;
        if (!prepared && finalTree !== verifiedTree) {
          const finalConvergence = await runStage5AuditConvergenceLoop({
            ctx,
            scopeLabel: 'final',
            initialCommit: commitOid,
            initialTree: finalTree,
            sourceParityScopes: input.sourceParityScopes,
            parentSpanId: stageSpanId,
            ...(verifiedAuditShards.length > 0 ? { initialAuditShards: verifiedAuditShards } : {}),
            resetInvalidatedShardsFromTree: verifiedTree,
            auditFailurePrefix: 'Stage 5 final cross-unit audit failed',
            verifyFailurePrefix: 'Stage 5 final verification failed',
            stallPrefix: 'Stage 5 final cross-unit audit failed (convergence stalled)',
          });
          audit = finalConvergence.auditResult;
          finalTree = finalConvergence.treeOid;
          finalAuditShards = finalConvergence.auditShards;
          const safePointsBeforeFinal = ctx.ledger.listSafePoints();
          const preFinalClosure = evaluateObligationClosure({
            obligations: ctx.obligationLedger.list(),
            expectedTreeOid: finalTree,
            unitCertificates: unitCerts,
            safePoints: safePointsBeforeFinal,
          });
          if (!preFinalClosure.closed) {
            await settleRemainingObligations(ctx, finalTree, finalAuditShards, new Set(preFinalClosure.mismatchedTreeIds));
          }
        }
        requireClosedObligations(ctx, 'final', finalTree, unitCerts);
        if (failingTest) {
          const changes = await ctx.gitRepo.diffTrees(failingTest.treeOid, finalTree);
          const changedTest = changes.find(change => failingTest.paths.includes(change.path));
          if (changedTest) throw new Error(`Stage 5 finalization changed a reproduced E2E test: ${changedTest.path}`);
        }
        const revision = ctx.finalization.read();
        if (revision.treeOid !== finalTree) throw new Error('Stage 5 final audit tree changed');
        if (prepared) return { finalTree };
        const verificationId = coldCertificationId(ctx, generation, finalTree);
        if (!verificationId) throw new Error(`Missing final cold proof for ${finalTree}`);
        ledger.prepareFinalization(revision, { verificationId, audit, decisions: ctx.obligationLedger.list() });
        return { finalTree };
      },
    }),
  ];

  try {
    const flow = defineFlow<PipelineContext>('stage5-finalization', finalizationNodes);
    await runCadreFlowUnwrapped(flow, ctx, { cancelMessage: 'Stage 5 finalization cancelled' });
  } catch (error) {
    // A rejected attempt starts fresh. An interrupted session retains the pinned revision and its checkpoints.
    if (!ctx.signal?.aborted) ledger.discardFinalization(generation, base.id, flowIds);
    throw error;
  }

  const revision = ctx.finalization.read();
  const finalTree = revision.treeOid;
  const acceptance = { revision, flowIds, signal: ctx.signal };
  if (!revision.prepared || revision.prepared.verificationId !== coldCertificationId(ctx, generation, finalTree)) {
    throw new Error(`Missing final cold proof for ${finalTree}`);
  }
  const { audit } = revision.prepared;
  ctx.signal?.throwIfAborted();
  if (finalTree === verifiedTree) {
    await gitRepo.recordSafePoint(ledger, {
      generation, name: 'final', kind: 'stage', commitOid: verifiedCommit, treeOid: finalTree, unitCerts, finalization: acceptance,
    });
    return { finalCommit: verifiedCommit, finalTree, unitCerts };
  }
  const diffs = await gitRepo.diffTrees(verifiedTree, finalTree);
  ctx.signal?.throwIfAborted();
  const result = await publish(gitRepo, ledger, {
    type: 'verified',
    verification: { treeOid: finalTree, passed: !!audit?.passed, results: audit ? [audit] : [] },
    request: {
      generation, kind: 'stage', opId: `stage5:accept:${base.id}`, planHash: ctx.getRunPlanHash(), expectedParentCommit: verifiedCommit,
      finalization: { kind: 'accept', ...acceptance }, resultTreeOid: finalTree,
      authoredDelta: authoredDeltaFromDiffs(diffs), subject: 'aamf: stage5 final',
    },
  });
  return { finalCommit: result.commitOid, finalTree, unitCerts };
}
