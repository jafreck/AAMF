import { expect, test } from 'vitest';
import { flow, usage, type Attempt, type FlowFacts, type PlanView } from '../../../src/observability/flow.ts';
import type { Flow, FlowNode } from '../../../src/observability/model.ts';

const owner = 'live';

function attempt(id: number, name: string, stage: number, outcome: string | null, over: Partial<Attempt> = {}): Attempt {
  return {
    id, work: name, name, stage, generation: 1, stream: 'head', session: owner, started: id * 10,
    ended: outcome === null ? null : id * 10 + 5, outcome, ...over,
  };
}

function facts(over: Partial<FlowFacts> = {}): FlowFacts {
  return {
    generation: 1, owner, plan: null, sessions: [{ id: owner }], attempts: [], assignments: [], invocations: [], decisions: [], findings: [],
    manifest: [], rounds: [], shards: [], reviews: [], failures: [], packages: [], admissions: [], limits: [], ...over,
  };
}

const plan: PlanView = {
  id: 'p',
  units: [
    { id: 'u', dependsOn: [], root: 'src/u', retained: null, tasks: [
      { id: 'a', dependsOn: [], paths: ['src/u/a.ts', 'src/u/a.test.ts'] },
      { id: 'b', dependsOn: ['a'], paths: ['src/u/b.ts'] },
    ] },
    { id: 'v', dependsOn: ['u'], root: 'src/v', retained: null,
      tasks: [{ id: 'c', dependsOn: [], paths: ['src/v/c.ts'] }] },
  ],
};
const accepted = (id: number, name: string, attempt = 0, plan: string | null = 'p') => ({ id, name, attempt, applicable: 1, plan });
const oracle = accepted(5, 'oracle');

function byId(f: Flow) {
  return new Map<string, FlowNode>(f.nodes.map(n => [n.id, n]));
}
const edge = (f: Flow, from: string, to: string) => f.links.some(l => l.from === from && l.to === to);
const group = (f: Flow, id: string) => f.groups.find(g => g.id === id)!;

test('stage 3 shows tasks in dependency order with retries, repair fan-out and prerequisites', () => {
  const f = flow(facts({
    plan,
    attempts: [attempt(1, 'task:a', 3, 'failed'), attempt(2, 'task:a', 3, 'accepted'), attempt(3, 'task:b', 3, null)],
    decisions: [accepted(1, 'task:a', 2)],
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
  expect(nodes.get('task:c')!.state).toBe('waiting');

  expect(edge(f, 'task:a', 'task:b')).toBe(true);
  expect(edge(f, 'task:b', 'integrate:u')).toBe(true);
  expect(edge(f, 'task:a', 'integrate:u')).toBe(false);
  expect(edge(f, 'integrate:u', 'publish:u')).toBe(true);
  expect(f.deps).toContainEqual({ from: 'unit:u', to: 'unit:v' });
  expect(group(f, 'unit:u')).toMatchObject({ state: 'running', done: 1, total: 4, retries: 1, attempts: [1, 2, 3] });
  expect(f.stages[3]).toMatchObject({ state: 'running', attempts: [1, 2, 3], retries: 1 });
});

test('a retry reruns the same work, while an attempt of new work ran because its inputs changed', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(1, 'task:a', 3, 'failed', { work: 'w1' }), attempt(2, 'task:a', 3, 'interrupted', { work: 'w2' }),
      attempt(3, 'task:a', 3, 'accepted', { work: 'w2' }),
    ],
    assignments: [{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }],
    decisions: [accepted(1, 'task:a', 3)],
  }));
  expect(byId(f).get('task:a')).toMatchObject({ attempts: [1, 2, 3], retries: 1 });
});

test('units derive task edges from dependsOn and connect every sink to integrate', () => {
  const dag: PlanView = { id: 'p', units: [{
    id: 's', dependsOn: [], root: 'src/s', retained: null, tasks: [
      { id: 'z', dependsOn: ['x'], paths: ['z.ts'] }, { id: 'y', dependsOn: [], paths: ['y.ts'] }, { id: 'x', dependsOn: [], paths: ['x.ts'] },
    ],
  }] };
  const f = flow(facts({ plan: dag }));
  const stage3 = new Set(f.nodes.filter(n => n.stage === 3).map(n => n.id));
  expect(f.links.filter(l => stage3.has(l.from)).map(l => `${l.from}>${l.to}`)).toEqual([
    'task:x>task:z', 'task:z>integrate:s', 'task:y>integrate:s', 'integrate:s>publish:s',
  ]);
  expect(byId(f).get('task:y')!.state).toBe('ready');
  expect(byId(f).get('task:z')!.state).toBe('waiting');
});

