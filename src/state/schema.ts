import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { runIdentityDigest, type Spec } from '../config.ts';
import * as sql from './sql.generated.ts';
import { atomic, write, type Writer } from './transaction.ts';

export { atomic, write, type Statements, type Writer } from './transaction.ts';

export const SCHEMA_VERSION = 301;
export type RunStatus = 'init' | 'planned' | 'scaffolded' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

const layout = `${sql.SCHEMA}\nPRAGMA user_version=${SCHEMA_VERSION};\n`;

const runOwnerRow = z.object({
  id: z.string(),
  identity: z.string(),
});

function validateSchema(db: DatabaseSync): void {
  const actual = db.prepare('PRAGMA user_version').get()?.user_version;
  if (actual !== SCHEMA_VERSION) {
    throw new Error(`Incompatible run.db schema version (${String(actual)}); expected ${SCHEMA_VERSION}`);
  }
  if (!db.prepare(sql.READ_SCHEMA_PRESENT).get()) {
    throw new Error('Incompatible run.db schema: missing runs table');
  }
}

function validateIntegrity(db: DatabaseSync): void {
  if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('Corrupt run.db; restore a known good backup');
  }
}

export function open(file: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const actual = db.prepare('PRAGMA user_version').get()?.user_version;
    if (!readOnly && actual === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec(`BEGIN IMMEDIATE;\n${layout}COMMIT;`);
    }
    validateSchema(db);
    if (!readOnly) {
      validateIntegrity(db);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function reopen(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    validateSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function snapshot<T>(db: DatabaseSync, body: (db: DatabaseSync) => T): T {
  db.exec('BEGIN');
  try {
    const value = body(db);
    if (value instanceof Promise) throw new Error('Asynchronous snapshot');
    return value;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

export function claim(db: DatabaseSync, spec: Spec): Writer {
  const identity = runIdentityDigest(spec);
  return atomic(db, () => {
    const session = randomUUID();
    const now = Date.now();
    const existing = db.prepare('SELECT id, identity FROM runs LIMIT 1').get();
    const hasOracle = spec.target.oracle ? 1 : 0;
    const reviewMode = spec.checks.review;
    let runId: string;
    if (!existing) {
      runId = randomUUID();
      db.prepare(
        'INSERT INTO runs(id, name, identity, owner, status, has_oracle, review_mode, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(runId, spec.name, identity, session, 'init', hasOracle, reviewMode, now, now);
    } else {
      const row = runOwnerRow.parse(existing);
      if (row.identity !== identity) {
        throw new Error('Migration source, target, or stateDir changed; use a fresh state directory');
      }
      runId = row.id;
      db.prepare("UPDATE attempts SET status = 'interrupted', ended_at = ? WHERE status = 'running'").run(now);
      db.prepare("UPDATE units SET status = 'paused', updated_at = ? WHERE status IN ('running', 'verifying', 'reviewing')").run(now);
      db.prepare("UPDATE tasks SET status = 'paused', updated_at = ? WHERE status = 'running'").run(now);
      db.prepare(
        "UPDATE runs SET owner = ?, has_oracle = ?, review_mode = ?, error = NULL, status = CASE WHEN status IN ('failed', 'cancelled', 'running') THEN 'paused' ELSE status END, updated_at = ? WHERE id = ?",
      ).run(session, hasOracle, reviewMode, now, runId);
    }
    db.prepare("INSERT INTO events(session_id, kind, target, detail_json, created_at) VALUES(?, 'session', ?, ?, ?)")
      .run(session, spec.name, JSON.stringify({ runtime: spec.agents.runtime, concurrency: spec.agents.concurrency }), now);
    return { db, session, runId };
  });
}

export function finish(writer: Writer, status: RunStatus, error?: string): void {
  write(writer, db => {
    const now = Date.now();
    const attemptOutcome = status === 'cancelled'
      ? 'cancelled'
      : status === 'paused'
        ? 'paused'
        : 'interrupted';
    db.prepare("UPDATE attempts SET status = ?, ended_at = ? WHERE session_id = ? AND status = 'running'")
      .run(attemptOutcome, now, writer.session);
    if (status === 'cancelled' || status === 'paused' || status === 'failed') {
      const workOutcome = status === 'failed' ? 'failed' : 'paused';
      db.prepare("UPDATE units SET status = ?, updated_at = ? WHERE status IN ('running', 'verifying', 'reviewing')")
        .run(workOutcome, now);
      db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE status = 'running'")
        .run(workOutcome, now);
    }
    db.prepare('UPDATE runs SET owner = NULL, status = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, error ?? null, now, writer.runId);
  });
}
