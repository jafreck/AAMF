import { expect, it } from 'vitest';
import { isMigrationPhase, isSessionLiveness, isStageIndex, parseLiveStatus, resolveLiveState, sameLiveState,
  sessionLiveness, type LiveActivity, type LiveStatus } from '../../../src/policy/observations.ts';

function status(activity: LiveActivity = { phase: 'indexing', stage: null }, over: Partial<Omit<LiveStatus, 'phase' | 'stage'>> = {}): LiveStatus {
  return {
    runId: 'run-1',
    session: 'session-1',
    started: 100,
    updated: 120,
    pid: 1234,
    ...over,
    ...activity,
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

it('validates live status payloads as a discriminated activity union', () => {
  expect(isSessionLiveness('running')).toBe(true);
  expect(isSessionLiveness('alive')).toBe(false);
  expect(isMigrationPhase('indexing')).toBe(true);
  expect(isMigrationPhase('executing')).toBe(true);
  expect(isMigrationPhase('bogus')).toBe(false);
  expect(isStageIndex(0)).toBe(true);
  expect(isStageIndex(5)).toBe(true);
  expect(isStageIndex(6)).toBe(false);
  expect(parseLiveStatus(status({ phase: 'executing', stage: 1 }))).toEqual(status({ phase: 'executing', stage: 1 }));
  expect(parseLiveStatus({ ...status(), phase: 'executing', stage: null })).toBeNull();
  expect(parseLiveStatus({ ...status(), phase: 'indexing', stage: 1 })).toBeNull();
  expect(parseLiveStatus({ ...status(), phase: 'executing', stage: 6 })).toBeNull();
  expect(parseLiveStatus(status({ phase: 'indexing', stage: null }, { pid: 0 }))).toBeNull();
  expect(parseLiveStatus({ ...status(), phase: 'bogus' })).toBeNull();
});

it('matches and compares resolved live state consistently', () => {
  const active = status({ phase: 'executing', stage: 2 });
  expect(resolveLiveState({ runId: 'run-1', owner: 'session-1' }, { outcome: null }, { active: true, status: active }))
    .toEqual({ liveness: 'running', live: active });
  expect(resolveLiveState({ runId: 'run-1', owner: 'other' }, { outcome: null }, { active: true, status: active }))
    .toEqual({ liveness: 'running', live: null });
  expect(resolveLiveState({ runId: 'run-1', owner: 'session-1' }, { outcome: null }, { active: false, status: active }))
    .toEqual({ liveness: 'stopped', live: null });
  expect(sameLiveState({ liveness: 'running', phase: 'executing', stage: 2 }, { liveness: 'running', phase: 'executing', stage: 2 })).toBe(true);
  expect(sameLiveState({ liveness: 'running', phase: 'executing', stage: 2 }, { liveness: 'running', phase: 'executing', stage: 3 })).toBe(false);
  expect(sameLiveState({ liveness: undefined, phase: null, stage: null }, {})).toBe(true);
});
