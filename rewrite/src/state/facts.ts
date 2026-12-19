import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { issue, proposal, result, type Accounting, type Assignment, type Gate, type Issue, type Revision } from '../contracts.ts';
import { hash, integer, write, type Writer } from './schema.ts';
import type { Policy } from '../migration/policy.ts';

const decision = z.object({
  id: z.number(), commit: z.string(), tree: z.string(), name: z.string(), attempt: z.number(),
  base: z.number().nullable(), stream: z.string(), work: z.string(),
});
export type Decision = z.infer<typeof decision>;

export function accepted(db: DatabaseSync, name: string) {
  return decision.optional().parse(db.prepare('SELECT *,oid AS "commit" FROM current WHERE name=?').get(name));
}
export function revision(db: DatabaseSync, id: number) {
  return decision.parse(db.prepare('SELECT *,oid AS "commit" FROM decisions WHERE id=?').get(id));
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
export function frozen(db: DatabaseSync) {
  const row = db.prepare(`SELECT p.* FROM plans p JOIN current c ON c.attempt=p.attempt WHERE c.name='plan'`).get();
  if (!row) throw new Error('No applicable plan');
  const plan = proposal.parse(JSON.parse(z.string().parse(row.definition)));
  if (row.id !== hash([row.source, row.attempt, plan])) throw new Error('Invalid plan binding');
  return { plan, id: row.id };
}
export function object(db: DatabaseSync, rev: Revision) {
  db.prepare('INSERT INTO objects VALUES(?,?) ON CONFLICT DO NOTHING').run(rev.commit, rev.tree);
  if (!db.prepare('SELECT 1 FROM objects WHERE oid=? AND tree=?').get(rev.commit, rev.tree)) {
    throw new Error('Git object tree mismatch');
  }
}
export function objects(db: DatabaseSync): Revision[] {
  return z.array(z.object({ commit: z.string(), tree: z.string() }))
    .parse(db.prepare('SELECT oid AS "commit",tree FROM objects').all());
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
export function unresolved(db: DatabaseSync, work: string) {
  const rows = db.prepare(`SELECT f.* FROM findings f JOIN repairs r ON r.finding=f.id
    WHERE r.work=? ORDER BY f.id`).all(work);
  return rows.map(row => ({
    key: z.number().parse(row.id),
    finding: issue.parse({
      id: `finding-${z.number().parse(row.id)}`, message: row.message,
      paths: JSON.parse(z.string().parse(row.paths)), obligations: JSON.parse(z.string().parse(row.obligations)),
    }),
  }));
}
export function feedback(db: DatabaseSync, name: string, generation: number) {
  const last = db.prepare(`SELECT a.id,a.feedback,o.oid,o.tree FROM attempts a JOIN work w ON w.id=a.work
    LEFT JOIN objects o ON o.oid=(SELECT p.authored FROM attempts p WHERE p.work=a.work AND p.id<=a.id
      AND p.outcome IN ('failed','no-edit') AND p.authored IS NOT NULL ORDER BY p.id DESC LIMIT 1)
    WHERE w.name=? AND w.generation=? AND a.outcome IN ('failed','no-edit')
    ORDER BY a.id DESC LIMIT 1`).get(name, generation);
  if (!last) return undefined;
  const findings = db.prepare('SELECT * FROM findings WHERE attempt=? ORDER BY id').all(z.number().parse(last.id));
  return {
    feedback: z.string().parse(last.feedback),
    candidate: last.oid ? { commit: z.string().parse(last.oid), tree: z.string().parse(last.tree) } : undefined,
    findings: findings.map(row => issue.parse({
      id: row.code, message: row.message, paths: JSON.parse(z.string().parse(row.paths)),
      obligations: JSON.parse(z.string().parse(row.obligations)),
    })),
  };
}

export function packageStart(writer: Writer, job: Attempt, assignment: number, base: Revision, issues: readonly Issue[]) {
  write(writer, db => {
    db.prepare('INSERT INTO repair_packages(assignment,base) VALUES(?,?)').run(assignment, base.commit);
    for (const issue of issues) {
      const linked = db.prepare(`INSERT INTO package_findings SELECT ?,f.id FROM findings f
        JOIN repairs r ON r.finding=f.id WHERE r.work=? AND f.code=? ORDER BY f.id DESC LIMIT 1`)
        .run(assignment, job.work, issue.id);
      if (!linked.changes) throw new Error('Repair without a recorded finding');
    }
  });
}
export function packageEnd(writer: Writer, assignment: number, authored: Revision) {
  write(writer, db => {
    object(db, authored);
    const change = db.prepare(`UPDATE repair_packages SET authored=?,
      outcome=CASE WHEN base=? THEN 'no-edit' ELSE 'edited' END WHERE assignment=? AND outcome IS NULL`)
      .run(authored.commit, authored.commit, assignment);
    if (!change.changes) throw new Error('Invalid repair assignment');
  });
}

export function begin(writer: Writer, input: Work): Attempt {
  return write(writer, db => {
    if (accepted(db, input.name)) throw new Error(`Already accepted ${input.name}`);
    const expected = tip(db, input.stream)?.id ?? null;
    if (expected !== null && input.base?.id !== expected) throw new Error('Stale input revision');
    if (input.base && !db.prepare('SELECT 1 FROM current WHERE id=? AND oid=? AND tree=?')
      .get(input.base.id, input.base.commit, input.base.tree)) throw new Error('Invalid fork revision');
    const deps = input.dependencies.map(key => [key, required(db, key).id] as const);
    const base = input.base?.id ?? null;
    const deltas = (input.deltas ?? []).map(({ from, to }) => [from.id, to.id] as const);
    const work = hash([writer.generation, input.stage, input.name, input.stream, base, expected, input.plan, input.policy, input.scope, deps, deltas]);
    db.prepare('INSERT INTO work VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(work, writer.generation, input.stage, input.name, input.stream, base, expected, input.plan ?? null,
        input.policy, JSON.stringify(input.scope));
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

export function fail(writer: Writer, attempt: Attempt, reason: string, issues: readonly Issue[] = [], noEdit = false) {
  write(writer, db => {
    const changed = db.prepare('UPDATE attempts SET outcome=?,ended=?,feedback=? WHERE id=? AND outcome IS NULL AND session=?')
      .run(noEdit ? 'no-edit' : 'failed', Date.now(), reason, attempt.attempt, writer.session);
    if (!changed.changes) throw new Error('Attempt already closed');
    db.prepare(`UPDATE repair_packages SET outcome='failed' WHERE outcome IS NULL
      AND assignment IN (SELECT id FROM assignments WHERE attempt=?)`).run(attempt.attempt);
    for (const finding of issues) {
      const inserted = db.prepare('INSERT INTO findings(attempt,code,message,paths,obligations) VALUES(?,?,?,?,?)')
        .run(attempt.attempt, finding.id, finding.message, JSON.stringify(finding.paths), JSON.stringify(finding.obligations));
      db.prepare('INSERT INTO repairs VALUES(?,?)').run(attempt.work, inserted.lastInsertRowid);
    }
  });
}

export function recordCandidate(writer: Writer, attempt: Attempt, pure: Revision, wired: Revision, protectedPaths: string[] = []) {
  write(writer, db => {
    object(db, pure);
    object(db, wired);
    db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(attempt.attempt, pure.commit, wired.commit);
    db.prepare('UPDATE attempts SET authored=? WHERE id=?').run(pure.commit, attempt.attempt);
    for (const file of protectedPaths) db.prepare('INSERT INTO protected_paths VALUES(?,?,?)').run(attempt.work, file, pure.commit);
  });
}

export function assign(writer: Writer, attempt: Attempt, input: Assignment, budget?: number) {
  const id = write(writer, db => Number(db.prepare('INSERT INTO assignments(attempt,role,target,input) VALUES(?,?,?,?)')
    .run(attempt.attempt, input.role, input.target, JSON.stringify(input)).lastInsertRowid));
  const accounting: Accounting = {
    start(prefix, model, prompt) {
      return write(writer, db => {
        if (budget !== undefined && integer(db, 'SELECT coalesce(sum(coalesce(input,0)+coalesce(output,0)),0) n FROM invocations') >= budget) {
          throw new Error('Token budget exhausted');
        }
        const key = randomUUID();
        db.prepare('INSERT INTO invocations(id,assignment,started,model,prefix,prompt) VALUES(?,?,?,?,?,?)')
          .run(key, id, Date.now(), model, prefix, prompt);
        return key;
      });
    },
    finish(key, usage, error) {
      write(writer, db => {
        const change = db.prepare(`UPDATE invocations SET ended=?,input=?,output=?,cacheRead=?,cacheWrite=?,cost=?,error=?
          WHERE id=? AND assignment=? AND ended IS NULL`).run(Date.now(), usage.input ?? null, usage.output ?? null,
            usage.cacheRead ?? null, usage.cacheWrite ?? null, usage.cost ?? null, error ?? null, key, id);
        if (!change.changes) throw new Error('Invalid invocation receipt');
      });
    },
  };
  return { id, accounting, complete(value: unknown) {
    const output = result.parse(value);
    if (new Set(output.findings.map(f => f.id)).size !== output.findings.length) throw new Error('Duplicate finding identity');
    write(writer, db => {
      if (!db.prepare('UPDATE assignments SET result=? WHERE id=? AND result IS NULL').run(JSON.stringify(output), id).changes) {
        throw new Error('Assignment already answered');
      }
    });
    return output;
  } };
}

export function verifyStart(writer: Writer, attempt: Attempt, kind: string, pure: Revision, actual: Revision) {
  return write(writer, db => Number(db.prepare(`INSERT INTO verifications(attempt,kind,subject,actual,started)
    VALUES(?,?,?,?,?)`).run(attempt.attempt, kind, pure.tree, actual.tree, Date.now()).lastInsertRowid));
}
export function verifyEnd(writer: Writer, id: number, gates: Gate[], audit?: number) {
  write(writer, db => {
    if (!db.prepare('UPDATE verifications SET ended=?,audit=? WHERE id=? AND ended IS NULL')
      .run(Date.now(), audit ?? null, id).changes) throw new Error('Verification already finished');
    for (const g of gates) db.prepare('INSERT INTO gates VALUES(?,?,?,?,?)')
      .run(id, g.name, Number(g.passed), g.diagnostics, g.durationMs);
  });
}
