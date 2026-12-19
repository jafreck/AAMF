import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { fixture } from '../helpers/ledger.ts';
import { assignment, unitFixture } from '../helpers/unit-ledger.ts';
import { fail, frozen } from '../../src/state/facts.ts';
import { openRunReader, queryRun, readReportFacts, readRunQueries, runAvailability, runCursor,
  validateCursor } from '../../src/state/read-model.ts';
import { claim, finish, open, write } from '../../src/state/schema.ts';
import { begin } from '../../src/state/work.ts';
import { recordSettlements, round } from '../../src/state/rounds.ts';

it('shares committed operational, dashboard and report facts and recorded assurance', () => {
  const { db, writer, publishUnit } = unitFixture();
  const published = publishUnit('a');
  const queries = queryRun(db);
  const marker = { runId: writer.runId, revision: Number(db.prepare('SELECT revision FROM run').get()?.revision) };
  const facts = queries.dashboard.bootstrap();
  expect(queries.marker).toEqual(marker);
  expect(queries.reports.facts()).toBe(facts);
  expect(readReportFacts(db)).toEqual(facts);
  expect(queries.operational.overview()).toMatchObject({
    marker, runId: writer.runId, revision: marker.revision, liveness: 'unknown', head: { id: published.id },
    counts: { units: 3, tasks: 3, obligations: 1 },
  });
  expect(queries.operational.units().items[0]).toMatchObject({ id: 'a', published: published.id, status: 'published' });
  expect(queries.operational.tasks().items.map(task => task.id)).toEqual(['a', 'b', 'c']);
  expect(queries.operational.obligations().items).toEqual([{
    name: 'same', description: 'same behavior', plan: frozen(db).id, source: 'source', status: null,
    witnessed: false, atHead: false, settlements: [],
  }]);
  expect(queries.operational.safePoints().items.at(-1)).toMatchObject({
    name: 'cut:a', acceptance: published.id, commit: published.commit, tree: published.tree, applicable: 1,
  });
  expect(queries.dashboard.timeline()).toEqual({ marker, items: facts.attempts });
  expect(queries.dashboard.history()).toEqual({ marker, items: facts.decisions });
  expect(queries.dashboard.convergence()).toEqual({ marker, items: facts.convergence });
  expect(queries.operational.cost()).toMatchObject({ marker, usage: facts.usage, bySession: facts.bySession,
    byRole: facts.byRole, byModel: facts.byModel });
});

it('binds reader markers to committed snapshots and rejects stale or mismatched cursors', ({ onTestFinished }) => {
  const file = `.state-query-${randomUUID()}.db`;
  const { db, writer } = fixture(file);
  onTestFinished(() => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const reader = openRunReader(file);
  const initial = reader.snapshot(queries => ({ marker: queries.marker, facts: queries.dashboard.bootstrap() }));
  expect(reader.marker()).toEqual(initial.marker);
  expect(reader.maybeMarker()).toEqual(initial.marker);
  expect(reader.availability()).toBe('ready');
  expect(reader.changed(initial.marker)).toBeNull();
  db.exec('BEGIN IMMEDIATE; UPDATE run SET revision=500');
  expect(reader.snapshot(queries => queries.marker)).toEqual(initial.marker);
  expect(reader.changed(initial.marker)).toBeNull();
  db.exec('ROLLBACK');
  const cursor = runCursor(initial.marker, 'timeline', '', 'id', 1);
  expect(reader.snapshot(queries => queries.dashboard.timeline(cursor).items)).toEqual(initial.facts.attempts.slice(1));
  expect(() => validateCursor(cursor, initial.marker, 'history')).toThrow(/cursor view/);
  expect(() => validateCursor(cursor, initial.marker, 'timeline', 'other')).toThrow(/cursor view/);
  const detached = readRunQueries(file);
  finish(writer, 'paused');
  const changed = reader.changed(initial.marker);
  expect(changed?.marker.revision).toBe(initial.marker.revision + 1);
  expect(changed?.dashboard.bootstrap().revision).toBe(changed?.marker.revision);
  expect(changed?.operational.overview().liveness).toBe('stopped');
  expect(() => validateCursor(cursor, changed!.marker, 'timeline')).toThrow(/Stale cursor/);
  expect(() => detached.dashboard.inspector([initial.facts.attempts[0].id])).toThrow(/Stale query revision/);
  expect(readRunQueries(file).reports.facts()).toEqual(changed?.reports.facts());
  expect(readReportFacts(file)).toEqual(changed?.reports.facts());
});

it('reports absence and uninitialized state without creating a ledger', ({ onTestFinished }) => {
  const file = `.state-query-${randomUUID()}.db`;
  onTestFinished(() => { for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true }); });
  const reader = openRunReader(file);
  expect(reader.availability()).toBe('absent');
  expect(reader.maybeMarker()).toBeNull();
  expect(reader.changed({ runId: 'missing', revision: 0 })).toBeNull();
  expect(() => reader.marker()).toThrow(/absent/);
  expect(() => reader.snapshot(queries => queries.marker)).toThrow(/absent/);
  expect(runAvailability(file)).toBe('absent');
  writeFileSync(file, '');
  expect(reader.availability()).toBe('uninitialized');
  expect(reader.maybeMarker()).toBeNull();
  expect(() => reader.marker()).toThrow(/uninitialized/);
  const db = open(file);
  db.close();
  expect(reader.availability()).toBe('uninitialized');
  const incompatible = new DatabaseSync(file);
  incompatible.exec('PRAGMA user_version=1');
  incompatible.close();
  expect(reader.availability()).toBe('unsupported');
});

