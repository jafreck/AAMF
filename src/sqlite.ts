import { rename } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { unlinkIfPresent } from './fs.ts';

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

export function sqliteErrorCode(error: unknown): number | undefined {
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
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { readonly busy?: number; readonly log?: number; readonly checkpointed?: number }
      | undefined;
    if (
      !checkpoint
      || checkpoint.busy !== 0
      || checkpoint.log !== checkpoint.checkpointed
    ) {
      throw new Error(`Failed to checkpoint SQLite WAL before promotion: ${staging}`);
    }
    const modeRow = db.prepare('PRAGMA journal_mode=DELETE').get() as { readonly journal_mode?: string } | undefined;
    if (modeRow?.journal_mode?.toLowerCase() !== 'delete') {
      throw new Error(`Failed to switch SQLite journal mode to DELETE before promotion: ${staging}`);
    }
  } finally {
    db.close();
  }
  await Promise.all([
    unlinkIfPresent(`${staging}-wal`),
    unlinkIfPresent(`${staging}-shm`),
  ]);
  await rename(staging, target);
  await Promise.all([
    unlinkIfPresent(`${target}-wal`),
    unlinkIfPresent(`${target}-shm`),
  ]);
}
