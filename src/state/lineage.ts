import { planDag } from '@cadre-dev/framework/flow';
import type { Plan } from '../contracts.ts';
import { frozen, required, tip } from './identity.ts';
import { verifiedSpilloverUnits } from './spillovers.ts';
import * as sql from './sql.generated.ts';
import type { Statements } from './transaction.ts';
import type { Attempt } from './work.ts';

export interface Effects {
  disposition: 'retain' | 'publish' | 'certify' | 'administrative';
  boundary?: string;
  units?: readonly string[];
  changedUnits?: readonly string[];
  source?: { fingerprint: string; baseline: string | null; manifest?: string; overview?: string };
  proposal?: Plan;
  plan?: Plan;
  requirements?: readonly { readonly id: string; readonly description: string; readonly scope?: 'unit' | 'workspace' }[];
  guidance?: readonly string[];
  commandId?: string;
}

export function certify(db: Statements, job: Attempt, effects: Effects, acceptance: number,
  checks: ReadonlyMap<string, number>, proof: { tree: string; actual: string; profile: string }) {
  const units = new Set(effects.units);
  const primary = job.name.slice('publish:'.length);
  const changed = new Set(effects.changedUnits ?? [primary]);
  if (!job.name.startsWith('publish:') || !units.has(primary) || !changed.has(primary) ||
    effects.boundary !== `cut:${primary}` || units.size !== effects.units?.length || [...changed].some(id => !units.has(id))) {
    throw new Error('Invalid unit publication');
  }
  const { plan } = frozen(db);
  const dag = planDag({ nodes: plan.units });
  const byId = new Map(plan.units.map(u => [u.id, u]));
  const dependencies = new Set(job.dependencies);
  const allowed = new Set([primary]);
  const spillover = verifiedSpilloverUnits(db, job.attempt, proof.tree, proof.actual, proof.profile);
  const upstream = db.prepare(sql.UNIT_API_RESERVATIONS).all(job.work, primary);
  for (const { upstream: key, base, certificate } of upstream) {
    const ancestor = dag.nodes.get(String(key));
    if (!ancestor?.downstreamIds.includes(primary) || job.base?.id !== base ||
      tip(db, `unit:${String(key)}`)?.id !== certificate) throw new Error('Invalid API evolution request');
    allowed.add(String(key));
    for (const dependent of ancestor.downstreamIds) allowed.add(dependent);
  }
  const retained = db.prepare(`SELECT v.unit FROM retained r JOIN unit_versions v USING(acceptance)
    JOIN work w ON w.generation=r.generation WHERE w.id=? AND r.unit=?`).all(job.work, primary);
  for (const row of retained) allowed.add(String(row.unit));
  for (const unit of changed) {
    const node = dag.nodes.get(unit);
    if (!node || (!allowed.has(unit) && !spillover.has(unit))) throw new Error('Invalid changed unit');
    for (const dependent of node.downstreamIds) {
      if (!units.has(dependent) && tip(db, `unit:${dependent}`)) throw new Error(`Missing dependent assessment: ${dependent}`);
    }
    db.prepare('INSERT INTO unit_versions VALUES(?,?)').run(acceptance, unit);
  }
  for (const unit of units) {
    if (!byId.has(unit) || (unit !== primary && !dependencies.has(`unit:${unit}`))) {
      throw new Error(`Missing unit binding: ${unit}`);
    }
    const verification = checks.get(unit);
    if (!verification) throw new Error(`Missing certificate for ${unit}`);
    const prior = tip(db, `unit:${unit}`);
    const version = changed.has(unit) ? acceptance : db.prepare(
      'SELECT version FROM certificates WHERE acceptance=? AND unit=?').get(prior?.id ?? null, unit)?.version;
    if (!version) throw new Error(`Missing unit version: ${unit}`);
    db.prepare('INSERT INTO certificates VALUES(?,?,?,?)').run(acceptance, unit, version, verification);
  }
  for (const unit of units) {
    for (const dependency of byId.get(unit)!.dependsOn) {
      if (!dependencies.has(`unit:${dependency}`)) {
        throw new Error(`Missing certificate dependency: ${dependency}`);
      }
      const certificate = units.has(dependency) ? acceptance : required(db, `unit:${dependency}`).id;
      db.prepare('INSERT INTO certificate_dependencies VALUES(?,?,?,?)').run(acceptance, unit, dependency, certificate);
    }
  }
}

export function consume(db: Statements, job: Attempt, publication: number) {
  const stream = job.policy === 'unit' ? `private:unit:${job.name.slice('publish:'.length)}` : 'private:final';
  const expected = tip(db, stream);
  if (!expected || !job.dependencies.includes(stream) || !job.deltas?.some(delta => delta.to.id === expected.id)) {
    throw new Error('Missing current private tip');
  }
  // Only follow private ancestry and its explicit leaf joins; public bases
  // already belong to their original cut.
  db.prepare(`WITH RECURSIVE lineage(id) AS (
      SELECT ?
      UNION SELECT c.base FROM lineage l JOIN current c ON c.id=l.id JOIN current b ON b.id=c.base WHERE b.stream<>'head'
      UNION SELECT d.version FROM lineage l JOIN current c ON c.id=l.id JOIN dependencies d ON d.work=c.work
        JOIN current b ON b.id=d.version WHERE b.stream<>'head'
    ) INSERT INTO contributions SELECT ?,id FROM lineage`).run(expected.id, publication);
  db.prepare(`INSERT INTO retirements SELECT ?,t.stream,t.id FROM tips t JOIN contributions c ON c.acceptance=t.id
    WHERE c.publication=?`).run(publication, publication);
  if (db.prepare(`SELECT 1 FROM contributions c JOIN current d ON c.acceptance=d.id WHERE c.publication=?
    AND NOT EXISTS(SELECT 1 FROM retirements r WHERE r.publication=c.publication AND r.stream=d.stream)`).get(publication)) {
    throw new Error('Stale private contribution');
  }
  db.prepare('DELETE FROM tips WHERE id IN (SELECT tip FROM retirements WHERE publication=?)').run(publication);
}

export function cut(db: Statements, id: number, boundary: string) {
  const previous = db.prepare('SELECT max(acceptance) id FROM boundaries JOIN applicable USING(acceptance)').get()?.id ?? null;
  db.prepare('INSERT INTO boundaries VALUES(?,?,?)').run(id, boundary, previous);
  db.prepare(`INSERT INTO members SELECT ?,id FROM current WHERE stream='head' AND id>?`).run(id, previous ?? 0);
}
