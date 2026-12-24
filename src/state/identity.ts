import { z } from 'zod';
import { proposal, type Revision } from '../contracts.ts';
import { adoptionPayload, attemptRepairJson, exportPayload, packageJson, parseJson, protectedPathJson } from './json-types.ts';
import { hash } from './schema.ts';
import type { Statements } from './transaction.ts';

const decision = z.object({
  id: z.number(), commit: z.string(), tree: z.string(), name: z.string(), attempt: z.number(),
  base: z.number().nullable(), stream: z.string(), work: z.string(),
});
export type Decision = z.infer<typeof decision>;

export function accepted(db: Statements, name: string) {
  const row = db.prepare(`SELECT d.id FROM decisions d JOIN work_items w ON w.id=d.work
    WHERE d.active=1 AND w.name=? ORDER BY d.id DESC LIMIT 1`).get(name);
  return row && revision(db, Number(row.id));
}

export function revision(db: Statements, id: number) {
  return decision.parse(db.prepare(`SELECT d.id,d.oid AS "commit",d.tree,w.name,d.attempt,w.base,w.stream,d.work
    FROM decisions d JOIN work_items w ON w.id=d.work WHERE d.id=?`).get(id));
}

export function receipt(db: Statements, commandId: string) {
  const row = db.prepare('SELECT id FROM decisions WHERE request=?').get(commandId);
  return row && revision(db, Number(row.id));
}

export function tip(db: Statements, stream = 'head') {
  const row = db.prepare(`SELECT id FROM decisions WHERE active=1
    AND EXISTS(SELECT 1 FROM json_each(active_streams_json) WHERE value=?) ORDER BY id DESC LIMIT 1`).get(stream);
  return row && revision(db, z.number().parse(row.id));
}

export function required(db: Statements, stream = 'head') {
  const value = tip(db, stream);
  if (!value) throw new Error(`Missing revision for ${stream}`);
  return value;
}

function definition(db: Statements, kind: 'plan' | 'proposal') {
  const name = kind === 'plan' ? 'skeleton' : 'plan';
  const current = accepted(db, name);
  if (!current) throw new Error(`No applicable ${kind}`);
  const row = db.prepare(`SELECT p.*,w.plan predecessor FROM plan_revisions p
    JOIN work_items w ON w.id=? WHERE p.acceptance=? AND p.kind=?`).get(current.work, current.id, kind);
  if (!row) throw new Error(`No applicable ${kind}`);
  const plan = proposal.parse(JSON.parse(z.string().parse(row.plan_json)));
  const id = z.string().parse(row.plan_id);
  if (id !== hash([kind, row.source_fingerprint, row.predecessor, row.attempt, plan])) throw new Error(`Invalid ${kind} binding`);
  return { plan, id };
}

export const proposed = (db: Statements) => definition(db, 'proposal');
export const frozen = (db: Statements) => definition(db, 'plan');

export function object(db: Statements, rev: Revision) {
  const existing = db.prepare('SELECT tree FROM decisions WHERE oid=? LIMIT 1').get(rev.commit)
    ?? db.prepare('SELECT candidate_tree tree FROM attempts WHERE candidate_oid=? LIMIT 1').get(rev.commit);
  if (existing && existing.tree !== rev.tree) throw new Error('Git object tree mismatch');
}

export function objects(db: Statements): Revision[] {
  const seen = new Map<string, string>();
  const add = (commit: unknown, tree: unknown) => {
    if (typeof commit === 'string' && typeof tree === 'string') {
      const existing = seen.get(commit);
      if (existing !== undefined && existing !== tree) throw new Error('Git object tree mismatch');
      seen.set(commit, tree);
    }
  };
  for (const row of db.prepare('SELECT oid,tree FROM decisions').all()) add(row.oid, row.tree);
  for (const row of db.prepare('SELECT authored_oid,authored_tree,candidate_oid,candidate_tree,wired_oid,wired_tree,repair_json FROM attempts').all()) {
    add(row.authored_oid, row.authored_tree);
    add(row.candidate_oid, row.candidate_tree);
    add(row.wired_oid, row.wired_tree);
    const rep = parseJson(row.repair_json, attemptRepairJson);
    for (const item of rep.manifest) add(item.base.commit, item.base.tree);
    for (const probe of rep.probes) add(probe.subject.commit, probe.subject.tree);
    if (rep.rebuild) add(rep.rebuild.subject.commit, rep.rebuild.subject.tree);
  }
  for (const row of db.prepare('SELECT protected_json FROM work_items WHERE protected_json<>?').all('[]')) {
    for (const item of parseJson(row.protected_json, z.array(protectedPathJson))) add(item.oid, item.tree);
  }
  for (const row of db.prepare('SELECT package_json FROM assignments WHERE package_json IS NOT NULL').all()) {
    const pkg = parseJson(row.package_json, packageJson);
    add(pkg.base.commit, pkg.base.tree);
    if (pkg.authored) add(pkg.authored.commit, pkg.authored.tree);
  }
  for (const row of db.prepare('SELECT subject_oid,subject_tree FROM convergence_rounds').all()) {
    add(row.subject_oid, row.subject_tree);
  }
  for (const row of db.prepare("SELECT kind,payload_json FROM operator_log WHERE kind IN ('adoption','export')").all()) {
    if (row.kind === 'adoption') {
      const p = parseJson(row.payload_json, adoptionPayload);
      add(p.oid, p.tree);
    } else {
      const p = parseJson(row.payload_json, exportPayload);
      add(p.oid, p.tree);
    }
  }
  return [...seen.entries()].map(([commit, tree]) => ({ commit, tree }));
}
