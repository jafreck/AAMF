import { expect, test } from 'vitest';
import type { Plan } from '../../../src/contracts.ts';
import { flow, usage, type FlowFacts } from '../../../src/observability/flow.ts';
import type { Flow, FlowNode } from '../../../src/observability/model.ts';
import { tone } from '../../../src/observability/scene/format.ts';
import type { StepKind, StepOutcome } from '../../../src/state/execution.ts';
import type {
  CheckpointRecord,
  InvocationRecord,
  PlanRecord,
  StepRecord,
  TaskStateRecord,
  UnitStateRecord,
} from '../../../src/state/read-model.ts';

const owner = 'live';

function step(
  id: number,
  name: string,
  stage: number,
  kind: StepKind,
  outcome: StepOutcome | null,
  over: Partial<StepRecord> = {},
): StepRecord {
  return {
    id,
    generation: 1,
    session: owner,
    stage,
    unitId: null,
    taskId: null,
    kind,
    name,
    attemptNo: 1,
    baseOid: null,
    resultOid: null,
    outcome,
    summary: null,
    error: null,
    startedAt: id * 10,
    endedAt: outcome === null ? null : id * 10 + 5,
    ...over,
  };
}

function inv(id: string, stepId: number, over: Partial<InvocationRecord> = {}): InvocationRecord {
  return {
    id,
    stepId,
    role: 'implementer',
    job: 'task',
    model: 'model-a',
    prefixHash: 'p',
    promptHash: 'h',
    targetTree: null,
    input: null,
    output: null,
    usage: null,
    diagnostics: null,
    metadata: null,
    inputTokens: null,
    outputTokens: null,
    cacheRead: null,
    cacheWrite: null,
    cost: null,
    error: null,
    startedAt: 1,
    endedAt: 2,
    ...over,
  };
}

function cp(id: number, name: string, stage: number, stepId: number | null = null): CheckpointRecord {
  return { id, generation: 1, name, stage, commit: `c-${id}`, tree: `t-${id}`, parent: null, stepId, createdAt: id * 10 };
}

function uState(unitId: string, phase: UnitStateRecord['phase'], over: Partial<UnitStateRecord> = {}): UnitStateRecord {
  return {
    generation: 1, unitId, phase, baseOid: null, currentOid: null, mergedOid: null,
    needsReverify: false, verifyRepairs: 0, parityRounds: 0, updatedAt: 1, ...over,
  };
}

function tState(unitId: string, taskId: string, status: TaskStateRecord['status'], auditFailures = 0): TaskStateRecord {
  return {
    generation: 1, unitId, taskId, status, baseOid: null, resultOid: null, auditFailures, updatedAt: 1,
  };
}

const samplePlan: Plan = {
  architecture: 'modular',
  obligations: [{ id: 'ob1', description: 'parity' }],
  finalization: { tests: ['tests/e2e.test.ts'], documentation: ['README.md'] },
  units: [
    {
      id: 'u',
      root: 'src/u',
      contract: 'u contract',
      dependsOn: [],
      tasks: [
        { id: 'a', description: 'task a', sources: ['a.ts'], paths: ['src/u/a.ts', 'src/u/a.test.ts'], dependsOn: [], obligations: ['ob1'] },
        { id: 'b', description: 'task b', sources: ['b.ts'], paths: ['src/u/b.ts'], dependsOn: ['a'], obligations: [] },
      ],
    },
    {
      id: 'v',
      root: 'src/v',
      contract: 'v contract',
      dependsOn: ['u'],
      tasks: [
        { id: 'c', description: 'task c', sources: ['c.ts'], paths: ['src/v/c.ts'], dependsOn: [], obligations: [] },
      ],
    },
  ],
};

const activePlan: PlanRecord = {
  revision: 1,
  generation: 1,
  planId: 'p',
  parentRevision: null,
  status: 'active',
  plan: samplePlan,
  requirements: [],
  guidance: [],
  reason: null,
  triggerUnit: null,
  createdAt: 1,
};

function facts(over: Partial<FlowFacts> = {}): FlowFacts {
  return {
    generation: 1,
    owner,
    activePlan: null,
    checkpoints: [],
    unitStates: [],
    taskStates: [],
    steps: [],
    invocations: [],
    findings: [],
    outOfScopeEdits: [],
    ...over,
  };
}

function byId(f: Flow) {
  return new Map<string, FlowNode>(f.nodes.map(n => [n.id, n]));
}
const edge = (f: Flow, from: string, to: string) => f.links.some(l => l.from === from && l.to === to);
const group = (f: Flow, id: string) => f.groups.find(g => g.id === id)!;

