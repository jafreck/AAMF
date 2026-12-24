import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { accepted, frozen, required, revision } from './identity.ts';
import { invalidationPayload, lineageJson, parseJson, recoveryIntentPayload } from './json-types.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import { retrySelection } from './retry.ts';
import * as sql from './sql.generated.ts';

type Action = { rewind: string } | { retry: string };

export function pendingInvalidation(db: Statements) {
  const row = db.prepare("SELECT generation,payload_json FROM operator_log WHERE kind='recovery_intent' AND status IS NULL").get();
  if (!row) return;
  const payload = parseJson(row.payload_json, recoveryIntentPayload);
  return { generation: z.number().parse(row.generation), boundary: payload.boundary, selected: payload.selected };
}

function selection(db: Statements, target: string) {
  const cut = /^cut-([1-9][0-9]*)$/.exec(target);
  const exact = db.prepare('SELECT id FROM decisions WHERE active=1 AND boundary=? ORDER BY id DESC LIMIT 1').get(target);
  const boundary = !exact && cut ? db.prepare("SELECT id FROM decisions WHERE active=1 AND boundary LIKE 'cut:%' ORDER BY id LIMIT 1 OFFSET ?")
    .get(Number(cut[1]) - 1) : exact;
  if (!boundary) throw new Error(`Unknown active boundary: ${target}`);
  return Number(boundary.id);
}

function orderInputs(db: Statements, rows: { unit: string; task: string; acceptance: number }[]) {
  if (!rows.length) return [];
  const { plan } = frozen(db);
  const known = new Set(plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => `${unit.id}:${task.id}`)]));
  if (rows.some(row => !known.has(row.task ? `${row.unit}:${row.task}` : row.unit))) {
    throw new Error('Invalid recovery input binding');
  }
  const pending = new Map(rows.map(row => [row.acceptance, row]));
  const resolved = new Set<number>();
  const ordered: typeof rows = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(row => {
      const seen = new Set<number>();
      let current = row.acceptance;
      for (;;) {
        const base = revision(db, current).base;
        if (base === null) return true;
        current = base;
        if (pending.has(current)) return false;
        if (resolved.has(current)) return true;
        if (seen.has(current)) throw new Error('Invalid recovery input binding');
        seen.add(current);
      }
    }).sort((a, b) => a.acceptance - b.acceptance);
    const next = ready[0];
    if (!next) throw new Error('Invalid recovery input binding');
    pending.delete(next.acceptance);
    resolved.add(next.acceptance);
    ordered.push(next);
  }
  return ordered;
}

export function recoveryInputs(db: Statements, generation: number) {
  const row = db.prepare("SELECT payload_json FROM operator_log WHERE kind='recovery_intent' AND generation=? ORDER BY id DESC LIMIT 1")
    .get(generation);
  if (!row) return [];
  return orderInputs(db, parseJson(row.payload_json, recoveryIntentPayload).inputs);
}

function retryInputs(db: Statements, selectionInfo: ReturnType<typeof retrySelection>) {
  const { plan } = frozen(db);
  const affected = new Set(selectionInfo.units);
  const discarded = new Set(selectionInfo.tasks);
  const inputs: { unit: string; task: string; acceptance: number }[] = [];
  for (const unit of plan.units) {
    const prior = accepted(db, `publish:${unit.id}`);
    if (!affected.has(unit.id) && prior) {
      inputs.push({ unit: unit.id, task: '', acceptance: prior.id });
      continue;
    }
    for (const task of unit.tasks) {
      if (discarded.has(task.id)) continue;
      const kept = accepted(db, `task:${task.id}`);
      if (kept) inputs.push({ unit: unit.id, task: task.id, acceptance: kept.id });
    }
  }
  return orderInputs(db, inputs);
}

export function previewInvalidation(db: Statements, action: Action) {
  const selectionInfo = 'retry' in action ? retrySelection(db, action.retry) : undefined;
  const boundary = selection(db, 'retry' in action ? 'skeleton' : action.rewind);
  const runGen = Number(db.prepare('SELECT generation FROM run').get()?.generation ?? 1);
  const maxIntentGen = Number(db.prepare("SELECT coalesce(max(generation),0) g FROM operator_log WHERE kind='recovery_intent'").get()?.g ?? 0);
  const generation = Math.max(runGen, maxIntentGen) + 1;
  return { generation, boundary, selected: selectionInfo?.retry ?? null, ...selectionInfo,
    inputs: selectionInfo ? retryInputs(db, selectionInfo) : [] };
}

export function prepareInvalidation(writer: Writer, action: Action): Writer {
  return write(writer, db => {
    if (pendingInvalidation(db)) throw new Error('Pending recovery transition');
    const { generation, boundary, selected, inputs } = previewInvalidation(db, action);
    if (!db.prepare('SELECT 1 FROM run WHERE profile=?').get(writer.profile) &&
      (!('rewind' in action) || !['init', 'plan'].includes(action.rewind))) throw new Error('Incompatible verification profile');
    const payload = recoveryIntentPayload.parse({
      boundary, selected, head: required(db).id, profile: writer.profile, inputs,
    });
    db.prepare(`INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
      VALUES('recovery_intent',?,?,?,NULL,?,?)`)
      .run(writer.session, generation, selected, JSON.stringify(payload), Date.now());
    db.exec("UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL");
    db.prepare('UPDATE run SET generation=?').run(generation);
    return { ...writer, generation };
  });
}

