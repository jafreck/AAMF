import { expect, it } from 'vitest';
import { proposal, type Plan } from '../../src/contracts.ts';
import { seamId, symbolId, validate, type Evidence } from '../../src/knowledge/plan.ts';
import { ApiEvolutionBudgetExhausted, diffPlans, PlanCoordinator, ReplanBudgetExhausted } from '../../src/migration/plan-coordinator.ts';
import { latestPlanRevision, listPlanRevisions } from '../../src/state/plan-revisions.ts';
import { claim, open } from '../../src/state/schema.ts';
import { config, source } from '../helpers/knowledge.ts';

function unitSpec(id: string, sourceFile: string, dependsOn: string[] = [], contract = `${id} contract`) {
  return {
    id,
    root: id,
    contract,
    mode: 'serial' as const,
    dependsOn,
    tasks: [{ id: `t-${id}`, description: `port ${id}`, sources: [sourceFile], paths: [`${id}/mod.go`], obligations: [] as string[] }],
  };
}

function makePlan(units: ReturnType<typeof unitSpec>[], seamBreaks?: Plan['seamBreaks']): Plan {
  units[0].tasks[0].obligations = ['compute'];
  return proposal.parse({
    architecture: 'modular',
    obligations: [{ id: 'compute', description: 'preserve behavior' }],
    finalization: { tests: ['e2e_test.go'], documentation: ['README.md'] },
    units,
    ...(seamBreaks ? { seamBreaks } : {}),
  });
}

it('blocks replanning unit and transitive dependents while dispatching unrelated units concurrently', () => {
  const initial = makePlan([
    unitSpec('core', 'core.ts'),
    unitSpec('parser', 'parser.ts', ['core']),
    unitSpec('cli', 'cli.ts', ['parser']),
    unitSpec('net', 'net.ts'),
  ]);
  const scheduler = new PlanCoordinator(initial);
  const coreLease = scheduler.lease('core', 'c0');
  expect(scheduler.complete(coreLease, 'c1')).toBe(true);

  scheduler.markReplanning('parser');
  expect(scheduler.readyUnits().map(u => u.id)).toEqual(['net']);
  const netLease = scheduler.lease('net', 'c1');
  expect(scheduler.complete(netLease, 'c2')).toBe(true);
  expect(scheduler.state('cli')).toBe('pending');
  expect(scheduler.readyUnits()).toEqual([]);
});

it('carries forward done commits for unaffected units and persists immutable plan revisions', () => {
  const spec = config();
  const db = open(':memory:');
  try {
    const writer = claim(db, spec);
    const initial = makePlan([
      unitSpec('core', 'core.ts'),
      unitSpec('parser', 'parser.ts', ['core']),
      unitSpec('net', 'net.ts'),
    ]);
    const scheduler = new PlanCoordinator(initial, { writer });
    const coreLease = scheduler.lease('core', 'c0');
    scheduler.complete(coreLease, 'sha-core');
    const netLease = scheduler.lease('net', 'c0');
    scheduler.complete(netLease, 'sha-net');
    const parserLease = scheduler.lease('parser', 'sha-core');
    scheduler.complete(parserLease, 'sha-parser');

    const revised = makePlan([
      unitSpec('core', 'core.ts'),
      unitSpec('parser', 'parser.ts', ['core'], 'parser v2 contract'),
      unitSpec('net', 'net.ts'),
    ]);
    const dispositions = scheduler.installRevision(revised, {
      reason: 'refine parser contract',
      triggerUnit: 'parser',
      validate: candidate => candidate,
    });
    expect(dispositions.get('core')).toBe('unchanged');
    expect(dispositions.get('net')).toBe('unchanged');
    expect(dispositions.get('parser')).toBe('rebuild');
    expect(scheduler.revision).toBe(2);
    expect(scheduler.state('core')).toBe('done');
    expect(scheduler.record('core').commit).toBe('sha-core');
    expect(scheduler.state('net')).toBe('done');
    expect(scheduler.record('net').commit).toBe('sha-net');
    expect(scheduler.state('parser')).toBe('pending');
    expect(scheduler.record('parser').commit).toBeNull();
    expect(latestPlanRevision(db)?.revision).toBe(2);
    expect(listPlanRevisions(db).map(r => [r.revision, r.parentRevision, r.triggerUnit])).toEqual([
      [1, null, null],
      [2, 1, 'parser'],
    ]);
  } finally {
    db.close();
  }
});

