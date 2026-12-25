import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { accepted, required } from '../../../src/state/identity.ts';
import { readFacts } from '../../../src/state/read-facts.ts';
import { fixture } from '../helpers/recovery.ts';

it('resumes the outstanding independent confirmation without dispatching the retained repair again', () => {
  const { worker, read, root } = fixture();
  worker('run', 'verified', 'awaiting-confirmation');
  const resolvers = () => read(db => {
    const facts = readFacts(db);
    const stage5 = new Set(facts.attempts.filter(row => row.stage === 5).map(row => row.id));
    const byAssignment = new Map<number, { id: number; authored: string | null }>();
    for (const row of facts.packages) {
      if (stage5.has(row.attempt)) byAssignment.set(row.assignment, { id: row.assignment, authored: row.authored });
    }
    return [...byAssignment.values()].sort((a, b) => a.id - b.id);
  });
  const retained = resolvers();
  expect(retained).toHaveLength(2);
  for (const item of retained) expect(item.authored).toBeTruthy();
  read(db => {
    expect(accepted(db, 'verified')).toBeUndefined();
    expect(db.prepare('SELECT count(*) n FROM pending_confirmations').get()?.n).toBe(2);
  });
  rmSync(join(root, 'run/workspaces'), { recursive: true, force: true });
  worker('resume', 'verified');
  expect(resolvers()).toEqual(retained);
  read(db => {
    expect(required(db).name).toBe('verified');
    expect(db.prepare('SELECT count(*) n FROM pending_confirmations').get()?.n).toBe(0);
    const facts = readFacts(db);
    const targetAssignments = new Set([retained[0].id, retained[1].id]);
    const targetFindings = new Set(facts.packages.filter(row => targetAssignments.has(row.assignment)).map(row => row.finding));
    expect(new Set(facts.confirmations.filter(row => targetFindings.has(row.finding)).map(row => row.finding)).size).toBe(2);
  });
}, 60000);
