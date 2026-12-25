import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseLiveStatus, type LiveObservation, type LiveStatus } from '../policy/observations.ts';

export const runLockPath = (runDbFile: string) => join(dirname(runDbFile), 'run.lock');
export const liveStatusPath = (runDbFile: string) => join(dirname(runDbFile), 'live.json');

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

function sqliteErrorCode(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
    ? error.errcode : undefined;
}

export function probeRunLock(runDbFile: string): boolean | undefined {
  const file = runLockPath(runDbFile);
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

export function writeLiveStatus(runDbFile: string, status: LiveStatus): void {
  const target = liveStatusPath(runDbFile);
  const staged = `${target}.${status.pid}.tmp`;
  writeFileSync(staged, JSON.stringify(status), { mode: 0o600 });
  renameSync(staged, target);
}

export function clearLiveStatus(runDbFile: string): void {
  try {
    unlinkSync(liveStatusPath(runDbFile));
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

export function readLiveStatus(
  runDbFile: string,
  expected: { runId: string; owner: string | null },
  active: boolean | undefined,
): LiveStatus | null {
  if (active !== true || expected.owner === null) return null;
  let raw: string;
  try {
    raw = readFileSync(liveStatusPath(runDbFile), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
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
  const active = probeRunLock(runDbFile);
  return { active, status: readLiveStatus(runDbFile, expected, active) };
}
