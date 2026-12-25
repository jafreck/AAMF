import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id, type Revision } from '../contracts.ts';
import { hash } from './schema.ts';
import { configDigest } from './session.ts';
import { atomic, write, type Statements, type Writer } from './transaction.ts';
import { accepted, frozen, object, proposed, required, revision, type Decision } from './identity.ts';
import { previewInvalidation } from './recovery.ts';

export function runIdentity(db: Statements) {
  return z.object({ id: z.string(), generation: z.number(), config: z.string(), profile: z.string(),
    owner: z.string().nullable(), revision: z.number() }).optional().parse(db.prepare('SELECT * FROM run').get());
}

export function matchingRun(db: Statements, config: unknown) {
  const row = runIdentity(db);
  if (!row) throw new Error('No run to resume');
  if (row.config !== configDigest(config)) throw new Error('Migration configuration changed; use a fresh run');
  return row;
}

export function backupSource(db: Statements) {
  const row = z.object({ fingerprint: z.string(), baseline: z.string().min(1).nullable(), manifest: z.string().nullable(),
    digest: z.string() }).parse(db.prepare('SELECT * FROM sources').get());
  if (row.digest !== hash({ fingerprint: row.fingerprint, baseline: row.baseline })) throw new Error('Invalid oracle binding');
  if (row.manifest !== null && createHash('sha256').update(row.manifest).digest('hex') !== row.fingerprint) {
    throw new Error('Invalid source manifest');
  }
  return row;
}

export function boundSource(db: Statements) {
  if (!accepted(db, 'init')) {
    if (db.prepare('SELECT 1 FROM sources').get()) throw new Error('Missing source initialization');
    return;
  }
  return backupSource(db);
}

export function sourceBinding(db: Statements, fingerprint: string) {
  const row = boundSource(db);
  if (!row) return;
  if (row.fingerprint !== fingerprint) throw new Error('Source identity changed');
  if (accepted(db, 'plan')) proposed(db);
  if (accepted(db, 'skeleton')) frozen(db);
  return row;
}

export function recordRetry(writer: Writer, target: string, model?: string, guidance: readonly string[] = []) {
  write(writer, db => db.prepare('INSERT INTO retry_options VALUES(?,?,?,?)')
    .run(writer.session, target, model ?? null, JSON.stringify(guidance)));
}

export function retryGuidance(db: Statements, session: string): readonly string[] {
  const row = db.prepare('SELECT guidance FROM retry_options WHERE session=?').get(session);
  return row ? z.array(z.string()).parse(JSON.parse(String(row.guidance))) : [];
}

export function recordLimit(db: Statements, session: string, kind: 'repair' | 'convergence', name: string,
  reason: string, remaining: string) {
  db.prepare('INSERT OR IGNORE INTO limits(session,kind,name,reason,remaining) VALUES(?,?,?,?,?)')
    .run(session, kind, name, reason, remaining);
}

export function reachedLimit(writer: Writer) {
  return !!writer.db.prepare('SELECT 1 FROM limits WHERE session=? LIMIT 1').get(writer.session);
}

export function pendingAdoption(db: Statements) {
  return z.object({ id: z.number(), generation: z.number(), name: z.string(), base: z.number(),
    commit: z.string(), tree: z.string() }).optional().parse(db.prepare(`
      SELECT id,generation,name,base,oid AS "commit",tree FROM adoptions JOIN objects USING(oid)
      WHERE acceptance IS NULL AND error IS NULL`).get());
}

export function requestAdoption(writer: Writer, base: Decision, candidate: Revision, message: string) {
  return write(writer, db => {
    if (required(db).id !== base.id) throw new Error('Stale adoption base');
    object(db, candidate);
    const name = `adopt:${hash([base.id, candidate.commit, writer.session])}`;
    db.prepare('INSERT INTO adoptions(session,generation,name,base,oid,message) VALUES(?,?,?,?,?,?)')
      .run(writer.session, writer.generation, name, base.id, candidate.commit, message);
    return pendingAdoption(db)!;
  });
}

export function rejectAdoption(writer: Writer, request: number, error: string) {
  write(writer, db => db.prepare('UPDATE adoptions SET error=? WHERE id=? AND acceptance IS NULL AND error IS NULL')
    .run(error, request));
}

export function exportSource(db: Statements, source: string) {
  if (source === 'head') return required(db);
  if (source.startsWith('unit:')) {
    const match = /^unit:([^@]+)(?:@v([1-9]\d*))?$/.exec(source);
    if (!match || !id.safeParse(match[1]).success) throw new Error(`Invalid unit selector: ${source}`);
    if (!match[2]) return required(db, source);
    const offset = z.int().positive().parse(Number(match[2])) - 1;
    const row = db.prepare('SELECT acceptance FROM unit_versions WHERE unit=? ORDER BY acceptance LIMIT 1 OFFSET ?')
      .get(match[1], offset);
    if (!row) throw new Error(`Unknown unit version: ${source}`);
    return revision(db, Number(row.acceptance));
  }
  if (!source.startsWith('safe:')) throw new Error('Export source must be head, safe:<name> or unit:<id>[@vN]');
  return revision(db, previewInvalidation(db, { rewind: source.slice(5) }).boundary);
}

export function requestExport(db: DatabaseSync, source: string, target: Decision, ref: string, expected: string) {
  return atomic(db, () => {
    if (exportSource(db, source).id !== target.id) throw new Error('Export source changed; retry explicitly');
    return db.prepare('INSERT INTO exports(source,acceptance,oid,ref,expected,started) VALUES(?,?,?,?,?,?)')
      .run(source, target.id, target.commit, ref, expected, Date.now()).lastInsertRowid;
  });
}

export function settleExport(db: DatabaseSync, request: number | bigint, error?: string) {
  atomic(db, () => {
    if (!db.prepare('UPDATE exports SET ended=?,error=? WHERE id=? AND ended IS NULL')
      .run(Date.now(), error ?? null, request).changes) throw new Error('Missing open export request');
  });
}