it('fences in-flight leases when contract changes while allowing unaffected leases to land', () => {
  const initial = makePlan([
    unitSpec('parser', 'parser.ts'),
    unitSpec('net', 'net.ts'),
  ]);
  const scheduler = new PlanCoordinator(initial);
  const parserLease = scheduler.lease('parser', 'c0');
  const netLease = scheduler.lease('net', 'c0');

  const revised = makePlan([
    unitSpec('parser', 'parser.ts', [], 'parser v2'),
    unitSpec('net', 'net.ts'),
  ]);
  scheduler.installRevision(revised, {
    reason: 'update parser',
    triggerUnit: 'parser',
    validate: candidate => candidate,
  });

  expect(scheduler.canLand(parserLease).allowed).toBe(false);
  expect(scheduler.complete(parserLease, 'stale-sha')).toBe(false);
  expect(scheduler.state('parser')).toBe('stale');

  expect(scheduler.canLand(netLease).allowed).toBe(true);
  expect(scheduler.complete(netLease, 'net-sha')).toBe(true);
  expect(scheduler.state('net')).toBe('done');
  expect(scheduler.record('net').commit).toBe('net-sha');
});

it('transitions edge-edited done units to stale for re-verification before rebuilding', () => {
  const initial = makePlan([
    unitSpec('core', 'core.ts'),
    unitSpec('app', 'app.ts', ['core']),
  ]);
  const scheduler = new PlanCoordinator(initial);
  scheduler.complete(scheduler.lease('core', 'c0'), 'sha-core');
  scheduler.complete(scheduler.lease('app', 'sha-core'), 'sha-app');

  const detached = makePlan([
    unitSpec('core', 'core.ts'),
    unitSpec('app', 'app.ts', []),
  ]);
  expect(diffPlans(initial, detached).get('app')).toBe('reverify');
  scheduler.installRevision(detached, { reason: 'remove edge', triggerUnit: 'app', validate: candidate => candidate });
  expect(scheduler.state('app')).toBe('stale');
  expect(scheduler.record('app').commit).toBe('sha-app');
  expect(scheduler.resolveStale('app', true)).toBe('done');

  scheduler.markStale('app');
  expect(scheduler.resolveStale('app', false)).toBe('pending');
});

