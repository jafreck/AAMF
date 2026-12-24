import { z } from 'zod';
import { result, type Unit } from '../contracts.ts';
import { accepted, required, revision, type Decision } from './identity.ts';
import type { Attempt } from './work.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import { activeUnitForkRevision } from './unit-schema.ts';
import { API_PROPOSALS } from './sql.generated.ts';

export function latestWorkspaceSync(db: Statements): Decision | undefined {
  const row = db.prepare("SELECT max(id) id FROM current WHERE stream='head' AND name LIKE 'sync:%'").get();
  return row?.id != null ? revision(db, z.number().parse(row.id)) : undefined;
}

export function forkUnit(writer: Writer, unit: Unit, plan: string, companions: readonly string[] = [], planRevision = 1) {
  const { generation } = writer;
  return write(writer, db => {
    const existing = db.prepare('SELECT plan,base FROM unit_forks WHERE generation=? AND unit=? AND plan_revision=?')
      .get(generation, unit.id, planRevision);
    if (existing) {
      if (existing.plan !== plan) throw new Error(`Unit plan changed: ${unit.id}`);
      return revision(db, z.number().parse(existing.base));
    }
    const skeleton = accepted(db, 'skeleton');
    if (!skeleton) throw new Error('A unit fork requires a frozen scaffold');
    const synced = latestWorkspaceSync(db);
    const baseline = synced && synced.id > skeleton.id ? synced : skeleton;
    const dependencies = new Map([...unit.dependsOn, ...companions].map(key => [key, required(db, `unit:${key}`)]));
    const head = [...dependencies.values()].reduce((latest, next) => next.id > latest.id ? next : latest, baseline);
    db.prepare('INSERT INTO unit_forks VALUES(?,?,?,?,?)').run(generation, unit.id, planRevision, plan, head.id);
    for (const [dependency, version] of dependencies) {
      db.prepare('INSERT INTO fork_dependencies VALUES(?,?,?,?,?)')
        .run(generation, unit.id, planRevision, dependency, version.id);
    }
    if (!db.prepare('SELECT 1 FROM retained WHERE generation=? AND unit=?').get(generation, unit.id)) {
      for (const upstream of unit.evolves ?? []) {
        db.prepare(`INSERT INTO api_requests(generation,requester,plan_revision,upstream,reason) VALUES(?,?,?,?,?)`)
          .run(generation, unit.id, planRevision, upstream, `Frozen plan requires ${upstream} API evolution for ${unit.id}`);
      }
    }
    return head;
  });
}

export function invalidateUnitWork(writer: Writer, unit: Unit) {
  const streams = [`private:unit:${unit.id}`, ...unit.tasks.map(task => `leaf:${task.id}`)];
  const slots = [`spine:${unit.id}`, `integrate:${unit.id}`, ...unit.tasks.flatMap(task => [`task:${task.id}`, `inputs:${task.id}`])];
  write(writer, db => {
    for (const stream of streams) {
      db.prepare(`DELETE FROM applicable WHERE acceptance IN (
        SELECT id FROM current WHERE stream=? AND disposition='retain')`).run(stream);
    }
    for (const slot of slots) {
      db.prepare(`DELETE FROM applicable WHERE acceptance IN (
        SELECT s.acceptance FROM slots s JOIN acceptances a ON a.id=s.acceptance
        WHERE s.name=? AND a.disposition='retain')`).run(slot);
    }
  });
}

export function inputAnchor(writer: Writer, unit: Unit, input: Decision) {
  const forkRevision = activeUnitForkRevision(writer.db, writer.generation, unit.id);
  const row = writer.db.prepare(`SELECT coalesce(d.version,f.base) anchor FROM unit_forks f
    LEFT JOIN dependencies d ON d.work=? AND d.stream='private:unit:'||f.unit
    WHERE f.generation=? AND f.unit=? AND f.plan_revision=?`).get(input.work, writer.generation, unit.id, forkRevision);
  return revision(writer.db, z.number().parse(row?.anchor));
}

export function contribution(writer: Writer, to: Decision) {
  if (to.base === null) throw new Error(`Missing retained preimage for ${to.name}`);
  return { from: revision(writer.db, to.base), to };
}

export function retained(writer: Writer, unit: string, task?: string) {
  const { db, generation } = writer;
  const row = task === undefined
    ? db.prepare('SELECT acceptance FROM retained WHERE generation=? AND unit=?').get(generation, unit)
    : db.prepare('SELECT acceptance FROM retained_tasks WHERE generation=? AND unit=? AND task=?').get(generation, unit, task);
  return row && contribution(writer, revision(db, z.number().parse(row.acceptance)));
}

export function retainedUnit(db: Statements, generation: number, unit: string) {
  const row = db.prepare('SELECT acceptance FROM retained WHERE generation=? AND unit=?').get(generation, unit);
  return row && revision(db, z.number().parse(row.acceptance));
}

