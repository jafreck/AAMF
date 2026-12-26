import { describe, expect, it } from 'vitest';
import type { Plan } from '../../../src/contracts.ts';
import {
  activatePlan,
  activePlan,
  checkpoint,
  listCheckpoints,
  recordCheckpoint,
  recordProposal,
} from '../../../src/state/checkpoints.ts';
import {
  initTaskState,
  initUnitState,
  listTaskStates,
  listUnitStates,
  updateTaskState,
  updateUnitState,
} from '../../../src/state/execution.ts';
import {
  exportSource,
  listExports,
  matchingRun,
  previewRetry,
  previewRewind,
  recordAdoption,
  recordRetrySession,
  requestExport,
  retryGuidance,
  retryTarget,
  rewindRun,
  runIdentity,
  settleExport,
} from '../../../src/state/operator.ts';
import { claim, open } from '../../../src/state/schema.ts';

const dagPlan: Plan = {
  architecture: 'dag test',
  units: [
    {
      id: 'u1',
      root: 'src/u1',
      contract: 'u1',
      dependsOn: [],
      tasks: [
        { id: 't1', description: 't1', sources: ['a.c'], paths: ['src/u1/a.ts'], dependsOn: [], obligations: ['ob-1'] },
        { id: 't2', description: 't2', sources: ['b.c'], paths: ['src/u1/b.ts'], dependsOn: ['t1'], obligations: ['ob-1'] },
      ],
    },
    {
      id: 'u2',
      root: 'src/u2',
      contract: 'u2',
      dependsOn: ['u1'],
      tasks: [
        { id: 't3', description: 't3', sources: ['c.c'], paths: ['src/u2/c.ts'], dependsOn: [], obligations: ['ob-1'] },
      ],
    },
    {
      id: 'u3',
      root: 'src/u3',
      contract: 'u3',
      dependsOn: [],
      tasks: [
        { id: 't4', description: 't4', sources: ['d.c'], paths: ['src/u3/d.ts'], dependsOn: [], obligations: ['ob-1'] },
      ],
    },
  ],
  obligations: [{ id: 'ob-1', description: 'parity' }],
  finalization: { tests: ['tests/e2e.test.ts'], documentation: ['README.md'] },
};

function seedRun(db: ReturnType<typeof open>) {
  const writer = claim(db, { project: 'op' });
  const cInit = recordCheckpoint(writer, { name: 'init', stage: 0, revision: { commit: 'c0', tree: 't0' } });
  const prop = recordProposal(writer, { plan: dagPlan });
  activatePlan(writer, prop.revision);
  const cPlan = recordCheckpoint(writer, { name: 'plan', stage: 1, revision: { commit: 'c1', tree: 't1' }, parent: cInit.id });
  const cSkel = recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: { commit: 'c2', tree: 't2' }, parent: cPlan.id });

  initUnitState(writer, 'u1', { commit: 'c2', tree: 't2' });
  initTaskState(writer, 'u1', 't1', { commit: 'c2', tree: 't2' });
  updateTaskState(writer, 'u1', 't1', { status: 'done', result: { commit: 'c3a', tree: 't3a' } });
  initTaskState(writer, 'u1', 't2', { commit: 'c3a', tree: 't3a' });
  updateTaskState(writer, 'u1', 't2', { status: 'done', result: { commit: 'c3b', tree: 't3b' } });
  updateUnitState(writer, 'u1', { phase: 'done', current: { commit: 'c3b', tree: 't3b' }, merged: { commit: 'c3', tree: 't3' } });
  const cU1 = recordCheckpoint(writer, { name: 'unit:u1', stage: 3, revision: { commit: 'c3', tree: 't3' }, parent: cSkel.id });

  initUnitState(writer, 'u3', { commit: 'c2', tree: 't2' });
  initTaskState(writer, 'u3', 't4', { commit: 'c2', tree: 't2' });
  updateTaskState(writer, 'u3', 't4', { status: 'done', result: { commit: 'c4a', tree: 't4a' } });
  updateUnitState(writer, 'u3', { phase: 'done', current: { commit: 'c4a', tree: 't4a' }, merged: { commit: 'c4', tree: 't4' } });
  const cU3 = recordCheckpoint(writer, { name: 'unit:u3', stage: 3, revision: { commit: 'c4', tree: 't4' }, parent: cU1.id });

  initUnitState(writer, 'u2', { commit: 'c4', tree: 't4' });
  initTaskState(writer, 'u2', 't3', { commit: 'c4', tree: 't4' });
  updateTaskState(writer, 'u2', 't3', { status: 'done', result: { commit: 'c5a', tree: 't5a' } });
  updateUnitState(writer, 'u2', { phase: 'done', current: { commit: 'c5a', tree: 't5a' }, merged: { commit: 'c5', tree: 't5' } });
  const cU2 = recordCheckpoint(writer, { name: 'unit:u2', stage: 3, revision: { commit: 'c5', tree: 't5' }, parent: cU3.id });

  recordCheckpoint(writer, { name: 'oracle', stage: 4, revision: { commit: 'c6', tree: 't6' }, parent: cU2.id });
  return writer;
}

