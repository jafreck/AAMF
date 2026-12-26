import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Plan } from '../../../src/contracts.ts';
import {
  activatePlan,
  recordCheckpoint,
  recordProposal,
  recordSource,
} from '../../../src/state/checkpoints.ts';
import {
  completeStep,
  initTaskState,
  initUnitState,
  recordFindings,
  recordGateRuns,
  recordInvocation,
  recordOutOfScopeEdits,
  startStep,
  updateTaskState,
  updateUnitState,
} from '../../../src/state/execution.ts';
import {
  CursorError,
  openRunReader,
  queryRun,
  readFacts,
  readReportFacts,
  runAvailability,
  runCursor,
} from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';

const plan: Plan = {
  architecture: 'simple',
  units: [{
    id: 'u1',
    root: 'src/u1',
    contract: 'u1 contract',
    dependsOn: [],
    tasks: [{
      id: 't1',
      description: 'task 1',
      sources: ['a.c'],
      paths: ['src/u1/a.ts'],
      dependsOn: [],
      obligations: ['ob-1'],
    }],
  }],
  obligations: [{ id: 'ob-1', description: 'parity' }],
  finalization: { tests: ['tests/e2e.test.ts'], documentation: ['README.md'] },
};

function populate(db: DatabaseSync) {
  const writer = claim(db, { project: 'rm' });
  recordSource(writer, { fingerprint: 'fp-1' });
  const prop = recordProposal(writer, { plan });
  activatePlan(writer, prop.revision);
  const cInit = recordCheckpoint(writer, { name: 'init', stage: 0, revision: { commit: 'c0', tree: 't0' } });
  const cUnit = recordCheckpoint(writer, { name: 'unit:u1', stage: 3, revision: { commit: 'c1', tree: 't1' }, parent: cInit.id });
  initUnitState(writer, 'u1', { commit: 'c0', tree: 't0' });
  initTaskState(writer, 'u1', 't1', { commit: 'c0', tree: 't0' });
  updateTaskState(writer, 'u1', 't1', { status: 'done', result: { commit: 'c1', tree: 't1' } });
  updateUnitState(writer, 'u1', { phase: 'done', current: { commit: 'c1', tree: 't1' }, merged: { commit: 'c1', tree: 't1' } });

  const s1 = startStep(writer, { stage: 3, kind: 'implement', name: 'task:t1', unitId: 'u1', taskId: 't1' });
  const inv1 = recordInvocation(writer, {
    id: 'inv-live',
    stepId: s1.id,
    role: 'implementer',
    job: 'task',
    model: 'model-a',
    prefixHash: 'p1',
    promptHash: 'h1',
    usage: { input: 100, output: 50, cost: 0.4, coverage: 'complete' },
  });
  recordOutOfScopeEdits(writer, s1.id, { unitId: 'u1', taskId: 't1' }, [
    { path: 'src/index.ts', justification: 'wire export' },
  ]);
  completeStep(writer, s1.id, { result: { commit: 'c1', tree: 't1' }, summary: 'done' });

  const s2 = startStep(writer, { stage: 3, kind: 'verify', name: 'verify:u1', unitId: 'u1' });
  recordGateRuns(writer, s2.id, 'unit', [
    { name: 'build', passed: true, severity: 'hard', diagnostics: '', durationMs: 30, exitCode: 0 },
  ], 'u1');
  recordFindings(writer, s2.id, { unitId: 'u1' }, [
    { code: 'f1', severity: 'minor', message: 'note', paths: ['src/u1/a.ts'], status: 'deferred', deferredToStage: 4 },
  ]);
  recordInvocation(writer, {
    id: 'inv-sim',
    stepId: s2.id,
    role: 'auditor',
    job: 'parity',
    model: 'model-b',
    prefixHash: 'p2',
    promptHash: 'h2',
    usage: { input: 20, output: 10, cost: 0, costSource: 'simulated', coverage: 'unknown' },
  });
  completeStep(writer, s2.id);

  return { writer, cUnit, s1, s2, inv1 };
}

