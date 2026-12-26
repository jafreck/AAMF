import { z } from 'zod';
import { isDeferredFinding, result, type Gate } from '../contracts.ts';
import { assertRepairs } from '../migration/repair-state.ts';
import type { Attempt } from './work.ts';
import { latestPlanRevision } from './plan-revisions.ts';
import { hash } from './schema.ts';
import { write, type Writer } from './transaction.ts';
import * as sql from './sql.generated.ts';

export function gateFingerprint(checks: Gate[]) {
  return hash(checks.map(gate => ({
    name: gate.name, passed: gate.passed, exitCode: gate.exitCode, waiver: gate.waiver,
    binding: 'binding' in gate ? gate.binding : undefined,
  })));
}

export function bindAuditProof(writer: Writer, job: Attempt, execution: number, fingerprint: string) {
  return write(writer, db => {
    const independentDependencies = db.prepare(`SELECT d.stream,d.version FROM dependencies d
      LEFT JOIN composition_inputs i ON i.work=d.work AND i.delta=d.version
      WHERE d.work=? AND i.work IS NULL ORDER BY d.stream`).all(job.work);
    const identity = hash([writer.generation, writer.profile, job.stage, job.policy, job.plan, independentDependencies, fingerprint]);
    const prior = db.prepare(sql.MATCHING_AUDIT_PROOF).get(identity);
    db.prepare('UPDATE verifications SET audit_identity=?,audit_reused=? WHERE id=? AND ended IS NULL AND audit_identity IS NULL')
      .run(identity, prior?.verification ?? null, execution);
    return prior && z.number().parse(prior.audit);
  });
}

export function bindShardAudit(writer: Writer, job: Attempt, verification: number) {
  if (!job.base || !job.plan) return;
  const { db } = writer;
  const round = db.prepare(sql.SHARD_AUDIT_ROUND)
    .get(verification, job.attempt, writer.generation, job.policy, job.base.id, writer.profile, job.plan);
  if (!round?.expected) return;
  const covered = db.prepare(`SELECT u.shard,path.value FROM shard_uses u JOIN assignments a ON a.id=u.assignment
    JOIN json_each(a.result,'$.checkedFiles') path WHERE u.round=? AND a.result->>'status'='pass'
    AND json_array_length(a.result,'$.findings')=0`).all(round.id);
  if (new Set(covered.map(row => row.shard)).size !== round.expected) return;
  const files = new Set(covered.map(row => row.value));
  const measured = db.prepare('SELECT path FROM audit_files WHERE verification=?').all(verification);
  if (measured.some(row => !files.has(row.path))) return;
  write(writer, tx => tx.prepare('UPDATE verifications SET audit_round=? WHERE id=? AND ended IS NULL AND audit_round IS NULL')
    .run(round.id, verification));
  return true;
}

export function auditWitnesses(writer: Writer, job: Attempt, verification: number,
  proof: { settle: boolean; cold: number; tree: string; repairing: boolean }) {
  const { db } = writer;
  const sources = db.prepare(`SELECT a.input,a.result FROM audit_sources s JOIN assignments a ON a.id=s.assignment
    JOIN verifications v ON v.id=s.verification AND a.target=v.subject
    WHERE s.verification=? AND a.role='auditor'`).all(verification);
  if (!sources.length) throw new Error('Missing independent audit');
  const witnesses = sources.flatMap(source => {
    const verdict = result.parse(JSON.parse(String(source.result)));
    if (verdict.status !== 'pass' || verdict.findings.some(finding => !isDeferredFinding(finding, job.stage))) {
      throw new Error('Unresolved audit findings');
    }
    return verdict.witnessed;
  });
  const witnessed = new Set(witnesses);
  const assigned = z.object({ obligations: z.array(z.string()) });
  const activePlan = proof.settle && job.plan ? latestPlanRevision(db, writer.generation, job.plan)?.plan : undefined;
  const obligations = proof.settle
    ? (activePlan ? activePlan.obligations.map(item => item.id)
      : db.prepare('SELECT name FROM obligations WHERE plan=?').all(job.plan ?? null).map(row => String(row.name)))
    : sources.flatMap(row => assigned.parse(JSON.parse(String(row.input))).obligations);
  if ((!proof.settle && witnessed.size !== witnesses.length) || obligations.some(name => !witnessed.has(name))) {
    throw new Error('Outstanding obligations');
  }
  if (proof.settle) assertSettlements(writer, job, obligations, proof);
  if (proof.repairing) assertRepairs(db, job.attempt, verification, job.stage);
  return obligations;
}

function assertSettlements(writer: Writer, job: Attempt, obligations: string[], { tree, cold }: { tree: string; cold: number }) {
  const { db } = writer;
  const settlements = db.prepare(sql.SETTLED_OBLIGATIONS).all(job.attempt, writer.generation, job.policy, tree);
  const settled = new Set(settlements.map(row => row.obligation));
  if (!obligations.length || obligations.some(name => !settled.has(name)) ||
    settlements.some(row => row.status !== 'satisfied' && !(row.status === 'waived' && row.kind === 'provisional' && row.waiver))) {
    throw new Error('Missing shard settlement');
  }
  if (settlements.some(row => row.kind === 'provisional' && row.status === 'satisfied') &&
    !db.prepare(`SELECT 1 FROM gates WHERE verification=? AND name='oracle-verify' AND passed=1 AND skipped=0 AND binding IS NOT NULL`).get(cold)) {
    throw new Error('Missing provisional behavioral proof');
  }
}
