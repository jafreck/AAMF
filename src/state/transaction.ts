import type { DatabaseSync } from 'node:sqlite';

export type Statements = Pick<DatabaseSync, 'prepare'>;

export interface Writer {
  readonly db: DatabaseSync;
  readonly session: string;
  readonly runId: string;
}

export function atomic<T>(db: DatabaseSync, body: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const before = db.prepare('SELECT total_changes() n').get()?.n;
    const value = body();
    if (value instanceof Promise) throw new Error('Asynchronous transaction');
    if (before !== db.prepare('SELECT total_changes() n').get()?.n) {
      db.prepare('UPDATE runs SET revision = revision + 1, updated_at = ?').run(Date.now());
    }
    db.exec('COMMIT');
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function write<T>(writer: Writer, body: (db: DatabaseSync) => T): T {
  const { db, session, runId } = writer;
  return atomic(db, () => {
    const active = db.prepare('SELECT 1 FROM runs WHERE id = ? AND owner = ?').get(runId, session);
    if (!active) throw new Error('Stale migration writer session');
    return body(db);
  });
}
