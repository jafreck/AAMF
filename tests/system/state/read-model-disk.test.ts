import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { fixture } from '../../shared/ledger.ts';
import { openRunReader, readRunQueries, runAvailability, runCursor,
  validateCursor } from '../../../src/state/read-model.ts';
import { finish, open } from '../../../src/state/schema.ts';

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
