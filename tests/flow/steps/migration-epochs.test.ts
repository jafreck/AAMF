/**
 * Phase 4 — Iterative Migration: Sync-Epoch Mode (step-level tests)
 *
 * Tests the sync-epoch execution path, covering: epoch scheduling from
 * topological levels, compilation-unit closure expansion, selective
 * build/test at epoch boundaries, and convergence recovery.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { TargetIndexer } from '../../../src/core/target-indexer.js';
import {
  buildPhase4Subflow,
  computePhase4Concurrency,
  computePhase4RunnerOptions,
  computeEpochs,
} from '../../../src/flow/steps/migration.js';
import { buildWaveRecoveryTask } from '../../../src/flow/steps/phase4-substeps.js';
import { MigrationError } from '../../../src/flow/steps/shared.js';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { Phase4CheckpointAdapter } from '../../../src/flow/checkpoint-adapter.js';
import type { MigrationFlowContext } from '../../../src/flow/context.js';
import type { AgentInvocation, MigrationTask } from '../../../src/agents/types.js';
import {
  setupFlowTestWithTasks,
  commitBaselineTargetFiles,
  createMockLauncher,
  DEFAULT_PLANNING_TASKS,
  SINGLE_AUTH_TASK,
  makeTask,
} from '../../helpers/flow-mocks.js';
import type { FlowTestEnv } from '../../helpers/flow-mocks.js';

let env: FlowTestEnv;

afterEach(async () => {
  if (env) await env.cleanup();
});

async function runPhase4(e: FlowTestEnv) {
  const flow = await buildPhase4Subflow(e.flowCtx);
  if (flow.nodes.length === 0) return { status: 'completed' as const, empty: true };

  const runner = new FlowRunner<MigrationFlowContext>();
  return runner.run(flow, e.ctx, {
    checkpoint: new Phase4CheckpointAdapter(e.checkpoint),
    ...computePhase4RunnerOptions(e.ctx),
  });
}

// ─── computeEpochs unit tests ───────────────────────────────────────────

describe('computeEpochs', () => {
  it('should merge consecutive topological levels', () => {
    const tasks = [
      makeTask('a'),               // level 0
      makeTask('b'),               // level 0
      makeTask('c', ['a']),        // level 1
      makeTask('d', ['a']),        // level 1
      makeTask('e', ['c', 'd']),   // level 2
    ];
    const epochs = computeEpochs(tasks, 2);

    // levels 0+1 → epoch 0, level 2 → epoch 1
    expect(epochs).toHaveLength(2);
    expect(epochs[0]!.levels).toEqual([0, 1]);
    expect(epochs[0]!.tasks.map(t => t.id).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(epochs[1]!.levels).toEqual([2]);
    expect(epochs[1]!.tasks.map(t => t.id)).toEqual(['e']);
  });

  it('should respect levelsPerSync=1', () => {
    const tasks = [
      makeTask('a'),
      makeTask('b', ['a']),
      makeTask('c', ['b']),
    ];
    const epochs = computeEpochs(tasks, 1);

    expect(epochs).toHaveLength(3);
    expect(epochs[0]!.tasks.map(t => t.id)).toEqual(['a']);
    expect(epochs[1]!.tasks.map(t => t.id)).toEqual(['b']);
    expect(epochs[2]!.tasks.map(t => t.id)).toEqual(['c']);
  });

  it('should merge 3 levels with levelsPerSync=3', () => {
    const tasks = [
      makeTask('a'),
      makeTask('b', ['a']),
      makeTask('c', ['b']),
      makeTask('d', ['c']),
    ];
    const epochs = computeEpochs(tasks, 3);

    // levels 0+1+2 → epoch 0, level 3 → epoch 1
    expect(epochs).toHaveLength(2);
    expect(epochs[0]!.tasks.map(t => t.id)).toEqual(['a', 'b', 'c']);
    expect(epochs[1]!.tasks.map(t => t.id)).toEqual(['d']);
  });

  it('should return empty array for empty task list', () => {
    expect(computeEpochs([], 2)).toEqual([]);
  });

  it('should handle all tasks in a single level', () => {
    const tasks = [makeTask('a'), makeTask('b'), makeTask('c')];
    const epochs = computeEpochs(tasks, 2);

    expect(epochs).toHaveLength(1);
    expect(epochs[0]!.tasks.map(t => t.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('should expand epoch for compilation-unit closure', () => {
    // task-a and task-c are in the same compilation unit.
    // task-c is at level 1, and should be pulled into epoch 0
    // because task-a at level 0 shares a compilation unit with it.
    const tasks: MigrationTask[] = [
      { ...makeTask('a'), compilationUnit: 'crate-core' },           // level 0
      { ...makeTask('b', ['a']), compilationUnit: 'crate-util' },    // level 1
      { ...makeTask('c', ['a']), compilationUnit: 'crate-core' },    // level 1 (same unit as a)
      { ...makeTask('d', ['b', 'c']), compilationUnit: 'crate-api' }, // level 2
    ];
    const epochs = computeEpochs(tasks, 1);

    // epoch 0: level 0 (a), expanded to pull c from level 1 (same unit, deps met)
    // epoch 0 is a partial pull from level 1, so b stays for the next epoch
    // epoch 1: b (remaining from level 1)
    // epoch 2: d (level 2)
    expect(epochs).toHaveLength(3);
    expect(epochs[0]!.tasks.map(t => t.id).sort()).toEqual(['a', 'c']);
    expect(epochs[1]!.tasks.map(t => t.id)).toEqual(['b']);
    expect(epochs[2]!.tasks.map(t => t.id)).toEqual(['d']);
  });

  it('should not expand across dependency violations', () => {
    // task-c depends on task-b which is at level 1 and NOT in the same
    // compilation unit. Even though c shares a unit with a, pulling c
    // into epoch 0 would violate the dependency constraint.
    const tasks: MigrationTask[] = [
      { ...makeTask('a'), compilationUnit: 'crate-core' },               // level 0
      { ...makeTask('b', ['a']), compilationUnit: 'crate-util' },        // level 1
      { ...makeTask('c', ['b']), compilationUnit: 'crate-core' },        // level 2
    ];
    const epochs = computeEpochs(tasks, 1);

    // c depends on b (level 1), b is not in epoch 0, so c cannot be pulled in
    expect(epochs).toHaveLength(3);
    expect(epochs[0]!.tasks.map(t => t.id)).toEqual(['a']);
    expect(epochs[1]!.tasks.map(t => t.id)).toEqual(['b']);
    expect(epochs[2]!.tasks.map(t => t.id)).toEqual(['c']);
  });

  it('should assign sequential epoch indices', () => {
    const tasks = [
      makeTask('a'),
      makeTask('b', ['a']),
      makeTask('c', ['b']),
      makeTask('d', ['c']),
    ];
    const epochs = computeEpochs(tasks, 2);

    for (let i = 0; i < epochs.length; i++) {
      expect(epochs[i]!.index).toBe(i);
    }
  });
});

// ─── Sync-Epoch Basic Execution ─────────────────────────────────────────

describe('buildPhase4Subflow — sync-epoch mode', () => {
  it.each([
    'passes',
    'edits with scopeReduced then passes',
    'edits with scopeReduced still blocked',
    'undeclared peer',
    'unreported write',
    'waives without edits',
    'still blocked',
    'test fails',
  ] as const)(
    'handles a confirmed ownership blocker at the exclusive barrier: %s', async outcome => {
      const owner = { ...makeTask('owner'), compilationUnit: 'core' };
      const task = { ...makeTask('consumer', ['owner']), compilationUnit: 'core', facadeFiles: ['src/facade.ts'] };
      const blocker = { entryPoint: 'Handle.reset', reason: 'Handle is missing its canonical state',
        facadeFile: 'src/facade.ts', relatedFiles: [outcome === 'undeclared peer' ? 'src/unowned.ts' : owner.targetFiles[0]!] };
      const issue = { severity: 'critical', description: blocker.reason, details: 'The public reset method panics',
        sourceLocation: 'consumer.py:1', targetLocation: 'src/consumer.ts:1' };
      const calls: string[] = [];
      let repairScope: string[] | undefined;
      env = await setupFlowTestWithTasks(async inv => {
        const base = await createMockLauncher()(inv);
        const workRoot = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
        if (inv.workItemId !== task.id) return base;
        calls.push(inv.agent);
        const { payload } = JSON.parse(await readFile(inv.contextPath, 'utf8')) as {
          payload: { targetFiles: string[]; readOnlyContextFiles?: string[]; inlineContextSections?: Array<{content: string}> };
        };
        if (inv.agent === 'code-migrator') {
          expect(payload.readOnlyContextFiles?.some(f => f.endsWith(blocker.facadeFile))).toBe(true);
          await writeFile(join(workRoot, task.targetFiles[0]!), 'implementation candidate');
          return { ...base, success: false, error: 'needs review', extensions: {
            outputParsed: true, outputFiles: task.targetFiles, failureKind: 'review-required', structuredStatus: 'needs-review',
            structuredOutput: { status: 'needs-review', taskId: task.id, ownershipBlocker: blocker },
          } };
        }
        if (inv.agent === 'parity-verifier') {
          expect(payload.inlineContextSections?.some(s => s.content.includes(blocker.reason))).toBe(true);
          if (!repairScope || outcome === 'still blocked' || outcome === 'edits with scopeReduced still blocked') {
            return { ...base, extensions: { outputParsed: true, structuredOutput: {
              status: 'completed', parity: 'fail', issues: [issue], ownershipBlocker: blocker,
            } } };
          }
        }
        if (inv.agent === 'parity-failure-resolver') {
          repairScope = payload.targetFiles;
          expect(repairScope.map(f => resolve(workRoot, f)).sort()).toEqual(
            [...task.targetFiles, ...owner.targetFiles, blocker.facadeFile].map(f => resolve(workRoot, f)).sort());
          expect(payload.readOnlyContextFiles ?? []).not.toContain(blocker.facadeFile);
          if (outcome !== 'waives without edits') {
            await writeFile(join(workRoot, blocker.facadeFile), 'wired');
          }
          if (outcome === 'unreported write') await writeFile(join(workRoot, 'src/unowned.ts'), 'unreported');
          const setsScopeReduced = outcome === 'waives without edits' ||
            outcome === 'edits with scopeReduced then passes' ||
            outcome === 'edits with scopeReduced still blocked';
          return { ...base, extensions: { outputParsed: true, structuredOutput: { status: 'completed',
            outputFiles: [], scopeReduced: setsScopeReduced } } };
        }
        return base;
      }, [owner, task], {
        target: { unitTestCommand: outcome === 'test fails' ? 'exit 1' : 'true' },
        execution: { maxRetriesPerTask: 3 },
        pipeline: { migration: { epochs: { levelsPerSync: 2 } } },
      });
      const root = env.ctx.config.target.outputPath;
      await mkdir(join(root, 'src'), { recursive: true });
      for (const file of [blocker.facadeFile, ...owner.targetFiles]) await writeFile(join(root, file), 'original');
      await commitBaselineTargetFiles(env);
      await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
        { id: 'core', name: 'Core', targetPath: 'src', sourceFiles: [], dependsOn: [] },
      ]));
      const run = runPhase4(env);
      if (outcome === 'passes' || outcome === 'edits with scopeReduced then passes') {
        expect((await run).status).toBe('completed');
        // Independent parity-verifier MUST run both initially and after the repair (never short-circuited by scopeReduced)
        expect(calls.filter(a => a === 'parity-verifier')).toHaveLength(2);
        expect(env.checkpoint.getState().completedTasks).toContain(task.id);
        expect(await readFile(join(root, blocker.facadeFile), 'utf8')).toBe('wired');
      } else {
        await expect(run).rejects.toThrow({
          'undeclared peer': /Undeclared same-unit repair dependency/,
          'unreported write': /unauthorized target change/,
          'waives without edits': /Exclusive repair failed/,
          'still blocked': /Exclusive repair did not resolve/,
          'edits with scopeReduced still blocked': /Exclusive repair did not resolve/,
          'test fails': /ownership-repair-test/,
        }[outcome]);
        expect(env.checkpoint.getState().completedTasks).not.toContain(task.id);
        expect(await readFile(join(root, blocker.facadeFile), 'utf8')).toBe('original');
        await expect(readFile(join(root, 'src/unowned.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
        if (outcome === 'edits with scopeReduced still blocked') {
          expect(calls.filter(a => a === 'parity-verifier')).toHaveLength(2);
        }
      }
      expect(calls.filter(a => a === 'code-migrator')).toHaveLength(1);
      expect(calls.filter(a => a === 'parity-failure-resolver')).toHaveLength(outcome === 'undeclared peer' ? 0 : 1);
    },
  );

  it('should complete all tasks in sync-epoch mode', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 2 },
        },
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');

      const codeMigratorInvs = env.mockLauncher.invocations.filter(i => i.agent === 'code-migrator');
      expect(codeMigratorInvs.length).toBeGreaterThanOrEqual(2);
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001', 'task-002']);
      expect(env.checkpoint.getState().completedTaskDurationsMs).toHaveLength(2);
      expect(env.ctx.phase4Snapshot?.completedTaskCount).toBe(2);
      const completedIds = env.checkpoint.getState().subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds ?? [];
      expect(completedIds.length).toBeGreaterThan(0);
      expect(completedIds.every(id => id.startsWith('phase-4-sync-epoch/epoch-0-'))).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should skip completed epoch tasks after checkpoint reload', async () => {
    env = await setupFlowTestWithTasks(createMockLauncher(), DEFAULT_PLANNING_TASKS, {
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      await runPhase4(env);
      env.mockLauncher.invocations.length = 0;
      await env.checkpoint.load(env.ctx.config.projectName);
      await runPhase4(env);
      expect(env.mockLauncher.invocations).toHaveLength(0);
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001', 'task-002']);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should emit epoch lifecycle events', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const events: Array<Record<string, unknown>> = [];
    vi.spyOn(env.logger, 'event').mockImplementation((ev) => { events.push(ev as any); });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      await runPhase4(env);

      const epochEvents = events.filter(e =>
        typeof e.type === 'string' && e.type.startsWith('epoch-'),
      );
      expect(epochEvents.length).toBeGreaterThan(0);
      expect(epochEvents.some(e => e.type === 'epoch-started')).toBe(true);
      expect(epochEvents.some(e => e.type === 'epoch-completed')).toBe(true);
      expect(epochEvents.some(e => e.type === 'epoch-sync-entered')).toBe(true);
      expect(epochEvents.some(e => e.type === 'epoch-sync-released')).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should publish epoch plan before execution', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const infoMessages: string[] = [];
    vi.spyOn(env.logger, 'info').mockImplementation((message: string) => {
      infoMessages.push(message);
    });

    await buildPhase4Subflow(env.flowCtx);

    expect(infoMessages.some(m => m.includes('epoch plan:'))).toBe(true);
    expect(infoMessages.some(m => m.includes('Phase 4 epoch 0'))).toBe(true);
  });

  it('should publish git commit only at epoch acceptance boundary in sync-epoch mode', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(await env.ctx.targetChanges.has('phase-4-epoch-0')).toBe(false);
  });

  it('should represent per-level barrier behavior via sync-epoch (levelsPerSync=1, testEveryNEpochs=1)', () => {
    const tasks = [
      makeTask('t1', []),
      makeTask('t2', ['t1']),
      makeTask('t3', ['t2']),
    ];
    const epochs = computeEpochs(tasks, 1);
    expect(epochs).toHaveLength(3);
    expect(epochs.map(e => e.tasks.map(t => t.id))).toEqual([['t1'], ['t2'], ['t3']]);
    expect(epochs.map(e => e.levels)).toEqual([[0], [1], [2]]);
  });

  it('should allow parallel concurrency in sync-epoch mode', () => {
    const mockConfig = {
      config: {
        execution: { maxParallelAgents: 4 },
        pipeline: { migration: {} },
      },
    } as unknown as MigrationFlowContext;

    expect(computePhase4Concurrency(mockConfig)).toBe(4);
  });

  // ─── Selective Test Execution ─────────────────────────────────────

  it('should skip tests at non-test epochs but run build', async () => {
    // 3 levels → with levelsPerSync=1 we get 3 epochs.
    // testEveryNEpochs=2 → tests at epoch 1 and epoch 2 (last).
    // epoch 0: build only (no test).
    const tasks = [
      makeTask('a'),
      makeTask('b', ['a']),
      makeTask('c', ['b']),
    ];
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 2, maxConvergenceIterations: 1 },
        },
      },
    });

    const buildCalls: string[] = [];
    const testCalls: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (cmd, args) => {
      const cmdStr = [cmd, ...(args ?? [])].join(' ');
      if (cmdStr.includes('build')) buildCalls.push(cmdStr);
      if (cmdStr.includes('test')) testCalls.push(cmdStr);
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      // Build runs every epoch (3 total)
      expect(buildCalls.length).toBe(3);
      // Tests run at epochs 1 and 2 (testEveryNEpochs=2 → epoch 1, and last epoch 2)
      expect(testCalls.length).toBe(2);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  // ─── Convergence Recovery ─────────────────────────────────────────

  it('should retry epoch validation when build fails then succeeds', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
      execution: { maxRetriesPerTask: 3 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 3 },
        },
      },
    });

    let buildCallCount = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      buildCallCount++;
      if (buildCallCount === 1) {
        return { exitCode: 1, stdout: '', stderr: 'build failed', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(buildCallCount).toBeGreaterThanOrEqual(2);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should execute lintCommand in sync-epoch validation and recover on failure', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        lintCommand: 'npm run lint',
      },
      execution: { maxRetriesPerTask: 2 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 3 },
        },
      },
    });

    let lintAttempts = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('lint')) {
        lintAttempts++;
        if (lintAttempts === 1) {
          return { exitCode: 1, stdout: '', stderr: 'clippy lint failure', killed: false, duration: 0 };
        }
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(lintAttempts).toBeGreaterThanOrEqual(2);
      expect(env.ctx.phase4Snapshot?.lintCommandRuns).toBeGreaterThanOrEqual(2);
      expect(env.mockLauncher.invocations.some(i => i.agent === 'parity-failure-resolver')).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should never run dependent tasks concurrently within the same multi-level epoch', async () => {
    // Levels 0 and 1 are merged into epoch 0 (levelsPerSync = 2):
    // a and b are at level 0 (independent, distinct files); c depends on a at level 1.
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },
      { ...makeTask('task-b'), targetFiles: ['src/b.ts'] },
      { ...makeTask('task-c', ['task-a']), targetFiles: ['src/c.ts'] },
    ];

    const completedSet = new Set<string>();
    const active = new Set<string>();
    let cSawARunningOrIncomplete = false;
    let maxLevel0Concurrency = 0;

    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'code-migrator') {
        if (inv.workItemId === 'task-c' && (!completedSet.has('task-a') || active.has('task-a'))) {
          cSawARunningOrIncomplete = true;
        }
        active.add(inv.workItemId);
        if (inv.workItemId === 'task-a' || inv.workItemId === 'task-b') {
          maxLevel0Concurrency = Math.max(maxLevel0Concurrency, active.size);
        }
        await new Promise(resolve => setTimeout(resolve, 25));
        active.delete(inv.workItemId);
      }
      const res = await baseLauncher(inv);
      if (inv.agent === 'parity-verifier') {
        completedSet.add(inv.workItemId);
      }
      return res;
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      execution: { maxParallelAgents: 3 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const result = await runPhase4(env);

    expect(result.status).toBe('completed');
    expect(cSawARunningOrIncomplete).toBe(false);
    expect(maxLevel0Concurrency).toBe(2);
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-a', 'task-b', 'task-c']);
  });

  it('should throw when epoch convergence is exhausted', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 2 },
        },
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'build always fails', killed: false, duration: 0,
    });

    try {
      await expect(runPhase4(env)).rejects.toThrow();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('indexes actual accepted shadow-Git diff paths (new helpers, lib edits, tests, deletions) rather than only planned targetFiles', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/planned.rs', 'src/helper.rs', 'src/lib.rs', 'src/obsolete.rs'] },
    ];

    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: AgentInvocation) => {
      const outDir = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
      if (inv.agent === 'code-migrator') {
        await mkdir(join(outDir, 'src'), { recursive: true });
        await mkdir(join(outDir, 'tests'), { recursive: true });
        await writeFile(join(outDir, 'src/planned.rs'), 'pub fn planned() {}\n');
        await writeFile(join(outDir, 'src/helper.rs'), 'pub fn helper() {}\n');
        await writeFile(join(outDir, 'src/lib.rs'), 'pub mod planned; pub mod helper;\n');
        await unlink(join(outDir, 'src/obsolete.rs'));
      } else if (inv.agent === 'test-writer') {
        await mkdir(join(outDir, 'tests'), { recursive: true });
        await writeFile(join(outDir, 'tests/planned_test.rs'), '#[test] fn ok() {}\n');
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    // Seed a pre-existing file that the migrator deletes so the diff includes a deletion
    await mkdir(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
    await writeFile(join(env.ctx.config.target.outputPath, 'src/obsolete.rs'), 'pub fn old() {}\n');
    await commitBaselineTargetFiles(env);

    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
    );
    const updateSpy = vi.spyOn(indexer, 'updateForFiles');
    env.ctx.targetIndexer = indexer;

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const indexedFiles = updateSpy.mock.calls[0]![0]!.sort();
    const outRoot = env.ctx.config.target.outputPath;
    expect(indexedFiles).toEqual([
      resolve(outRoot, 'src/helper.rs'),
      resolve(outRoot, 'src/lib.rs'),
      resolve(outRoot, 'src/obsolete.rs'),
      resolve(outRoot, 'src/planned.rs'),
      resolve(outRoot, 'tests/planned_test.rs'),
    ].sort());
  });

  it('invokes rebuildWithScip() at compilation-unit completion boundary when allowSubprocessExecution is true', async () => {
    // unit-a spans across an intermediate unassigned task (closure cannot cross it):
    // Epoch 0 completes task-1 (unit-a still has task-2 pending) -> no SCIP rebuild yet
    // Epoch 1 completes task-mid (no unit) -> no SCIP rebuild yet
    // Epoch 2 completes task-2 (last task in unit-a) -> triggers rebuildWithScip()
    const tasks: MigrationTask[] = [
      { ...makeTask('task-1'), compilationUnit: 'unit-a', targetFiles: ['src/u1.rs'] },
      { ...makeTask('task-mid', ['task-1']), targetFiles: ['src/mid.rs'] },
      { ...makeTask('task-2', ['task-mid']), compilationUnit: 'unit-a', targetFiles: ['src/u2.rs'] },
    ];

    const scipCallsAtEpoch: number[] = [];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      kb: { execution: { allowSubprocessExecution: true } },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
      { execution: { allowSubprocessExecution: true } },
    );
    const rebuildSpy = vi.spyOn(indexer, 'rebuildWithScip');
    const origComplete = env.checkpoint.completeTasks.bind(env.checkpoint);
    vi.spyOn(env.checkpoint, 'completeTasks').mockImplementation(async (items) => {
      await origComplete(items);
      scipCallsAtEpoch.push(rebuildSpy.mock.calls.length);
    });
    env.ctx.targetIndexer = indexer;

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    // Before task-2 finished (epochs 0 and 1), rebuildWithScip had NOT run yet
    expect(scipCallsAtEpoch).toEqual([0, 0, 0]);
    // Once task-2 completed unit-a in epoch 2, rebuildWithScip ran exactly once
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
    expect(indexer.isScipFresh).toBe(true);
  });

  it('skips rebuildWithScip() at compilation-unit completion when allowSubprocessExecution is false', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-1'), compilationUnit: 'unit-a', targetFiles: ['src/u1.rs'] },
    ];

    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      kb: { execution: { allowSubprocessExecution: false } },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
    );
    const rebuildSpy = vi.spyOn(indexer, 'rebuildWithScip');
    env.ctx.targetIndexer = indexer;

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(rebuildSpy).not.toHaveBeenCalled();
  });

  // ─── Item 1: Final-Iteration Convergence Re-Validation ────────────

  it('should accept a repaired epoch when build fix succeeds on the final convergence iteration', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    let buildCalls = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      buildCalls++;
      // Call 1: initial validateId fails; Call 2 (inside recovery fixId): passes; Call 3 (post-fix re-validate in checkId): passes
      if (buildCalls === 1) {
        return { exitCode: 1, stdout: '', stderr: 'src/auth.ts(10,5): error TS2304', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(buildCalls).toBe(3);
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001']);
      expect(env.mockLauncher.invocations.some(i => i.agent === 'parity-failure-resolver')).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should still roll back when final-iteration build fix passes build but post-fix re-validation fails lint', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        lintCommand: 'npm run lint',
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    let buildCalls = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('build')) {
        buildCalls++;
        if (buildCalls === 1) {
          return { exitCode: 1, stdout: '', stderr: 'build error', killed: false, duration: 0 };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
      }
      // lint always fails during final re-validation
      return { exitCode: 1, stdout: '', stderr: 'lint error', killed: false, duration: 0 };
    });

    try {
      await expect(runPhase4(env)).rejects.toThrow();
      expect(env.checkpoint.getState().completedTasks).toEqual([]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should accept a repaired epoch when test fix succeeds on the final test-convergence iteration', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    let testCalls = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('test')) {
        testCalls++;
        if (testCalls === 1) {
          return { exitCode: 1, stdout: '', stderr: 'FAIL src/auth.ts', killed: false, duration: 0 };
        }
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(testCalls).toBe(3); // initial fail + recovery pass + post-fix re-validate pass
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001']);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  // ─── Item 2: Post-Compilation Serial test-writer Ordering ─────────

  it('should run test-writer serially only after build+lint convergence and skip [stubs] tasks', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-stubs'), name: '[stubs] types', targetFiles: ['src/types.ts'] },
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },
      { ...makeTask('task-b'), targetFiles: ['src/b.ts'] },
    ];

    const timeline: string[] = [];
    let activeTestWriters = 0;
    let maxTestWriterConcurrency = 0;
    let testWriterSawActiveMigrator = false;
    let activeMigrators = 0;

    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'code-migrator') activeMigrators++;
      if (inv.agent === 'test-writer') {
        if (activeMigrators > 0) testWriterSawActiveMigrator = true;
        activeTestWriters++;
        maxTestWriterConcurrency = Math.max(maxTestWriterConcurrency, activeTestWriters);
        timeline.push(`test-writer:${inv.workItemId}`);
        await new Promise(resolve => setTimeout(resolve, 15));
        activeTestWriters--;
      } else {
        timeline.push(`${inv.agent}:${inv.workItemId}`);
      }
      const res = await baseLauncher(inv);
      if (inv.agent === 'code-migrator') activeMigrators--;
      return res;
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        lintCommand: 'npm run lint',
        testCommand: 'npm test',
      },
      execution: { maxParallelAgents: 3 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('build')) timeline.push('cmd:build');
      else if (cmdStr.includes('lint')) timeline.push('cmd:lint');
      else if (cmdStr.includes('test')) timeline.push('cmd:test');
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(maxTestWriterConcurrency).toBe(1);
      expect(testWriterSawActiveMigrator).toBe(false);

      const testWriterTasks = env.mockLauncher.invocations
        .filter(i => i.agent === 'test-writer')
        .map(i => i.workItemId);
      expect(testWriterTasks).toEqual(['task-a', 'task-b']);
      expect(testWriterTasks).not.toContain('task-stubs');

      const buildIdx = timeline.indexOf('cmd:build');
      const lintIdx = timeline.indexOf('cmd:lint');
      const firstTestWriterIdx = timeline.findIndex(e => e.startsWith('test-writer:'));
      const lastTestWriterIdx = timeline.findLastIndex(e => e.startsWith('test-writer:'));
      const testIdx = timeline.indexOf('cmd:test');

      expect(buildIdx).toBeGreaterThan(-1);
      expect(lintIdx).toBeGreaterThan(buildIdx);
      expect(firstTestWriterIdx).toBeGreaterThan(lintIdx);
      expect(testIdx).toBeGreaterThan(lastTestWriterIdx);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  // ─── Item 4: Diagnostic-Driven Recovery & Unit-Scoped Validation ──

  it('should narrow buildWaveRecoveryTask to failing tasks from diagnostics and omit lineRange for multi-task recovery', () => {
    const taskA: MigrationTask = {
      ...makeTask('task-a'),
      sourceFiles: ['src/a.c'],
      targetFiles: ['crates/core/src/a.rs'],
      lineRange: { start: 1, end: 50 },
    };
    const taskB: MigrationTask = {
      ...makeTask('task-b'),
      sourceFiles: ['src/b.c'],
      targetFiles: ['crates/core/src/b.rs'],
      lineRange: { start: 51, end: 120 },
    };
    const taskC: MigrationTask = {
      ...makeTask('task-c'),
      sourceFiles: ['src/c.c'],
      targetFiles: ['crates/util/src/c.rs'],
      lineRange: { start: 1, end: 30 },
    };

    // Single failing file diagnostic -> narrows to taskB only
    const singleMatch = buildWaveRecoveryTask(0, [taskA, taskB, taskC], {
      rawError: 'error[E0425]: cannot find value `x`\n --> crates/core/src/b.rs:14:9',
      error: 'build failed',
    }, '/repo/target');
    expect(singleMatch.sourceFiles).toEqual(['src/b.c']);
    expect(singleMatch.targetFiles).toEqual(['crates/core/src/b.rs']);
    expect(singleMatch.lineRange).toEqual({ start: 51, end: 120 });

    // Multi-file diagnostic (strict subset of 2 tasks) -> narrows to [taskA, taskC] and NEVER attaches lineRange
    const multiMatch = buildWaveRecoveryTask(0, [taskA, taskB, taskC], {
      rawError: ' --> crates/core/src/a.rs:10:1\n --> crates/util/src/c.rs:22:3',
      error: 'build failed',
    }, '/repo/target');
    expect(multiMatch.sourceFiles).toEqual(['src/a.c', 'src/c.c']);
    expect(multiMatch.targetFiles).toEqual(['crates/core/src/a.rs', 'crates/util/src/c.rs']);
    expect(multiMatch.lineRange).toBeUndefined();

    // Sub-crate relative path fallback -> matches crates/core/src/b.rs via src/b.rs
    const suffixMatch = buildWaveRecoveryTask(0, [taskA, taskB, taskC], {
      rawError: ' --> src/b.rs:42:5\n',
      error: 'build failed',
    }, '/repo/target');
    expect(suffixMatch.sourceFiles).toEqual(['src/b.c']);
    expect(suffixMatch.targetFiles).toEqual(['crates/core/src/b.rs']);

    // Generic error with no matching file -> falls back to all epoch tasks with NO lineRange
    const fallback = buildWaveRecoveryTask(0, [taskA, taskB, taskC], {
      rawError: 'error: linking with `cc` failed: undefined symbol _foo',
      error: 'build failed',
    }, '/repo/target');
    expect(fallback.sourceFiles).toEqual(['src/a.c', 'src/b.c', 'src/c.c']);
    expect(fallback.targetFiles).toEqual(['crates/core/src/a.rs', 'crates/core/src/b.rs', 'crates/util/src/c.rs']);
    expect(fallback.lineRange).toBeUndefined();
  });

  it('should scope parity-failure-resolver recovery context to the failing epoch task identified by compiler diagnostics', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), sourceFiles: ['src/a.c'], targetFiles: ['src/a.ts'], lineRange: { start: 1, end: 20 } },
      { ...makeTask('task-b'), sourceFiles: ['src/b.c'], targetFiles: ['src/b.ts'], lineRange: { start: 1, end: 40 } },
    ];
    const launcherFn = createMockLauncher();
    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 2 },
        },
      },
    });

    let buildCalls = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      buildCalls++;
      if (buildCalls === 1) {
        return { exitCode: 1, stdout: '', stderr: 'src/b.ts(12,4): error TS2322: Type mismatch', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      const resolverInv = env.mockLauncher.invocations.find(i => i.agent === 'parity-failure-resolver');
      expect(resolverInv).toBeDefined();
      const ctxJson = JSON.parse(await readFile(resolverInv!.contextPath, 'utf-8')) as {
        payload?: { sourceFiles?: string[]; targetFiles?: string[] };
      };
      expect(ctxJson.payload?.sourceFiles).toEqual(['src/b.c']);
      expect(ctxJson.payload?.targetFiles).toEqual(['src/b.ts']);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should use unitBuildCommand on non-final non-full epochs and full workspace commands on periodic test and final epochs', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('a'), compilationUnit: 'crate-a' },
      { ...makeTask('b', ['a']), compilationUnit: 'crate-b' },
      { ...makeTask('c', ['b']), compilationUnit: 'crate-c' },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        buildCommand: 'cargo build --workspace',
        testCommand: 'cargo test --workspace',
        unitBuildCommand: 'cargo build -p {unit}',
        unitTestCommand: 'cargo test -p {unit}',
      },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 2, maxConvergenceIterations: 1 },
        },
      },
    });

    const executedCommands: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      executedCommands.push((args ?? [])[1] ?? '');
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      // Epoch 0 (non-final, non-test, strict subset crate-a): unitBuildCommand
      // Epoch 1 (periodic full-test epoch): full workspace build + test
      // Epoch 2 (final epoch): full workspace build + test
      expect(executedCommands).toEqual([
        'cargo build -p crate-a',
        'cargo build --workspace',
        'cargo test --workspace',
        'cargo build --workspace',
        'cargo test --workspace',
      ]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should use unitBuildCommand and unitTestCommand on non-final epochs when testEveryNEpochs=1, then full workspace on final epoch', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('a'), compilationUnit: 'crate-a' },
      { ...makeTask('b', ['a']), compilationUnit: 'crate-b' },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        buildCommand: 'cargo build --workspace',
        testCommand: 'cargo test --workspace',
        unitBuildCommand: 'cargo build -p {unit}',
        unitTestCommand: 'cargo test -p {unit}',
      },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const executedCommands: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      executedCommands.push((args ?? [])[1] ?? '');
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(executedCommands).toEqual([
        'cargo build -p crate-a',
        'cargo test -p crate-a',
        'cargo build --workspace',
        'cargo test --workspace',
      ]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should resolve {unit} in sync-epoch unitBuildCommand and unitTestCommand from Cargo.toml [package].name', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('a'), compilationUnit: 'sqlite-core' },
      { ...makeTask('b', ['a']), compilationUnit: 'sqlite-engine' },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: {
        language: 'rust',
        buildCommand: 'cargo build --workspace',
        testCommand: 'cargo test --workspace',
        unitBuildCommand: 'cargo build -p {unit}',
        unitTestCommand: 'cargo test -p {unit}',
      },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'sqlite-core', name: 'SQLite Core', targetPath: 'crates/core', sourceFiles: ['src/a.py'], dependsOn: [] },
        { id: 'sqlite-engine', name: 'SQLite Engine', targetPath: 'crates/engine', sourceFiles: ['src/b.py'], dependsOn: ['sqlite-core'] },
      ]),
    );
    const coreDir = join(env.ctx.config.target.outputPath, 'crates', 'core');
    await mkdir(coreDir, { recursive: true });
    await writeFile(
      join(coreDir, 'Cargo.toml'),
      '[package]\nname = "core"\nversion = "0.1.0"\n\n[lib]\nname = "sqlite_core"\n',
      'utf-8',
    );
    await commitBaselineTargetFiles(env);

    const executedCommands: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      executedCommands.push((args ?? [])[1] ?? '');
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(executedCommands).toEqual([
        'cargo build -p core',
        'cargo test -p core',
        'cargo build --workspace',
        'cargo test --workspace',
      ]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  // ─── Item 5: Intra-Phase-4 Budget Gating in Sync-Epoch Mode ───────

  it('should halt before starting the next epoch when options.tokenBudget is exceeded', async () => {
    const tasks: MigrationTask[] = [
      makeTask('task-001'),
      makeTask('task-002', ['task-001']),
    ];
    const launcherFn = createMockLauncher(() => ({
      tokenUsage: { input: 600, output: 400 }, // 1000 tokens per invocation (3 agents in epoch 0 = 3000 tokens)
    }));
    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      execution: { tokenBudget: 1500 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    let caught: unknown;
    try {
      await runPhase4(env);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/Token budget exceeded before epoch 1/);
    expect((caught as Error).cause).toBeInstanceOf(MigrationError);
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-001']);
    expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-002')).toBe(false);
  });

  // ─── Phase 4 Compilation-Unit Milestone Oracles ────────────────────

  it('runs oracle.unitVerifyCommands only when a compilation unit completes in sync-epoch mode and recovers inside the transaction', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-1'), compilationUnit: 'xxhash', targetFiles: ['src/xxh_part1.rs'] },
      { ...makeTask('task-2', ['task-1']), compilationUnit: 'xxhash', targetFiles: ['src/xxh_part2.rs'] },
    ];

    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'parity-failure-resolver' && inv.workItemId === 'unit-oracle-xxhash') {
        await writeFile(join(env.ctx.config.target.outputPath, 'xxhash.ok'), 'fixed\n', 'utf-8');
        return baseLauncher(inv);
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      oracle: {
        unitVerifyCommands: {
          xxhash: 'echo "$AAMF_UNIT_ID" >> unit-oracle-runs.log && test -f xxhash.ok || (echo "xxhash vector mismatch" >&2; exit 1)',
        },
      },
      execution: { maxRetriesPerTask: 2 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });
    await mkdir(env.ctx.config.target.outputPath, { recursive: true });

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-1', 'task-2']);
    // Unit oracle ran only in epoch 1 (initial fail + recovery pass = 2 entries, NOT in epoch 0)
    const runsLog = (await readFile(join(env.ctx.config.target.outputPath, 'unit-oracle-runs.log'), 'utf-8'))
      .trim()
      .split('\n');
    expect(runsLog).toEqual(['xxhash', 'xxhash']);
    const resolverInv = env.mockLauncher.invocations.find(i => i.workItemId === 'unit-oracle-xxhash');
    expect(resolverInv?.agent).toBe('parity-failure-resolver');
    expect(resolverInv?.phase).toBe(4);
  });

  it('rolls back the epoch transaction when a compilation-unit milestone oracle exhausts retries', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-1'), compilationUnit: 'fse', targetFiles: ['src/fse.rs'] },
    ];
    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'code-migrator') {
        await mkdir(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
        await writeFile(join(env.ctx.config.target.outputPath, 'src', 'fse.rs'), 'broken\n', 'utf-8');
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      oracle: {
        unitVerifyCommands: {
          fse: 'echo "fse table mismatch" >&2; exit 1',
        },
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    await expect(runPhase4(env)).rejects.toThrow(/Unit oracle verification for "fse" failed/);
    expect(env.checkpoint.getState().completedTasks).toEqual([]);
  });

  it('synchronizes Rust pub mod declarations at the quiescent barrier before epoch build validation', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-bits'), targetFiles: ['crates/common/src/lib/common/bits.rs'] },
    ];
    const baseLauncher = createMockLauncher();
    let libRsAtBuildTime = '';
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'code-migrator' && inv.workItemId === 'task-bits') {
        const outDir = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'crates', 'common', 'src', 'lib', 'common'), { recursive: true });
        await writeFile(
          join(outDir, 'crates', 'common', 'src', 'lib', 'common', 'bits.rs'),
          'pub fn clz(v: u32) -> u32 { v.leading_zeros() }\n',
        );
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        buildCommand: 'cargo check',
      },
      pipeline: {
        migration: {
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 1,
            maxConvergenceIterations: 1,
          },
        },
      },
    });
    const commonRoot = join(env.ctx.config.target.outputPath, 'crates', 'common');
    await mkdir(join(commonRoot, 'src'), { recursive: true });
    await writeFile(
      join(commonRoot, 'Cargo.toml'),
      '[package]\nname = "common"\nversion = "0.1.0"\nedition = "2021"\n',
    );
    await writeFile(join(commonRoot, 'src', 'lib.rs'), '//! Common\n');
    await commitBaselineTargetFiles(env);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, _args, opts) => {
      libRsAtBuildTime = await readFile(
        join(opts?.cwd ?? env.ctx.config.target.outputPath, 'crates', 'common', 'src', 'lib.rs'),
        'utf-8',
      );
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(libRsAtBuildTime).toContain('pub mod lib;');
      expect(
        await readFile(join(env.ctx.config.target.outputPath, 'crates', 'common', 'src', 'lib', 'common', 'mod.rs'), 'utf-8'),
      ).toContain('pub mod bits;');
    } finally {
      spawnSpy.mockRestore();
    }
  });




  it('runs target module-tree sync after parallel migrate and before parity-verifier in sync-epoch mode', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['crates/core/src/alpha.rs'], compilationUnit: 'core' },
      { ...makeTask('task-b'), targetFiles: ['crates/core/src/beta.rs'], compilationUnit: 'core' },
    ];
    let libRsAtParityA = '';
    let libRsAtParityB = '';

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const workRoot = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
        const crateSrc = join(workRoot, 'crates', 'core', 'src');
        if (inv.agent === 'code-migrator' && inv.workItemId === 'task-a') {
          await writeFile(join(crateSrc, 'alpha.rs'), 'pub fn alpha() -> u32 { 1 }\n', 'utf-8');
        }
        if (inv.agent === 'code-migrator' && inv.workItemId === 'task-b') {
          await writeFile(join(crateSrc, 'beta.rs'), 'pub fn beta() -> u32 { 2 }\n', 'utf-8');
        }
        if (inv.agent === 'parity-verifier' && inv.workItemId === 'task-a') {
          libRsAtParityA = await readFile(join(crateSrc, 'lib.rs'), 'utf-8');
        }
        if (inv.agent === 'parity-verifier' && inv.workItemId === 'task-b') {
          libRsAtParityB = await readFile(join(crateSrc, 'lib.rs'), 'utf-8');
        }
        return createMockLauncher()(inv);
      },
      tasks,
      {
        target: {
          language: 'rust',
          buildCommand: undefined,
          testCommand: undefined,
        },
        pipeline: {
          migration: {
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const crateDir = join(env.ctx.config.target.outputPath, 'crates', 'core');
    await mkdir(join(crateDir, 'src'), { recursive: true });
    await writeFile(join(crateDir, 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\nedition = "2021"\n', 'utf-8');
    await writeFile(join(crateDir, 'src', 'lib.rs'), '//! core\n', 'utf-8');
    await commitBaselineTargetFiles(env);

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(libRsAtParityA).toContain('pub mod alpha;');
    expect(libRsAtParityB).toContain('pub mod beta;');
    const finalLibRs = await readFile(join(crateDir, 'src', 'lib.rs'), 'utf-8');
    expect(finalLibRs).toContain('pub mod alpha;');
    expect(finalLibRs).toContain('pub mod beta;');
  });

  it('schedules epochs bottom-up by compilation-unit DAG layer while running independent sibling units in parallel', () => {
    const units = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['a.c', 'b.c'], dependsOn: [] },
      { id: 'legacy', name: 'Legacy', targetPath: 'crates/legacy', sourceFiles: ['l.c'], dependsOn: ['core'] },
      { id: 'extra', name: 'Extra', targetPath: 'crates/extra', sourceFiles: ['e.c'], dependsOn: ['core'] },
      { id: 'cli', name: 'CLI', targetPath: 'crates/cli', sourceFiles: ['m.c'], dependsOn: ['legacy', 'extra'] },
    ];
    // Notice cli-header and extra-root have 0 task-level dependencies!
    const tasks: MigrationTask[] = [
      { ...makeTask('core-1'), compilationUnit: 'core' },
      { ...makeTask('core-2', ['core-1']), compilationUnit: 'core' },
      { ...makeTask('legacy-1', ['core-1']), compilationUnit: 'legacy' },
      { ...makeTask('extra-root'), compilationUnit: 'extra' },
      { ...makeTask('cli-header'), compilationUnit: 'cli' },
    ];

    const layered = computeEpochs(tasks, 1, units);
    // Layer 0 (core): epoch 0 = [core-1, core-2] (closure expands within layer 0)
    // Layer 1 (legacy + extra in parallel): epoch 1 = [legacy-1, extra-root]
    // Layer 2 (cli): epoch 2 = [cli-header]
    expect(layered.map(ep => ep.tasks.map(t => t.id))).toEqual([
      ['core-1', 'core-2'],
      ['legacy-1', 'extra-root'],
      ['cli-header'],
    ]);
  });

  it('re-verifies parity when parity-failure-resolver modifies files and returns needs-review, passing if only minor issues remain', async () => {
    let parityCalls = 0;
    let resolverCalls = 0;
    const task: MigrationTask = { ...makeTask('task-debug'), targetFiles: ['src/debug.ts'] };

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'parity-verifier') {
          parityCalls++;
          if (parityCalls === 1) {
            return {
              ...base,
              extensions: {
                outputParsed: true,
                structuredStatus: 'completed',
                structuredOutput: {
                  status: 'completed',
                  taskId: 'task-debug',
                  outputFiles: [],
                  parity: 'partial',
                  issues: [
                    { severity: 'major', description: 'Missing runtime assertion', details: 'd', sourceLocation: 'a:1' },
                    { severity: 'minor', description: 'Minor build cfg ergonomics', details: 'd', sourceLocation: 'a:2' },
                  ],
                },
              },
            };
          }
          // After resolver fixed the major issue, only the non-blocking minor issue remains
          return {
            ...base,
            extensions: {
              outputParsed: true,
              structuredStatus: 'completed',
              structuredOutput: {
                status: 'completed',
                taskId: 'task-debug',
                outputFiles: [],
                parity: 'partial',
                issues: [
                  { severity: 'minor', description: 'Minor build cfg ergonomics', details: 'd', sourceLocation: 'a:2' },
                ],
              },
            },
          };
        }
        if (inv.agent === 'parity-failure-resolver') {
          resolverCalls++;
          return {
            ...base,
            success: false,
            error: 'Agent reported status "needs-review"',
            extensions: {
              outputParsed: true,
              structuredStatus: 'needs-review',
              failureKind: 'review-required',
              reviewRequired: true,
              outputFiles: ['src/debug.ts'],
              structuredOutput: {
                status: 'needs-review',
                outputFiles: ['src/debug.ts'],
                taskId: 'task-debug',
                failureType: 'parity',
                strategyApplied: 'Fixed major assertion issue; left minor cfg ergonomics',
                attempts: 1,
                scopeReduced: false,
                notes: 'Major issue fixed; minor issue deferred.',
              },
            },
          };
        }
        return base;
      },
      [task],
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        execution: { maxRetriesPerTask: 3 },
        pipeline: {
          migration: {
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(resolverCalls).toBe(1);
    // 1 initial parity check + 1 re-verification after resolver's needs-review edits
    expect(parityCalls).toBe(2);
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-debug']);
  });

  it('binds both graph construction and runner concurrency to the persisted epoch execution settings', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('t1'), targetFiles: ['src/t1.ts'] },
      { ...makeTask('t2', ['t1']), targetFiles: ['src/t2.ts'] },
      { ...makeTask('t3', ['t2']), targetFiles: ['src/t3.ts'] },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    // First build freezes 3 single-task epochs
    const firstFlow = await buildPhase4Subflow(env.flowCtx);
    expect(env.checkpoint.getState().frozenEpochPlan).toEqual([
      { index: 0, levels: [0], taskIds: ['t1'] },
      { index: 1, levels: [1], taskIds: ['t2'] },
      { index: 2, levels: [2], taskIds: ['t3'] },
    ]);
    expect(firstFlow.nodes.some(n => n.id === 'epoch-2-commit')).toBe(true);

    const original = { ...env.ctx.config.pipeline.migration.epochs };
    const concurrency = env.ctx.config.execution.maxParallelAgents;
    await env.checkpoint.load(env.ctx.config.projectName);
    env.ctx.config.pipeline.migration.epochs = {
      ...original, levelsPerSync: 3, testEveryNEpochs: 2,
    };
    await expect(buildPhase4Subflow(env.flowCtx)).rejects.toThrow(/execution settings differ/);
    env.ctx.config.pipeline.migration.epochs = original;
    env.ctx.config.execution.maxParallelAgents++;
    expect(() => computePhase4RunnerOptions(env.ctx)).toThrow(/maxParallelAgents/);
    env.ctx.config.execution.maxParallelAgents = concurrency;
    expect(computePhase4RunnerOptions(env.ctx).concurrentNodes).toBe(true);
    const resumedFlow = await buildPhase4Subflow(env.flowCtx);
    expect(resumedFlow.nodes.some(n => n.id === 'epoch-2-commit')).toBe(true);
    expect(env.ctx.phase4Snapshot?.plannedEpochCount).toBe(3);
  });

  it('retries a transient logical test-writer failure before rolling back the epoch', async () => {
    let testWriterAttempts = 0;
    const task: MigrationTask = { ...makeTask('task-tw-retry'), targetFiles: ['src/mod.ts'] };

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'test-writer') {
          testWriterAttempts++;
          if (testWriterAttempts === 1) {
            return {
              ...base,
              exitCode: 0,
              success: false,
              error: 'Agent reported status "needs-review"',
              extensions: {
                outputParsed: true,
                structuredStatus: 'needs-review',
                failureKind: 'review-required',
                reviewRequired: true,
              },
            };
          }
          return base;
        }
        return base;
      },
      [task],
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 3 },
        pipeline: {
          migration: {
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(testWriterAttempts).toBe(2);
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-tw-retry']);
  });

  it('passes resolved unitTestCommand to test-writer payload when task has a compilationUnit', async () => {
    let seenTestCommand: string | undefined;
    const task: MigrationTask = {
      ...makeTask('task-unit-tw'),
      targetFiles: ['crates/zstd-legacy/src/v01.rs'],
      compilationUnit: 'zstd-legacy',
    };

    env = await setupFlowTestWithTasks(
      async (inv) => {
        if (inv.agent === 'test-writer') {
          const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            payload?: { testCommand?: string };
          };
          seenTestCommand = ctxJson.payload?.testCommand;
        }
        return createMockLauncher()(inv);
      },
      [task],
      {
        target: {
          language: 'rust',
          buildCommand: undefined,
          testCommand: 'cargo test',
          unitTestCommand: 'cargo test -p {unit}',
        },
        pipeline: {
          migration: {
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });
    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(seenTestCommand).toBe('cargo test -p zstd-legacy');
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('retries parity-verifier once on a structured-output parse failure before failing the epoch', async () => {
    let parityAttempts = 0;
    const task: MigrationTask = { ...makeTask('task-pv-parse'), targetFiles: ['src/block.ts'] };

    env = await setupFlowTestWithTasks(
      createMockLauncher(),
      [task],
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        pipeline: {
          migration: {
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          },
        },
      },
    );
    const baseLauncher = env.mockLauncher.fn;
    env.mockLauncher.fn = async (inv) => {
      const base = await baseLauncher(inv);
      if (inv.agent === 'parity-verifier') {
        parityAttempts++;
        if (parityAttempts === 1) {
          return {
            ...base,
            exitCode: 0,
            success: false,
            error: 'aamf-json parse failed: malformed JSON in aamf-json block',
            extensions: {
              outputParsed: false,
              parseError: 'malformed JSON in aamf-json block',
              failureKind: 'structured-output',
            },
          };
        }
      }
      return base;
    };

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(parityAttempts).toBe(2);
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-pv-parse']);
  });

  it('injects taskScope.unitContext with upstreamUnits and live sameFileTasks status into Phase 4 contexts', async () => {
    const tasks: MigrationTask[] = [
      {
        ...makeTask('task-core'),
        sourceFiles: ['src/codec.c'],
        targetFiles: ['packages/core/src/core.ts'],
        compilationUnit: 'core',
        symbols: [{ name: 'coreInit', kind: 'function', file: 'src/codec.c', startLine: 1, endLine: 10 }],
      },
      {
        ...makeTask('task-split-a', ['task-core']),
        sourceFiles: ['src/codec.c'],
        targetFiles: ['packages/codec/src/codec.ts'],
        compilationUnit: 'codec',
        symbols: [{ name: 'decodeHeader', kind: 'function', file: 'src/codec.c', startLine: 11, endLine: 40 }],
      },
      {
        ...makeTask('task-split-b', ['task-split-a']),
        sourceFiles: ['src/codec.c'],
        targetFiles: ['packages/codec/src/codec.ts'],
        compilationUnit: 'codec',
        symbols: [{ name: 'decodeBlock', kind: 'function', file: 'src/codec.c', startLine: 41, endLine: 120 }],
      },
    ];
    const units = [
      { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['src/codec.c'], dependsOn: [] },
      { id: 'codec', name: 'Codec', targetPath: 'packages/codec', sourceFiles: ['src/codec.c'], dependsOn: ['core'] },
    ];

    const seenUnitContext = new Map<string, unknown>();
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify(units, null, 2),
    );
    const baseLauncher = env.mockLauncher.fn;
    env.mockLauncher.fn = async (inv) => {
      if (inv.agent === 'parity-verifier' && (inv.workItemId === 'task-split-a' || inv.workItemId === 'task-split-b')) {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
          payload?: { taskScope?: { unitContext?: unknown } };
        };
        seenUnitContext.set(inv.workItemId, ctxJson.payload?.taskScope?.unitContext);
      }
      return baseLauncher(inv);
    };

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(seenUnitContext.get('task-split-a')).toEqual({
      unitId: 'codec',
      targetPath: 'packages/codec',
      upstreamUnits: ['core'],
      sameFileTasks: [
        { taskId: 'task-core', status: 'completed', symbolsPreview: ['coreInit'] },
        { taskId: 'task-split-b', status: 'pending', symbolsPreview: ['decodeBlock'] },
      ],
    });
    expect(seenUnitContext.get('task-split-b')).toEqual({
      unitId: 'codec',
      targetPath: 'packages/codec',
      upstreamUnits: ['core'],
      sameFileTasks: [
        { taskId: 'task-core', status: 'completed', symbolsPreview: ['coreInit'] },
        { taskId: 'task-split-a', status: 'pending', symbolsPreview: ['decodeHeader'] },
      ],
    });
  });

  it('bundles cited source/target excerpts for resolver and unified diff + source excerpts for parity-recheck while preserving readOnlyContextFiles and unit contracts', async () => {
    const createBundledTask = (): MigrationTask => ({
      ...makeTask('task-hash'),
      sourceFiles: ['lib/hash.c'],
      targetFiles: ['crates/core/src/hash.rs', 'crates/core/src/lib.rs'],
      facadeFiles: ['crates/core/src/mod.rs'],
      compilationUnit: 'core',
    });
    const createSiblingTask = (): MigrationTask => ({
      ...makeTask('task-other'),
      sourceFiles: ['lib/other.c'],
      targetFiles: ['crates/core/src/other.rs'],
      facadeFiles: ['crates/core/src/mod.rs'],
      compilationUnit: 'core',
    });

    const writeFixtureFiles = async (e: FlowTestEnv) => {
      e.ctx.config.source.path = join(e.tempDir, 'source');
      await mkdir(join(e.ctx.config.source.path, 'lib'), { recursive: true });
      await writeFile(
        join(e.ctx.config.source.path, 'lib', 'hash.c'),
        'int hash_init(int seed) {\n  return seed * 31 + 7;\n}\n',
        'utf-8',
      );
      await writeFile(
        join(e.ctx.config.source.path, 'lib', 'other.c'),
        'int other_fn(void) {\n  return 99;\n}\n',
        'utf-8',
      );
      await mkdir(join(e.ctx.config.target.outputPath, 'crates', 'core', 'src'), { recursive: true });
      await writeFile(
        join(e.ctx.config.target.outputPath, 'crates', 'core', 'src', 'mod.rs'),
        'pub mod hash;\npub mod other;\n',
        'utf-8',
      );
      await commitBaselineTargetFiles(e);
      await mkdir(join(e.ctx.paths.artifactsPlanningDir, 'contracts'), { recursive: true });
      await writeFile(
        join(e.ctx.paths.artifactsPlanningDir, 'contracts', 'core.md'),
        '# Core Unit Contract\n`pub fn hash_init(seed: i32) -> i32`\n',
        'utf-8',
      );
      await writeFile(
        join(e.ctx.paths.artifactsPlanningDir, 'strategy.md'),
        '# Strategy\nPreserve exact arithmetic.\n',
        'utf-8',
      );
    };

    let resolverContextJson: { inputFiles?: string[]; payload?: Record<string, unknown> } | undefined;
    let recheckContextJson: { inputFiles?: string[]; payload?: Record<string, unknown> } | undefined;
    const seenInitialParity = new Set<string>();

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        const workRoot = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
        if (inv.agent === 'code-migrator') {
          if (inv.workItemId === 'task-hash') {
            await writeFile(
              join(workRoot, 'crates', 'core', 'src', 'hash.rs'),
              'pub fn hash_init(seed: i32) -> i32 {\n    seed * 31\n}\n',
              'utf-8',
            );
          } else {
            await writeFile(
              join(workRoot, 'crates', 'core', 'src', 'other.rs'),
              'pub fn other_fn() -> i32 {\n    0\n}\n',
              'utf-8',
            );
          }
          return base;
        }
        if (inv.agent === 'parity-verifier') {
          if (!seenInitialParity.has(inv.workItemId)) {
            seenInitialParity.add(inv.workItemId);
            const isHash = inv.workItemId === 'task-hash';
            return {
              ...base,
              extensions: {
                outputParsed: true,
                structuredStatus: 'completed',
                structuredOutput: {
                  status: 'completed',
                  taskId: inv.workItemId,
                  outputFiles: [],
                  parity: 'partial',
                  issues: [{
                    severity: 'major',
                    description: isHash ? 'Missing +7 offset in hash_init' : 'other_fn returns 0 instead of 99',
                    details: isHash ? 'Source adds 7 after multiplying by 31.' : 'Source returns 99.',
                    sourceLocation: isHash ? 'lib/hash.c:1-3' : 'lib/other.c:1-3',
                    targetLocation: isHash ? 'crates/core/src/hash.rs:1-3' : 'crates/core/src/other.rs:1-3',
                  }],
                },
              },
            };
          }
          if (inv.workItemId === 'task-hash' && !recheckContextJson) {
            recheckContextJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
              inputFiles?: string[];
              payload?: Record<string, unknown>;
            };
          }
          return base;
        }
        if (inv.agent === 'parity-failure-resolver') {
          if (inv.workItemId === 'task-hash') {
            resolverContextJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
              inputFiles?: string[];
              payload?: Record<string, unknown>;
            };
            await writeFile(
              join(workRoot, 'crates', 'core', 'src', 'hash.rs'),
              'pub fn hash_init(seed: i32) -> i32 {\n    seed * 31 + 7\n}\n',
              'utf-8',
            );
            await writeFile(
              join(workRoot, 'crates', 'core', 'src', 'lib.rs'),
              'pub mod hash;\npub use hash::hash_init;\n',
              'utf-8',
            );
            return {
              ...base,
              extensions: {
                outputParsed: true,
                structuredStatus: 'completed',
                outputFiles: ['crates/core/src/hash.rs'],
                structuredOutput: {
                  status: 'completed',
                  outputFiles: ['crates/core/src/hash.rs'],
                  taskId: 'task-hash',
                  failureType: 'parity',
                  strategyApplied: 'Add +7 offset to hash_init and re-export from lib.rs',
                  attempts: 1,
                  scopeReduced: false,
                  notes: 'Matched source formula.',
                },
              },
            };
          }
          await writeFile(
            join(workRoot, 'crates', 'core', 'src', 'other.rs'),
            'pub fn other_fn() -> i32 {\n    99\n}\n',
            'utf-8',
          );
          return {
            ...base,
            extensions: {
              outputParsed: true,
              structuredStatus: 'completed',
              outputFiles: ['crates/core/src/other.rs'],
              structuredOutput: {
                status: 'completed',
                outputFiles: ['crates/core/src/other.rs'],
                taskId: 'task-other',
                failureType: 'parity',
                strategyApplied: 'Return 99',
                attempts: 1,
                scopeReduced: false,
                notes: 'Fixed other_fn.',
              },
            },
          };
        }
        return base;
      },
      [createBundledTask(), createSiblingTask()],
      {
        target: { language: 'rust', buildCommand: undefined, testCommand: undefined },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxParallelAgents: 2, maxRetriesPerTask: 2 },
        pipeline: {
          migration: {
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          },
        },
      },
    );
    await writeFixtureFiles(env);

    const runResult = await runPhase4(env);
    expect(runResult.status).toBe('completed');

    // Resolver received bundled cited source & target excerpts
    const resolverSections = resolverContextJson?.payload?.inlineContextSections as Array<{ title: string; content: string }> | undefined;
    expect(resolverSections?.map(s => s.title)).toEqual([
      'Cited Source Excerpts (Blocking Parity Issues)',
      'Cited Target Excerpts (Blocking Parity Issues)',
    ]);
    expect(resolverSections?.[0]?.content).toContain('return seed * 31 + 7;');
    expect(resolverSections?.[1]?.content).toContain('seed * 31');

    // Parity-recheck produced the exact unified diff (including lib.rs omitted from outputFiles, isolated from task-other) + cited source excerpts
    const recheckSections = recheckContextJson?.payload?.inlineContextSections as Array<{ title: string; content: string }> | undefined;
    expect(recheckSections?.map(s => s.title)).toEqual([
      'Pre-to-Post Resolver Unified Diff',
      'Cited Source Excerpts (Prior Parity Issues)',
    ]);
    expect(recheckSections?.[0]?.content).toContain('-    seed * 31');
    expect(recheckSections?.[0]?.content).toContain('+    seed * 31 + 7');
    expect(recheckSections?.[0]?.content).toContain('+pub use hash::hash_init;');
    expect(recheckSections?.[0]?.content).not.toContain('other_fn');
    expect(recheckSections?.[1]?.content).toContain('return seed * 31 + 7;');

    // Preserved #338 readOnlyContextFiles, #344 per-unit contract slice (and pruned strategy.md), sourceFiles, targetFiles, modifiedFiles
    expect(recheckContextJson?.payload).toMatchObject({
      sourceFiles: ['lib/hash.c'],
      targetFiles: ['crates/core/src/hash.rs', 'crates/core/src/lib.rs'],
      readOnlyContextFiles: ['crates/core/src/mod.rs'],
      modifiedFiles: ['crates/core/src/hash.rs'],
    });
    const coreContractPath = join(env.ctx.paths.artifactsPlanningDir, 'contracts', 'core.md');
    const strategyPath = join(env.ctx.paths.artifactsPlanningDir, 'strategy.md');
    expect(recheckContextJson?.inputFiles).toContain(coreContractPath);
    expect(recheckContextJson?.inputFiles).not.toContain(strategyPath);
  });

  it('applies unit-completion-aware dead-code lint relaxation across incomplete, completing, and final Rust epochs', { timeout: 25_000 }, async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('core-1'), compilationUnit: 'sqlite-core' },
      { ...makeTask('core-2', ['core-1']), compilationUnit: 'sqlite-core' },
      { ...makeTask('eng-1', ['core-2']), compilationUnit: 'sqlite-engine' },
      { ...makeTask('eng-2', ['eng-1']), compilationUnit: 'sqlite-engine' },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: {
        language: 'rust',
        buildCommand: 'cargo build --workspace',
        lintCommand: 'cargo clippy --workspace --all-targets -- -D warnings',
        testCommand: 'cargo test --workspace',
      },
      pipeline: {
        migration: {
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 4,
            maxConvergenceIterations: 1,
          },
        },
      },
    });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'sqlite-core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core-1.py', 'src/core-2.py'], dependsOn: [] },
        { id: 'sqlite-engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/eng-1.py', 'src/eng-2.py'], dependsOn: ['sqlite-core'] },
      ]),
    );
    const coreDir = join(env.ctx.config.target.outputPath, 'crates', 'core');
    await mkdir(coreDir, { recursive: true });
    await writeFile(coreDir + '/Cargo.toml', '[package]\nname = "core-pkg"\nversion = "0.1.0"\n', 'utf-8');
    await commitBaselineTargetFiles(env);

    const executedCommands: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      executedCommands.push((args ?? [])[1] ?? '');
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      const lintCommands = executedCommands.filter(c => c.startsWith('cargo clippy'));
      expect(lintCommands).toEqual([
        // Epoch 0 (sqlite-core completes via unit closure while sqlite-engine incomplete): strict unit lint + relaxed workspace lint
        'cargo clippy -p core-pkg --all-targets -- -D warnings',
        'cargo clippy --workspace --all-targets -- -D warnings -A dead_code',
        // Epoch 1 (final epoch, all units complete): unmodified strict workspace lint
        'cargo clippy --workspace --all-targets -- -D warnings',
      ]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('prefers explicit target.unitLintCommand on completing units and keeps strict lint when no compilation units exist', { timeout: 25_000 }, async () => {
    const multiUnitTasks: MigrationTask[] = [
      { ...makeTask('a1'), compilationUnit: 'unit-a' },
      { ...makeTask('b1', ['a1']), compilationUnit: 'unit-b' },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), multiUnitTasks, {
      target: {
        language: 'rust',
        buildCommand: 'cargo build --workspace',
        lintCommand: 'cargo clippy --workspace -- -D warnings',
        unitLintCommand: 'cargo clippy -p {unit} --lib -- -D warnings',
        testCommand: 'cargo test --workspace',
      },
      pipeline: {
        migration: {
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 2,
            maxConvergenceIterations: 1,
          },
        },
      },
    });

    const executedMulti: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    let spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      executedMulti.push((args ?? [])[1] ?? '');
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });
    try {
      expect((await runPhase4(env)).status).toBe('completed');
      expect(executedMulti.filter(c => c.startsWith('cargo clippy'))).toEqual([
        // Epoch 0: unit-a completes while unit-b incomplete -> explicit unitLintCommand + relaxed workspace lint
        'cargo clippy -p unit-a --lib -- -D warnings',
        'cargo clippy --workspace -- -D warnings -A dead_code',
        // Epoch 1: final epoch -> strict workspace lint
        'cargo clippy --workspace -- -D warnings',
      ]);
    } finally {
      spawnSpy.mockRestore();
      await env.cleanup();
    }

    // No compilation units -> strict lint on every epoch (no dead_code relaxation)
    const ungroupedTasks: MigrationTask[] = [makeTask('t1'), makeTask('t2', ['t1'])];
    env = await setupFlowTestWithTasks(createMockLauncher(), ungroupedTasks, {
      target: {
        language: 'rust',
        buildCommand: 'cargo build --workspace',
        lintCommand: 'cargo clippy --workspace -- -D warnings',
      },
      pipeline: {
        migration: {
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 2,
            maxConvergenceIterations: 1,
          },
        },
      },
    });
    const executedUngrouped: string[] = [];
    spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      executedUngrouped.push((args ?? [])[1] ?? '');
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });
    try {
      expect((await runPhase4(env)).status).toBe('completed');
      expect(executedUngrouped.filter(c => c.startsWith('cargo clippy'))).toEqual([
        'cargo clippy --workspace -- -D warnings',
        'cargo clippy --workspace -- -D warnings',
      ]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('falls back to flat level slicing in computeEpochs when multiple compilation units are independent (single layer)', () => {
    const units = [
      { id: 'unit-a', name: 'A', targetPath: 'crates/a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'unit-b', name: 'B', targetPath: 'crates/b', sourceFiles: ['b.c'], dependsOn: [] },
    ];
    const tasks: MigrationTask[] = [
      { ...makeTask('t1'), compilationUnit: 'unit-a' },
      { ...makeTask('t2'), compilationUnit: 'unit-b' },
    ];
    const epochs = computeEpochs(tasks, 1, units);
    expect(epochs).toHaveLength(1);
    expect(epochs[0]!.tasks.map(t => t.id).sort()).toEqual(['t1', 't2']);
  });

  it('warns and continues on formatCommand failure and runs unitLintCommand when lintCommand is omitted', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('t1'), compilationUnit: 'unit-a' },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: {
        language: 'rust',
        formatCommand: 'cargo fmt --check',
        buildCommand: 'cargo build',
        unitLintCommand: 'cargo clippy -p {unit}',
      },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });
    const executed: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmd = (args ?? [])[1] ?? '';
      executed.push(cmd);
      if (cmd === 'cargo fmt --check') {
        return { exitCode: 1, stdout: '', stderr: 'formatting drift', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });
    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(executed).toEqual(['cargo fmt --check', 'cargo build', 'cargo clippy -p unit-a']);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('halts and rolls back when post-test-writer epoch test convergence exhausts maxConvergenceIterations', async () => {
    const tasks: MigrationTask[] = [makeTask('t1')];
    let testWriterRan = false;
    const baseLauncher = createMockLauncher();
    env = await setupFlowTestWithTasks(async (inv) => {
      if (inv.agent === 'test-writer') testWriterRan = true;
      return baseLauncher(inv);
    }, tasks, {
      target: {
        language: 'typescript',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmd = (args ?? [])[1] ?? '';
      if (cmd === 'npm test' && testWriterRan) {
        return { exitCode: 1, stdout: '', stderr: 'unit test failed after test-writer', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });
    try {
      await expect(runPhase4(env)).rejects.toThrow(/failed to converge after 1 iteration/);
      expect(testWriterRan).toBe(true);
      expect(env.checkpoint.getState().completedTasks).toEqual([]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('retries seal parity recovery when revalidation fails on attempt 1 and succeeds on attempt 2 without testCommand', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-seal'), targetFiles: ['src/mod.ts'] },
    ];
    let sealRecoveryCount = 0;
    let parityCalls = 0;
    const baseLauncher = createMockLauncher();
    env = await setupFlowTestWithTasks(async (inv) => {
      const workRoot = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
      if (inv.agent === 'code-migrator' && inv.workItemId === 'task-seal') {
        await mkdir(join(workRoot, 'src'), { recursive: true });
        await writeFile(join(workRoot, 'src', 'mod.ts'), 'export const v = 1;\n', 'utf-8');
        return baseLauncher(inv);
      }
      if (inv.agent === 'test-writer') {
        // Trigger a post-integration semantic production edit so commitId must re-verify parity at seal.
        await writeFile(join(workRoot, 'src', 'mod.ts'), 'export const v = 2;\n', 'utf-8');
        return baseLauncher(inv);
      }
      if (inv.agent === 'parity-verifier') {
        parityCalls++;
        if (parityCalls === 2) {
          // Seal parity check fails on the post-test-writer edit -> triggers seal parity recovery
          const base = await baseLauncher(inv);
          return {
            ...base,
            extensions: {
              ...base.extensions,
              outputParsed: true,
              structuredOutput: {
                agent: 'parity-verifier',
                status: 'completed',
                taskId: inv.workItemId,
                parity: 'fail',
                issues: [{
                  severity: 'major',
                  description: 'semantic regression introduced by test-writer',
                  details: 'Expected value 1',
                  sourceLocation: 'src/mod.py:1',
                  targetLocation: 'src/mod.ts:1',
                }],
              },
            },
          };
        }
        return baseLauncher(inv);
      }
      if (inv.agent === 'parity-failure-resolver') {
        sealRecoveryCount++;
        await writeFile(join(workRoot, 'src', 'mod.ts'), `export const v = ${sealRecoveryCount === 1 ? 'broken' : '1'};\n`, 'utf-8');
        return baseLauncher(inv);
      }
      return baseLauncher(inv);
    }, tasks, {
      target: {
        language: 'typescript',
        buildCommand: 'npm run build',
      },
      execution: { maxRetriesPerTask: 3 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args, opts) => {
      const cmd = (args ?? [])[1] ?? '';
      if (cmd === 'npm run build') {
        const modPath = join(opts?.cwd ?? env.ctx.config.target.outputPath, 'src', 'mod.ts');
        const content = await readFile(modPath, 'utf-8').catch(() => '');
        if (content.includes('broken')) {
          return { exitCode: 1, stdout: '', stderr: 'compile error on attempt 1', killed: false, duration: 0 };
        }
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });
    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(sealRecoveryCount).toBe(2);
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-seal']);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('continues parity resolution via retry-next when parity-failure-resolver fails attempt 1 and succeeds on attempt 2', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-retry-next'), targetFiles: ['src/r.ts'] },
    ];
    let parityCalls = 0;
    let resolverCalls = 0;
    const baseLauncher = createMockLauncher();
    env = await setupFlowTestWithTasks(async (inv) => {
      const workRoot = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
      if (inv.agent === 'code-migrator') {
        await mkdir(join(workRoot, 'src'), { recursive: true });
        await writeFile(join(workRoot, 'src', 'r.ts'), 'export const r = 0;\n', 'utf-8');
        return baseLauncher(inv);
      }
      if (inv.agent === 'parity-verifier') {
        parityCalls++;
        if (parityCalls === 1) {
          const base = await baseLauncher(inv);
          return {
            ...base,
            extensions: {
              ...base.extensions,
              outputParsed: true,
              structuredOutput: {
                agent: 'parity-verifier',
                status: 'completed',
                taskId: inv.workItemId,
                parity: 'fail',
                issues: [{
                  severity: 'major',
                  description: 'initial parity failure',
                  details: 'Expected r = 1',
                  sourceLocation: 'src/r.py:1',
                  targetLocation: 'src/r.ts:1',
                }],
              },
            },
          };
        }
        return baseLauncher(inv);
      }
      if (inv.agent === 'parity-failure-resolver') {
        resolverCalls++;
        if (resolverCalls === 1) {
          // Partial edit before failing triggers `retry-next` rather than no-op halt
          await writeFile(join(workRoot, 'src', 'r.ts'), 'export const r = 0.5;\n', 'utf-8');
          const base = await baseLauncher(inv);
          return {
            ...base,
            success: false,
            exitCode: 1,
            error: 'transient resolver failure',
            extensions: { ...base.extensions, outputFiles: ['src/r.ts'] },
          };
        }
        await writeFile(join(workRoot, 'src', 'r.ts'), 'export const r = 1;\n', 'utf-8');
        const base = await baseLauncher(inv);
        return {
          ...base,
          extensions: { ...base.extensions, outputFiles: ['src/r.ts'] },
        };
      }
      return baseLauncher(inv);
    }, tasks, {
      target: { language: 'typescript' },
      execution: { maxRetriesPerTask: 3 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(resolverCalls).toBe(2);
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-retry-next']);
  });

  it('rejects seal revalidation when private parity-verifier mutates managed files', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-tamper'), targetFiles: ['src/t.ts'] },
    ];
    let parityCalls = 0;
    const baseLauncher = createMockLauncher();
    env = await setupFlowTestWithTasks(async (inv) => {
      const workRoot = inv.extensions?.workingDirectory ?? env.ctx.config.target.outputPath;
      if (inv.agent === 'code-migrator') {
        await mkdir(join(workRoot, 'src'), { recursive: true });
        await writeFile(join(workRoot, 'src', 't.ts'), 'export const t = 1;\n', 'utf-8');
        return baseLauncher(inv);
      }
      if (inv.agent === 'test-writer') {
        await writeFile(join(workRoot, 'src', 't.ts'), 'export const t = 2;\n', 'utf-8');
        return baseLauncher(inv);
      }
      if (inv.agent === 'parity-verifier') {
        parityCalls++;
        if (parityCalls === 2) {
          // Mutate a managed file inside the verifier's private workspace
          await writeFile(join(workRoot, 'src', 't.ts'), 'export const t = 999;\n', 'utf-8');
        }
        return baseLauncher(inv);
      }
      return baseLauncher(inv);
    }, tasks, {
      target: { language: 'typescript' },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
        },
      },
    });

    await expect(runPhase4(env)).rejects.toThrow(/Private parity verifier changed managed files/);
  });
});
