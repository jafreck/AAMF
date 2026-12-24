import { z } from 'zod';
import { proposal, type Revision } from '../contracts.ts';
import { latestPlanRevision } from './plan-revisions.ts';
import { hash } from './schema.ts';
import type { Statements } from './transaction.ts';

const decision = z.object({
  id: z.number(), commit: z.string(), tree: z.string(), name: z.string(), attempt: z.number(),
  base: z.number().nullable(), stream: z.string(), work: z.string(),
});
export type Decision = z.infer<typeof decision>;

export function accepted(db: Statements, name: string) {
  const row = db.prepare('SELECT acceptance FROM slots WHERE name=?').get(name);
  return row && revision(db, Number(row.acceptance));
}

export function revision(db: Statements, id: number) {
  return decision.parse(db.prepare('SELECT *,oid AS "commit" FROM decisions WHERE id=?').get(id));
}

export function receipt(db: Statements, commandId: string) {
  const row = db.prepare('SELECT id FROM acceptances WHERE request=?').get(commandId);
  return row && revision(db, Number(row.id));
}

export function tip(db: Statements, stream = 'head') {
  const row = db.prepare('SELECT id FROM tips WHERE stream=?').get(stream);
  return row && revision(db, z.number().parse(row.id));
}

export function required(db: Statements, stream = 'head') {
  const value = tip(db, stream);
  if (!value) throw new Error(`Missing revision for ${stream}`);
  return value;
}

function definition(db: Statements, kind: 'plan' | 'proposal') {
  const name = kind === 'plan' ? 'skeleton' : 'plan';
  const row = db.prepare(`SELECT p.*,w.plan predecessor FROM ${kind}s p JOIN attempts a ON a.id=p.attempt
    JOIN work w ON w.id=a.work JOIN acceptances c ON c.attempt=a.id JOIN slots s ON s.acceptance=c.id WHERE s.name=?`).get(name);
  if (!row) throw new Error(`No applicable ${kind}`);
  const plan = proposal.parse(JSON.parse(z.string().parse(row.definition)));
  if (row.id !== hash([kind, row.source, row.predecessor, row.attempt, plan])) throw new Error(`Invalid ${kind} binding`);
  return { plan, id: row.id };
}

export const proposed = (db: Statements) => definition(db, 'proposal');
export function frozen(db: Statements) {
  const base = definition(db, 'plan');
  const latest = latestPlanRevision(db, undefined, base.id);
  return latest ? { id: base.id, plan: latest.plan } : base;
}

export function object(db: Statements, rev: Revision) {
  db.prepare('INSERT INTO objects VALUES(?,?) ON CONFLICT DO NOTHING').run(rev.commit, rev.tree);
  if (!db.prepare('SELECT 1 FROM objects WHERE oid=? AND tree=?').get(rev.commit, rev.tree)) {
    throw new Error('Git object tree mismatch');
  }
}

export function objects(db: Statements): Revision[] {
  return z.array(z.object({ commit: z.string(), tree: z.string() }))
    .parse(db.prepare(`SELECT oid AS "commit",tree FROM object_holders JOIN objects USING(oid)
      UNION SELECT oid,tree FROM objects JOIN attempts ON authored=oid`).all());
}
