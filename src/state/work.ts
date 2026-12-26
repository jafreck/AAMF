import { z } from 'zod';
import type { RepairFinding, Revision } from '../contracts.ts';
import type { Policy } from '../migration/policy.ts';
import { recordFindings } from '../migration/repair-state.ts';
import { accepted, object, required, tip, type Decision } from './identity.ts';
import { hash, integer } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import * as sql from './sql.generated.ts';

export interface Work {
  stage: number;
  name: string;
  stream: string;
  base?: Decision;
  plan?: string;
  policy: Policy;
  scope: readonly string[];
  dependencies: readonly string[];
  deltas?: readonly { from: Decision; to: Decision }[];
}

export interface Attempt extends Work {
  work: string;
  attempt: number;
  number: number;
}

export function failures(db: Statements, name: string, generation: number, session?: string) {
  return integer(db, `SELECT count(*) n FROM attempts a JOIN work w ON a.work=w.id
    WHERE w.generation=? AND w.name=? AND a.outcome IN ('failed','no-edit') AND (? IS NULL OR a.session=?)`,
  generation, name, session ?? null, session ?? null);
}

export function lastFailure(db: Statements, name: string, generation: number) {
  const last = db.prepare(`SELECT a.feedback FROM attempts a JOIN work w ON w.id=a.work
    WHERE w.name=? AND w.generation=? AND a.outcome IN ('failed','no-edit')
    ORDER BY a.id DESC LIMIT 1`).get(name, generation);
  return last && z.string().parse(last.feedback);
}

export function assertOpen(writer: Writer, job: Attempt) {
  if (!writer.db.prepare(`SELECT 1 FROM attempts a JOIN work w ON w.id=a.work
    WHERE a.id=? AND a.work=? AND a.session=? AND a.outcome IS NULL AND w.generation=? AND w.profile=?`)
    .get(job.attempt, job.work, writer.session, writer.generation, writer.profile)) throw new Error('Attempt not owned or already closed');
}

export function workId(writer: Writer, input: Work, expected: number | null, deps: readonly (readonly [string, number])[]) {
  return hash({
    generation: writer.generation, stage: input.stage, name: input.name, stream: input.stream, base: input.base?.id,
    expected, plan: input.plan, policy: input.policy, scope: [...input.scope].sort(), profile: writer.profile,
    deps, deltas: (input.deltas ?? []).map(({ from, to }) => [from.id, to.id]),
  });
}

export function begin(writer: Writer, input: Work): Attempt {
  return write(writer, db => {
    if (!db.prepare(`SELECT 1 FROM run WHERE profile=? AND NOT EXISTS(
      SELECT 1 FROM recovery_intents WHERE outcome IS NULL) AND NOT EXISTS(
      SELECT 1 FROM adoptions WHERE acceptance IS NULL AND error IS NULL AND name<>?)`)
      .get(writer.profile, input.name)) throw new Error('Pending recovery transition');
    if (accepted(db, input.name)) throw new Error(`Already accepted ${input.name}`);
    const expected = tip(db, input.stream)?.id ?? null;
    if (expected !== null && input.base?.id !== expected) throw new Error('Stale input revision');
    if (input.base && !db.prepare('SELECT 1 FROM current WHERE id=? AND oid=? AND tree=?')
      .get(input.base.id, input.base.commit, input.base.tree)) throw new Error('Invalid fork revision');
    const deps = [...new Set(input.dependencies)].sort().map(key => [key, required(db, key).id] as const);
    const base = input.base?.id ?? null;
    const work = workId(writer, input, expected, deps);
    db.prepare('INSERT INTO work VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(work, writer.generation, input.stage, input.name, input.stream, base, expected, input.plan ?? null,
        input.policy, JSON.stringify(input.scope), writer.profile);
    for (const [stream, id] of deps) {
      db.prepare('INSERT INTO dependencies VALUES(?,?,?) ON CONFLICT DO NOTHING').run(work, stream, id);
    }
    for (const [ordinal, delta] of (input.deltas ?? []).entries()) {
      const { from, to } = delta;
      for (const rev of [from, to]) {
        if (!db.prepare('SELECT 1 FROM decisions WHERE id=? AND oid=? AND tree=?').get(rev.id, rev.commit, rev.tree)) {
          throw new Error('Composition revision mismatch');
        }
      }
      const retained = db.prepare(sql.RETAINED_COMPOSITION)
        .get(input.name, input.name, writer.generation, to.id, from.id);
      if (!retained && !db.prepare('SELECT 1 FROM current a,current b WHERE a.id=? AND b.id=?').get(from.id, to.id)) {
        throw new Error('Inapplicable composition input');
      }
      db.prepare('INSERT INTO composition_inputs VALUES(?,?,?,?) ON CONFLICT DO NOTHING').run(work, ordinal, from.id, to.id);
    }
    const attempt = Number(db.prepare('INSERT INTO attempts(work,session,started) VALUES(?,?,?)')
      .run(work, writer.session, Date.now()).lastInsertRowid);
    return { ...input, work, attempt, number: failures(db, input.name, writer.generation) + 1 };
  });
}

