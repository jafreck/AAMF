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
  finalizeTaskTransaction,
  finalizeEpochTransaction,
  ensureGitRepositoryReady,
  publishAcceptedTransaction,
  GitPublicationError,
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
      completedTaskCount: 0, plannedEpochCount: 0, epochCount: 0,
      epochValidationRuns: 0, epochConvergenceIterations: 0,
      epochConvergenceFailures: 0, epochConvergenceLimitHits: 0,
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
      agent: { invocationDelayMs: 0 },
      execution: { maxRetriesPerTask: 2, commandInfraRetries: 2 },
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
      execution: { maxRetriesPerTask: 2, commandInfraRetries: 0 },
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
      execution: { maxRetriesPerTask: 1, commandInfraRetries: 0 },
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
      execution: { maxRetriesPerTask: 1, commandInfraRetries: 0 },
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
      execution: { maxRetriesPerTask: 2, commandInfraRetries: 0 },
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
      execution: { maxRetriesPerTask: 1, commandInfraRetries: 0 },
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

  it('should record retry reasons, telemetry fields, contextBytes, and update live progress agent status & token usage', async () => {
    const launcherFn = createMockLauncher(() => ({
      tokenUsage: { input: 2000, output: 500, cachedInput: 1000 },
      extensions: {
        turnCount: 4,
        toolCallCount: 6,
        toolCallsByName: { view: 4, edit: 2 },
        toolOutputBytes: 1024,
        filesModifiedCount: 0,
        effectiveEffort: 'high',
        contextTier: 'default',
      },
    }));
    env = await setupFlowTest(launcherFn);

    const ctxFile = join(env.tempDir, 'inv-context.json');
    await writeFile(ctxFile, JSON.stringify({ hello: 'world' }), 'utf-8');

    const statusCalls: Array<[string, string | null]> = [];
    const setStatusSpy = vi.spyOn(env.ctx.progress, 'setAgentStatus').mockImplementation(async (agent, status) => {
      statusCalls.push([agent, status]);
    });
    const setTokenSpy = vi.spyOn(env.ctx.progress, 'setTokenUsage');

    await launchAgentWithEvents(env.ctx, {
      agent: 'parity-failure-resolver',
      contextPath: ctxFile,
      outputPath: '',
      phase: 4,
      workItemId: 'task-009',
      timeout: 300_000,
      extensions: {
        attemptNumber: 1,
        maxAttempts: 3,
        invocationReason: 'parity-recovery',
      },
    });

    expect(setStatusSpy).toHaveBeenCalledTimes(2);
    expect(statusCalls).toEqual([
      ['parity-failure-resolver:task-009', 'running'],
      ['parity-failure-resolver:task-009', null],
    ]);
    expect(setTokenSpy).toHaveBeenCalledWith(expect.objectContaining({
      total: 2500,
      cacheHitRate: 0.5,
    }));

    const recorded = env.ctx.metricsCollector.getMetrics()[0]!;
    expect(recorded.wasRetry).toBe(true);
    expect(recorded.invocationReason).toBe('parity-recovery');
    expect(recorded.turnCount).toBe(4);
    expect(recorded.toolCallCount).toBe(6);
    expect(recorded.toolCallsByName).toEqual({ view: 4, edit: 2 });
    expect(recorded.toolOutputBytes).toBe(1024);
    expect(recorded.filesModifiedCount).toBe(0);
    expect(recorded.contextBytes).toBe(Buffer.byteLength(JSON.stringify({ hello: 'world' }), 'utf-8'));
    expect(recorded.effectiveEffort).toBe('high');
    expect(recorded.contextTier).toBe('default');
  });

  it('should mark wasRetry true on first reproject-remediation invocation', async () => {
    env = await setupFlowTest(createMockLauncher());

    await launchAgentWithEvents(env.ctx, {
      agent: 'migration-planner',
      contextPath: join(env.tempDir, 'ctx.json'),
      outputPath: '',
      phase: 3,
      workItemId: 'reproject-repair-1',
      timeout: 300_000,
      extensions: {
        attemptNumber: 1,
        maxAttempts: 2,
        invocationReason: 'reproject-remediation',
      },
    });

    const recorded = env.ctx.metricsCollector.getMetrics()[0]!;
    expect(recorded.invocationReason).toBe('reproject-remediation');
    expect(recorded.attemptNumber).toBe(1);
    expect(recorded.wasRetry).toBe(true);
  });

  it('should clear live agent status when launcher throws', async () => {
    const launcherFn = createMockLauncher(() => {
      throw new Error('boom');
    });
    env = await setupFlowTest(launcherFn);
    const statusCalls: Array<[string, string | null]> = [];
    vi.spyOn(env.ctx.progress, 'setAgentStatus').mockImplementation(async (agent, status) => {
      statusCalls.push([agent, status]);
    });

    await expect(launchAgentWithEvents(env.ctx, {
      agent: 'code-migrator',
      contextPath: join(env.tempDir, 'ctx.json'),
      outputPath: '',
      phase: 4,
      workItemId: 'task-err',
      timeout: 300_000,
    })).rejects.toThrow('boom');

    expect(statusCalls).toEqual([
      ['code-migrator:task-err', 'running'],
      ['code-migrator:task-err', null],
    ]);
  });
});

