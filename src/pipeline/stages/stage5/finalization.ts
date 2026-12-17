/**
 * Stage 5 post-`safe/verified` finalization (`e2e-tester`, `doc-writer`,
 * final cross-unit audit, obligation re-verification, and `catchError` rollback).
 *
 * Progress is checkpointed in the run ledger and fenced by Git receipts: each
 * role promotion carries the role's task id, so a promotion that landed before
 * its checkpoint is recovered from the integration history instead of
 * relaunching the role.
 *
 * @module pipeline/stages/stage5/finalization
 */

import { randomUUID } from 'node:crypto';
import {
  FlowExecutionError,
  FlowRunner,
  catchError,
  defineFlow,
  step,
} from '@cadre-dev/framework/flow';
import { z } from 'zod';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import {
  Stage5AuditShardSnapshotSchema,
  type Stage5AuditShardSnapshot,
  type UnitCertificate,
} from '../../../spec/contracts.js';
import {
  buildDiagnosticPack,
  evaluateObligationClosure,
  formatObligationClosureReason,
  openAuditDebtUnits,
} from '../../../verification/index.js';
import { formatFullStage4Diagnostics } from '../../../verification/workspace/diagnostics.js';
import { ReceiptValidationError } from '../../../workspace/git/receipts.js';
import { authoredDeltaFromDiffs } from '../../../workspace/paths.js';
import {
  flushStageCheckpointMetadata,
  hasBehavioralOracleOnTree,
  hasColdCertificationOnTree,
  readIntegrationTip,
  recordStageGates,
  resolveConvergenceCacheKey,
  rollbackIntegrationToTree,
  runFullVerification,
} from '../../convergence/helpers.js';
import { checkManifestPolicy, snapshotWithManifestAwareLockfiles } from '../../convergence/policy.js';
import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { MAX_STAGE5_REPAIR_DIAG_CHARS } from './cold-repair.js';
import {
  runStage5AuditConvergenceLoop,
  stage5ScopeFlowId,
} from './convergence-loop.js';
import {
  E2eEvidenceSchema,
  E2eProtectionSchema,
  e2eEvidenceFinding,
  e2eEvidenceFromOutput,
  e2eEvidenceGate,
  e2eEvidenceSection,
  e2eProtectionFromOutput,
  e2eProtectionGuard,
  e2eProtectionViolation,
  scopeE2eEvidenceCandidate,
  type E2eEvidence,
  type E2eProtection,
} from './e2e-evidence.js';
import { restoreObligationSnapshot, settleRemainingObligations } from './obligations.js';

export type FinalizationRole = 'e2e-tester' | 'doc-writer';

const FINALIZATION_ROLES: readonly FinalizationRole[] = ['e2e-tester', 'doc-writer'];
export const STAGE5_FINALIZATION_FLOW_ID = 'aamf-migration/stage5/finalization';
const FINALIZATION_METADATA_KEY = 'stage5Finalization';

const FinalizationRoleProgressSchema = z.object({
  commitOid: z.string().min(1),
  treeOid: z.string().min(1),
  completed: z.boolean(),
  repairPromoted: z.boolean().default(false),
}).strict();

const FinalizationProgressSchema = z.object({
  verifiedCommit: z.string().min(1),
  verifiedTree: z.string().min(1),
  roles: z.object({
    'e2e-tester': FinalizationRoleProgressSchema.optional(),
    'doc-writer': FinalizationRoleProgressSchema.optional(),
  }).strict().default({}),
  e2eEvidence: E2eEvidenceSchema.optional(),
  e2eProtection: E2eProtectionSchema.optional(),
  finalAudit: z.object({
    commitOid: z.string().min(1),
    treeOid: z.string().min(1),
    auditShards: z.array(Stage5AuditShardSnapshotSchema),
  }).strict().optional(),
}).strict();

type FinalizationRoleProgress = z.infer<typeof FinalizationRoleProgressSchema>;
type FinalizationProgress = z.infer<typeof FinalizationProgressSchema>;

/** Task id stamped on every finalization role promotion receipt (role output and post-role repairs). */
export function finalizationRoleTaskId(role: FinalizationRole): string {
  return `stage5-final-${role}`;
}

function roleForTaskId(taskId: string | undefined): FinalizationRole | undefined {
  return FINALIZATION_ROLES.find((role) => finalizationRoleTaskId(role) === taskId);
}

