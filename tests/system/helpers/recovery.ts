import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { onTestFinished, expect } from 'vitest';
import { open } from '../../../src/state/schema.ts';
import type { Action } from '../../../src/run.ts';

export function recovery(root: string) {
  function worker(action: Action, until = 'final', fault = '') {
    const script = join(import.meta.dirname, 'recovery-worker.ts');
    const child = spawnSync(process.execPath, [script, root, JSON.stringify(action), until, fault],
      { encoding: 'utf8', timeout: 55_000 });
    if (child.error) throw child.error;
    if (fault === 'verify' || fault === 'drift') {
      expect(child.status).toBe(1);
      expect(child.stderr).toContain(fault === 'verify' ? 'Final verification interrupted' : 'Source identity changed');
    } else if (fault && fault !== 'overlap') {
      if (process.platform === 'win32') expect(child.status, child.stderr).not.toBe(0);
      else expect(child.signal, child.stderr).toBe('SIGKILL');
    }
    else expect(child.status, child.stderr).toBe(0);
  }

  function read<T>(fn: (db: ReturnType<typeof open>) => T) {
    const db = open(join(root, 'run/run.db'), true);
    try { return fn(db); } finally { db.close(); }
  }
  return { worker, read };
}

export function fixture() {
  const root = mkdtempSync(resolve('.durable-aamf-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { root, ...recovery(root) };
}
