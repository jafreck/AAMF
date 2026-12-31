import { DatabaseSync } from 'node:sqlite';
import { DomainError } from './contracts.ts';
import { lstatIfPresentSync, resolveCanonicalPathSync } from './fs.ts';
import { normalizeComparablePath } from './platform.ts';

const inProcessLocks = new Set<string>();

function resolveLockKey(file: string): string {
  return normalizeComparablePath(resolveCanonicalPathSync(file, { allowUnresolvable: true }));
}

export function sqliteErrorCode(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
    ? error.errcode : undefined;
}

export function isSqliteBusyError(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  return code !== undefined && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

export function acquireAdvisoryLock(file: string, label: string): () => void {
  const info = lstatIfPresentSync(file);
  if (info && (!info.isFile() || info.nlink !== 1 || info.size !== 0)) {
    throw new Error(`Invalid ${label.toLowerCase()} lock: ${file}`);
  }
  const key = resolveLockKey(file);
  if (inProcessLocks.has(key)) {
    throw new DomainError('conflict', `${label} locked: ${file}`);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=250; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    const finalKey = resolveLockKey(file);
    inProcessLocks.add(finalKey);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inProcessLocks.delete(finalKey);
      db.close();
    };
  } catch (error) {
    db.close();
    if (isSqliteBusyError(error)) {
      throw new DomainError('conflict', `${label} locked: ${file}`, { cause: error });
    }
    throw error;
  }
}

export function probeAdvisoryLock(file: string): boolean | undefined {
  const info = lstatIfPresentSync(file);
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1 || info.size !== 0) {
    throw new Error(`Invalid advisory lock: ${file}`);
  }
  if (inProcessLocks.has(resolveLockKey(file))) {
    return true;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=0');
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').all();
    return false;
  } catch (error) {
    if (isSqliteBusyError(error)) return true;
    throw error;
  } finally {
    db.close();
  }
}