test('an open attempt of a dead session is interrupted, and a published unit releases its dependents', () => {
  const dead = flow(facts({ plan, attempts: [attempt(1, 'task:a', 3, null, { session: 'dead' })] }));
  expect(byId(dead).get('task:a')!.state).toBe('interrupted');
  expect(group(dead, 'unit:u').state).toBe('interrupted');

  const released = flow(facts({ plan, decisions: [accepted(2, 'publish:u')] }));
  const nodes = byId(released);
  expect(group(released, 'unit:u').state).toBe('done');
  expect(nodes.get('task:c')!.state).toBe('ready');
  expect(nodes.get('integrate:v')!.state).toBe('waiting');
});

test('a unit is finished only by its publication', () => {
  const f = flow(facts({
    plan,
    attempts: [attempt(1, 'task:a', 3, 'accepted'), attempt(2, 'task:b', 3, 'accepted'), attempt(3, 'integrate:u', 3, 'accepted')],
    decisions: [accepted(1, 'task:a', 1), accepted(2, 'task:b', 2), accepted(3, 'integrate:u', 3)],
  }));
  expect(byId(f).get('publish:u')!.state).toBe('ready');
  expect(group(f, 'unit:u').state).toBe('ready');
});

test('the graph shows the current generation and keeps the earlier attempts behind applicable acceptances', () => {
  const f = flow(facts({
    plan, generation: 2,
    attempts: [
      attempt(1, 'task:a', 3, 'accepted'), attempt(2, 'task:b', 3, 'failed'), attempt(3, 'oracle', 4, 'failed'),
      attempt(4, 'task:b', 3, null, { generation: 2 }),
    ],
    decisions: [accepted(1, 'task:a', 1)],
  }));
  const nodes = byId(f);
  expect(nodes.get('task:a')).toMatchObject({ state: 'done', attempts: [1] });
  expect(nodes.get('task:b')).toMatchObject({ state: 'running', attempts: [4], retries: 0 });
  expect(group(f, 'unit:u').attempts).toEqual([1, 4]);
  expect(f.stages[3].attempts).toEqual([1, 4]);
  expect(f.nodes.some(n => n.kind === 'check')).toBe(false);
  expect(f.stages[4].attempts).toEqual([]);
});

test('a retained unit replays its earlier acceptance instead of running its tasks', () => {
  const retained: PlanView = { ...plan, units: plan.units.map(u => u.id === 'v' ? { ...u, retained: 7 } : u) };
  const f = flow(facts({ plan: retained, generation: 2, decisions: [accepted(2, 'publish:u'), accepted(7, 'integrate:v', 1)] }));
  const nodes = byId(f);
  expect(nodes.get('task:c')).toMatchObject({ state: 'done', outcome: 'retained', acceptance: 7 });
  expect(nodes.get('integrate:v')!.state).toBe('done');
  expect(nodes.get('publish:v')!.state).toBe('ready');
});

