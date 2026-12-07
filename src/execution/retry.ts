import {
  RetryExecutor as FrameworkRetryExecutor,
  type RateLimitGate,
} from '@cadre-dev/framework/runtime';
import { AgentInvocation, AgentResult, AgentLauncherFn } from '../agents/types.js';
import {
  isRateLimitErrorText,
  isTransportErrorText,
} from '../core/output-artifact-tracker.js';
import { abortableSleep } from '../util/process.js';

export { isRateLimitErrorText, isTransportErrorText };

/** Minimal logger interface. */
export interface LoggerLike {
  warn(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

/** Optional runtime dependency overrides for RetryExecutor (primarily for tests). */
export interface RetryExecutorOptions {
  /** Custom sleep function (default: abortable setTimeout). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Optional shared RateLimitGate from AgentLauncher. */
  rateLimitGate?: RateLimitGate;
}

/** Configuration options for retry behaviour. */
export interface RetryOptions {
  /** Maximum number of non-infrastructure attempts before considering the task failed. */
  maxAttempts: number;
  /**
   * Maximum number of transient infrastructure (rate-limit / transport) retries,
   * tracked independently from `maxAttempts` so API 429/503/GOAWAY errors never
   * consume a task's parity/logic retry budget (default: 10).
   */
  maxInfraRetries?: number;
  /** Initial backoff delay in milliseconds (default: 1000). */
  initialDelayMs?: number;
  /** Maximum backoff delay in milliseconds (default: 30000). */
  maxDelayMs?: number;
  /** Called after each failed non-infrastructure attempt (before the next retry). */
  onRetry?: (attempt: number, error: string) => Promise<void>;
  /** Return this unsuccessful result to the caller for a different recovery stage. */
  deferFailure?: (result: AgentResult) => boolean;
  /** Called after each transient infrastructure failure (before the next infra retry). */
  onInfraRetry?: (infraAttempt: number, error: string, result: AgentResult) => Promise<void>;
  /**
   * Called when all non-infrastructure retries are exhausted.
   * If it returns a new invocation, that invocation is tried as a recovery attempt.
   */
  onExhausted?: (taskId: string, lastError: string) => Promise<AgentInvocation | null>;
  /** Optional abort signal to cancel pending backoff sleeps. */
  signal?: AbortSignal;
}

/** Result of a retried execution, augmented with attempt metadata. */
export type RetryResult = AgentResult & {
  /** Total number of attempts made (including infra retries, logical retries, and any recovery). */
  attempts: number;
  /** Number of transient infrastructure retries performed (independent of `maxAttempts`). */
  infraRetries: number;
  /** Whether a parity-failure-resolver escalation was attempted. */
  recoveryAttempted: boolean;
  /** Whether this result came after at least one retry (i.e. not the first attempt). */
  wasRetry: boolean;
};

/**
 * Determine whether an AgentResult represents a transient infrastructure failure
 * (rate-limit or transport error) that should use the independent infra retry budget.
 */
export function isTransientInfraResult(result: AgentResult): boolean {
  const kind = result.extensions?.failureKind;
  if (kind === 'rate-limit' || kind === 'transport') {
    return true;
  }
  if (kind === 'review-required' || kind === 'structured-output' || kind === 'required-artifact') {
    return false;
  }
  const errorText = result.error ?? '';
  return isRateLimitErrorText(errorText) || isTransportErrorText(errorText);
}

class FailedInvocationError extends Error {
  constructor(
    readonly result: AgentResult,
    readonly infra: boolean,
  ) {
    super(result.error ?? 'unknown error');
    this.name = 'FailedInvocationError';
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal, 'Retry cancelled while waiting for backoff');
}

/**
 * Thin AAMF adapter over `@cadre-dev/framework/runtime`'s dual-budget
 * `RetryExecutor`.
 *
 * Delegates independent infrastructure vs. logical retry budgeting, backoff
 * calculation, and recovery escalation to Cadre while keeping AAMF's
 * `AgentResult` contract and `parity-failure-resolver` escalation local.
 */
export class RetryExecutor {
  private readonly frameworkRetry: FrameworkRetryExecutor;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly rateLimitGate?: RateLimitGate;

  constructor(
    private launcher: AgentLauncherFn,
    private logger: LoggerLike,
    options?: RetryExecutorOptions,
  ) {
    this.frameworkRetry = new FrameworkRetryExecutor({
      debug: () => {},
      info: (msg, ctx) => logger.info(msg, ctx as Record<string, unknown> | undefined),
      warn: (msg, ctx) => logger.warn(msg, ctx as Record<string, unknown> | undefined),
      error: (msg, ctx) => logger.error(msg, ctx as Record<string, unknown> | undefined),
    });
    this.sleepFn = options?.sleep ?? defaultSleep;
    this.rateLimitGate = options?.rateLimitGate;
  }

  /** Execute with retries and exponential backoff. Returns the result of the last attempt. */
  async executeWithRetry(invocation: AgentInvocation, options: RetryOptions): Promise<RetryResult> {
    let lastResult: AgentResult | null = null;
    let totalAttempts = 0;
    let totalInfraRetries = 0;
    let recoveryAttempted = false;
    let nextIsInfraRetry = false;

    const taskId = invocation.workItemId || undefined;
    const label = `${invocation.agent}${taskId ? ` (${taskId})` : ''}`;
    const baseDelayMs = options.initialDelayMs ?? 1_000;
    const maxDelayMs = options.maxDelayMs ?? 30_000;
    const maxInfraRetries = options.maxInfraRetries ?? 10;

    if (options.signal?.aborted) {
      throw new Error(`Retry cancelled before attempt 1 for ${label}`);
    }

    const runInvocation = async (inv: AgentInvocation): Promise<AgentResult> => {
      if (options.signal?.aborted) {
        throw new Error(`Retry cancelled before launching ${label}`);
      }
      totalAttempts += 1;
      const result = await this.launcher(inv);
      lastResult = result;
      if (result.success) {
        return result;
      }
      if (options.signal?.aborted) {
        throw new Error(`Retry cancelled after failed attempt for ${label}`);
      }
      throw new FailedInvocationError(result, isTransientInfraResult(result));
    };

    const fwResult = await this.frameworkRetry.execute<AgentResult>({
      description: label,
      maxAttempts: options.maxAttempts,
      maxInfraRetries,
      baseDelayMs,
      maxDelayMs,
      signal: options.signal,
      sleep: this.sleepFn,
      rateLimitGate: this.rateLimitGate,
      isInfraFailure: (err) => err instanceof FailedInvocationError && err.infra,
      shouldRetry: err => !(err instanceof FailedInvocationError && options.deferFailure?.(err.result)),
      computeDelay: (attempt, _err, defaults) => {
        if (defaults.baseDelayMs <= 0) return 0;
        const exponential = defaults.baseDelayMs * Math.pow(2, attempt - 1);
        const jitter = Math.random() * defaults.baseDelayMs * 0.5;
        return Math.min(exponential + jitter, defaults.maxDelayMs);
      },
      computeInfraDelay: (infraAttempt, _err, defaults) => {
        if (defaults.baseDelayMs <= 0 || defaults.maxDelayMs <= 0) return 0;
        const exponential = 250 * Math.pow(2, infraAttempt - 1);
        const jitter = Math.random() * 100;
        return Math.min(exponential + jitter, 2_000, defaults.maxDelayMs);
      },
      onRetry: async (attempt, err) => {
        const msg = err instanceof FailedInvocationError ? (err.result.error ?? 'unknown error') : String(err);
        await options.onRetry?.(attempt, msg);
      },
      onInfraRetry: async (infraAttempt, err) => {
        totalInfraRetries += 1;
        nextIsInfraRetry = true;
        if (err instanceof FailedInvocationError && options.onInfraRetry) {
          await options.onInfraRetry(infraAttempt, err.result.error ?? 'unknown error', err.result);
        }
      },
      fn: async (attempt) => {
        const isInfraRetry = nextIsInfraRetry;
        nextIsInfraRetry = false;
        const preserveCallerMeta = options.maxAttempts === 1 && invocation.extensions?.attemptNumber !== undefined;
        const effectiveAttempt = preserveCallerMeta ? invocation.extensions!.attemptNumber! : attempt;
        const effectiveMaxAttempts = preserveCallerMeta
          ? (invocation.extensions?.maxAttempts ?? options.maxAttempts)
          : options.maxAttempts;
        const effectiveReason = isInfraRetry
          ? 'infra-retry'
          : (!preserveCallerMeta && attempt > 1)
            ? 'task-retry'
            : (invocation.extensions?.invocationReason ?? (effectiveAttempt > 1 ? 'task-retry' : undefined));
        return runInvocation({
          ...invocation,
          extensions: {
            ...invocation.extensions,
            attemptNumber: effectiveAttempt,
            maxAttempts: effectiveMaxAttempts,
            ...(effectiveReason ? { invocationReason: effectiveReason } : {}),
          },
        });
      },
      onExhausted: options.onExhausted && taskId
        ? async (err) => {
            if (err instanceof FailedInvocationError && options.deferFailure?.(err.result)) return null;
            const errorStr = err instanceof FailedInvocationError
              ? (err.result.error ?? 'unknown')
              : (lastResult?.error ?? 'unknown');
            const recoveryInvocation = await options.onExhausted!(taskId, errorStr);
            if (!recoveryInvocation) return null;

            this.logger.info(`Attempting parity-failure-resolver for ${taskId}`);
            recoveryAttempted = true;

            const remainingInfra = Math.max(0, maxInfraRetries - totalInfraRetries);
            let recNextIsInfraRetry = false;
            const recOutcome = await this.frameworkRetry.execute<AgentResult>({
              description: `${recoveryInvocation.agent} (${taskId})`,
              maxAttempts: 1,
              maxInfraRetries: remainingInfra,
              baseDelayMs,
              maxDelayMs,
              signal: options.signal,
              sleep: this.sleepFn,
              rateLimitGate: this.rateLimitGate,
              isInfraFailure: (e) => e instanceof FailedInvocationError && e.infra,
              computeInfraDelay: (infraAttempt, _e, defaults) => {
                if (defaults.baseDelayMs <= 0 || defaults.maxDelayMs <= 0) return 0;
                return Math.min(250 * Math.pow(2, infraAttempt - 1) + Math.random() * 100, 2_000, defaults.maxDelayMs);
              },
              onInfraRetry: async (_n, e) => {
                totalInfraRetries += 1;
                recNextIsInfraRetry = true;
                if (e instanceof FailedInvocationError && options.onInfraRetry) {
                  await options.onInfraRetry(totalInfraRetries, e.result.error ?? 'unknown error', e.result);
                }
              },
              fn: async () => {
                const isInfra = recNextIsInfraRetry;
                recNextIsInfraRetry = false;
                return runInvocation({
                  ...recoveryInvocation,
                  extensions: {
                    ...recoveryInvocation.extensions,
                    attemptNumber: recoveryInvocation.extensions?.attemptNumber ?? 1,
                    maxAttempts: recoveryInvocation.extensions?.maxAttempts ?? 1,
                    invocationReason: isInfra
                      ? 'infra-retry'
                      : (recoveryInvocation.extensions?.invocationReason ?? 'parity-recovery'),
                  },
                });
              },
            });

            if (recOutcome.success) {
              this.logger.info(`Recovery succeeded, retrying original task ${taskId}`);
              const retryRemainingInfra = Math.max(0, maxInfraRetries - totalInfraRetries);
              let postRecNextIsInfraRetry = false;
              const postRecoveryOutcome = await this.frameworkRetry.execute<AgentResult>({
                description: label,
                maxAttempts: 1,
                maxInfraRetries: retryRemainingInfra,
                baseDelayMs,
                maxDelayMs,
                signal: options.signal,
                sleep: this.sleepFn,
                rateLimitGate: this.rateLimitGate,
                isInfraFailure: (e) => e instanceof FailedInvocationError && e.infra,
                computeInfraDelay: (infraAttempt, _e, defaults) => {
                  if (defaults.baseDelayMs <= 0 || defaults.maxDelayMs <= 0) return 0;
                  return Math.min(250 * Math.pow(2, infraAttempt - 1) + Math.random() * 100, 2_000, defaults.maxDelayMs);
                },
                onInfraRetry: async (_n, e) => {
                  totalInfraRetries += 1;
                  postRecNextIsInfraRetry = true;
                  if (e instanceof FailedInvocationError && options.onInfraRetry) {
                    await options.onInfraRetry(totalInfraRetries, e.result.error ?? 'unknown error', e.result);
                  }
                },
                fn: async () => {
                  const isInfra = postRecNextIsInfraRetry;
                  postRecNextIsInfraRetry = false;
                  return runInvocation({
                    ...invocation,
                    extensions: {
                      ...invocation.extensions,
                      attemptNumber: options.maxAttempts + 1,
                      maxAttempts: options.maxAttempts,
                      invocationReason: isInfra ? 'infra-retry' : 'task-retry',
                    },
                  });
                },
              });
              return postRecoveryOutcome.success ? (postRecoveryOutcome.result ?? null) : null;
            }
            return null;
          }
        : undefined,
    });

    if (options.signal?.aborted && !fwResult.success) {
      throw new Error(fwResult.error ?? `Retry cancelled for ${label}`);
    }

    const baseResult: AgentResult = fwResult.result ?? lastResult ?? {
      agent: invocation.agent,
      workItemId: invocation.workItemId,
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 0,
      stdout: '',
      stderr: '',
      tokenUsage: null,
      outputPath: invocation.outputPath,
      outputExists: false,
      error: fwResult.error ?? 'all retries exhausted',
      extensions: {},
    };

    return {
      ...baseResult,
      attempts: totalAttempts,
      infraRetries: totalInfraRetries,
      recoveryAttempted,
      wasRetry: totalAttempts > 1,
    };
  }
}
