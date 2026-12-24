import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { accepted, required } from '../../../src/state/identity.ts';
import { fixture } from '../helpers/recovery.ts';

it('resumes the outstanding independent confirmation without dispatching the retained repair again', () => {
  const { worker, read, root } = fixture();
  worker('run', 'verified', 'awaiting-confirmation');
  const resolvers = () => read(db => db.prepare(`SELECT s.id,p.authored FROM assignments s
    JOIN repair_packages p ON p.assignment=s.id JOIN attempts a ON a.id=s.attempt
    JOIN work w ON w.id=a.work WHERE w.stage=5 ORDER BY s.id`).all());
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
    expect(db.prepare(`SELECT DISTINCT c.finding FROM confirmations c JOIN package_findings p USING(finding)
      WHERE p.assignment IN (?,?)`).all(retained[0].id, retained[1].id)).toHaveLength(2);
  });
}, 60000);
