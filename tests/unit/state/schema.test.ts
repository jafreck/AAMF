import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  atomic,
  claim,
  finish,
  hash,
  integer,
  open,
  snapshot,
  validate,
  write,
} from '../../../src/state/schema.ts';
import { recordProposal } from '../../../src/state/checkpoints.ts';
import { recordGateRuns, startStep } from '../../../src/state/execution.ts';
import type { Plan } from '../../../src/contracts.ts';

const expectedTables = [
  'checkpoints',
  'exports',
  'findings',
  'gate_runs',
  'git_objects',
  'invocations',
  'out_of_scope_edits',
  'plans',
  'runs',
  'sessions',
  'sources',
  'steps',
  'task_states',
  'unit_states',
];

const samplePlan: Plan = {
  architecture: 'clean layered architecture',
  units: [{
    id: 'core',
    root: 'src/core',
    contract: 'core primitives',
    dependsOn: [],
    tasks: [{
      id: 'core-types',
      description: 'define core types',
      sources: ['src/types.c'],
      paths: ['src/core/types.ts'],
      dependsOn: [],
      obligations: ['ob-1'],
    }],
  }],
  obligations: [{ id: 'ob-1', description: 'core behavior parity' }],
  finalization: { tests: ['tests/e2e.test.ts'], documentation: ['README.md'] },
};

describe('schema', () => {
  it('initializes exactly 14 STRICT tables, 0 triggers, and 0 views', () => {
    using db = open(':memory:');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    expect(version).toBe(SCHEMA_VERSION);

    const tables = db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map(row => String(row.name));
    expect(tables).toEqual(expectedTables);
    expect(tables).toHaveLength(14);

    const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").all();
    expect(triggers).toEqual([]);

    const views = db.prepare("SELECT name FROM sqlite_schema WHERE type='view'").all();
    expect(views).toEqual([]);

    expect(() => validate(db)).not.toThrow();
  });

  it('claims sessions, bumps revision on writes, and finishes cleanly', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'demo' });
    expect(writer.generation).toBe(1);
    expect(integer(db, 'SELECT revision n FROM runs')).toBe(1);

    const step = startStep(writer, { stage: 0, kind: 'init', name: 'init' });
    expect(step.id).toBeGreaterThan(0);
    const revAfterStep = integer(db, 'SELECT revision n FROM runs');
    expect(revAfterStep).toBe(2);

    finish(writer, 'completed');
    expect(integer(db, 'SELECT revision n FROM runs')).toBe(3);

    const run = db.prepare('SELECT owner FROM runs').get();
    expect(run?.owner).toBeNull();

    const session = db.prepare('SELECT outcome, ended FROM sessions WHERE id=?').get(writer.session);
    expect(session?.outcome).toBe('completed');
    expect(typeof session?.ended).toBe('number');

    expect(() => write(writer, () => null)).toThrow('Stale session or generation');
  });

  it('interrupts orphaned sessions, steps, and invocations on next claim', () => {
    using db = open(':memory:');
    const first = claim(db, { project: 'demo' });
    const step = startStep(first, { stage: 1, kind: 'plan', name: 'plan' });
    write(first, conn => {
      conn.prepare(
        "INSERT INTO invocations(id,step_id,role,model,prefix_hash,prompt_hash,started_at) VALUES('inv-1',?,'planner','m','p','h',?)",
      ).run(step.id, Date.now());
    });

    const second = claim(db, { project: 'demo' });
    expect(second.session).not.toBe(first.session);

    const oldSession = db.prepare('SELECT outcome, interrupted_at FROM sessions WHERE id=?').get(first.session);
    expect(oldSession?.outcome).toBe('interrupted');
    expect(typeof oldSession?.interrupted_at).toBe('number');

    const oldStep = db.prepare('SELECT outcome, ended_at FROM steps WHERE id=?').get(step.id);
    expect(oldStep?.outcome).toBe('interrupted');
    expect(typeof oldStep?.ended_at).toBe('number');

    const oldInv = db.prepare("SELECT error, ended_at FROM invocations WHERE id='inv-1'").get();
    expect(oldInv?.error).toBe('interrupted');
    expect(typeof oldInv?.ended_at).toBe('number');

    expect(() => write(first, () => null)).toThrow('Stale session or generation');
  });

  it('rejects configuration changes and guards stale generations', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'alpha' });
    expect(() => claim(db, { project: 'beta' })).toThrow('Migration configuration changed');
    expect(() => write({ ...writer, generation: 2 }, () => null)).toThrow('Stale session or generation');
  });

  it('enforces synchronous atomic and snapshot helpers and deterministic hash', () => {
    using db = open(':memory:');
    claim(db, { project: 'demo' });

    expect(hash({ b: 2, a: 1 })).toBe(hash({ a: 1, b: 2 }));

    expect(() => snapshot(db, () => Promise.resolve(1))).toThrow('Asynchronous snapshot');
    expect(() => atomic(db, () => Promise.resolve(1))).toThrow('Asynchronous transaction');

    const revBefore = integer(db, 'SELECT revision n FROM runs');
    const count = snapshot(db, conn => integer(conn, 'SELECT count(*) n FROM runs'));
    expect(count).toBe(1);
    expect(integer(db, 'SELECT revision n FROM runs')).toBe(revBefore);
  });

  it('validates finish closes open steps with matching outcome', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'demo' });
    const step = startStep(writer, { stage: 2, kind: 'scaffold', name: 'skeleton' });
    recordProposal(writer, { plan: samplePlan });
    recordGateRuns(writer, step.id, 'scaffold', [{
      name: 'build', passed: true, diagnostics: '', durationMs: 12,
    }]);
    finish(writer, 'cancelled', 'SIGINT');

    const row = db.prepare('SELECT outcome, error FROM steps WHERE id=?').get(step.id);
    expect(row).toEqual({ outcome: 'cancelled', error: 'SIGINT' });
  });
});
