import { planDag } from '@cadre-dev/framework/flow';
import { z } from 'zod';
import type { Plan } from '../contracts.ts';
import { apiRequestJson, lineageJson, parseJson, workDepJson, type LineageJson } from './json-types.ts';
import { frozen, required, tip } from './identity.ts';
import type { Statements } from './transaction.ts';
import type { Attempt } from './work.ts';

export interface Effects {
  disposition: 'retain' | 'publish' | 'certify' | 'administrative';
  boundary?: string;
  units?: readonly string[];
  changedUnits?: readonly string[];
  source?: { fingerprint: string; baseline: string | null; manifest?: string };
  proposal?: Plan;
  plan?: Plan;
  requirements?: readonly { readonly id: string; readonly description: string }[];
  guidance?: readonly string[];
  commandId?: string;
}

export function certify(db: Statements, job: Attempt, effects: Effects, acceptance: number,
  checks: ReadonlyMap<string, number>, lineage: LineageJson) {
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
  const workRow = db.prepare('SELECT generation FROM work_items WHERE id=?').get(job.work);
  const generation = z.number().parse(workRow?.generation);
  const unitRow = db.prepare('SELECT retained_id,api_requests_json FROM unit_state WHERE generation=? AND unit=?').get(generation, primary);
  if (unitRow) {
    for (const req of parseJson(unitRow.api_requests_json, z.array(apiRequestJson))) {
      if (!req.reservation) continue;
      const ancestor = dag.nodes.get(req.upstream);
      if (!ancestor?.downstreamIds.includes(primary) || job.base?.id !== req.reservation.base ||
        tip(db, `unit:${req.upstream}`)?.id !== req.reservation.certificate) {
        throw new Error('Invalid API evolution request');
      }
      allowed.add(req.upstream);
      for (const dependent of ancestor.downstreamIds) allowed.add(dependent);
    }
    if (unitRow.retained_id !== null) {
      const retDec = db.prepare('SELECT lineage_json FROM decisions WHERE id=?').get(Number(unitRow.retained_id));
      if (retDec) {
        for (const u of parseJson(retDec.lineage_json, lineageJson).changedUnits) allowed.add(u);
      }
    }
  }
  for (const unit of changed) {
    const node = dag.nodes.get(unit);
    if (!node || !allowed.has(unit)) throw new Error('Invalid changed unit');
    for (const dependent of node.downstreamIds) {
      if (!units.has(dependent) && tip(db, `unit:${dependent}`)) throw new Error(`Missing dependent assessment: ${dependent}`);
    }
  }
  lineage.units = [...units];
  lineage.changedUnits = [...changed];
  for (const unit of units) {
    if (!byId.has(unit) || unit !== primary && !dependencies.has(`unit:${unit}`)) throw new Error(`Missing unit binding: ${unit}`);
    const verification = checks.get(unit);
    if (!verification) throw new Error(`Missing certificate for ${unit}`);
    const prior = tip(db, `unit:${unit}`);
    let version: number | undefined;
    if (changed.has(unit)) {
      version = acceptance;
    } else if (prior) {
      const priorDec = db.prepare('SELECT lineage_json FROM decisions WHERE id=?').get(prior.id);
      version = priorDec ? parseJson(priorDec.lineage_json, lineageJson).certificates.find(c => c.unit === unit)?.version : undefined;
    }
    if (!version) throw new Error(`Missing unit version: ${unit}`);
    const deps = byId.get(unit)!.dependsOn.map(dependency => {
      if (!dependencies.has(`unit:${dependency}`)) throw new Error(`Missing certificate dependency: ${dependency}`);
      const certificate = units.has(dependency) ? acceptance : required(db, `unit:${dependency}`).id;
      return { dependency, certificate };
    });
    lineage.certificates.push({ unit, version, verification, deps });
  }
}

export function consume(db: Statements, job: Attempt, lineage: LineageJson) {
  const stream = job.policy === 'unit' ? `private:unit:${job.name.slice('publish:'.length)}` : 'private:final';
  const expected = tip(db, stream);
  if (!expected || !job.dependencies.includes(stream) || !job.deltas?.some(delta => delta.to.id === expected.id)) {
    throw new Error('Missing current private tip');
  }
  const visited = new Set<number>();
  const queue = [expected.id];
  const streams = new Set<string>();
  while (queue.length) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const row = db.prepare(`SELECT w.base,w.stream,w.deps_json FROM decisions d JOIN work_items w ON w.id=d.work
      WHERE d.id=? AND d.active=1`).get(current);
    if (!row) continue;
    streams.add(String(row.stream));
    const pushIfPrivate = (id: number) => {
      const target = db.prepare(`SELECT w.stream FROM decisions d JOIN work_items w ON w.id=d.work
        WHERE d.id=? AND d.active=1`).get(id);
      if (target && target.stream !== 'head') queue.push(id);
    };
    if (row.base !== null) pushIfPrivate(Number(row.base));
    for (const [, version] of parseJson(row.deps_json, z.array(workDepJson))) pushIfPrivate(version);
  }
  lineage.contributions = [...visited].sort((a, b) => a - b);
  const retiredStreams = new Set<string>();
  for (const s of streams) {
    const activeTip = tip(db, s);
    if (activeTip && visited.has(activeTip.id)) {
      lineage.retirements.push({ stream: s, tip: activeTip.id });
      retiredStreams.add(s);
    }
  }
  for (const s of streams) {
    if (!retiredStreams.has(s)) throw new Error('Stale private contribution');
  }
  for (const { stream: s, tip: tipId } of lineage.retirements) {
    const row = db.prepare('SELECT active_streams_json FROM decisions WHERE id=?').get(tipId);
    if (!row) continue;
    const remaining = parseJson(row.active_streams_json, z.array(z.string())).filter(item => item !== s);
    db.prepare('UPDATE decisions SET active_streams_json=? WHERE id=?').run(JSON.stringify(remaining), tipId);
  }
}

export function cut(db: Statements, lineage: LineageJson) {
  const prevRow = db.prepare('SELECT max(id) id FROM decisions WHERE boundary IS NOT NULL AND active=1').get();
  const previous = prevRow?.id ? Number(prevRow.id) : null;
  const members = db.prepare(`SELECT d.id FROM decisions d JOIN work_items w ON w.id=d.work
    WHERE d.active=1 AND w.stream='head' AND d.id>? ORDER BY d.id`).all(previous ?? 0).map(r => Number(r.id));
  lineage.members = members;
  return previous;
}