describe('operator transitions and exports', () => {
  it('reads run identity, matchingRun, and retry session guidance', () => {
    using db = open(':memory:');
    expect(runIdentity(db)).toBeUndefined();
    expect(() => matchingRun(db, { project: 'op' })).toThrow('No run to resume');

    const writer = claim(db, { project: 'op' });
    expect(matchingRun(db, { project: 'op' }).id).toBe(writer.runId);
    expect(() => matchingRun(db, { project: 'other' })).toThrow('Migration configuration changed');

    recordRetrySession(writer, 'unit:u1', 'frontier-model', ['fix edge case', 'preserve ordering']);
    expect(retryGuidance(db, writer.session)).toEqual(['fix edge case', 'preserve ordering']);
    expect(retryGuidance(db)).toEqual(['fix edge case', 'preserve ordering']);
  });

  it('resolves export sources and settles export requests', () => {
    using db = open(':memory:');
    seedRun(db);

    const head = exportSource(db, 'head');
    expect(head.name).toBe('oracle');
    expect(exportSource(db, 'safe:skeleton').name).toBe('skeleton');
    expect(exportSource(db, 'unit:u1').commit).toBe('c3');
    expect(exportSource(db, 'unit:u1@v1').commit).toBe('c3');
    expect(() => exportSource(db, 'unit:u1@v2')).toThrow('Unknown unit version');

    const req = requestExport(db, 'head', head, 'refs/heads/main', '0'.repeat(40));
    settleExport(db, req);
    expect(() => settleExport(db, req)).toThrow('Missing open export request');

    const exports = listExports(db, 'export');
    expect(exports).toHaveLength(1);
    expect(exports[0]).toMatchObject({ kind: 'export', ref: 'refs/heads/main', oid: 'c6', error: null });
    expect(exports[0]?.endedAt).not.toBeNull();
  });

  it('rewinds to a target checkpoint in a new generation', () => {
    using db = open(':memory:');
    const writer = seedRun(db);

    const preview = previewRewind(db, 'unit:u1');
    expect(preview.nextGeneration).toBe(2);
    expect(preview.preservedCheckpoints).toEqual(['init', 'plan', 'skeleton', 'unit:u1']);
    expect(preview.discardedCheckpoints).toEqual(['unit:u3', 'unit:u2', 'oracle']);
    expect(preview.preservedUnits).toEqual(['u1']);
    expect(preview.discardedUnits).toEqual(['u2', 'u3']);

    const next = rewindRun(writer, 'unit:u1');
    expect(next.generation).toBe(2);
    expect(runIdentity(db)?.generation).toBe(2);
    expect(listCheckpoints(db).map(c => c.name)).toEqual(['init', 'plan', 'skeleton', 'unit:u1']);
    expect(listUnitStates(db).map(u => u.unitId)).toEqual(['u1']);
    expect(listTaskStates(db, 'u1').map(t => t.taskId)).toEqual(['t1', 't2']);
    expect(activePlan(db)?.generation).toBe(2);
    expect(listExports(db, 'rewind')).toHaveLength(1);

    const toInit = rewindRun(next, 'init');
    expect(toInit.generation).toBe(3);
    expect(listCheckpoints(db).map(c => c.name)).toEqual(['init']);
    expect(activePlan(db)).toBeUndefined();
    expect(listUnitStates(db)).toEqual([]);
  });

  it('retries a unit while keeping unaffected units and checkpoints', () => {
    using db = open(':memory:');
    const writer = seedRun(db);

    const preview = previewRetry(db, 'unit:u1');
    expect(preview.targetKind).toBe('unit');
    expect(preview.invalidatedUnits).toEqual(['u1', 'u2']);
    expect(preview.preservedUnits).toEqual(['u3']);
    expect(preview.baseCheckpoint.name).toBe('unit:u3');

    const next = retryTarget(writer, 'unit:u1');
    expect(next.generation).toBe(2);
    expect(listCheckpoints(db).map(c => c.name)).toEqual(['init', 'plan', 'skeleton', 'unit:u3']);
    expect(listUnitStates(db).map(u => u.unitId)).toEqual(['u3']);
    expect(listExports(db, 'retry')).toHaveLength(1);
  });

  it('retries a task while preserving completed predecessor tasks and unaffected units', () => {
    using db = open(':memory:');
    const writer = seedRun(db);

    const preview = previewRetry(db, 'task:t2');
    expect(preview.targetKind).toBe('task');
    expect(preview.unitId).toBe('u1');
    expect(preview.taskId).toBe('t2');
    expect(preview.preservedTasks).toEqual(['t1']);
    expect(preview.invalidatedTasks).toEqual(['t2']);
    expect(preview.preservedUnits).toEqual(['u3']);
    expect(preview.invalidatedUnits).toEqual(['u1', 'u2']);

    const next = retryTarget(writer, 'task:t2');
    expect(next.generation).toBe(2);
    expect(listUnitStates(db).map(u => [u.unitId, u.phase])).toEqual([
      ['u1', 'tasks'],
      ['u3', 'done'],
    ]);
    expect(listTaskStates(db, 'u1').map(t => [t.taskId, t.status, t.resultOid])).toEqual([
      ['t1', 'done', 'c3a'],
      ['t2', 'pending', null],
    ]);
  });

  it('records operator adoption into a new generation', () => {
    using db = open(':memory:');
    const writer = seedRun(db);

    const adopted = recordAdoption(writer, {
      revision: { commit: 'c-adopt', tree: 't-adopt' },
      message: 'hotfix',
    });
    expect(adopted.writer.generation).toBe(2);
    expect(adopted.checkpoint.name).toBe('adopted');
    expect(checkpoint(db, 'adopted')?.commit).toBe('c-adopt');
    expect(listUnitStates(db)).toHaveLength(3);
    expect(listExports(db, 'adopt')).toHaveLength(1);
  });

  it('filters unit:<id>@vN exportSource lookups by generation', () => {
    using db = open(':memory:');
    const writer = seedRun(db);
    const next = retryTarget(writer, 'unit:u1');
    expect(exportSource(db, 'unit:u3@v1', 1).generation).toBe(1);
    expect(exportSource(db, 'unit:u3@v1', next.generation).generation).toBe(next.generation);
    expect(() => exportSource(db, 'unit:u1@v1', next.generation)).toThrow();
  });
});
