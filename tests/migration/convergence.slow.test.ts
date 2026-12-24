import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { accepted, required } from '../../src/state/identity.ts';
import { recovery } from '../helpers/recovery.ts';

const directory = mkdtempSync(resolve('.recovery-'));
const root = join(directory, 'run');
const seed = join(directory, 'seed');
const { worker, read } = recovery(root);

// The worker exits cleanly at the last unit. Restore both WAL state and Git
// to the same absolute paths before injecting each independent stage-4 fault.
beforeAll(() => {
  worker('run', 'unit:app');
  cpSync(root, seed, { recursive: true });
}, 60_000);
beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  cpSync(seed, root, { recursive: true });
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it.each(['edit', 'orphan-pin', 'pinned', 'before-commit', 'after-commit'])('survives process loss at remediation %s', point => {
  worker('resume', 'oracle', point);
  const committed = point === 'after-commit';
  read(db => {
    expect(Boolean(accepted(db, 'oracle'))).toBe(committed);
    const progress = db.prepare(`SELECT d.id FROM decisions d JOIN work_items w ON w.id=d.work
      WHERE d.active=1 AND w.policy='progress'`).all();
    expect(progress).toHaveLength(['before-commit', 'after-commit'].includes(point) ? 1 : 0);
    expect(db.prepare(`SELECT count(*) n FROM decisions d JOIN attempts a ON a.id=d.attempt, json_each(a.repair_json,'$.inputs')
      WHERE d.active=1`).get()?.n).toBe(progress.length);
  });
  worker('resume', 'oracle');
  read(db => {
    expect(required(db).name).toBe('oracle');
    const progress = db.prepare(`SELECT d.id FROM decisions d JOIN work_items w ON w.id=d.work
      WHERE d.active=1 AND w.policy='progress'`).get();
    expect(progress?.id).toBe(required(db).base);
    expect(db.prepare(`SELECT d.id acceptance FROM decisions d JOIN attempts a ON a.id=d.attempt, json_each(a.repair_json,'$.inputs')
      WHERE d.active=1`).all())
      .toEqual([{ acceptance: progress!.id }]);
    expect(required(db, 'unit:lib').id).toBe(required(db, 'unit:app').id);
    expect(db.prepare("SELECT kind FROM verifications WHERE attempt=? AND kind='unit:lib'")
      .get(required(db, 'unit:app').attempt)).toBeDefined();
    expect(db.prepare("SELECT count(*) n FROM decisions d JOIN work_items w ON w.id=d.work WHERE w.name='oracle'").get()?.n).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
}, 60000);
