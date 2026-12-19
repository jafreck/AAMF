import { z } from 'zod';
import { result, type Gate } from '../contracts.ts';
import { assertRepairs } from '../migration/repair-state.ts';
import type { Attempt } from './facts.ts';
import { hash, write, type Writer } from './schema.ts';

export function gateFingerprint(checks: Gate[]) {
  return hash(checks.map(gate => ({
    name: gate.name, passed: gate.passed, exitCode: gate.exitCode, waiver: gate.waiver,
    binding: 'binding' in gate ? gate.binding : undefined,
  })));
}

export function bindAuditProof(writer: Writer, job: Attempt, execution: number, fingerprint: string) {
  return write(writer, db => {
    // A composed contribution is already bound by the subject tree. Independently
    // versioned prerequisites, including certificates, must still match exactly.
    const dependencies = db.prepare(`SELECT d.stream,d.version FROM dependencies d
      LEFT JOIN composition_inputs i ON i.work=d.work AND i.delta=d.version
      WHERE d.work=? AND i.work IS NULL ORDER BY d.stream`).all(job.work);
    const identity = hash([writer.generation, writer.profile, job.stage, job.policy, job.plan, dependencies, fingerprint]);
    const prior = db.prepare(`SELECT p.verification,v.audit FROM audit_proofs p JOIN verifications v ON v.id=p.verification
      JOIN current d ON d.attempt=v.attempt AND d.tree=v.subject
      JOIN assignments a ON a.id=v.audit AND a.attempt=v.attempt AND a.role='auditor' AND a.target=v.subject
      JOIN gates g ON g.verification=v.id AND g.name='audit' AND g.passed=1
      WHERE p.identity=? AND p.reused IS NULL AND a.input->>'job'='audit' AND v.kind='audit' AND v.actual=v.subject
      ORDER BY p.verification DESC LIMIT 1`).get(identity);
    db.prepare('INSERT INTO audit_proofs VALUES(?,?,?)').run(execution, identity, prior?.verification ?? null);
    return prior && z.number().parse(prior.audit);
  });
}

export function bindShardAudit(writer: Writer, job: Attempt, verification: number) {
  if (!job.base || !job.plan) return;
  const { db } = writer;
  const round = db.prepare(`SELECT DISTINCT r.id,json_array_length(r.manifest,'$.shards') expected FROM shard_settlements s
    JOIN convergence_rounds r ON r.id=s.round JOIN candidates c ON c.attempt=s.attempt AND c.oid=r.subject
    JOIN objects o ON o.oid=r.subject JOIN verifications v ON v.id=? AND v.attempt=c.attempt AND v.subject=o.tree
    WHERE s.attempt=? AND r.generation=? AND r.boundary=? AND r.base=? AND r.manifest->>'kind'='verdict'
      AND r.manifest->>'profile'=? AND r.manifest->>'plan'=?`)
    .get(verification, job.attempt, writer.generation, job.policy, job.base.id, writer.profile, job.plan);
  if (!round?.expected) return;
  const covered = db.prepare(`SELECT u.shard,path.value FROM shard_uses u JOIN assignments a ON a.id=u.assignment
    JOIN json_each(a.result,'$.checkedFiles') path WHERE u.round=? AND a.result->>'status'='pass'
    AND json_array_length(a.result,'$.findings')=0`).all(round.id);
  if (new Set(covered.map(row => row.shard)).size !== round.expected) return;
  const files = new Set(covered.map(row => row.value));
  const measured = db.prepare('SELECT path FROM audit_files WHERE verification=?').all(verification);
  if (measured.some(row => !files.has(row.path))) return;
  write(writer, tx => tx.prepare('INSERT INTO audit_rounds VALUES(?,?)').run(verification, round.id));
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
    if (verdict.status !== 'pass' || verdict.findings.length) throw new Error('Unresolved audit findings');
    return verdict.witnessed;
  });
  const witnessed = new Set(witnesses);
  const assigned = z.object({ obligations: z.array(z.string()) });
  const obligations = proof.settle ? db.prepare('SELECT name FROM obligations WHERE plan=?').all(job.plan ?? null).map(row => String(row.name))
    : sources.flatMap(row => assigned.parse(JSON.parse(String(row.input))).obligations);
  if (witnessed.size !== witnesses.length || obligations.some(name => !witnessed.has(name))) throw new Error('Outstanding obligations');
  if (proof.settle) assertSettlements(writer, job, obligations, proof);
  if (proof.repairing) assertRepairs(db, job.attempt, verification);
  return obligations;
}

function assertSettlements(writer: Writer, job: Attempt, obligations: string[], { tree, cold }: { tree: string; cold: number }) {
  const { db } = writer;
  const settlements = db.prepare(`SELECT s.obligation,s.status,s.waiver,s.kind FROM shard_settlements s
    JOIN convergence_rounds r ON r.id=s.round JOIN candidates c ON c.attempt=s.attempt AND c.oid=r.subject
    JOIN shard_uses h ON h.round=s.round AND h.shard=s.shard JOIN assignments a ON a.id=h.assignment
    WHERE s.attempt=? AND r.generation=? AND r.boundary=? AND a.target=? AND a.role='auditor'
      AND a.input->>'job'='verdict' AND a.result->>'status'='pass'
      AND EXISTS(SELECT 1 FROM json_each(a.result,'$.witnessed') WHERE value=s.obligation)`)
    .all(job.attempt, writer.generation, job.policy, tree);
  const settled = new Set(settlements.map(row => row.obligation));
  if (!obligations.length || obligations.some(name => !settled.has(name)) ||
    settlements.some(row => row.status !== 'satisfied' && !(row.status === 'waived' && row.kind === 'provisional' && row.waiver))) {
    throw new Error('Missing shard settlement');
  }
  if (settlements.some(row => row.kind === 'provisional' && row.status === 'satisfied') &&
    !db.prepare(`SELECT 1 FROM gates WHERE verification=? AND name='oracle-verify' AND passed=1 AND binding IS NOT NULL`).get(cold)) {
    throw new Error('Missing provisional behavioral proof');
  }
}