it('persists prompt segment metadata and keeps invocation facts separate from metered usage', () => {
  const { db, writer, candidate, init } = fixture();
  const job = candidate('dispatch');
  const answer = assignment(writer, job.input, 'auditor', init);
  const segment = (sha256: string, bytes: number) => ({ sha256, bytes });
  const metadata = {
    backend: 'backend', job: 'audit' as const, jobId: 'auditor.audit' as const, toolsHash: 'tools', environmentHash: 'env',
    retry: 'initial' as const, sharedPrefix: 'shared', transportHash: 'wire',
    segments: { role: segment('role', 1), workspace: segment('workspace', 2), unit: segment('unit', 3),
      task: segment('task', 4), attempt: segment('attempt', 5) },
    selected: ['task', 'coverage'], omitted: ['optional'], locators: ['source:src/index.ts'],
  };
  const id = answer.accounting.start('prefix', 'model', 'prompt', metadata);
  const metered = { input: 10, output: 2, cacheRead: 3, cacheWrite: 1, cost: 0.5,
    coverage: 'partial' as const, costSource: 'provider', observedModel: 'reported' };
  answer.accounting.finish(id, metered);
  const queries = queryRun(db);
  expect(queries.dashboard.invocation(id)).toMatchObject({
    id, assignment: answer.id, attempt: job.input.attempt, model: 'model', input: 10, output: 2,
    cacheRead: 3, cacheWrite: 1, cost: 0.5, metadata, usage: metered, coverage: 'partial', costSource: 'provider',
    observedModel: 'reported',
  });
  expect(queries.operational.cost()).toMatchObject({
    calls: 1, input: { total: 10, samples: 1 }, output: { total: 2, samples: 1 },
    cacheRead: { total: 3, samples: 1 }, cacheWrite: { total: 1, samples: 1 }, cost: { total: 0.5, samples: 1 },
    coverage: { partial: 1 }, byModel: [{ key: 'model', calls: 1 }], byObservedModel: [{ key: 'reported', calls: 1 }],
  });
  expect(queries.dashboard.inspector([job.input.attempt])[0].assignments[0].invocations[0].metadata).toEqual(metadata);
  expect(db.prepare('SELECT metadata FROM invocations WHERE id=?').get(id)?.metadata).toBe(JSON.stringify(metadata));
});