test('stage 3 shows tasks in dependency order with retries, spillovers and prerequisites', () => {
  const f = flow(facts({
    activePlan,
    checkpoints: [cp(1, 'init', 0), cp(2, 'plan', 1), cp(3, 'skeleton', 2)],
    unitStates: [uState('u', 'tasks'), uState('v', 'pending')],
    taskStates: [tState('u', 'a', 'done', 1), tState('u', 'b', 'running'), tState('v', 'c', 'pending')],
    steps: [
      step(1, 'task:a', 3, 'implement', 'completed', { unitId: 'u', taskId: 'a' }),
      step(2, 'task:a', 3, 'task-repair', 'completed', { unitId: 'u', taskId: 'a' }),
      step(3, 'task:b', 3, 'implement', null, { unitId: 'u', taskId: 'b' }),
      step(4, 'wire:u', 3, 'implement', 'completed', { unitId: 'u', taskId: null }),
    ],
    invocations: [
      inv('i1', 1, { inputTokens: 100, outputTokens: 10, cost: 0.5 }),
      inv('i2', 2, { inputTokens: null, outputTokens: null, cost: null }),
    ],
    findings: [{
      id: 1, generation: 1, unitId: 'u', taskId: 'a', originStepId: 1, code: 'f1', severity: 'major',
      category: 'semantic', repairGroup: 'g1', message: 'bug', paths: ['src/u/a.ts'], obligations: [],
      evidence: null, test: null, status: 'repaired', deferredToStage: null, resolvedStepId: 2, createdAt: 1, updatedAt: 2,
    }],
    outOfScopeEdits: [{
      id: 1, stepId: 1, generation: 1, unitId: 'u', taskId: 'a', path: 'src/index.ts',
      justification: 'export module', auditStatus: 'confirmed', auditNote: null, createdAt: 1,
    }],
  }));
  const nodes = byId(f);
  expect(nodes.get('task:a')).toMatchObject({
    state: 'done', retries: 1, fanout: 1, findings: 1, attempts: [1, 2], label: 'a',
    caption: 'src/u/a.ts +1 · 1 spillover',
  });
  expect(nodes.get('task:a')!.usage).toMatchObject({
    calls: 2, input: { total: 100, samples: 1 }, cost: { total: 0.5, samples: 1 }, cacheRead: { total: null, samples: 0 },
  });
  expect(nodes.get('task:b')!.state).toBe('running');
  expect(nodes.get('verify:u')!.attempts).toContain(4);
  expect(nodes.get('task:c')!.state).toBe('waiting');

  expect(edge(f, 'task:a', 'task:b')).toBe(true);
  expect(edge(f, 'task:b', 'verify:u')).toBe(true);
  expect(edge(f, 'task:a', 'verify:u')).toBe(false);
  expect(edge(f, 'verify:u', 'parity:u')).toBe(true);
  expect(f.deps).toContainEqual({ from: 'unit:u', to: 'unit:v' });
  expect(group(f, 'unit:u')).toMatchObject({ state: 'running', done: 1, total: 4, retries: 1, attempts: [1, 2, 3, 4] });
  expect(f.stages[3]).toMatchObject({ state: 'running', attempts: [1, 2, 3, 4], retries: 1 });
});

test('tone maps active 14-table ledger statuses accurately', () => {
  expect(tone('repaired')).toBe('ok');
  expect(tone('open')).toBe('bad');
  expect(tone('pending')).toBe('run');
  expect(tone('waived')).toBe('warn');
  expect(tone('deferred')).toBe('warn');
});

test('paused or escalated tasks and units surface as interrupted with phase tags', () => {
  const f = flow(facts({
    activePlan,
    checkpoints: [cp(1, 'init', 0), cp(2, 'plan', 1), cp(3, 'skeleton', 2)],
    unitStates: [uState('u', 'paused')],
    taskStates: [tState('u', 'a', 'paused', 3)],
    steps: [step(1, 'task:a', 3, 'task-audit', 'paused', { unitId: 'u', taskId: 'a' })],
  }));
  expect(byId(f).get('task:a')).toMatchObject({ state: 'interrupted', outcome: 'paused' });
  expect(group(f, 'unit:u')).toMatchObject({ state: 'interrupted', caption: '2 tasks · paused' });
});

test('completed unit checkpoint releases downstream units and transitions verify and parity to done', () => {
  const f = flow(facts({
    activePlan,
    checkpoints: [cp(1, 'init', 0), cp(2, 'plan', 1), cp(3, 'skeleton', 2), cp(4, 'unit:u', 3)],
    unitStates: [uState('u', 'done'), uState('v', 'pending')],
    taskStates: [tState('u', 'a', 'done'), tState('u', 'b', 'done')],
  }));
  const nodes = byId(f);
  expect(group(f, 'unit:u').state).toBe('done');
  expect(nodes.get('verify:u')!.state).toBe('done');
  expect(nodes.get('parity:u')!.state).toBe('done');
  expect(nodes.get('task:c')!.state).toBe('ready');
  expect(nodes.get('verify:v')!.state).toBe('waiting');
});

