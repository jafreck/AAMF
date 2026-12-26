import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { acquireAdvisoryLock } from '../../../src/advisory-lock.ts';
import { clearLiveStatus, liveStatusPath, openLiveSession, probeSessionLock, readLiveObservation, writeLiveStatus } from '../../../src/state/live.ts';
import type { LiveActivity, LiveStatus } from '../../../src/policy/observations.ts';

function withTempDir(cleanup: (fn: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'aamf-live-'));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'run.db');
}

function status(activity: LiveActivity = { phase: 'indexing', stage: null }): LiveStatus {
  return {
    runId: 'run-1',
    session: 'session-1',
    started: 100,
    updated: 120,
    pid: 1234,
    ...activity,
  };
}

it('probes session.lock non-blockingly and ignores run.lock and stale live.json after release', ({ onTestFinished }) => {
  const runDb = withTempDir(onTestFinished);
  expect(probeSessionLock(runDb)).toBeUndefined();
  expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: undefined, status: null });

  const runLockDb = new DatabaseSync(join(runDb, '..', 'run.lock'));
  try {
    runLockDb.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    writeLiveStatus(runDb, status({ phase: 'executing', stage: 1 }));
    expect(probeSessionLock(runDb)).toBeUndefined();
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: undefined, status: null });
  } finally {
    runLockDb.close();
  }

  const release = acquireAdvisoryLock(join(dirname(runDb), 'session.lock'), 'Migration session');
  const session = openLiveSession(runDb, { runId: 'run-1', session: 'session-1', started: 100, pid: 1234 });
  try {
    expect(probeSessionLock(runDb)).toBe(true);
    session.report({ phase: 'executing', stage: 1 });
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toMatchObject({
      active: true,
      status: { runId: 'run-1', session: 'session-1', phase: 'executing', stage: 1, started: 100, pid: 1234 },
    });
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'other-session' })).toEqual({
      active: true,
      status: null,
    });
    expect(readLiveObservation(runDb, { runId: 'other-run', owner: 'session-1' })).toEqual({
      active: true,
      status: null,
    });
    expect(() => acquireAdvisoryLock(join(dirname(runDb), 'session.lock'), 'Migration session')).toThrow(/Migration session locked/);
  } finally {
    session.close();
    release();
  }

  expect(probeSessionLock(runDb)).toBe(false);
  expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: false, status: null });

  clearLiveStatus(runDb, 1234);
  clearLiveStatus(runDb, 1234);
});

it('warns and returns null status for malformed live.json payloads while keeping lock liveness intact', ({ onTestFinished }) => {
  const runDb = withTempDir(onTestFinished);
  const release = acquireAdvisoryLock(join(dirname(runDb), 'session.lock'), 'Migration session');
  const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  try {
    writeFileSync(liveStatusPath(runDb), '{not json');
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: true, status: null });
    expect(warn).toHaveBeenCalledOnce();
    writeFileSync(liveStatusPath(runDb), JSON.stringify({ runId: 'run-1', session: 'session-1', phase: 'bogus', stage: null, started: 1, updated: 2, pid: 1 }));
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: true, status: null });
  } finally {
    warn.mockRestore();
    release();
  }
});
