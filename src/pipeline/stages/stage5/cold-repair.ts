/**
 * Stage 5 bounded in-lease cold-cache verification repair helper.
 *
 * @module pipeline/stages/stage5/cold-repair
 */

import { randomUUID } from 'node:crypto';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import { buildDiagnosticPack, isBlockingFinding } from '../../../verification/index.js';
import { formatFullStage4Diagnostics } from '../../../verification/workspace/diagnostics.js';
import { authoredDeltaFromDiffs } from '../../../workspace/paths.js';
import type { GateFinding, GateResult, Stage5InvalidFinding } from '../../../spec/contracts.js';
import {
  hasBehavioralOracleOnTree,
  hasColdCertificationOnTree,
  recordStageGates,
  runFullVerification,
  type ConvergenceRounds,
  type FullVerifyOutcome,
} from '../../convergence/helpers.js';
import { snapshotWithManifestAwareLockfiles } from '../../convergence/policy.js';
import { buildSourceContextSection } from '../../convergence/remediation.js';
import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import {
  runShardedCrossUnitAudit,
  synthesizeStage5PassingAuditGateResult,
  type Stage5CrossUnitAuditState,
} from './audit.js';

const MAX_STAGE5_COLD_REPAIR_ATTEMPTS = 2;
export const MAX_STAGE5_REPAIR_DIAG_CHARS = 16_000;

/**
 * Bounded in-lease cold-cache verification repair when cold certification fails
 * after a warm pass. A separate unseeded checkout verifies the exact candidate
 * before promotion, without the resolver's build artifacts.
 */
export async function runInLeaseColdRepair(input: {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly initialVerify: FullVerifyOutcome;
  readonly parentSpanId?: string;
  readonly candidateGuard?: (baseTree: string, candidateTree: string) => Promise<string | undefined>;
}): Promise<
  | { readonly repaired: true; readonly commitOid: string; readonly treeOid: string }
  | { readonly repaired: false }