test('stage 4 chains verify and parallel repair steps and finishes at the oracle checkpoint', () => {
  const f = flow(facts({
    activePlan,
    checkpoints: [cp(1, 'init', 0), cp(2, 'plan', 1), cp(3, 'skeleton', 2), cp(4, 'unit:u', 3), cp(5, 'unit:v', 3), cp(6, 'oracle', 4, 13)],
    unitStates: [uState('u', 'done'), uState('v', 'done')],
    steps: [
      step(10, 'oracle', 4, 'verify', 'failed'),
      step(11, 'verify-repair:0', 4, 'verify-repair', 'completed'),
      step(12, 'verify-repair:1', 4, 'verify-repair', 'completed'),
      step(13, 'oracle', 4, 'verify', 'completed'),
    ],
  }));
  const nodes = byId(f);
  expect(nodes.get('check:10')).toMatchObject({ state: 'failed', label: 'verify 1' });
  expect(nodes.get('resolve:11')).toMatchObject({ state: 'done', label: 'repair 1' });
  expect(nodes.get('resolve:12')).toMatchObject({ state: 'done', label: 'repair 2' });
  expect(nodes.get('check:13')).toMatchObject({ state: 'done', label: 'verify 2', acceptance: 6 });
  expect(edge(f, 'check:10', 'resolve:11')).toBe(true);
  expect(edge(f, 'check:10', 'resolve:12')).toBe(true);
  expect(edge(f, 'resolve:11', 'check:13')).toBe(true);
  expect(edge(f, 'resolve:12', 'check:13')).toBe(true);
  expect(group(f, 'stage:4')).toMatchObject({ state: 'done', attempts: [10, 11, 12, 13] });
  expect(f.deps).toContainEqual({ from: 'stage:4', to: 'stage:5' });
});

test('stage 5 links parity through e2e tests, docs, and final verification', () => {
  const f = flow(facts({
    activePlan,
    checkpoints: [
      cp(1, 'init', 0), cp(2, 'plan', 1), cp(3, 'skeleton', 2),
      cp(4, 'unit:u', 3), cp(5, 'unit:v', 3), cp(6, 'oracle', 4), cp(7, 'verified', 5),
    ],
    unitStates: [uState('u', 'done'), uState('v', 'done')],
    steps: [
      step(20, 'workspace-parity', 5, 'parity-audit', 'completed'),
      step(21, 'final:test', 5, 'finalize-test', null),
    ],
  }));
  const nodes = byId(f);
  expect(nodes.get('verified')!.state).toBe('done');
  expect(nodes.get('final:test')!.state).toBe('running');
  expect(nodes.get('final:docs')!.state).toBe('waiting');
  expect(nodes.get('final')!.state).toBe('waiting');
  expect(edge(f, 'verified', 'final:test')).toBe(true);
  expect(edge(f, 'final:test', 'final:docs')).toBe(true);
  expect(edge(f, 'final:docs', 'final')).toBe(true);
  expect(group(f, 'stage:5').state).toBe('running');
});

test('before a plan is active the setup chain shows stages 0 to 2', () => {
  const f = flow(facts({
    checkpoints: [cp(1, 'init', 0, 1)],
    steps: [step(1, 'init', 0, 'init', 'completed'), step(2, 'plan', 1, 'plan', null)],
  }));
  expect(f.groups.map(g => g.id)).toEqual(['setup']);
  expect(group(f, 'setup')).toMatchObject({ kind: 'setup', state: 'running', done: 1, total: 3, attempts: [1, 2] });
  expect(f.nodes.map(n => [n.id, n.kind, n.state])).toEqual([['init', 'source', 'done'], ['plan', 'proposal', 'running'], ['skeleton', 'scaffold', 'waiting']]);
  expect(f.links).toEqual([{ from: 'init', to: 'plan' }, { from: 'plan', to: 'skeleton' }]);
  expect(f.stages.map(s => s.state)).toEqual(['done', 'running', 'waiting', 'waiting', 'waiting', 'waiting']);
});

test('usage keeps partial measurements distinct from zero', () => {
  const total = usage([
    { input: 5, output: null, cacheRead: null, cacheWrite: null, cost: 0 },
    { input: 7, output: null, cacheRead: null, cacheWrite: null, cost: null },
  ]);
  expect(total).toMatchObject({ calls: 2, input: { total: 12, samples: 2 }, output: { total: null, samples: 0 }, cost: { total: 0, samples: 1 } });
});
