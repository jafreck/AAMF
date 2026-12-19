import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assignedIssue, proposal, result, type Accounting, type Assignment, type Gate, type RepairFinding, type Revision } from '../contracts.ts';
import { recordFindings } from '../migration/repair-state.ts';
import { hash, integer, write, type Writer } from './schema.ts';
import * as sql from './sql.generated.ts';
import { storeApiRequest } from './unit-schema.ts';
import { assignmentBinding } from './assignment.ts';
import type { Policy } from '../migration/policy.ts';

export { assignmentBinding };

const decision = z.object({
  id: z.number(), commit: z.string(), tree: z.string(), name: z.string(), attempt: z.number(),
  base: z.number().nullable(), stream: z.string(), work: z.string(),
});
export type Decision = z.infer<typeof decision>;

export function accepted(db: DatabaseSync, name: string) {
  const row = db.prepare('SELECT acceptance FROM slots WHERE name=?').get(name);
  return row && revision(db, Number(row.acceptance));
}
export function revision(db: DatabaseSync, id: number) {
  return decision.parse(db.prepare('SELECT *,oid AS "commit" FROM decisions WHERE id=?').get(id));
}
export function receipt(db: DatabaseSync, commandId: string) {
  const row = db.prepare('SELECT acceptance FROM receipts WHERE request=?').get(commandId);
  return row && revision(db, Number(row.acceptance));
}
export function tip(db: DatabaseSync, stream = 'head') {
  const row = db.prepare('SELECT id FROM tips WHERE stream=?').get(stream);
  return row && revision(db, z.number().parse(row.id));
}
export function required(db: DatabaseSync, stream = 'head') {
  const value = tip(db, stream);
  if (!value) throw new Error(`Missing revision for ${stream}`);
  return value;
}
function definition(db: DatabaseSync, kind: 'plan' | 'proposal') {
  const name = kind === 'plan' ? 'skeleton' : 'plan';
  const row = db.prepare(`SELECT p.*,w.plan predecessor FROM ${kind}s p JOIN attempts a ON a.id=p.attempt
    JOIN work w ON w.id=a.work JOIN acceptances c ON c.attempt=a.id JOIN slots s ON s.acceptance=c.id WHERE s.name=?`).get(name);
  if (!row) throw new Error(`No applicable ${kind}`);
  const plan = proposal.parse(JSON.parse(z.string().parse(row.definition)));
  if (row.id !== hash([kind, row.source, row.predecessor, row.attempt, plan])) throw new Error(`Invalid ${kind} binding`);
  return { plan, id: row.id };
}
export const proposed = (db: DatabaseSync) => definition(db, 'proposal');
export const frozen = (db: DatabaseSync) => definition(db, 'plan');
export function object(db: DatabaseSync, rev: Revision) {
  db.prepare('INSERT INTO objects VALUES(?,?) ON CONFLICT DO NOTHING').run(rev.commit, rev.tree);
  if (!db.prepare('SELECT 1 FROM objects WHERE oid=? AND tree=?').get(rev.commit, rev.tree)) {
    throw new Error('Git object tree mismatch');
  }
}
export function objects(db: DatabaseSync): Revision[] {
  return z.array(z.object({ commit: z.string(), tree: z.string() }))
    .parse(db.prepare(`SELECT oid AS "commit",tree FROM object_holders JOIN objects USING(oid)
      UNION SELECT oid,tree FROM objects JOIN attempts ON authored=oid`).all());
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
export function failures(db: DatabaseSync, name: string, generation: number) {
  return integer(db, `SELECT count(*) n FROM attempts a JOIN work w ON a.work=w.id
    WHERE w.generation=? AND w.name=? AND a.outcome IN ('failed','no-edit')`, generation, name);
}
const storedEvidence = z.looseObject({
  origin: assignedIssue.pick({ rawId: true, sourceRef: true, filePath: true, line: true }).optional(),
});

export function unresolved(db: DatabaseSync, work: string) {
  const rows = db.prepare(`SELECT f.*,r.alias FROM findings f JOIN repairs r ON r.finding=f.id
    WHERE r.work=? AND NOT EXISTS(SELECT 1 FROM confirmations c JOIN applicable USING(acceptance)
      WHERE c.finding=f.id) ORDER BY f.id`).all(work);
  return rows.map(row => {
    const { origin, ...observation } = storedEvidence.parse(row.evidence ? JSON.parse(z.string().parse(row.evidence)) : {});
    return {
      key: z.number().parse(row.id),
      evidence: Object.keys(observation).length ? JSON.stringify(observation) : undefined,
      finding: assignedIssue.parse({
        ...origin, id: row.alias, rawId: origin?.rawId ?? row.code, message: row.message,
        severity: row.severity ?? undefined, category: row.category ?? undefined,
        test: row.test ? JSON.parse(z.string().parse(row.test)) : undefined,
        paths: JSON.parse(z.string().parse(row.paths)), obligations: JSON.parse(z.string().parse(row.obligations)),
      }),
    };
  });
}

export function retryFeedback(writer: Writer, job: Attempt, role: Assignment['role'], ids: string[], target: Revision) {
  const row = writer.db.prepare(sql.RETRY_FEEDBACK).get(job.attempt, role, job.work, writer.generation, JSON.stringify(ids));
  if (!row?.feedback) return;
  const response = row.result ? result.parse(JSON.parse(z.string().parse(row.result))) : undefined;
  const base = row.base ? { commit: z.string().parse(row.base), tree: z.string().parse(row.target) } : target;
  const edited = row.edited && base.tree === row.target && base.tree !== row.tree
    ? { commit: z.string().parse(row.edited), tree: z.string().parse(row.tree) } : undefined;
  return { base, edited, previous: {
    error: z.string().parse(row.feedback),
    findings: !row.forwarded && response?.findings.length ? response.findings : undefined,
    proposal: response?.plan,
  } };
}

export function lastFailure(db: DatabaseSync, name: string, generation: number) {
  const last = db.prepare(`SELECT a.feedback FROM attempts a JOIN work w ON w.id=a.work
    WHERE w.name=? AND w.generation=? AND a.outcome IN ('failed','no-edit')
    ORDER BY a.id DESC LIMIT 1`).get(name, generation);
  return last && z.string().parse(last.feedback);
}

export function packageStart(writer: Writer, job: Attempt, assignment: number, base: Revision, issues: Assignment['findings']) {
  write(writer, db => {
    assertOpen(writer, job);
    if (!db.prepare("SELECT 1 FROM assignments WHERE id=? AND attempt=? AND role='resolver' AND target=?")
      .get(assignment, job.attempt, base.tree)) throw new Error('Invalid repair assignment');
    object(db, base);
    db.prepare('INSERT INTO repair_packages(assignment,base) VALUES(?,?)').run(assignment, base.commit);
    for (const issue of issues) {
      const linked = db.prepare('INSERT INTO package_findings SELECT ?,finding FROM repairs WHERE work=? AND alias=?')
        .run(assignment, job.work, issue.id);
      if (!linked.changes) throw new Error('Repair without a recorded finding');
    }
  });
}
export function packageEnd(writer: Writer, assignment: number, authored: Revision) {
  write(writer, db => {
    object(db, authored);
    const change = db.prepare(`UPDATE repair_packages SET authored=?,
      outcome=CASE WHEN (SELECT tree FROM objects WHERE oid=base)=? THEN 'no-edit' ELSE 'edited' END
      WHERE assignment=? AND outcome IS NULL AND assignment IN (SELECT s.id FROM assignments s JOIN attempts a
      ON a.id=s.attempt JOIN work w ON w.id=a.work WHERE a.session=? AND w.generation=? AND a.outcome IS NULL)`)
      .run(authored.commit, authored.tree, assignment, writer.session, writer.generation);
    if (!change.changes) throw new Error('Invalid repair assignment');
  });
}

function assertOpen(writer: Writer, job: Attempt) {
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
      const retained = db.prepare(`SELECT 1 FROM (
          SELECT generation,acceptance FROM retained WHERE 'integrate:'||unit=?
          UNION ALL SELECT generation,acceptance FROM retained_tasks WHERE 'task:'||task=?
        ) r JOIN decisions d ON d.id=r.acceptance WHERE r.generation=? AND r.acceptance=? AND d.base=?`)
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

function rejectAttempt(db: DatabaseSync, job: Attempt, reason: string, issues: readonly RepairFinding[], outcome = 'failed',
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

export function retainReproducer(writer: Writer, job: Attempt, edit: { revision: Revision; protectedPaths: string[] },
  findings: readonly RepairFinding[]) {
  write(writer, db => {
    assertOpen(writer, job);
    insertCandidate(db, job, edit.revision, edit.revision, edit.protectedPaths);
    rejectAttempt(db, job, 'Independently reproduced end-to-end failure', findings);
  });
}

function insertCandidate(db: DatabaseSync, attempt: Attempt, pure: Revision, wired: Revision,
  protectedPaths: string[], priorAttempt?: number) {
  object(db, pure);
  object(db, wired);
  db.prepare('INSERT INTO candidates VALUES(?,?,?,?)').run(attempt.attempt, pure.commit, wired.commit, priorAttempt ?? null);
  db.prepare('UPDATE attempts SET authored=? WHERE id=?').run(pure.commit, attempt.attempt);
  for (const file of protectedPaths) db.prepare('INSERT INTO protected_paths VALUES(?,?,?)').run(attempt.work, file, pure.commit);
}

export function recordCandidate(writer: Writer, attempt: Attempt, pure: Revision, wired: Revision,
  protectedPaths: string[] = [], priorAttempt?: number) {
  write(writer, db => {
    assertOpen(writer, attempt);
    if (priorAttempt !== undefined && !db.prepare(`SELECT 1 FROM candidates c JOIN attempts a ON a.id=c.attempt
      WHERE c.attempt=? AND a.work=? AND c.oid=? AND a.outcome IS NOT NULL`).get(priorAttempt, attempt.work, pure.commit)) {
      throw new Error('Invalid retained candidate');
    }
    insertCandidate(db, attempt, pure, wired, protectedPaths, priorAttempt);
  });
}

export function assign(writer: Writer, attempt: Attempt, input: Assignment, budget?: number) {
  const binding = assignmentBinding(writer.db, attempt, input.target);
  const id = write(writer, db => {
    assertOpen(writer, attempt);
    if (input.workId !== binding.workId || input.plan !== binding.plan) throw new Error('Assignment binding mismatch');
    return Number(db.prepare('INSERT INTO assignments(attempt,role,target,input) VALUES(?,?,?,?)')
      .run(attempt.attempt, input.role, input.target, JSON.stringify(input)).lastInsertRowid);
  });
  const accounting: Accounting = {
    start(prefix, model, prompt, metadata) {
      return write(writer, db => {
        assertOpen(writer, attempt);
        if (budget !== undefined) {
          if (db.prepare(`SELECT 1 FROM invocations i JOIN assignments s ON s.id=i.assignment
            JOIN attempts a ON a.id=s.attempt WHERE (i.ended IS NOT NULL OR a.outcome IS NOT NULL)
            AND (i.input IS NULL OR i.output IS NULL OR json_extract(i.usage,'$.coverage') IN ('partial','unknown'))`).get()) {
            throw new Error('Token budget cannot be enforced with incomplete usage');
          }
          if (integer(db, 'SELECT coalesce(sum(input+output),0) n FROM invocations') >= budget) {
            throw new Error('Token budget exhausted');
          }
        }
        const key = randomUUID();
        db.prepare('INSERT INTO invocations(id,assignment,started,model,prefix,prompt,metadata) VALUES(?,?,?,?,?,?,?)')
          .run(key, id, Date.now(), model, prefix, prompt,
            JSON.stringify(metadata, ['backend', 'job', 'effort', 'context', 'toolsHash', 'environmentHash', 'retry', 'parent', 'sharedPrefix']) ?? null);
        return key;
      });
    },
    finish(key, usage, error) {
      write(writer, db => {
        const change = db.prepare(`UPDATE invocations SET ended=?,input=?,output=?,cacheRead=?,cacheWrite=?,cost=?,error=?,usage=?
          WHERE id=? AND assignment=? AND ended IS NULL`).run(Date.now(), usage.input ?? null, usage.output ?? null,
            usage.cacheRead ?? null, usage.cacheWrite ?? null, usage.cost ?? null, error ?? null, JSON.stringify(meter.parse(usage)), key, id);
        if (!change.changes) throw new Error('Invalid invocation receipt');
      });
    },
  };
  return { id, accounting, complete(value: unknown) {
    const output = result.parse(value);
    if (new Set(output.findings.map(f => f.id)).size !== output.findings.length) throw new Error('Duplicate finding identity');
    write(writer, db => {
      assertOpen(writer, attempt);
      if (!db.prepare('UPDATE assignments SET result=? WHERE id=? AND result IS NULL').run(JSON.stringify(output), id).changes) {
        throw new Error('Assignment already answered');
      }
      if (output.apiChangeRequest && attempt.stage === 3) storeApiRequest(db, attempt, output.apiChangeRequest);
    });
    return output;
  } };
}

export function verifyStart(writer: Writer, attempt: Attempt, kind: string, pure: Revision, actual: Revision,
  profile = writer.profile, unit?: string) {
  return write(writer, db => {
    assertOpen(writer, attempt);
    return Number(db.prepare(`INSERT INTO verifications(attempt,kind,subject,actual,started,profile,unit)
      VALUES(?,?,?,?,?,?,?)`).run(attempt.attempt, kind, pure.tree, actual.tree, Date.now(), profile, unit ?? null).lastInsertRowid);
  });
}
const count = z.int().nonnegative().optional();
const rate = z.number().nonnegative().optional();
const meter = z.object({
  input: count, output: count, cacheRead: count, cacheWrite: count, cost: rate, durationMs: rate, queueMs: rate,
  observedModel: z.string().optional(), simulated: z.boolean().optional(), costSource: z.string().optional(),
  coverage: z.enum(['unknown', 'complete', 'partial', 'estimated']).optional(),
  pricing: z.record(z.string(), z.object({ input: rate, output: rate, cacheRead: rate, cacheWrite: rate })).optional(),
});

export function verifyEnd(writer: Writer, id: number, gates: Gate[], audit?: number, status?: 'certified' | 'provisional' | 'blocked') {
  write(writer, db => {
    if (!db.prepare(`UPDATE verifications SET ended=?,audit=? WHERE id=? AND ended IS NULL
      AND attempt IN (SELECT a.id FROM attempts a JOIN work w ON w.id=a.work
        WHERE a.session=? AND a.outcome IS NULL AND w.generation=?)`)
      .run(Date.now(), audit ?? null, id, writer.session, writer.generation).changes) throw new Error('Verification not owned or already finished');
    for (const g of gates) db.prepare('INSERT INTO gates VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, g.name, Number(g.passed), g.diagnostics, g.durationMs, JSON.stringify(g.findings) ?? null, g.waiver ?? null,
        g.exitCode ?? null, 'binding' in g ? z.string().parse(g.binding) : null);
    if (status) db.prepare('INSERT INTO assessments VALUES(?,?)').run(id, status);
  });
}