> {
  const { ctx, commitOid, treeOid, scopeLabel, round, initialVerify, parentSpanId, candidateGuard } = input;
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);

  const lease = await ctx.worktreePool.acquire(commitOid, {
    leaseId: `stage5-cold-repair-${scopeLabel}-r${round}-${randomUUID().slice(0, 6)}`,
  });

  let currentVerify = initialVerify;
  let lastTree = treeOid;
  let candidateViolation: string | undefined;

  try {
    for (
      let attempt = 1;
      attempt <= MAX_STAGE5_COLD_REPAIR_ATTEMPTS && !ctx.signal?.aborted;
      attempt++
    ) {
      const pack = buildDiagnosticPack(currentVerify.results);
      const fullDiag = formatFullStage4Diagnostics(currentVerify.results, MAX_STAGE5_REPAIR_DIAG_CHARS);
      const sourceContext = buildSourceContextSection(ctx, {
        findings: currentVerify.results.flatMap((r) => r.findings),
      });
      const extraSections: Record<string, string> = {
        'Stage 5 Cold-Cache Certification Repair': [
          `Mandatory cold-cache verification (${scopeLabel}) failed after a warm-cache pass (attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS}).`,
          'Fix the cold-build, lint, test, or oracle failure cleanly in-place while preserving all cross-unit audit fixes and behavioral parity. **Do NOT emit `apiChangeRequest`.**',
        ].join('\n'),
      };
      if (sourceContext) extraSections['Upstream Source Context'] = sourceContext;
      if (candidateViolation) extraSections['Previous Attempt Feedback'] = `The previous candidate was rejected: ${candidateViolation}`;

      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { extraSections },
        diagnosticPack: {
          attempt,
          reason: `Stage 5 cold-cache verification (${scopeLabel}) failed (attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS})`,
          commandOutput: fullDiag || pack.commandOutput || pack.summary,
          findings: pack.findings,
        },
      });

      const resolved = await runWithSpan(
        ctx,
        {
          stage: 5,
          kind: 'stage5-resolver',
          ...(parentSpanId ? { parentSpanId } : {}),
          label: `Stage 5 cold repair ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS}`,
          meta: { scopeLabel, round, attempt, coldRepair: true },
        },
        async () => {
          ctx.progress.notify();
          return launchStageAgent(ctx, {
            role: 'resolver',
            stage: 5,
            generation,
            taskId: `stage5-cold-repair-${scopeLabel}-r${round}-a${attempt}`,
            prompt,
            workspace: { path: lease.path, env: lease.env },
            attempt,
            retryKind: 'localized-fix',
          });
        },
      );

      if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Stage 5 cold-cache repair (${scopeLabel}) cancelled: ${resolved.error}`);
      }
      if (!resolved.ok && !(resolved.errorKind === 'semantic' && resolved.output)) {
        ctx.logger.warn(
          `Stage 5 cold-cache repair attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS} failed: ${resolved.error}`,
        );
        continue;
      }

      const snap = await snapshotWithManifestAwareLockfiles(ctx, treeOid, lease.path, {
        findings: currentVerify.results.flatMap((g) => g.findings),
      });
      if (snap.treeOid === treeOid || snap.treeOid === lastTree) {
        ctx.logger.warn(
          `Stage 5 cold-cache repair attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS} produced zero new edits`,
        );
        break;
      }
      lastTree = snap.treeOid;
      candidateViolation = await candidateGuard?.(treeOid, snap.treeOid);
      if (candidateViolation) {
        ctx.logger.warn(`Stage 5 cold-cache repair attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS} rejected: ${candidateViolation}`);
        continue;
      }

      const checkpoint = await ctx.gitRepo.createLocalCheckpointCommit(
        commitOid,
        snap.treeOid,
        `aamf: stage5 cold repair candidate ${attempt}`,
      );
      const coldRecheck = await runFullVerification(ctx, checkpoint, snap.treeOid, scopeLabel, {
        stage: 5,
        warmCache: false,
        recordInLedger: false,
        parentSpanId,
      });

      if (coldRecheck.passed) {
        const diffs = await ctx.gitRepo.diffTrees(treeOid, snap.treeOid);
        const promoted = await ctx.gitRepo.promote(ctx.ledger, {
          generation,
          planHash: runPlanHash,
          kind: 'repair',
          expectedParentCommit: commitOid,
          resultTreeOid: snap.treeOid,
          authoredDelta: authoredDeltaFromDiffs(diffs),
          subject: `aamf: stage5 cold-certify repair attempt ${attempt}`,
        });
        recordStageGates(ctx, 5, generation, scopeLabel, coldRecheck.results);
        ctx.logger.info(
          `Stage 5 cold-cache repair (${scopeLabel}) passed cold verification and promoted commit ${promoted.commitOid.slice(0, 12)}`,
        );
        return { repaired: true, commitOid: promoted.commitOid, treeOid: promoted.treeOid };
      }

      currentVerify = coldRecheck;
    }

    return { repaired: false };
  } finally {
    await lease.release();
  }
}

export async function runStage5ColdCertification(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly scopeLabel: 'verified' | 'final';
  readonly activeCommit: string;
  readonly activeTree: string;
  readonly rounds: ConvergenceRounds;
  readonly auditState: Stage5CrossUnitAuditState;
  readonly discoveryPass: number;
  readonly maxDiscoveryPasses: number;
  readonly invalidFindings: readonly Stage5InvalidFinding[];
  readonly confirmationCheckedFiles: ReadonlySet<string>;
  readonly confirmationCheckedSymbols: ReadonlySet<string>;
  readonly auditFailurePrefix: string;
  readonly verifyFailurePrefix: string;
  readonly parentSpanId?: string;
  readonly candidateGuard?: (baseTree: string, candidateTree: string) => Promise<string | undefined>;
  readonly refreshShardMembership: (commitOid: string, treeOid: string) => Promise<Stage5CrossUnitAuditState>;
  readonly onPostRepairAuditFailed: (failed: {
    readonly commitOid: string;
    readonly treeOid: string;
    readonly postRepairAudit: GateResult;
    readonly openFindings: GateFinding[];
  }) => void;
}): Promise<{
  readonly commitOid: string;
  readonly treeOid: string;
  readonly auditGate: GateResult;
}> {
  const {
    ctx,
    generation,
    scopeLabel,
    rounds,
    discoveryPass,
    maxDiscoveryPasses,
    invalidFindings,
    confirmationCheckedFiles,
    confirmationCheckedSymbols,
    auditFailurePrefix,
    verifyFailurePrefix,
    parentSpanId,
    candidateGuard,
    refreshShardMembership,
    onPostRepairAuditFailed,
  } = input;
  let { activeCommit, activeTree, auditState } = input;

  if (!hasColdCertificationOnTree(ctx, generation, activeTree)) {
    ctx.logger.info(
      `Stage 5 (${scopeLabel}) all discovery passes and burn-down converged with 0 open blocking findings; running mandatory cold-cache verification on tree ${activeTree.slice(0, 12)}`,
    );
    const coldVerify = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
      stage: 5,
      warmCache: false,
      ...(parentSpanId ? { parentSpanId } : {}),
    });

    if (!coldVerify.passed) {
      const coldPack = buildDiagnosticPack(coldVerify.results);
      if (rounds.sessionAttempt >= rounds.maxAttempts) {
        throw new Error(
          `${verifyFailurePrefix} after ${rounds.maxAttempts} attempt(s) (${rounds.label}): ${coldPack.summary}`,
        );
      }
      ctx.logger.warn(
        `Stage 5 cold-cache verification (${scopeLabel}) failed (${rounds.label}); running bounded in-lease cold repair`,
      );
      const preRepairTree = activeTree;
      const repairRes = await runInLeaseColdRepair({
        ctx,
        commitOid: activeCommit,
        treeOid: activeTree,
        scopeLabel,
        round: Math.max(1, rounds.globalRound),
        initialVerify: coldVerify,
        ...(parentSpanId ? { parentSpanId } : {}),
        ...(candidateGuard ? { candidateGuard } : {}),
      });
      if (!repairRes.repaired) {
        throw new Error(
          `${verifyFailurePrefix} (${rounds.label}): cold-cache verification failed and could not be repaired in-lease: ${coldPack.summary}`,
        );
      }
      activeCommit = repairRes.commitOid;
      activeTree = repairRes.treeOid;
      auditState = await refreshShardMembership(activeCommit, activeTree);
      const postRepairAudit = await runShardedCrossUnitAudit({
        ctx,
        commitOid: activeCommit,
        treeOid: activeTree,
        scopeLabel,
        auditState,
        operatorOraclePassed: hasBehavioralOracleOnTree(ctx, generation, activeTree),
        attempt: Math.max(1, rounds.globalRound + 1),
        discoveryPass: Math.min(maxDiscoveryPasses, Math.max(1, discoveryPass)),
        ...(invalidFindings.length > 0 ? { invalidFindings } : {}),
        onlyInvalidatedSinceTree: preRepairTree,
        ...(parentSpanId ? { auditSpanId: parentSpanId } : {}),
      });
      if (!postRepairAudit.passed) {
        recordStageGates(ctx, 5, generation, scopeLabel, [postRepairAudit]);
        onPostRepairAuditFailed({
          commitOid: activeCommit,
          treeOid: activeTree,
          postRepairAudit,
          openFindings: postRepairAudit.findings.filter((f) => f.category !== 'audit-error' && isBlockingFinding(f)),
        });
        const postPack = buildDiagnosticPack([postRepairAudit]);
        throw new Error(`${auditFailurePrefix}: ${postPack.summary}`);
      }
    }
  }

  const synthesizedAuditGate = synthesizeStage5PassingAuditGateResult({
    scopeLabel,
    treeOid: activeTree,
    auditState,
    discoveryPass: Math.max(1, discoveryPass),
    confirmationCheckedFiles: [...confirmationCheckedFiles],
    confirmationCheckedSymbols: [...confirmationCheckedSymbols],
    waivers: ctx.spec.policy.waivers,
  });
  if (!synthesizedAuditGate.passed) {
    const synthPack = buildDiagnosticPack([synthesizedAuditGate]);
    throw new Error(`${auditFailurePrefix}: ${synthPack.summary}`);
  }
  recordStageGates(ctx, 5, generation, scopeLabel, [synthesizedAuditGate]);

  return { commitOid: activeCommit, treeOid: activeTree, auditGate: synthesizedAuditGate };
}
