import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { RetryExecutor } from '../../src/execution/retry.js';
import { AgentInvocation, AgentResult } from '../../src/agents/types.js';
import {
  createMockLauncher,
  createFailingLauncher,
  createSilentLogger,
  makeAgentResult,
} from '../helpers/mocks.js';

describe('RetryExecutor', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-retry-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function makeInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
    return {
      agent: 'code-migrator',
      contextPath: '/tmp/context.json',
      outputPath: '',
      phase: 4,
      workItemId: 'task-001',
      ...overrides,
    };
  }

  // ─── Basic Retry ───────────────────────────────────────────────────

  describe('Basic Retry', () => {
    it('should return immediately on first success', async () => {
      const launcher = createMockLauncher();
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 0,
      });

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(1);
      expect(result.recoveryAttempted).toBe(false);
    });

    it('should retry up to maxAttempts times', async () => {
      let attempt = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => {
        attempt++;
        if (attempt < 3) {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            duration: 100,
            outputPath: inv.outputPath,
            error: `Attempt ${attempt} failed`,
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 0,
          success: true,
          duration: 100,
          outputPath: inv.outputPath,
        });
      };

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 0,
      });

      expect(result.attempts).toBe(3);
      expect(result.success).toBe(true);
    });

    it('should fail after exhausting all retries', async () => {
      const launcher = createFailingLauncher(['code-migrator'], 'Always fails');
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 0,
      });

      expect(result.attempts).toBe(3);
      expect(result.success).toBe(false);
    });
  });

  // ─── Backoff ───────────────────────────────────────────────────────

  describe('Backoff', () => {
    it('should wait between retry attempts', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const startTime = Date.now();
      await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 50,
        maxDelayMs: 500,
      });
      const elapsed = Date.now() - startTime;

      // Should have waited at least 50ms + ~100ms (exponential with jitter)
      expect(elapsed).toBeGreaterThanOrEqual(40);
    });

    it('should respect maxDelayMs cap', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      // With initialDelay=50 and maxDelay=200, 4 retries should complete
      // within a reasonable time bound.
      const startTime = Date.now();
      await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 5,
        initialDelayMs: 50,
        maxDelayMs: 200,
      });
      const elapsed = Date.now() - startTime;

      expect(elapsed).toBeGreaterThanOrEqual(20);
      expect(elapsed).toBeLessThan(3_000);
    });

    it('should use fast backoff profile for infrastructure failures', async () => {
      let launchCount = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => {
        launchCount++;
        // Succeed on 3rd call to verify fast-retry happens
        if (launchCount >= 3) {
          return makeAgentResult({
            agent: inv.agent, workItemId: inv.workItemId,
            exitCode: 0, success: true, duration: 100, outputPath: inv.outputPath,
            extensions: { outputFiles: [], outputParsed: false },
          });
        }
        return makeAgentResult({
          agent: inv.agent, workItemId: inv.workItemId,
          exitCode: 1, success: false, duration: 100, outputPath: inv.outputPath,
          extensions: { outputFiles: [], outputParsed: false },
          error: 'Execution failed: CAPIError: 503 {"error":{"message":"HTTP/2 GOAWAY connection terminated","type":"connection_error"}}',
        });
      };

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const startTime = Date.now();
      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 4,
        initialDelayMs: 5_000,  // outer delay is large
        maxDelayMs: 30_000,
      });
      const elapsed = Date.now() - startTime;

      // Infra fast-retry should resolve within ~750ms (250+500),
      // well under the 5s outer backoff.
      expect(result.success).toBe(true);
      expect(elapsed).toBeLessThan(3_000);
    });
  });

  // ─── Callbacks ─────────────────────────────────────────────────────

  describe('Callbacks', () => {
    it('should call onRetry after each failed attempt', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const onRetry = vi.fn();

      await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 0,
        onRetry,
      });

      // onRetry called after attempt 1 and attempt 2, but not after the final attempt 3
      expect(onRetry).toHaveBeenCalledTimes(2);
      expect(onRetry).toHaveBeenCalledWith(1, expect.any(String));
      expect(onRetry).toHaveBeenCalledWith(2, expect.any(String));
    });

    it('should NOT call onRetry after the final attempt', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const onRetry = vi.fn();

      await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        initialDelayMs: 0,
        onRetry,
      });

      // Called only after attempt 1, not after attempt 2
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledWith(1, expect.any(String));
    });
  });

  // ─── Recovery Escalation ───────────────────────────────────────────

  describe('Recovery Escalation', () => {
    it('should call onExhausted when retries are exhausted', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const recoveryInvocation: AgentInvocation = {
        agent: 'parity-failure-resolver',
        contextPath: '/tmp/recovery-ctx.json',
        outputPath: '',
        phase: 4,
        workItemId: 'task-001',
      };

      const onExhausted = vi.fn().mockResolvedValue(recoveryInvocation);

      await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        initialDelayMs: 0,
        onExhausted,
      });

      expect(onExhausted).toHaveBeenCalledWith('task-001', expect.any(String));
    });

    it('should retry original after successful recovery', async () => {
      let callCount = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => {
        callCount++;
        // Original attempts 1-2 fail, recovery succeeds, then original retry succeeds
        if (inv.agent === 'parity-failure-resolver') {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 0,
            success: true,
            duration: 100,
            outputPath: inv.outputPath,
          });
        }
        // code-migrator: fail first 2 (retries), succeed on the post-recovery attempt
        if (callCount <= 2) {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            duration: 100,
            outputPath: inv.outputPath,
            error: 'Failed',
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 0,
          success: true,
          duration: 100,
          outputPath: inv.outputPath,
        });
      };

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const recoveryInvocation: AgentInvocation = {
        agent: 'parity-failure-resolver',
        contextPath: '/tmp/recovery-ctx.json',
        outputPath: '',
        phase: 4,
        workItemId: 'task-001',
      };

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        initialDelayMs: 0,
        onExhausted: async () => recoveryInvocation,
      });

      expect(result.recoveryAttempted).toBe(true);
      expect(result.success).toBe(true);
    });

    it('should return failure when recovery also fails', async () => {
      // Both code-migrator and parity-failure-resolver always fail
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        exitCode: 1,
        success: false,
        duration: 100,
        outputPath: inv.outputPath,
        error: 'Failed',
      });

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const recoveryInvocation: AgentInvocation = {
        agent: 'parity-failure-resolver',
        contextPath: '/tmp/recovery.json',
        outputPath: '',
        phase: 4,
        workItemId: 'task-001',
      };

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        initialDelayMs: 0,
        onExhausted: async () => recoveryInvocation,
      });

      expect(result.success).toBe(false);
      expect(result.recoveryAttempted).toBe(true);
    });

    it('should skip recovery when onExhausted returns null', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const onExhausted = vi.fn().mockResolvedValue(null);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        initialDelayMs: 0,
        onExhausted,
      });

      expect(result.success).toBe(false);
      expect(result.recoveryAttempted).toBe(false);
      expect(onExhausted).toHaveBeenCalled();
    });

    it('should skip recovery when invocation has no workItemId', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const onExhausted = vi.fn();

      const result = await executor.executeWithRetry(
        makeInvocation({ workItemId: '' }),
        {
          maxAttempts: 2,
          initialDelayMs: 0,
          onExhausted,
        },
      );

      expect(result.success).toBe(false);
      expect(onExhausted).not.toHaveBeenCalled();
    });
  });

  // ─── wasRetry Field ─────────────────────────────────────────────────

  describe('wasRetry', () => {
    it('should set wasRetry to false on first-attempt success', async () => {
      const launcher = createMockLauncher();
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 0,
      });

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(1);
      expect(result.wasRetry).toBe(false);
    });

    it('should set wasRetry to true when success comes on a retry attempt', async () => {
      let attempt = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => {
        attempt++;
        if (attempt < 2) {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            duration: 100,
            outputPath: inv.outputPath,
            error: 'Failed',
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 0,
          success: true,
          duration: 100,
          outputPath: inv.outputPath,
        });
      };

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 0,
      });

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(2);
      expect(result.wasRetry).toBe(true);
    });

    it('should set wasRetry to true when all retries exhausted with maxAttempts > 1', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        initialDelayMs: 0,
      });

      expect(result.success).toBe(false);
      expect(result.wasRetry).toBe(true);
    });

    it('should set wasRetry to false when all retries exhausted with maxAttempts = 1', async () => {
      const launcher = createFailingLauncher(['code-migrator']);
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 1,
        initialDelayMs: 0,
      });

      expect(result.success).toBe(false);
      expect(result.wasRetry).toBe(false);
    });

    it('should set wasRetry to true on recovery path', async () => {
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        exitCode: inv.agent === 'parity-failure-resolver' ? 0 : 1,
        success: inv.agent === 'parity-failure-resolver',
        duration: 100,
        outputPath: inv.outputPath,
        error: inv.agent === 'parity-failure-resolver' ? undefined : 'Failed',
      });

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger);

      const recoveryInvocation: AgentInvocation = {
        agent: 'parity-failure-resolver',
        contextPath: '/tmp/recovery.json',
        outputPath: '',
        phase: 4,
        workItemId: 'task-001',
      };

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        initialDelayMs: 0,
        onExhausted: async () => recoveryInvocation,
      });

      expect(result.recoveryAttempted).toBe(true);
      expect(result.wasRetry).toBe(true);
    });

    it('should tag invocationReason accurately across task retries, infra retries, and onExhausted recovery', async () => {
      const seenReasons: Array<{ agent: string; attempt?: number; reason?: string }> = [];
      let call = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => {
        call++;
        seenReasons.push({
          agent: inv.agent,
          attempt: inv.extensions?.attemptNumber,
          reason: inv.extensions?.invocationReason,
        });
        if (call === 1) {
          // Transient rate-limit on attempt 1
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            outputPath: inv.outputPath,
            error: '429 rate limit',
            extensions: { failureKind: 'rate-limit' },
          });
        }
        if (call === 2 || call === 3) {
          // Logical failures exhausting maxAttempts=2
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            outputPath: inv.outputPath,
            error: 'compile error',
          });
        }
        // Recovery and post-recovery retry succeed
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 0,
          success: true,
          outputPath: inv.outputPath,
        });
      };

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger, { sleep: async () => {} });
      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        maxInfraRetries: 2,
        initialDelayMs: 0,
        onExhausted: async () => ({
          agent: 'parity-failure-resolver',
          contextPath: 'recovery.json',
          outputPath: '',
          phase: 4,
          workItemId: 'task-001',
        }),
      });

      expect(result.success).toBe(true);
      expect(seenReasons).toEqual([
        { agent: 'code-migrator', attempt: 1, reason: undefined },
        { agent: 'code-migrator', attempt: 1, reason: 'infra-retry' },
        { agent: 'code-migrator', attempt: 2, reason: 'task-retry' },
        { agent: 'parity-failure-resolver', attempt: 1, reason: 'parity-recovery' },
        { agent: 'code-migrator', attempt: 3, reason: 'task-retry' },
      ]);
    });
  });

  // ─── Independent Infrastructure Retry Budget ───────────────────────

  describe('Independent Infrastructure Retry Budget', () => {
    const noSleep = async () => {};

    it('should not consume maxAttempts on repeated rate-limit failures', async () => {
      let calls = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => {
        calls++;
        if (calls <= 4) {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            outputPath: inv.outputPath,
            error: "Sorry, you've hit a rate limit. Please try again in 2 hours.",
            extensions: { failureKind: 'rate-limit', retryAfterMs: 7_200_000 },
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 0,
          success: true,
          outputPath: inv.outputPath,
        });
      };

      const onRetry = vi.fn();
      const onInfraRetry = vi.fn();
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger, { sleep: noSleep });

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        maxInfraRetries: 5,
        onRetry,
        onInfraRetry,
      });

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(5);
      expect(result.infraRetries).toBe(4);
      expect(result.wasRetry).toBe(true);
      expect(onRetry).not.toHaveBeenCalled();
      expect(onInfraRetry).toHaveBeenCalledTimes(4);
    });

    it('should preserve full maxAttempts budget for genuine failures interspersed with rate-limit/transport errors', async () => {
      const outcomes: Array<Partial<AgentResult>> = [
        { exitCode: 1, success: false, error: 'HTTP 429 rate_limit', extensions: { failureKind: 'rate-limit' } },
        { exitCode: 1, success: false, error: 'HTTP/2 GOAWAY', extensions: { failureKind: 'transport' } },
        { exitCode: 1, success: false, error: 'Compilation error: mismatched types', extensions: { failureKind: 'structured-output' } },
        { exitCode: 1, success: false, error: '503 Service Unavailable', extensions: { failureKind: 'transport' } },
        { exitCode: 1, success: false, error: 'Rate limit exceeded', extensions: { failureKind: 'rate-limit' } },
        { exitCode: 0, success: true },
      ];
      let idx = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        outputPath: inv.outputPath,
        ...outcomes[idx++]!,
      });

      const onRetry = vi.fn();
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger, { sleep: noSleep });

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        maxInfraRetries: 10,
        onRetry,
      });

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(6);
      expect(result.infraRetries).toBe(4);
      // Only the 1 genuine failure consumed a logical attempt and triggered onRetry
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledWith(1, 'Compilation error: mismatched types');
    });

    it('should fail without invoking onExhausted when independent infra retry budget is exhausted', async () => {
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        exitCode: 1,
        success: false,
        outputPath: inv.outputPath,
        error: '429 rate limit exceeded',
        extensions: { failureKind: 'rate-limit' },
      });

      const onRetry = vi.fn();
      const onExhausted = vi.fn();
      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger, { sleep: noSleep });

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 3,
        maxInfraRetries: 4,
        onRetry,
        onExhausted,
      });

      expect(result.success).toBe(false);
      expect(result.attempts).toBe(5); // 1 initial + 4 infra retries
      expect(result.infraRetries).toBe(4);
      expect(result.recoveryAttempted).toBe(false);
      expect(onRetry).not.toHaveBeenCalled();
      expect(onExhausted).not.toHaveBeenCalled();
    });

    it('should retry transient rate-limit failures during onExhausted recovery without losing recovery', async () => {
      let resolverCalls = 0;
      let migratorCalls = 0;
      const launcher = async (inv: AgentInvocation): Promise<AgentResult> => {
        if (inv.agent === 'parity-failure-resolver') {
          resolverCalls++;
          if (resolverCalls === 1) {
            return makeAgentResult({
              agent: inv.agent,
              workItemId: inv.workItemId,
              exitCode: 1,
              success: false,
              outputPath: inv.outputPath,
              error: '429 rate_limit',
              extensions: { failureKind: 'rate-limit' },
            });
          }
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 0,
            success: true,
            outputPath: inv.outputPath,
          });
        }
        migratorCalls++;
        // First 2 logical attempts fail with genuine code error; post-recovery hits 1 transport error then succeeds
        if (migratorCalls <= 2) {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            outputPath: inv.outputPath,
            error: 'Parity mismatch',
          });
        }
        if (migratorCalls === 3) {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            exitCode: 1,
            success: false,
            outputPath: inv.outputPath,
            error: 'ECONNRESET',
            extensions: { failureKind: 'transport' },
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 0,
          success: true,
          outputPath: inv.outputPath,
        });
      };

      const logger = createSilentLogger(tempDir);
      const executor = new RetryExecutor(launcher, logger, { sleep: noSleep });

      const result = await executor.executeWithRetry(makeInvocation(), {
        maxAttempts: 2,
        maxInfraRetries: 5,
        onExhausted: async () => ({
          agent: 'parity-failure-resolver',
          contextPath: '/tmp/recovery.json',
          outputPath: '',
          phase: 4,
          workItemId: 'task-001',
        }),
      });

      expect(result.success).toBe(true);
      expect(result.recoveryAttempted).toBe(true);
      expect(result.infraRetries).toBe(2);
      expect(resolverCalls).toBe(2);
      expect(migratorCalls).toBe(4);
    });
  });
});