function freshProgress(verifiedCommit: string, verifiedTree: string): FinalizationProgress {
  return { verifiedCommit, verifiedTree, roles: {} };
}

function loadFinalizationProgress(
  ctx: PipelineContext,
  generation: number,
  verifiedCommit: string,
  verifiedTree: string,
): FinalizationProgress {
  const row = ctx.ledger.getFlowSnapshot(STAGE5_FINALIZATION_FLOW_ID);
  const snapshot = row?.generation === generation && row.snapshot && typeof row.snapshot === 'object'
    ? row.snapshot as { readonly metadata?: Record<string, unknown> }
    : undefined;
  const raw = snapshot?.metadata?.[FINALIZATION_METADATA_KEY];
  if (raw === undefined) return freshProgress(verifiedCommit, verifiedTree);
  const parsed = FinalizationProgressSchema.safeParse(raw);
  if (!parsed.success) {
    ctx.logger.warn(`Stage 5 finalization checkpoint is invalid; restarting finalization: ${parsed.error.message}`);
    return freshProgress(verifiedCommit, verifiedTree);
  }
  if (parsed.data.verifiedCommit !== verifiedCommit || parsed.data.verifiedTree !== verifiedTree) {
    ctx.logger.warn('Stage 5 finalization checkpoint belongs to a different safe/verified point; restarting finalization');
    return freshProgress(verifiedCommit, verifiedTree);
  }
  return parsed.data;
}

function persistFinalizationProgress(ctx: PipelineContext, generation: number, progress: FinalizationProgress): void {
  flushStageCheckpointMetadata({
    ctx,
    generation,
    flowId: STAGE5_FINALIZATION_FLOW_ID,
    metadataKey: FINALIZATION_METADATA_KEY,
    state: FinalizationProgressSchema.parse(progress),
  });
}

/** Drop every result that is no longer on the integration branch after a rollback to safe/verified. */
function dropIncompleteProgress(progress: FinalizationProgress): void {
  for (const role of FINALIZATION_ROLES) {
    if (progress.roles[role] && !progress.roles[role].completed) delete progress.roles[role];
  }
  if (!progress.roles['e2e-tester']) delete progress.e2eEvidence;
  delete progress.finalAudit;
}

type ReceiptWalk = 'recognized' | 'unrecognized';

/**
 * Replay the Git receipts between safe/verified and the integration tip onto
 * the checkpoint. Role-tagged receipts bind role progress; untagged receipts are
 * either rollbacks to safe/verified or final-audit remediation after docs.
 */
async function applyFinalizationReceipts(
  ctx: PipelineContext,
  generation: number,
  progress: FinalizationProgress,
  tip: string,
): Promise<ReceiptWalk> {
  if (tip === progress.verifiedCommit) return 'recognized';
  let receipts: Awaited<ReturnType<PipelineContext['gitRepo']['listReceiptsSince']>>;
  try {
    receipts = await ctx.gitRepo.listReceiptsSince(progress.verifiedCommit, tip);
  } catch (err) {
    if (err instanceof ReceiptValidationError) return 'unrecognized';
    throw err;
  }
  for (const { commitOid, receipt } of receipts) {
    if (receipt.generation !== generation) return 'unrecognized';
    const treeOid = receipt.resultTreeOid;
    const role = roleForTaskId(receipt.taskId);
    if (role) {
      const existing = progress.roles[role];
      if (existing?.completed) {
        if (existing.treeOid !== treeOid) return 'unrecognized';
        existing.commitOid = commitOid;
        continue;
      }
      if (role === 'doc-writer' && !progress.roles['e2e-tester']?.completed) return 'unrecognized';
      if (role === 'e2e-tester' && progress.roles['doc-writer']) return 'unrecognized';
      progress.roles[role] = {
        commitOid,
        treeOid,
        completed: false,
        repairPromoted: (existing?.repairPromoted ?? false) || receipt.kind === 'repair',
      };
      continue;
    }
    if (treeOid === progress.verifiedTree) {
      dropIncompleteProgress(progress);
      continue;
    }
    if (!progress.roles['doc-writer']?.completed) return 'unrecognized';
  }
  const incomplete = FINALIZATION_ROLES.map((role) => progress.roles[role]).filter((r) => r && !r.completed);
  return incomplete.every((r) => r?.commitOid === tip) ? 'recognized' : 'unrecognized';
}

