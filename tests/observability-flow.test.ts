import { expect, test } from 'vitest';
import { flow, usage, type Attempt, type FlowFacts } from '../src/observability/flow.ts';
import type { Flow, FlowNode } from '../src/observability/model.ts';

const owner = 'live';

function attempt(id: number, name: string, stage: number, outcome: string | null, over: Partial<Attempt> = {}): Attempt {
  return { id, name, stage, generation: 1, stream: 'head', session: owner, started: id * 10, ended: outcome === null ? null : id * 10 + 5, outcome, ...over };
}

function facts(over: Partial<FlowFacts> = {}): FlowFacts {
  return {
    generation: 1, owner, plan: null, attempts: [], invocations: [], decisions: [], findings: [], manifest: [],
    rounds: [], shards: [], reviews: [], failures: [], packages: [], admissions: [], limits: [], ...over,
  };
}

const plan = {
  id: 'p',
  units: [
    { id: 'u', dependsOn: [], mode: 'wide', root: 'src/u', spine: [], tasks: [
      { id: 'a', dependsOn: [], paths: ['src/u/a.ts', 'src/u/a.test.ts'] },
      { id: 'b', dependsOn: ['a'], paths: ['src/u/b.ts'] },
    ] },
    { id: 'v', dependsOn: ['u'], mode: 'serial', root: 'src/v', spine: ['src/v/index.ts'], tasks: [{ id: 'c', dependsOn: [], paths: ['src/v/c.ts'] }] },
  ],
};
const accepted = (id: number, name: string) => ({ id, name, applicable: 1, plan: 'p' });

function byId(f: Flow) {
  return new Map<string, FlowNode>(f.nodes.map(n => [n.id, n]));
}
const edge = (f: Flow, from: string, to: string) => f.links.some(l => l.from === from && l.to === to);

test('stage 3 shows tasks in dependency order with retries, repair fan-out and prerequisites', () => {
  const f = flow(facts({
    plan,
    attempts: [attempt(1, 'task:a', 3, 'failed'), attempt(2, 'task:a', 3, 'accepted'), attempt(3, 'task:b', 3, null)],
    decisions: [accepted(1, 'task:a')],
    manifest: [{ attempt: 1 }, { attempt: 1 }],
    findings: [{ attempt: 1 }],
    invocations: [
      { attempt: 1, input: 100, output: 10, cacheRead: null, cacheWrite: null, cost: 0.5 },
      { attempt: 2, input: null, output: null, cacheRead: null, cacheWrite: null, cost: null },
    ],
  }));
  const nodes = byId(f);
  expect(nodes.get('task:a')).toMatchObject({ state: 'done', retries: 1, fanout: 2, findings: 1, attempts: [1, 2], label: 'a', caption: 'src/u/a.ts +1' });
  expect(nodes.get('task:a')!.usage).toMatchObject({ calls: 2, input: { total: 100, samples: 1 }, cost: { total: 0.5, samples: 1 }, cacheRead: { total: null, samples: 0 } });
  expect(nodes.get('task:b')!.state).toBe('running');
  expect(nodes.get('integrate:u')!.state).toBe('waiting');
  expect(nodes.get('spine:v')).toMatchObject({ kind: 'spine', state: 'waiting' });
  expect(nodes.get('task:c')!.state).toBe('waiting');

  expect(edge(f, 'task:a', 'task:b')).toBe(true);
  expect(edge(f, 'task:b', 'integrate:u')).toBe(true);
  expect(edge(f, 'task:a', 'integrate:u')).toBe(false);
  expect(edge(f, 'integrate:u', 'publish:u')).toBe(true);
  expect(edge(f, 'spine:v', 'task:c')).toBe(true);
  expect(f.deps).toContainEqual({ from: 'unit:u', to: 'unit:v' });
  expect(f.groups.find(g => g.id === 'unit:u')).toMatchObject({ state: 'running', done: 1, total: 4, retries: 1 });
  expect(f.stages[3]).toMatchObject({ state: 'running', attempts: 3, retries: 1 });
});

test('an open attempt of a dead session is interrupted, and a published unit releases its dependents', () => {
  const dead = flow(facts({ plan, attempts: [attempt(1, 'task:a', 3, null, { session: 'dead' })] }));
  expect(byId(dead).get('task:a')!.state).toBe('interrupted');
  expect(dead.groups.find(g => g.id === 'unit:u')!.state).toBe('interrupted');

  const released = flow(facts({ plan, decisions: [accepted(2, 'publish:u'), accepted(3, 'spine:v')] }));
  const nodes = byId(released);
  expect(released.groups.find(g => g.id === 'unit:u')!.state).toBe('done');
  expect(nodes.get('task:c')!.state).toBe('ready');
  expect(nodes.get('integrate:v')!.state).toBe('waiting');
});

