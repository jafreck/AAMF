/**
 * Additional shared-steps tests targeting uncovered lines in shared.ts:
 * - runCommand (with spawnWithTimeout mock)
 * - runCommandWithRecovery (infrastructure retry + code-quality recovery)
 * - raiseTerminalExhaustion
 * - recordRetryTarget
 * - git automation helpers
 * - rehydrateParityFromLog
 * - phase cursor helpers (6, 7, 8)
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import {
  runCommand,
  runCommandWithRecovery,
  raiseTerminalExhaustion,
  recordRetryTarget,
  TerminalExhaustionError,
  commitForAgent,
  commitForTask,
  commitForWave,
  ensureGitRepositoryReady,
  getPhase4TaskState,
  hasPhase4Substep,
  markPhase4Substep,
  getPhase5Cursor,
  savePhase5Cursor,
  getPhase6Cursor,
  savePhase6Cursor,
  getPhase7Cursor,
  savePhase7Cursor,
  launchAgentWithEvents,
  recordTokens,
  checkBudget,
  checkParityResult,
  hasNonMinorParityIssues,
  getParityIssueSummary,
  storeParityResult,
} from '../../../src/flow/steps/shared.js';
import {
  setupFlowTest,
  createMockLauncher,
  makeAgentResult,
  makeTask,
} from '../../helpers/flow-mocks.js';
import type { FlowTestEnv } from '../../helpers/flow-mocks.js';

let env: FlowTestEnv;

afterEach(async () => {
  if (env) await env.cleanup();
});

// ─── runCommand ──────────────────────────────────────────────────────────────

describe('runCommand', () => {
  it('should return success when command exits 0', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'build ok', stderr: '', killed: false, duration: 0,
    });

    try {
      const result = await runCommand(env.ctx, 'build', 'npm run build', 'task-001');
      expect(result.success).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should return failure with error details when command fails', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'compile error', killed: false, duration: 0,
    });

    try {
      const result = await runCommand(env.ctx, 'build', 'npm run build', 'task-001');
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should detect infrastructure errors in command output', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'no space left on device', killed: false, duration: 0,
    });

    try {
      const result = await runCommand(env.ctx, 'build', 'npm run build', 'task-001');
      expect(result.success).toBe(false);
      expect(result.infraError).toBe('disk-full');
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should return failure when command throws', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockRejectedValue(
      new Error('spawn ENOENT'),
    );

    try {
      const result = await runCommand(env.ctx, 'build', 'npm run build', 'task-001');
      expect(result.success).toBe(false);
      expect(result.error).toContain('spawn ENOENT');
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should return failure when command is killed (timeout)', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 137, stdout: '', stderr: '', killed: true, duration: 0,
    });

    try {
      const result = await runCommand(env.ctx, 'build', 'npm run build', 'task-001');
      expect(result.success).toBe(false);
      expect(result.error).toContain('timed out');
      expect(result.infraError).toBe('hung');
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should propagate config.environment extraPath to spawned commands and respect launcher override', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      environment: {
        inheritShellPath: false,
        extraPath: ['~/aamf-test-bin', '/opt/custom-toolchain'],
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      await runCommand(env.ctx, 'build', 'cargo build', 'task-001');
      const firstEnvPath = spawnSpy.mock.calls[0]?.[2]?.env?.PATH ?? '';
      expect(firstEnvPath.startsWith(`${homedir()}/aamf-test-bin${delimiter}/opt/custom-toolchain`)).toBe(true);

      // Explicit launcher.getResolvedPath() takes precedence
      const getResolvedSpy = vi.spyOn(env.ctx.launcher, 'getResolvedPath').mockReturnValue('/explicit/override');
      try {
        await runCommand(env.ctx, 'build', 'cargo build', 'task-001');
        expect(spawnSpy.mock.calls[1]?.[2]?.env?.PATH).toBe('/explicit/override');
      } finally {
        getResolvedSpy.mockRestore();
      }
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should not classify deterministic unit-test failures as infra errors', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1,
      stdout: 'FAIL test_timeout_handling\nAssertionError: expected status 429 got 200 (connection refused)',
      stderr: 'OOM error message mismatch',
      killed: false,
      duration: 0,
    });

    try {
      const result = await runCommand(env.ctx, 'test', 'npm test', 'task-001');
      expect(result.success).toBe(false);
      expect(result.infraError).toBeUndefined();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should track command counters in phase4Snapshot', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    env.ctx.phase4Snapshot = {
      executionMode: 'per-task', phase4DurationMs: 0,
      completedTaskCount: 0, plannedWaveCount: 0, waveCount: 0,
      waveValidationRuns: 0, waveConvergenceIterations: 0,
      waveConvergenceFailures: 0, waveConvergenceLimitHits: 0,
      buildCommandRuns: 0, testCommandRuns: 0,
      formatCommandRuns: 0, lintCommandRuns: 0,
      commandRecoveryAttempts: 0, commandInfraRetries: 0,
      recoveryLoopTimeMs: 0,
    };

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: '', stderr: '', killed: false, duration: 0,
    });

    try {
      await runCommand(env.ctx, 'build', 'npm run build', 'task-001');
      expect(env.ctx.phase4Snapshot.buildCommandRuns).toBe(1);

      await runCommand(env.ctx, 'test', 'npm test', 'task-001');
      expect(env.ctx.phase4Snapshot.testCommandRuns).toBe(1);

      await runCommand(env.ctx, 'format', 'prettier', 'task-001');
      expect(env.ctx.phase4Snapshot.formatCommandRuns).toBe(1);

      await runCommand(env.ctx, 'lint', 'eslint', 'task-001');
      expect(env.ctx.phase4Snapshot.lintCommandRuns).toBe(1);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ─── runCommandWithRecovery ──────────────────────────────────────────────────

describe('runCommandWithRecovery', () => {
  it('should return true when command succeeds immediately', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    const task = makeTask('task-001');

    try {
      const result = await runCommandWithRecovery(env.ctx, 'build', 'npm run build', task);
      expect(result).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should retry on infrastructure errors with backoff', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { maxRetriesPerTask: 2, maxInfraRetries: 2, invocationDelayMs: 0 },
    });

    let callCount = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      callCount++;
      if (callCount <= 1) {
        return { exitCode: 1, stdout: '', stderr: 'no space left on device', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    const task = makeTask('task-001');

    try {
      const result = await runCommandWithRecovery(env.ctx, 'build', 'npm run build', task);
      expect(result).toBe(true);
      expect(callCount).toBeGreaterThan(1);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should invoke parity-failure-resolver for code-quality recovery', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { maxRetriesPerTask: 2, maxInfraRetries: 0 },
    });

    let buildCallCount = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      buildCallCount++;
      if (buildCallCount <= 2) {
        return { exitCode: 1, stdout: '', stderr: 'type error', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    const task = makeTask('task-001');

    try {
      await runCommandWithRecovery(env.ctx, 'build', 'npm run build', task);
      // Should eventually succeed or throw on exhaustion
      const resolverInvs = env.mockLauncher.invocations.filter(
        i => i.agent === 'parity-failure-resolver',
      );
      expect(resolverInvs.length).toBeGreaterThan(0);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should throw TerminalExhaustionError when recovery exhausted without suppression', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { maxRetriesPerTask: 1, maxInfraRetries: 0 },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'always fails', killed: false, duration: 0,
    });

    const task = makeTask('task-001');

    try {
      await expect(
        runCommandWithRecovery(env.ctx, 'build', 'npm run build', task),
      ).rejects.toThrow(TerminalExhaustionError);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should return false when suppressTerminalOnExhaustion is true', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { maxRetriesPerTask: 1, maxInfraRetries: 0 },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'always fails', killed: false, duration: 0,
    });

    const task = makeTask('task-001');

    try {
      const result = await runCommandWithRecovery(env.ctx, 'build', 'npm run build', task, {
        suppressTerminalOnExhaustion: true,
      });
      expect(result).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should skip code-migrator when parity-failure-resolver already fixes the command', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { maxRetriesPerTask: 2, maxInfraRetries: 0 },
    });

    let callCount = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return { exitCode: 1, stdout: '', stderr: 'missing import', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    const task = makeTask('task-001');

    try {
      const result = await runCommandWithRecovery(env.ctx, 'build', 'npm run build', task);
      expect(result).toBe(true);
      expect(callCount).toBe(2);
      expect(env.mockLauncher.invocations.map(i => i.agent)).toEqual(['parity-failure-resolver']);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should invoke code-migrator with fresh logPath, failure summary, and resolver notes when command still fails after resolver', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'parity-failure-resolver') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              outputFiles: ['src/task-001.ts'],
              notes: 'Narrowed issue to missing Trait implementation in module foo',
            },
          },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn, {
      options: { maxRetriesPerTask: 1, maxInfraRetries: 0 },
    });

    let callCount = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return { exitCode: 1, stdout: '', stderr: 'initial compile error', killed: false, duration: 0 };
      }
      if (callCount === 2) {
        return { exitCode: 1, stdout: '', stderr: 'post-resolver compile error', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    const task = makeTask('task-001');

    try {
      const result = await runCommandWithRecovery(env.ctx, 'build', 'npm run build', task);
      expect(result).toBe(true);
      expect(callCount).toBe(3);
      expect(env.mockLauncher.invocations.map(i => i.agent)).toEqual([
        'parity-failure-resolver',
        'code-migrator',
      ]);

      const migratorInv = env.mockLauncher.invocations[1]!;
      const migratorContext = JSON.parse(await readFile(migratorInv.contextPath, 'utf-8')) as {
        payload?: {
          remediationContext?: {
            artifactPaths?: string[];
            resolverNotes?: string;
            priorAttempts?: Array<{ unresolvedIssues?: string[] }>;
          };
        };
      };
      const remediation = migratorContext.payload?.remediationContext;
      expect(remediation?.resolverNotes).toBe('Narrowed issue to missing Trait implementation in module foo');
      expect(remediation?.artifactPaths?.some(p => p.endsWith('.log'))).toBe(true);
      expect(remediation?.priorAttempts?.[0]?.unresolvedIssues?.[0]).toContain('build failed (exit code 1)');
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ─── raiseTerminalExhaustion ─────────────────────────────────────────────────

describe('raiseTerminalExhaustion', () => {
  it('should throw TerminalExhaustionError with normalized summary', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await expect(
      raiseTerminalExhaustion(env.ctx, {
        reasonCode: 'task-retries-exhausted',
        taskId: 'task-001',
        check: 'code-migrator',
        summary: '  multiple   spaces   and   newlines\n  here  ',
      }),
    ).rejects.toThrow(TerminalExhaustionError);
  });

  it('should write terminal exhaustion to checkpoint and progress', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const checkpointSpy = vi.spyOn(env.checkpoint, 'setTerminalExhaustion');
    const progressSpy = vi.spyOn(env.progress, 'setTerminalExhaustion');

    try {
      await raiseTerminalExhaustion(env.ctx, {
        reasonCode: 'wave-convergence-exhausted',
        wave: 2,
        check: 'build',
        summary: 'Wave 2 build failed',
      });
    } catch {
      // Expected
    }

    expect(checkpointSpy).toHaveBeenCalled();
    expect(progressSpy).toHaveBeenCalled();
  });
});

// ─── recordRetryTarget ───────────────────────────────────────────────────────

describe('recordRetryTarget', () => {
  it('should log and record retry with task scope', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const warnSpy = vi.spyOn(env.logger, 'warn');
    const progressSpy = vi.spyOn(env.progress, 'appendRetryTarget');

    await recordRetryTarget(env.ctx, {
      scope: 'task',
      attempt: 1,
      maxAttempts: 3,
      taskId: 'task-001',
      check: 'code-migrator',
      summary: 'Migration failed',
    });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('task=task-001'));
    expect(progressSpy).toHaveBeenCalled();
  });

  it('should record retry with wave scope', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const warnSpy = vi.spyOn(env.logger, 'warn');

    await recordRetryTarget(env.ctx, {
      scope: 'wave',
      attempt: 2,
      maxAttempts: 3,
      wave: 1,
      check: 'build',
      summary: 'Build failed for wave',
    });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('wave=1'));
  });
});

// ─── launchAgentWithEvents ───────────────────────────────────────────────────

describe('launchAgentWithEvents', () => {
  it('should record metrics and emit events', async () => {
    const launcherFn = createMockLauncher(() => ({
      tokenUsage: { input: 100, output: 50 },
      extensions: {
        scenarioPromptSha256: 'a'.repeat(64),
        scenarioPromptByteLength: 4096,
        promptDeliveryMode: 'copilot-user-prompt',
      },
    }));
    env = await setupFlowTest(launcherFn);

    const events: Array<Record<string, unknown>> = [];
    vi.spyOn(env.logger, 'event').mockImplementation((ev) => { events.push(ev as any); });

    const result = await launchAgentWithEvents(env.ctx, {
      agent: 'code-migrator',
      contextPath: '/tmp/ctx.json',
      outputPath: '',
      phase: 4,
      workItemId: 'task-001',
      timeout: 300_000,
      modelOverride: 'gpt-6.2-sol',
    });

    expect(result.success).toBe(true);
    expect(events.some(e => e.type === 'agent-launched')).toBe(true);
    expect(events.some(e => e.type === 'agent-completed')).toBe(true);
    expect(env.ctx.metricsCollector.getMetrics()[0]).toMatchObject({
      model: 'gpt-6.2-sol',
      scenarioPromptSha256: 'a'.repeat(64),
      scenarioPromptByteLength: 4096,
      promptDeliveryMode: 'copilot-user-prompt',
    });
  });

  it('should emit agent-failed event on failure', async () => {
    const launcherFn = createMockLauncher(() => ({
      exitCode: 1, success: false, error: 'failed',
    }));
    env = await setupFlowTest(launcherFn);

    const events: Array<Record<string, unknown>> = [];
    vi.spyOn(env.logger, 'event').mockImplementation((ev) => { events.push(ev as any); });

    await launchAgentWithEvents(env.ctx, {
      agent: 'code-migrator',
      contextPath: '/tmp/ctx.json',
      outputPath: '',
      phase: 4,
      workItemId: '',
      timeout: 300_000,
    });

    expect(events.some(e => e.type === 'agent-failed')).toBe(true);
  });
});

// ─── Phase 4 Checkpoint Cursors ──────────────────────────────────────────────

describe('Phase 4 checkpoint cursors', () => {
  it('should initialize empty substeps for new task', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const state = getPhase4TaskState(env.ctx, 'task-001');
    expect(state.completedSubsteps).toEqual([]);
  });

  it('should mark and check substeps', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    expect(hasPhase4Substep(env.ctx, 'task-001', 'migrate')).toBe(false);
    await markPhase4Substep(env.ctx, 'task-001', 'migrate');
    expect(hasPhase4Substep(env.ctx, 'task-001', 'migrate')).toBe(true);
  });

  it('should not duplicate substeps on repeated markings', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await markPhase4Substep(env.ctx, 'task-001', 'migrate');
    await markPhase4Substep(env.ctx, 'task-001', 'migrate');
    const state = getPhase4TaskState(env.ctx, 'task-001');
    expect(state.completedSubsteps.filter(s => s === 'migrate')).toHaveLength(1);
  });
});

// ─── Phase 5/6/7 Cursor Helpers ──────────────────────────────────────────────

describe('Phase cursor helpers', () => {
  it('should initialize Phase 5 cursor with defaults', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const cursor = getPhase5Cursor(env.ctx);
    expect(cursor.iteration).toBe(0);
    expect(cursor.fixIndex).toBe(0);
  });

  it('should save and retrieve Phase 5 cursor', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await savePhase5Cursor(env.ctx, { iteration: 2, fixIndex: 3, lastSuccessfulStep: 'fix-applied' });
    const cursor = getPhase5Cursor(env.ctx);
    expect(cursor.iteration).toBe(2);
    expect(cursor.fixIndex).toBe(3);
    expect(cursor.lastSuccessfulStep).toBe('fix-applied');
  });

  it('should initialize Phase 6 cursor with defaults', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const cursor = getPhase6Cursor(env.ctx);
    expect(cursor.completedAgents).toEqual([]);
    expect(cursor.completedSuites).toEqual([]);
  });

  it('should save and retrieve Phase 6 cursor', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await savePhase6Cursor(env.ctx, {
      completedAgents: ['e2e-test-crafter'],
      completedSuites: ['suite-001'],
      lastSuccessfulStep: 'completed-suite-suite-001',
    });
    const cursor = getPhase6Cursor(env.ctx);
    expect(cursor.completedAgents).toContain('e2e-test-crafter');
    expect(cursor.completedSuites).toContain('suite-001');
  });

  it('should initialize Phase 7 cursor with defaults', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const cursor = getPhase7Cursor(env.ctx);
    expect(cursor.iteration).toBe(0);
    expect(cursor.issueIndex).toBe(0);
  });

  it('should save and retrieve Phase 7 cursor', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await savePhase7Cursor(env.ctx, {
      iteration: 1, issueIndex: 2,
      currentFile: 'src/main.ts',
      lastSuccessfulStep: 'refactor-started',
    });
    const cursor = getPhase7Cursor(env.ctx);
    expect(cursor.iteration).toBe(1);
    expect(cursor.issueIndex).toBe(2);
    expect(cursor.currentFile).toBe('src/main.ts');
  });
});

// ─── Git Automation ──────────────────────────────────────────────────────────

describe('Git automation helpers', () => {
  it('commitForAgent should be no-op when git is disabled', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout');

    try {
      await commitForAgent(env.ctx, 'code-migrator', 5, 'task-001');
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('commitForTask should be no-op when git is disabled', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout');

    try {
      await commitForTask(env.ctx, makeTask('task-001'));
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('commitForWave should be no-op when git is disabled', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout');

    try {
      await commitForWave(env.ctx, 1, ['task-001']);
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('commitForAgent should be no-op when deferGitCommits is true', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { git: { enabled: true, autoInit: false, commitPerTask: true } },
    });
    env.ctx.deferGitCommits = true;

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout');

    try {
      await commitForAgent(env.ctx, 'code-migrator', 5, 'task-001');
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('ensureGitRepositoryReady should be no-op when git is disabled', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout');

    try {
      await ensureGitRepositoryReady(env.ctx);
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('runGit should propagate config.environment extraPath to git subprocesses', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { git: { enabled: true, autoInit: true } },
      environment: {
        inheritShellPath: false,
        extraPath: ['~/aamf-git-bin'],
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: env.ctx.config.target.outputPath, stderr: '', killed: false, duration: 0,
    });

    try {
      await ensureGitRepositoryReady(env.ctx);
      expect(spawnSpy).toHaveBeenCalled();
      const gitEnvPath = spawnSpy.mock.calls[0]?.[2]?.env?.PATH ?? '';
      expect(gitEnvPath.startsWith(`${homedir()}/aamf-git-bin${delimiter}`)).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ─── recordTokens ────────────────────────────────────────────────────────────

describe('recordTokens', () => {
  it('should record token usage to tracker', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const fakeResult = makeAgentResult({
      tokenUsage: { input: 1000, output: 500 },
    });

    recordTokens(env.ctx, fakeResult, 5);
    expect(env.ctx.tokenTracker.getTotal()).toBe(1500);
  });

  it('should be no-op when no tokenUsage present', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const fakeResult = makeAgentResult({ tokenUsage: null });

    recordTokens(env.ctx, fakeResult, 5);
    expect(env.ctx.tokenTracker.getTotal()).toBe(0);
  });
});

// ─── checkBudget with warning threshold ──────────────────────────────────────

describe('checkBudget (warning threshold)', () => {
  it('should emit budget-warning event near threshold', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      options: { tokenBudget: 1000 },
    });

    // Record tokens to push past 80% of budget
    env.ctx.tokenTracker.record('code-migrator', 5, 850);

    const events: Array<Record<string, unknown>> = [];
    vi.spyOn(env.logger, 'event').mockImplementation((ev) => { events.push(ev as any); });

    const result = checkBudget(env.ctx);
    expect(result).toBe(true);
    expect(events.some(e => e.type === 'budget-warning')).toBe(true);
  });
});

// ─── Parity rehydration from log files ───────────────────────────────────────

describe('checkParityResult rehydration', () => {
  it.each([
    { status: 'completed', parity: 'pass', passed: true },
    { status: 'needs-review', parity: 'pass', passed: false },
    { status: 'needs-review', parity: 'partial', passed: false },
    { status: 'failed', parity: 'pass', passed: false },
  ] as const)('should preserve $status status when rehydrating $parity parity', async ({ status, parity, passed }) => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    // Write a fake parity log file
    const logDir = join(env.ctx.paths.logsAgentsDir, 'parity-verifier', 'task-001');
    await mkdir(logDir, { recursive: true });
    const logContent = `Some output\n\`\`\`aamf-json\n${JSON.stringify({
      status, parity,
      issues: [],
    })}\n\`\`\`\n`;
    await writeFile(join(logDir, '001.log'), logContent);

    // Should rehydrate from log
    const result = checkParityResult(env.ctx, 'task-001');
    expect(result).toBe(passed);
    // Should now be cached in parityResults
    expect(env.ctx.parityResults.get('task-001')).toMatchObject({ status, parity });
    expect(hasNonMinorParityIssues(env.ctx, 'task-001')).toBe(!passed);
  });

  it.each([
    { parity: 'pass', issues: [] },
    { status: 'completed', parity: 'pass', issues: [{ severity: 'invalid' }] },
  ])('should reject malformed cached parity output %j', async output => {
    env = await setupFlowTest(createMockLauncher());
    const logDir = join(env.ctx.paths.logsAgentsDir, 'parity-verifier', 'task-001');
    await mkdir(logDir, { recursive: true });
    await writeFile(join(logDir, '001.log'), `\`\`\`aamf-json\n${JSON.stringify(output)}\n\`\`\`\n`);

    expect(checkParityResult(env.ctx, 'task-001')).toBe(false);
    expect(hasNonMinorParityIssues(env.ctx, 'task-001')).toBe(true);
    expect(env.ctx.parityResults.has('task-001')).toBe(false);
  });

  it('reads persisted structured parity results from checkpoint across reload without any log files', async () => {
    env = await setupFlowTest(createMockLauncher());
    await storeParityResult(
      env.ctx,
      makeAgentResult({
        extensions: {
          outputParsed: true,
          structuredOutput: {
            status: 'completed',
            parity: 'partial',
            issues: [{
              severity: 'major',
              description: 'missing edge case',
              details: 'null input',
              sourceLocation: 'src/a.py:5',
              targetLocation: 'src/a.ts:8',
            }],
          },
        },
      }),
      'task-001',
    );

    // Simulate process restart: fresh CheckpointManager + empty in-memory parityResults + zero log files
    const { CheckpointManager } = await import('../../../src/core/checkpoint.js');
    const reloadedCheckpoint = new CheckpointManager(env.ctx.paths.root, env.logger);
    await reloadedCheckpoint.load(env.ctx.config.projectName);
    const resumedCtx = {
      ...env.ctx,
      checkpoint: reloadedCheckpoint,
      parityResults: new Map(),
    };

    expect(checkParityResult(resumedCtx, 'task-001')).toBe(false);
    expect(hasNonMinorParityIssues(resumedCtx, 'task-001')).toBe(true);
    expect(getParityIssueSummary(resumedCtx, 'task-001')).toContain('1 major: missing edge case');
    expect(resumedCtx.parityResults.get('task-001')?.parity).toBe('partial');

    // Completing the task prunes its persisted parity result from checkpoint
    await reloadedCheckpoint.completeTask('task-001');
    expect(reloadedCheckpoint.getParityResult('task-001')).toBeUndefined();
  });
});
