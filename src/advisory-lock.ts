import { lstatSync, realpathSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DomainError } from './contracts.ts';
import { errorCode, normalizeComparablePath } from './platform.ts';

const inProcessLocks = new Set<string>();

const IGNORED_PATH_ERROR_CODES = new Set(['ENOENT', 'ELOOP', 'ENOTDIR']);

function isIgnoredPathError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && IGNORED_PATH_ERROR_CODES.has(code);
}

function resolveLockKey(file: string): string {
  const target = resolve(file);
  try {
    return normalizeComparablePath(realpathSync(target));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      try {
        return normalizeComparablePath(resolve(realpathSync(dirname(target)), basename(target)));
      } catch (parentError) {
        if (isIgnoredPathError(parentError)) return normalizeComparablePath(target);
        throw parentError;
      }
    }
    if (isIgnoredPathError(error)) return normalizeComparablePath(target);
    throw error;
  }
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
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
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
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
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
