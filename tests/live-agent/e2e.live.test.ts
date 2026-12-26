import { execFile as execFileCb } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { database, deliver } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { createLiveSession, createLiveWorkspace, runLiveMigration } from '../shared/live-session.ts';
import { requireLiveEnv } from './scenarios.ts';

const execFile = promisify(execFileCb);

describe('full-chain live agent E2E smoke', () => {
  it('completes init -> plan -> scaffold -> units -> review -> finalize -> export with real runtime', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), `aamf-live-e2e-${env.runtime}-`));
    try {
      const workspace = await createLiveWorkspace(root, 'javascript', env.runtime);
      const session = createLiveSession(workspace.spec, {
        runtime: env.runtime,
        model: env.model,
        cliCommand: env.cliCommand,
        concurrency: 2,
        maxCalls: 16,
      });

      const signal = new AbortController().signal;
      const head = await runLiveMigration(session, 'run', 'final', signal);
      expect(head.name).toBe('final');
      expect(session.stats.physicalCalls).toBeGreaterThanOrEqual(4);
      expect(session.stats.physicalCalls).toBeLessThanOrEqual(16);

      const facts = queryRun(database(session.spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.units.every(u => u.status === 'done')).toBe(true);

      const exported = await deliver(session.spec, 'head', 'refs/heads/live-e2e', undefined, signal);
      expect(exported.commit).toMatch(/^[a-f0-9]{40}$/);

      const verifyDir = join(root, 'exported');
      await execFile('git', ['clone', '--quiet', '--branch', 'live-e2e', workspace.targetDir, verifyDir]);
      await execFile(process.execPath, [join(workspace.sourceDir, 'oracle.mjs')], {
        cwd: verifyDir,
        env: { ...process.env, AAMF_TARGET_PATH: verifyDir, AAMF_SOURCE_PATH: workspace.sourceDir },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