// ─── Git Automation ──────────────────────────────────────────────────────────

describe('Git automation helpers', () => {
  it('finalizeTaskTransaction should not invoke user-visible git commit when git is disabled', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);
    await env.ctx.targetChanges.begin('phase-4-task-task-001');

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout');

    try {
      await finalizeTaskTransaction(env.ctx, 'phase-4-task-task-001', makeTask('task-001'));
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('finalizeEpochTransaction should not invoke user-visible git commit when git is disabled', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);
    await env.ctx.targetChanges.begin('phase-4-epoch-1');

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout');

    try {
      await finalizeEpochTransaction(env.ctx, 'phase-4-epoch-1', 1, ['task-001']);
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
      target: { git: { enabled: true, autoInit: true } },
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

  it('ensureGitRepositoryReady enforces autoInit=false and requireCleanExisting=true and handles real git publication error & idempotency paths', async () => {
    // 1. Non-git target directory with autoInit=false throws clearly
    env = await setupFlowTest(createMockLauncher(), {
      target: { git: { enabled: true, autoInit: false } },
    });
    await expect(ensureGitRepositoryReady(env.ctx)).rejects.toThrow(/autoInit is false/);

    // 2. autoInit=true initializes real git repo with .gitignore + initial commit
    await env.cleanup();
    env = await setupFlowTest(createMockLauncher(), {
      target: { git: { enabled: true, autoInit: true } },
    });
    await ensureGitRepositoryReady(env.ctx);
    // Clean existing repo passes requireCleanExisting=true
    await expect(ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true })).resolves.toBeUndefined();

    // Dirty existing repo fails requireCleanExisting=true
    await writeFile(join(env.ctx.config.target.outputPath, 'dirty.txt'), 'uncommitted\n', 'utf-8');
    await expect(ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true })).rejects.toThrow(
      /requires a clean initial working tree/,
    );
    const { rm } = await import('node:fs/promises');
    await rm(join(env.ctx.config.target.outputPath, 'dirty.txt'), { force: true });

    // 3. publishAcceptedTransaction error guards: unknown scope, active scope, missing commitMessage
    await expect(publishAcceptedTransaction(env.ctx, 'unknown-scope')).rejects.toThrow(GitPublicationError);
    await env.ctx.targetChanges.begin('active-scope');
    await expect(publishAcceptedTransaction(env.ctx, 'active-scope')).rejects.toThrow(
      /refusing to publish an unaccepted transaction/,
    );
    await env.ctx.targetChanges.accept('active-scope'); // accepted without publish.commitMessage
    await expect(publishAcceptedTransaction(env.ctx, 'active-scope')).rejects.toThrow(
      /missing commit message/,
    );

    // 4. Empty accepted change set with allowEmpty=false marks published without commit;
    //    calling publishAcceptedTransaction again on already-published returns cached SHA idempotently
    const emptySha = await publishAcceptedTransaction(env.ctx, 'active-scope', {
      commitMessage: 'chore: empty change',
      allowEmpty: false,
    });
    expect(emptySha).toBeUndefined();
    const againSha = await publishAcceptedTransaction(env.ctx, 'active-scope');
    expect(againSha).toBeUndefined();
    await env.ctx.targetChanges.release('active-scope');

    // 5. Crash-recovery idempotency: commit already exists at HEAD matching commitMessage with 0 staged changes
    await env.ctx.targetChanges.begin('crash-idempotent-scope');
    await writeFile(join(env.ctx.config.target.outputPath, 'hello.ts'), 'export const hi = 1;\n', 'utf-8');
    await env.ctx.targetChanges.accept('crash-idempotent-scope', {
      publish: { commitMessage: 'feat: migrate hello.ts', allowEmpty: false },
    });
    const firstSha = await publishAcceptedTransaction(env.ctx, 'crash-idempotent-scope');
    expect(firstSha).toBeTruthy();

    // Simulate crash before markPublished by resetting the existing journal file's status back to 'accepted'
    const journalEntry = await env.ctx.targetChanges.getJournalEntry('crash-idempotent-scope');
    expect(journalEntry?.status).toBe('published');
    const { readdir } = await import('node:fs/promises');
    const journalDir = join(env.ctx.paths.stateDir, 'transaction-journal');
    const journalFiles = (await readdir(journalDir)).filter(f => f.endsWith('.json'));
    expect(journalFiles).toHaveLength(1);
    const journalFile = join(journalDir, journalFiles[0]!);
    await writeFile(
      journalFile,
      JSON.stringify({ ...journalEntry, status: 'accepted' }, null, 2),
      'utf-8',
    );
    const idempotentSha = await publishAcceptedTransaction(env.ctx, 'crash-idempotent-scope');
    expect(idempotentSha).toBe(firstSha);
    await env.ctx.targetChanges.release('crash-idempotent-scope');

    // 6. allowEmpty=true publishes an empty commit when stagedCount === 0
    await env.ctx.targetChanges.begin('empty-commit-scope');
    await env.ctx.targetChanges.accept('empty-commit-scope', {
      publish: { commitMessage: 'chore: explicit empty commit', allowEmpty: true },
    });
    const emptyCommitSha = await publishAcceptedTransaction(env.ctx, 'empty-commit-scope');
    expect(emptyCommitSha).toBeTruthy();
    expect(emptyCommitSha).not.toBe(firstSha);
    await env.ctx.targetChanges.release('empty-commit-scope');
  });

  it('wraps git init, config, status, add, diff, and commit subprocess failures in descriptive errors', async () => {
    const spawnMod = await import('../../../src/util/process.js');

    // Helper to run ensureGitRepositoryReady when a specific git subcommand fails
    for (const failCmd of ['init', 'user.name', 'user.email', 'status'] as const) {
      env = await setupFlowTest(createMockLauncher(), {
        target: { git: { enabled: true, autoInit: true } },
      });
      const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
        const argStr = (args ?? []).join(' ');
        if (argStr.includes('rev-parse --show-toplevel')) {
          return failCmd === 'status'
            ? { exitCode: 0, stdout: env.ctx.config.target.outputPath, stderr: '', killed: false, duration: 0 }
            : { exitCode: 128, stdout: '', stderr: 'not a git repo', killed: false, duration: 0 };
        }
        if (argStr.includes(failCmd)) {
          return { exitCode: 1, stdout: '', stderr: `${failCmd} failed`, killed: false, duration: 0 };
        }
        return { exitCode: 0, stdout: '', stderr: '', killed: false, duration: 0 };
      });
      try {
        await expect(
          ensureGitRepositoryReady(env.ctx, { requireCleanExisting: failCmd === 'status' }),
        ).rejects.toThrow(new RegExp(`${failCmd} failed`));
      } finally {
        spawnSpy.mockRestore();
        await env.cleanup();
      }
    }

    // Fail real publication commands, passing all earlier Git invocations through.
    env = await setupFlowTest(createMockLauncher(), {
      target: { git: { enabled: true, autoInit: true } },
    });
    await ensureGitRepositoryReady(env.ctx);
    await env.ctx.targetChanges.begin('fail-pub');
    await writeFile(join(env.ctx.config.target.outputPath, 'x.ts'), 'export const x = 1;\n', 'utf-8');
    await env.ctx.targetChanges.accept('fail-pub', {
      publish: { commitMessage: 'feat: x', allowEmpty: false },
    });

    const realSpawn = spawnMod.spawnWithTimeout;
    for (const failStage of ['--git-path', 'commit-tree', 'update-ref'] as const) {
      const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (cmd, args, options) => {
        if (args.includes(failStage)) {
          return { exitCode: 1, stdout: '', stderr: `${failStage} broke`, killed: false, duration: 0 };
        }
        return realSpawn(cmd, args, options);
      });
      try {
        await expect(publishAcceptedTransaction(env.ctx, 'fail-pub')).rejects.toThrow(`${failStage} broke`);
      } finally {
        spawnSpy.mockRestore();
      }
    }

    // ensureGitRepositoryReady error inside publishAcceptedTransaction is wrapped in GitPublicationError
    env.ctx.config.target.git = { enabled: true, autoInit: false, commitPerTask: true, allowEmptyTaskCommits: false, authorName: 'AAMF', authorEmail: 'aamf@local' };
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 128, stdout: '', stderr: 'not a git repo', killed: false, duration: 0,
    });
    try {
      await expect(publishAcceptedTransaction(env.ctx, 'fail-pub')).rejects.toThrow(GitPublicationError);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('publishes immutable trees without invoking host working-tree pre-commit hooks', async () => {
    const { execFileSync } = await import('node:child_process');
    const { chmod } = await import('node:fs/promises');
    env = await setupFlowTest(createMockLauncher(), {
      target: { git: { enabled: true, autoInit: true } },
    });
    await ensureGitRepositoryReady(env.ctx);

    // Install a failing pre-commit hook via repo-local core.hooksPath
    const hooksDir = join(env.tempDir, 'failing-hooks');
    await mkdir(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, 'pre-commit');
    await writeFile(hookPath, '#!/bin/sh\necho "blocked by host pre-commit hook" >&2\nexit 1\n', 'utf-8');
    await chmod(hookPath, 0o755);
    execFileSync('git', ['config', 'core.hooksPath', hooksDir], { cwd: env.ctx.config.target.outputPath });

    await env.ctx.targetChanges.begin('hook-bypass-scope');
    await writeFile(join(env.ctx.config.target.outputPath, 'lib.rs'), 'pub fn ok() -> u32 { 1 }\n', 'utf-8');
    await env.ctx.targetChanges.accept('hook-bypass-scope', {
      publish: { commitMessage: 'aamf: phase 4 - hook bypass test', allowEmpty: false },
    });

    const sha = await publishAcceptedTransaction(env.ctx, 'hook-bypass-scope');
    expect(sha).toBeTruthy();
    await env.ctx.targetChanges.release('hook-bypass-scope');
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
      execution: { tokenBudget: 1000 },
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

  it('rehydrates parity result from .events.jsonl logs when no .log file exists', async () => {
    env = await setupFlowTest(createMockLauncher());
    const logDir = join(env.ctx.paths.logsAgentsDir, 'parity-verifier', 'task-jsonl');
    await mkdir(logDir, { recursive: true });
    const aamfBlock = `\`\`\`aamf-json\n${JSON.stringify({
      status: 'completed',
      parity: 'pass',
      issues: [],
    })}\n\`\`\``;
    const jsonl = [
      JSON.stringify({ type: 'session.start', data: {} }),
      JSON.stringify({ type: 'assistant.message', data: { content: aamfBlock } }),
      JSON.stringify({ type: 'result', exitCode: 0 }),
    ].join('\n');
    await writeFile(join(logDir, 'inv-1-2026-01-01T00-00-00-000Z.events.jsonl'), jsonl, 'utf-8');

    expect(checkParityResult(env.ctx, 'task-jsonl')).toBe(true);
    expect(env.ctx.parityResults.get('task-jsonl')).toMatchObject({ status: 'completed', parity: 'pass' });
  });

  it('prefers the newest embedded timestamp when mixing .events.jsonl and .log files and tolerates empty .events.jsonl', async () => {
    env = await setupFlowTest(createMockLauncher());
    const logDir = join(env.ctx.paths.logsAgentsDir, 'parity-verifier', 'task-mixed');
    await mkdir(logDir, { recursive: true });

    const failBlock = `\`\`\`aamf-json\n${JSON.stringify({
      status: 'completed',
      parity: 'fail',
      issues: [{ severity: 'major', description: 'old', details: 'd', sourceLocation: 'a:1' }],
    })}\n\`\`\``;
    const passBlock = `\`\`\`aamf-json\n${JSON.stringify({
      status: 'completed',
      parity: 'pass',
      issues: [],
    })}\n\`\`\``;

    // Older .log has lexicographically larger UUID prefix; newer .events.jsonl has smaller UUID prefix;
    // newest .events.jsonl is empty/partial and must be skipped gracefully.
    const oldLog = join(logDir, 'ffff-2026-01-01T00-00-01-000Z.log');
    const newerJsonl = join(logDir, '0000-2026-01-01T00-00-05-000Z.events.jsonl');
    const emptyNewest = join(logDir, '1111-2026-01-01T00-00-09-000Z.events.jsonl');
    await writeFile(oldLog, failBlock, 'utf-8');
    await writeFile(
      newerJsonl,
      `${JSON.stringify({ type: 'assistant.message', data: { content: passBlock } })}\n`,
      'utf-8',
    );
    await writeFile(emptyNewest, '{"truncated', 'utf-8');

    // Force identical mtime on all three files so timestamp ordering is genuinely tested
    const { utimes } = await import('node:fs/promises');
    const fixedTime = new Date('2026-01-02T00:00:00.000Z');
    await Promise.all([
      utimes(oldLog, fixedTime, fixedTime),
      utimes(newerJsonl, fixedTime, fixedTime),
      utimes(emptyNewest, fixedTime, fixedTime),
    ]);

    expect(checkParityResult(env.ctx, 'task-mixed')).toBe(true);
    expect(env.ctx.parityResults.get('task-mixed')).toMatchObject({ status: 'completed', parity: 'pass' });
  });
});
