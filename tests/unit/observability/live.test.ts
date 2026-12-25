import { expect, it } from 'vitest';
import { isMigrationPhase, isSessionLiveness, parseLiveStatus, sessionLiveness, type LiveStatus } from '../../../src/policy/observations.ts';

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

it('validates live status payloads and liveness/phase enums strictly', () => {
  expect(isSessionLiveness('running')).toBe(true);
  expect(isSessionLiveness('alive')).toBe(false);
  expect(isMigrationPhase('indexing')).toBe(true);
  expect(isMigrationPhase('bogus')).toBe(false);
  expect(parseLiveStatus(status({ phase: 'executing', stage: 1 }))).toEqual(status({ phase: 'executing', stage: 1 }));
  expect(parseLiveStatus(status({ stage: 6 }))).toBeNull();
  expect(parseLiveStatus(status({ pid: 0 }))).toBeNull();
  expect(parseLiveStatus({ ...status(), phase: 'bogus' })).toBeNull();
});