test('stage 4 chains each failing check through its repair packages and ordered admissions to the next check', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(10, 'oracle', 4, 'failed'), attempt(11, 'resolver:1:0', 4, 'resolved'), attempt(12, 'resolver:1:1', 4, 'resolved'),
      attempt(13, 'resolver:1:2', 4, 'resolved'), attempt(14, 'progress:1:0', 4, 'accepted'), attempt(15, 'progress:1:2', 4, 'failed'),
      attempt(16, 'oracle', 4, 'accepted'),
    ],
    rounds: [{ id: 1, generation: 1, boundary: 'oracle', pass: 10, kind: null }],
    failures: [{ round: 1, conclusion: 'repairing' }],
    packages: [
      { round: 1, ordinal: 0, outcome: 'edited' }, { round: 1, ordinal: 1, outcome: 'no-edit' }, { round: 1, ordinal: 2, outcome: 'edited' },
    ],
    admissions: [{ attempt: 14, admitted: 1 }, { attempt: 15, admitted: 0 }],
    decisions: [oracle],
  }));
  const nodes = byId(f);
  expect(nodes.get('check:10')).toMatchObject({ state: 'done', outcome: 'repairing', label: 'check 1' });
  expect(nodes.get('resolve:1:0')).toMatchObject({ state: 'done', outcome: 'edited' });
  expect(nodes.get('resolve:1:1')).toMatchObject({ state: 'failed', outcome: 'no-edit' });
  expect(nodes.get('accept:1:0')).toMatchObject({ state: 'done', outcome: 'admitted' });
  expect(nodes.get('accept:1:2')).toMatchObject({ kind: 'accept', outcome: 'regressed' });
  expect(nodes.has('accept:1:1')).toBe(false);
  expect(nodes.get('check:16')).toMatchObject({ state: 'done', outcome: 'passed' });
  for (const ordinal of [0, 1, 2]) expect(edge(f, 'check:10', `resolve:1:${ordinal}`)).toBe(true);
  expect(edge(f, 'resolve:1:0', 'accept:1:0')).toBe(true);
  expect(edge(f, 'accept:1:0', 'accept:1:2')).toBe(true);
  expect(edge(f, 'resolve:1:1', 'accept:1:2')).toBe(true);
  expect(edge(f, 'resolve:1:2', 'accept:1:2')).toBe(true);
  expect(f.links.filter(l => l.to === 'check:16')).toEqual([{ from: 'accept:1:2', to: 'check:16' }]);
  expect(group(f, 'stage:4')).toMatchObject({ state: 'done', attempts: [10, 11, 12, 13, 14, 15, 16] });
  expect(f.deps).toContainEqual({ from: 'stage:4', to: 'stage:5' });
});

test('stage 4 is not finished until the oracle accepts', () => {
  const f = flow(facts({
    plan,
    attempts: [attempt(10, 'oracle', 4, 'failed'), attempt(11, 'resolver:1:0', 4, 'resolved'), attempt(12, 'progress:1:0', 4, 'accepted')],
    rounds: [{ id: 1, generation: 1, boundary: 'oracle', pass: 10, kind: null }],
    failures: [{ round: 1, conclusion: 'repairing' }],
    packages: [{ round: 1, ordinal: 0, outcome: 'edited' }],
    admissions: [{ attempt: 12, admitted: 1 }],
  }));
  expect(f.nodes.filter(n => n.stage === 4).every(n => n.state === 'done')).toBe(true);
  expect(group(f, 'stage:4').state).toBe('ready');
  expect(f.stages[4].state).toBe('ready');
});

test('an exhausted convergence limit of the latest session fails a stage that has not finished', () => {
  const over = {
    plan,
    attempts: [attempt(10, 'oracle', 4, 'failed')],
    rounds: [{ id: 1, generation: 1, boundary: 'oracle' as const, pass: 10, kind: null }],
    failures: [{ round: 1, conclusion: 'stalled' }],
  };
  const f = flow(facts({ ...over, limits: [{ session: owner, name: 'oracle' }] }));
  expect(group(f, 'stage:4')).toMatchObject({ state: 'failed', caption: 'exhausted' });
  expect(byId(f).get('check:10')).toMatchObject({ state: 'failed', outcome: 'stalled' });

  const resumed = flow(facts({ ...over, sessions: [{ id: 'old' }, { id: owner }], limits: [{ session: 'old', name: 'oracle' }] }));
  expect(group(resumed, 'stage:4')).toMatchObject({ state: 'failed', caption: '' });
});

