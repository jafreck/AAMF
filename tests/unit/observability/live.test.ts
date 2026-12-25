import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { sessionLiveness, type LiveStatus } from '../../../src/policy/observations.ts';
import { clearLiveStatus, liveStatusPath, probeRunLock, readLiveObservation, runLockPath, writeLiveStatus } from '../../../src/state/live.ts';

function withTempDir(cleanup: (fn: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'aamf-live-'));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'run.db');
}

function status(over: Partial<LiveStatus> = {}): LiveStatus {
  return {
    runId: 'run-1',
    session: 'session-1',
    phase: 'indexing',
    stage: null,
    started: 100,
    updated: 120,
    pid: 1234,
    ...over,
  };
}

it('derives session liveness from an explicit active lock observation without guessing when absent', () => {
  expect(sessionLiveness(undefined, true)).toBeUndefined();
  expect(sessionLiveness({ outcome: null }, undefined)).toBe('unknown');
  expect(sessionLiveness({ outcome: null }, true)).toBe('running');
  expect(sessionLiveness({ outcome: null }, false)).toBe('stopped');
  expect(sessionLiveness({ outcome: 'completed' }, true)).toBe('stopped');
  expect(sessionLiveness({ outcome: 'interrupted' }, true)).toBe('stopped');
});

it('probes run.lock non-blockingly and ignores stale live.json after lock release', ({ onTestFinished }) => {
  const runDb = withTempDir(onTestFinished);
  expect(probeRunLock(runDb)).toBeUndefined();
  expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: undefined, status: null });

  const lockDb = new DatabaseSync(runLockPath(runDb));
  try {
    lockDb.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    expect(probeRunLock(runDb)).toBe(true);
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: true, status: null });

    writeLiveStatus(runDb, status({ phase: 'executing', stage: 1 }));
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({
      active: true,
      status: status({ phase: 'executing', stage: 1 }),
    });
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'other-session' })).toEqual({
      active: true,
      status: null,
    });
    expect(readLiveObservation(runDb, { runId: 'other-run', owner: 'session-1' })).toEqual({
      active: true,
      status: null,
    });

    lockDb.exec('COMMIT');
    expect(probeRunLock(runDb)).toBe(false);
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: false, status: null });
  } finally {
    lockDb.close();
  }

  clearLiveStatus(runDb);
  clearLiveStatus(runDb);
});

it('returns null status for malformed live.json payloads while keeping lock liveness intact', ({ onTestFinished }) => {
  const runDb = withTempDir(onTestFinished);
  const lockDb = new DatabaseSync(runLockPath(runDb));
  try {
    lockDb.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    writeFileSync(liveStatusPath(runDb), '{not json');
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: true, status: null });
    writeFileSync(liveStatusPath(runDb), JSON.stringify({ runId: 'run-1', session: 'session-1', phase: 'bogus', stage: null, started: 1, updated: 2, pid: 1 }));
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: true, status: null });
    writeFileSync(liveStatusPath(runDb), JSON.stringify(status({ stage: 9 })));
    expect(readLiveObservation(runDb, { runId: 'run-1', owner: 'session-1' })).toEqual({ active: true, status: null });
  } finally {
    lockDb.close();
  }
});
