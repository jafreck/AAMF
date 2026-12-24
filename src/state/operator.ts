import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id, type Revision } from '../contracts.ts';
import { adoptionPayload, exportPayload, lineageJson, parseJson, retryJson, sourceJson } from './json-types.ts';
import { hash } from './schema.ts';
import { configDigest } from './session.ts';
import { atomic, write, type Statements, type Writer } from './transaction.ts';
import { accepted, frozen, proposed, required, revision, type Decision } from './identity.ts';
import { previewInvalidation } from './recovery.ts';

export function runIdentity(db: Statements) {
  return z.object({ id: z.string(), generation: z.number(), config: z.string(), profile: z.string(),
    owner: z.string().nullable(), revision: z.number() }).optional().parse(db.prepare('SELECT id,generation,config,profile,owner,revision FROM run').get());
}

export function matchingRun(db: Statements, config: unknown) {
  const row = runIdentity(db);
  if (!row) throw new Error('No run to resume');
  if (row.config !== configDigest(config)) throw new Error('Migration configuration changed; use a fresh run');
  return row;
}

export function backupSource(db: Statements) {
  const runRow = db.prepare('SELECT source_json FROM run').get();
  if (!runRow?.source_json) throw new Error('Missing source initialization');
  const row = parseJson(runRow.source_json, sourceJson);
  if (row.digest !== hash({ fingerprint: row.fingerprint, baseline: row.baseline })) throw new Error('Invalid oracle binding');
  if (row.manifest !== null && row.manifest !== undefined && createHash('sha256').update(row.manifest).digest('hex') !== row.fingerprint) {
    throw new Error('Invalid source manifest');
  }
  return { ...row, manifest: row.manifest ?? null };
}

export function sourceBinding(db: Statements, fingerprint: string) {
  if (!accepted(db, 'init')) {
    const runRow = db.prepare('SELECT source_json FROM run').get();
    if (runRow?.source_json) throw new Error('Missing source initialization');
    return;
  }
  const row = backupSource(db);
  if (row.fingerprint !== fingerprint) throw new Error('Source identity changed');
  if (accepted(db, 'plan')) proposed(db);
  if (accepted(db, 'skeleton')) frozen(db);
  return row;
}

export function recordRetry(writer: Writer, target: string, model?: string, guidance: readonly string[] = []) {
  const payload = retryJson.parse({ target, model: model ?? null, guidance: [...guidance] });
  write(writer, db => db.prepare('UPDATE sessions SET retry_json=? WHERE id=?').run(JSON.stringify(payload), writer.session));
}

export function retryGuidance(db: Statements, session: string): readonly string[] {
  const row = db.prepare('SELECT retry_json FROM sessions WHERE id=?').get(session);
  return row?.retry_json ? parseJson(row.retry_json, retryJson).guidance : [];
}

export function reachedLimit(writer: Writer) {
  return !!writer.db.prepare("SELECT 1 FROM operator_log WHERE kind='limit' AND session=? LIMIT 1").get(writer.session);
}

export function pendingAdoption(db: Statements) {
  const row = db.prepare("SELECT id,generation,payload_json FROM operator_log WHERE kind='adoption' AND status IS NULL").get();
  if (!row) return;
  const payload = parseJson(row.payload_json, adoptionPayload);
  return {
    id: z.number().parse(row.id),
    generation: z.number().parse(row.generation),
    name: payload.name,
    base: payload.base,
    commit: payload.oid,
    tree: payload.tree,
  };
}

export function requestAdoption(writer: Writer, base: Decision, candidate: Revision, message: string) {
  return write(writer, db => {
    if (required(db).id !== base.id) throw new Error('Stale adoption base');
    const name = `adopt:${hash([base.id, candidate.commit, writer.session])}`;
    const payload = adoptionPayload.parse({
      name, base: base.id, oid: candidate.commit, tree: candidate.tree, message, acceptance: null, error: null,
    });
    db.prepare(`INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
      VALUES('adoption',?,?,?,NULL,?,?)`)
      .run(writer.session, writer.generation, name, JSON.stringify(payload), Date.now());
    return pendingAdoption(db)!;
  });
}

export function rejectAdoption(writer: Writer, request: number, error: string) {
  write(writer, db => {
    const row = db.prepare("SELECT payload_json FROM operator_log WHERE id=? AND kind='adoption' AND status IS NULL").get(request);
    if (!row) return;
    const payload = parseJson(row.payload_json, adoptionPayload);
    payload.error = error;
    db.prepare("UPDATE operator_log SET status='rejected',payload_json=?,ended_at=? WHERE id=?")
      .run(JSON.stringify(payload), Date.now(), request);
  });
}

export function exportSource(db: Statements, source: string) {
  if (source === 'head') return required(db);
  if (source.startsWith('unit:')) {
    const match = /^unit:([^@]+)(?:@v([1-9]\d*))?$/.exec(source);
    if (!match || !id.safeParse(match[1]).success) throw new Error(`Invalid unit selector: ${source}`);
    if (!match[2]) return required(db, source);
    const offset = z.int().positive().parse(Number(match[2])) - 1;
    const versions: number[] = [];
    for (const row of db.prepare('SELECT id,lineage_json FROM decisions ORDER BY id ASC').all()) {
      if (parseJson(row.lineage_json, lineageJson).changedUnits.includes(match[1])) versions.push(Number(row.id));
    }
    const targetId = versions[offset];
    if (targetId === undefined) throw new Error(`Unknown unit version: ${source}`);
    return revision(db, targetId);
  }
  if (!source.startsWith('safe:')) throw new Error('Export source must be head, safe:<name> or unit:<id>[@vN]');
  return revision(db, previewInvalidation(db, { rewind: source.slice(5) }).boundary);
}

export function requestExport(db: DatabaseSync, source: string, target: Decision, ref: string, expected: string) {
  return atomic(db, () => {
    if (exportSource(db, source).id !== target.id) throw new Error('Export source changed; retry explicitly');
    const payload = exportPayload.parse({
      source, acceptance: target.id, oid: target.commit, tree: target.tree, ref, expected, error: null,
    });
    return db.prepare(`INSERT INTO operator_log(kind,key,status,payload_json,created_at)
      VALUES('export',?,NULL,?,?)`).run(ref, JSON.stringify(payload), Date.now()).lastInsertRowid;
  });
}

export function settleExport(db: DatabaseSync, request: number | bigint, error?: string) {
  atomic(db, () => {
    const row = db.prepare("SELECT payload_json FROM operator_log WHERE id=? AND kind='export' AND ended_at IS NULL").get(request);
    if (!row) throw new Error('Missing open export request');
    const payload = parseJson(row.payload_json, exportPayload);
    payload.error = error ?? null;
    db.prepare('UPDATE operator_log SET status=?,payload_json=?,ended_at=? WHERE id=?')
      .run(error ? 'failed' : 'completed', JSON.stringify(payload), Date.now(), request);
  });
}

export function recordEvent(writer: Writer, key: string, payload: Record<string, unknown>) {
  return write(writer, db => Number(db.prepare(`INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
    VALUES('event',?,?,?,'recorded',?,?)`).run(writer.session, writer.generation, key, JSON.stringify(payload), Date.now()).lastInsertRowid));
}
