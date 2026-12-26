import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { checkpoint, latestCheckpoint } from '../../../src/state/checkpoints.ts';
import { fixture } from '../helpers/recovery.ts';

it('resumes across crashes, final verification failure, source drift, rewind and task/unit retry', () => {
  const { worker, read, root } = fixture();
  worker('run', 'final', 'leaf');
  worker('resume', 'final', 'serial');
  worker('resume', 'final', 'private');
  const verified = read(db => checkpoint(db, 'verified')!);
  expect(verified.name).toBe('verified');
  worker('resume', 'final', 'verify');
  expect(read(db => latestCheckpoint(db)?.name)).toBe('verified');
  worker('resume');
  expect(readdirSync(join(root, 'run/workspaces'))).toEqual([]);
  const head = read(db => {
    for (const name of ['task:left', 'task:first']) {
      expect(db.prepare("SELECT count(*) n FROM steps WHERE kind='implement' AND name=? AND outcome='completed'").get(name)?.n)
        .toBe(1);
    }
    const final = latestCheckpoint(db)!;
    expect(final.name).toBe('final');
    expect(db.prepare("SELECT count(*) n FROM steps WHERE kind='parity-repair' AND outcome='completed'").get()?.n)
      .toBeGreaterThanOrEqual(2);
    return final;
  });
  worker('resume', 'final', 'drift');
  worker('resume');
  expect(read(db => latestCheckpoint(db))).toEqual(head);
  worker({ rewind: 'verified' }, 'verified');
  expect(read(db => latestCheckpoint(db)?.name)).toBe('verified');
  worker({ retry: 'app' }, 'unit:app');
  read(db => {
    expect(latestCheckpoint(db)?.name).toBe('unit:app');
    expect(checkpoint(db, 'final')).toBeUndefined();
    expect(db.prepare("SELECT count(*) n FROM steps WHERE kind='implement' AND name='task:left' AND outcome='completed'").get()?.n)
      .toBe(1);
    expect(db.prepare("SELECT count(*) n FROM steps WHERE kind='implement' AND name='task:first' AND outcome='completed'").get()?.n)
      .toBe(2);
  });
  worker({ retry: 'task:second' }, 'unit:app');
  read(db => {
    expect(latestCheckpoint(db)?.name).toBe('unit:app');
    expect(db.prepare("SELECT count(*) n FROM steps WHERE kind='implement' AND name='task:first' AND outcome='completed'").get()?.n)
      .toBe(2);
    expect(db.prepare("SELECT count(*) n FROM steps WHERE kind='implement' AND name='task:second' AND outcome='completed'").get()?.n)
      .toBe(3);
  });
}, 120000);
