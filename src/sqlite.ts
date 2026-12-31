import { DatabaseSync } from 'node:sqlite';
import { renamePath, unlinkIfPresent } from './fs.ts';
import { errorCode } from './platform.ts';

const UNREADABLE_SQLITE_CODES = new Set([1, 3, 10, 11, 14, 26]);
const RECOVERABLE_SQLITE_CODES = new Set([1, 11, 14, 26]);
const RECOVERABLE_SQLITE_CODE_PREFIXES = ['SQLITE_CORRUPT', 'SQLITE_NOTADB', 'SQLITE_ERROR', 'SQLITE_CANTOPEN'] as const;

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
  return primary === 5 || primary === 6;
}

export function isSqliteUnreadableError(error: unknown): boolean {
  const primary = sqlitePrimaryCode(error);
  return primary !== undefined && UNREADABLE_SQLITE_CODES.has(primary);
}

export function isSqliteCantOpenError(error: unknown): boolean {
  return sqlitePrimaryCode(error) === 14;
}

export function isRecoverableSqliteError(error: unknown): boolean {
  const code = errorCode(error);
  if (code && RECOVERABLE_SQLITE_CODE_PREFIXES.some(prefix => code === prefix || code.startsWith(`${prefix}_`))) {
    return true;
  }
  if (code === 'ERR_SQLITE_ERROR') {
    const primary = sqlitePrimaryCode(error);
    return primary === undefined || RECOVERABLE_SQLITE_CODES.has(primary);
  }
  return false;
}

export async function promoteWalDatabase(staging: string, target: string): Promise<void> {
  const db = new DatabaseSync(staging);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
  } finally {
    db.close();
  }
  await Promise.all([
    unlinkIfPresent(`${staging}-wal`),
    unlinkIfPresent(`${staging}-shm`),
  ]);
  await renamePath(staging, target);
  await Promise.all([
    unlinkIfPresent(`${target}-wal`),
    unlinkIfPresent(`${target}-shm`),
  ]);
}
