import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { checkpoint, latestCheckpoint } from '../../../src/state/checkpoints.ts';
import { readFacts } from '../../../src/state/read-model.ts';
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

it.each(['edit', 'before-commit', 'after-commit'])('survives process loss at remediation %s', point => {
  worker('resume', 'oracle', point);
  const committed = point === 'after-commit';
  read(db => {
    expect(Boolean(checkpoint(db, 'oracle'))).toBe(committed);
  });
  worker('resume', 'oracle');
  read(db => {
    expect(latestCheckpoint(db)?.name).toBe('oracle');
    const facts = readFacts(db);
    expect(facts.checkpoints.filter(row => row.name === 'oracle')).toHaveLength(1);
    expect(facts.steps.some(row => row.stage === 4 && row.kind === 'verify-repair' && row.outcome === 'completed')).toBe(true);
    expect(facts.unitStates.every(u => u.phase === 'done')).toBe(true);
  });
}, 60000);
