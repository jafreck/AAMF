import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { open } from '../src/state/schema.ts';
import { accepted, required } from '../src/state/facts.ts';
import type { Action } from '../src/run.ts';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'durable-aamf-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function worker(action: Action, until = 'final', fault = '') {
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'worker.ts'), root, JSON.stringify(action), until, fault],
    { encoding: 'utf8', timeout: 55000 });
  if (child.error) throw child.error;
  if (fault === 'cold' || fault === 'drift') {
    expect(child.status).toBe(1);
    expect(child.stderr).toContain(fault === 'cold' ? 'Cold verification interrupted' : 'Source identity changed');
  } else if (fault && fault !== 'overlap') expect(child.signal, child.stderr).toBe('SIGKILL');
  else expect(child.status, child.stderr).toBe(0);
}
function read<T>(fn: (db: ReturnType<typeof open>) => T) {
  const db = open(join(root, 'run/run.db'), true);
  try { return fn(db); } finally { db.close(); }
}

it('admits independent leaves together and reproduces the exact published commit after rewind', () => {
  worker('run', 'unit:lib', 'overlap');
  const first = read(db => required(db));
  worker({ rewind: 'init' }, 'unit:lib');
  const replay = read(db => required(db));
  expect(replay.id).not.toBe(first.id);
  expect(replay.commit).toBe(first.commit);
  expect(replay.tree).toBe(first.tree);
}, 60000);

it('can lose the entire process and all materializations after every individual acceptance', () => {
  const names = new Set<string>();
  for (let i = 0; i < 25; i++) {
    worker(i ? 'resume' : 'run', 'final', 'every-decision');
    const workspaces = join(root, 'run/workspaces');
    rmSync(workspaces, { recursive: true, force: true });
    const next = read(db => {
      expect(db.prepare('SELECT count(*) n FROM current').get()?.n).toBe(i + 1);
      return db.prepare('SELECT name FROM current ORDER BY id DESC LIMIT 1').get()?.name;
    });
    expect(names.has(String(next))).toBe(false);
    names.add(String(next));
    if (next === 'final') break;
  }
  expect(names.has('final')).toBe(true);
  worker('resume');
  read(db => {
    expect(required(db).name).toBe('final');
    expect(db.prepare('SELECT count(*) n FROM decisions').get()?.n).toBe(names.size);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
}, 120000);

it.each(['edit', 'orphan-pin', 'pinned', 'before-commit', 'after-commit'])('survives process loss at remediation %s', point => {
  worker('run', 'oracle', point);
  const committed = point === 'after-commit';
  read(db => {
    expect(Boolean(accepted(db, 'oracle'))).toBe(committed);
    expect(db.prepare('SELECT count(acceptance) n FROM packages').get()?.n).toBe(Number(committed));
  });
  worker('resume', 'oracle');
  read(db => {
    expect(required(db).name).toBe('oracle');
    expect(db.prepare('SELECT acceptance FROM packages').all()).toEqual([{ acceptance: required(db).id }]);
    expect(db.prepare('SELECT acceptance FROM package_history WHERE acceptance IS NOT NULL').all())
      .toEqual([{ acceptance: required(db).id }]);
    expect(required(db, 'unit:lib').id).toBe(required(db, 'unit:app').id);
    expect(db.prepare("SELECT kind FROM verifications WHERE attempt=? AND kind='unit:lib'")
      .get(required(db, 'unit:app').attempt)).toBeDefined();
    expect(db.prepare("SELECT count(*) n FROM decisions WHERE name='oracle'").get()?.n).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
}, 60000);

it('resumes retained serial and wide edits and private finalization without a cursor or checkout', () => {
  worker('run', 'final', 'leaf');
  worker('resume', 'final', 'serial');
  worker('resume', 'final', 'private');
  const verified = read(db => required(db));
  expect(verified.name).toBe('verified');
  read(db => {
    expect(db.prepare('SELECT count(*) n FROM package_history WHERE acceptance=?').get(verified.id)?.n).toBe(2);
    expect(db.prepare('SELECT count(*) n FROM confirmations WHERE acceptance=?').get(verified.id)?.n).toBe(2);
  });
  worker('resume', 'final', 'cold');
  expect(read(db => required(db))).toEqual(verified);
  worker('resume');
  expect(readdirSync(join(root, 'run/workspaces'))).toEqual([]);
  const head = read(db => {
    for (const name of ['task:left', 'task:first', 'final:e2e-tester', 'final:doc-writer']) {
      expect(db.prepare('SELECT count(*) n FROM decisions WHERE name=?').get(name)?.n).toBe(1);
    }
    const final = required(db);
    expect(final.name).toBe('final');
    expect(db.prepare('SELECT obligation FROM witnesses WHERE acceptance=?').get(final.id)?.obligation).toBe('behavior');
    expect(db.prepare("SELECT count(*) n FROM verifications WHERE subject<>actual").get()?.n).toBeGreaterThan(0);
    return final;
  });
  worker('resume', 'final', 'drift');
  worker('resume');
  expect(read(db => required(db))).toEqual(head);
  worker({ rewind: 'verified' }, 'verified');
  expect(read(db => required(db))).toEqual(verified);
  worker({ retry: 'app' }, 'unit:app');
  read(db => {
    expect(required(db).name).toBe('publish:app');
    expect(db.prepare("SELECT count(*) n FROM decisions WHERE name='task:left'").get()?.n).toBe(1);
    expect(db.prepare("SELECT count(*) n FROM decisions WHERE name='task:first'").get()?.n).toBe(2);
    expect(accepted(db, 'final')).toBeUndefined();
  });
  worker({ retry: 'task:second' }, 'unit:app');
  read(db => {
    const replayed = accepted(db, 'task:first')!;
    expect(db.prepare('SELECT role FROM assignments WHERE attempt=?').all(replayed.attempt)).toEqual([{ role: 'auditor' }]);
    expect(db.prepare('SELECT count(*) n FROM composition_inputs WHERE work=?').get(replayed.work)?.n).toBe(1);
    expect(db.prepare("SELECT count(*) n FROM decisions WHERE name='task:second'").get()?.n).toBe(3);
  });
}, 120000);
