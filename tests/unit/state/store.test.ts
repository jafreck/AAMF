import { describe, expect, it } from 'vitest';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import {
  activeGuidanceFor,
  addGuidance,
  finishAttempt,
  loadPlan,
  recordCheckpoint,
  resolveSelector,
  savePlan,
  setGuidanceActive,
  startAttempt,
  syncConfigGuidance,
  transitiveDependents,
} from '../../../src/state/store.ts';
import { makeMultiUnitPlan, makeSpec } from '../../shared/fixtures.ts';

describe('relational SQLite plan and guidance store', () => {
  it('persists relational plan rows, scoped guidance, attempts, and checkpoints', () => {
    const spec = makeSpec('/tmp/store-test', { guidance: ['Global rule A'] });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const plan = makeMultiUnitPlan();
    savePlan(writer, plan);
    syncConfigGuidance(writer, spec.guidance);

    expect(loadPlan(db)).toEqual(plan);

    const unitG = addGuidance(db, { scope: 'unit', targetId: 'alpha', body: 'Keep alpha pure' });
    const taskG = addGuidance(db, { scope: 'task', targetId: 'alpha-a', body: 'Use Map for lookup' });

    expect(activeGuidanceFor(db, 'alpha', 'alpha-a')).toEqual([
      'Global rule A',
      'Keep alpha pure',
      'Use Map for lookup',
    ]);
    expect(activeGuidanceFor(db, 'beta')).toEqual(['Global rule A']);

    syncConfigGuidance(writer, ['Global rule B']);
    expect(activeGuidanceFor(db, 'beta')).toEqual(['Global rule B']);
    syncConfigGuidance(writer, ['Global rule A']);
    expect(activeGuidanceFor(db, 'beta')).toEqual(['Global rule A']);

    setGuidanceActive(db, unitG.id, false);
    expect(activeGuidanceFor(db, 'alpha', 'alpha-a')).toEqual([
      'Global rule A',
      'Use Map for lookup',
    ]);
    expect(taskG.active).toBe(true);

    const attemptId = startAttempt(writer, {
      unitId: 'alpha',
      taskId: 'alpha-a',
      kind: 'task',
      role: 'worker',
      model: 'sonnet',
    });
    finishAttempt(writer, attemptId, {
      status: 'passed',
      summary: 'Implemented alpha-a',
      usage: { input: 1000, output: 200, cost: 0.015 },
    });
    recordCheckpoint(writer, {
      name: 'unit:alpha',
      stage: 3,
      revision: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
      unitId: 'alpha',
    });
    finish(writer, 'completed');

    const facts = readFacts(db)!;
    expect(facts.units).toHaveLength(3);
    expect(facts.tasks).toHaveLength(4);
    expect(facts.guidance).toHaveLength(4);
    expect(facts.totals.calls).toBe(1);
    expect(facts.totals.inputTokens).toBe(1000);
    expect(facts.totals.cost).toBeCloseTo(0.015);
    expect(resolveSelector(db, 'alpha-a')).toEqual({ kind: 'task', unitId: 'alpha', taskId: 'alpha-a' });
    expect(resolveSelector(db, 'unit:alpha')).toEqual({ kind: 'unit', unitId: 'alpha' });
  });

  it('computes transitive dependents across DAG edges', () => {
    const edges = new Map<string, readonly string[]>([
      ['alpha', []],
      ['beta', ['alpha']],
      ['gamma', ['beta']],
      ['unrelated', []],
    ]);
    expect([...transitiveDependents(edges, ['alpha'])].sort()).toEqual(['alpha', 'beta', 'gamma']);
  });
});
