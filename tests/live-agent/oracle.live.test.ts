import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import { inspectOracle } from '../../src/oracle/index.ts';
import { generateOracleStandalone } from '../../src/run.ts';
import { requireLiveEnv } from './scenarios.ts';

describe('opt-in live-agent auto oracle generator', () => {
  it('generates and source-certifies a standalone oracle for examples/weekday without its hand-written oracle', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'raa-live-oracle-weekday-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const oracleDir = join(root, 'oracle');
      const stateDir = join(root, 'state');
      await cp(resolve('examples/weekday/source'), sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });

      const spec = parseConfig({
        name: 'weekday-auto-oracle',
        stateDir,
        source: { path: sourceDir, languages: ['python'] },
        target: {
          path: targetDir,
          language: 'rust',
          oracle: {
            mode: 'auto',
            dir: oracleDir,
            archetype: 'cli',
            certification: 'required',
            review: true,
          },
        },
        agents: {
          runtime: env.runtime,
          ...(env.cliCommand ? { cliCommand: env.cliCommand } : {}),
          ...(env.model ? { models: { default: { model: env.model } } } : {}),
        },
      }, root);

      const report = await generateOracleStandalone(spec, {}, new AbortController().signal);
      expect(['certified', 'partial']).toContain(report.status);
      expect(existsSync(join(oracleDir, 'oracle.manifest.json'))).toBe(true);
      expect(existsSync(join(stateDir, 'run.db'))).toBe(false);

      const inspected = await inspectOracle(spec);
      expect(inspected.exists).toBe(true);
      expect(inspected.stale.oracleEdited).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
