import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  PromotionReceiptSchema, type PromotionReceipt, type SafePointRecord,
} from '../../spec/contracts.js';
import { FinalizationRevisionSchema, parseJsonWithSchema, type FinalizationRevision } from '../ledger-schemas.js';
import { getSafePointRow, listObligationRows, recordSafePointOp, upsertObligationOp } from './entities.js';
import { deleteFlowSnapshotOp } from './gates-and-flows.js';
import { releaseObjectsOp, retainObjectsOp } from './objects.js';
import { coldProofs, commitPublicationOp, recordPublicationReceipt } from './projections.js';
import type { LedgerSql } from './sql.js';
import { stringifyStructuredFacts } from './structured-json.js';
import type { CommitPublicationInput, FinalizationAcceptance, RunMetaRow } from './types.js';

export type FinalizationBase = Pick<FinalizationRevision, 'verifiedCommit' | 'verifiedTree' | 'profileId'>;

export function getFinalizationRow(db: LedgerSql, generation: number): FinalizationRevision | undefined {
  const row = db.prepare('SELECT revision_json FROM finalization_revisions WHERE generation = ?').get(generation);
  return row && parseJsonWithSchema(String(row['revision_json']), FinalizationRevisionSchema, 'finalization_revisions.revision_json');
}

function save(db: LedgerSql, revision: FinalizationRevision, prior?: FinalizationRevision): FinalizationRevision {
  const next = FinalizationRevisionSchema.parse(revision);
  db.prepare('INSERT OR REPLACE INTO finalization_revisions (generation, revision_json) VALUES (?, ?)')
    .run(next.generation, stringifyStructuredFacts(next));
  if (prior?.commitOid !== next.commitOid || prior.failingTest?.commitOid !== next.failingTest?.commitOid) {
    retainObjectsOp(db, 'finalization', [next.commitOid, ...(next.failingTest ? [next.failingTest.commitOid] : [])], next.generation);
  }
  return next;
}

function baseDigest(db: LedgerSql, meta: RunMetaRow, base: FinalizationBase): string {
  const verified = db.prepare(`SELECT id, certificate_set_id FROM safe_points
    WHERE name = 'verified' AND current_record = 1 AND active_line = 1 AND generation = ?1 AND commit_oid = ?2 AND tree_oid = ?3
    AND NOT EXISTS (SELECT 1 FROM safe_points WHERE name = 'final' AND current_record = 1 AND generation = ?1)`)
    .get(meta.generation, base.verifiedCommit, base.verifiedTree);
  if (!verified || meta.activeCommit !== base.verifiedCommit) {
    throw new Error('Stage 5 finalization no longer owns safe/verified');
  }
  return createHash('sha256').update(JSON.stringify([
    meta.planHash, base.profileId, verified,
    db.prepare('SELECT * FROM obligations ORDER BY obligation_id').all(),
    db.prepare('SELECT unit_id, unit_commit, certificate_id FROM units ORDER BY unit_id').all(),
  ])).digest('hex');
}

export function openFinalizationOp(db: LedgerSql, meta: RunMetaRow, base: FinalizationBase): FinalizationRevision {
  const digest = baseDigest(db, meta, base);
  const existing = getFinalizationRow(db, meta.generation);
  if (existing) {
    if (existing.baseDigest !== digest || existing.generation !== meta.generation || existing.profileId !== base.profileId
      || existing.verifiedTree !== base.verifiedTree || existing.verifiedCommit !== base.verifiedCommit) {
      throw new Error('Stage 5 finalization base changed');
    }
    return existing;
  }
  return save(db, {
    ...base, generation: meta.generation, id: randomUUID(), baseDigest: digest,
    commitOid: base.verifiedCommit, treeOid: base.verifiedTree, phase: 'e2e-tester', awaitingVerification: false,
  });
}

function current(db: LedgerSql, meta: RunMetaRow, id: string): FinalizationRevision {
  const revision = getFinalizationRow(db, meta.generation);
  if (!revision || revision.id !== id || revision.baseDigest !== baseDigest(db, meta, revision)) {
    throw new Error('Stale Stage 5 finalization revision');
  }
  return revision;
}

export function advanceFinalizationOp(
  db: LedgerSql, meta: RunMetaRow, scope: Pick<FinalizationRevision, 'id' | 'phase'>, commitOid: string, receipt: PromotionReceipt,
): void {
  const revision = current(db, meta, scope.id);
  if (revision.prepared || revision.phase !== scope.phase || receipt.expectedParentCommit !== revision.commitOid || receipt.runId !== meta.runId
    || receipt.planHash !== meta.planHash || receipt.generation !== meta.generation
    || (receipt.kind === 'stage' ? revision.phase === 'audit' || revision.awaitingVerification
      : receipt.kind !== 'repair' || !receipt.remediation || !receipt.gateEvidence.length
        || receipt.gateEvidence.some(gate => !gate.passed || gate.treeOid !== receipt.resultTreeOid))) {
    throw new Error('Invalid private Stage 5 publication');
  }
  recordPublicationReceipt(db, meta, PromotionReceiptSchema.parse(receipt), commitOid, revision);
  save(db, { ...revision, commitOid, treeOid: receipt.resultTreeOid, awaitingVerification: revision.phase !== 'audit' }, revision);
}

