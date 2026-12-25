import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { fixture } from '../../shared/ledger.ts';
import { assignment, unitFixture } from '../../shared/unit-ledger.ts';
import { simulated } from '../../../src/agents/usage.ts';
import { markdown } from '../../../src/reporting/index.ts';
import { frozen } from '../../../src/state/identity.ts';
import { recordLimit } from '../../../src/state/operator.ts';
import { openRunReader, queryRun, readReportFacts, readRunQueries, runAvailability, runCursor,
  validateCursor } from '../../../src/state/read-model.ts';
import { claim, finish, open, write } from '../../../src/state/schema.ts';
import { begin, fail } from '../../../src/state/work.ts';
import { recordSettlements, round } from '../../../src/state/rounds.ts';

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
  const file = join(tmpdir(), `aamf-state-query-${randomUUID()}.db`);
  onTestFinished(() => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const { db, writer } = fixture(file);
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
});

it('reports absence and uninitialized state without creating a ledger', ({ onTestFinished }) => {
  const file = join(tmpdir(), `aamf-state-query-${randomUUID()}.db`);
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

it('validates same-version schema drift before unchanged markers without changing baseline corruption behavior', ({ onTestFinished }) => {
  const file = join(tmpdir(), `aamf-state-query-${randomUUID()}.db`);
  onTestFinished(() => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const { db } = fixture(file);
  const reader = openRunReader(file);
  const marker = reader.marker();
  db.exec('CREATE INDEX drift ON invocations(model)');
  expect(reader.availability()).toBe('unsupported');
  expect(() => reader.changed(marker)).toThrow(/Incompatible/);
  expect(() => reader.snapshot(queries => queries.marker)).toThrow(/Incompatible/);
  db.exec('DROP INDEX drift');
  expect(reader.changed(marker)).toBeNull();
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO effects VALUES(999,'head'); PRAGMA foreign_keys=ON");
  expect(reader.availability()).toBe('unreadable');
  expect(reader.changed(marker)).toBeNull();
  expect(() => reader.snapshot(queries => queries.marker)).toThrow(/Corrupt/);
  expect(() => reader.changed({ ...marker, revision: marker.revision + 1 })).toThrow(/Corrupt/);
  db.exec('PRAGMA user_version=0');
  expect(() => reader.changed(marker)).toThrow(/Incompatible/);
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
    coverage: 'partial' as const, costSource: 'provider' as const, observedModel: 'reported' };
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

it('persists model counters and projects observed attribution separately from routed and aggregate usage', () => {
  const { db, writer, candidate, init } = fixture();
  const job = candidate('dispatch');
  const answer = assignment(writer, job.input, 'auditor', init);
  const first = answer.accounting.start('first', 'routed', 'prompt');
  const split = { input: 12, output: 4, cacheRead: 2, cacheWrite: 1, cost: 0.5, coverage: 'partial' as const,
    byModel: { a: { input: 7, output: 2, cacheRead: 2 }, b: { input: 3, output: 1, cacheWrite: 1 },
      unknown: { input: 2, output: 1 } } };
  answer.accounting.finish(first, split);
  const second = answer.accounting.start('second', 'other-route', 'prompt');
  const single = { input: 5, output: 1, cost: 0.25, coverage: 'complete' as const, observedModel: 'a',
    byModel: { a: { input: 5, output: 1 } } };
  answer.accounting.finish(second, single);
  const third = answer.accounting.start('third', 'routed', 'prompt');
  const estimated = { coverage: 'estimated' as const, byModel: { b: { input: 30, output: 6 } } };
  answer.accounting.finish(third, estimated);
  const fourth = answer.accounting.start('fourth', 'routed', 'prompt');
  const fallback = { input: 2, output: 1, cost: 0.1, coverage: 'complete' as const, observedModel: 'legacy' };
  answer.accounting.finish(fourth, fallback);
  const fifth = answer.accounting.start('fifth', 'routed', 'prompt');
  answer.accounting.finish(fifth, { coverage: 'partial', byModel: { zero: { input: 0, output: 0, cacheRead: 0 } } });
  const queries = queryRun(db);
  expect(queries.dashboard.invocation(first)).toMatchObject({ model: 'routed', coverage: 'partial', byModel: split.byModel, usage: split });
  expect(queries.dashboard.invocation(third)).toMatchObject({ model: 'routed', coverage: 'estimated', byModel: estimated.byModel, usage: estimated });
  expect(queries.dashboard.inspector([job.input.attempt])[0].assignments[0].invocations[0].usage).toEqual(split);
  expect(JSON.parse(String(db.prepare('SELECT usage FROM invocations WHERE id=?').get(first)?.usage))).toEqual(split);
  const cost = queries.operational.cost();
  expect(queries.dashboard.bootstrap().byObservedModel).toEqual(cost.byObservedModel);
  expect(queries.reports.facts().coverage).toEqual(cost.coverage);
  expect(cost).toMatchObject({ calls: 5, input: { total: 19, samples: 3 }, output: { total: 6, samples: 3 },
    cost: { total: 0.85, samples: 3 }, coverage: { complete: 2, partial: 2, estimated: 1 } });
  expect(cost.byModel).toMatchObject([{ key: 'routed', calls: 4, input: { total: 14, samples: 2 } },
    { key: 'other-route', calls: 1, input: { total: 5, samples: 1 } }]);
  expect(cost.byObservedModel).toEqual([
    { key: 'a', calls: 2, input: { total: 12, samples: 2 }, output: { total: 3, samples: 2 },
      cacheRead: { total: 2, samples: 1 }, cacheWrite: { total: null, samples: 0 }, cost: { total: 0.25, samples: 1 } },
    { key: 'b', calls: 2, input: { total: 3, samples: 1 }, output: { total: 1, samples: 1 },
      cacheRead: { total: null, samples: 0 }, cacheWrite: { total: 1, samples: 1 }, cost: { total: null, samples: 0 } },
    { key: 'legacy', calls: 1, input: { total: 2, samples: 1 }, output: { total: 1, samples: 1 },
      cacheRead: { total: null, samples: 0 }, cacheWrite: { total: null, samples: 0 }, cost: { total: 0.1, samples: 1 } },
    { key: 'zero', calls: 1, input: { total: null, samples: 0 }, output: { total: null, samples: 0 },
      cacheRead: { total: 0, samples: 1 }, cacheWrite: { total: null, samples: 0 }, cost: { total: null, samples: 0 } },
  ]);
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

it('flags settled and errored invocations with unknown cost separately from simulated replay calls', () => {
  const { db, writer, candidate } = fixture();
  const job = candidate('cost-flags');
  const answer = assignment(writer, job.input, 'auditor', { commit: 'c', tree: 't' });
  const known = answer.accounting.start('p1', 'model-a', 'q1');
  answer.accounting.finish(known, { input: 10, output: 5, cost: 0.25, coverage: 'complete' });
  const unknown = answer.accounting.start('p2', 'model-b', 'q2');
  answer.accounting.finish(unknown, { coverage: 'unknown' }, 'timeout');
  const replay = answer.accounting.start('p3', 'replay-model', 'q3');
  answer.accounting.finish(replay, simulated({ input: 20, output: 10 }));
  const pending = answer.accounting.start('p4', 'model-c', 'q4');
  const queries = queryRun(db);
  const cost = queries.operational.cost();
  expect(cost.simulatedCalls).toBe(1);
  expect(cost.liveUsage.calls).toBe(3);
  expect(cost.liveUsage.cost).toEqual({ total: 0.25, samples: 1 });
  expect(cost.unknownCostInvocations).toEqual([expect.objectContaining({
    id: unknown, assignment: answer.id, attempt: job.input.attempt, role: 'auditor', model: 'model-b',
    coverage: 'unknown', cost: null, hasError: 1,
  })]);
  expect(cost.unknownCostInvocations.some(row => row.id === known || row.id === replay || row.id === pending)).toBe(false);
  expect(markdown(queries.reports.facts())).toContain('Invocations with unknown cost');
  expect(markdown(queries.reports.facts())).toContain(unknown);
});

it('exposes session errors, limit reasons, retry options and repair diagnostics outside bootstrap', () => {
  const { db, writer, candidate } = fixture();
  const job = candidate('diag');
  job.check(undefined, false);
  fail(writer, job.input, 'failed', [{ id: 'gap', message: 'missing', paths: ['file'], obligations: [] }]);
  write(writer, tx => {
    recordLimit(tx, writer.session, 'repair', 'diag', 'round limit', '["gap"]');
    recordLimit(tx, writer.session, 'repair', 'diag', 'duplicate ignored', '[]');
    recordLimit(tx, writer.session, 'convergence', 'oracle', 'limit of 15 rounds', '1');
    tx.prepare('INSERT INTO retry_options(session,target,model,guidance) VALUES(?,?,?,?)')
      .run(writer.session, 'unit:a', 'model-x', '["focus on errors"]');
    tx.prepare('UPDATE sessions SET error=?, outcome=? WHERE id=?').run('boom', 'failed', writer.session);
  });
  expect(() => db.prepare("UPDATE limits SET reason='changed'").run()).toThrow(/Immutable limits/);
  expect(() => db.prepare('DELETE FROM limits').run()).toThrow(/Immutable limits/);
  const queries = queryRun(db);
  const diag = queries.operational.diagnostics();
  expect(diag.sessionErrors).toMatchObject([{ id: writer.session, outcome: 'failed', error: 'boom' }]);
  expect(diag.limits).toEqual([
    { session: writer.session, kind: 'convergence', name: 'oracle', reason: 'limit of 15 rounds', remaining: '1' },
    { session: writer.session, kind: 'repair', name: 'diag', reason: 'round limit', remaining: '["gap"]' },
  ]);
  expect(diag.retryOptions).toEqual([{ session: writer.session, target: 'unit:a', model: 'model-x', guidance: '["focus on errors"]' }]);
  const detail = queries.dashboard.inspector([job.input.attempt])[0];
  expect(detail.gates[0]).toMatchObject({ name: 'test', waiver: null, binding: null });
  expect(detail.findings[0]).toMatchObject({ code: 'gap', evidence: null, test: null });
});

it('projects invocation diagnostics on invocation and attempt detail queries', () => {
  const { db, writer, candidate } = fixture();
  const job = candidate('inv-diag');
  const answer = assignment(writer, job.input, 'auditor', { commit: 'c', tree: 't' });
  const plain = answer.accounting.start('p1', 'model-a', 'q1');
  answer.accounting.finish(plain, { input: 10, output: 5, coverage: 'complete' });
  const failing = answer.accounting.start('p2', 'model-b', 'q2');
  answer.accounting.finish(failing, { coverage: 'unknown' }, 'Agent transport failure', {
    rawResponseBytes: 42, exitCode: 2, failureKind: 'transport', retryAfterMs: 1000, reasoningTokens: 7, premiumRequests: 1,
  });
  const queries = queryRun(db);
  const expected = {
    rawResponseBytes: 42, exitCode: 2, failureKind: 'transport', retryAfterMs: 1000, reasoningTokens: 7, premiumRequests: 1,
  };
  expect(queries.dashboard.invocation(plain)?.diagnostics).toBeNull();
  expect(queries.dashboard.invocation(failing)?.diagnostics).toEqual(expected);
  const calls = queries.dashboard.inspector([job.input.attempt])[0].assignments[0].invocations;
  expect(calls.find(c => c.id === plain)?.diagnostics).toBeNull();
  expect(calls.find(c => c.id === failing)?.diagnostics).toEqual(expected);
});