/**
 * Reconcile the finalization checkpoint with the integration branch. Returns
 * the integration tip finalization resumes from.
 */
async function recoverFinalization(
  ctx: PipelineContext,
  generation: number,
  progress: FinalizationProgress,
): Promise<{ readonly commitOid: string; readonly treeOid: string }> {
  const { verifiedCommit, verifiedTree } = progress;
  let { activeCommit: tip, activeTree: tipTree } = await readIntegrationTip(ctx);
  if (tip !== verifiedCommit && !await ctx.gitRepo.isAncestor(verifiedCommit, tip)) {
    throw new Error(
      `Stage 5 finalization cannot resume: integration tip ${tip.slice(0, 12)} does not descend from safe/verified ${verifiedCommit.slice(0, 12)}`,
    );
  }
  if (await applyFinalizationReceipts(ctx, generation, progress, tip) === 'unrecognized') {
    ctx.logger.warn(
      `Stage 5 finalization history after safe/verified ${verifiedCommit.slice(0, 12)} does not match the checkpoint; restarting finalization from safe/verified`,
    );
    Object.assign(progress, freshProgress(verifiedCommit, verifiedTree));
    delete progress.e2eEvidence;
    delete progress.e2eProtection;
    const rolled = await rollbackIntegrationToTree(ctx, verifiedTree, 'final', {
      stage: 5,
      clearScopeState: false,
      throwOnFailure: true,
    });
    tip = rolled?.commitOid ?? tip;
    tipTree = rolled?.treeOid ?? tipTree;
  }

  const latestCompleted = [...FINALIZATION_ROLES].reverse().find((role) => progress.roles[role]?.completed);
  const resumeState = latestCompleted ? progress.roles[latestCompleted] : undefined;
  if (latestCompleted && resumeState && tipTree === verifiedTree && resumeState.treeOid !== verifiedTree) {
    const diffs = await ctx.gitRepo.diffTrees(tipTree, resumeState.treeOid);
    const promoted = await ctx.gitRepo.promote(ctx.ledger, {
      generation,
      planHash: ctx.getRunPlanHash(),
      kind: 'stage',
      taskId: finalizationRoleTaskId(latestCompleted),
      expectedParentCommit: tip,
      resultTreeOid: resumeState.treeOid,
      authoredDelta: authoredDeltaFromDiffs(diffs),
      subject: `aamf: stage5 restore completed ${latestCompleted}`,
    });
    resumeState.commitOid = promoted.commitOid;
    tip = promoted.commitOid;
    tipTree = promoted.treeOid;
    ctx.logger.info(`Stage 5 restored completed ${latestCompleted} tree ${tipTree.slice(0, 12)} without relaunching it`);
  }
  if (progress.finalAudit && (progress.finalAudit.commitOid !== tip || !progress.roles['doc-writer']?.completed)) {
    delete progress.finalAudit;
  }
  persistFinalizationProgress(ctx, generation, progress);
  return { commitOid: tip, treeOid: tipTree };
}

interface FinalizationRoleOptions {
  /** Promoted role output whose post-role verification has not completed. */
  readonly resume?: FinalizationRoleProgress;
  readonly e2eEvidence?: E2eEvidence;
  /** E2E regression tests every candidate must preserve. */
  readonly protection?: E2eProtection;
  /** Persist evidence/protection before the role output is promoted. */
  readonly beforePromote?: (update: { readonly e2eEvidence?: E2eEvidence; readonly e2eProtection?: E2eProtection }) => void;
  readonly onPromoted?: (state: FinalizationRoleProgress) => void;
}

interface FinalizationRoleResult {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly e2eEvidence?: E2eEvidence;
  readonly e2eProtection?: E2eProtection;
}