export function rejectAttempt(db: Statements, job: Attempt, reason: string, issues: readonly RepairFinding[], outcome = 'failed',
  assignment?: number) {
  db.prepare('UPDATE attempts SET outcome=?,ended=?,feedback=? WHERE id=?').run(outcome, Date.now(), reason, job.attempt);
  db.prepare(sql.RECORD_REJECTIONS).run(Number(issues.length > 0), job.attempt, assignment ?? null, job.attempt, job.attempt);
  db.prepare(`UPDATE repair_packages SET outcome='failed' WHERE outcome IS NULL
    AND assignment IN (SELECT id FROM assignments WHERE attempt=?)`).run(job.attempt);
  recordFindings(db, job, issues);
}

export function rejectEdit(writer: Writer, job: Attempt, assignment: number, reason: string, revision?: Revision) {
  write(writer, db => {
    assertOpen(writer, job);
    if (revision) {
      object(db, revision);
      db.prepare('UPDATE attempts SET authored=? WHERE id=?').run(revision.commit, job.attempt);
    }
    rejectAttempt(db, job, reason, [], 'failed', assignment);
  });
}

export function fail(writer: Writer, job: Attempt, reason: string, issues: readonly RepairFinding[] = [], outcome?: 'no-edit') {
  write(writer, db => {
    assertOpen(writer, job);
    rejectAttempt(db, job, reason, issues, outcome);
  });
}

export function reconciledPaths(db: Statements, attempt: number): string[] {
  return db.prepare('SELECT path FROM reconciled_paths WHERE attempt=? ORDER BY path')
    .all(attempt).map(row => z.string().parse(row.path));
}

export function insertCandidate(db: Statements, attempt: Attempt, pure: Revision, wired: Revision,
  protectedPaths: string[], priorAttempt?: number, reconciled: readonly string[] = []) {
  object(db, pure);
  object(db, wired);
  db.prepare('INSERT INTO candidates VALUES(?,?,?,?)').run(attempt.attempt, pure.commit, wired.commit, priorAttempt ?? null);
  db.prepare('UPDATE attempts SET authored=? WHERE id=?').run(pure.commit, attempt.attempt);
  for (const file of protectedPaths) db.prepare('INSERT INTO protected_paths VALUES(?,?,?)').run(attempt.work, file, pure.commit);
  for (const file of new Set(reconciled)) db.prepare('INSERT INTO reconciled_paths VALUES(?,?)').run(attempt.attempt, file);
}

export function recordCandidate(writer: Writer, attempt: Attempt, pure: Revision, wired: Revision,
  protectedPaths: string[] = [], priorAttempt?: number, reconciled: readonly string[] = []) {
  write(writer, db => {
    assertOpen(writer, attempt);
    if (priorAttempt !== undefined && !db.prepare(`SELECT 1 FROM candidates c JOIN attempts a ON a.id=c.attempt
      WHERE c.attempt=? AND a.work=? AND c.oid=? AND a.outcome IS NOT NULL`).get(priorAttempt, attempt.work, pure.commit)) {
      throw new Error('Invalid retained candidate');
    }
    insertCandidate(db, attempt, pure, wired, protectedPaths, priorAttempt, reconciled);
  });
}
