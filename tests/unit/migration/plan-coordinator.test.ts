import { expect, it } from 'vitest';
import { proposal, type Plan } from '../../../src/contracts.ts';
import { mergePlanPatch, seamId, symbolId, validate, type Evidence } from '../../../src/knowledge/plan.ts';
import { canLandUnit, diffPlans, installPlanRevision, readyUnits, ReplanBudgetExhausted } from '../../../src/migration/plan-coordinator.ts';
import { latestPlanRevision, listPlanRevisions, recordPlanRevision } from '../../../src/state/plan-revisions.ts';
import { claim, open } from '../../../src/state/schema.ts';
import { config, source } from '../../shared/knowledge.ts';

function unitSpec(id: string, sourceFile: string, dependsOn: string[] = [], contract = `${id} contract`) {
  return {
    id,
    root: id,
    contract,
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

it('diffs plans, persists immutable revisions in SQLite, and enforces finite budgets from SQLite', () => {
  const spec = config();
  const db = open(':memory:');
  try {
    const writer = claim(db, spec);
    const initial = makePlan([
      unitSpec('core', 'core.ts'),
      unitSpec('parser', 'parser.ts', ['core']),
      unitSpec('net', 'net.ts'),
    ]);
    recordPlanRevision(writer, { plan: initial, reason: 'initial' });

    const revised = makePlan([
      unitSpec('core', 'core.ts'),
      unitSpec('parser', 'parser.ts', ['core'], 'parser v2 contract'),
      unitSpec('net', 'net.ts'),
    ]);
    const installed = installPlanRevision(writer, initial, revised, {
      reason: 'refine parser contract',
      triggerUnit: 'parser',
      maxReplansPerUnit: 2,
      maxGlobalReplans: 5,
      validate: candidate => candidate,
    });
    expect(installed.revision).toBe(2);
    expect(installed.dispositions.get('core')).toBe('unchanged');
    expect(installed.dispositions.get('net')).toBe('unchanged');
    expect(installed.dispositions.get('parser')).toBe('rebuild');
    expect(canLandUnit(initial, revised, 'parser')).toBe(false);
    expect(canLandUnit(initial, revised, 'net')).toBe(true);
    expect(latestPlanRevision(db)?.revision).toBe(2);
    expect(listPlanRevisions(db).map(r => [r.revision, r.parentRevision, r.triggerUnit])).toEqual([
      [1, null, null],
      [2, 1, 'parser'],
    ]);

    const v3 = makePlan([unitSpec('core', 'core.ts'), unitSpec('parser', 'parser.ts', ['core'], 'parser v3'), unitSpec('net', 'net.ts')]);
    installPlanRevision(writer, revised, v3, {
      reason: 'refine again', triggerUnit: 'parser', maxReplansPerUnit: 2, maxGlobalReplans: 5, validate: candidate => candidate,
    });
    const v4 = makePlan([unitSpec('core', 'core.ts'), unitSpec('parser', 'parser.ts', ['core'], 'parser v4'), unitSpec('net', 'net.ts')]);
    expect(() => installPlanRevision(writer, v3, v4, {
      reason: 'over budget', triggerUnit: 'parser', maxReplansPerUnit: 2, maxGlobalReplans: 5, validate: candidate => candidate,
    })).toThrow(ReplanBudgetExhausted);
  } finally {
    db.close();
  }
});

it('classifies edge-only changes as reverify and rejects inverted SCIP edges without seamBreak', () => {
  const spec = config();
  const db = open(':memory:');
  try {
    const writer = claim(db, spec);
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
    const raw = makePlan([unitSpec('a', 'a.ts', ['b']), unitSpec('b', 'b.ts')]);
    const detached = makePlan([unitSpec('a', 'a.ts'), unitSpec('b', 'b.ts')]);
    expect(diffPlans(raw, detached).get('a')).toBe('reverify');
    const initial = validate(spec, src, raw, facts);
    recordPlanRevision(writer, { plan: initial, reason: 'initial' });

    const inverted = makePlan([unitSpec('a', 'a.ts'), unitSpec('b', 'b.ts', ['a'])]);
    expect(() => installPlanRevision(writer, initial, inverted, {
      reason: 'invert without seamBreak', triggerUnit: 'a', maxReplansPerUnit: 2, maxGlobalReplans: 5,
      validate: candidate => validate(spec, src, candidate, facts),
    })).toThrow(/seamBreak/);
    expect(latestPlanRevision(db)?.revision).toBe(1);

    const withBreak = makePlan([unitSpec('a', 'a.ts'), unitSpec('b', 'b.ts', ['a'])], [
      { from: 'a', to: 'b', obligation: 'compute', seams: [seamId(facts.edges[0])] },
    ]);
    const installed = installPlanRevision(writer, initial, withBreak, {
      reason: 'invert with seamBreak', triggerUnit: 'a', maxReplansPerUnit: 2, maxGlobalReplans: 5,
      validate: candidate => validate(spec, src, candidate, facts),
    });
    expect(installed.revision).toBe(2);
  } finally {
    db.close();
  }
});

it('canaries high-fan-out upstreams and respects disjoint unit roots', () => {
  const dependents = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(id => unitSpec(id, `${id}.ts`, ['core']));
  const plan = makePlan([unitSpec('core', 'core.ts'), ...dependents]);
  expect(readyUnits(plan, new Set(), { canaryFanOutThreshold: 4, canaryCount: 1 }).map(u => u.id)).toEqual(['core']);
  expect(readyUnits(plan, new Set(['core']), { canaryFanOutThreshold: 4, canaryCount: 1 }).map(u => u.id)).toEqual(['d1']);
  expect(readyUnits(plan, new Set(['core', 'd1']), { canaryFanOutThreshold: 4, canaryCount: 1 }).map(u => u.id))
    .toEqual(['d2', 'd3', 'd4', 'd5', 'd6']);
  expect(readyUnits(plan, new Set(['core']), {
    canaryFanOutThreshold: 4, canaryCount: 1, allowed: new Set(['d2', 'd4']),
  }).map(u => u.id)).toEqual(['d2']);
});

it('detects wiring, evolves, mode, packageName, and obligation changes in diffPlans and canLandUnit', () => {
  const base = makePlan([unitSpec('core', 'core.ts')]);
  const wiringChanged = structuredClone(base);
  wiringChanged.units[0].wiring = { '.aamf-wiring/stub.go': 'package core' };
  expect(diffPlans(base, wiringChanged).get('core')).toBe('rebuild');

  const obligationChanged = structuredClone(base);
  obligationChanged.obligations[0].description = 'stricter behavior';
  expect(diffPlans(base, obligationChanged).get('core')).toBe('rebuild');
  expect(canLandUnit(base, obligationChanged, 'core')).toBe(false);
});

it('scopes plan_revisions and replan budgets per generation', () => {
  const spec = config();
  const db = open(':memory:');
  try {
    const gen1 = claim(db, spec);
    const initial = makePlan([unitSpec('core', 'core.ts')]);
    recordPlanRevision(gen1, { plan: initial, reason: 'initial' });
    const v2 = makePlan([unitSpec('core', 'core.ts', [], 'v2')]);
    installPlanRevision(gen1, initial, v2, {
      reason: 'replan 1', triggerUnit: 'core', maxReplansPerUnit: 1, maxGlobalReplans: 1, validate: candidate => candidate,
    });
    expect(() => installPlanRevision(gen1, v2, makePlan([unitSpec('core', 'core.ts', [], 'v3')]), {
      reason: 'over budget', triggerUnit: 'core', maxReplansPerUnit: 1, maxGlobalReplans: 1, validate: candidate => candidate,
    })).toThrow(ReplanBudgetExhausted);

    db.prepare('UPDATE run SET generation=2').run();
    const gen2 = { ...gen1, generation: 2 };
    expect(latestPlanRevision(db)).toBeUndefined();
    expect(listPlanRevisions(db)).toEqual([]);
    const fresh = recordPlanRevision(gen2, { plan: initial, reason: 'initial' });
    expect(fresh.parentRevision).toBeNull();
    const gen2v2 = installPlanRevision(gen2, initial, v2, {
      reason: 'gen2 replan', triggerUnit: 'core', maxReplansPerUnit: 1, maxGlobalReplans: 1, validate: candidate => candidate,
    });
    expect(gen2v2.revision).toBeGreaterThan(fresh.revision);
  } finally {
    db.close();
  }
});

it('marks consumer units for rebuild when a retired source reason changes while leaving unrelated units unchanged', () => {
  const spec = config();
  const src = { ...source, files: ['a.ts', 'b.ts', 'unsafe.java'] };
  const facts: Evidence = {
    lines: new Map([['a.ts', 5], ['b.ts', 5], ['unsafe.java', 5]]),
    declarations: new Map([
      ['a.ts', [{ id: symbolId('a.ts', { kind: 'function', name: 'fa', signature: null, startLine: 1 }), name: 'fa', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
      ['b.ts', [{ id: symbolId('b.ts', { kind: 'function', name: 'fb', signature: null, startLine: 1 }), name: 'fb', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
      ['unsafe.java', [{ id: symbolId('unsafe.java', { kind: 'function', name: 'alloc', signature: null, startLine: 1 }), name: 'alloc', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
    ]),
    edges: [{ kind: 'call', from: 'a.ts', to: 'unsafe.java', name: 'alloc', line: 2 }],
  };
  const initial = validate(spec, src, {
    ...makePlan([unitSpec('a', 'a.ts'), unitSpec('b', 'b.ts')]),
    retiredSources: [{ path: 'unsafe.java', reason: 'JVM Unsafe helper.' }],
  }, facts);
  const updated = validate(spec, src, mergePlanPatch(initial, {
    units: initial.units,
    retiredSources: [{ path: 'unsafe.java', reason: 'Updated rationale.' }],
  }), facts);
  const dispositions = diffPlans(initial, updated);
  expect(dispositions.get('a')).toBe('rebuild');
  expect(dispositions.get('b')).toBe('unchanged');
});

it('marks owning and consumer units for rebuild when a retired symbol reason changes while leaving unrelated units unchanged', () => {
  const spec = config();
  const src = { ...source, files: ['a.ts', 'b.ts', 'c.ts'] };
  const keepA = { id: symbolId('a.ts', { kind: 'function', name: 'keep', signature: null, startLine: 1 }), name: 'keep', kind: 'function', signature: null, startLine: 1, endLine: 5 };
  const dropA = { id: symbolId('a.ts', { kind: 'function', name: 'drop', signature: null, startLine: 6 }), name: 'drop', kind: 'function', signature: null, startLine: 6, endLine: 10 };
  const facts: Evidence = {
    lines: new Map([['a.ts', 10], ['b.ts', 5], ['c.ts', 5]]),
    declarations: new Map([
      ['a.ts', [keepA, dropA]],
      ['b.ts', [{ id: symbolId('b.ts', { kind: 'function', name: 'fb', signature: null, startLine: 1 }), name: 'fb', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
      ['c.ts', [{ id: symbolId('c.ts', { kind: 'function', name: 'fc', signature: null, startLine: 1 }), name: 'fc', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
    ]),
    edges: [{ kind: 'call', from: 'b.ts', to: 'a.ts', name: 'drop', line: 2 }],
  };
  const initial = validate(spec, src, {
    ...makePlan([unitSpec('a', 'a.ts'), unitSpec('b', 'b.ts'), unitSpec('c', 'c.ts')]),
    retiredSources: [{ path: 'a.ts', symbolId: dropA.id, reason: 'JVM helper.' }],
  }, facts);
  const updated = validate(spec, src, mergePlanPatch(initial, {
    units: initial.units,
    retiredSources: [{ path: 'a.ts', symbolId: dropA.id, reason: 'Updated rationale.' }],
  }), facts);
  const dispositions = diffPlans(initial, updated);
  expect(dispositions.get('a')).toBe('rebuild');
  expect(dispositions.get('b')).toBe('rebuild');
  expect(dispositions.get('c')).toBe('unchanged');
});