export function retainedVersions(writer: Writer) {
  const rows = writer.db.prepare(`SELECT r.unit,v.unit companion FROM retained r JOIN unit_versions v USING(acceptance)
    WHERE r.generation=? AND v.unit<>r.unit ORDER BY r.unit,v.unit`).all(writer.generation);
  const byUnit = new Map<string, string[]>();
  for (const row of rows) {
    const unit = z.string().parse(row.unit);
    byUnit.set(unit, [...byUnit.get(unit) ?? [], z.string().parse(row.companion)]);
  }
  return byUnit;
}

export class ApiChangeRequested extends Error {}
export class ReplanRequested extends Error {
  readonly unit: string;
  readonly reason: string;
  constructor(unit: string, reason: string) {
    super(`${unit} requested replan: ${reason}`);
    this.unit = unit;
    this.reason = reason;
  }
}

export function recordReplanRequest(writer: Writer, job: Attempt, request: { reason: string }): never {
  write(writer, db => {
    if (!db.prepare(`UPDATE attempts SET outcome='replan-requested',ended=?,feedback=?
      WHERE id=? AND session=? AND outcome IS NULL`)
      .run(Date.now(), request.reason, job.attempt, writer.session).changes) {
      throw new Error('Replan request outside an active attempt');
    }
    db.prepare(`UPDATE repair_packages SET outcome='replan-requested' WHERE outcome IS NULL
      AND assignment IN (SELECT id FROM assignments WHERE attempt=?)`).run(job.attempt);
  });
  throw new ReplanRequested(job.name, request.reason);
}

export function completeReplanAttempt(writer: Writer, job: Attempt, reason: string) {
  write(writer, db => {
    db.prepare(`UPDATE attempts SET outcome='replanned',ended=?,feedback=? WHERE id=? AND session=? AND outcome IS NULL`)
      .run(Date.now(), reason, job.attempt, writer.session);
  });
}

export function recordRequest(writer: Writer, job: Attempt, request: { unit: string; reason: string }): never {
  write(writer, db => {
    if (!db.prepare(`UPDATE attempts SET outcome='api-requested',ended=?,feedback=?
      WHERE id=? AND session=? AND outcome IS NULL AND EXISTS(
        SELECT 1 FROM api_requests WHERE origin=attempts.id AND upstream=? AND reason=? AND generation=?)`)
      .run(Date.now(), request.reason, job.attempt, writer.session, request.unit, request.reason, writer.generation).changes) {
      throw new Error('API request outside an active attempt');
    }
    db.prepare(`UPDATE repair_packages SET outcome='api-requested' WHERE outcome IS NULL
      AND assignment IN (SELECT id FROM assignments WHERE attempt=?)`).run(job.attempt);
  });
  throw new ApiChangeRequested(`${job.name} requires ${request.unit}: ${request.reason}`);
}

export function recordCoalescedApi(writer: Writer, requestId: number, primaryRequestId: number) {
  write(writer, db => {
    db.prepare('INSERT OR IGNORE INTO api_coalesced VALUES(?,?)').run(requestId, primaryRequestId);
  });
}

const request = z.object({
  id: z.number(), upstream: z.string(), reason: z.string(), origin: z.string().nullable(),
  base: z.number().nullable(),
  coalesced_primary: z.number().nullable(),
  coalesced_requester: z.string().nullable(),
});

export function requests(writer: Writer, requester: string) {
  const { db, generation } = writer;
  const forkRevision = activeUnitForkRevision(db, generation, requester);
  const rows = db.prepare(API_PROPOSALS).all(generation, requester, forkRevision);
  return rows.map(row => {
    const item = request.parse(row);
    const response = row.result ? result.parse(JSON.parse(z.string().parse(row.result))) : undefined;
    const proposal = response && { task: item.origin, summary: response.summary, findings: response.findings };
    const name = `api:${requester}:${item.id}`;
    const coalescedDone = Boolean(
      item.coalesced_primary && item.coalesced_requester
      && accepted(db, `api:${item.coalesced_requester}:${item.coalesced_primary}`),
    );
    return { ...item, name, proposal, done: accepted(db, name), coalescedDone };
  });
}

export function reserveApi(writer: Writer, item: ReturnType<typeof requests>[number], limit: number) {
  const { generation } = writer;
  return write(writer, db => {
    if (!db.prepare('SELECT 1 FROM api_requests WHERE id=? AND generation=? AND upstream=?')
      .get(item.id, generation, item.upstream)) throw new Error(`Stale API request: ${item.name}`);
    const base = required(db);
    const certificate = required(db, `unit:${item.upstream}`);
    const reservation = db.prepare('SELECT * FROM api_reservations WHERE request=?').get(item.id);
    if (reservation) {
      if (reservation.base !== base.id || reservation.certificate !== certificate.id) {
        throw new Error(`API reservation for ${item.upstream} became stale; rewind before this unit`);
      }
    } else {
      const used = db.prepare(`SELECT count(*) n FROM api_requests r JOIN api_reservations s ON s.request=r.id
        WHERE r.generation=? AND r.upstream=?`).get(generation, item.upstream);
      if (Number(used?.n) >= limit) throw new Error(`API evolution budget exhausted: ${item.upstream} (${limit})`);
      db.prepare('INSERT INTO api_reservations VALUES(?,?,?)').run(item.id, base.id, certificate.id);
    }
    return base;
  });
}