it('exposes applicable recorded settlements with their plan and source binding', () => {
  const { db, writer, publishUnit } = unitFixture();
  const published = publishUnit('a');
  const plan = frozen(db).id;
  const job = begin(writer, { name: 'verdict-test', stage: 5, policy: 'verified', stream: 'private:verdict',
    base: published, plan, scope: ['.'], dependencies: [] });
  const answer = assignment(writer, job, 'auditor', published);
  const roundId = round(writer, 'verified', published, published, 1, { kind: 'verdict', plan });
  write(writer, tx => {
    tx.prepare('INSERT INTO shard_reviews VALUES(?,?,?,?)').run(roundId, 's', answer.id, 0);
    tx.prepare('INSERT INTO shard_uses VALUES(?,?,?)').run(roundId, 's', answer.id);
  });
  recordSettlements(writer, published.attempt, roundId, [{ id: 'same', shard: 's', kind: 'review', status: 'satisfied' }]);
  const queries = queryRun(db);
  const settlement = { attempt: published.attempt, round: roundId, obligation: 'same', shard: 's', kind: 'review',
    status: 'satisfied', hasWaiver: 0, generation: writer.generation, boundary: 'verified', base: published.id,
    commit: published.commit, subject: published.tree, plan, source: 'source', applicable: 1 };
  expect(queries.reports.facts().settlements).toEqual([settlement]);
  expect(queries.operational.obligations().items[0]).toMatchObject({ status: 'satisfied', source: 'source', settlements: [settlement] });
});

it('separates failed attempts, gates and invocations from unsettled receipts', () => {
  const { db, writer, candidate } = fixture();
  const job = candidate('failure');
  job.check(undefined, false);
  const subject = { commit: 'failure', tree: 'failure-tree' };
  const answer = assignment(writer, job.input, 'auditor', subject);
  const failed = answer.accounting.start('failed-prefix', 'model', 'failed-prompt');
  const pending = answer.accounting.start('pending-prefix', 'model', 'pending-prompt');
  const successful = answer.accounting.start('success-prefix', 'model', 'success-prompt');
  answer.accounting.finish(failed, { input: 1, output: 1 }, 'PRIVATE provider failure');
  answer.accounting.finish(successful, { input: 1, output: 1 });
  fail(writer, job.input, 'attempt failed', [{ id: 'gap', message: 'missing', paths: ['file'], obligations: [] }]);
  const queries = queryRun(db);
  const marker = queries.marker;
  const items = queries.operational.failures().items;
  expect(items).toHaveLength(4);
  expect(items[0]).toEqual({
    category: 'attempt', attempt: job.input.attempt, name: 'failure', generation: writer.generation, session: writer.session,
    outcome: 'failed', findings: ['gap'], conclusion: null,
  });
  expect(items[1]).toMatchObject({
    category: 'gate', attempt: job.input.attempt, name: 'failure', outcome: 'failed', gate: 'test', passed: 0,
    verification: expect.any(Number), durationMs: 1,
  });
  expect(items[2]).toMatchObject({
    category: 'invocation', attempt: job.input.attempt, name: 'failure', outcome: 'failed', status: 'failed',
    id: failed, assignment: answer.id, role: 'auditor', model: 'model', ended: expect.any(Number), hasError: 1,
  });
  expect(items[3]).toMatchObject({
    category: 'unsettled', attempt: job.input.attempt, name: 'failure', outcome: 'unsettled', status: 'unsettled',
    id: pending, assignment: answer.id, role: 'auditor', model: 'model', ended: null, hasError: 0,
  });
  expect(items.some(item => 'id' in item && item.id === successful)).toBe(false);
  expect(JSON.stringify(items)).not.toContain('PRIVATE');
  expect(queries.operational.overview().counts.failures).toBe(3);
  expect(queries.operational.failures(runCursor(marker, 'failures', '', 'id', 1))).toEqual({ marker, items: items.slice(1) });
  expect(queries.dashboard.bootstrap().gates.some(gate => gate.attempt === job.input.attempt && gate.passed === 0)).toBe(true);
  expect(queries.dashboard.bootstrap().invocations.some(call => call.id === pending && call.ended === null)).toBe(true);
  claim(db, {});
  const interrupted = queryRun(db).operational.failures().items.filter(item => 'id' in item && item.id === pending);
  expect(interrupted).toMatchObject([{ category: 'unsettled', ended: null, hasError: 1 }]);
  expect(queryRun(db).operational.overview().counts.failures).toBe(3);
});
