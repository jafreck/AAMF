import { fixture, publish } from '../helpers/ledger.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  accept, installInvalidation, pendingInvalidation, prepareInvalidation,
  rejectInvalidation,
} from '../../src/state/accept.ts';
import { required } from '../../src/state/identity.ts';
import { runIdentity } from '../../src/state/operator.ts';
import { claim, open, snapshot, write } from '../../src/state/schema.ts';
import { begin } from '../../src/state/work.ts';

function filePath() {
  const root = mkdtempSync('.schema-');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'run.db');
}

it('rejects incompatible and altered schemas for readers and writers without upgrading them', () => {
  const file = filePath();
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE old(value TEXT); INSERT INTO old VALUES('intact')");
  for (const version of [0, 12, 101, 102, 103, 104]) {
    db.exec(`PRAGMA user_version=${version}`);
    for (const readOnly of [false, true]) expect(() => open(file, readOnly)).toThrow(/Incompatible/);
    expect(db.prepare('SELECT value FROM old').get()?.value).toBe('intact');
  }
  db.close();
});

it('holds a coherent on-disk snapshot through another writer commit and fences the superseded session', () => {
  const file = filePath();
  const { writer, db, init, candidate } = fixture(file);
  using reader = open(file, true);
  const a = candidate('next');
  a.check();
  snapshot(reader, connection => {
    expect(required(connection)).toEqual(init);
    accept(writer, a.input, publish);
    expect(required(connection)).toEqual(init);
  });
  expect(required(reader).name).toBe('next');
  using contender = open(file);
  const pending = candidate('lost');
  claim(contender, {});
  expect(() => pending.check()).toThrow(/Stale session/);
  expect(db.prepare('SELECT outcome,ended FROM sessions WHERE id=?').get(writer.session))
    .toEqual({ outcome: 'interrupted', ended: null });
  expect(db.prepare('SELECT outcome FROM attempts WHERE id=?').get(pending.input.attempt)?.outcome).toBe('interrupted');
});

it('recovers a fenced but not installed rewind without exposing a partial selection', () => {
  const file = filePath();
  const { db, writer, init, candidate } = fixture(file);
  const a = candidate('before');
  a.check();
  const before = accept(writer, a.input, publish);
  const next = prepareInvalidation(writer, { rewind: 'init' });
  expect(required(db)).toEqual(before);
  expect(() => prepareInvalidation(next, { rewind: 'oracle' })).toThrow(/Pending recovery/);
  expect(() => write(writer, () => undefined)).toThrow(/generation/);
  expect(() => begin(next, { ...a.input, name: 'bad', base: before })).toThrow(/Pending recovery/);
  using reopened = open(file);
  const owner = claim(reopened, {});
  expect(pendingInvalidation(reopened)).toMatchObject({ generation: next.generation, boundary: init.id });
  const rolled = rejectInvalidation(owner, 'missing preparation');
  expect(rolled.generation).toBe(1);
  expect(runIdentity(reopened)?.generation).toBe(1);
  expect(db.prepare("SELECT generation FROM operator_log WHERE kind='invalidation'").all()).toEqual([]);
  expect(() => rejectInvalidation(rolled, 'overwrite')).toThrow(/Invalid recovery intent/);
  expect(required(reopened)).toEqual(before);
  const resumed = installInvalidation(prepareInvalidation(rolled, { rewind: 'init' }));
  expect(resumed.generation).toBe(next.generation + 1);
  expect(runIdentity(reopened)?.generation).toBe(resumed.generation);
  expect(db.prepare("SELECT generation FROM operator_log WHERE kind='invalidation' ORDER BY generation").all())
    .toEqual([{ generation: resumed.generation }]);
  expect(required(db)).toEqual(init);
  expect(() => installInvalidation(resumed)).toThrow(/intent/);
  expect(db.prepare("SELECT status outcome FROM operator_log WHERE kind='recovery_intent' ORDER BY generation").all())
    .toEqual([{ outcome: 'rejected' }, { outcome: 'installed' }]);
});
