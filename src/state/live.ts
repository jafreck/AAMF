import { lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseLiveStatus, type LiveObservation, type LiveStatus } from '../policy/observations.ts';

export const sessionLockPath = (runDbFile: string) => join(dirname(runDbFile), 'session.lock');
export const liveStatusPath = (runDbFile: string) => join(dirname(runDbFile), 'live.json');

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

function sqliteErrorCode(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
    ? error.errcode : undefined;
}

function warnLive(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  process.emitWarning(`${message}: ${detail}`, { code: 'AAMF_LIVE_STATUS' });
}

export function acquireSessionLock(runDbFile: string): () => void {
  const file = sessionLockPath(runDbFile);
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  if (info && (!info.isFile() || info.nlink !== 1 || info.size !== 0)) {
    throw new Error(`Invalid session lock: ${file}`);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=250; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    return () => {
      db.close();
    };
  } catch (error) {
    db.close();
    throw new Error(`Migration session locked: ${file}`, { cause: error });
  }
}

export function probeSessionLock(runDbFile: string): boolean | undefined {
  const file = sessionLockPath(runDbFile);
  try {
    statSync(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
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

function unlinkIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

export function writeLiveStatus(runDbFile: string, status: LiveStatus): void {
  const target = liveStatusPath(runDbFile);
  const staged = `${target}.${status.pid}.tmp`;
  writeFileSync(staged, JSON.stringify(status), { mode: 0o600 });
  try {
    renameSync(staged, target);
  } catch (error) {
    try {
      unlinkIfExists(staged);
    } catch (cleanupError) {
      warnLive(`Failed to remove staged live status file ${staged}`, cleanupError);
    }
    throw error;
  }
}

export function clearLiveStatus(runDbFile: string, pid?: number): void {
  const target = liveStatusPath(runDbFile);
  unlinkIfExists(target);
  if (pid !== undefined) unlinkIfExists(`${target}.${pid}.tmp`);
}

export function readLiveStatus(
  runDbFile: string,
  expected: { runId: string; owner: string | null },
  active: boolean | undefined,
): LiveStatus | null {
  if (active !== true || expected.owner === null) return null;
  const path = liveStatusPath(runDbFile);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warnLive(`Ignoring malformed live status file ${path}`, error);
    return null;
  }
  const status = parseLiveStatus(parsed);
  if (!status || status.runId !== expected.runId || status.session !== expected.owner) return null;
  return status;
}

export function readLiveObservation(
  runDbFile: string,
  expected: { runId: string; owner: string | null },
): LiveObservation {
  const active = probeSessionLock(runDbFile);
  return { active, status: readLiveStatus(runDbFile, expected, active) };
}
