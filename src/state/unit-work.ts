import { z } from 'zod';
import { result, type Unit } from '../contracts.ts';
import { accepted, required, revision, type Decision } from './identity.ts';
import { apiRequestJson, lineageJson, packageJson, parseJson } from './json-types.ts';
import type { Attempt } from './work.ts';
import { write, type Statements, type Writer } from './transaction.ts';

function nextApiId(db: Statements): number {
  let maxId = 0;
  for (const row of db.prepare('SELECT api_requests_json FROM unit_state').all()) {
    for (const item of parseJson(row.api_requests_json, z.array(apiRequestJson))) {
      if (item.id > maxId) maxId = item.id;
    }
  }
  return maxId + 1;
}

export function forkUnit(writer: Writer, unit: Unit, plan: string, companions: readonly string[] = []) {
  const { generation } = writer;
  return write(writer, db => {
    const existing = db.prepare('SELECT plan,fork_base,retained_id,api_requests_json FROM unit_state WHERE generation=? AND unit=?')
      .get(generation, unit.id);
    if (existing && existing.fork_base !== null) {
      if (existing.plan !== plan) throw new Error(`Unit plan changed: ${unit.id}`);
      return revision(db, z.number().parse(existing.fork_base));
    }
    const skeleton = accepted(db, 'skeleton');
    if (!skeleton) throw new Error('A unit fork requires a frozen scaffold');
    const dependencies = new Map([...unit.dependsOn, ...companions].map(key => [key, required(db, `unit:${key}`)]));
    const head = [...dependencies.values()].reduce((latest, next) => next.id > latest.id ? next : latest, skeleton);
    const depsJson = JSON.stringify([...dependencies.entries()].map(([dependency, version]) => ({ dependency, certificate: version.id })));
    const apiRequests = existing ? parseJson(existing.api_requests_json, z.array(apiRequestJson)) : [];
    const hasRetained = existing?.retained_id !== null && existing?.retained_id !== undefined;
    if (!hasRetained) {
      let nextId = nextApiId(db);
      for (const upstream of unit.evolves ?? []) {
        if (!apiRequests.some(r => r.origin === null && r.upstream === upstream)) {
          apiRequests.push({
            id: nextId++,
            upstream,
            reason: `Frozen plan requires ${upstream} API evolution for ${unit.id}`,
            origin: null,
          });
        }
      }
    }
    if (existing) {
      db.prepare('UPDATE unit_state SET plan=?,fork_base=?,deps_json=?,api_requests_json=? WHERE generation=? AND unit=?')
        .run(plan, head.id, depsJson, JSON.stringify(apiRequests), generation, unit.id);
    } else {
      db.prepare(`INSERT INTO unit_state(generation,unit,plan,state,fork_base,deps_json,api_requests_json)
        VALUES(?,?,?,'pending',?,?,?)`)
        .run(generation, unit.id, plan, head.id, depsJson, JSON.stringify(apiRequests));
    }
    return head;
  });
}

export function inputAnchor(writer: Writer, unit: Unit, input: Decision) {
  const workRow = writer.db.prepare('SELECT deps_json FROM work_items WHERE id=?').get(input.work);
  if (workRow) {
    const deps = parseJson(workRow.deps_json, z.array(z.tuple([z.string(), z.number()])));
    const stream = `private:unit:${unit.id}`;
    const dep = deps.find(([key]) => key === stream);
    if (dep) return revision(writer.db, dep[1]);
  }
  const row = writer.db.prepare('SELECT fork_base FROM unit_state WHERE generation=? AND unit=?')
    .get(writer.generation, unit.id);
  return revision(writer.db, z.number().parse(row?.fork_base));
}

export function contribution(writer: Writer, to: Decision) {
  if (to.base === null) throw new Error(`Missing retained preimage for ${to.name}`);
  return { from: revision(writer.db, to.base), to };
}

export function retained(writer: Writer, unit: string, task?: string) {
  const { db, generation } = writer;
  const row = db.prepare('SELECT retained_id,retained_tasks_json FROM unit_state WHERE generation=? AND unit=?')
    .get(generation, unit);
  if (!row) return;
  if (task === undefined) {
    if (row.retained_id === null) return;
    return contribution(writer, revision(db, z.number().parse(row.retained_id)));
  }
  const tasks = parseJson(row.retained_tasks_json, z.record(z.string(), z.number()));
  const acceptance = tasks[task];
  return acceptance !== undefined ? contribution(writer, revision(db, acceptance)) : undefined;
}

export function retainedUnit(db: Statements, generation: number, unit: string) {
  const row = db.prepare('SELECT retained_id FROM unit_state WHERE generation=? AND unit=?').get(generation, unit);
  return row && row.retained_id !== null ? revision(db, z.number().parse(row.retained_id)) : undefined;
}