export function restoreBoundary(db: DatabaseSync, boundary: number) {
  const keep = new Set<number>();
  let cursor: number | null = boundary;
  while (cursor !== null) {
    const id: number = cursor;
    const row = db.prepare('SELECT id,parent_boundary,lineage_json FROM decisions WHERE id=? AND boundary IS NOT NULL').get(id);
    if (!row) break;
    const lineage = parseJson(row.lineage_json, lineageJson);
    keep.add(Number(row.id));
    for (const memberId of lineage.members) {
      keep.add(memberId);
      const memberRow = db.prepare('SELECT lineage_json FROM decisions WHERE id=?').get(memberId);
      if (memberRow) {
        for (const contribId of parseJson(memberRow.lineage_json, lineageJson).contributions) keep.add(contribId);
      }
    }
    for (const contribId of lineage.contributions) keep.add(contribId);
    cursor = row.parent_boundary !== null ? Number(row.parent_boundary) : null;
  }
  const activeRows = db.prepare('SELECT id,streams_json FROM decisions WHERE active=1').all();
  for (const row of activeRows) {
    const id = Number(row.id);
    if (!keep.has(id)) {
      db.prepare("UPDATE decisions SET active=0,active_streams_json='[]' WHERE id=?").run(id);
    } else {
      const streams = parseJson(row.streams_json, z.array(z.string()));
      const publicStreams = streams.filter(s => s === 'head' || s.startsWith('unit:'));
      db.prepare('UPDATE decisions SET active_streams_json=? WHERE id=?').run(JSON.stringify(publicStreams), id);
    }
  }
  if (required(db).id !== boundary) throw new Error('Invalid boundary lineage');
}

export function installInvalidation(writer: Writer): Writer {
  return write(writer, db => {
    const row = db.prepare("SELECT id,generation,payload_json FROM operator_log WHERE kind='recovery_intent' AND status IS NULL").get();
    if (!row) throw new Error('Invalid recovery intent');
    const payload = parseJson(row.payload_json, recoveryIntentPayload);
    const generation = Number(row.generation);
    if (generation !== writer.generation || payload.profile !== writer.profile || payload.head !== required(db).id) {
      throw new Error('Invalid recovery intent');
    }
    const boundaryRow = db.prepare('SELECT boundary FROM decisions WHERE id=?').get(payload.boundary);
    const boundaryName = z.string().parse(boundaryRow?.boundary);
    const invKind = payload.selected ? 'retry' : 'rewind';
    const invPayload = invalidationPayload.parse({
      boundary: payload.boundary, boundaryName, selected: payload.selected, kind: invKind,
    });
    db.prepare(`INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
      VALUES('invalidation',?,?,?,'installed',?,?)`)
      .run(writer.session, generation, payload.selected, JSON.stringify(invPayload), Date.now());
    const byUnit = new Map<string, { retainedId: number | null; tasks: Record<string, number> }>();
    for (const { unit, task, acceptance } of payload.inputs) {
      const entry = byUnit.get(unit) ?? { retainedId: null, tasks: {} };
      if (!task) entry.retainedId = acceptance;
      else entry.tasks[task] = acceptance;
      byUnit.set(unit, entry);
    }
    for (const [unit, entry] of byUnit) {
      db.prepare(sql.UPSERT_UNIT_RETAINED)
        .run(generation, unit, entry.retainedId, JSON.stringify(entry.tasks));
    }
    restoreBoundary(db, payload.boundary);
    db.prepare("UPDATE operator_log SET status='installed',ended_at=? WHERE id=?").run(Date.now(), Number(row.id));
    db.prepare('UPDATE run SET profile=?').run(writer.profile);
    return writer;
  });
}

export function rejectInvalidation(writer: Writer, _error: string): Writer {
  return write(writer, db => {
    const row = db.prepare("SELECT id,payload_json FROM operator_log WHERE kind='recovery_intent' AND generation=? AND status IS NULL")
      .get(writer.generation);
    if (!row) throw new Error('Invalid recovery intent');
    const updated = db.prepare("UPDATE operator_log SET status='rejected',ended_at=? WHERE id=? AND status IS NULL")
      .run(Date.now(), Number(row.id));
    if (!updated.changes) throw new Error('Invalid recovery intent');
    const genRow = db.prepare("SELECT coalesce(max(generation),1) g FROM operator_log WHERE kind='invalidation'").get();
    const generation = Number(genRow?.g ?? 1);
    db.prepare('UPDATE run SET generation=?').run(generation);
    return { ...writer, generation };
  });
}

export function invalidate(writer: Writer, action: Action): Writer {
  return installInvalidation(prepareInvalidation(writer, action));
}
