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
  getSourceManifest,
  getTask,
  getUnit,
  listAttempts,
  listEvents,
  listTasks,
  listUnits,
  loadPlan,
  recordCheckpoint,
  recordEvent,
  resetUnitAndTasks,
  resolveSelector,
  savePlan,
  saveUnitTasks,
  setGuidanceActive,
  setOracleDigest,
  setOracleHead,
  setSourceBinding,
  startAttempt,
  syncConfigGuidance,
  syncOracleGuidance,
  totalTokensUsed,
  transitiveDependents,
  updateAttemptChecks,
  updateTask,
  updateTaskCommitsBatch,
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

    const loaded = loadPlan(db)!;
    expect(loaded.architecture).toBe(plan.architecture);
    expect(loaded.skippedSources).toEqual(plan.skippedSources);
    expect(loaded.units.map(u => ({
      id: u.id,
      root: u.root,
      contract: u.contract,
      dependsOn: u.dependsOn,
      tasks: u.tasks,
      sources: u.sources,
    }))).toEqual([
      { ...plan.units[0], sources: ['a.ts', 'b.ts'] },
      { ...plan.units[1], sources: ['c.ts'] },
      { ...plan.units[2], sources: ['main.ts'] },
    ]);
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
      db.prepare("INSERT INTO attempts(session_id, unit_id, scope, kind, role, started_at) VALUES(?, 'alpha', 'unit', 'task', 'invalid', 1)")
        .run(writer.session),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db.prepare("INSERT INTO attempts(session_id, scope, kind, role, started_at) VALUES(?, 'finalization', 'check', NULL, 1)")
        .run(writer.session),
    ).not.toThrow();

    expect(() =>
      db.prepare("INSERT INTO attempts(session_id, unit_id, scope, kind, started_at) VALUES(?, NULL, 'unit', 'check', 1)")
        .run(writer.session),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db.prepare("INSERT INTO attempts(session_id, unit_id, scope, kind, started_at) VALUES(?, 'alpha', 'setup', 'check', 1)")
        .run(writer.session),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db.prepare("INSERT INTO guidance(scope, target_id, body, created_at) VALUES('global', 'alpha', 'bad', 1)")
        .run(),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db.prepare("INSERT INTO guidance(scope, target_id, body, created_at) VALUES('unit', NULL, 'bad', 1)")
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });

  it('persists attempt scope, session capability events, and incremental updateAttemptChecks with revision bumps', () => {
    const spec = makeSpec('/tmp/store-checks-live', {
      target: {
        path: '/tmp/store-checks-live/target',
        language: 'rust',
        oracle: { command: 'echo oracle' },
      },
      checks: { review: 'task' },
    });
    using db = open(':memory:');
    const writer = claim(db, spec);

    const sessionEvent = listEvents(db).find(e => e.kind === 'session');
    expect(sessionEvent?.detail).toMatchObject({ hasOracle: true, reviewMode: 'task' });

    const checkId = startAttempt(writer, { scope: 'finalization', kind: 'check' });
    const revBefore = getRun(db)!.revision;
    updateAttemptChecks(writer, checkId, [
      { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 120, output: 'ok' },
    ]);
    expect(getRun(db)!.revision).toBe(revBefore + 1);
    expect(listAttempts(db)[0]?.scope).toBe('finalization');
    expect(listAttempts(db)[0]?.checks).toHaveLength(1);

    updateAttemptChecks(writer, checkId, []);
    expect(listAttempts(db)[0]?.checks).toEqual([]);

    expect(() =>
      db.prepare("INSERT INTO attempts(session_id, scope, kind, started_at) VALUES(?, 'bogus', 'check', 1)")
        .run(writer.session),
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

  it('prunes orphaned task-scoped guidance in saveUnitTasks while keeping surviving task, unit, and global guidance', () => {
    const spec = makeSpec('/tmp/store-save-unit-tasks', { guidance: ['Global rule'] });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const plan = makeMultiUnitPlan();
    savePlan(writer, plan);
    syncConfigGuidance(writer, spec.guidance);

    addGuidance(db, { scope: 'unit', targetId: 'alpha', body: 'Unit alpha rule' });
    addGuidance(db, { scope: 'task', targetId: 'alpha-a', body: 'Orphaned alpha-a rule' });
    addGuidance(db, { scope: 'task', targetId: 'alpha-b', body: 'Kept alpha-b rule' });
    addGuidance(db, { scope: 'task', targetId: 'beta-c', body: 'Other unit beta-c rule' });

    saveUnitTasks(writer, 'alpha', [
      { id: 'alpha-b', description: 'Keep B', sources: ['b.ts'], paths: ['src/alpha/b.js'], dependsOn: [] },
      { id: 'alpha-c', description: 'New C', sources: ['a.ts'], paths: ['src/alpha/c.js'], dependsOn: ['alpha-b'] },
    ]);

    const facts = readFacts(db)!;
    expect(facts.guidance.map(g => ({ scope: g.scope, targetId: g.targetId, body: g.body }))).toEqual([
      { scope: 'global', targetId: null, body: 'Global rule' },
      { scope: 'unit', targetId: 'alpha', body: 'Unit alpha rule' },
      { scope: 'task', targetId: 'alpha-b', body: 'Kept alpha-b rule' },
      { scope: 'task', targetId: 'beta-c', body: 'Other unit beta-c rule' },
    ]);
    expect(activeGuidanceFor(db, 'alpha', 'alpha-b')).toEqual([
      'Global rule',
      'Unit alpha rule',
      'Kept alpha-b rule',
    ]);
    expect(activeGuidanceFor(db, 'alpha', 'alpha-a')).toEqual([
      'Global rule',
      'Unit alpha rule',
    ]);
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

  it('preserves unit_deps across ON DELETE CASCADE, removes units, reorders units, and updates metadata on differential applyPlanUpdate', () => {
    const spec = makeSpec('/tmp/store-diff-plan');
    using db = open(':memory:');
    const writer = claim(db, spec);
    const plan = makeMultiUnitPlan();
    savePlan(writer, plan);
    const rev = { commit: 'e'.repeat(40), tree: 'f'.repeat(40) };

    addGuidance(db, { scope: 'unit', targetId: 'beta', body: 'beta rule' });
    addGuidance(db, { scope: 'task', targetId: 'beta-c', body: 'beta-c rule' });
    addGuidance(db, { scope: 'unit', targetId: 'app', body: 'app rule' });

    updateUnit(writer, 'app', {
      status: 'done',
      baseCommit: rev.commit,
      branch: rev,
      mergedCommit: rev.commit,
      repairAttempts: 1,
      reviewRounds: 2,
    });
    updateTask(writer, 'app-main', { status: 'done', baseCommit: rev.commit, commitSha: rev.commit, attempts: 2 });
    updateUnit(writer, 'alpha', { status: 'running', baseCommit: rev.commit });

    const nextPlan = {
      architecture: 'updated arch',
      skippedSources: [],
      units: [
        {
          ...plan.units[2]!,
          contract: 'updated app contract',
          dependsOn: ['alpha'],
        },
        {
          ...plan.units[0]!,
          contract: 'replanned alpha contract',
          tasks: [
            {
              id: 'alpha-v2',
              description: 'Replanned alpha task',
              sources: ['a.ts', 'b.ts'],
              paths: ['src/alpha.rs'],
              dependsOn: [],
            },
          ],
        },
      ],
    };

    applyPlanUpdate(writer, nextPlan, new Set(['app']));

    expect(listUnits(db).map(u => u.id)).toEqual(['app', 'alpha']);
    expect(getUnit(db, 'beta')).toBeUndefined();

    const appUnit = getUnit(db, 'app')!;
    expect(appUnit.status).toBe('done');
    expect(appUnit.repairAttempts).toBe(1);
    expect(appUnit.reviewRounds).toBe(2);
    expect(appUnit.orderIndex).toBe(0);
    expect(appUnit.contract).toBe('updated app contract');
    expect(appUnit.dependsOn).toEqual(['alpha']);
    expect(getTask(db, 'app-main')?.status).toBe('done');
    expect(getTask(db, 'app-main')?.attempts).toBe(2);

    const alphaUnit = getUnit(db, 'alpha')!;
    expect(alphaUnit.status).toBe('pending');
    expect(alphaUnit.orderIndex).toBe(1);
    expect(alphaUnit.contract).toBe('replanned alpha contract');
    expect(listTasks(db, 'alpha').map(t => t.id)).toEqual(['alpha-v2']);

    expect(activeGuidanceFor(db, 'app')).toEqual(['app rule']);
    expect(activeGuidanceFor(db, 'beta', 'beta-c')).toEqual([]);

    const prunedDepsPlan = {
      ...nextPlan,
      units: [
        { ...nextPlan.units[0]!, dependsOn: [] },
        nextPlan.units[1]!,
      ],
    };
    applyPlanUpdate(writer, prunedDepsPlan, new Set(['app', 'alpha']));
    expect(getUnit(db, 'app')?.dependsOn).toEqual([]);
  });

  it('fetches source_manifest lazily via getSourceManifest while omitting it from readRun', () => {
    const spec = makeSpec('/tmp/store-manifest');
    using db = open(':memory:');
    const writer = claim(db, spec);

    expect(getSourceManifest(db)).toBeNull();
    setSourceBinding(writer, { fingerprint: 'fp-1', manifest: '{"files":["a.ts"]}' });
    expect(getSourceManifest(db)).toBe('{"files":["a.ts"]}');

    const run = getRun(db)!;
    expect(run.sourceFingerprint).toBe('fp-1');
    expect('sourceManifest' in run).toBe(false);
    expect('sourceManifest' in readFacts(db)!.run).toBe(false);
  });

  it('resets unit and all its tasks atomically via resetUnitAndTasks without affecting other units', () => {
    const spec = makeSpec('/tmp/store-reset-unit');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    const rev = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };

    updateUnit(writer, 'alpha', {
      status: 'failed',
      baseCommit: rev.commit,
      branch: rev,
      mergedCommit: rev.commit,
      needsReverify: true,
      repairAttempts: 2,
      reviewRounds: 1,
    });
    updateTask(writer, 'alpha-a', { status: 'done', baseCommit: rev.commit, commitSha: rev.commit, attempts: 2 });
    updateTask(writer, 'alpha-b', { status: 'failed', baseCommit: rev.commit, attempts: 1 });
    updateUnit(writer, 'beta', { status: 'done', mergedCommit: rev.commit });
    updateTask(writer, 'beta-c', { status: 'done', commitSha: rev.commit, attempts: 1 });

    const resetIds = resetUnitAndTasks(writer, 'alpha');
    expect(resetIds).toEqual(['alpha-a', 'alpha-b']);

    const alpha = getUnit(db, 'alpha')!;
    expect(alpha.status).toBe('pending');
    expect(alpha.baseCommit).toBeNull();
    expect(alpha.branchCommit).toBeNull();
    expect(alpha.mergedCommit).toBeNull();
    expect(alpha.needsReverify).toBe(false);
    expect(alpha.repairAttempts).toBe(0);
    expect(alpha.reviewRounds).toBe(0);

    for (const task of listTasks(db, 'alpha')) {
      expect(task.status).toBe('pending');
      expect(task.baseCommit).toBeNull();
      expect(task.commitSha).toBeNull();
      expect(task.attempts).toBe(0);
    }

    expect(getUnit(db, 'beta')?.status).toBe('done');
    expect(getTask(db, 'beta-c')?.status).toBe('done');
    expect(() => resetUnitAndTasks(writer, 'unknown-unit')).toThrow('Unknown unit: unknown-unit');
  });

  it('updates task commits in batch and rolls back on unknown task ID', () => {
    const spec = makeSpec('/tmp/store-batch-commits');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());

    const revBefore = getRun(db)!.revision;
    updateTaskCommitsBatch(writer, []);
    expect(getRun(db)!.revision).toBe(revBefore);

    updateTask(writer, 'alpha-a', { baseCommit: '1'.repeat(40), commitSha: '2'.repeat(40) });
    updateTask(writer, 'alpha-b', { baseCommit: '1'.repeat(40), commitSha: '2'.repeat(40) });
    updateTask(writer, 'beta-c', { baseCommit: '1'.repeat(40), commitSha: '2'.repeat(40) });

    updateTaskCommitsBatch(writer, [
      { id: 'alpha-a', baseCommit: '3'.repeat(40), commitSha: '4'.repeat(40) },
      { id: 'alpha-b', baseCommit: '5'.repeat(40) },
      { id: 'beta-c', commitSha: '6'.repeat(40) },
    ]);

    expect(getTask(db, 'alpha-a')?.baseCommit).toBe('3'.repeat(40));
    expect(getTask(db, 'alpha-a')?.commitSha).toBe('4'.repeat(40));
    expect(getTask(db, 'alpha-b')?.baseCommit).toBe('5'.repeat(40));
    expect(getTask(db, 'alpha-b')?.commitSha).toBe('2'.repeat(40));
    expect(getTask(db, 'beta-c')?.baseCommit).toBe('1'.repeat(40));
    expect(getTask(db, 'beta-c')?.commitSha).toBe('6'.repeat(40));

    expect(() =>
      updateTaskCommitsBatch(writer, [
        { id: 'alpha-a', commitSha: '9'.repeat(40) },
        { id: 'missing-task', commitSha: '8'.repeat(40) },
      ]),
    ).toThrow('Unknown task: missing-task');
    expect(getTask(db, 'alpha-a')?.commitSha).toBe('4'.repeat(40));
  });

  it('scopes task dependencies in listTasks(db, unitId) to the requested unit', () => {
    const spec = makeSpec('/tmp/store-unit-tasks');
    using db = open(':memory:');
    const writer = claim(db, spec);
    const plan = makeMultiUnitPlan();
    plan.units[0]!.tasks[1]!.dependsOn.push('alpha-a');
    plan.units[1]!.tasks.push({
      id: 'beta-d',
      description: 'Second beta task',
      sources: ['c.ts'],
      paths: ['src/beta/d.js'],
      dependsOn: ['beta-c'],
    });
    savePlan(writer, plan);

    expect(listTasks(db, 'alpha').map(t => ({ id: t.id, dependsOn: t.dependsOn }))).toEqual([
      { id: 'alpha-a', dependsOn: [] },
      { id: 'alpha-b', dependsOn: ['alpha-a'] },
    ]);
    expect(listTasks(db, 'beta').map(t => ({ id: t.id, dependsOn: t.dependsOn }))).toEqual([
      { id: 'beta-c', dependsOn: [] },
      { id: 'beta-d', dependsOn: ['beta-c'] },
    ]);
    expect(listTasks(db, 'app').map(t => ({ id: t.id, dependsOn: t.dependsOn }))).toEqual([
      { id: 'app-main', dependsOn: [] },
    ]);
  });

  it('returns the most recent attempts in ascending order with listAttempts limit and clamps non-positive limits', () => {
    const spec = makeSpec('/tmp/store-attempt-limit');
    using db = open(':memory:');
    const writer = claim(db, spec);

    const a1 = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker' });
    const a2 = startAttempt(writer, { unitId: 'beta', taskId: 'beta-a', kind: 'task', role: 'worker' });
    const a3 = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker' });
    const a4 = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-b', kind: 'task', role: 'worker' });
    const a5 = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker' });

    expect(listAttempts(db, { limit: 2 }).map(a => a.id)).toEqual([a4, a5]);
    expect(listAttempts(db, { unitId: 'alpha', limit: 2 }).map(a => a.id)).toEqual([a4, a5]);
    expect(listAttempts(db, { unitId: 'alpha', taskId: 'alpha-a', limit: 2 }).map(a => a.id)).toEqual([a3, a5]);
    expect(listAttempts(db, { taskId: 'alpha-a', limit: 1 }).map(a => a.id)).toEqual([a5]);
    expect(listAttempts(db, { unitId: 'alpha', limit: 0 })).toEqual([]);
    expect(listAttempts(db, { limit: -5 })).toEqual([]);
    expect(listAttempts(db, { unitId: 'beta', limit: 10 }).map(a => a.id)).toEqual([a2]);
    expect(listAttempts(db).map(a => a.id)).toEqual([a1, a2, a3, a4, a5]);
  });

  it('computes finishAttempt duration_ms inline when omitted and honors explicit or clamped values', () => {
    const spec = makeSpec('/tmp/store-finish-duration');
    using db = open(':memory:');
    const writer = claim(db, spec);

    const a1 = startAttempt(writer, { unitId: 'alpha', kind: 'check' });
    db.prepare('UPDATE attempts SET started_at = ? WHERE id = ?').run(Date.now() - 250, a1);
    finishAttempt(writer, a1, { status: 'passed' });
    const r1 = listAttempts(db, { unitId: 'alpha' }).find(a => a.id === a1)!;
    expect(r1.endedAt).not.toBeNull();
    expect(r1.durationMs).toBe(r1.endedAt! - r1.startedAt);
    expect(r1.durationMs!).toBeGreaterThanOrEqual(250);

    const a2 = startAttempt(writer, { unitId: 'alpha', kind: 'check' });
    finishAttempt(writer, a2, { status: 'passed', durationMs: 42 });
    const r2 = listAttempts(db, { unitId: 'alpha' }).find(a => a.id === a2)!;
    expect(r2.durationMs).toBe(42);

    const a3 = startAttempt(writer, { unitId: 'alpha', kind: 'check' });
    db.prepare('UPDATE attempts SET started_at = ? WHERE id = ?').run(Date.now() + 60_000, a3);
    finishAttempt(writer, a3, { status: 'failed' });
    const r3 = listAttempts(db, { unitId: 'alpha' }).find(a => a.id === a3)!;
    expect(r3.durationMs).toBe(0);
  });

  it('isolates oracle and migration plans, units, attempts, checkpoints, oracle digest, and origin=oracle guidance', () => {
    const spec = makeSpec('/tmp/store-oracle-stage', { guidance: ['Config rule'] });
    using db = open(':memory:');
    const writer = claim(db, spec);
    syncConfigGuidance(writer, spec.guidance);

    const oraclePlan = {
      architecture: 'Oracle differential suite layout',
      skippedSources: [],
      units: [
        {
          id: 'oracle-smoke',
          root: 'suites/smoke',
          contract: 'Smoke parity',
          dependsOn: [],
          sources: ['a.ts'],
          tasks: [],
        },
      ],
    };
    savePlan(writer, oraclePlan, 'oracle');
    setOracleHead(writer, { commit: '1'.repeat(40), tree: '2'.repeat(40) });
    setOracleDigest(writer, 'digest-abc');
    syncOracleGuidance(writer, ['Oracle invariant A', 'Oracle invariant B']);
    recordCheckpoint(writer, {
      name: 'oracle',
      stage: 1,
      repo: 'oracle',
      revision: { commit: '1'.repeat(40), tree: '2'.repeat(40) },
    });

    const migrationPlan = makeMultiUnitPlan();
    savePlan(writer, migrationPlan, 'migration');

    expect(loadPlan(db, 'oracle')?.architecture).toBe('Oracle differential suite layout');
    expect(loadPlan(db, 'oracle')?.units.map(u => u.id)).toEqual(['oracle-smoke']);
    expect(loadPlan(db, 'migration')?.units.map(u => u.id)).toEqual(['alpha', 'beta', 'app']);
    expect(listUnits(db, 'oracle').map(u => ({ id: u.id, stage: u.stage }))).toEqual([
      { id: 'oracle-smoke', stage: 'oracle' },
    ]);
    expect(listUnits(db, 'migration').map(u => ({ id: u.id, stage: u.stage }))).toEqual([
      { id: 'alpha', stage: 'migration' },
      { id: 'beta', stage: 'migration' },
      { id: 'app', stage: 'migration' },
    ]);

    const oracleStageAttempt = startAttempt(writer, { scope: 'oracle', kind: 'plan', role: 'planner' });
    const oracleUnitAttempt = startAttempt(writer, { scope: 'oracle-unit', unitId: 'oracle-smoke', kind: 'task', role: 'worker' });
    finishAttempt(writer, oracleStageAttempt, { status: 'passed' });
    finishAttempt(writer, oracleUnitAttempt, { status: 'passed' });

    expect(activeGuidanceFor(db)).toEqual(['Config rule', 'Oracle invariant A', 'Oracle invariant B']);
    expect(activeGuidanceFor(db, undefined, undefined, { excludeOracle: true })).toEqual(['Config rule']);

    const run = getRun(db)!;
    expect(run.oracleHeadCommit).toBe('1'.repeat(40));
    expect(run.oracleDigest).toBe('digest-abc');
    expect(run.oracleArchitecture).toBe('Oracle differential suite layout');
    expect(readFacts(db)!.checkpoints.find(c => c.name === 'oracle')?.repo).toBe('oracle');
  });
});
