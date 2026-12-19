import { z } from 'zod';
import { issue, result, type Gate, type Issue, type Result, type Revision } from '../contracts.ts';
import { grant } from '../migration/repair-state.ts';
import { required, revision, type Decision } from './facts.ts';
import { hash, integer, write, type Writer } from './schema.ts';

type Boundary = 'oracle' | 'verified' | 'final';

export function exhausted(writer: Writer, boundary: Boundary, reason: string): never {
  write(writer, db => {
    db.prepare('INSERT OR REPLACE INTO convergence_limits VALUES(?,?,?,?)')
      .run(writer.session, boundary, reason, required(db).id);
  });
  throw new Error(`${boundary} exhausted: ${reason}`);
}

export function round(writer: Writer, boundary: Boundary, base: Decision, subject: Revision, pass: number, manifest: unknown) {
  const { generation, session } = writer;
  const json = JSON.stringify(manifest);
  return write(writer, db => {
    db.prepare(`INSERT INTO convergence_rounds(generation,session,boundary,base,pass,subject,manifest,fingerprint)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(generation, session, boundary, base.id, pass, subject.commit, json, hash([generation, subject.tree, manifest]));
    return z.number().parse(db.prepare(`SELECT id FROM convergence_rounds WHERE generation=? AND boundary=?
      AND base=? AND pass=? AND subject=? AND manifest=?`).get(generation, boundary, base.id, pass, subject.commit, json)?.id);
  });
}

export function rounds(writer: Writer, boundary: Boundary) {
  return integer(writer.db, 'SELECT count(*) n FROM convergence_rounds WHERE boundary=? AND session=?',
    boundary, writer.session);
}

export function failuresInSession(writer: Writer, name: string) {
  return integer(writer.db, `SELECT count(*) n FROM attempts a JOIN work w ON w.id=a.work
    WHERE w.name=? AND a.session=? AND a.outcome IN ('failed','no-edit')`, name, writer.session);
}

export function blocked(writer: Writer, roundId: number, verification: number, signature: string, scoped: boolean) {
  write(writer, db => {
    db.prepare('INSERT INTO workspace_failures VALUES(?,?,?,?)')
      .run(roundId, verification, signature, scoped ? null : 'blocked');
  });
}

export interface Batch {
  id: number;
  base: Decision;
  gates: Gate[];
  scope: 'workspace' | 'cold';
}

const recordedGates = z.array(z.object({
  name: z.string(), passed: z.boolean(), diagnostics: z.string(), durationMs: z.number(),
  findings: z.array(issue).optional(), exitCode: z.number().optional(),
})).min(1);

function checks(writer: Writer, verification: number) {
  return recordedGates.parse(writer.db.prepare('SELECT * FROM gates WHERE verification=? ORDER BY rowid')
    .all(verification).map(g => ({ ...g, durationMs: g.duration, passed: !!g.passed,
      exitCode: g.exitCode ?? undefined, findings: g.findings ? JSON.parse(z.string().parse(g.findings)) : undefined })));
}

export function currentChecks(writer: Writer, batch: Batch, base: Decision) {
  if (base.id === batch.base.id) return batch.gates;
  const row = writer.db.prepare(`SELECT a.verification FROM workspace_admissions a JOIN workspace_packages p USING(assignment)
    WHERE p.round=? AND a.attempt=? AND admitted=1`).get(batch.id, base.attempt);
  if (!row) throw new Error('Unexpected integration head during ordered admission');
  return checks(writer, z.number().parse(row.verification));
}

export function pending(writer: Writer): Batch | undefined {
  const row = writer.db.prepare(`SELECT r.id,r.base,w.verification,v.kind FROM convergence_rounds r
    JOIN workspace_failures w ON w.round=r.id JOIN verifications v ON v.id=w.verification
    WHERE r.generation=? AND w.conclusion IS NULL ORDER BY r.id DESC LIMIT 1`).get(writer.generation);
  if (row) return {
    id: z.number().parse(row.id), base: revision(writer.db, z.number().parse(row.base)),
    gates: checks(writer, z.number().parse(row.verification)),
    scope: z.enum(['workspace', 'cold']).parse(row.kind),
  };
}

export function conclude(writer: Writer, batch: Batch) {
  write(writer, db => {
    const expanded = db.prepare(`SELECT 1 FROM workspace_packages p JOIN repair_scopes s USING(assignment)
      WHERE p.round=? AND s.approved=1`).get(batch.id);
    const outcome = required(db).id !== batch.base.id ? 'edited' : expanded ? 'expanded' : 'stalled';
    db.prepare('UPDATE workspace_failures SET conclusion=? WHERE round=?').run(outcome, batch.id);
  });
}

function permitted(findings: Issue[], path: string) {
  return path !== '.' && findings.some(f => f.paths.some(root => root === path || path.startsWith(`${root}/`)));
}

export function recordGrants(writer: Writer, assignment: number, scope: string[], findings: Issue[],
  requests: NonNullable<Result['scopeRequests']>) {
  write(writer, db => {
    for (const request of requests) {
      const approved = request.paths.every(path => permitted(findings, path)) &&
        request.paths.some(path => !scope.some(root => root === path || path.startsWith(`${root}/`)));
      grant(db, assignment, request.id, request.paths, request.reason, approved);
    }
  });
}

export function expandedRepairs(writer: Writer, batch: Batch, findings: Issue[]) {
  // Regroup on the next round only. An earlier grant cannot outlive the current gate's authorization.
  const additions = writer.db.prepare(`SELECT f.code,s.paths FROM repair_scopes s JOIN findings f ON f.id=s.finding
    JOIN workspace_packages p USING(assignment) JOIN convergence_rounds r ON r.id=p.round
    WHERE r.generation=? AND r.id<? AND s.approved=1 ORDER BY p.round,p.ordinal`).all(writer.generation, batch.id);
  return findings.map(f => {
    const extra = additions.filter(a => a.code === f.id).flatMap(a =>
      z.array(z.string()).parse(JSON.parse(z.string().parse(a.paths)))).filter(path => permitted(findings, path));
    return { ...f, paths: [...new Set([...f.paths, ...extra])] };
  });
}

export function outcomes(writer: Writer) {
  return writer.db.prepare(`SELECT f.signature,f.conclusion FROM workspace_failures f
    JOIN convergence_rounds r ON r.id=f.round WHERE r.session=? ORDER BY f.round DESC LIMIT 5`).all(writer.session);
}

export function resolved(writer: Writer, batch: Batch, index: number) {
  const row = writer.db.prepare(`SELECT p.outcome,p.authored,o.tree FROM workspace_packages w
    JOIN repair_packages p USING(assignment) LEFT JOIN objects o ON o.oid=p.authored
    WHERE w.round=? AND w.ordinal=?`).get(batch.id, index);
  if (!row) return;
  if (row.outcome !== 'edited') return null;
  return { commit: z.string().parse(row.authored), tree: z.string().parse(row.tree) };
}

export function recoverResolution(writer: Writer, batch: Batch, index: number, name: string) {
  const row = writer.db.prepare(`SELECT p.assignment,a.id FROM repair_packages p
    JOIN assignments s ON s.id=p.assignment JOIN attempts a ON a.id=s.attempt JOIN work w ON w.id=a.work
    WHERE w.name=? AND w.base=? AND w.generation=? AND p.base=? AND p.outcome IN ('edited','no-edit')
    ORDER BY a.id DESC LIMIT 1`).get(name, batch.base.id, writer.generation, batch.base.commit);
  if (!row) return false;
  recordResolution(writer, batch, index, Number(row.assignment), Number(row.id));
  return true;
}

export function recordResolution(writer: Writer, batch: Batch, index: number, assignment: number, attempt: number) {
  write(writer, db => {
    db.prepare('INSERT INTO workspace_packages VALUES(?,?,?)').run(batch.id, index, assignment);
    db.prepare(`UPDATE attempts SET outcome='resolved',ended=? WHERE id=? AND outcome IS NULL`).run(Date.now(), attempt);
  });
}

export function admission(writer: Writer, batch: Batch, index: number, attempt: number, verification: number, passed: boolean) {
  write(writer, db => {
    db.prepare(`INSERT INTO workspace_admissions SELECT ?,assignment,?,? FROM workspace_packages WHERE round=? AND ordinal=?`)
      .run(attempt, verification, Number(passed), batch.id, index);
  });
}

export function published(writer: Writer, unit: string) {
  const row = writer.db.prepare(`SELECT c.version FROM certificates c JOIN tips t ON t.id=c.acceptance
    WHERE c.unit=? AND t.stream=?`).get(unit, `unit:${unit}`);
  if (!row) throw new Error(`Missing publication for ${unit}`);
  return revision(writer.db, z.number().parse(row.version));
}

export function provisionalUnits(writer: Writer) {
  const rows = writer.db.prepare(`SELECT c.unit FROM certificates c JOIN tips t ON t.id=c.acceptance
    JOIN assessments a ON a.verification=c.verification
    WHERE t.stream='unit:'||c.unit AND a.status='provisional'`).all();
  return new Set(rows.map(row => z.string().parse(row.unit)));
}

interface Settlement {
  id: string; shard: string; kind: string; status: string; waiver?: string;
}

export function recordSettlements(writer: Writer, attempt: number, roundId: number, settlements: Settlement[]) {
  write(writer, db => {
    const store = db.prepare('INSERT INTO shard_settlements VALUES(?,?,?,?,?,?,?)');
    for (const { id, shard, kind, status, waiver } of settlements) {
      store.run(attempt, roundId, id, shard, kind, status, waiver ?? null);
    }
  });
}

export function review(writer: Writer, roundId: number, shard: string) {
  const row = writer.db.prepare(`SELECT a.result FROM shard_uses r JOIN assignments a ON a.id=r.assignment
    WHERE r.round=? AND r.shard=?`).get(roundId, shard);
  if (row) return result.parse(JSON.parse(z.string().parse(row.result)));
}

export function reuseMatchingShardReview(writer: Writer, roundId: number, shard: string) {
  const matched = write(writer, db => db.prepare(`INSERT INTO shard_uses
    SELECT ?,r.shard,r.assignment FROM shard_reviews r JOIN convergence_rounds c ON c.id=r.round
    JOIN assignments a ON a.id=r.assignment
    WHERE c.fingerprint=(SELECT fingerprint FROM convergence_rounds WHERE id=?) AND r.shard=?
      AND a.result->>'status'='pass' AND json_array_length(a.result,'$.findings')=0
    ORDER BY r.round DESC LIMIT 1`).run(roundId, roundId, shard).changes);
  if (matched) return review(writer, roundId, shard);
}

export function recordReview(writer: Writer, roundId: number, shard: string, assignment: number, attempt: number) {
  write(writer, db => {
    const recorded = db.prepare(`INSERT INTO shard_reviews SELECT c.id,?,a.id FROM convergence_rounds c
      JOIN objects o ON o.oid=c.subject JOIN assignments a ON a.target=o.tree AND a.role='auditor'
      WHERE c.id=? AND a.id=? AND a.attempt=? AND a.input->>'job'=c.manifest->>'kind'`).run(shard, roundId, assignment, attempt);
    if (!recorded.changes) throw new Error('Shard review binding mismatch');
    db.prepare('INSERT INTO shard_uses VALUES(?,?,?)').run(roundId, shard, assignment);
    db.prepare(`UPDATE attempts SET outcome='reviewed',ended=? WHERE id=? AND outcome IS NULL`).run(Date.now(), attempt);
  });
}
