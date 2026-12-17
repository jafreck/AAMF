import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { afterEach, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { STAGE_NODE_IDS } from '../../../src/pipeline/stages/ids.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { RunLedger, RunLockSet } from '../../../src/workspace/index.js';

const dirs: string[] = [];
let sequence = 0;
async function harness() {
  const root = join(process.cwd(), '.audit-state-tests', `runtime-${process.pid}-${sequence++}`);
  dirs.push(root);
  const source = join(root, 'source');
  const target = join(root, 'target');
  const state = join(root, 'state');
  await mkdir(source, { recursive: true });
  await mkdir(target, { recursive: true });
  const spec = parseMigrationSpec({ projectName: 'state-recovery', source: { path: source, language: 'c' },
    target: { outputPath: target, language: 'rust' }, pipeline: { stateDir: state, confinement: { enabled: false } }, agents: { runtime: 'replay' } });
  return { root, source, target, state, spec };
}

afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe('runtime state recovery', () => {
  it('releases locks and closes SQLite when resource initialization fails', async () => {
    const h = await harness();
    const runtime = new AamfRuntime(h.spec, { runId: 'startup', enableTargetIndex: false,
      createWorktreePool: () => { throw new Error('worktree startup failed'); } });
    await expect(runtime.run()).rejects.toThrow('worktree startup failed');
    const locks = await RunLockSet.acquire({ stateDir: h.state, targetPath: h.target, projectName: 'state-recovery', runId: 'startup' });
    await locks.release();
    const ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.getRunMeta()).toBeUndefined();
    ledger.close();
  });

  it('restores completed stage outputs and cache key from durable checkpoints', async () => {
    const h = await harness();
    let invocations = 0;
    const observed: string[] = [];
    const runtime = new AamfRuntime(h.spec, { runId: 'outputs', enableTargetIndex: false, recipe: {
      id: 'state-outputs', description: 'output recovery', buildFlow: (ctx) => {
        if (ctx.cacheKey) observed.push(ctx.cacheKey);
        return defineFlow<PipelineContext>('state-outputs', [step<PipelineContext>({ id: STAGE_NODE_IDS.stage2, run: async ({ context }) => {
          invocations++;
          const output = { safePointCommit: 'one', safePointTree: 'two', plan: { planHash: 'plan', units: [], tasks: [], effectiveParallelWidth: 1,
            serializationRatio: 1, createdAt: new Date().toISOString() }, cacheKey: 'persisted-cache', cacheSeedPromoted: true };
          context.stage2 = output;
          return output;
        } })]);
      },
    } });
    const first = await runtime.run();
    expect(first.stage2?.cacheKey).toBe('persisted-cache');
    const ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.getStageOutputs('state-outputs', 0)[STAGE_NODE_IDS.stage2]).toMatchObject({ cacheKey: 'persisted-cache' });
    ledger.close();
    const resumed = await runtime.resume();
    expect(resumed.stage2?.cacheKey).toBe('persisted-cache');
    expect(invocations).toBe(1);
    expect(observed).toContain('persisted-cache');
  });
});
