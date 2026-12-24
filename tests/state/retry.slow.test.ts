import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { accepted, required } from '../../src/state/identity.ts';
import { fixture } from '../helpers/recovery.ts';

it('resumes retained serial and wide edits and private finalization without a cursor or checkout', () => {
  const { worker, read, root } = fixture();
  worker('run', 'final', 'leaf');
  worker('resume', 'final', 'serial');
  worker('resume', 'final', 'private');
  const verified = read(db => required(db));
  expect(verified.name).toBe('verified');
  read(db => {
    const repair = accepted(db, 'parity:1')!;
    expect(verified.base).toBe(repair.id);
    expect(db.prepare("SELECT json_array_length(repair_json,'$.inputs') n FROM attempts WHERE id=?").get(repair.attempt)?.n).toBe(2);
    expect(db.prepare("SELECT json_array_length(lineage_json,'$.confirmations') n FROM decisions WHERE id=?").get(repair.id)?.n).toBe(2);
  });
  worker('resume', 'final', 'cold');
  expect(read(db => required(db))).toEqual(verified);
  worker('resume');
  expect(readdirSync(join(root, 'run/workspaces'))).toEqual([]);
  const head = read(db => {
    for (const name of ['task:left', 'task:first', 'final:e2e-tester', 'final:doc-writer']) {
      expect(db.prepare('SELECT count(*) n FROM decisions d JOIN work_items w ON w.id=d.work WHERE w.name=?').get(name)?.n).toBe(1);
    }
    const final = required(db);
    expect(final.name).toBe('final');
    expect(db.prepare("SELECT json_extract(w.value,'$.obligation') obligation FROM decisions d, json_each(d.lineage_json,'$.witnesses') w WHERE d.id=?")
      .get(final.id)?.obligation).toBe('behavior');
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
    expect(db.prepare("SELECT count(*) n FROM decisions d JOIN work_items w ON w.id=d.work WHERE w.name='task:left'").get()?.n).toBe(1);
    expect(db.prepare("SELECT count(*) n FROM decisions d JOIN work_items w ON w.id=d.work WHERE w.name='task:first'").get()?.n).toBe(2);
    expect(accepted(db, 'final')).toBeUndefined();
  });
  worker({ retry: 'task:second' }, 'unit:app');
  read(db => {
    const replayed = accepted(db, 'task:first')!;
    expect(db.prepare('SELECT role FROM assignments WHERE attempt=?').all(replayed.attempt)).toEqual([{ role: 'auditor' }]);
    expect(db.prepare('SELECT json_array_length(deltas_json) n FROM work_items WHERE id=?').get(replayed.work)?.n).toBe(1);
    expect(db.prepare("SELECT count(*) n FROM decisions d JOIN work_items w ON w.id=d.work WHERE w.name='task:second'").get()?.n).toBe(3);
  });
});