describe('read-model', () => {
  it('projects run facts, step details, cost attribution, and pagination', () => {
    using db = open(':memory:');
    const { writer, cUnit, s1, s2, inv1 } = populate(db);

    const queries = queryRun(db);
    const facts = queries.facts();
    expect(readFacts(db)).toEqual(facts);
    expect(readReportFacts(db)).toEqual(facts);

    expect(facts.id).toBe(writer.runId);
    expect(facts.head?.id).toBe(cUnit.id);
    expect(facts.activePlan?.plan.architecture).toBe('simple');
    expect(facts.unitStates).toHaveLength(1);
    expect(facts.taskStates).toHaveLength(1);
    expect(facts.steps).toHaveLength(2);
    expect(facts.invocations).toHaveLength(2);
    expect(facts.outOfScopeEdits).toHaveLength(1);
    expect(facts.gateRuns).toHaveLength(1);
    expect(facts.findings).toHaveLength(1);

    expect(facts.usage.calls).toBe(2);
    expect(facts.usage.input.total).toBe(120);
    expect(facts.liveUsage.calls).toBe(1);
    expect(facts.simulatedCalls).toBe(1);
    expect(facts.coverage).toEqual({ complete: 1, partial: 0, estimated: 0, unknown: 1, unreported: 0 });
    expect(queries.cost().byRole.map(r => r.key)).toEqual(['auditor', 'implementer']);

    expect(queries.invocation(inv1.id)?.model).toBe('model-a');
    expect(queries.step(s1.id)?.outOfScopeEdits).toHaveLength(1);
    expect(queries.steps([s1.id, s2.id, 999])).toHaveLength(2);

    const page1 = queries.timeline(runCursor(0, 1));
    expect(page1.items).toHaveLength(1);
    expect(page1.total).toBe(2);
    expect(page1.nextOffset).toBe(1);

    const page2 = queries.timeline(runCursor(1, 1));
    expect(page2.items).toHaveLength(1);
    expect(page2.nextOffset).toBeNull();

    expect(() => runCursor(-1, 10)).toThrow(CursorError);
    expect(() => runCursor(0, 0)).toThrow(CursorError);
  });

  it('supports openRunReader change detection and runAvailability states', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aamf-read-model-'));
    try {
      const missing = join(dir, 'missing.db');
      expect(runAvailability(missing)).toBe('absent');
      expect(openRunReader(missing).maybeMarker()).toBeNull();

      const empty = join(dir, 'empty.db');
      const emptyConn = new DatabaseSync(empty);
      emptyConn.close();
      expect(runAvailability(empty)).toBe('uninitialized');

      const legacy = join(dir, 'legacy.db');
      const legacyConn = new DatabaseSync(legacy);
      legacyConn.exec('CREATE TABLE old(x INTEGER); PRAGMA user_version=114;');
      legacyConn.close();
      expect(runAvailability(legacy)).toBe('unsupported');

      const corrupt = join(dir, 'corrupt.db');
      writeFileSync(corrupt, 'not a sqlite file');
      expect(runAvailability(corrupt)).toBe('unreadable');

      const liveFile = join(dir, 'run.db');
      const db = open(liveFile);
      try {
        expect(runAvailability(liveFile)).toBe('uninitialized');
        const { writer } = populate(db);
        expect(runAvailability(liveFile)).toBe('ready');

        const reader = openRunReader(liveFile);
        expect(reader.availability()).toBe('ready');
        const m1 = reader.marker();
        expect(reader.maybeMarker()).toEqual(m1);
        expect(reader.changed(m1)).toBeNull();

        finish(writer, 'completed');
        const updated = reader.changed(m1);
        expect(updated).not.toBeNull();
        expect(updated!.marker.revision).toBeGreaterThan(m1.revision);
        expect(reader.snapshot(q => q.facts().sessions[0]?.outcome)).toBe('completed');
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
