import { expect, test } from 'vitest';
import { context, gateStatus, ordinals, summarizeSteps } from '../../../src/observability/client/context.ts';
import { project } from '../../../src/observability/projection.ts';
import { classifyStep, parseInputComposition } from '../../../src/policy/observations.ts';
import type { DashboardFacts } from '../../../src/state/read-model.ts';

function snapshot(over: Partial<DashboardFacts>) {
  const attempts = over.attempts ?? [];
  const zero = { total: null, samples: 0 };
  const emptyUsage = { calls: 0, input: zero, output: zero, cacheRead: zero, cacheWrite: zero, cost: zero };
  const base: DashboardFacts = {
    id: 'run',
    generation: 1,
    revision: 1,
    owner: 'live',
    sessions: [{ id: 'live', started: 1, ended: null, outcome: null, interruptedAt: null, hasError: 0 }],
    attempts,
    invocations: [],
    assignments: [],
    gates: [],
    findings: [],
    manifest: [],
    decisions: [],
    rounds: [],
    shards: [],
    reviews: [],
    failures: [],
    resolutions: [],
    admissions: [],
    limits: [],
    plan: null,
    head: null,
    tips: [],
    plans: [],
    sources: [],
    work: [],
    dependencies: [],
    compositions: [],
    objects: [],
    verifications: [],
    repairs: [],
    packages: [],
    confirmations: [],
    effects: [],
    obligations: [],
    witnesses: [],
    boundaries: [],
    members: [],
    invalidations: [],
    retained: [],
    retainedTasks: [],
    exports: [],
    settlements: [],
    marker: { runId: 'run', revision: 1 },
    assurance: [],
    convergence: [],
    usage: emptyUsage,
    liveUsage: emptyUsage,
    simulatedCalls: 0,
    unknownCostInvocations: [],
    bySession: [],
    byRole: [],
    byModel: [],
    byObservedModel: [],
    coverage: { complete: 0, partial: 0, estimated: 0, unknown: 0, unreported: 0 },
    ...over,
  };
  return project(base);
}

const attempt = (id: number, name: string, work: string, outcome: string | null) => ({
  id, name, stage: 3, generation: 1, stream: 'private:unit:u', session: 'live',
  started: id * 1000, ended: outcome === null ? null : id * 1000 + 300, outcome, work,
  authored: null, candidate: null, wired: null,
});

test('parseInputComposition extracts task and anchor id including task ids with colons', () => {
  expect(parseInputComposition('inputs:cfg-dynamic-service:12')).toEqual({ task: 'cfg-dynamic-service', anchor: '12' });
  expect(parseInputComposition('inputs:unit:sub:42')).toEqual({ task: 'unit:sub', anchor: '42' });
  expect(parseInputComposition('task:cfg-dynamic-service')).toBeNull();
});

test('classifyStep distinguishes deterministic steps from agent invocations without flipping running tasks', () => {
  expect(classifyStep({ name: 'inputs:svc:12', outcome: 'accepted' }, false)).toEqual({
    kind: 'deterministic', label: 'Input composition', detail: 'anchor #12',
  });
  expect(classifyStep({ name: 'inputs:svc:12', outcome: 'failed' }, true)).toEqual({
    kind: 'agent', label: 'Attempt', detail: 'input composition · anchor #12',
  });
  expect(classifyStep({ name: 'task:svc', outcome: null }, false)).toEqual({
    kind: 'agent', label: 'Attempt', detail: null,
  });
  expect(classifyStep({ name: 'task:svc', outcome: 'accepted' }, true)).toEqual({
    kind: 'agent', label: 'Attempt', detail: null,
  });
  expect(classifyStep({ name: 'task:svc', outcome: 'accepted' }, false)).toEqual({
    kind: 'deterministic', label: 'Retained replay', detail: null,
  });
  expect(classifyStep({ name: 'publish:u', outcome: 'accepted' }, false)).toEqual({
    kind: 'deterministic', label: 'Publish', detail: null,
  });
  expect(classifyStep({ name: 'integrate:u', outcome: 'accepted' }, false)).toEqual({
    kind: 'deterministic', label: 'Integrate', detail: null,
  });
  expect(classifyStep({ name: 'integrate:u', outcome: 'accepted' }, true)).toEqual({
    kind: 'agent', label: 'Attempt', detail: null,
  });
});

