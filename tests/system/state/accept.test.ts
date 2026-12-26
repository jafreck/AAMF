import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { checkpoint, latestCheckpoint, recordCheckpoint } from '../../../src/state/checkpoints.ts';
import { previewRewind, rewindRun, runIdentity } from '../../../src/state/operator.ts';
import { claim, open, snapshot, write } from '../../../src/state/schema.ts';
import { fixture } from '../../shared/ledger.ts';

function filePath() {
  const root = mkdtempSync('.schema-');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'run.db');
}

it('rejects incompatible and altered schemas for readers and writers without upgrading them', () => {
  const file = filePath();
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE old(value TEXT); INSERT INTO old VALUES('intact')");
  for (const version of [0, 12, 101, 102, 103, 104, 199]) {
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
    expect(latestCheckpoint(connection)).toEqual(init);
    recordCheckpoint(writer, { name: 'verified', stage: 4, revision: a.revision, parent: init.id, stepId: a.step.id });
    expect(latestCheckpoint(connection)).toEqual(init);
  });
  expect(latestCheckpoint(reader)?.name).toBe('verified');
  using contender = open(file);
  const pending = candidate('lost');
  claim(contender, {});
  expect(() => pending.check()).toThrow(/Stale session/);
  expect(db.prepare('SELECT outcome,ended FROM sessions WHERE id=?').get(writer.session))
    .toEqual({ outcome: 'interrupted', ended: null });
  expect(db.prepare('SELECT outcome FROM steps WHERE id=?').get(pending.step.id)?.outcome).toBe('interrupted');
});

it('advances generation atomically on rewind while preserving prior generation history', () => {
  const file = filePath();
  const { db, writer, init, candidate } = fixture(file);
  const a = candidate('before');
  a.check();
  const before = recordCheckpoint(writer, {
    name: 'verified',
    stage: 4,
    revision: a.revision,
    parent: init.id,
    stepId: a.step.id,
  });
  expect(latestCheckpoint(db)).toEqual(before);
  const preview = previewRewind(db, 'init');
  expect(preview.generation).toBe(1);
  expect(preview.nextGeneration).toBe(2);
  expect(preview.preservedCheckpoints).toEqual(['init']);
  expect(preview.discardedCheckpoints).toEqual(['verified']);
  const next = rewindRun(writer, 'init');
  expect(next.generation).toBe(2);
  expect(runIdentity(db)?.generation).toBe(2);
  expect(() => write(writer, () => undefined)).toThrow(/generation/);
  expect(latestCheckpoint(db)?.name).toBe('init');
  expect(latestCheckpoint(db)?.generation).toBe(2);
  expect(checkpoint(db, 'verified')).toBeUndefined();
  expect(checkpoint(db, 'verified', 1)?.commit).toBe(before.commit);
  expect(db.prepare("SELECT kind,generation,boundary FROM exports WHERE kind='rewind'").all())
    .toEqual([{ kind: 'rewind', generation: 2, boundary: 'init' }]);
});
