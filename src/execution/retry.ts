import { AgentInvocation, AgentResult, AgentLauncherFn } from '../agents/types.js';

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

const RATE_LIMIT_RE = /\b429\b|rate[ _-]?limit(?:ed|ing)?|too many requests|quota exceeded|hit a rate limit/i;
const TRANSPORT_RE = /\b(?:502|503|504)\b|goaway|connection_error|service unavailable|bad gateway|gateway timeout|econnreset|etimedout|econnrefused|epipe|eai_again|enotfound|socket hang up|network error|connection (?:refused|reset|timed out|terminated|closed)|deadline exceeded|failed to get response from the ai model/i;

/** Check whether an error string indicates a rate-limit failure. */
export function isRateLimitErrorText(errorText: string): boolean {
  return RATE_LIMIT_RE.test(errorText);
}

/** Check whether an error string indicates a transient transport/API failure. */
export function isTransportErrorText(errorText: string): boolean {
  return TRANSPORT_RE.test(errorText);
}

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

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error('Retry cancelled while waiting for backoff'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Retry cancelled while waiting for backoff'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Compute delay for next logical retry attempt using standard exponential backoff.
 */
function computeLogicalDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  if (baseDelayMs <= 0) return 0;
  const exponential = baseDelayMs * Math.pow(2, attempt - 1);
  const jitter = Math.random() * baseDelayMs * 0.5;
  return Math.min(exponential + jitter, maxDelayMs);
}

/**
 * Compute delay for next transient infrastructure retry attempt.
 * Uses a fast profile (250ms–2s) so transport hiccups recover quickly while
 * rate-limit pauses are coordinated globally by AgentLauncher's shared gate.
 */
function computeInfraDelay(
  infraAttempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  if (baseDelayMs <= 0 || maxDelayMs <= 0) return 0;
  const exponential = 250 * Math.pow(2, infraAttempt - 1);
  const jitter = Math.random() * 100;
  return Math.min(exponential + jitter, 2_000, maxDelayMs);
}

/**
 * Executes agent invocations with retry logic and optional recovery escalation.
 *
 * Transient infrastructure failures (`rate-limit` / `transport`) are tracked
 * with an independent `maxInfraRetries` counter so they never consume a task's
 * `maxAttempts` (`maxRetriesPerTask`) budget. Genuine logical/parity failures
 * use standard exponential backoff and escalate to `onExhausted` once
 * `maxAttempts` is reached.
 */
