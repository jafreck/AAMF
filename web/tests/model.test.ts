import { expect, it } from 'vitest';
import { invalidationKey, isUnitJitPending, type RunInvalidation } from '../src/model.ts';

it('invalidates a stable run revision when live detail or the current check changes', () => {
  const live: RunInvalidation = {
    availability: 'ready', runId: 'run-a', revision: 3, liveActive: true,
    livePhase: 'executing', liveDetail: 'verifying beta', liveCheck: null,
  };
  expect(invalidationKey(live)).not.toBe(invalidationKey({ ...live, liveDetail: 'verifying gamma' }));
  const final: RunInvalidation = { ...live, livePhase: 'finalizing', liveDetail: 'Running workspace check', liveCheck: 'test' };
  expect(invalidationKey(final)).not.toBe(invalidationKey({ ...final, liveCheck: 'oracle' }));
});

it('marks only pending units without tasks as awaiting JIT planning', () => {
  expect(isUnitJitPending(false, 'pending')).toBe(true);
  for (const status of ['running', 'paused', 'failed', 'done'] as const) {
    expect(isUnitJitPending(false, status)).toBe(false);
  }
  expect(isUnitJitPending(true, 'pending')).toBe(false);
});
