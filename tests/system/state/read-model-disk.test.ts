import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { fixture } from '../../shared/ledger.ts';
import {
  openRunReader,
  queryRun,
  runAvailability,
  runCursor,
  validateCursor,
} from '../../../src/state/read-model.ts';
import { finish, open } from '../../../src/state/schema.ts';

it('binds reader markers to committed snapshots and validates cursors', ({ onTestFinished }) => {
  const file = join(tmpdir(), `aamf-state-query-${randomUUID()}.db`);
  onTestFinished(() => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const { db, writer, candidate } = fixture(file);
  const extra = candidate('step-2');
  extra.check();
  const reader = openRunReader(file);
  const initial = reader.snapshot(queries => ({ marker: queries.marker, facts: queries.facts() }));
  expect(reader.marker()).toEqual(initial.marker);
  expect(reader.maybeMarker()).toEqual(initial.marker);
  expect(reader.availability()).toBe('ready');
  expect(reader.changed(initial.marker)).toBeNull();
  db.exec('BEGIN IMMEDIATE; UPDATE runs SET revision=500');
  expect(reader.snapshot(queries => queries.marker)).toEqual(initial.marker);
  expect(reader.changed(initial.marker)).toBeNull();
  db.exec('ROLLBACK');
  const cursor = runCursor(1, 10);
  expect(reader.snapshot(queries => queries.timeline(cursor).items)).toEqual(initial.facts.steps.slice(1));
  expect(() => runCursor(-1, 10)).toThrow(/Invalid cursor offset/);
  expect(() => validateCursor({ offset: 0, limit: 0 })).toThrow(/Invalid cursor limit/);
  finish(writer, 'paused');
  const changed = reader.changed(initial.marker);
  expect(changed?.marker.revision).toBe(initial.marker.revision + 1);
  expect(changed?.facts().revision).toBe(changed?.marker.revision);
  expect(changed?.facts().sessions[0]?.outcome).toBe('paused');
  using cold = open(file, true);
  expect(queryRun(cold).report()).toEqual(changed?.report());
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
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO checkpoints(generation,name,stage,oid,created_at) VALUES(1,'bad',1,'missing-oid',1); PRAGMA foreign_keys=ON");
  expect(reader.availability()).toBe('unreadable');
  expect(reader.changed(marker)).toBeNull();
  expect(() => reader.snapshot(queries => queries.marker)).toThrow(/Corrupt/);
  expect(() => reader.changed({ ...marker, revision: marker.revision + 1 })).toThrow(/Corrupt/);
  db.exec('PRAGMA user_version=0');
  expect(() => reader.changed(marker)).toThrow(/Incompatible/);
});
