import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { accepted, required } from '../../../src/state/identity.ts';
import { readFacts } from '../../../src/state/read-facts.ts';
import { recovery } from '../helpers/recovery.ts';

const directory = mkdtempSync(resolve('.recovery-'));
const root = join(directory, 'run');
const seed = join(directory, 'seed');
const { worker, read } = recovery(root);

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
    const facts = readFacts(db);
    const workPolicy = new Map(facts.work.map(row => [row.id, row.policy]));
    const progress = facts.decisions.filter(row => row.applicable === 1 && workPolicy.get(row.work) === 'progress');
    expect(progress).toHaveLength(['before-commit', 'after-commit'].includes(point) ? 1 : 0);
    expect(facts.repairs.filter(row => row.acceptance !== null)).toHaveLength(progress.length);
  });
  worker('resume', 'oracle');
  read(db => {
    expect(required(db).name).toBe('oracle');
    const facts = readFacts(db);
    const workPolicy = new Map(facts.work.map(row => [row.id, row.policy]));
    const progress = facts.decisions.find(row => row.applicable === 1 && workPolicy.get(row.work) === 'progress');
    expect(progress?.id).toBe(required(db).base);
    expect(facts.repairs.filter(row => row.acceptance !== null).map(row => ({ acceptance: row.acceptance })))
      .toEqual([{ acceptance: progress!.id }]);
    expect(facts.packages.filter(row => row.acceptance !== null).map(row => ({ acceptance: row.acceptance })))
      .toEqual([{ acceptance: progress!.id }]);
    expect(required(db, 'unit:lib').id).toBe(required(db, 'unit:app').id);
    expect(facts.verifications.find(row => row.attempt === required(db, 'unit:app').attempt && row.kind === 'unit:lib'))
      .toBeDefined();
    expect(facts.decisions.filter(row => row.name === 'oracle')).toHaveLength(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
}, 60000);
