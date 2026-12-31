import { rename, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function sqliteErrorCode(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
    ? error.errcode
    : undefined;
}

export function sqlitePrimaryCode(error: unknown): number | undefined {
  const code = sqliteErrorCode(error);
  return code === undefined ? undefined : code & 0xff;
}

export function isSqliteBusyError(error: unknown): boolean {
  const primary = sqlitePrimaryCode(error);
  return primary === SQLITE_BUSY || primary === SQLITE_LOCKED;
}

export async function promoteWalDatabase(staging: string, target: string): Promise<void> {
  const db = new DatabaseSync(staging);
  try {
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (
      !checkpoint
      || checkpoint.busy !== 0
      || typeof checkpoint.log !== 'number'
      || typeof checkpoint.checkpointed !== 'number'
      || checkpoint.log !== checkpoint.checkpointed
    ) {
      throw new Error(`Failed to checkpoint SQLite WAL before promotion: ${staging}`);
    }
    const modeRow = db.prepare('PRAGMA journal_mode=DELETE').get();
    if (typeof modeRow?.journal_mode !== 'string' || modeRow.journal_mode.toLowerCase() !== 'delete') {
      throw new Error(`Failed to switch SQLite journal mode to DELETE before promotion: ${staging}`);
    }
  } finally {
    db.close();
  }
  await Promise.all([
    rm(`${staging}-wal`, { force: true }),
    rm(`${staging}-shm`, { force: true }),
  ]);
  await rename(staging, target);
  await Promise.all([
    rm(`${target}-wal`, { force: true }),
    rm(`${target}-shm`, { force: true }),
  ]);
}
