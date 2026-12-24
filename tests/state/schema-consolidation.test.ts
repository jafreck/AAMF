import { expect, it } from 'vitest';
import { proposal } from '../../src/contracts.ts';
import { accept, invalidate, prepareInvalidation } from '../../src/state/accept.ts';
import { accepted, required } from '../../src/state/identity.ts';
import { recordEvent } from '../../src/state/operator.ts';
import { latestPlanRevision, recordPlanRevision } from '../../src/state/plan-revisions.ts';
import { queryRun } from '../../src/state/read-model.ts';
import { claim, open } from '../../src/state/schema.ts';
import { begin, recordCandidate } from '../../src/state/work.ts';
import { fixture, publish } from '../helpers/ledger.ts';
import { unitFixture } from '../helpers/unit-ledger.ts';

it('uses exactly 13 consolidated strict tables with no legacy views', () => {
  using db = open(':memory:');
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(row => String(row.name));
  expect(tables).toEqual([
    'assignments',
    'attempts',
    'convergence_rounds',
    'decisions',
    'findings',
    'invocations',
    'operator_log',
    'plan_revisions',
    'run',
    'sessions',
    'unit_state',
    'verifications',
    'work_items',
  ]);
  const views = db.prepare("SELECT name FROM sqlite_schema WHERE type='view'").all();
  expect(views).toEqual([]);
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(200);
});

it('enforces immutability triggers across source, decision lineage, and recovery intents', () => {
  const { db, writer, candidate } = fixture();
  const edit = candidate('check');
  edit.check();
  const decision = accept(writer, edit.input, publish);
  expect(() => db.exec("UPDATE run SET source_json='{}'")).toThrow(/Immutable source/);
  expect(() => db.exec('DELETE FROM decisions')).toThrow(/Immutable decision/);
  expect(() => db.prepare("UPDATE decisions SET lineage_json='{\"units\":[\"x\"]}' WHERE id=?").run(decision.id))
    .toThrow(/Immutable decision/);
  prepareInvalidation(writer, { rewind: 'init' });
  expect(() => db.exec("UPDATE operator_log SET payload_json='{}' WHERE kind='recovery_intent'"))
    .toThrow(/Immutable recovery selection/);
});

it('records append-only operator events and preserves plan revisions and unit state across session crash', () => {
  const { db, writer, publishUnit, skeleton } = unitFixture();
  const published = publishUnit('a');
  recordEvent(writer, 'unit:a', { state: 'done', revision: 1 });
  const rev = recordPlanRevision(writer, {
    plan: proposal.parse({
      architecture: 'revised',
      finalization: { tests: ['t.test.ts'], documentation: ['README.md'] },
      obligations: [{ id: 'same', description: 'same behavior' }],
      units: [{ id: 'a', mode: 'serial', root: 'a', contract: 'a', tasks: [
        { id: 'a', description: 'a', sources: ['a'], paths: ['a'], obligations: ['same'] },
      ] }],
    }),
    reason: 'adaptive replan',
    triggerUnit: 'a',
  });
  expect(rev.revision).toBeGreaterThan(0);

  const resumed = claim(db, {}, 'init');
  expect(latestPlanRevision(db)?.revision).toBe(rev.revision);
  expect(required(db)).toEqual(published);
  expect(accepted(db, 'publish:a')).toEqual(published);

  const events = db.prepare("SELECT key,payload_json FROM operator_log WHERE kind='event'").all();
  expect(events).toEqual([{ key: 'unit:a', payload_json: '{"state":"done","revision":1}' }]);

  const facts = queryRun(db).dashboard.bootstrap();
  expect(facts.head).toMatchObject({ id: published.id });
  expect(facts.decisions.some(d => d.id === published.id)).toBe(true);
  expect(facts.decisions.some(d => d.id === skeleton.id)).toBe(true);

  const leaf = begin(resumed, {
    stage: 3, name: 'task:b', stream: 'leaf:b', base: published, policy: 'defer-audit', scope: ['b'], dependencies: [],
  });
  recordCandidate(resumed, leaf, { commit: 'leaf-b', tree: 'tree-b' }, { commit: 'leaf-b', tree: 'tree-b' });
  invalidate(resumed, { rewind: 'skeleton' });
  expect(required(db)).toEqual(skeleton);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