export async function runFinalizationRole(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  parentSpanId?: string,
  options: FinalizationRoleOptions = {},
): Promise<FinalizationRoleResult> {
  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind: role === 'e2e-tester' ? 'stage5-e2e' : 'stage5-docs',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 5 ${role}`,
    },
    (roleSpanId) => runFinalizationRoleImpl(ctx, role, description, roleSpanId, options),
  );
}

async function runFinalizationRoleImpl(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  roleSpanId: string,
  options: FinalizationRoleOptions,
): Promise<FinalizationRoleResult> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = 1 + ctx.spec.verification.maxFinalRetries;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const { activeCommit: baseCommit, activeTree: baseTree } = await readIntegrationTip(ctx);
  const taskId = finalizationRoleTaskId(role);

  let activeCommit = baseCommit;
  let activeTree = baseTree;
  let previousRoleError: string | undefined;
  let e2eEvidence = role === 'e2e-tester' ? options.e2eEvidence : undefined;
  let protection = options.protection;
  let repairPromoted = options.resume?.repairPromoted ?? false;
  let promotedOutput = options.resume !== undefined;

  if (options.resume) {
    if (options.resume.commitOid !== baseCommit || options.resume.treeOid !== baseTree) {
      throw new Error(`Stage 5 ${role} checkpoint does not match the integration tip`);
    }
    ctx.logger.info(`Stage 5 resuming ${role} post-role verification on promoted tree ${baseTree.slice(0, 12)} without relaunching it`);
  }

  for (let roleAttempt = 1; !options.resume && roleAttempt <= maxRoleAttempts; roleAttempt++) {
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

      ctx.progress.notify();
      const launched = await launchStageAgent(ctx, {
        role,
        stage: 5,
        generation,
        prompt,
        workspace: lease,
        attempt: roleAttempt,
      });

      const failure = (message: string): void => {
        previousRoleError = message;
        if (roleAttempt >= maxRoleAttempts) {
          throw new Error(`Stage 5 ${role} failed after ${maxRoleAttempts} attempt(s): ${message}`);
        }
        ctx.logger.warn(`Stage 5 ${role} failed on attempt ${roleAttempt}/${maxRoleAttempts} (${message}); retrying`);
      };

      let attemptEvidence: E2eEvidence | undefined;
      let attemptProtection = protection;
      if (!launched.ok) {
        if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
          throw new Error(`Stage 5 ${role} cancelled: ${launched.error}`);
        }
        const e2eOutput = role === 'e2e-tester' && launched.errorKind === 'semantic' ? launched.output : undefined;
        attemptEvidence = e2eOutput && 'suites' in e2eOutput ? e2eEvidenceFromOutput(e2eOutput) : undefined;
        if (!attemptEvidence) {
          failure(launched.error);
          continue;
        }
        attemptProtection = { testPaths: attemptEvidence.testPaths, suites: attemptEvidence.suites };
      } else if (role === 'e2e-tester' && 'suites' in launched.output) {
        attemptProtection = e2eProtectionFromOutput(launched.output);
      }

      const snapshot = await snapshotWithManifestAwareLockfiles(
        ctx,
        baseTree,
        lease.path,
        { expectedPaths: launched.output?.outputFiles ?? [] },
      );
      let nextTree = snapshot.treeOid;
      const { changedManifestPaths } = snapshot;

      if (attemptEvidence) {
        const scoped = await scopeE2eEvidenceCandidate(ctx.gitRepo, baseTree, nextTree, attemptEvidence);
        if ('rejection' in scoped) {
          failure(`E2E tester reported status="${attemptEvidence.status}" (${attemptEvidence.summary}) but ${scoped.rejection}`);
          continue;
        }
        nextTree = scoped.treeOid;
      }

      if (nextTree !== baseTree) {
        const rejected = attemptEvidence ? [] : await checkManifestPolicy(ctx, nextTree, changedManifestPaths);
        if (rejected.length > 0) {
          previousRoleError = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
          if (roleAttempt >= maxRoleAttempts) {
            throw new Error(`Stage 5 ${role} violated manifest policy: ${previousRoleError}`);
          }
          ctx.logger.warn(`Stage 5 ${role} rejected before promotion: ${previousRoleError}; retrying`);
          continue;
        }
        const violation = role === 'doc-writer'
          ? await e2eProtectionViolation(ctx.gitRepo, baseTree, nextTree, protection)
          : undefined;
        if (violation) {
          failure(violation);
          continue;
        }
      }

      e2eEvidence = attemptEvidence;
      protection = attemptProtection;
      options.beforePromote?.({
        ...(e2eEvidence ? { e2eEvidence } : {}),
        ...(protection ? { e2eProtection: protection } : {}),
      });

      if (nextTree !== baseTree) {
        const diffs = await ctx.gitRepo.diffTrees(baseTree, nextTree);
        const promoted = await ctx.gitRepo.promote(ctx.ledger, {
          generation,
          planHash: runPlanHash,
          kind: 'stage',
          taskId,
          expectedParentCommit: baseCommit,
          resultTreeOid: nextTree,
          authoredDelta: authoredDeltaFromDiffs(diffs),
          subject: `aamf: stage5 ${role}`,
        });
        activeCommit = promoted.commitOid;
        activeTree = promoted.treeOid;
        promotedOutput = true;
        options.onPromoted?.({ commitOid: activeCommit, treeOid: activeTree, completed: false, repairPromoted: false });
      }
      break;
    } finally {
      await lease.release();
    }
  }

  const result = (): FinalizationRoleResult => ({
    commitOid: activeCommit,
    treeOid: activeTree,
    ...(e2eEvidence ? { e2eEvidence } : {}),
    ...(protection ? { e2eProtection: protection } : {}),
  });
  const injectEvidence = e2eEvidence !== undefined && !repairPromoted;

  if (!promotedOutput && !injectEvidence && hasColdCertificationOnTree(ctx, generation, activeTree)) {
    return result();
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
    if (verifyRes.passed && attempt === 1 && injectEvidence && e2eEvidence) {
      const gate = e2eEvidenceGate(e2eEvidence, activeTree);
      recordStageGates(ctx, 5, generation, scopeLabel, [gate]);
      verifyRes = { ...verifyRes, passed: false, results: [...verifyRes.results, gate] };
    }
    if (verifyRes.passed) {
      return result();
    }

    const pack = buildDiagnosticPack(verifyRes.results);
    if (attempt >= maxRoleAttempts) {
      throw new Error(`Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s): ${pack.summary}`);
    }

    const evidenceFinding = e2eEvidence ? e2eEvidenceFinding(e2eEvidence) : undefined;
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
            ...(e2eEvidence ? { 'E2E Tester Production-Defect Evidence': e2eEvidenceSection(e2eEvidence) } : {}),
          },
        },
        diagnosticPack: {
          attempt,
          reason: `Stage 5 post-${role} verification failed (attempt ${attempt}/${maxRoleAttempts})`,
          commandOutput: formatFullStage4Diagnostics(verifyRes.results, MAX_STAGE5_REPAIR_DIAG_CHARS) || pack.summary,
          findings: [
            ...pack.findings,
            ...(evidenceFinding && !pack.findings.some((f) => f.id === evidenceFinding.id || f.rawId === evidenceFinding.id)
              ? [{ ...evidenceFinding, gateName: e2eEvidenceGate(e2eEvidence!, activeTree).gateName, tier: 3 as const, occurrences: 1 }]
              : []),
          ],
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
          ctx.progress.notify();
          return launchStageAgent(ctx, {
            role: 'resolver',
            stage: 5,
            generation,
            taskId: `stage5-${scopeLabel}-repair-a${attempt}`,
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
      const rejected = await checkManifestPolicy(ctx, snap.treeOid, snap.changedManifestPaths);
      if (rejected.length > 0) {
        const message = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
        throw new Error(`Stage 5 post-${role} repair violated manifest policy: ${message}`);
      }
      const violation = await e2eProtectionViolation(ctx.gitRepo, activeTree, snap.treeOid, protection);
      if (violation) {
        throw new Error(`Stage 5 post-${role} repair rejected: ${violation}`);
      }
      const diffs = await ctx.gitRepo.diffTrees(activeTree, snap.treeOid);
      const promoted = await ctx.gitRepo.promote(ctx.ledger, {
        generation,
        planHash: runPlanHash,
        kind: 'repair',
        taskId,
        expectedParentCommit: activeCommit,
        resultTreeOid: snap.treeOid,
        authoredDelta: authoredDeltaFromDiffs(diffs),
        subject: `aamf: stage5 post-${role} repair attempt ${attempt}`,
      });
      activeCommit = promoted.commitOid;
      activeTree = promoted.treeOid;
      repairPromoted = true;
      options.onPromoted?.({ commitOid: activeCommit, treeOid: activeTree, completed: false, repairPromoted });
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
  const preFinalObligations = ctx.obligationLedger.list();
  let mutatedObligationsInFinal = false;
  const progress = loadFinalizationProgress(ctx, generation, verifiedCommit, verifiedTree);
  const persist = (): void => persistFinalizationProgress(ctx, generation, progress);

  const roleStep = (role: FinalizationRole, description: string, dependsOn: string[]) =>
    step<PipelineContext>({
      id: `stage5-final-${role}`,
      name: `Stage 5: ${role}`,
      dependsOn,
      run: async () => {
        const existing = progress.roles[role];
        if (existing?.completed) {
          ctx.logger.info(`Stage 5 ${role} already completed on tree ${existing.treeOid.slice(0, 12)}; not relaunching`);
          return { commitOid: finalCommit, treeOid: finalTree };
        }
        const result = await runFinalizationRole(ctx, role, description, stageSpanId, {
          ...(existing ? { resume: existing } : {}),
          ...(role === 'e2e-tester' && progress.e2eEvidence ? { e2eEvidence: progress.e2eEvidence } : {}),
          ...(progress.e2eProtection ? { protection: progress.e2eProtection } : {}),
          beforePromote: (update) => {
            if (role !== 'e2e-tester') return;
            if (update.e2eEvidence) progress.e2eEvidence = update.e2eEvidence;
            else delete progress.e2eEvidence;
            if (update.e2eProtection) progress.e2eProtection = update.e2eProtection;
            else delete progress.e2eProtection;
            persist();
          },
          onPromoted: (state) => {
            progress.roles[role] = state;
            persist();
          },
        });
        finalCommit = result.commitOid;
        finalTree = result.treeOid;
        progress.roles[role] = {
          commitOid: result.commitOid,
          treeOid: result.treeOid,
          completed: true,
          repairPromoted: progress.roles[role]?.repairPromoted ?? false,
        };
        if (role === 'e2e-tester') {
          delete progress.e2eEvidence;
          if (result.e2eProtection) progress.e2eProtection = result.e2eProtection;
        }
        persist();
        return result;
      },
    });

  const finalizationNodes = [
    step<PipelineContext>({
      id: 'stage5-final-recover',
      name: 'Stage 5: Recover finalization checkpoint',
      run: async () => {
        const tip = await recoverFinalization(ctx, generation, progress);
        finalCommit = tip.commitOid;
        finalTree = tip.treeOid;
        return tip;
      },
    }),
    roleStep('e2e-tester', 'Author and execute cross-unit end-to-end integration tests.', ['stage5-final-recover']),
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
          if (progress.finalAudit?.commitOid === finalCommit && progress.finalAudit.treeOid === finalTree) {
            ctx.logger.info(`Stage 5 final cross-unit audit already converged on tree ${finalTree.slice(0, 12)}; not re-auditing`);
            finalAuditShards = progress.finalAudit.auditShards;
          } else {
            const candidateGuard = e2eProtectionGuard(ctx.gitRepo, progress.e2eProtection);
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
              ...(candidateGuard ? { candidateGuard } : {}),
            });
            finalCommit = finalConvergence.commitOid;
            finalTree = finalConvergence.treeOid;
            finalAuditShards = finalConvergence.auditShards;
            progress.finalAudit = { commitOid: finalCommit, treeOid: finalTree, auditShards: [...finalAuditShards] };
            persist();
          }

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
              await rollbackIntegrationToTree(ctx, verifiedTree, 'final', {
                stage: 5,
                clearScopeState: true,
                throwOnFailure: false,
              });
            }
          },
        }),
      ],
    }),
  ]);

  const finalRunner = new FlowRunner<PipelineContext>();
  const finalFlowRes = await finalRunner.run(finalizationFlow, ctx, { signal: ctx.signal });
  if (finalizationError) throw finalizationError;
  if (!finalizationSucceeded || finalFlowRes.status === 'cancelled' || ctx.signal?.aborted) {
    if (finalFlowRes.error) {
      throw finalFlowRes.error.cause instanceof Error ? finalFlowRes.error.cause : finalFlowRes.error;
    }
    throw new Error('Stage 5 finalization cancelled');
  }

  const finalSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
    generation,
    name: 'final',
    kind: 'stage',
    commitOid: finalCommit,
    treeOid: finalTree,
    unitCerts,
  });
  ctx.progress.onSafePointRecorded(finalSp.name, finalSp.kind);
  ctx.ledger.deleteFlowSnapshot(generation, STAGE5_FINALIZATION_FLOW_ID);

  return { finalCommit, finalTree, unitCerts };
}