test('stage 5 fans discovery rounds out into shard reviews ahead of their parity repair', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(20, 'discovery:2:s1', 5, 'reviewed'), attempt(21, 'discovery:2:s2', 5, null),
      attempt(22, 'parity:1', 5, 'failed'),
    ],
    rounds: [{ id: 2, generation: 1, boundary: 'verified', pass: 1, kind: 'discovery' }],
    shards: [{ round: 2, key: 's1', files: 3, obligations: 1 }, { round: 2, key: 's2', files: 1, obligations: 2 }],
    reviews: [{ round: 2, shard: 's1', findings: 2, blockers: 1 }],
    decisions: [oracle],
  }));
  const nodes = byId(f);
  expect(nodes.get('round:2')).toMatchObject({ kind: 'round', label: 'discovery 1', caption: '2 shards · 1 blocking', state: 'running', findings: 2 });
  expect(nodes.get('shard:2:s1')).toMatchObject({ state: 'done', findings: 2, caption: '3 files · 1 obligation' });
  expect(nodes.get('shard:2:s2')!.state).toBe('running');
  expect(nodes.get('repair:parity:1')).toMatchObject({ kind: 'repair', state: 'failed' });
  expect(nodes.has('repair:parity:2')).toBe(false);
  expect(edge(f, 'round:2', 'shard:2:s1')).toBe(true);
  expect(edge(f, 'shard:2:s1', 'repair:parity:1')).toBe(true);
  expect(edge(f, 'repair:parity:1', 'discovery:2')).toBe(true);
  expect(edge(f, 'discovery:2', 'verified')).toBe(true);
  expect(edge(f, 'verified', 'final:e2e-tester')).toBe(true);
  expect(edge(f, 'final:e2e-tester', 'final:doc-writer')).toBe(true);
  expect(edge(f, 'final:doc-writer', 'final')).toBe(true);
  expect(group(f, 'stage:5').state).toBe('running');
});

test('verdict audits hang off the decision that runs them, and each step waits for the previous acceptance', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(20, 'discovery:2:s1', 5, 'reviewed'), attempt(22, 'parity:1', 5, 'accepted'), attempt(23, 'verdict:3:s1', 5, 'reviewed'),
      attempt(24, 'discovery:4:s1', 5, 'reviewed'), attempt(25, 'verified', 5, null), attempt(26, 'verdict:5:s1', 5, null),
    ],
    rounds: [
      { id: 2, generation: 1, boundary: 'verified', pass: 1, kind: 'discovery' },
      { id: 3, generation: 1, boundary: 'verified', pass: 1, kind: 'verdict' },
      { id: 4, generation: 1, boundary: 'verified', pass: 2, kind: 'discovery' },
      { id: 5, generation: 1, boundary: 'verified', pass: 0, kind: 'verdict' },
    ],
    shards: [2, 3, 4, 5].map(round => ({ round, key: 's1', files: 1, obligations: 1 })),
    reviews: [
      { round: 2, shard: 's1', findings: 1, blockers: 1 }, { round: 3, shard: 's1', findings: 0, blockers: 0 },
      { round: 4, shard: 's1', findings: 1, blockers: 0 },
    ],
    decisions: [oracle, accepted(6, 'parity:1', 22)],
  }));
  const nodes = byId(f);
  expect(nodes.get('round:3')).toMatchObject({ label: 'verdict 1', state: 'done' });
  expect(nodes.get('round:5')).toMatchObject({ label: 'verdict 1', state: 'running' });
  expect(edge(f, 'repair:parity:1', 'round:3')).toBe(true);
  expect(edge(f, 'shard:3:s1', 'verified')).toBe(false);
  expect(nodes.get('round:4')).toMatchObject({ label: 'discovery 2', caption: '1 shard', state: 'done' });
  expect(edge(f, 'repair:parity:1', 'round:4')).toBe(true);
  expect(nodes.has('repair:parity:2')).toBe(false);
  expect(edge(f, 'shard:4:s1', 'verified')).toBe(true);
  expect(edge(f, 'verified', 'round:5')).toBe(true);
  expect(edge(f, 'verified', 'final:e2e-tester')).toBe(true);
  expect(nodes.get('verified')!.state).toBe('running');
  expect(nodes.get('final:e2e-tester')!.state).toBe('waiting');
});

