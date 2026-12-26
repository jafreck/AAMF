import { expect, test } from 'vitest';
import { context, ordinals, summarizeSteps } from '../../../src/observability/client/context.ts';
import { flow } from '../../../src/observability/flow.ts';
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
  return { ...project(base), flow: flow({ ...base, packages: base.resolutions }) };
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
    { kind: 'deterministic', label: 'Input composition', note: 'anchor #12' },
    { kind: 'agent', label: 'Attempt 1', note: null },
    { kind: 'agent', label: 'Attempt 2', note: 'retry' },
    { kind: 'deterministic', label: 'Input composition', note: 'anchor #15' },
    { kind: 'deterministic', label: 'Input composition', note: 'retry' },
    { kind: 'agent', label: 'Attempt 3', note: 'new inputs' },
  ]);
  expect(summarizeSteps(ctx, [50, 51, 52, 53, 54, 55])).toMatchObject({
    attempts: 3,
    deterministic: 3,
    retries: 1,
  });
});
