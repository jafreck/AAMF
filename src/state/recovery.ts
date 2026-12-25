import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { accepted, frozen, required, revision } from './identity.ts';
import { carryForwardPlanRevision } from './plan-revisions.ts';
import { integer } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import { retrySelection } from './retry.ts';

type Action = { rewind: string } | { retry: string };
const intent = z.object({ generation: z.number(), boundary: z.number(), selected: z.string().nullable() });

export function pendingInvalidation(db: Statements) {
  return intent.optional().parse(db.prepare('SELECT * FROM recovery_intents WHERE outcome IS NULL').get());
}

function selection(db: Statements, target: string) {
  const cut = /^cut-([1-9][0-9]*)$/.exec(target);
  const exact = db.prepare(`SELECT b.acceptance FROM boundaries b JOIN applicable USING(acceptance)
    WHERE b.name=? ORDER BY b.acceptance DESC LIMIT 1`).get(target);
  const boundary = !exact && cut ? db.prepare(`SELECT b.acceptance FROM boundaries b JOIN applicable USING(acceptance)
    WHERE b.name LIKE 'cut:%' ORDER BY b.acceptance LIMIT 1 OFFSET ?`).get(Number(cut[1]) - 1) : exact;
  if (!boundary) throw new Error(`Unknown active boundary: ${target}`);
  return Number(boundary.acceptance);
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
  const rows = db.prepare('SELECT unit,task,acceptance FROM recovery_inputs WHERE generation=?').all(generation);
  return orderInputs(db, z.array(z.object({ unit: z.string(), task: z.string(), acceptance: z.number() })).parse(rows));
}

function retryInputs(db: Statements, selection: ReturnType<typeof retrySelection>) {
  const { plan } = frozen(db);
  const affected = new Set(selection.units);
  const discarded = new Set(selection.tasks);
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
  const generation = integer(db, `SELECT max(generation, coalesce((SELECT max(generation) FROM recovery_intents), 0)) + 1 n
    FROM run`);
  return { generation, boundary, selected: selectionInfo?.retry ?? null, ...selectionInfo,
    inputs: selectionInfo ? retryInputs(db, selectionInfo) : [] };
}

export function prepareInvalidation(writer: Writer, action: Action): Writer {
  return write(writer, db => {
    if (pendingInvalidation(db)) throw new Error('Pending recovery transition');
    const { generation, boundary, selected, inputs } = previewInvalidation(db, action);
    if (!db.prepare('SELECT 1 FROM run WHERE profile=?').get(writer.profile) &&
      (!('rewind' in action) || !['init', 'plan'].includes(action.rewind))) throw new Error('Incompatible verification profile');
    db.prepare(`INSERT INTO recovery_intents(generation,boundary,selected,session,head,profile) VALUES(?,?,?,?,?,?)`)
      .run(generation, boundary, selected, writer.session, required(db).id, writer.profile);
    for (const { unit, task, acceptance } of inputs) {
      db.prepare('INSERT INTO recovery_inputs VALUES(?,?,?,?)').run(generation, unit, task, acceptance);
    }
    db.exec("UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL");
    if ('retry' in action || !['init', 'plan', 'skeleton'].includes(action.rewind)) {
      carryForwardPlanRevision(db, writer.generation, generation);
    }
    db.prepare('UPDATE run SET generation=?').run(generation);
    return { ...writer, generation };
  });
}

// Each cut stores only its new public members. A checkout in flight for an
// unrelated unit is neither a public member nor a consumed contribution.
export function restoreBoundary(db: DatabaseSync, boundary: number) {
  db.prepare(`WITH RECURSIVE chain(id) AS (
      SELECT ? UNION ALL SELECT b.parent FROM boundaries b JOIN chain ON b.acceptance=chain.id WHERE b.parent IS NOT NULL
    ), published(id) AS (SELECT acceptance FROM members JOIN chain ON boundary=chain.id)
    DELETE FROM applicable WHERE acceptance NOT IN (
      SELECT id FROM published UNION ALL SELECT acceptance FROM contributions JOIN published ON publication=published.id
    )`).run(boundary);
  db.exec(`DELETE FROM tips;
    INSERT INTO tips SELECT e.stream,max(e.acceptance) FROM effects e JOIN applicable USING(acceptance)
    WHERE e.stream='head' OR e.stream LIKE 'unit:%' GROUP BY e.stream`);
  if (required(db).id !== boundary) throw new Error('Invalid boundary lineage');
}

export function installInvalidation(writer: Writer): Writer {
  return write(writer, db => {
    const current = pendingInvalidation(db);
    if (!current || current.generation !== writer.generation || !db.prepare(`SELECT 1 FROM recovery_intents
      WHERE generation=? AND profile=? AND head=?`).get(writer.generation, writer.profile, required(db).id)) {
      throw new Error('Invalid recovery intent');
    }
    const { generation, boundary, selected } = current;
    db.prepare('INSERT INTO invalidations VALUES(?,?,?,?)').run(generation, boundary, selected, writer.session);
    db.prepare(`INSERT INTO retained SELECT generation,unit,acceptance FROM recovery_inputs
      WHERE generation=? AND task=''`).run(generation);
    db.prepare(`INSERT INTO retained_tasks SELECT generation,unit,task,acceptance FROM recovery_inputs
      WHERE generation=? AND task<>''`).run(generation);
    restoreBoundary(db, boundary);
    db.prepare("UPDATE recovery_intents SET outcome='installed' WHERE generation=?").run(generation);
    const target = db.prepare('SELECT name FROM boundaries WHERE acceptance=?').get(boundary);
    if (target && (target.name === 'init' || target.name === 'plan')) {
      const planned = db.prepare('SELECT planning FROM sessions WHERE id=?').get(writer.session);
      if (planned) db.prepare('UPDATE run SET planning=?').run(planned.planning);
    }
    db.prepare('UPDATE run SET profile=?').run(writer.profile);
    return writer;
  });
}

export function rejectInvalidation(writer: Writer, error: string): Writer {
  return write(writer, db => {
    if (!db.prepare(`UPDATE recovery_intents SET outcome='rejected',error=? WHERE generation=? AND outcome IS NULL`)
      .run(error, writer.generation).changes) throw new Error('Invalid recovery intent');
    const generation = integer(db, 'SELECT coalesce(max(generation),1) n FROM invalidations');
    db.prepare('UPDATE run SET generation=?').run(generation);
    return { ...writer, generation };
  });
}

export function invalidate(writer: Writer, action: Action): Writer {
  return installInvalidation(prepareInvalidation(writer, action));
}
