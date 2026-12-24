import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { accepted, required } from '../../src/state/identity.ts';
import { attemptRepairJson, parseJson } from '../../src/state/json-types.ts';
import { confirmedFindings } from '../../src/state/repair.ts';
import { fixture } from '../helpers/recovery.ts';

function pendingCount(db: DatabaseSync) {
  const confirmed = confirmedFindings(db);
  const seen = new Set<string>();
  for (const row of db.prepare("SELECT candidate_oid oid,repair_json FROM attempts WHERE json_extract(repair_json,'$.retention') IS NOT NULL").all()) {
    for (const cause of parseJson(row.repair_json, attemptRepairJson).retention?.causes ?? []) {
      if (!confirmed.has(cause.key)) seen.add(`${String(row.oid)}:${cause.key}`);
    }
  }
  return seen.size;
}

it('resumes the outstanding independent confirmation without dispatching the retained repair again', () => {
  const { worker, read, root } = fixture();
  worker('run', 'verified', 'awaiting-confirmation');
  const resolvers = () => read(db => db.prepare(`SELECT s.id,json_extract(s.package_json,'$.authored.commit') authored
    FROM assignments s JOIN attempts a ON a.id=s.attempt JOIN work_items w ON w.id=a.work
    WHERE s.package_json IS NOT NULL AND w.stage=5 ORDER BY s.id`).all());
  const retained = resolvers();
  expect(retained).toHaveLength(2);
  for (const item of retained) expect(item.authored).toBeTruthy();
  read(db => {
    expect(accepted(db, 'verified')).toBeUndefined();
    expect(pendingCount(db)).toBe(2);
  });
  rmSync(join(root, 'run/workspaces'), { recursive: true, force: true });
  worker('resume', 'verified');
  expect(resolvers()).toEqual(retained);
  read(db => {
    expect(required(db).name).toBe('verified');
    expect(pendingCount(db)).toBe(0);
    const confirmed = confirmedFindings(db);
    const findings = db.prepare(`SELECT f.value id FROM assignments a, json_each(a.package_json,'$.findings') f
      WHERE a.id IN (?,?)`).all(retained[0].id, retained[1].id).map(r => Number(r.id));
    expect(findings.filter(id => confirmed.has(id))).toHaveLength(2);
  });
});
