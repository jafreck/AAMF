import { isDeepStrictEqual } from 'node:util';
import {
  CombinedRemediationVerificationFailureSchema, RemediationDecisionSchema, RemediationPlanSchema,
  type PromotionReceipt, type RemediationBatch, type RemediationDecision,
} from '../../spec/contracts.js';
import { parseJsonWithSchema, type FinalizationRevision } from '../ledger-schemas.js';
import { isPathInsidePrefix } from '../paths.js';
import { str } from './mappers.js';
import type { LedgerSql } from './sql.js';
import { stringifyStructuredFacts } from './structured-json.js';
import { LedgerFactError, type RunMetaRow } from './types.js';

export function openRemediation(db: LedgerSql, meta: RunMetaRow, stage: 4 | 5, scope: string, batch: RemediationBatch,
  revision?: FinalizationRevision) {
  if ((revision?.commitOid ?? meta.activeCommit) !== batch.preBatchCommit || (revision && (stage !== 5
    || scope !== (revision.phase === 'audit' ? 'final' : `final-${revision.phase}`) || revision.prepared))) {
    throw new LedgerFactError(`Stale repair baseline for ${batch.batchId}`);
  }
  if (batch.previousBatchId && !db.prepare(`SELECT 1 FROM remediation_batches
    WHERE generation = ? AND batch_id = ? AND plan_hash = ? AND stage = ? AND scope = ? AND finalization_id IS ?`)
    .get(meta.generation, batch.previousBatchId, meta.planHash, stage, scope, revision?.id ?? null)) {
    throw new LedgerFactError(`Foreign remediation predecessor ${batch.previousBatchId}`);
  }
  const packages = batch.packages.map(({ id, title, targetUnits, affectedPaths, findingIds }) =>
    ({ id, title, targetUnits, affectedPaths, findingIds }));
  const { lastPromotedCommit: _commit, lastPromotedTree: _tree, ...plan } = batch;
  db.prepare(`INSERT INTO remediation_batches (generation, batch_id, previous_batch_id, plan_hash, stage, scope, finalization_id, plan_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(meta.generation, batch.batchId, batch.previousBatchId ?? null, meta.planHash, stage, scope, revision?.id ?? null,
      stringifyStructuredFacts(RemediationPlanSchema.parse({ ...plan, packages })));
}

export function priorRemediationDecisions(db: LedgerSql, generation: number, stage: 4 | 5, scope: string, batchId: string) {
  return db.prepare(`WITH RECURSIVE history(batch_id, depth) AS (
      SELECT ?, 0 UNION ALL
      SELECT b.previous_batch_id, h.depth + 1 FROM history h JOIN remediation_batches b ON b.batch_id = h.batch_id
      WHERE b.generation = ? AND b.previous_batch_id IS NOT NULL
    )
    SELECT d.decision FROM history h JOIN remediation_batches b USING(batch_id)
    JOIN remediation_decisions d USING(generation, batch_id)
    WHERE b.generation = ? AND b.stage = ? AND b.scope = ? AND b.plan_hash = (SELECT plan_hash FROM run_meta)
    ORDER BY h.depth DESC, d.package_id`).all(batchId, generation, generation, stage, scope)
    .map(r => parseJsonWithSchema(str(r['decision']), RemediationDecisionSchema, 'remediation_decisions.decision'));
}

/** Package rows point directly at the accepted decision or hold a non-publication outcome. */
export function readRemediation(db: LedgerSql, generation: number, batchId: string) {
  const key = [generation, batchId] as const;
  const row = db.prepare('SELECT * FROM remediation_batches WHERE generation = ? AND batch_id = ?').get(...key);
  if (!row) return undefined;
  const plan = parseJsonWithSchema(str(row['plan_json']), RemediationPlanSchema, 'remediation_batches.plan_json');
  const rows = db.prepare('SELECT * FROM remediation_decisions WHERE generation = ? AND batch_id = ?').all(...key);
  const byId = new Map(rows.map(r => [str(r['package_id']), r]));
  const decisions: RemediationDecision[] = [];
  let commit = plan.preBatchCommit;
  let tree = plan.preBatchTree;
  const packages: RemediationBatch['packages'] = plan.packages.map(pkg => {
    const r = byId.get(pkg.id);
    if (!r) return { ...pkg, status: 'pending' };
    const decision = parseJsonWithSchema(str(r['decision']), RemediationDecisionSchema, 'remediation_packages.decision');
    const { invocationId, workPackageId, outcome, modifiedFiles, failureReason, verificationFailure, scopeRequests } = decision;
    const commitOid = str(r['commit_oid']);
    if (workPackageId !== pkg.id || invocationId !== r['invocation_id'] || Boolean(commitOid) !== (outcome === 'promoted')
      || (commitOid && commitOid !== commit && r['expected_parent'] !== commit)) {
      throw new LedgerFactError(`Inconsistent remediation decision ${batchId}/${pkg.id}`);
    }
    if (commitOid) {
      commit = commitOid;
      tree = str(r['result_tree']);
    }
    decisions.push(decision);
    return { ...pkg, status: commitOid ? 'promoted' : 'failed', commitOid: commitOid || undefined,
      modifiedFiles, failureReason, verificationFailure, scopeRequests };
  });
  if (plan.batchId !== batchId || (plan.previousBatchId ?? null) !== row['previous_batch_id'] || decisions.length !== rows.length) {
    throw new LedgerFactError(`Invalid remediation plan ${batchId}`);
  }
  const batch: RemediationBatch = {
    ...plan, packages, lastPromotedCommit: commit, lastPromotedTree: tree,
    combinedVerificationFailure: row['combined_failure_json'] == null ? undefined : parseJsonWithSchema(
      str(row['combined_failure_json']), CombinedRemediationVerificationFailureSchema, 'remediation_batches.combined_failure_json'),
  };
  const finalizationId = row['finalization_id'] == null ? undefined : str(row['finalization_id']);
  return { stage: Number(row['stage']), scope: str(row['scope']), planHash: str(row['plan_hash']), finalizationId, batch, decisions };
}

export function decideRemediation(db: LedgerSql, meta: RunMetaRow, batchId: string, decisions: readonly RemediationDecision[],
  combined?: RemediationBatch['combinedVerificationFailure'], receipt?: PromotionReceipt, revision?: FinalizationRevision) {
  const state = readRemediation(db, meta.generation, batchId);
  if (!state || state.planHash !== meta.planHash || state.finalizationId !== revision?.id
    || state.batch.lastPromotedCommit !== (revision?.commitOid ?? meta.activeCommit)
    || (receipt && (receipt.kind !== 'repair' || receipt.planHash !== meta.planHash))) {
    throw new LedgerFactError(`Stale or foreign remediation ${batchId}`);
  }
  const { batch, stage } = state;
  const pending = batch.packages.filter(p => p.status === 'pending');
  const ids = decisions.map(d => d.workPackageId);
  if ((stage === 4 && (ids.length !== 1 || ids[0] !== pending[0]?.id))
    || (stage === 5 && (receipt || combined) && !isDeepStrictEqual(ids, pending.map(p => p.id)))
    || (combined && !isDeepStrictEqual(ids, combined.packageIds))) {
    throw new LedgerFactError(`Out-of-order remediation ${batchId}`);
  }
  const paths = [...(batch.failingTest?.paths ?? [])];
  for (const [index, raw] of decisions.entries()) {
    const d = RemediationDecisionSchema.parse(raw);
    const pkg = pending.find(p => p.id === d.workPackageId);
    if (!pkg || d.round !== batch.sourceRound || (d.outcome === 'promoted') !== Boolean(receipt)
      || (d.outcome === 'batch-rejected') !== Boolean(combined)
      || !isDeepStrictEqual(d.findings.map(f => f.id), pkg.findingIds)
      || d.feedback && (stage !== 5 || batch.verification === 'cold' || !['promoted', 'no-edits'].includes(d.outcome)
        || d.feedback.round !== d.round || d.feedback.findingIds.some(id => !pkg.findingIds.includes(id)))
      || Object.keys(d.scopeRequests ?? {}).some(id => !pkg.findingIds.includes(id))
      || receipt && (d.failureReason || d.verificationFailure || d.findings.some(f => f.retryVerification)
        || !d.modifiedFiles.length || d.modifiedFiles.some(path => !pkg.affectedPaths.some(p => isPathInsidePrefix(path, p))))) {
      throw new LedgerFactError(`Invalid remediation decision ${batchId}/${d.workPackageId}`);
    }
    paths.push(...d.modifiedFiles);
    const inserted = db.prepare(`INSERT INTO remediation_packages (generation, batch_id, package_id, invocation_id, op_id, op_index, rejection_json)
      SELECT generation, ?, ?, id, ?, ?, ? FROM invocations
      WHERE id = ? AND generation = ? AND stage = ? AND role = 'resolver' AND status != 'pending'`)
      .run(batchId, pkg.id, receipt?.opId ?? null, receipt ? index : null, receipt ? null : stringifyStructuredFacts(d),
        d.invocationId, meta.generation, stage);
    if (inserted.changes !== 1) throw new LedgerFactError(`Missing resolver invocation ${d.invocationId}`);
  }
  if (receipt && (new Set(paths).size !== paths.length || !isDeepStrictEqual(paths.sort(), Object.values(receipt.authoredDelta).flat().sort()))) {
    throw new LedgerFactError(`Remediation footprint mismatch ${batchId}`);
  }
  if (combined) db.prepare('UPDATE remediation_batches SET combined_failure_json = ? WHERE generation = ? AND batch_id = ?')
    .run(stringifyStructuredFacts(CombinedRemediationVerificationFailureSchema.parse(combined)), meta.generation, batchId);
}