test('ordinals and summarizeSteps do not number or count deterministic inputs steps as Attempt 1 or retries', () => {
  const ctx = context(snapshot({
    attempts: [
      attempt(50, 'inputs:cfg-dynamic-service:12', 'w-in-12', 'accepted'),
      attempt(51, 'task:cfg-dynamic-service', 'w-task-1', 'failed'),
      attempt(52, 'task:cfg-dynamic-service', 'w-task-1', 'failed'),
      attempt(53, 'inputs:cfg-dynamic-service:15', 'w-in-15', 'accepted'),
      attempt(54, 'inputs:cfg-dynamic-service:15', 'w-in-15', 'accepted'),
      attempt(55, 'task:cfg-dynamic-service', 'w-task-2', null),
    ],
    assignments: [
      { id: 1, attempt: 51, role: 'implementer', target: 't1', status: 'fail' },
      { id: 2, attempt: 52, role: 'implementer', target: 't1', status: 'fail' },
    ],
  }), true);
  expect(ordinals(ctx, [50, 51, 52, 53, 54, 55])).toEqual([
    { kind: 'deterministic', label: 'Input composition', note: 'anchor #12', retry: false },
    { kind: 'agent', label: 'Attempt 1', note: null, retry: false },
    { kind: 'agent', label: 'Attempt 2', note: 'retry', retry: true },
    { kind: 'deterministic', label: 'Input composition', note: 'anchor #15', retry: false },
    { kind: 'deterministic', label: 'Input composition', note: 'retry', retry: true },
    { kind: 'agent', label: 'Attempt 3', note: 'new inputs', retry: false },
  ]);
  expect(summarizeSteps(ctx, [50, 51, 52, 53, 54, 55])).toMatchObject({
    attempts: 3,
    deterministic: 3,
    retries: 1,
  });
});

test('ordinals and summarizeSteps keep deterministic and agent work sets isolated across unrelated items', () => {
  const ctx = context(snapshot({
    attempts: [
      attempt(1, 'task:a', 'w-a', 'accepted'),
      attempt(2, 'integrate:u', 'w-int', 'failed'),
      attempt(3, 'integrate:u', 'w-int', 'accepted'),
      attempt(4, 'inputs:b:7', 'w-in', 'failed'),
      attempt(5, 'inputs:b:7', 'w-in', 'accepted'),
    ],
    assignments: [
      { id: 1, attempt: 1, role: 'implementer', target: 't1', status: 'pass' },
      { id: 2, attempt: 3, role: 'resolver', target: 't2', status: 'pass' },
      { id: 3, attempt: 4, role: 'resolver', target: 't3', status: 'fail' },
      { id: 4, attempt: 5, role: 'resolver', target: 't3', status: 'pass' },
    ],
  }), true);
  expect(ordinals(ctx, [2, 3])).toEqual([
    { kind: 'deterministic', label: 'Integrate', note: null, retry: false },
    { kind: 'agent', label: 'Attempt 1', note: null, retry: false },
  ]);
  expect(ordinals(ctx, [1, 2, 3])).toEqual([
    { kind: 'agent', label: 'Attempt 1', note: null, retry: false },
    { kind: 'deterministic', label: 'Integrate', note: null, retry: false },
    { kind: 'agent', label: 'Attempt 2', note: 'new inputs', retry: false },
  ]);
  expect(summarizeSteps(ctx, [1, 2, 3]).retries).toBe(0);
  expect(ordinals(ctx, [4, 5])).toEqual([
    { kind: 'agent', label: 'Attempt 1', note: 'input composition · anchor #7', retry: false },
    { kind: 'agent', label: 'Attempt 2', note: 'retry', retry: true },
  ]);
  expect(summarizeSteps(ctx, [4, 5])).toMatchObject({ attempts: 2, deterministic: 0, retries: 1 });
  expect(gateStatus({ passed: false, skipped: true })).toEqual({ label: 'skipped', tone: 'neutral' });
  expect(gateStatus({ passed: true, skipped: true })).toEqual({ label: 'skipped', tone: 'neutral' });
  expect(gateStatus({ passed: true, skipped: false })).toEqual({ label: 'pass', tone: 'ok' });
  expect(gateStatus({ passed: false, skipped: false })).toEqual({ label: 'fail', tone: 'bad' });
});
