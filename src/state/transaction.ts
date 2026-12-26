import type { DatabaseSync } from 'node:sqlite';

export type Statements = Pick<DatabaseSync, 'prepare'>;

export interface Writer {
  readonly db: DatabaseSync;
  readonly session: string;
  readonly generation: number;
  readonly runId: string;
  readonly profile: string;
}

export function atomic<T>(db: DatabaseSync, body: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const before = db.prepare('SELECT total_changes() n').get()?.n;
    const value = body();
    if (value instanceof Promise) throw new Error('Asynchronous transaction');
    if (before !== db.prepare('SELECT total_changes() n').get()?.n) db.exec('UPDATE runs SET revision=revision+1');
    db.exec('COMMIT');
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function write<T>(writer: Writer, body: (db: DatabaseSync) => T): T {
  const { db, generation, session } = writer;
  return atomic(db, () => {
    if (!db.prepare(`SELECT 1 FROM runs r JOIN sessions s ON s.id=r.owner
      WHERE r.id=? AND r.owner=? AND r.generation=? AND s.profile=? AND s.outcome IS NULL`)
      .get(writer.runId, session, generation, writer.profile)) {
      throw new Error('Stale session or generation');
    }
    return body(db);
  });
}