test('stage 4 chains each failing check through its repair packages to the next check', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(10, 'oracle', 4, 'failed'), attempt(11, 'resolver:1:0', 4, 'resolved'), attempt(12, 'resolver:1:1', 4, 'resolved'),
      attempt(13, 'progress:1:1', 4, 'failed'), attempt(14, 'oracle', 4, 'accepted'),
    ],
    rounds: [{ id: 1, generation: 1, boundary: 'oracle', pass: 10, kind: null }],
    failures: [{ round: 1, conclusion: 'repairing' }],
    packages: [{ round: 1, ordinal: 0, outcome: 'edited' }, { round: 1, ordinal: 1, outcome: 'no-edit' }],
    admissions: [{ attempt: 13, admitted: 0 }],
    decisions: [{ id: 5, name: 'oracle', applicable: 1, plan: 'p' }],
  }));
  const nodes = byId(f);
  expect(nodes.get('check:10')).toMatchObject({ state: 'done', outcome: 'repairing', label: 'check 1' });
  expect(nodes.get('resolve:1:0')).toMatchObject({ state: 'done', outcome: 'edited' });
  expect(nodes.get('resolve:1:1')).toMatchObject({ state: 'failed', outcome: 'no-edit' });
  expect(nodes.get('accept:1:1')).toMatchObject({ kind: 'accept', outcome: 'regressed' });
  expect(nodes.get('check:14')).toMatchObject({ state: 'done', outcome: 'passed' });
  expect(edge(f, 'check:10', 'resolve:1:0')).toBe(true);
  expect(edge(f, 'check:10', 'resolve:1:1')).toBe(true);
  expect(edge(f, 'resolve:1:1', 'accept:1:1')).toBe(true);
  expect(edge(f, 'resolve:1:0', 'check:14')).toBe(true);
  expect(edge(f, 'accept:1:1', 'check:14')).toBe(true);
  expect(f.groups.find(g => g.id === 'stage:4')).toMatchObject({ state: 'done', attempts: 5 });
  expect(f.deps).toContainEqual({ from: 'stage:4', to: 'stage:5' });
});

test('an exhausted convergence limit fails a stage that has not finished', () => {
  const f = flow(facts({
    plan,
    attempts: [attempt(10, 'oracle', 4, 'failed')],
    rounds: [{ id: 1, generation: 1, boundary: 'oracle', pass: 10, kind: null }],
    failures: [{ round: 1, conclusion: 'stalled' }],
    limits: [{ session: owner, boundary: 'oracle' }],
  }));
  expect(f.groups.find(g => g.id === 'stage:4')).toMatchObject({ state: 'failed', caption: 'exhausted' });
  expect(byId(f).get('check:10')).toMatchObject({ state: 'failed', outcome: 'stalled' });
});

test('stage 5 fans audit rounds out into shard reviews in a fixed order', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(20, 'discovery:2:s1', 5, 'reviewed'), attempt(21, 'discovery:2:s2', 5, null),
      attempt(22, 'parity:1', 5, 'failed'),
    ],
    rounds: [{ id: 2, generation: 1, boundary: 'verified', pass: 1, kind: 'discovery' }],
    shards: [{ round: 2, key: 's1', files: 3, obligations: 1 }, { round: 2, key: 's2', files: 1, obligations: 2 }],
    reviews: [{ round: 2, shard: 's1', findings: 2 }],
    decisions: [{ id: 5, name: 'oracle', applicable: 1, plan: 'p' }],
  }));
  const nodes = byId(f);
  expect(nodes.get('round:2')).toMatchObject({ kind: 'round', label: 'discovery 1', caption: '2 shards', state: 'running', findings: 2 });
  expect(nodes.get('shard:2:s1')).toMatchObject({ state: 'done', findings: 2, caption: '3 files · 1 obligation' });
  expect(nodes.get('shard:2:s2')!.state).toBe('running');
  expect(nodes.get('repair:parity:1')).toMatchObject({ kind: 'repair', state: 'failed' });
  expect(nodes.has('repair:parity:2')).toBe(false);
  expect(edge(f, 'round:2', 'shard:2:s1')).toBe(true);
  expect(edge(f, 'shard:2:s1', 'repair:parity:1')).toBe(true);
  expect(edge(f, 'repair:parity:1', 'verified')).toBe(true);
  expect(edge(f, 'verified', 'final:e2e-tester')).toBe(true);
  expect(edge(f, 'final:doc-writer', 'final')).toBe(true);
  expect(f.groups.find(g => g.id === 'stage:5')!.state).toBe('running');
});

test('before a plan is accepted only the early stages are reported', () => {
  const f = flow(facts({
    attempts: [attempt(1, 'init', 0, 'accepted'), attempt(2, 'plan', 1, null)],
    decisions: [{ id: 1, name: 'init', applicable: 1, plan: null }],
  }));
  expect(f.groups).toEqual([]);
  expect(f.nodes).toEqual([]);
  expect(f.stages.map(s => s.state)).toEqual(['done', 'running', 'waiting', 'waiting', 'waiting', 'waiting']);
  expect(f.stages[1]).toMatchObject({ label: 'Plan', attempts: 1 });
});

test('usage keeps partial measurements distinct from zero', () => {
  const total = usage([
    { attempt: 1, input: 5, output: null, cacheRead: null, cacheWrite: null, cost: 0 },
    { attempt: 1, input: 7, output: null, cacheRead: null, cacheWrite: null, cost: null },
  ]);
  expect(total).toMatchObject({ calls: 2, input: { total: 12, samples: 2 }, output: { total: null, samples: 0 }, cost: { total: 0, samples: 1 } });
});
