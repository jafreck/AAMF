import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { load } from '../../src/config.ts';
import { main } from '../../src/index.ts';
import { database } from '../../src/run.ts';
import { claim, finish, open } from '../../src/state/schema.ts';
import { savePlan } from '../../src/state/store.ts';
import { makeMultiUnitPlan } from '../shared/fixtures.ts';

describe('CLI guidance, inspect, and report commands', () => {
  it('manages persistent scoped guidance and inspects run state via CLI', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-cli-'));
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      await mkdir(join(root, 'target'), { recursive: true });
      const cfgPath = join(root, 'migration.config.json');
      await writeFile(cfgPath, JSON.stringify({
        name: 'cli-test',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: { path: './target', language: 'javascript' },
      }), 'utf8');

      const spec = load(cfgPath);
      await mkdir(spec.stateDir, { recursive: true });
      {
        using db = open(database(spec));
        const writer = claim(db, spec);
        savePlan(writer, makeMultiUnitPlan());
        finish(writer, 'paused');
      }

      const logs: string[] = [];
      const origLog = console.log;
      console.log = (msg?: unknown) => logs.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
      try {
        expect(await main(['-c', cfgPath, 'guidance', 'add', '--unit', 'alpha', 'Keep alpha zero-dep'])).toBe(0);
        expect(await main(['-c', cfgPath, 'guidance', 'list', '--active'])).toBe(0);
        expect(logs.at(-1)).toContain('Keep alpha zero-dep');

        expect(await main(['-c', cfgPath, 'guidance', 'disable', '1'])).toBe(0);
        expect(await main(['-c', cfgPath, 'guidance', 'list', '--active'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!)).toEqual([]);

        expect(await main(['-c', cfgPath, 'inspect', 'units'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!)).toHaveLength(3);

        expect(await main(['-c', cfgPath, 'report', '--json'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!).name).toBe('cli-test');
      } finally {
        console.log = origLog;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
