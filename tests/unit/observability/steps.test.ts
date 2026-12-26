import { expect, test } from 'vitest';
import { context, gateStatus, ordinals, summarizeSteps } from '../../../src/observability/client/context.ts';
import { project } from '../../../src/observability/projection.ts';
import { classifyStep, parseInputComposition } from '../../../src/policy/observations.ts';
import type { StepKind, StepOutcome } from '../../../src/state/execution.ts';
import type { DashboardFacts, StepRecord } from '../../../src/state/read-model.ts';

function snapshot(over: Partial<DashboardFacts>) {
  const zero = { total: null, samples: 0 };
  const emptyUsage = { calls: 0, input: zero, output: zero, cacheRead: zero, cacheWrite: zero, cost: zero };
  const base: DashboardFacts = {
    marker: { runId: 'run', revision: 1 },
    id: 'run',
    generation: 1,
    revision: 1,
    owner: 'live',
    profile: 'default',
    planning: 'default',
    head: null,
    source: null,
    activePlan: null,
    plans: [],
    sessions: [{
      id: 'live', started: 1, ended: null, outcome: null, error: null, interruptedAt: null,
      settings: {}, profile: 'default', planning: 'default', retryTarget: null, retryModel: null, retryGuidance: [],
    }],
    checkpoints: [],
    allCheckpoints: [],
    unitStates: [],
    taskStates: [],
    steps: [],
    invocations: [],
    outOfScopeEdits: [],
    gateRuns: [],
    findings: [],
    exports: [],
    usage: emptyUsage,
    liveUsage: emptyUsage,
    simulatedCalls: 0,
    bySession: [],
    byRole: [],
    byModel: [],
    coverage: { complete: 0, partial: 0, estimated: 0, unknown: 0, unreported: 0 },
    ...over,
  };
  return project(base);
}

const step = (id: number, name: string, kind: StepKind, outcome: StepOutcome | null): StepRecord => ({
  id,
  generation: 1,
  session: 'live',
  stage: 3,
  unitId: 'u',
  taskId: name.startsWith('task:') ? name.slice(5) : null,
  kind,
  name,
  attemptNo: 1,
  baseOid: null,
  resultOid: null,
  outcome,
  summary: null,
  error: null,
  startedAt: id * 1000,
  endedAt: outcome === null ? null : id * 1000 + 300,
});

test('parseInputComposition extracts task and anchor id including task ids with colons', () => {
  expect(parseInputComposition('inputs:cfg-dynamic-service:12')).toEqual({ task: 'cfg-dynamic-service', anchor: '12' });
  expect(parseInputComposition('inputs:unit:sub:42')).toEqual({ task: 'unit:sub', anchor: '42' });
  expect(parseInputComposition('task:cfg-dynamic-service')).toBeNull();
});

test('classifyStep distinguishes deterministic steps from agent invocations', () => {
  expect(classifyStep({ name: 'init', kind: 'init', outcome: 'completed' }, false)).toEqual({
    kind: 'deterministic', label: 'Source index', detail: null,
  });
  expect(classifyStep({ name: 'merge:u', kind: 'merge', outcome: 'completed' }, false)).toEqual({
    kind: 'deterministic', label: 'Merge', detail: null,
  });
  expect(classifyStep({ name: 'verify:u', kind: 'verify', outcome: 'completed' }, false)).toEqual({
    kind: 'deterministic', label: 'Verify', detail: null,
  });
  expect(classifyStep({ name: 'task:svc', kind: 'implement', outcome: 'completed' }, true)).toEqual({
    kind: 'agent', label: 'Attempt', detail: null,
  });
  expect(classifyStep({ name: 'task:svc', kind: 'implement', outcome: null }, false)).toEqual({
    kind: 'agent', label: 'Attempt', detail: null,
  });
});

test('ordinals and summarizeSteps count deterministic steps, agent steps, and repairs cleanly', () => {
  const ctx = context(snapshot({
    steps: [
      step(50, 'task:svc', 'implement', 'completed'),
      step(51, 'task:svc', 'task-audit', 'failed'),
      step(52, 'task:svc', 'task-repair', 'completed'),
      step(53, 'verify:u', 'verify', 'completed'),
      step(54, 'merge:u', 'merge', 'completed'),
    ],
    invocations: [
      {
        id: 'i1', stepId: 50, role: 'implementer', job: 'task', model: 'm', prefixHash: 'p', promptHash: 'h',
        targetTree: null, input: null, output: null, usage: null, diagnostics: null, metadata: null,
        inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null, cost: null, error: null,
        startedAt: 50_000, endedAt: 50_200,
      },
      {
        id: 'i2', stepId: 51, role: 'auditor', job: 'task', model: 'm', prefixHash: 'p', promptHash: 'h',
        targetTree: null, input: null, output: null, usage: null, diagnostics: null, metadata: null,
        inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null, cost: null, error: null,
        startedAt: 51_000, endedAt: 51_200,
      },
      {
        id: 'i3', stepId: 52, role: 'implementer', job: 'task', model: 'm', prefixHash: 'p', promptHash: 'h',
        targetTree: null, input: null, output: null, usage: null, diagnostics: null, metadata: null,
        inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null, cost: null, error: null,
        startedAt: 52_000, endedAt: 52_200,
      },
    ],
  }), true);
  expect(ordinals(ctx, [50, 51, 52, 53, 54])).toEqual([
    { kind: 'agent', label: 'Attempt 1', note: 'implement', retry: false },
    { kind: 'agent', label: 'Attempt 2', note: 'task-audit', retry: false },
    { kind: 'agent', label: 'Attempt 3', note: 'task-repair', retry: true },
    { kind: 'deterministic', label: 'Verify', note: null, retry: false },
    { kind: 'deterministic', label: 'Merge', note: null, retry: false },
  ]);
  expect(summarizeSteps(ctx, [50, 51, 52, 53, 54])).toMatchObject({
    attempts: 3,
    deterministic: 2,
    retries: 1,
  });
  expect(gateStatus({ passed: false, skipped: true })).toEqual({ label: 'skipped', tone: 'neutral' });
  expect(gateStatus({ passed: true, skipped: false })).toEqual({ label: 'pass', tone: 'ok' });
  expect(gateStatus({ passed: false, skipped: false, severity: 'advisory' })).toEqual({ label: 'advisory', tone: 'warn' });
  expect(gateStatus({ passed: false, skipped: false, severity: 'hard' })).toEqual({ label: 'fail', tone: 'bad' });
});
