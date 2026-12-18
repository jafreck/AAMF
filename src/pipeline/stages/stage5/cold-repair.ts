/**
 * Stage 5 cold certification and the follow-up audit of any repaired tree.
 *
 * @module pipeline/stages/stage5/cold-repair
 */

import { buildDiagnosticPack } from '../../../verification/index.js';
import type { GateFinding, GateResult, RemediationBatch, Stage5InvalidFinding } from '../../../spec/contracts.js';
import { getMigrationPolicy, isBlockingFinding } from '../../../policy/index.js';
import { hasBehavioralOracleOnTree, hasColdCertificationOnTree, runFullVerification, type ConvergenceRounds } from '../../convergence/helpers.js';
import { repairFailedColdVerification } from '../../convergence/repair-batch.js';
import { recordGateDispositionToLedger } from '../../../verification/workspace/ledger.js';
import type { PipelineContext } from '../../runtime/context.js';
import { runShardedCrossUnitAudit, synthesizeStage5PassingAuditGateResult, type Stage5CrossUnitAuditState } from './audit.js';
import { createSourceParityEvidenceCheck } from './source-parity.js';

export async function runStage5ColdCertification(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly scopeLabel: 'verified' | 'final';
  readonly activeCommit: string;
  readonly activeTree: string;
  readonly rounds: ConvergenceRounds;
  readonly activeBatch?: RemediationBatch;
  readonly onPersist: (batch?: RemediationBatch) => void;
  readonly auditState: Stage5CrossUnitAuditState;
  readonly discoveryPass: number;
  readonly maxDiscoveryPasses: number;
  readonly invalidFindings: readonly Stage5InvalidFinding[];
  readonly confirmationCheckedFiles: ReadonlySet<string>;
  readonly confirmationCheckedSymbols: ReadonlySet<string>;
  readonly auditFailurePrefix: string;
  readonly verifyFailurePrefix: string;
  readonly parentSpanId?: string;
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
    refreshShardMembership,
    onPostRepairAuditFailed,
  } = input;
  let { activeCommit, activeTree, auditState } = input;

  const activeBatch = input.activeBatch;
  if (activeBatch || !hasColdCertificationOnTree(ctx, generation, activeTree)) {
    const coldVerify = activeBatch ? undefined : await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
      stage: 5, warmCache: false, parentSpanId,
    });
    if (activeBatch || !coldVerify?.passed) {
      const coldPack = buildDiagnosticPack(coldVerify?.results ?? []);
      if (!activeBatch && rounds.sessionAttempt >= rounds.maxAttempts) {
        throw new Error(`${verifyFailurePrefix} after ${rounds.maxAttempts} attempt(s) (${rounds.label}): ${coldPack.summary}`);
      }
      const preRepairTree = activeBatch?.preBatchTree ?? activeTree;
      const repairRes = await repairFailedColdVerification({
        ctx, stage: 5, commitOid: activeCommit, treeOid: activeTree, scopeLabel,
        globalRound: Math.max(1, rounds.globalRound),
        initialResults: coldVerify?.results ?? [],
        activeBatch,
        maxAttempts: getMigrationPolicy(ctx).repair.convergence.coldAttempts,
        findingHistory: {}, onPersist: input.onPersist, parentSpanId,
      });
      if (repairRes.promotedCount === 0) {
        input.onPersist();
        throw new Error(`${verifyFailurePrefix} (${rounds.label}): cold-cache verification failed and could not be repaired in-lease: ${repairRes.batch.packages.map((pkg) => pkg.failureReason).join('; ')}`);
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

  if (auditState.sourceParityScopes.size > 0) {
    const check = createSourceParityEvidenceCheck(ctx, activeTree);
    const parityShard = auditState.shards.find((shard) => shard.kind === 'workspace' || shard.kind === 'workspace-seam');
    const verdicts = parityShard && auditState.shardStates.get(parityShard.id)?.obligationVerdicts;
    for (const [id, scope] of auditState.sourceParityScopes) {
      const ob = ctx.obligationLedger.get(id);
      const verdict = verdicts?.[id];
      if (!ob || verdict?.treeOid !== activeTree || !await check(ob, verdict, scope)) {
        throw new Error(`${auditFailurePrefix}: missing current Stage 4 source-parity verdict for ${scope.path}`);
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
  recordGateDispositionToLedger(ctx, generation, 'stage', scopeLabel, synthesizedAuditGate,
    'assurance', 'Cold repair retained the cross-unit audit shard decisions', 5);

  return { commitOid: activeCommit, treeOid: activeTree, auditGate: synthesizedAuditGate };
}