export function retainedVersions(writer: Writer) {
  const byUnit = new Map<string, string[]>();
  const rows = writer.db.prepare('SELECT unit,retained_id FROM unit_state WHERE generation=? AND retained_id IS NOT NULL ORDER BY unit')
    .all(writer.generation);
  for (const row of rows) {
    const unit = z.string().parse(row.unit);
    const dec = writer.db.prepare('SELECT lineage_json FROM decisions WHERE id=?').get(Number(row.retained_id));
    if (!dec) continue;
    const companions = parseJson(dec.lineage_json, lineageJson).changedUnits.filter(u => u !== unit).sort();
    if (companions.length) byUnit.set(unit, companions);
  }
  return byUnit;
}

export class ApiChangeRequested extends Error {}

export function recordRequest(writer: Writer, job: Attempt, request: { unit: string; reason: string }): never {
  write(writer, db => {
    let found = false;
    for (const row of db.prepare('SELECT api_requests_json FROM unit_state WHERE generation=?').all(writer.generation)) {
      const list = parseJson(row.api_requests_json, z.array(apiRequestJson));
      if (list.some(r => r.origin === job.attempt && r.upstream === request.unit && r.reason === request.reason)) {
        found = true;
        break;
      }
    }
    const updated = found ? db.prepare(`UPDATE attempts SET outcome='api-requested',ended=?,feedback=?
      WHERE id=? AND session=? AND outcome IS NULL`).run(Date.now(), request.reason, job.attempt, writer.session).changes : 0;
    if (!updated) throw new Error('API request outside an active attempt');
    for (const assignRow of db.prepare('SELECT id,package_json FROM assignments WHERE attempt=? AND package_json IS NOT NULL').all(job.attempt)) {
      const pkg = parseJson(assignRow.package_json, packageJson);
      if (!pkg.outcome) {
        pkg.outcome = 'api-requested';
        db.prepare('UPDATE assignments SET package_json=? WHERE id=?').run(JSON.stringify(pkg), assignRow.id);
      }
    }
  });
  throw new ApiChangeRequested(`${job.name} requires ${request.unit}: ${request.reason}`);
}

export function requests(writer: Writer, requester: string) {
  const { db, generation } = writer;
  const row = db.prepare('SELECT api_requests_json FROM unit_state WHERE generation=? AND unit=?').get(generation, requester);
  if (!row) return [];
  const list = parseJson(row.api_requests_json, z.array(apiRequestJson)).sort((a, b) => a.id - b.id);
  return list.map(item => {
    let originName: string | null = null;
    let proposal: { task: string | null; summary: string; findings: ReturnType<typeof result.parse>['findings'] } | undefined;
    if (item.origin !== null) {
      const attemptRow = db.prepare('SELECT w.name FROM attempts a JOIN work_items w ON w.id=a.work WHERE a.id=?').get(item.origin);
      originName = attemptRow ? String(attemptRow.name) : null;
      const assignRow = db.prepare("SELECT result FROM assignments WHERE attempt=? AND role='implementer' AND result IS NOT NULL ORDER BY id DESC LIMIT 1")
        .get(item.origin);
      if (assignRow?.result) {
        const response = result.parse(JSON.parse(String(assignRow.result)));
        proposal = { task: originName, summary: response.summary, findings: response.findings };
      }
    }
    const name = `api:${requester}:${item.id}`;
    return {
      id: item.id,
      upstream: item.upstream,
      reason: item.reason,
      origin: originName,
      base: item.reservation?.base ?? null,
      name,
      proposal,
      done: accepted(db, name),
    };
  });
}

export function reserveApi(writer: Writer, item: ReturnType<typeof requests>[number], limit: number) {
  const { generation } = writer;
  return write(writer, db => {
    let ownerUnit: string | undefined;
    let ownerList: z.infer<typeof apiRequestJson>[] | undefined;
    let targetReq: z.infer<typeof apiRequestJson> | undefined;
    let usedCount = 0;
    for (const row of db.prepare('SELECT unit,api_requests_json FROM unit_state WHERE generation=?').all(generation)) {
      const list = parseJson(row.api_requests_json, z.array(apiRequestJson));
      for (const req of list) {
        if (req.upstream === item.upstream && req.reservation) usedCount++;
        if (req.id === item.id && req.upstream === item.upstream) {
          ownerUnit = String(row.unit);
          ownerList = list;
          targetReq = req;
        }
      }
    }
    if (!ownerUnit || !ownerList || !targetReq) throw new Error(`Stale API request: ${item.name}`);
    const base = required(db);
    const certificate = required(db, `unit:${item.upstream}`);
    if (targetReq.reservation) {
      if (targetReq.reservation.base !== base.id || targetReq.reservation.certificate !== certificate.id) {
        throw new Error(`API reservation for ${item.upstream} became stale; rewind before this unit`);
      }
    } else {
      if (usedCount >= limit) throw new Error(`API evolution budget exhausted: ${item.upstream} (${limit})`);
      targetReq.reservation = { base: base.id, certificate: certificate.id };
      db.prepare('UPDATE unit_state SET api_requests_json=? WHERE generation=? AND unit=?')
        .run(JSON.stringify(ownerList), generation, ownerUnit);
    }
    return base;
  });
}
