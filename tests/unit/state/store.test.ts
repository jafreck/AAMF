import { describe, expect, it } from 'vitest';
import { isSqliteBusyError } from '../../../src/advisory-lock.ts';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import {
  activeGuidanceFor,
  addGuidance,
  applyPlanUpdate,
  finishAttempt,
  getRun,
  getTask,
  getUnit,
  listAttempts,
  listEvents,
  loadPlan,
  recordCheckpoint,
  recordEvent,
  resolveSelector,
  savePlan,
  setGuidanceActive,
  setOracleDigest,
  startAttempt,
  syncConfigGuidance,
  syncOracleGuidance,
  totalTokensUsed,
  transitiveDependents,
  updateTask,
  updateUnit,
} from '../../../src/state/store.ts';
import { atomic } from '../../../src/state/transaction.ts';
import { makeMultiUnitPlan, makeSpec } from '../../shared/fixtures.ts';

describe('relational SQLite plan and guidance store', () => {
  it('persists relational plan rows, scoped guidance, attempts, and checkpoints', () => {
    const spec = makeSpec('/tmp/store-test', { guidance: ['Global rule A'] });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const plan = makeMultiUnitPlan();
    plan.units[0]!.tasks[1]!.dependsOn.push('alpha-a');
    savePlan(writer, plan);
    expect(getTask(db, 'alpha-b')?.dependsOn).toEqual(['alpha-a']);
    syncConfigGuidance(writer, spec.guidance);

    expect(loadPlan(db)).toEqual(plan);
    expect(getUnit(db, 'app')?.dependsOn).toEqual(['alpha', 'beta']);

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
    expect(totalTokensUsed(db)).toBe(1200);
    expect(resolveSelector(db, 'alpha-a')).toEqual({ kind: 'task', unitId: 'alpha', taskId: 'alpha-a' });
    expect(resolveSelector(db, 'unit:alpha')).toEqual({ kind: 'unit', unitId: 'alpha' });
  });

  it('filters listAttempts by combined unitId and taskId without dropping unitId', () => {
    const spec = makeSpec('/tmp/store-attempts');
    using db = open(':memory:');
    const writer = claim(db, spec);

    const a1 = startAttempt(writer, { unitId: 'alpha', taskId: 'shared-task', kind: 'task', role: 'worker' });
    const a2 = startAttempt(writer, { unitId: 'beta', taskId: 'shared-task', kind: 'task', role: 'worker' });
    const a3 = startAttempt(writer, { unitId: 'alpha', taskId: 'other-task', kind: 'task', role: 'worker' });

    expect(listAttempts(db, { unitId: 'alpha', taskId: 'shared-task' }).map(a => a.id)).toEqual([a1]);
    expect(listAttempts(db, { unitId: 'beta', taskId: 'shared-task' }).map(a => a.id)).toEqual([a2]);
    expect(listAttempts(db, { unitId: 'alpha' }).map(a => a.id)).toEqual([a1, a3]);
    expect(listAttempts(db, { taskId: 'shared-task' }).map(a => a.id)).toEqual([a1, a2]);
    expect(listAttempts(db).map(a => a.id)).toEqual([a1, a2, a3]);
  });

  it('clears stale run error and resets stale failed/cancelled/running status on claim while preserving resting statuses', () => {
    const spec = makeSpec('/tmp/store-claim');
    using db = open(':memory:');

    const w1 = claim(db, spec);
    finish(w1, 'failed', 'previous crash');
    expect(getRun(db)?.status).toBe('failed');
    expect(getRun(db)?.error).toBe('previous crash');

    const w2 = claim(db, spec);
    expect(getRun(db)?.status).toBe('paused');
    expect(getRun(db)?.error).toBeNull();

    finish(w2, 'cancelled', 'user aborted');
    claim(db, spec);
    expect(getRun(db)?.status).toBe('paused');
    expect(getRun(db)?.error).toBeNull();

    db.prepare("UPDATE runs SET status = 'running', error = 'stale'").run();
    const w4 = claim(db, spec);
    expect(getRun(db)?.status).toBe('paused');
    expect(getRun(db)?.error).toBeNull();

    savePlan(w4, makeMultiUnitPlan());
    finish(w4, 'planned');
    claim(db, spec);
    expect(getRun(db)?.status).toBe('planned');
    expect(getRun(db)?.error).toBeNull();
  });

  it('advances runs.updated_at whenever atomic commits data changes', () => {
    const spec = makeSpec('/tmp/store-atomic');
    using db = open(':memory:');
    claim(db, spec);

    db.prepare('UPDATE runs SET updated_at = 1').run();
    const revBefore = getRun(db)!.revision;
    atomic(db, () => {
      db.prepare("INSERT INTO events(kind, target, created_at) VALUES('guidance', 'global', 1)").run();
    });
    const after = getRun(db)!;
    expect(after.revision).toBe(revBefore + 1);
    expect(after.updatedAt).toBeGreaterThan(1);
  });

  it('preserves selected unit and task progress across applyPlanUpdate and records events', () => {
    const spec = makeSpec('/tmp/store-plan-update');
    using db = open(':memory:');
    const writer = claim(db, spec);
    const plan = makeMultiUnitPlan();
    plan.units[0]!.tasks[1]!.dependsOn.push('alpha-a');
    savePlan(writer, plan);
    expect(getTask(db, 'alpha-b')?.dependsOn).toEqual(['alpha-a']);
    const rev = { commit: 'c'.repeat(40), tree: 'd'.repeat(40) };

    updateUnit(writer, 'alpha', {
      status: 'done',
      baseCommit: rev.commit,
      branch: rev,
      mergedCommit: rev.commit,
      needsReverify: true,
      repairAttempts: 2,
      reviewRounds: 1,
    });
    updateTask(writer, 'alpha-a', { status: 'done', baseCommit: rev.commit, commitSha: rev.commit, attempts: 3 });

    applyPlanUpdate(writer, plan, new Set(['alpha']));
    expect(getUnit(db, 'alpha')?.status).toBe('done');
    expect(getTask(db, 'alpha-a')?.status).toBe('done');
    expect(getUnit(db, 'beta')?.status).toBe('pending');

    const eventId = recordEvent(db, { kind: 'undo', target: 'unit:alpha' });
    expect(listEvents(db).find(e => e.id === eventId)?.target).toBe('unit:alpha');

    finish(writer, 'paused');
    expect(() => updateUnit(writer, 'alpha', { status: 'paused' })).toThrow('Stale migration writer session');
  });

  it('enforces schema CHECK constraints on attempts.role and guidance scope/target_id', () => {
    const spec = makeSpec('/tmp/store-checks');
    using db = open(':memory:');
    const writer = claim(db, spec);

    expect(() =>
      db.prepare("INSERT INTO attempts(session_id, kind, role, started_at) VALUES(?, 'task', 'invalid', 1)")
        .run(writer.session),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db.prepare("INSERT INTO attempts(session_id, kind, role, started_at) VALUES(?, 'check', NULL, 1)")
        .run(writer.session),
    ).not.toThrow();

    expect(() =>
      db.prepare("INSERT INTO guidance(scope, target_id, body, created_at) VALUES('global', 'alpha', 'bad', 1)")
        .run(),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db.prepare("INSERT INTO guidance(scope, target_id, body, created_at) VALUES('unit', NULL, 'bad', 1)")
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });

  it('classifies SQLite busy and locked error codes including extended codes', () => {
    expect(isSqliteBusyError({ errcode: 5 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 6 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 261 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 262 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 10 })).toBe(false);
    expect(isSqliteBusyError({ errcode: 14 })).toBe(false);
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

  it('persists schema 301 oracle_digest, origin=oracle guidance, oracle-* attempts, and oracle events', () => {
    const spec = makeSpec('/tmp/store-oracle-301');
    using db = open(':memory:');
    const writer = claim(db, spec);

    setOracleDigest(writer, 'sha256:oracle123');
    syncOracleGuidance(writer, ['Oracle invariant A', 'Oracle invariant B']);
    expect(activeGuidanceFor(db)).toEqual(['Oracle invariant A', 'Oracle invariant B']);
    syncOracleGuidance(writer, ['Oracle invariant B']);
    expect(activeGuidanceFor(db)).toEqual(['Oracle invariant B']);

    for (const kind of ['oracle-plan', 'oracle-work', 'oracle-certify', 'oracle-review'] as const) {
      const id = startAttempt(writer, { kind, role: kind === 'oracle-certify' ? null : 'worker' });
      finishAttempt(writer, id, { status: 'passed', summary: kind });
    }
    recordEvent(db, {
      sessionId: writer.session,
      kind: 'oracle',
      target: '/tmp/oracle',
      detail: { archetype: 'cli', status: 'certified' },
    });

    const facts = readFacts(db)!;
    expect(facts.run.oracleDigest).toBe('sha256:oracle123');
    expect(facts.guidance.some(g => g.origin === 'oracle' && g.active)).toBe(true);
    expect(facts.attempts.map(a => a.kind)).toEqual([
      'oracle-plan',
      'oracle-work',
      'oracle-certify',
      'oracle-review',
    ]);
    expect(facts.events.some(e => e.kind === 'oracle')).toBe(true);
  });
});
