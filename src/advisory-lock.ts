import { lstatSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

function sqliteErrorCode(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
    ? error.errcode : undefined;
}

export function acquireAdvisoryLock(file: string, label: string): () => void {
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }
  if (info && (!info.isFile() || info.nlink !== 1 || info.size !== 0)) {
    throw new Error(`Invalid ${label.toLowerCase()} lock: ${file}`);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=250; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    return () => {
      db.close();
    };
  } catch (error) {
    db.close();
    throw new Error(`${label} locked: ${file}`, { cause: error });
  }
}

export function probeAdvisoryLock(file: string): boolean | undefined {
  try {
    statSync(file);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=0');
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').all();
    return false;
  } catch (error) {
    if (sqliteErrorCode(error) === 5) return true;
    throw error;
  } finally {
    db.close();
  }
}