export function checkpointFinalizationRoleOp(
  db: LedgerSql, meta: RunMetaRow, expected: FinalizationRevision, failingTest?: FinalizationRevision['failingTest'],
): void {
  const revision = current(db, meta, expected.id);
  if (!isDeepStrictEqual(revision, expected) || revision.phase === 'audit') throw new Error('Stale finalization role');
  if (failingTest) {
    if (revision.phase !== 'e2e-tester' || revision.awaitingVerification) throw new Error('Unexpected E2E reproducer');
    save(db, { ...revision, failingTest, awaitingVerification: true }, revision);
  } else {
    save(db, { ...revision, phase: revision.phase === 'e2e-tester' ? 'doc-writer' : 'audit', awaitingVerification: false }, revision);
  }
}

export function closeFinalizationOp(db: LedgerSql, generation: number, id: string, flowIds: readonly string[]): void {
  if (getFinalizationRow(db, generation)?.id !== id) return;
  db.prepare('DELETE FROM finalization_revisions WHERE generation = ?').run(generation);
  releaseObjectsOp(db, 'finalization');
  for (const flowId of flowIds) deleteFlowSnapshotOp(db, flowId);
}

export function prepareFinalizationOp(
  db: LedgerSql, meta: RunMetaRow, expected: FinalizationRevision, prepared: NonNullable<FinalizationRevision['prepared']>,
): void {
  const revision = current(db, meta, expected.id);
  if (!isDeepStrictEqual(revision, expected) || revision.phase !== 'audit' || revision.prepared
    || (revision.treeOid !== revision.verifiedTree && (!prepared.audit?.passed || prepared.audit.treeOid !== revision.treeOid))) {
    throw new Error('Cannot prepare stale or unaudited Stage 5 finalization');
  }
  const before = listObligationRows(db);
  if (before.length !== prepared.decisions.length) throw new Error('Finalization obligation set changed');
  const decisions = prepared.decisions.filter((ob, index) => {
    if (before[index]?.id !== ob.id || ob.status === 'open') throw new Error(`Invalid final obligation ${ob.id}`);
    return !isDeepStrictEqual(before[index], ob);
  });
  const audit = prepared.audit && {
    ...prepared.audit, evidence: { ...prepared.audit.evidence, coldVerificationId: prepared.verificationId },
  };
  save(db, { ...revision, prepared: { ...prepared, audit, decisions } }, revision);
}

/** Only the certified result enters the public line, never its intermediate commits. */
export function acceptFinalizationOp(
  db: LedgerSql, meta: RunMetaRow, acceptance: FinalizationAcceptance, publication?: CommitPublicationInput,
): SafePointRecord {
  const revision = current(db, meta, acceptance.revision.id);
  const { prepared } = revision;
  if (!isDeepStrictEqual(revision, acceptance.revision) || revision.phase !== 'audit' || !prepared
    || (publication ? publication.receipt.kind !== 'stage' || publication.receipt.resultTreeOid !== revision.treeOid
      || publication.receipt.planHash !== meta.planHash || !prepared.audit?.passed
      || prepared.audit.treeOid !== revision.treeOid || !isDeepStrictEqual(publication.receipt.gateEvidence, [prepared.audit])
      : revision.treeOid !== revision.verifiedTree)) {
    throw new Error('Stale or incomplete Stage 5 finalization');
  }
  const proofs = coldProofs(db, meta.generation, revision.treeOid, revision.profileId);
  if (!proofs.some(proof => proof.verificationId === prepared.verificationId)) {
    throw new Error('Missing exact-tree cold verification for Stage 5 finalization');
  }
  for (const ob of prepared.decisions) upsertObligationOp(db, meta.generation, ob);
  if (publication) commitPublicationOp(db, meta, publication);
  recordSafePointOp(db, meta.generation, {
    name: 'final', kind: 'stage', generation: meta.generation,
    commitOid: publication?.commitOid ?? meta.activeCommit, treeOid: revision.treeOid,
    unitCerts: 'current', createdAt: new Date().toISOString(),
  });
  closeFinalizationOp(db, meta.generation, revision.id, acceptance.flowIds);
  return getSafePointRow(db, 'final')!;
}
