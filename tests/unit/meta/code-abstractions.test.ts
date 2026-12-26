import { expect, it } from 'vitest';
import { registeredJob } from '../../../src/agents/role-context.ts';
import { validateJobDispatch } from '../../../src/policy/agent-jobs.ts';
import { sessionLiveness } from '../../../src/policy/observations.ts';

it('binds jobs to roles, stages and effective capabilities', () => {
  expect(registeredJob('auditor', 'task').role).toBe('auditor');
  expect(registeredJob('auditor', 'parity').stages).toEqual([3, 5]);
  expect(registeredJob('implementer', 'task').tools).toBe('edit');
  expect(registeredJob('resolver', 'parity').tools).toBe('edit');
  expect(registeredJob('resolver', 'verify').tools).toBe('shell');
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib'], ['lib'], ['shell']))
    .toThrow(/Unauthorized/);
  expect(() => validateJobDispatch('parity', 'resolver', 3, ['lib'], ['lib'], ['shell']))
    .toThrow(/Unauthorized/);
  expect(() => validateJobDispatch('task', 'implementer', 4, ['lib'], ['lib'], ['write'])).toThrow(/stage 4/);
  expect(() => validateJobDispatch('test', 'finalizer', 5, ['app.test.js'], ['app.test.js'], ['delegate']))
    .toThrow(/Unauthorized/);
});

it('rejects paths outside the declared grant without rejecting contained paths', () => {
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib/a.ts', 'lib/nested/b.ts'], ['lib'], ['read', 'write']))
    .not.toThrow();
  expect(() => validateJobDispatch('task', 'implementer', 3, ['library/a.ts'], ['lib'], ['write'])).toThrow(/ownership/);
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib/../private.ts'], ['lib'], ['write'])).toThrow(/noncanonical/);
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib'], ['.'], ['write'])).toThrow(/scoped ownership/);
  expect(() => validateJobDispatch('verify', 'resolver', 4, ['any/path'], ['.'], ['shell'])).not.toThrow();
});

it('does not infer process liveness from a started session', () => {
  expect(sessionLiveness(undefined)).toBeUndefined();
  expect(sessionLiveness({ outcome: null })).toBe('unknown');
  expect(sessionLiveness({ outcome: 'interrupted' })).toBe('stopped');
  expect(sessionLiveness({ outcome: 'completed' })).toBe('stopped');
});