export class RetryExecutor {
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    private launcher: AgentLauncherFn,
    private logger: LoggerLike,
    options?: RetryExecutorOptions,
  ) {
    this.sleepFn = options?.sleep ?? defaultSleep;
  }

  /** Execute with retries and exponential backoff. Returns the result of the last attempt. */
  async executeWithRetry(invocation: AgentInvocation, options: RetryOptions): Promise<RetryResult> {
    let lastResult: AgentResult | null = null;
    let recoveryAttempted = false;
    const taskId = invocation.workItemId || undefined;
    const label = `${invocation.agent}${taskId ? ` (${taskId})` : ''}`;
    const baseDelayMs = options.initialDelayMs ?? 1_000;
    const maxDelayMs = options.maxDelayMs ?? 30_000;
    const maxInfraRetries = options.maxInfraRetries ?? 10;

    let totalAttempts = 0;
    let logicalAttempts = 0;
    let infraRetries = 0;

    /** Run a single invocation with transparent retries against the shared infra budget. */
    const runWithInfraBudget = async (
      buildInv: () => AgentInvocation,
      invLabel: string,
    ): Promise<{ result: AgentResult; infraExhausted: boolean }> => {
      while (true) {
        if (options.signal?.aborted) {
          throw new Error(`Retry cancelled before launching ${invLabel}`);
        }
        totalAttempts++;
        const result = await this.launcher(buildInv());
        lastResult = result;

        if (result.success || !isTransientInfraResult(result)) {
          return { result, infraExhausted: false };
        }

        if (options.signal?.aborted) {
          throw new Error(`Retry cancelled after failed attempt for ${invLabel}`);
        }

        const errorText = result.error ?? 'unknown error';
        if (infraRetries >= maxInfraRetries) {
          this.logger.error(
            `Infrastructure retry budget exhausted (${infraRetries}/${maxInfraRetries}) for ${invLabel}: ${errorText}`,
          );
          return { result, infraExhausted: true };
        }

        infraRetries++;
        const kind = result.extensions?.failureKind
          ?? (isRateLimitErrorText(errorText) ? 'rate-limit' : 'transport');
        this.logger.warn(
          `Transient ${kind} failure for ${invLabel} — infra retry ${infraRetries}/${maxInfraRetries} ` +
          `(not consuming task retry budget ${logicalAttempts}/${options.maxAttempts}): ${errorText}`,
        );
        if (options.onInfraRetry) {
          await options.onInfraRetry(infraRetries, errorText, result);
        }
        const delay = computeInfraDelay(infraRetries, baseDelayMs, maxDelayMs);
        if (delay > 0) {
          await this.sleepFn(delay, options.signal);
        }
      }
    };

    while (logicalAttempts < options.maxAttempts) {
      if (options.signal?.aborted) {
        throw new Error(`Retry cancelled before attempt ${logicalAttempts + 1} for ${label}`);
      }
      const currentLogicalAttempt = logicalAttempts + 1;
      this.logger.info(`Attempt ${currentLogicalAttempt}/${options.maxAttempts} for ${label}`);

      const { result, infraExhausted } = await runWithInfraBudget(
        () => ({
          ...invocation,
          extensions: {
            ...invocation.extensions,
            attemptNumber: currentLogicalAttempt,
            maxAttempts: options.maxAttempts,
          },
        }),
        label,
      );
      lastResult = result;

      if (result.success) {
        return {
          ...result,
          attempts: totalAttempts,
          infraRetries,
          recoveryAttempted,
          wasRetry: totalAttempts > 1,
        };
      }

      if (infraExhausted) {
        return {
          ...result,
          attempts: totalAttempts,
          infraRetries,
          recoveryAttempted: false,
          wasRetry: totalAttempts > 1,
        };
      }

      logicalAttempts++;
      const errorText = result.error ?? 'unknown error';

      // Notify caller of retry (e.g. for checkpoint writes)
      if (logicalAttempts < options.maxAttempts && options.onRetry) {
        await options.onRetry(logicalAttempts, errorText);
      }

      // Wait before next attempt (skip delay after last attempt)
      if (logicalAttempts < options.maxAttempts) {
        const delay = computeLogicalDelay(logicalAttempts, baseDelayMs, maxDelayMs);
        if (delay > 0) {
          await this.sleepFn(delay, options.signal);
        }
      }
    }

    // All non-infrastructure retries exhausted — attempt recovery escalation
    if (options.onExhausted && taskId) {
      const errorStr = lastResult?.error ?? 'unknown';
      const recoveryInvocation = await options.onExhausted(taskId, errorStr);

      if (recoveryInvocation) {
        this.logger.info(`Attempting parity-failure-resolver for ${taskId}`);
        recoveryAttempted = true;
        const { result: recoveryResult } = await runWithInfraBudget(
          () => recoveryInvocation,
          `${recoveryInvocation.agent} (${taskId})`,
        );

        if (recoveryResult.success) {
          // Recovery succeeded — retry original once more
          this.logger.info(`Recovery succeeded, retrying original task ${taskId}`);
          const { result: retryResult } = await runWithInfraBudget(
            () => ({
              ...invocation,
              extensions: {
                ...invocation.extensions,
                attemptNumber: logicalAttempts + 1,
                maxAttempts: options.maxAttempts,
              },
            }),
            label,
          );
          lastResult = retryResult;

          return {
            ...retryResult,
            attempts: totalAttempts,
            infraRetries,
            recoveryAttempted: true,
            wasRetry: true,
          };
        }

        lastResult = recoveryResult;
      }
    }

    return {
      ...(lastResult ?? {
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
        error: 'all retries exhausted',
        extensions: {},
      }),
      attempts: totalAttempts,
      infraRetries,
      recoveryAttempted,
      wasRetry: totalAttempts > 1,
    } as RetryResult;
  }
}