test('stage 5 shows the step the parity loop runs next before it records any attempt', () => {
  const discovery = { id: 2, generation: 1, boundary: 'verified' as const, pass: 1, kind: 'discovery' };
  const shards = [{ round: 2, key: 's1', files: 1, obligations: 1 }, { round: 2, key: 's2', files: 1, obligations: 1 }];
  const attempts = [attempt(20, 'discovery:2:s1', 5, 'reviewed'), attempt(21, 'discovery:2:s2', 5, 'reviewed')];
  const reviewed = (blockers: number) => ({ plan, decisions: [oracle], rounds: [discovery], shards, attempts,
    reviews: [{ round: 2, shard: 's1', findings: 3, blockers }, { round: 2, shard: 's2', findings: 0, blockers: 0 }] });

  let f = flow(facts({ plan, decisions: [oracle] }));
  expect(byId(f).get('discovery:1')).toMatchObject({ kind: 'round', label: 'discovery 1', state: 'ready', attempts: [] });
  expect(edge(f, 'discovery:1', 'verified')).toBe(true);
  expect(byId(f).get('verified')!.state).toBe('waiting');

  f = flow(facts(reviewed(2)));
  expect(byId(f).get('repair:parity:1')).toMatchObject({ kind: 'repair', state: 'ready', attempts: [] });
  expect(edge(f, 'shard:2:s1', 'repair:parity:1')).toBe(true);
  expect(edge(f, 'repair:parity:1', 'discovery:2')).toBe(true);
  expect(edge(f, 'discovery:2', 'verified')).toBe(true);
  expect(byId(f).get('verified')!.state).toBe('waiting');
  expect(group(f, 'stage:5').state).toBe('ready');

  f = flow(facts(reviewed(0)));
  expect(byId(f).has('repair:parity:1')).toBe(false);
  expect(byId(f).has('discovery:2')).toBe(false);
  expect(byId(f).get('verified')!.state).toBe('ready');

  f = flow(facts({ plan, generation: 2, decisions: [oracle, accepted(7, 'verified', 30)],
    attempts: [attempt(30, 'verified', 5, 'accepted')] }));
  expect(f.nodes.filter(n => n.stage === 5 && n.kind !== 'verified').map(n => n.id))
    .toEqual(['final:e2e-tester', 'final:doc-writer', 'final']);
  expect(byId(f).get('final:e2e-tester')!.state).toBe('ready');
});

test('a budget exhausted by the latest session stops stage 5 at the step it could not run', () => {
  const over = {
    plan, decisions: [oracle],
    attempts: [attempt(20, 'discovery:2:s1', 5, 'reviewed')],
    rounds: [{ id: 2, generation: 1, boundary: 'verified' as const, pass: 1, kind: 'discovery' }],
    shards: [{ round: 2, key: 's1', files: 1, obligations: 1 }],
  };
  const blocked = [{ round: 2, shard: 's1', findings: 1, blockers: 1 }];

  let f = flow(facts({ ...over, reviews: blocked, limits: [{ session: owner, name: 'verified' }] }));
  expect(byId(f).get('repair:parity:1')).toMatchObject({ state: 'waiting', outcome: 'budget exhausted', attempts: [] });
  expect(byId(f).get('verified')).toMatchObject({ state: 'waiting', outcome: null });
  expect(group(f, 'stage:5')).toMatchObject({ state: 'failed', caption: 'exhausted' });

  f = flow(facts({ ...over, reviews: [{ round: 2, shard: 's1', findings: 0, blockers: 0 }], limits: [{ session: owner, name: 'verified' }] }));
  expect(byId(f).get('verified')).toMatchObject({ state: 'waiting', outcome: 'budget exhausted' });
  expect(group(f, 'stage:5').state).toBe('failed');

  f = flow(facts({ ...over, reviews: blocked, sessions: [{ id: 'old' }, { id: owner }], limits: [{ session: 'old', name: 'verified' }] }));
  expect(byId(f).get('repair:parity:1')).toMatchObject({ state: 'ready', outcome: null });
  expect(group(f, 'stage:5')).toMatchObject({ state: 'ready', caption: '' });
});

