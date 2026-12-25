import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireAdvisoryLock, probeAdvisoryLock } from '../advisory-lock.ts';
import { matchingLiveStatus, parseLiveStatus, type LiveActivity, type LiveObservation, type LiveStatus } from '../policy/observations.ts';

export const sessionLockPath = (runDbFile: string) => join(dirname(runDbFile), 'session.lock');
export const liveStatusPath = (runDbFile: string) => join(dirname(runDbFile), 'live.json');

export interface LiveSession {
  report(activity: LiveActivity): void;
  close(): void;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

function warnLive(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  process.emitWarning(`${message}: ${detail}`, { code: 'AAMF_LIVE_STATUS' });
}

function unlinkIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

export function acquireSessionLock(runDbFile: string): () => void {
  return acquireAdvisoryLock(sessionLockPath(runDbFile), 'Migration session');
}

export function probeSessionLock(runDbFile: string): boolean | undefined {
  return probeAdvisoryLock(sessionLockPath(runDbFile));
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

export function openLiveSession(
  runDbFile: string,
  identity: { runId: string; session: string; started?: number; pid?: number },
): LiveSession {
  const release = acquireSessionLock(runDbFile);
  const started = identity.started ?? Date.now();
  const pid = identity.pid ?? process.pid;
  return {
    report(activity) {
      try {
        writeLiveStatus(runDbFile, {
          ...activity,
          runId: identity.runId,
          session: identity.session,
          started,
          updated: Date.now(),
          pid,
        });
      } catch (error) {
        warnLive(`Failed to update live status (${activity.phase})`, error);
      }
    },
    close() {
      try {
        clearLiveStatus(runDbFile, pid);
      } catch (error) {
        warnLive('Failed to clear live status', error);
      } finally {
        release();
      }
    },
  };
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
  return matchingLiveStatus(expected, parseLiveStatus(parsed));
}

export function readLiveObservation(
  runDbFile: string,
  expected: { runId: string; owner: string | null },
): LiveObservation {
  const active = probeSessionLock(runDbFile);
  return { active, status: readLiveStatus(runDbFile, expected, active) };
}
