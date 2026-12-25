import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { required } from '../../../src/state/identity.ts';
import { fixture } from '../helpers/recovery.ts';

it('can lose the entire process and all materializations after every individual acceptance', () => {
  const { worker, read, root } = fixture();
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