test('before a plan is accepted the setup chain shows stages 0 to 2', () => {
  const f = flow(facts({
    attempts: [attempt(1, 'init', 0, 'accepted'), attempt(2, 'plan', 1, null)],
    decisions: [accepted(1, 'init', 1, null)],
  }));
  expect(f.groups.map(g => g.id)).toEqual(['setup']);
  expect(group(f, 'setup')).toMatchObject({ kind: 'setup', state: 'running', done: 1, total: 3, attempts: [1, 2] });
  expect(f.nodes.map(n => [n.id, n.kind, n.state])).toEqual([['init', 'source', 'done'], ['plan', 'proposal', 'running'], ['skeleton', 'scaffold', 'waiting']]);
  expect(f.links).toEqual([{ from: 'init', to: 'plan' }, { from: 'plan', to: 'skeleton' }]);
  expect(f.deps).toEqual([]);
  expect(f.stages.map(s => s.state)).toEqual(['done', 'running', 'waiting', 'waiting', 'waiting', 'waiting']);
  expect(f.stages.map(s => s.target)).toEqual(['init', 'plan', 'skeleton', null, 'stage:4', 'stage:5']);
  expect(f.stages[1]).toMatchObject({ label: 'Proposal', attempts: [2] });
});

test('the setup chain counts proposal retries, finishes with the scaffold and releases the root units', () => {
  const f = flow(facts({
    plan,
    attempts: [attempt(1, 'init', 0, 'accepted'), attempt(2, 'plan', 1, 'failed'), attempt(3, 'plan', 1, 'accepted'),
      attempt(4, 'skeleton', 2, 'accepted')],
    decisions: [accepted(1, 'init', 1, null), accepted(2, 'plan', 3, null), accepted(3, 'skeleton', 4)],
  }));
  expect(byId(f).get('plan')).toMatchObject({ state: 'done', attempts: [2, 3], retries: 1 });
  expect(byId(f).get('skeleton')).toMatchObject({ state: 'done', caption: 'skeleton · 2 units · 3 tasks' });
  expect(group(f, 'setup')).toMatchObject({ state: 'done', done: 3, retries: 1, attempts: [1, 2, 3, 4] });
  expect(f.deps.filter(d => d.from === 'setup')).toEqual([{ from: 'setup', to: 'unit:u' }]);
  expect(f.stages.slice(0, 3).map(s => [s.state, s.retries])).toEqual([['done', 0], ['done', 1], ['done', 0]]);
});

test('an exhausted limit in setup or unit stages marks that node and group exhausted for the latest session', () => {
  const planExhausted = flow(facts({
    attempts: [attempt(1, 'init', 0, 'accepted')],
    decisions: [accepted(1, 'init', 1, null)],
    limits: [{ session: owner, name: 'plan' }],
  }));
  expect(byId(planExhausted).get('plan')).toMatchObject({ state: 'waiting', outcome: 'budget exhausted' });
  expect(group(planExhausted, 'setup')).toMatchObject({ state: 'failed', caption: 'exhausted' });

  const taskExhausted = flow(facts({
    plan,
    decisions: [accepted(1, 'init', 1, null), accepted(2, 'plan', 2, null), accepted(3, 'skeleton', 3)],
    limits: [{ session: owner, name: 'task:a' }],
  }));
  expect(byId(taskExhausted).get('task:a')).toMatchObject({ state: 'waiting', outcome: 'budget exhausted' });
  expect(group(taskExhausted, 'unit:u')).toMatchObject({ state: 'failed', caption: '2 tasks · exhausted' });

  const inputsExhausted = flow(facts({
    plan,
    decisions: [accepted(1, 'init', 1, null), accepted(2, 'plan', 2, null), accepted(3, 'skeleton', 3)],
    limits: [{ session: owner, name: 'inputs:a:3' }],
  }));
  expect(byId(inputsExhausted).get('task:a')).toMatchObject({ state: 'waiting', outcome: 'budget exhausted' });
  expect(group(inputsExhausted, 'unit:u')).toMatchObject({ state: 'failed', caption: '2 tasks · exhausted' });

  const replanExhausted = flow(facts({
    plan,
    decisions: [accepted(1, 'init', 1, null), accepted(2, 'plan', 2, null), accepted(3, 'skeleton', 3)],
    limits: [{ session: owner, name: 'replan:u:r1' }],
  }));
  expect(group(replanExhausted, 'unit:u')).toMatchObject({ state: 'failed', caption: '2 tasks · exhausted' });
  expect(group(replanExhausted, 'unit:v')).toMatchObject({ state: 'waiting', caption: '1 task' });

  const planFailed = flow(facts({
    attempts: [attempt(1, 'init', 0, 'accepted'), attempt(2, 'plan', 1, 'failed')],
    decisions: [accepted(1, 'init', 1, null)],
    limits: [{ session: owner, name: 'plan' }],
  }));
  expect(byId(planFailed).get('plan')).toMatchObject({ state: 'failed' });
  expect(group(planFailed, 'setup')).toMatchObject({ state: 'failed', caption: 'exhausted' });

  const apiExhausted = flow(facts({
    plan,
    decisions: [accepted(1, 'init', 1, null), accepted(2, 'plan', 2, null), accepted(3, 'skeleton', 3)],
    limits: [{ session: owner, name: 'api:u:7' }],
  }));
  expect(group(apiExhausted, 'unit:u')).toMatchObject({ state: 'failed', caption: '2 tasks · exhausted' });
  expect(group(apiExhausted, 'unit:v')).toMatchObject({ state: 'waiting', caption: '1 task' });

  const resumed = flow(facts({
    plan,
    sessions: [{ id: 'old' }, { id: owner }],
    decisions: [accepted(1, 'init', 1, null), accepted(2, 'plan', 2, null), accepted(3, 'skeleton', 3)],
    limits: [{ session: 'old', name: 'task:a' }],
  }));
  expect(byId(resumed).get('task:a')).toMatchObject({ state: 'ready', outcome: null });
  expect(group(resumed, 'unit:u')).toMatchObject({ state: 'ready', caption: '2 tasks' });
});

