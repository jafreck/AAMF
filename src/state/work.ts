import { z } from 'zod';
import type { RepairFinding, Revision } from '../contracts.ts';
import type { Policy } from '../migration/policy.ts';
import { adoptionPayload, attemptRepairJson, packageJson, parseJson, protectedPathJson } from './json-types.ts';
import { accepted, object, required, revision, tip, type Decision } from './identity.ts';
import { hash, integer } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';

export function recordFindings(db: Statements, job: { attempt: number; work: string },
  issues: readonly RepairFinding[], aliases?: readonly string[]) {
  const existingCount = Number(db.prepare('SELECT count(*) n FROM findings WHERE work=?').get(job.work)?.n ?? 0);
  for (const [index, finding] of issues.entries()) {
    const { rawId, sourceRef, filePath, line, evidence } = finding;
    const origin = rawId || sourceRef || filePath || line ? { rawId, sourceRef, filePath, line } : undefined;
    const alias = aliases?.[index] ?? `finding-${existingCount + index + 1}`;
    db.prepare(`INSERT INTO findings(attempt,work,alias,code,message,paths,obligations,severity,category,evidence,test)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(job.attempt, job.work, alias, finding.id, finding.message, JSON.stringify(finding.paths),
      JSON.stringify(finding.obligations), finding.severity ?? null, finding.category ?? null,
      origin || evidence ? JSON.stringify({ origin, ...evidence }) : null, JSON.stringify(finding.test) ?? null);
  }
}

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

export function failures(db: Statements, name: string, generation: number) {
  return integer(db, `SELECT count(*) n FROM attempts a JOIN work_items w ON a.work=w.id
    WHERE w.generation=? AND w.name=? AND a.outcome IN ('failed','no-edit')`, generation, name);
}

export function lastFailure(db: Statements, name: string, generation: number) {
  const last = db.prepare(`SELECT a.feedback FROM attempts a JOIN work_items w ON w.id=a.work
    WHERE w.name=? AND w.generation=? AND a.outcome IN ('failed','no-edit')
    ORDER BY a.id DESC LIMIT 1`).get(name, generation);
  return last && z.string().parse(last.feedback);
}

export function assertOpen(writer: Writer, job: Attempt) {
  if (!writer.db.prepare(`SELECT 1 FROM attempts a JOIN work_items w ON w.id=a.work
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

function isRetainedComposition(db: Statements, generation: number, name: string, fromId: number, toId: number) {
  for (const row of db.prepare('SELECT unit,retained_id,retained_tasks_json FROM unit_state WHERE generation=?').all(generation)) {
    const unit = String(row.unit);
    if (row.retained_id === toId && (name === `integrate:${unit}` || name === `publish:${unit}`)) {
      if (revision(db, toId).base === fromId) return true;
    }
    const tasks = parseJson(row.retained_tasks_json, z.record(z.string(), z.number()));
    for (const [task, accId] of Object.entries(tasks)) {
      if (accId === toId && name === `task:${task}` && revision(db, toId).base === fromId) return true;
    }
  }
  return false;
}

export function begin(writer: Writer, input: Work): Attempt {
  return write(writer, db => {
    const hasPendingIntent = db.prepare("SELECT 1 FROM operator_log WHERE kind='recovery_intent' AND status IS NULL").get();
    const pendingAdopt = db.prepare("SELECT payload_json FROM operator_log WHERE kind='adoption' AND status IS NULL").get();
    const adoptBlocked = pendingAdopt && parseJson(pendingAdopt.payload_json, adoptionPayload).name !== input.name;
    if (!db.prepare('SELECT 1 FROM run WHERE profile=?').get(writer.profile) || hasPendingIntent || adoptBlocked) {
      throw new Error('Pending recovery transition');
    }
    if (accepted(db, input.name)) throw new Error(`Already accepted ${input.name}`);
    const expected = tip(db, input.stream)?.id ?? null;
    if (expected !== null && input.base?.id !== expected) throw new Error('Stale input revision');
    if (input.base && !db.prepare('SELECT 1 FROM decisions WHERE id=? AND oid=? AND tree=? AND active=1')
      .get(input.base.id, input.base.commit, input.base.tree)) throw new Error('Invalid fork revision');
    const deps = [...new Set(input.dependencies)].sort().map(key => [key, required(db, key).id] as const);
    const base = input.base?.id ?? null;
    const deltas = (input.deltas ?? []).map((delta, ordinal) => {
      const { from, to } = delta;
      for (const rev of [from, to]) {
        if (!db.prepare('SELECT 1 FROM decisions WHERE id=? AND oid=? AND tree=?').get(rev.id, rev.commit, rev.tree)) {
          throw new Error('Composition revision mismatch');
        }
      }
      const activeBoth = db.prepare('SELECT count(*) n FROM decisions WHERE id IN (?,?) AND active=1').get(from.id, to.id);
      const bothActive = from.id === to.id ? Number(activeBoth?.n) === 1 : Number(activeBoth?.n) === 2;
      if (!bothActive && !isRetainedComposition(db, writer.generation, input.name, from.id, to.id)) {
        throw new Error('Inapplicable composition input');
      }
      return { ordinal, preimage: from.id, delta: to.id };
    });
    const work = workId(writer, input, expected, deps);
    db.prepare(`INSERT INTO work_items(id,generation,stage,name,stream,base,expected,plan,policy,scope,profile,deps_json,deltas_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(work, writer.generation, input.stage, input.name, input.stream, base, expected, input.plan ?? null,
        input.policy, JSON.stringify(input.scope), writer.profile, JSON.stringify(deps), JSON.stringify(deltas));
    const attempt = Number(db.prepare('INSERT INTO attempts(work,session,started) VALUES(?,?,?)')
      .run(work, writer.session, Date.now()).lastInsertRowid);
    return { ...input, work, attempt, number: failures(db, input.name, writer.generation) + 1 };
  });
}

export function rejectAttempt(db: Statements, job: Attempt, reason: string, issues: readonly RepairFinding[], outcome = 'failed',
  assignment?: number) {
  const row = db.prepare('SELECT repair_json FROM attempts WHERE id=?').get(job.attempt);
  const repair = parseJson(row?.repair_json ?? '{}', attemptRepairJson);
  const forwarded = issues.length > 0;
  const targetAssignments = assignment !== undefined
    ? [assignment]
    : db.prepare('SELECT id FROM assignments WHERE attempt=?').all(job.attempt).map(r => Number(r.id));
  for (const id of targetAssignments) {
    if (!repair.rejections.some(item => item.assignment === id)) {
      repair.rejections.push({ assignment: id, forwarded });
    }
  }
  db.prepare('UPDATE attempts SET outcome=?,ended=?,feedback=?,repair_json=? WHERE id=?')
    .run(outcome, Date.now(), reason, JSON.stringify(repair), job.attempt);
  for (const pkgRow of db.prepare('SELECT id,package_json FROM assignments WHERE attempt=? AND package_json IS NOT NULL').all(job.attempt)) {
    const pkg = parseJson(pkgRow.package_json, packageJson);
    if (!pkg.outcome) {
      pkg.outcome = 'failed';
      db.prepare('UPDATE assignments SET package_json=? WHERE id=?').run(JSON.stringify(pkg), pkgRow.id);
    }
  }
  recordFindings(db, job, issues);
}

export function rejectEdit(writer: Writer, job: Attempt, assignment: number, reason: string, revision?: Revision) {
  write(writer, db => {
    assertOpen(writer, job);
    if (revision) {
      object(db, revision);
      db.prepare('UPDATE attempts SET authored_oid=?,authored_tree=? WHERE id=?').run(revision.commit, revision.tree, job.attempt);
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

export function insertCandidate(db: Statements, attempt: Attempt, pure: Revision, wired: Revision,
  protectedPaths: string[], priorAttempt?: number) {
  object(db, pure);
  object(db, wired);
  db.prepare(`UPDATE attempts SET authored_oid=?,authored_tree=?,candidate_oid=?,candidate_tree=?,wired_oid=?,wired_tree=?,prior_attempt=?
    WHERE id=?`).run(pure.commit, pure.tree, pure.commit, pure.tree, wired.commit, wired.tree, priorAttempt ?? null, attempt.attempt);
  if (protectedPaths.length) {
    const row = db.prepare('SELECT protected_json FROM work_items WHERE id=?').get(attempt.work);
    const existing = parseJson(row?.protected_json ?? '[]', z.array(protectedPathJson));
    const byPath = new Map(existing.map(item => [item.path, item]));
    for (const file of protectedPaths) byPath.set(file, { path: file, oid: pure.commit, tree: pure.tree });
    db.prepare('UPDATE work_items SET protected_json=? WHERE id=?').run(JSON.stringify([...byPath.values()]), attempt.work);
  }
}

export function recordCandidate(writer: Writer, attempt: Attempt, pure: Revision, wired: Revision,
  protectedPaths: string[] = [], priorAttempt?: number) {
  write(writer, db => {
    assertOpen(writer, attempt);
    if (priorAttempt !== undefined && !db.prepare(`SELECT 1 FROM attempts
      WHERE id=? AND work=? AND candidate_oid=? AND outcome IS NOT NULL`).get(priorAttempt, attempt.work, pure.commit)) {
      throw new Error('Invalid retained candidate');
    }
    insertCandidate(db, attempt, pure, wired, protectedPaths, priorAttempt);
  });
}