it('rejects removing or inverting a SCIP-backed edge without a seam-break obligation', () => {
  const spec = config();
  const files = ['a.ts', 'b.ts'];
  const src = { ...source, files };
  const facts: Evidence = {
    lines: new Map([['a.ts', 5], ['b.ts', 5]]),
    declarations: new Map([
      ['a.ts', [{ id: symbolId('a.ts', { kind: 'function', name: 'fa', signature: null, startLine: 1 }), name: 'fa', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
      ['b.ts', [{ id: symbolId('b.ts', { kind: 'function', name: 'fb', signature: null, startLine: 1 }), name: 'fb', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
    ]),
    edges: [{ kind: 'call', from: 'a.ts', to: 'b.ts', name: 'fb', line: 2 }],
  };
  const initial = validate(spec, src, makePlan([unitSpec('a', 'a.ts', ['b']), unitSpec('b', 'b.ts')]), facts);
  const scheduler = new PlanCoordinator(initial);
  const inverted = makePlan([unitSpec('a', 'a.ts'), unitSpec('b', 'b.ts', ['a'])]);
  expect(() => scheduler.installRevision(inverted, {
    reason: 'invert edge without seamBreak',
    triggerUnit: 'a',
    validate: candidate => validate(spec, src, candidate, facts),
  })).toThrow(/seamBreak/);
  expect(scheduler.revision).toBe(1);

  const edgeSeam = seamId(facts.edges[0]);
  const withBreak = makePlan([unitSpec('a', 'a.ts'), unitSpec('b', 'b.ts', ['a'])], [
    { from: 'a', to: 'b', obligation: 'compute', seams: [edgeSeam] },
  ]);
  scheduler.installRevision(withBreak, {
    reason: 'invert edge with seamBreak',
    triggerUnit: 'a',
    validate: candidate => validate(spec, src, candidate, facts),
  });
  expect(scheduler.revision).toBe(2);
});

it('supports cycle-breaking extraction of shared unit S while preserving unrelated unit C', () => {
  const initial = makePlan([
    unitSpec('a', 'a.ts'),
    unitSpec('b', 'b.ts'),
    unitSpec('c', 'c.ts'),
  ]);
  const scheduler = new PlanCoordinator(initial);
  scheduler.complete(scheduler.lease('c', 'c0'), 'sha-c');
  scheduler.markReplanning('a');
  scheduler.markReplanning('b');

  const extracted = makePlan([
    unitSpec('s', 's.ts'),
    unitSpec('a', 'a.ts', ['s'], 'a using s'),
    unitSpec('b', 'b.ts', ['s'], 'b using s'),
    unitSpec('c', 'c.ts'),
  ]);
  scheduler.installRevision(extracted, {
    reason: 'extract shared unit s',
    triggerUnit: 'a',
    validate: candidate => candidate,
  });
  expect(scheduler.state('c')).toBe('done');
  expect(scheduler.record('c').commit).toBe('sha-c');
  expect(scheduler.readyUnits().map(u => u.id)).toEqual(['s']);
  scheduler.complete(scheduler.lease('s', 'sha-c'), 'sha-s');
  expect(scheduler.readyUnits().map(u => u.id).sort()).toEqual(['a', 'b']);
});

it('pauses deterministically when maxReplansPerUnit is exhausted', () => {
  const initial = makePlan([unitSpec('parser', 'parser.ts')]);
  const scheduler = new PlanCoordinator(initial, { maxReplansPerUnit: 2, maxGlobalReplans: 5 });
  for (const rev of [2, 3]) {
    scheduler.installRevision(makePlan([unitSpec('parser', 'parser.ts', [], `v${rev}`)]), {
      reason: `replan ${rev}`,
      triggerUnit: 'parser',
      validate: candidate => candidate,
    });
  }
  expect(() => scheduler.installRevision(makePlan([unitSpec('parser', 'parser.ts', [], 'v4')]), {
    reason: 'replan 4',
    triggerUnit: 'parser',
    validate: candidate => candidate,
  })).toThrow(ReplanBudgetExhausted);
});

it('canaries high-fan-out cores before releasing remaining dependents', () => {
  const dependents = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(id => unitSpec(id, `${id}.ts`, ['core']));
  const scheduler = new PlanCoordinator(makePlan([unitSpec('core', 'core.ts'), ...dependents]), {
    canaryFanOutThreshold: 4,
    canaryCount: 1,
  });
  scheduler.complete(scheduler.lease('core', 'c0'), 'sha-core');
  const firstWave = scheduler.readyUnits();
  expect(firstWave.map(u => u.id)).toEqual(['d1']);
  const canaryLease = scheduler.lease('d1', 'sha-core');
  expect(scheduler.readyUnits()).toEqual([]);
  scheduler.complete(canaryLease, 'sha-d1');
  expect(scheduler.readyUnits().map(u => u.id)).toEqual(['d2', 'd3', 'd4', 'd5', 'd6']);
});

it('coalesces concurrent apiChangeRequests into one evolution wave and invalidates only compiler-broken done dependents', () => {
  const initial = makePlan([
    unitSpec('core', 'core.ts'),
    unitSpec('parser', 'parser.ts', ['core']),
    unitSpec('net', 'net.ts', ['core']),
    unitSpec('cli', 'cli.ts', ['core']),
    unitSpec('docs', 'docs.ts', ['core']),
  ]);
  const scheduler = new PlanCoordinator(initial, { canaryFanOutThreshold: 10, maxApiEvolutionsPerUnit: 2 });
  scheduler.complete(scheduler.lease('core', 'c0'), 'sha-core-v1');
  scheduler.complete(scheduler.lease('parser', 'sha-core-v1'), 'sha-parser');
  scheduler.complete(scheduler.lease('net', 'sha-core-v1'), 'sha-net');

  const cliLease = scheduler.lease('cli', 'sha-core-v1');
  const docsLease = scheduler.lease('docs', 'sha-core-v1');
  expect(cliLease.unit).toBe('cli');
  expect(docsLease.unit).toBe('docs');

  scheduler.requestApiChange('cli', 'core', 'add streaming decoder');
  expect(scheduler.readyForApiEvolution('core')).toBe(false);
  scheduler.requestApiChange('docs', 'core', 'export version constant');
  expect(scheduler.readyForApiEvolution('core')).toBe(true);

  const batch = scheduler.drainApiBatch('core');
  expect(batch.map(item => [item.requester, item.reason])).toEqual([
    ['cli', 'add streaming decoder'],
    ['docs', 'export version constant'],
  ]);
  expect(scheduler.state('core')).toBe('replanning');

  const additiveInvalidated = scheduler.applyApiEvolution('core', 'sha-core-v2', []);
  expect(additiveInvalidated).toEqual([]);
  expect(scheduler.state('parser')).toBe('done');
  expect(scheduler.state('net')).toBe('done');

  scheduler.requestApiChange('cli', 'core', 'change parse signature');
  scheduler.drainApiBatch('core');
  const breakingInvalidated = scheduler.applyApiEvolution('core', 'sha-core-v3', ['parser/mod.go']);
  expect(breakingInvalidated).toEqual(['parser']);
  expect(scheduler.state('parser')).toBe('stale');
  expect(scheduler.state('net')).toBe('done');

  expect(() => scheduler.requestApiChange('cli', 'core', 'third round')).toThrow(ApiEvolutionBudgetExhausted);
});