test('deterministic inputs composition stays visible under its task without inflating retry counts', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(1, 'inputs:a:3', 3, 'failed', { work: 'w-in' }),
      attempt(2, 'inputs:a:3', 3, 'accepted', { work: 'w-in' }),
      attempt(3, 'task:a', 3, 'failed', { work: 'w-task' }),
      attempt(4, 'task:a', 3, 'accepted', { work: 'w-task' }),
    ],
    assignments: [{ attempt: 3 }, { attempt: 4 }],
    decisions: [accepted(1, 'inputs:a:3', 2), accepted(2, 'task:a', 4)],
  }));
  expect(byId(f).get('task:a')).toMatchObject({ state: 'done', attempts: [1, 2, 3, 4], retries: 1 });
  expect(group(f, 'unit:u')).toMatchObject({ attempts: [1, 2, 3, 4], retries: 1 });
});

test('flow counts agent retries when inputs or unit steps invoke an agent and excludes deterministic retries', () => {
  const f = flow(facts({
    plan,
    attempts: [
      attempt(1, 'inputs:a:3', 3, 'failed', { work: 'w-in' }),
      attempt(2, 'inputs:a:3', 3, 'accepted', { work: 'w-in' }),
      attempt(3, 'integrate:u', 3, 'failed', { work: 'w-int' }),
      attempt(4, 'integrate:u', 3, 'accepted', { work: 'w-int' }),
      attempt(5, 'publish:u', 3, 'failed', { work: 'w-pub' }),
      attempt(6, 'publish:u', 3, 'accepted', { work: 'w-pub' }),
    ],
    assignments: [{ attempt: 1 }, { attempt: 2 }],
    decisions: [accepted(1, 'inputs:a:3', 2), accepted(2, 'integrate:u', 4), accepted(3, 'publish:u', 6)],
  }));
  expect(byId(f).get('task:a')?.retries).toBe(1);
  expect(byId(f).get('integrate:u')?.retries).toBe(0);
  expect(byId(f).get('publish:u')?.retries).toBe(0);
  expect(group(f, 'unit:u').retries).toBe(1);
});

test('usage keeps partial measurements distinct from zero', () => {
  const total = usage([
    { attempt: 1, input: 5, output: null, cacheRead: null, cacheWrite: null, cost: 0 },
    { attempt: 1, input: 7, output: null, cacheRead: null, cacheWrite: null, cost: null },
  ]);
  expect(total).toMatchObject({ calls: 2, input: { total: 12, samples: 2 }, output: { total: null, samples: 0 }, cost: { total: 0, samples: 1 } });
});
