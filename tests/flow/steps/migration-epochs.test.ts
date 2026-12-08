/**
 * Phase 4 — Iterative Migration: Sync-Epoch Mode (step-level tests)
 *
 * Tests the sync-epoch execution path, covering: epoch scheduling from
 * topological levels, compilation-unit closure expansion, selective
 * build/test at epoch boundaries, and convergence recovery.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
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
import { MigrationError, ensureGitRepositoryReady } from '../../../src/flow/steps/shared.js';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { Phase4CheckpointAdapter } from '../../../src/flow/checkpoint-adapter.js';
import type { MigrationFlowContext } from '../../../src/flow/context.js';
import type { AgentInvocation, MigrationTask } from '../../../src/agents/types.js';
import {
  setupFlowTestWithTasks,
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
    concurrency: computePhase4Concurrency(e.ctx),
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
    const epochs = computeEpochs(tasks, 2, false);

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
    const epochs = computeEpochs(tasks, 1, false);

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
    const epochs = computeEpochs(tasks, 3, false);

    // levels 0+1+2 → epoch 0, level 3 → epoch 1
    expect(epochs).toHaveLength(2);
    expect(epochs[0]!.tasks.map(t => t.id)).toEqual(['a', 'b', 'c']);
    expect(epochs[1]!.tasks.map(t => t.id)).toEqual(['d']);
  });

  it('should return empty array for empty task list', () => {
    expect(computeEpochs([], 2, false)).toEqual([]);
  });

  it('should handle all tasks in a single level', () => {
    const tasks = [makeTask('a'), makeTask('b'), makeTask('c')];
    const epochs = computeEpochs(tasks, 2, false);

    expect(epochs).toHaveLength(1);
    expect(epochs[0]!.tasks.map(t => t.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('should expand epoch for compilation-unit closure', () => {
    // task-a and task-c are in the same compilation unit.
    // task-c is at level 2, but should be pulled into epoch 0 (levels 0+1)
    // because task-a at level 0 shares a compilation unit with it.
    const tasks: MigrationTask[] = [
      { ...makeTask('a'), compilationUnit: 'crate-core' },           // level 0
      { ...makeTask('b', ['a']), compilationUnit: 'crate-util' },    // level 1
      { ...makeTask('c', ['a']), compilationUnit: 'crate-core' },    // level 1 (same unit as a)
      { ...makeTask('d', ['b', 'c']), compilationUnit: 'crate-api' }, // level 2
    ];
    // levels: [a] → [b,c] → [d]
    // levelsPerSync=1 without closure: 3 epochs
    // with closure on unit 'crate-core': a (level 0) → expand to pull c (level 1) → epoch 0 contains a, c
    // but wait, c depends on a (which is in this epoch), so dependency closure is met.
    const epochs = computeEpochs(tasks, 1, true);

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
    const epochs = computeEpochs(tasks, 1, true);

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
    const epochs = computeEpochs(tasks, 2, false);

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
        const root = env.ctx.config.target.outputPath;
        if (inv.workItemId !== task.id) return base;
        calls.push(inv.agent);
        const { payload } = JSON.parse(await readFile(inv.contextPath, 'utf8')) as {
          payload: { targetFiles: string[]; readOnlyContextFiles?: string[]; inlineContextSections?: Array<{content: string}> };
        };
        if (inv.agent === 'code-migrator') {
          expect(payload.readOnlyContextFiles).toContain(blocker.facadeFile);
          await writeFile(join(root, task.targetFiles[0]!), 'implementation candidate');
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
          expect(repairScope.map(f => resolve(root, f)).sort()).toEqual(
            [...task.targetFiles, ...owner.targetFiles, blocker.facadeFile].map(f => resolve(root, f)).sort());
          expect(payload.readOnlyContextFiles ?? []).not.toContain(blocker.facadeFile);
          if (outcome !== 'waives without edits') {
            await writeFile(join(root, blocker.facadeFile), 'wired');
          }
          if (outcome === 'unreported write') await writeFile(join(root, 'src/unowned.ts'), 'unreported');
          const setsScopeReduced = outcome === 'waives without edits' ||
            outcome === 'edits with scopeReduced then passes' ||
            outcome === 'edits with scopeReduced still blocked';
          return { ...base, extensions: { outputParsed: true, structuredOutput: { status: 'completed',
            outputFiles: [], scopeReduced: setsScopeReduced } } };
        }
        return base;
      }, [owner, task], {
        target: { unitTestCommand: outcome === 'test fails' ? 'exit 1' : undefined },
        execution: { maxRetriesPerTask: 3 },
        pipeline: { migration: { mode: 'sync-epoch', qualityPolicy: 'strict', epochs: { levelsPerSync: 2 } } },
      });
      const root = env.ctx.config.target.outputPath;
      await mkdir(join(root, 'src'), { recursive: true });
      for (const file of [blocker.facadeFile, ...owner.targetFiles]) await writeFile(join(root, file), 'original');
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 2 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
      target: { git: { enabled: false, autoInit: false, commitPerTask: true } },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
        },
      },
    });

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(await env.ctx.targetChanges.has('phase-4-epoch-0')).toBe(false);
  });

  it('should represent per-level barrier behavior via sync-epoch (levelsPerSync=1, testEveryNEpochs=1, preferCompilationUnitClosure=false)', () => {
    const tasks = [
      makeTask('t1', []),
      makeTask('t2', ['t1']),
      makeTask('t3', ['t2']),
    ];
    const epochs = computeEpochs(tasks, 1, false);
    expect(epochs).toHaveLength(3);
    expect(epochs.map(e => e.tasks.map(t => t.id))).toEqual([['t1'], ['t2'], ['t3']]);
    expect(epochs.map(e => e.levels)).toEqual([[0], [1], [2]]);
  });

  it('should allow parallel concurrency in sync-epoch mode', () => {
    // sync-epoch should behave like wave-barrier for concurrency
    const mockConfig = {
      config: {
        target: { git: { enabled: true } },
        execution: { maxParallelAgents: 4 },
        pipeline: { migration: { mode: 'sync-epoch' as const } },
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 2, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 3 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 3 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 2 },
          qualityPolicy: 'strict',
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
      { ...makeTask('task-a'), targetFiles: ['src/planned.rs'] },
    ];

    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'code-migrator') {
        const outDir = env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'src'), { recursive: true });
        await mkdir(join(outDir, 'tests'), { recursive: true });
        await writeFile(join(outDir, 'src/planned.rs'), 'pub fn planned() {}\n');
        await writeFile(join(outDir, 'src/helper.rs'), 'pub fn helper() {}\n');
        await writeFile(join(outDir, 'src/lib.rs'), 'pub mod planned; pub mod helper;\n');
        await unlink(join(outDir, 'src/obsolete.rs'));
      } else if (inv.agent === 'test-writer') {
        const outDir = env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'tests'), { recursive: true });
        await writeFile(join(outDir, 'tests/planned_test.rs'), '#[test] fn ok() {}\n');
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
        },
      },
    });

    // Seed a pre-existing file that the migrator deletes so the diff includes a deletion
    await mkdir(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
    await writeFile(join(env.ctx.config.target.outputPath, 'src/obsolete.rs'), 'pub fn old() {}\n');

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
    // unit-a spans two epochs (levelsPerSync=1, closure disabled):
    // Epoch 0 completes task-1 (unit-a still has task-2 pending) -> no SCIP rebuild yet
    // Epoch 1 completes task-2 (last task in unit-a) -> triggers rebuildWithScip()
    const tasks: MigrationTask[] = [
      { ...makeTask('task-1'), compilationUnit: 'unit-a', targetFiles: ['src/u1.rs'] },
      { ...makeTask('task-2', ['task-1']), compilationUnit: 'unit-a', targetFiles: ['src/u2.rs'] },
    ];

    const scipCallsAtEpoch: number[] = [];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      kb: { execution: { allowSubprocessExecution: true } },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
    // Before task-2 finished (after epoch 0), rebuildWithScip had NOT run yet
    expect(scipCallsAtEpoch).toEqual([0, 0]);
    // Once task-2 completed unit-a in epoch 1, rebuildWithScip ran exactly once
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, maxConvergenceIterations: 2 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 2, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
        },
      },
    });

    await expect(runPhase4(env)).rejects.toThrow(/Unit oracle verification for "fse" failed/);
    expect(env.checkpoint.getState().completedTasks).toEqual([]);
  });

  // ─── Task Quarantine / Graceful Degradation Mode (sync-epoch) ─────────

  it('quarantines a single failing task inside an epoch, rolls back cleanly, replays unaffected sibling, and skips transitive dependents in later epochs', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },                       // level 0 (epoch 0) — fails
      { ...makeTask('task-b'), targetFiles: ['src/b.ts'] },                       // level 0 (epoch 0) — succeeds
      { ...makeTask('task-c', ['task-a']), targetFiles: ['src/c.ts'] },           // level 1 (epoch 1) — depends on task-a -> quarantined
      { ...makeTask('task-d', ['task-b']), targetFiles: ['src/d.ts'] },           // level 1 (epoch 1) — depends on task-b -> completes
      { ...makeTask('task-e', ['task-c']), targetFiles: ['src/e.ts'] },           // level 2 (epoch 2) — transitive dep of task-a -> quarantined
    ];

    const baseLauncher = createMockLauncher((inv) => {
      if (inv.workItemId === 'task-a' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
        return { exitCode: 1, success: false, error: 'task-a unrecoverable error' };
      }
      return {};
    });
    const launcherFn = async (inv: AgentInvocation) => {
      const outDir = env.ctx.config.target.outputPath;
      await mkdir(join(outDir, 'src'), { recursive: true });
      if (inv.agent === 'code-migrator') {
        const fileName = inv.workItemId.replace('task-', '');
        await writeFile(join(outDir, 'src', `${fileName}.ts`), `export const ${fileName} = true;\n`);
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, tasks, {
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 2, maxRetries: 0 },
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          onTaskExhaustion: 'quarantine',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 1,
            preferCompilationUnitClosure: false,
            maxConvergenceIterations: 1,
          },
          qualityPolicy: 'strict',
        },
      },
    });

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');

    // task-b (replayed sibling in epoch 0) and task-d (downstream of task-b in epoch 1) completed cleanly!
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-b', 'task-d']);

    // task-a's partial file was rolled back; task-b and task-d files persisted on disk!
    const { fileExists } = await import('../../../src/util/fs.js');
    expect(await fileExists(join(env.ctx.config.target.outputPath, 'src/a.ts'))).toBe(false);
    expect(await fileExists(join(env.ctx.config.target.outputPath, 'src/b.ts'))).toBe(true);
    expect(await fileExists(join(env.ctx.config.target.outputPath, 'src/d.ts'))).toBe(true);

    // task-a + transitive dependents task-c and task-e quarantined; task-c and task-e never ran!
    expect(env.checkpoint.getQuarantinedTasks()).toEqual([
      expect.objectContaining({ taskId: 'task-a', reason: 'exhausted', rootCauseTaskId: 'task-a' }),
      expect.objectContaining({ taskId: 'task-c', reason: 'upstream-quarantined', rootCauseTaskId: 'task-a' }),
      expect.objectContaining({ taskId: 'task-e', reason: 'upstream-quarantined', rootCauseTaskId: 'task-a' }),
    ]);
    expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-c')).toBe(false);
    expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-e')).toBe(false);
  });

  it('quarantines failing epoch tasks on convergence exhaustion in sync-epoch mode and completes unaffected downstream epochs', async () => {
    // With levelsPerSync=1 + compilationUnitClosure=true:
    //   Epoch 0: [task-a, task-b] (unit u1) — passes
    //   Epoch 1: [task-c] (unit u2) — fails build convergence, rolled back & quarantined with task-c-child
    //   Epoch 2: [task-c-child (skipped), task-d (unaffected, completes!)]
    const multiEpochTasks: MigrationTask[] = [
      { ...makeTask('task-a'), compilationUnit: 'u1', targetFiles: ['src/a.ts'] },
      { ...makeTask('task-b', ['task-a']), compilationUnit: 'u1', targetFiles: ['src/b.ts'] },
      { ...makeTask('task-c', ['task-a']), compilationUnit: 'u2', targetFiles: ['src/c.ts'] },
      { ...makeTask('task-c-child', ['task-c']), compilationUnit: 'u2-ext', targetFiles: ['src/c-child.ts'] },
      { ...makeTask('task-d', ['task-b']), compilationUnit: 'u3', targetFiles: ['src/d.ts'] },
    ];

    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'code-migrator' && inv.workItemId === 'task-c') {
        const outDir = env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'src'), { recursive: true });
        await writeFile(join(outDir, 'src/c.ts'), 'broken convergence code\n');
      }
      if (inv.agent === 'code-migrator' && inv.workItemId === 'task-d') {
        const outDir = env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'src'), { recursive: true });
        await writeFile(join(outDir, 'src/d.ts'), 'export const d = true;\n');
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, multiEpochTasks, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 2, maxRetries: 0 },
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          onTaskExhaustion: 'quarantine',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 1,
            preferCompilationUnitClosure: true,
            maxConvergenceIterations: 1,
          },
          qualityPolicy: 'strict',
        },
      },
    });

    const { fileExists } = await import('../../../src/util/fs.js');
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      // Fail build whenever Epoch 1's broken src/c.ts is present in target working tree
      if (await fileExists(join(env.ctx.config.target.outputPath, 'src/c.ts'))) {
        return { exitCode: 1, stdout: '', stderr: 'compile error in src/c.ts', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');

      // Epoch 0 (task-a, task-b) and unaffected Epoch 2 task (task-d) completed!
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-a', 'task-b', 'task-d']);
      // Epoch 1 (task-c) was rolled back cleanly so src/c.ts is gone and Epoch 2 build passed!
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src/c.ts'))).toBe(false);
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src/d.ts'))).toBe(true);

      // task-c and its downstream dependent task-c-child were quarantined; task-c-child never ran!
      expect(env.checkpoint.getQuarantinedTasks()).toEqual([
        expect.objectContaining({ taskId: 'task-c', reason: 'exhausted', rootCauseTaskId: 'task-c' }),
        expect.objectContaining({ taskId: 'task-c-child', reason: 'upstream-quarantined', rootCauseTaskId: 'task-c' }),
      ]);
      expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-c-child')).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('synchronizes Rust pub mod declarations at the quiescent barrier before epoch build validation', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-bits'), targetFiles: ['crates/common/src/lib/common/bits.rs'] },
    ];
    const baseLauncher = createMockLauncher();
    let libRsAtBuildTime = '';
    const launcherFn = async (inv: AgentInvocation) => {
      if (inv.agent === 'code-migrator' && inv.workItemId === 'task-bits') {
        const outDir = env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'crates', 'common', 'src', 'lib', 'common'), { recursive: true });
        await writeFile(
          join(outDir, 'crates', 'common', 'Cargo.toml'),
          '[package]\nname = "common"\nversion = "0.1.0"\nedition = "2021"\n',
        );
        await writeFile(join(outDir, 'crates', 'common', 'src', 'lib.rs'), '//! Common\n');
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
          mode: 'sync-epoch',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 1,
            preferCompilationUnitClosure: false,
            maxConvergenceIterations: 1,
          },
        },
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      libRsAtBuildTime = await readFile(
        join(env.ctx.config.target.outputPath, 'crates', 'common', 'src', 'lib.rs'),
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

  it('skips validation and commit on resume when all tasks in an epoch are already quarantined in checkpoint', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'false',
      },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          onTaskExhaustion: 'quarantine',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 1,
            preferCompilationUnitClosure: false,
            maxConvergenceIterations: 1,
          },
        },
      },
    });

    // Simulate crash right after epoch-0 minor-repass quarantined task-a:
    // skippedEpochs in memory is empty on fresh buildPhase4Subflow, and
    // earlier nodes of epoch-0 are already completed in the subflow checkpoint.
    await env.checkpoint.quarantineTasks([{
      taskId: 'task-a',
      reason: 'exhausted',
      rootCauseTaskId: 'task-a',
      summary: 'exhausted before crash',
      quarantinedAt: new Date().toISOString(),
    }]);
    await env.checkpoint.recordCompletedExecution({
      executionId: 'phase-4-sync-epoch/epoch-0-start',
      flowId: 'phase-4-sync-epoch',
      ownerPhase: 4,
      subflowKey: 'phase-4',
    });
    await env.checkpoint.recordCompletedExecution({
      executionId: 'phase-4-sync-epoch/epoch-0-tasks',
      flowId: 'phase-4-sync-epoch',
      ownerPhase: 4,
      subflowKey: 'phase-4',
    });
    await env.checkpoint.recordCompletedExecution({
      executionId: 'phase-4-sync-epoch/epoch-0-minor-repass',
      flowId: 'phase-4-sync-epoch',
      ownerPhase: 4,
      subflowKey: 'phase-4',
    });

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(env.checkpoint.getState().completedTasks).toEqual([]);
    expect(env.mockLauncher.invocations).toHaveLength(0);
  });

  it('handles sync-epoch quarantine across minor-repass, test-writer, test convergence, and unit oracle failures', async () => {
    // 1. Quarantine during test-writer stage rolls back siblings cleanly and skips downstream dependents
    const twTasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },
      { ...makeTask('task-b'), targetFiles: ['src/b.ts'] },
      { ...makeTask('task-c', ['task-a']), targetFiles: ['src/c.ts'] },
    ];
    env = await setupFlowTestWithTasks(
      createMockLauncher((inv) => {
        if (inv.agent === 'test-writer' && inv.workItemId === 'task-a') {
          return { exitCode: 1, success: false, error: 'test-writer crashed on task-a' };
        }
        return {};
      }),
      twTasks,
      {
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );
    expect((await runPhase4(env)).status).toBe('completed');
    expect(env.checkpoint.getQuarantinedTasks()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: 'task-a', reason: 'exhausted' }),
        expect.objectContaining({ taskId: 'task-b', reason: 'upstream-quarantined', rootCauseTaskId: 'task-a' }),
        expect.objectContaining({ taskId: 'task-c', reason: 'upstream-quarantined', rootCauseTaskId: 'task-a' }),
      ]),
    );

    // 2. Quarantine during minor-repass stage rolls back siblings cleanly
    await env.cleanup();
    const repassTasks: MigrationTask[] = [
      { ...makeTask('task-r1'), targetFiles: ['src/r1.ts'] },
      { ...makeTask('task-r2'), targetFiles: ['src/r2.ts'] },
    ];
    let r1ParityCalls = 0;
    env = await setupFlowTestWithTasks(
      createMockLauncher((inv) => {
        if (inv.agent === 'parity-verifier' && inv.workItemId === 'task-r1') {
          r1ParityCalls++;
          if (r1ParityCalls === 1) {
            return {
              extensions: {
                outputParsed: true,
                structuredOutput: {
                  status: 'completed',
                  parity: 'partial',
                  issues: [{
                    severity: 'minor',
                    description: 'minor nit',
                    details: 'nit',
                    sourceLocation: 'src/r1.c:1',
                  }],
                },
              },
            };
          }
          // Unusable parity result during minor-repass triggers MigrationError -> quarantined
          return { exitCode: 1, success: false, error: 'minor repass verifier failed' };
        }
        return {};
      }),
      repassTasks,
      {
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            minorRepass: true,
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );
    expect((await runPhase4(env)).status).toBe('completed');
    expect(env.checkpoint.getQuarantinedTasks()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: 'task-r1', reason: 'exhausted' }),
        expect.objectContaining({ taskId: 'task-r2', reason: 'upstream-quarantined', rootCauseTaskId: 'task-r1' }),
      ]),
    );

    // 3. Quarantine during test-convergence exhaustion & unit-oracle exhaustion + format warning + {unitPath} resolution
    await env.cleanup();
    const testFailTasks: MigrationTask[] = [
      { ...makeTask('task-t1'), compilationUnit: 'u1', targetFiles: ['crates/u1/src/t1.rs'] },
      { ...makeTask('task-t2', ['task-t1']), compilationUnit: 'u2', targetFiles: ['crates/u2/src/t2.rs'] },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), testFailTasks, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        formatCommand: 'rustfmt --check',
        buildCommand: 'cargo build',
        testCommand: 'cargo test',
        unitBuildCommand: 'cargo build --manifest-path {unitPath}/Cargo.toml',
        unitTestCommand: 'cargo test --manifest-path {unitPath}/Cargo.toml',
      },
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          onTaskExhaustion: 'quarantine',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
        },
      },
    });
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('rustfmt')) return { exitCode: 1, stdout: '', stderr: 'fmt diff', killed: false, duration: 0 };
      if (cmdStr.includes('test')) return { exitCode: 1, stdout: '', stderr: 'test failed', killed: false, duration: 0 };
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });
    try {
      expect((await runPhase4(env)).status).toBe('completed');
      expect(env.checkpoint.getQuarantinedTasks()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ taskId: 'task-t1', reason: 'exhausted' }),
          expect.objectContaining({ taskId: 'task-t2', reason: 'upstream-quarantined', rootCauseTaskId: 'task-t1' }),
        ]),
      );
    } finally {
      spawnSpy.mockRestore();
    }

    // 4. Unit-oracle exhaustion under quarantine mode + in-epoch transitive failed dependency skip (levelsPerSync=2)
    await env.cleanup();
    const unitOracleTasks: MigrationTask[] = [
      { ...makeTask('task-u1'), compilationUnit: 'core', targetFiles: ['src/u1.ts'] },
      { ...makeTask('task-u2', ['task-u1']), compilationUnit: 'core', targetFiles: ['src/u2.ts'] },
    ];
    env = await setupFlowTestWithTasks(createMockLauncher(), unitOracleTasks, {
      oracle: {
        unitVerifyCommands: { core: 'echo "oracle fail" >&2; exit 1' },
      },
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          onTaskExhaustion: 'quarantine',
          epochs: { levelsPerSync: 2, testEveryNEpochs: 1, preferCompilationUnitClosure: true, maxConvergenceIterations: 1 },
          qualityPolicy: 'advisory',
        },
      },
    });
    expect((await runPhase4(env)).status).toBe('completed');
    expect(env.checkpoint.getQuarantinedTasks().map(q => q.taskId).sort()).toEqual(['task-u1', 'task-u2']);
    expect(env.checkpoint.getState().completedTasks).toEqual([]);
  });

  it('skips in-epoch dependent task when upstream task in the same multi-level epoch fails under quarantine', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-root'), targetFiles: ['src/root.ts'] },
      { ...makeTask('task-child', ['task-root']), targetFiles: ['src/child.ts'] },
      { ...makeTask('task-grandchild', ['task-child']), targetFiles: ['src/grandchild.ts'] },
      { ...makeTask('task-sibling'), targetFiles: ['src/sibling.ts'] },
    ];
    env = await setupFlowTestWithTasks(
      createMockLauncher((inv) => {
        if (inv.workItemId === 'task-root' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          return { exitCode: 1, success: false, error: 'root failed' };
        }
        return {};
      }),
      tasks,
      {
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            epochs: { levelsPerSync: 3, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-sibling']);
    expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-child')).toBe(false);
    expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-grandchild')).toBe(false);
    expect(env.checkpoint.getQuarantinedTasks().map(q => q.taskId).sort()).toEqual([
      'task-child',
      'task-grandchild',
      'task-root',
    ]);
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
        const crateSrc = join(env.ctx.config.target.outputPath, 'crates', 'core', 'src');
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
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const crateDir = join(env.ctx.config.target.outputPath, 'crates', 'core');
    await mkdir(join(crateDir, 'src'), { recursive: true });
    await writeFile(join(crateDir, 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\nedition = "2021"\n', 'utf-8');
    await writeFile(join(crateDir, 'src', 'lib.rs'), '//! core\n', 'utf-8');

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(libRsAtParityA).toContain('pub mod alpha;');
    expect(libRsAtParityA).toContain('pub mod beta;');
    expect(libRsAtParityB).toContain('pub mod alpha;');
    expect(libRsAtParityB).toContain('pub mod beta;');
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

    const layered = computeEpochs(tasks, 1, false, units, true);
    // Layer 0 (core): epoch 0 = [core-1], epoch 1 = [core-2]
    // Layer 1 (legacy + extra in parallel): epoch 2 = [legacy-1, extra-root]
    // Layer 2 (cli): epoch 3 = [cli-header]
    expect(layered.map(ep => ep.tasks.map(t => t.id))).toEqual([
      ['core-1'],
      ['core-2'],
      ['legacy-1', 'extra-root'],
      ['cli-header'],
    ]);

    // When disabled, all 0-dep tasks land together in Epoch 0 regardless of unit layer
    const unlayered = computeEpochs(tasks, 1, false, units, false);
    expect(unlayered[0]!.tasks.map(t => t.id)).toEqual(['core-1', 'extra-root', 'cli-header']);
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
            mode: 'sync-epoch',
            minorRepass: true,
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(resolverCalls).toBe(1);
    // 1 initial parity check + 1 re-verification after resolver's needs-review edits + 1 post-minor-repass check
    expect(parityCalls).toBe(3);
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-debug']);
  });

  it('runs parity-gate (parity-failure-resolver) serially after all parallel parity-verifier checks finish', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },
      { ...makeTask('task-b'), targetFiles: ['src/b.ts'] },
    ];
    const events: string[] = [];
    const seenInitialParity = new Set<string>();
    let activeResolvers = 0;
    let maxConcurrentResolvers = 0;

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'parity-verifier') {
          events.push(`parity-start:${inv.workItemId}`);
          if (!seenInitialParity.has(inv.workItemId)) {
            seenInitialParity.add(inv.workItemId);
            await new Promise(r => setTimeout(r, 15));
            events.push(`parity-end:${inv.workItemId}`);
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
                  issues: [{ severity: 'major', description: 'needs re-export', details: 'd', sourceLocation: 'a:1' }],
                },
              },
            };
          }
          events.push(`parity-end:${inv.workItemId}`);
          return base;
        }
        if (inv.agent === 'parity-failure-resolver') {
          activeResolvers++;
          maxConcurrentResolvers = Math.max(maxConcurrentResolvers, activeResolvers);
          events.push(`resolver-start:${inv.workItemId}`);
          await new Promise(r => setTimeout(r, 10));
          events.push(`resolver-end:${inv.workItemId}`);
          activeResolvers--;
          return base;
        }
        return base;
      },
      tasks,
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        execution: { maxParallelAgents: 4, maxRetriesPerTask: 2 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const flow = await buildPhase4Subflow(env.flowCtx);
    expect(flow.nodes.some(n => n.id === 'epoch-0-parity-gate-task-a')).toBe(true);
    expect(flow.nodes.some(n => n.id === 'epoch-0-parity-gate-task-b')).toBe(true);

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(maxConcurrentResolvers).toBe(1);
    const firstResolverIdx = events.findIndex(e => e.startsWith('resolver-start:'));
    const parityEndA = events.indexOf('parity-end:task-a');
    const parityEndB = events.indexOf('parity-end:task-b');
    expect(firstResolverIdx).toBeGreaterThan(parityEndA);
    expect(firstResolverIdx).toBeGreaterThan(parityEndB);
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
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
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
      ...original, scheduler: 'ready-dag', levelsPerSync: 3, testEveryNEpochs: 2,
    };
    await expect(buildPhase4Subflow(env.flowCtx)).rejects.toThrow(/execution settings differ/);
    expect(() => computePhase4RunnerOptions(env.ctx)).toThrow(/scheduler/);
    env.ctx.config.pipeline.migration.epochs = original;
    env.ctx.config.execution.maxParallelAgents++;
    expect(() => computePhase4RunnerOptions(env.ctx)).toThrow(/maxParallelAgents/);
    env.ctx.config.execution.maxParallelAgents = concurrency;
    expect(computePhase4RunnerOptions(env.ctx).concurrentNodes).toBeUndefined();
    const resumedFlow = await buildPhase4Subflow(env.flowCtx);
    expect(resumedFlow.nodes.some(n => n.id === 'epoch-2-commit')).toBe(true);
    expect(env.ctx.phase4Snapshot?.plannedEpochCount).toBe(3);
  });

  it('checkpoints multi-batch epochs per batch so Batch 0 survives Batch 1 failure and clean-tree resume accepts matching acceptedWorkingTreeOid', async () => {
    let failT2 = true;
    const migratedCounts: Record<string, number> = {};
    const tasks: MigrationTask[] = [
      { ...makeTask('t1'), targetFiles: ['src/t1.ts'] },
      { ...makeTask('t2', ['t1']), targetFiles: ['src/t2.ts'] },
    ];

    const baseLauncher = createMockLauncher();
    env = await setupFlowTestWithTasks(
      async (inv) => {
        if (inv.workItemId === 't2' && failT2 && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          if (inv.agent === 'code-migrator') {
            migratedCounts[inv.workItemId] = (migratedCounts[inv.workItemId] ?? 0) + 1;
          }
          const base = await baseLauncher(inv);
          return { ...base, success: false, exitCode: 1, error: 't2 failed' };
        }
        if (inv.agent === 'code-migrator') {
          migratedCounts[inv.workItemId] = (migratedCounts[inv.workItemId] ?? 0) + 1;
          const targetRel = inv.workItemId === 't1' ? 'src/t1.ts' : 'src/t2.ts';
          await mkdir(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
          await writeFile(join(env.ctx.config.target.outputPath, targetRel), `export const ${inv.workItemId} = true;\n`, 'utf-8');
        }
        return baseLauncher(inv);
      },
      tasks,
      {
        target: {
          git: {
            enabled: true,
            autoInit: true,
            commitPerTask: false,
            allowEmptyTaskCommits: false,
            authorName: 'AAMF Test',
            authorEmail: 'test@local.invalid',
          },
        },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 2, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
            qualityPolicy: 'advisory',
          },
        },
      },
    );

    const flow = await buildPhase4Subflow(env.flowCtx);
    expect(flow.nodes.some(n => n.id === 'epoch-0-tasks-batch-0-parity-gate-t1')).toBe(true);
    expect(flow.nodes.some(n => n.id === 'epoch-0-tasks-batch-1-parity-gate-t2')).toBe(true);

    await ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true });

    // Run 1: Batch 0 (t1) succeeds and is checkpointed; Batch 1 (t2) fails
    await expect(runPhase4(env)).rejects.toThrow(/t2/);
    expect(migratedCounts['t1']).toBe(1);
    expect(migratedCounts['t2']).toBeGreaterThanOrEqual(1);
    expect(env.checkpoint.getState().acceptedWorkingTreeOid).toBeDefined();

    // Batch 0 file survived on disk after Batch 1 rollback
    const t1Content = await readFile(join(env.ctx.config.target.outputPath, 'src', 't1.ts'), 'utf-8');
    expect(t1Content).toContain('export const t1 = true;');

    // Clean-tree resume check accepts working tree matching acceptedWorkingTreeOid
    await expect(
      ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true }),
    ).resolves.toBeUndefined();

    // Unexpected dirty user file is still rejected by ensureGitRepositoryReady
    const roguePath = join(env.ctx.config.target.outputPath, 'rogue-user-edit.txt');
    await writeFile(roguePath, 'unexpected dirty file\n', 'utf-8');
    await expect(
      ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true }),
    ).rejects.toThrow(/clean initial working tree/);
    await unlink(roguePath);

    // Run 2 (resume): Batch 0 (t1) must NOT re-run; only Batch 1 (t2) runs
    failT2 = false;
    const t2CallsBeforeResume = migratedCounts['t2']!;
    const run2 = await runPhase4(env);
    expect(run2.status).toBe('completed');
    expect(migratedCounts['t1']).toBe(1);
    expect(migratedCounts['t2']).toBe(t2CallsBeforeResume + 1);
    expect(env.checkpoint.getState().completedTasks.sort()).toEqual(['t1', 't2']);
    expect(env.checkpoint.getState().acceptedWorkingTreeOid).toBeUndefined();
    expect(env.checkpoint.getState().epochBaselineTreeOid).toBeUndefined();

    // Epoch commit must have staged and committed BOTH Batch 0 (t1) and Batch 1 (t2), leaving git status clean
    const statusAfterCommit = execFileSync('git', ['status', '--porcelain'], {
      cwd: env.ctx.config.target.outputPath,
      encoding: 'utf-8',
    });
    expect(statusAfterCommit.trim()).toBe('');
    const committedFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], {
      cwd: env.ctx.config.target.outputPath,
      encoding: 'utf-8',
    }).split('\n').filter(Boolean);
    expect(committedFiles).toContain('src/t1.ts');
    expect(committedFiles).toContain('src/t2.ts');
  });

  it('preserves accepted multi-batch migrations on post-batch test-writer failure so resume skips completed batches and commits cleanly', async () => {
    let failTestWriterOnce = true;
    const migratedCounts: Record<string, number> = {};
    const tasks: MigrationTask[] = [
      { ...makeTask('t1'), targetFiles: ['src/t1.ts'] },
      { ...makeTask('t2', ['t1']), targetFiles: ['src/t2.ts'] },
    ];

    const baseLauncher = createMockLauncher();
    env = await setupFlowTestWithTasks(
      async (inv) => {
        if (inv.agent === 'test-writer' && inv.workItemId === 't2' && failTestWriterOnce) {
          failTestWriterOnce = false;
          const base = await baseLauncher(inv);
          return { ...base, success: false, exitCode: 1, error: 'test-writer crashed on t2' };
        }
        if (inv.agent === 'code-migrator') {
          migratedCounts[inv.workItemId] = (migratedCounts[inv.workItemId] ?? 0) + 1;
          const targetRel = inv.workItemId === 't1' ? 'src/t1.ts' : 'src/t2.ts';
          await mkdir(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
          await writeFile(join(env.ctx.config.target.outputPath, targetRel), `export const ${inv.workItemId} = true;\n`, 'utf-8');
        }
        return baseLauncher(inv);
      },
      tasks,
      {
        target: {
          git: {
            enabled: true,
            autoInit: true,
            commitPerTask: false,
            allowEmptyTaskCommits: false,
            authorName: 'AAMF Test',
            authorEmail: 'test@local.invalid',
          },
        },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 2, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
            qualityPolicy: 'advisory',
          },
        },
      },
    );

    await ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true });

    // Run 1: both batches succeed, then post-batch test-writer fails -> rolls back only post-batch scope
    await expect(runPhase4(env)).rejects.toThrow(/test-writer/);
    expect(migratedCounts['t1']).toBe(1);
    expect(migratedCounts['t2']).toBe(1);
    expect(env.checkpoint.getState().acceptedWorkingTreeOid).toBeDefined();
    expect(env.checkpoint.getState().epochBaselineTreeOid).toBeDefined();
    expect(await readFile(join(env.ctx.config.target.outputPath, 'src', 't1.ts'), 'utf-8')).toContain('export const t1 = true;');
    expect(await readFile(join(env.ctx.config.target.outputPath, 'src', 't2.ts'), 'utf-8')).toContain('export const t2 = true;');

    // Run 2 (resume): working tree matches acceptedWorkingTreeOid; skips completed batches and commits cleanly
    await expect(ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true })).resolves.toBeUndefined();
    const run2 = await runPhase4(env);
    expect(run2.status).toBe('completed');
    expect(migratedCounts['t1']).toBe(1);
    expect(migratedCounts['t2']).toBe(1);
    expect(env.checkpoint.getState().acceptedWorkingTreeOid).toBeUndefined();
    expect(env.checkpoint.getState().epochBaselineTreeOid).toBeUndefined();
    const statusAfterCommit = execFileSync('git', ['status', '--porcelain'], {
      cwd: env.ctx.config.target.outputPath,
      encoding: 'utf-8',
    });
    expect(statusAfterCommit.trim()).toBe('');
    const committedFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], {
      cwd: env.ctx.config.target.outputPath,
      encoding: 'utf-8',
    }).split('\n').filter(Boolean);
    expect(committedFiles).toContain('src/t1.ts');
    expect(committedFiles).toContain('src/t2.ts');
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
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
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
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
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
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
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
        sourceFiles: ['src/core.c'],
        targetFiles: ['packages/core/src/core.ts'],
        compilationUnit: 'core',
        symbols: [{ name: 'coreInit', kind: 'function', file: 'src/core.c', startLine: 1, endLine: 10 }],
      },
      {
        ...makeTask('task-split-a', ['task-core']),
        sourceFiles: ['src/codec.c'],
        targetFiles: ['packages/codec/src/codec.ts'],
        compilationUnit: 'codec',
        symbols: [{ name: 'decodeHeader', kind: 'function', file: 'src/codec.c', startLine: 1, endLine: 40 }],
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
      { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'codec', name: 'Codec', targetPath: 'packages/codec', sourceFiles: ['src/codec.c'], dependsOn: ['core'] },
    ];

    const seenUnitContext = new Map<string, unknown>();
    env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
      target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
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
        { taskId: 'task-split-b', status: 'pending', symbolsPreview: ['decodeBlock'] },
      ],
    });
    expect(seenUnitContext.get('task-split-b')).toEqual({
      unitId: 'codec',
      targetPath: 'packages/codec',
      upstreamUnits: ['core'],
      sameFileTasks: [
        { taskId: 'task-split-a', status: 'completed', symbolsPreview: ['decodeHeader'] },
      ],
    });
  });

  // ─── Issue #342: Parallel parity-recheck & per-unit test-writer ───────

  it('runs parity-failure-resolver strictly serially, syncs modules once, then runs parity-recheck in parallel with forwarded metadata', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['crates/core/src/a.rs'] },
      { ...makeTask('task-b'), targetFiles: ['crates/core/src/b.rs'] },
      { ...makeTask('task-c'), targetFiles: ['crates/core/src/c.rs'] },
    ];
    const events: string[] = [];
    const seenInitialParity = new Set<string>();
    const recheckContexts = new Map<string, Record<string, unknown>>();
    const recheckExtensions = new Map<string, Record<string, unknown>>();
    const libRsAtRecheck = new Map<string, string>();
    let activeResolvers = 0;
    let maxConcurrentResolvers = 0;
    let activeRechecks = 0;
    let maxConcurrentRechecks = 0;

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'parity-verifier') {
          if (!seenInitialParity.has(inv.workItemId)) {
            seenInitialParity.add(inv.workItemId);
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
                  issues: [{ severity: 'major', description: `missing edge case in ${inv.workItemId}`, details: 'd', sourceLocation: `${inv.workItemId}:10` }],
                },
              },
            };
          }
          // parity-recheck round
          activeRechecks++;
          maxConcurrentRechecks = Math.max(maxConcurrentRechecks, activeRechecks);
          events.push(`recheck-start:${inv.workItemId}`);
          libRsAtRecheck.set(
            inv.workItemId,
            await readFile(join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'lib.rs'), 'utf-8'),
          );
          const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            payload?: Record<string, unknown>;
          };
          recheckContexts.set(inv.workItemId, ctxJson.payload ?? {});
          recheckExtensions.set(inv.workItemId, { ...(inv.extensions ?? {}) });
          await new Promise(r => setTimeout(r, 35));
          events.push(`recheck-end:${inv.workItemId}`);
          activeRechecks--;
          return base;
        }
        if (inv.agent === 'parity-failure-resolver') {
          activeResolvers++;
          maxConcurrentResolvers = Math.max(maxConcurrentResolvers, activeResolvers);
          events.push(`resolver-start:${inv.workItemId}`);
          const targetRel = tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!;
          await writeFile(join(env.ctx.config.target.outputPath, targetRel), `pub fn ${inv.workItemId.replace('-', '_')}() {}\n`);
          await new Promise(r => setTimeout(r, 10));
          events.push(`resolver-end:${inv.workItemId}`);
          activeResolvers--;
          return {
            ...base,
            extensions: {
              outputParsed: true,
              structuredStatus: 'completed',
              outputFiles: [targetRel],
              structuredOutput: {
                status: 'completed',
                outputFiles: [targetRel],
                taskId: inv.workItemId,
                failureType: 'parity',
                strategyApplied: `fixed ${inv.workItemId}`,
                attempts: 1,
                scopeReduced: false,
                notes: `patched ${targetRel}`,
              },
            },
          };
        }
        return base;
      },
      tasks,
      {
        target: { language: 'rust', buildCommand: undefined, testCommand: undefined },
        execution: { maxParallelAgents: 4, maxRetriesPerTask: 3 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    await mkdir(join(env.ctx.config.target.outputPath, 'crates', 'core', 'src'), { recursive: true });
    await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n');
    await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'lib.rs'), '');

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    // Resolvers MUST remain strictly serial/exclusive
    expect(maxConcurrentResolvers).toBe(1);
    // Read-only parity-recheck MUST run in parallel across tasks in the round
    expect(maxConcurrentRechecks).toBeGreaterThan(1);

    // Every resolver finishes before ANY recheck starts
    const lastResolverEnd = Math.max(
      events.indexOf('resolver-end:task-a'),
      events.indexOf('resolver-end:task-b'),
      events.indexOf('resolver-end:task-c'),
    );
    const firstRecheckStart = events.findIndex(e => e.startsWith('recheck-start:'));
    expect(firstRecheckStart).toBeGreaterThan(lastResolverEnd);

    // Rust module tree was synced AFTER resolvers and BEFORE parallel rechecks began
    for (const task of tasks) {
      const libRs = libRsAtRecheck.get(task.id) ?? '';
      expect(libRs).toContain('pub mod a;');
      expect(libRs).toContain('pub mod b;');
      expect(libRs).toContain('pub mod c;');
    }

    // Exact metadata forwarding on parity-recheck
    for (const task of tasks) {
      expect(recheckExtensions.get(task.id)).toMatchObject({
        attemptNumber: 2,
        maxAttempts: 4,
        invocationReason: 'parity-recheck',
      });
      expect(recheckContexts.get(task.id)).toMatchObject({
        lastResolution: { strategyApplied: `fixed ${task.id}`, notes: `patched ${task.targetFiles[0]}` },
        modifiedFiles: [task.targetFiles[0]],
        priorIssues: [expect.objectContaining({ severity: 'major', description: `missing edge case in ${task.id}` })],
      });
    }
  });

  it('converges across multiple parity recovery rounds in multi-batch epochs, skipping resolved tasks and forwarding priorAttempts', async () => {
    // Batch 0 (level 0): task-a, task-b; Batch 1 (level 1): task-c depends on task-a
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },
      { ...makeTask('task-b'), targetFiles: ['src/b.ts'] },
      { ...makeTask('task-c', ['task-a']), targetFiles: ['src/c.ts'] },
    ];
    const resolverCounts: Record<string, number> = {};
    const parityCounts: Record<string, number> = {};
    let taskBRound2ResolverCtx: Record<string, unknown> | undefined;
    let taskBRound2RecheckCtx: Record<string, unknown> | undefined;
    let taskBRound2RecheckExt: Record<string, unknown> | undefined;

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'parity-verifier') {
          parityCounts[inv.workItemId] = (parityCounts[inv.workItemId] ?? 0) + 1;
          const callNo = parityCounts[inv.workItemId]!;
          if (inv.workItemId === 'task-a' && callNo === 1) {
            return {
              ...base,
              extensions: {
                outputParsed: true,
                structuredStatus: 'completed',
                structuredOutput: {
                  status: 'completed',
                  taskId: 'task-a',
                  outputFiles: [],
                  parity: 'partial',
                  issues: [{ severity: 'major', description: 'issue-a-1', details: 'd', sourceLocation: 'a:1' }],
                },
              },
            };
          }
          if (inv.workItemId === 'task-b' && callNo <= 2) {
            return {
              ...base,
              extensions: {
                outputParsed: true,
                structuredStatus: 'completed',
                structuredOutput: {
                  status: 'completed',
                  taskId: 'task-b',
                  outputFiles: [],
                  parity: 'partial',
                  issues: [{ severity: 'major', description: `issue-b-${callNo}`, details: 'd', sourceLocation: `b:${callNo}` }],
                },
              },
            };
          }
          if (inv.workItemId === 'task-b' && callNo === 3) {
            const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
              payload?: Record<string, unknown>;
            };
            taskBRound2RecheckCtx = ctxJson.payload;
            taskBRound2RecheckExt = { ...(inv.extensions ?? {}) };
          }
          return base;
        }
        if (inv.agent === 'parity-failure-resolver') {
          resolverCounts[inv.workItemId] = (resolverCounts[inv.workItemId] ?? 0) + 1;
          const attempt = resolverCounts[inv.workItemId]!;
          if (inv.workItemId === 'task-b' && attempt === 2) {
            const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
              payload?: Record<string, unknown>;
            };
            taskBRound2ResolverCtx = ctxJson.payload;
          }
          return {
            ...base,
            extensions: {
              outputParsed: true,
              structuredStatus: 'completed',
              outputFiles: [`src/${inv.workItemId === 'task-a' ? 'a' : 'b'}.ts`],
              structuredOutput: {
                status: 'completed',
                outputFiles: [`src/${inv.workItemId === 'task-a' ? 'a' : 'b'}.ts`],
                taskId: inv.workItemId,
                failureType: 'parity',
                strategyApplied: `strategy-${inv.workItemId}-r${attempt}`,
                attempts: attempt,
                scopeReduced: false,
                notes: `notes-${inv.workItemId}-r${attempt}`,
              },
            },
          };
        }
        return base;
      },
      tasks,
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        execution: { maxParallelAgents: 4, maxRetriesPerTask: 3 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            epochs: { levelsPerSync: 2, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    // task-a converged in round 1 (1 resolver, 2 parity calls: initial + round 1 recheck)
    expect(resolverCounts['task-a']).toBe(1);
    expect(parityCounts['task-a']).toBe(2);
    // task-b converged in round 2 (2 resolvers, 3 parity calls: initial + r1 recheck + r2 recheck)
    expect(resolverCounts['task-b']).toBe(2);
    expect(parityCounts['task-b']).toBe(3);
    // task-c passed initial parity with 0 resolvers
    expect(resolverCounts['task-c']).toBeUndefined();
    expect(parityCounts['task-c']).toBe(1);

    // Round 2 resolver and recheck for task-b received accumulated priorAttempts from Round 1
    const remCtx = taskBRound2ResolverCtx?.remediationContext as { priorAttempts?: Array<Record<string, unknown>> } | undefined;
    expect(remCtx?.priorAttempts).toHaveLength(1);
    expect(remCtx?.priorAttempts?.[0]).toMatchObject({
      attempt: 1,
      strategyApplied: 'strategy-task-b-r1',
      resolverNotes: 'notes-task-b-r1',
      unresolvedIssues: ['issue-b-2'],
    });
    expect(taskBRound2RecheckExt).toMatchObject({
      attemptNumber: 3,
      maxAttempts: 4,
      invocationReason: 'parity-recheck',
    });
    expect(taskBRound2RecheckCtx).toMatchObject({
      lastResolution: { strategyApplied: 'strategy-task-b-r2', notes: 'notes-task-b-r2' },
      modifiedFiles: ['src/b.ts'],
      priorAttempts: [expect.objectContaining({ attempt: 1, strategyApplied: 'strategy-task-b-r1' })],
    });
  });

  it('enforces scopeReduced short-circuit, zero-edit quarantine replay, and stagnation circuit breaker across parity rounds', async () => {
    // Part A: task-scope gets scopeReduced: true (skips recheck); task-zero makes zero edits under quarantine -> quarantined while task-scope replays cleanly
    const tasksA: MigrationTask[] = [
      { ...makeTask('task-scope'), targetFiles: ['src/scope.ts'] },
      { ...makeTask('task-zero'), targetFiles: ['src/zero.ts'] },
    ];
    const parityCallsA: Record<string, number> = {};
    const resolverCallsA: Record<string, number> = {};
    const failingParityIssue = (taskId: string) => ({
      outputParsed: true,
      structuredStatus: 'completed' as const,
      structuredOutput: {
        status: 'completed',
        taskId,
        outputFiles: [],
        parity: 'partial',
        issues: [{ severity: 'major', description: `blocking-${taskId}`, details: 'd', sourceLocation: `${taskId}:1` }],
      },
    });

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'parity-verifier') {
          parityCallsA[inv.workItemId] = (parityCallsA[inv.workItemId] ?? 0) + 1;
          return { ...base, extensions: failingParityIssue(inv.workItemId) };
        }
        if (inv.agent === 'parity-failure-resolver') {
          resolverCallsA[inv.workItemId] = (resolverCallsA[inv.workItemId] ?? 0) + 1;
          if (inv.workItemId === 'task-scope') {
            return {
              ...base,
              extensions: {
                outputParsed: true,
                structuredStatus: 'completed',
                outputFiles: [],
                structuredOutput: {
                  status: 'completed',
                  outputFiles: [],
                  taskId: 'task-scope',
                  failureType: 'parity',
                  strategyApplied: 'out-of-scope',
                  attempts: 1,
                  scopeReduced: true,
                },
              },
            };
          }
          // task-zero makes zero edits and fails -> halts immediately without round 2/3
          return {
            ...base,
            success: false,
            exitCode: 1,
            error: 'could not resolve',
            extensions: { outputParsed: false, outputFiles: [] },
          };
        }
        return base;
      },
      tasksA,
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        execution: { maxParallelAgents: 4, maxRetriesPerTask: 3 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const resA = await runPhase4(env);
    expect(resA.status).toBe('completed');
    // task-zero halted after 1 resolver attempt (never ran rounds 2-3 or recheck) and was quarantined
    expect(resolverCallsA['task-zero']).toBe(1);
    expect(parityCallsA['task-zero']).toBe(1);
    expect(env.checkpoint.isTaskQuarantined('task-zero')).toBe(true);
    // task-scope short-circuited via scopeReduced (no parity-recheck in either initial pass or clean replay)
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-scope']);
    expect(parityCallsA['task-scope']).toBe(2); // 1 initial + 1 replay initial, 0 rechecks
    await env.cleanup();

    // Part B: Stagnation on round 2 halts immediately without running rounds 3-4
    const tasksB: MigrationTask[] = [{ ...makeTask('task-stag'), targetFiles: ['src/stag.ts'] }];
    let stagResolvers = 0;
    let stagParities = 0;
    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'parity-verifier') {
          stagParities++;
          return {
            ...base,
            extensions: {
              outputParsed: true,
              structuredStatus: 'completed',
              structuredOutput: {
                status: 'completed',
                taskId: 'task-stag',
                outputFiles: [],
                parity: 'partial',
                issues: [{ severity: 'major', description: 'identical unchanging bug', details: 'd', sourceLocation: 'stag.c:42' }],
              },
            },
          };
        }
        if (inv.agent === 'parity-failure-resolver') {
          stagResolvers++;
          return {
            ...base,
            extensions: {
              outputParsed: true,
              structuredStatus: 'completed',
              outputFiles: ['src/stag.ts'],
              structuredOutput: {
                status: 'completed',
                outputFiles: ['src/stag.ts'],
                taskId: 'task-stag',
                failureType: 'parity',
                strategyApplied: `attempt-${stagResolvers}`,
                attempts: stagResolvers,
                scopeReduced: false,
              },
            },
          };
        }
        return base;
      },
      tasksB,
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        execution: { maxParallelAgents: 2, maxRetriesPerTask: 4 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'halt',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    await expect(runPhase4(env)).rejects.toThrow(/parity-non-minor-exhausted/);
    // Stopped at round 2 stagnation instead of running rounds 3 and 4
    expect(stagResolvers).toBe(2);
    expect(stagParities).toBe(3); // 1 initial + round 1 recheck + round 2 recheck
  });

  it('resumes cleanly mid-round without re-running already-completed resolvers or sibling parity-rechecks', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('task-a'), targetFiles: ['src/a.ts'] },
      { ...makeTask('task-b'), targetFiles: ['src/b.ts'] },
    ];
    const resolverCalls: Record<string, number> = {};
    const recheckCalls: Record<string, number> = {};
    const seenInitial = new Set<string>();
    let failTaskBRecheckOnce = true;
    let resumedTaskBRecheckCtx: Record<string, unknown> | undefined;

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'parity-verifier') {
          if (!seenInitial.has(inv.workItemId)) {
            seenInitial.add(inv.workItemId);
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
                  issues: [{ severity: 'major', description: `bug-${inv.workItemId}`, details: 'd', sourceLocation: `${inv.workItemId}:1` }],
                },
              },
            };
          }
          recheckCalls[inv.workItemId] = (recheckCalls[inv.workItemId] ?? 0) + 1;
          if (inv.workItemId === 'task-b' && failTaskBRecheckOnce) {
            // Let task-a finish its parallel recheck first before simulating crash on task-b
            await new Promise(r => setTimeout(r, 25));
            failTaskBRecheckOnce = false;
            return {
              ...base,
              success: false,
              exitCode: 1,
              error: 'simulated crash during task-b recheck',
              extensions: { outputParsed: false },
            };
          }
          if (inv.workItemId === 'task-b') {
            const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
              payload?: Record<string, unknown>;
            };
            resumedTaskBRecheckCtx = ctxJson.payload;
          }
          return base;
        }
        if (inv.agent === 'parity-failure-resolver') {
          resolverCalls[inv.workItemId] = (resolverCalls[inv.workItemId] ?? 0) + 1;
          return {
            ...base,
            extensions: {
              outputParsed: true,
              structuredStatus: 'completed',
              outputFiles: [`src/${inv.workItemId === 'task-a' ? 'a' : 'b'}.ts`],
              structuredOutput: {
                status: 'completed',
                outputFiles: [`src/${inv.workItemId === 'task-a' ? 'a' : 'b'}.ts`],
                taskId: inv.workItemId,
                failureType: 'parity',
                strategyApplied: `resolved-${inv.workItemId}`,
                attempts: 1,
                scopeReduced: false,
                notes: `persisted-note-${inv.workItemId}`,
              },
            },
          };
        }
        return base;
      },
      tasks,
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxParallelAgents: 4, maxRetriesPerTask: 2 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'halt',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    // Run 1 crashes during task-b's round-1 parity-recheck after both resolvers and task-a's recheck finished
    await expect(runPhase4(env)).rejects.toThrow(/simulated crash during task-b recheck/);
    expect(resolverCalls).toEqual({ 'task-a': 1, 'task-b': 1 });
    expect(recheckCalls['task-a']).toBe(1);
    expect(recheckCalls['task-b']).toBe(1);

    // Simulate process restart: reload checkpoint and clear in-memory parityResults
    await env.checkpoint.load(env.ctx.config.projectName);
    env.ctx.parityResults.clear();

    // Run 2 resumes: skips both completed resolvers and task-a's completed recheck, runs ONLY task-b's recheck!
    const run2 = await runPhase4(env);
    expect(run2.status).toBe('completed');
    expect(resolverCalls).toEqual({ 'task-a': 1, 'task-b': 1 });
    expect(recheckCalls['task-a']).toBe(1);
    expect(recheckCalls['task-b']).toBe(2);
    // Persisted resolver metadata from Run 1 was preserved across resume into Run 2's recheck
    expect(resumedTaskBRecheckCtx).toMatchObject({
      lastResolution: { strategyApplied: 'resolved-task-b', notes: 'persisted-note-task-b' },
      modifiedFiles: ['src/b.ts'],
    });
    expect(env.checkpoint.getState().completedTasks).toEqual(['task-a', 'task-b']);
  });

  it('runs test-writer once per completed compilation unit at its final epoch boundary when testWriterScope is per-unit', async () => {
    // Unit DAG: core (spans epochs 0 & 1) and util (epoch 0 only) -> api (epoch 2)
    const tasks: MigrationTask[] = [
      {
        ...makeTask('core-stubs'),
        name: '[stubs] core types',
        sourceFiles: ['src/core_types.h'],
        targetFiles: ['crates/core/src/types.rs'],
        compilationUnit: 'core',
      },
      {
        ...makeTask('core-1'),
        sourceFiles: ['src/core1.c'],
        targetFiles: ['crates/core/src/core1.rs'],
        compilationUnit: 'core',
      },
      {
        ...makeTask('util-1'),
        sourceFiles: ['src/util1.c'],
        targetFiles: ['crates/util/src/util1.rs'],
        compilationUnit: 'util',
      },
      {
        ...makeTask('core-2', ['core-1']),
        sourceFiles: ['src/core2.c'],
        targetFiles: ['crates/core/src/core2.rs'],
        compilationUnit: 'core',
      },
      {
        ...makeTask('api-1', ['core-2', 'util-1']),
        sourceFiles: ['src/api1.c'],
        targetFiles: ['crates/api/src/api1.rs'],
        compilationUnit: 'api',
      },
    ];
    const units = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core_types.h', 'src/core1.c', 'src/core2.c'], dependsOn: [] },
      { id: 'util', name: 'Util', targetPath: 'crates/util', sourceFiles: ['src/util1.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['src/api1.c'], dependsOn: ['core', 'util'] },
    ];

    const timeline: string[] = [];
    const testWriterPayloads: Array<{ workItemId: string; payload: Record<string, unknown> }> = [];
    const executedCommands: string[] = [];

    env = await setupFlowTestWithTasks(
      async (inv) => {
        if (inv.agent === 'code-migrator') {
          timeline.push(`migrate:${inv.workItemId}`);
        }
        if (inv.agent === 'test-writer') {
          timeline.push(`test-writer:${inv.workItemId}`);
          const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            payload?: Record<string, unknown>;
          };
          testWriterPayloads.push({ workItemId: inv.workItemId, payload: ctxJson.payload ?? {} });
        }
        return createMockLauncher()(inv);
      },
      tasks,
      {
        target: {
          language: 'rust',
          buildCommand: 'cargo build',
          testCommand: 'cargo test',
          unitBuildCommand: 'cargo check -p {unit}',
          unitTestCommand: 'cargo test -p {unit}',
        },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            testWriterScope: 'per-unit',
            epochs: {
              levelsPerSync: 1,
              testEveryNEpochs: 1,
              preferCompilationUnitClosure: false,
              respectCompilationUnitOrder: true,
              maxConvergenceIterations: 1,
            },
          },
        },
      },
    );
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify(units, null, 2),
    );

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (cmd, args) => {
      executedCommands.push(`${cmd} ${(args ?? []).join(' ')}`.trim());
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');

      // Exactly 3 test-writer invocations: 1 for util (epoch 0), 1 for core (epoch 1), 1 for api (epoch 2)
      expect(testWriterPayloads).toHaveLength(3);

      // Epoch 0 ran test-writer for util only (core deferred until epoch 1)
      expect(testWriterPayloads[0]!.workItemId).toBe('util-1');
      expect(testWriterPayloads[0]!.payload).toMatchObject({
        sourceFiles: ['src/util1.c'],
        targetFiles: ['crates/util/src/util1.rs'],
        testCommand: 'cargo test -p util',
      });

      // Epoch 1 ran test-writer once for core covering both core-1 and core-2 (excluding core-stubs)
      expect(testWriterPayloads[1]!.workItemId).toBe('epoch-1-unit-core');
      expect(testWriterPayloads[1]!.payload).toMatchObject({
        sourceFiles: ['src/core1.c', 'src/core2.c'],
        targetFiles: ['crates/core/src/core1.rs', 'crates/core/src/core2.rs'],
        testCommand: 'cargo test -p core',
      });

      // Core test-writer ran BEFORE downstream api migration started
      const coreTestWriterIdx = timeline.indexOf('test-writer:epoch-1-unit-core');
      const apiMigrateIdx = timeline.indexOf('migrate:api-1');
      expect(coreTestWriterIdx).toBeGreaterThan(-1);
      expect(apiMigrateIdx).toBeGreaterThan(coreTestWriterIdx);

      // Epoch 2 ran test-writer once for api
      expect(testWriterPayloads[2]!.workItemId).toBe('api-1');
      expect(testWriterPayloads[2]!.payload).toMatchObject({
        sourceFiles: ['src/api1.c'],
        targetFiles: ['crates/api/src/api1.rs'],
        testCommand: 'cargo test -p api',
      });

      // Build/test validation commands still ran across all 3 epoch boundaries
      expect(executedCommands.some(c => c.includes('cargo check -p core'))).toBe(true);
      expect(executedCommands.some(c => c.includes('cargo test -p core'))).toBe(true);
      expect(executedCommands.some(c => c.includes('cargo build'))).toBe(true);
      expect(executedCommands.some(c => c.includes('cargo test'))).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('falls back to final epoch for unassigned tasks and excludes quarantined tasks in testWriterScope per-unit', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('u-1'), sourceFiles: ['src/u1.c'], targetFiles: ['src/u1.ts'] },
      { ...makeTask('u-bad'), sourceFiles: ['src/bad.c'], targetFiles: ['src/bad.ts'] },
      { ...makeTask('u-2', ['u-1']), sourceFiles: ['src/u2.c'], targetFiles: ['src/u2.ts'] },
    ];
    const testWriterPayloads: Array<{ workItemId: string; payload: Record<string, unknown> }> = [];

    env = await setupFlowTestWithTasks(
      async (inv) => {
        if (inv.workItemId === 'u-bad' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          const base = await createMockLauncher()(inv);
          return { ...base, success: false, exitCode: 1, error: 'u-bad failed' };
        }
        if (inv.agent === 'test-writer') {
          const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            payload?: Record<string, unknown>;
          };
          testWriterPayloads.push({ workItemId: inv.workItemId, payload: ctxJson.payload ?? {} });
        }
        return createMockLauncher()(inv);
      },
      tasks,
      {
        target: { language: 'typescript', buildCommand: undefined, testCommand: undefined },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            testWriterScope: 'per-unit',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );

    const result = await runPhase4(env);
    expect(result.status).toBe('completed');
    expect(env.checkpoint.isTaskQuarantined('u-bad')).toBe(true);
    // Ran once at final epoch (epoch 1) covering u-1 + u-2, excluding quarantined u-bad
    expect(testWriterPayloads).toHaveLength(1);
    expect(testWriterPayloads[0]!.workItemId).toBe('epoch-1-unit-default');
    expect(testWriterPayloads[0]!.payload).toMatchObject({
      sourceFiles: ['src/u1.c', 'src/u2.c'],
      targetFiles: ['src/u1.ts', 'src/u2.ts'],
    });
  });

  it('still runs per-unit test-writer, validates, and commits earlier-epoch unit tests when all tasks in the unit final epoch are quarantined', async () => {
    const tasks: MigrationTask[] = [
      {
        ...makeTask('core-1'),
        sourceFiles: ['src/core1.c'],
        targetFiles: ['crates/core/src/core1.rs'],
        compilationUnit: 'core',
      },
      {
        ...makeTask('core-2', ['core-1']),
        sourceFiles: ['src/core2.c'],
        targetFiles: ['crates/core/src/core2.rs'],
        compilationUnit: 'core',
      },
    ];
    const testWriterPayloads: Array<{ workItemId: string; payload: Record<string, unknown> }> = [];
    const executedCommands: string[] = [];

    const baseLauncher = createMockLauncher();
    env = await setupFlowTestWithTasks(
      async (inv) => {
        if (inv.workItemId === 'core-2' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          const base = await baseLauncher(inv);
          return { ...base, success: false, exitCode: 1, error: 'core-2 failed migration' };
        }
        if (inv.agent === 'code-migrator' && inv.workItemId === 'core-1') {
          await mkdir(join(env.ctx.config.target.outputPath, 'crates', 'core', 'src'), { recursive: true });
          await writeFile(join(env.ctx.config.target.outputPath, 'crates/core/src/core1.rs'), 'pub fn core1() {}\n');
        }
        if (inv.agent === 'test-writer') {
          const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            payload?: Record<string, unknown>;
          };
          testWriterPayloads.push({ workItemId: inv.workItemId, payload: ctxJson.payload ?? {} });
          await mkdir(join(env.ctx.config.target.outputPath, 'crates', 'core', 'tests'), { recursive: true });
          await writeFile(
            join(env.ctx.config.target.outputPath, 'crates/core/tests/core1_test.rs'),
            '#[test] fn test_core1() {}\n',
          );
        }
        return baseLauncher(inv);
      },
      tasks,
      {
        target: {
          language: 'rust',
          buildCommand: 'cargo build',
          testCommand: 'cargo test',
          git: {
            enabled: true,
            autoInit: true,
            commitPerTask: false,
            allowEmptyTaskCommits: false,
            authorName: 'AAMF Test',
            authorEmail: 'test@local.invalid',
          },
        },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            testWriterScope: 'per-unit',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );
    await ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true });

    const spawnMod = await import('../../../src/util/process.js');
    const realSpawn = spawnMod.spawnWithTimeout;
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (cmd, args, opts) => {
      if (cmd === 'git') {
        return realSpawn(cmd, args, opts);
      }
      executedCommands.push(`${cmd} ${(args ?? []).join(' ')}`.trim());
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(env.checkpoint.getState().completedTasks).toEqual(['core-1']);
      expect(env.checkpoint.isTaskQuarantined('core-2')).toBe(true);

      // Even though Epoch 1's only task (core-2) was quarantined, per-unit test-writer still ran for core-1
      expect(testWriterPayloads).toHaveLength(1);
      expect(testWriterPayloads[0]!.workItemId).toBe('core-1');
      expect(testWriterPayloads[0]!.payload).toMatchObject({
        sourceFiles: ['src/core1.c'],
        targetFiles: ['crates/core/src/core1.rs'],
      });
      // Build + test validation ran in Epoch 1 for the newly written unit tests
      expect(executedCommands.filter(c => c.includes('cargo test')).length).toBeGreaterThanOrEqual(2);

      // The unit test file was cleanly committed in Epoch 1's shadow-Git transaction
      const gitStatus = execFileSync('git', ['status', '--porcelain'], {
        cwd: env.ctx.config.target.outputPath,
        encoding: 'utf-8',
      });
      expect(gitStatus.trim()).toBe('');
      const committedFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], {
        cwd: env.ctx.config.target.outputPath,
        encoding: 'utf-8',
      }).split('\n').filter(Boolean);
      expect(committedFiles).toContain('crates/core/tests/core1_test.rs');
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('runs unit-scoped test validation on non-multiple unit-completion epochs when testWriterScope is per-unit and testEveryNEpochs is 2', async () => {
    const tasks: MigrationTask[] = [
      { ...makeTask('core-1'), sourceFiles: ['src/core1.c'], targetFiles: ['crates/core/src/core1.rs'], compilationUnit: 'core' },
      { ...makeTask('util-1'), sourceFiles: ['src/util1.c'], targetFiles: ['crates/util/src/util1.rs'], compilationUnit: 'util' },
      { ...makeTask('core-2', ['core-1']), sourceFiles: ['src/core2.c'], targetFiles: ['crates/core/src/core2.rs'], compilationUnit: 'core' },
      { ...makeTask('api-1', ['core-2', 'util-1']), sourceFiles: ['src/api1.c'], targetFiles: ['crates/api/src/api1.rs'], compilationUnit: 'api' },
    ];
    const units = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core1.c', 'src/core2.c'], dependsOn: [] },
      { id: 'util', name: 'Util', targetPath: 'crates/util', sourceFiles: ['src/util1.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['src/api1.c'], dependsOn: ['core', 'util'] },
    ];
    const timeline: string[] = [];

    env = await setupFlowTestWithTasks(
      async (inv) => {
        if (inv.agent === 'test-writer') {
          timeline.push(`test-writer:${inv.workItemId}`);
        }
        return createMockLauncher()(inv);
      },
      tasks,
      {
        target: {
          language: 'rust',
          buildCommand: 'cargo build',
          testCommand: 'cargo test',
          unitBuildCommand: 'cargo check -p {unit}',
          unitTestCommand: 'cargo test -p {unit}',
        },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            testWriterScope: 'per-unit',
            epochs: {
              levelsPerSync: 1,
              testEveryNEpochs: 2,
              preferCompilationUnitClosure: false,
              respectCompilationUnitOrder: true,
              maxConvergenceIterations: 1,
            },
          },
        },
      },
    );
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify(units, null, 2),
    );
    const origEvent = env.logger.event.bind(env.logger);
    vi.spyOn(env.logger, 'event').mockImplementation((ev) => {
      if (ev.type === 'epoch-sync-released') {
        timeline.push(`epoch-released:${ev.epoch}`);
      }
      origEvent(ev);
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (cmd, args) => {
      const fullCmd = `${cmd} ${(args ?? []).join(' ')}`.trim();
      timeline.push(`cmd:${fullCmd}`);
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');

      const epoch0ReleaseIdx = timeline.indexOf('epoch-released:0');
      const epoch0Events = timeline.slice(0, epoch0ReleaseIdx);
      const utilTestWriterIdx = epoch0Events.indexOf('test-writer:util-1');
      const utilUnitTestIdx = epoch0Events.findIndex(e => e.includes('cargo test -p util'));
      // Epoch 0 is a non-multiple of testEveryNEpochs=2, yet util's unit-scoped tests ran after test-writer and BEFORE commit
      expect(utilTestWriterIdx).toBeGreaterThan(-1);
      expect(utilUnitTestIdx).toBeGreaterThan(utilTestWriterIdx);
      // Full-workspace cargo test did NOT run on non-periodic Epoch 0 (stayed unit-scoped)
      expect(epoch0Events.some(e => e.endsWith('cargo test'))).toBe(false);

      // Periodic Epoch 1 and final Epoch 2 ran full-workspace cargo test
      const postEpoch0Events = timeline.slice(epoch0ReleaseIdx + 1);
      expect(postEpoch0Events.filter(e => e.endsWith('cargo test')).length).toBeGreaterThanOrEqual(2);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('includes earlier-epoch completing unit tasks in test-validate, test-recovery context, and quarantine attribution without blaming sibling units', async () => {
    const units = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core1.c', 'src/core2.c'], dependsOn: [] },
      { id: 'util', name: 'Util', targetPath: 'crates/util', sourceFiles: ['src/util1.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['src/api1.c'], dependsOn: ['util'] },
    ];
    const buildTasks = (): MigrationTask[] => [
      { ...makeTask('core-1'), sourceFiles: ['src/core1.c'], targetFiles: ['crates/core/src/core1.rs'], compilationUnit: 'core' },
      { ...makeTask('core-2', ['core-1']), sourceFiles: ['src/core2.c'], targetFiles: ['crates/core/src/core2.rs'], compilationUnit: 'core' },
      { ...makeTask('util-1', ['core-1']), sourceFiles: ['src/util1.c'], targetFiles: ['crates/util/src/util1.rs'], compilationUnit: 'util' },
      { ...makeTask('api-1', ['util-1']), sourceFiles: ['src/api1.c'], targetFiles: ['crates/api/src/api1.rs'], compilationUnit: 'api' },
    ];

    // Part A: Epoch 1 has core-2 (quarantined) + util-1 (active). Unit `core` completes via earlier-epoch core-1.
    // Unit-scoped test-validate MUST test `core`, and test-recovery MUST include core-1's source/target files.
    const executedCommands: string[] = [];
    let coreTestWriterRan = false;
    let coreTestFailuresRemaining = 1;
    let testRecoveryPayload: Record<string, unknown> | undefined;

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.workItemId === 'core-2' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          return { ...base, success: false, exitCode: 1, error: 'core-2 failed migration' };
        }
        if (inv.agent === 'test-writer' && inv.workItemId === 'core-1') {
          coreTestWriterRan = true;
        }
        if (inv.agent === 'parity-failure-resolver' && inv.workItemId === 'wave-1') {
          const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            payload?: Record<string, unknown>;
          };
          testRecoveryPayload = ctxJson.payload;
        }
        return base;
      },
      buildTasks(),
      {
        target: {
          language: 'rust',
          buildCommand: 'cargo build',
          testCommand: 'cargo test',
          unitBuildCommand: 'cargo check -p {unit}',
          unitTestCommand: 'cargo test -p {unit}',
        },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            testWriterScope: 'per-unit',
            epochs: {
              levelsPerSync: 1,
              testEveryNEpochs: 1,
              preferCompilationUnitClosure: false,
              respectCompilationUnitOrder: false,
              maxConvergenceIterations: 2,
            },
          },
        },
      },
    );
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify(units, null, 2),
    );

    const spawnMod = await import('../../../src/util/process.js');
    let spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (cmd, args) => {
      const fullCmd = `${cmd} ${(args ?? []).join(' ')}`.trim();
      executedCommands.push(fullCmd);
      if (coreTestWriterRan && fullCmd.includes('cargo test -p core') && coreTestFailuresRemaining > 0) {
        coreTestFailuresRemaining--;
        return { exitCode: 1, stdout: '', stderr: 'test core1_test failed', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const resA = await runPhase4(env);
      expect(resA.status).toBe('completed');
      expect(env.checkpoint.isTaskQuarantined('core-2')).toBe(true);
      // Unit-scoped test validation in Epoch 1 executed for BOTH util and completing unit core
      expect(executedCommands.filter(c => c.includes('cargo test -p core')).length).toBeGreaterThanOrEqual(2);
      expect(executedCommands.some(c => c.includes('cargo test -p util'))).toBe(true);
      // Test recovery context included earlier-epoch core-1 files
      expect(testRecoveryPayload?.sourceFiles).toContain('src/core1.c');
      expect(testRecoveryPayload?.targetFiles).toContain('crates/core/src/core1.rs');
    } finally {
      spawnSpy.mockRestore();
      await env.cleanup();
    }

    // Part B: Same multi-unit Epoch 1, but per-unit test-writer for `core` fails fatally under quarantine.
    // Quarantine rootCauseTaskId MUST be attributed to `core-1` (from unit `core`), NOT innocent sibling `util-1`.
    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.workItemId === 'core-2' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          return { ...base, success: false, exitCode: 1, error: 'core-2 failed migration' };
        }
        if (inv.agent === 'test-writer' && inv.workItemId === 'core-1') {
          return { ...base, success: false, exitCode: 1, error: 'core test-writer exhausted' };
        }
        return base;
      },
      buildTasks(),
      {
        target: { language: 'rust', buildCommand: undefined, testCommand: undefined },
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: {
          migration: {
            mode: 'sync-epoch',
            onTaskExhaustion: 'quarantine',
            testWriterScope: 'per-unit',
            epochs: {
              levelsPerSync: 1,
              testEveryNEpochs: 1,
              preferCompilationUnitClosure: false,
              respectCompilationUnitOrder: false,
              maxConvergenceIterations: 1,
            },
          },
        },
      },
    );
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify(units, null, 2),
    );
    spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      const resB = await runPhase4(env);
      expect(resB.status).toBe('completed');
      const quarantined = env.checkpoint.getState().quarantinedTasks ?? [];
      expect(quarantined).toContainEqual(
        expect.objectContaining({ taskId: 'core-1', reason: 'exhausted', rootCauseTaskId: 'core-1' }),
      );
      expect(quarantined).toContainEqual(
        expect.objectContaining({ taskId: 'util-1', reason: 'upstream-quarantined', rootCauseTaskId: 'core-1' }),
      );
      expect(quarantined.some(q => q.taskId === 'util-1' && q.reason === 'exhausted')).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('bundles cited source/target excerpts for resolver and unified shadow-Git diff + source excerpts for parity-recheck across sync-epoch resume and per-task modes while preserving readOnlyContextFiles and unit contracts', async () => {
    const createBundledTask = (): MigrationTask => ({
      ...makeTask('task-hash'),
      sourceFiles: ['lib/hash.c'],
      targetFiles: ['crates/core/src/hash.rs'],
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

    // Part A: sync-epoch round-based recovery including crash-resume mid-round & sibling diff isolation
    let resolverContextJson: { inputFiles?: string[]; payload?: Record<string, unknown> } | undefined;
    let resumedRecheckContextJson: { inputFiles?: string[]; payload?: Record<string, unknown> } | undefined;
    const seenInitialParity = new Set<string>();
    let failHashRecheckOnce = true;

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'code-migrator') {
          if (inv.workItemId === 'task-hash') {
            await writeFile(
              join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'hash.rs'),
              'pub fn hash_init(seed: i32) -> i32 {\n    seed * 31\n}\n',
              'utf-8',
            );
          } else {
            await writeFile(
              join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'other.rs'),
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
          if (inv.workItemId === 'task-hash' && failHashRecheckOnce) {
            await new Promise(r => setTimeout(r, 20));
            failHashRecheckOnce = false;
            return {
              ...base,
              success: false,
              exitCode: 1,
              error: 'simulated crash during recheck',
              extensions: { outputParsed: false },
            };
          }
          if (inv.workItemId === 'task-hash') {
            resumedRecheckContextJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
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
              join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'hash.rs'),
              'pub fn hash_init(seed: i32) -> i32 {\n    seed * 31 + 7\n}\n',
              'utf-8',
            );
            // Also edit unit-root barrel lib.rs outside task.targetFiles and omit it from outputFiles
            await writeFile(
              join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'lib.rs'),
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
            join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'other.rs'),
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
            mode: 'sync-epoch',
            onTaskExhaustion: 'halt',
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 1 },
          },
        },
      },
    );
    await writeFixtureFiles(env);

    // Run 1 crashes during task-hash recheck after both resolvers completed and persisted preResolveTree/postResolveTree
    await expect(runPhase4(env)).rejects.toThrow(/simulated crash during recheck/);

    // Resolver received bundled cited source & target excerpts
    const resolverSections = resolverContextJson?.payload?.inlineContextSections as Array<{ title: string; content: string }> | undefined;
    expect(resolverSections?.map(s => s.title)).toEqual([
      'Cited Source Excerpts (Blocking Parity Issues)',
      'Cited Target Excerpts (Blocking Parity Issues)',
    ]);
    expect(resolverSections?.[0]?.content).toContain('return seed * 31 + 7;');
    expect(resolverSections?.[1]?.content).toContain('seed * 31');

    // Simulate process restart and resume (without re-running resolvers)
    await env.checkpoint.load(env.ctx.config.projectName);
    env.ctx.parityResults.clear();
    const resumed = await runPhase4(env);
    expect(resumed.status).toBe('completed');

    // Resumed parity-recheck still produced the exact unified diff (including barrel lib.rs omitted from outputFiles, isolated from task-other) + cited source excerpts
    const recheckSections = resumedRecheckContextJson?.payload?.inlineContextSections as Array<{ title: string; content: string }> | undefined;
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
    expect(resumedRecheckContextJson?.payload).toMatchObject({
      sourceFiles: ['lib/hash.c'],
      targetFiles: ['crates/core/src/hash.rs'],
      readOnlyContextFiles: ['crates/core/src/mod.rs'],
      modifiedFiles: ['crates/core/src/hash.rs'],
    });
    const coreContractPath = join(env.ctx.paths.artifactsPlanningDir, 'contracts', 'core.md');
    const strategyPath = join(env.ctx.paths.artifactsPlanningDir, 'strategy.md');
    expect(resumedRecheckContextJson?.inputFiles).toContain(coreContractPath);
    expect(resumedRecheckContextJson?.inputFiles).not.toContain(strategyPath);

    await env.cleanup();

    // Part B: per-task mode (runParityGateSubstep) receives identical resolver & recheck bundling
    let perTaskResolverCtx: { payload?: Record<string, unknown> } | undefined;
    let perTaskRecheckCtx: { inputFiles?: string[]; payload?: Record<string, unknown> } | undefined;
    let perTaskParityCalls = 0;

    env = await setupFlowTestWithTasks(
      async (inv) => {
        const base = await createMockLauncher()(inv);
        if (inv.agent === 'code-migrator') {
          await writeFile(
            join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'hash.rs'),
            'pub fn hash_init(seed: i32) -> i32 {\n    seed * 31\n}\n',
            'utf-8',
          );
          return base;
        }
        if (inv.agent === 'parity-verifier') {
          perTaskParityCalls++;
          if (perTaskParityCalls === 1) {
            return {
              ...base,
              extensions: {
                outputParsed: true,
                structuredStatus: 'completed',
                structuredOutput: {
                  status: 'completed',
                  taskId: 'task-hash',
                  outputFiles: [],
                  parity: 'partial',
                  issues: [{
                    severity: 'critical',
                    description: 'Missing +7 offset',
                    details: 'Source adds 7.',
                    sourceLocation: 'lib/hash.c:L1-L3',
                    targetLocation: 'crates/core/src/hash.rs:2',
                  }],
                },
              },
            };
          }
          perTaskRecheckCtx = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            inputFiles?: string[];
            payload?: Record<string, unknown>;
          };
          return base;
        }
        if (inv.agent === 'parity-failure-resolver') {
          perTaskResolverCtx = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as {
            payload?: Record<string, unknown>;
          };
          await writeFile(
            join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'hash.rs'),
            'pub fn hash_init(seed: i32) -> i32 {\n    seed * 31 + 7\n}\n',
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
                strategyApplied: 'Add +7 offset',
                attempts: 1,
                scopeReduced: false,
                notes: 'Fixed formula.',
              },
            },
          };
        }
        return base;
      },
      [createBundledTask()],
      {
        target: { language: 'rust', buildCommand: undefined, testCommand: undefined },
        execution: { maxRetriesPerTask: 2 },
        pipeline: {
          migration: {
            mode: 'per-task',
            onTaskExhaustion: 'halt',
          },
        },
      },
    );
    await writeFixtureFiles(env);

    const perTaskResult = await runPhase4(env);
    expect(perTaskResult.status).toBe('completed');
    const ptResolverSections = perTaskResolverCtx?.payload?.inlineContextSections as Array<{ title: string; content: string }> | undefined;
    expect(ptResolverSections?.map(s => s.title)).toEqual([
      'Cited Source Excerpts (Blocking Parity Issues)',
      'Cited Target Excerpts (Blocking Parity Issues)',
    ]);
    const ptRecheckSections = perTaskRecheckCtx?.payload?.inlineContextSections as Array<{ title: string; content: string }> | undefined;
    expect(ptRecheckSections?.map(s => s.title)).toEqual([
      'Pre-to-Post Resolver Unified Diff',
      'Cited Source Excerpts (Prior Parity Issues)',
    ]);
    expect(ptRecheckSections?.[0]?.content).toContain('+    seed * 31 + 7');
    expect(ptRecheckSections?.[1]?.content).toContain('return seed * 31 + 7;');
    expect(perTaskRecheckCtx?.payload).toMatchObject({
      sourceFiles: ['lib/hash.c'],
      targetFiles: ['crates/core/src/hash.rs'],
      readOnlyContextFiles: ['crates/core/src/mod.rs'],
      modifiedFiles: ['crates/core/src/hash.rs'],
    });
    expect(perTaskRecheckCtx?.inputFiles).toContain(join(env.ctx.paths.artifactsPlanningDir, 'contracts', 'core.md'));
    expect(perTaskRecheckCtx?.inputFiles).not.toContain(join(env.ctx.paths.artifactsPlanningDir, 'strategy.md'));
  });

  it('applies unit-completion-aware dead-code lint relaxation across incomplete, completing, and final Rust epochs', async () => {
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
          mode: 'sync-epoch',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 4,
            preferCompilationUnitClosure: false,
            respectCompilationUnitOrder: true,
            maxConvergenceIterations: 1,
          },
          qualityPolicy: 'strict',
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
        // Epoch 0 (sqlite-core incomplete, sqlite-engine incomplete): relaxed workspace lint
        'cargo clippy --workspace --all-targets -- -D warnings -A dead_code',
        // Epoch 1 (sqlite-core completes while sqlite-engine incomplete): strict unit lint + relaxed workspace lint
        'cargo clippy -p core-pkg --all-targets -- -D warnings',
        'cargo clippy --workspace --all-targets -- -D warnings -A dead_code',
        // Epoch 2 (sqlite-engine incomplete): relaxed workspace lint
        'cargo clippy --workspace --all-targets -- -D warnings -A dead_code',
        // Epoch 3 (final epoch, all units complete): unmodified strict workspace lint
        'cargo clippy --workspace --all-targets -- -D warnings',
      ]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('prefers explicit target.unitLintCommand on completing units and keeps strict lint when no compilation units exist', async () => {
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
          mode: 'sync-epoch',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 2,
            preferCompilationUnitClosure: false,
            respectCompilationUnitOrder: true,
            maxConvergenceIterations: 1,
          },
          qualityPolicy: 'strict',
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
          mode: 'sync-epoch',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 2,
            preferCompilationUnitClosure: false,
            respectCompilationUnitOrder: false,
            maxConvergenceIterations: 1,
          },
          qualityPolicy: 'strict',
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
});
