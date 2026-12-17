/**
 * Explicit error-handling policy for AAMF runtime, pipeline, and workspace operations.
 *
 * Separates non-critical cleanup and observability side effects from
 * correctness-critical workspace state restoration so corrupted worktrees
 * never leak silently into retries or merges.
 *
 * @module util/error-policy
 */

export interface ErrorPolicyLogger {
  debug?(message: string, data?: Record<string, unknown>): void;
  warn?(message: string, data?: Record<string, unknown>): void;
}

export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Thrown when restoring a worktree to a known-clean Git tree fails.
 * Indicates the worktree may contain partial writes or temporary wiring and
 * must not be reused for subsequent attempts or merges.
 */
export class WorkspaceRestoreError extends Error {
  readonly label: string;
  readonly worktreePath?: string;
  readonly originalError?: unknown;

  constructor(
    label: string,
    cause: unknown,
    options?: { readonly worktreePath?: string; readonly originalError?: unknown },
  ) {
    const causeMessage = formatErrorMessage(cause);
    const originalSuffix = options?.originalError !== undefined
      ? ` (while handling: ${formatErrorMessage(options.originalError)})`
      : '';
    super(`Workspace restore failed (${label}): ${causeMessage}${originalSuffix}`, { cause });
    this.name = 'WorkspaceRestoreError';
    this.label = label;
    if (options?.worktreePath !== undefined) {
      this.worktreePath = options.worktreePath;
    }
    if (options?.originalError !== undefined) {
      this.originalError = options.originalError;
    }
  }
}

export interface WorkspaceRestoreOptions {
  readonly worktreePath?: string;
  readonly originalError?: unknown;
  readonly logger?: ErrorPolicyLogger;
  readonly onCorruptWorkspace?: (error: unknown) => void | Promise<void>;
}

/**
 * Execute genuinely non-critical temporary cleanup (removing temp files/dirs,
 * closing already-shutting-down handles, clearing stale ephemeral refs).
 *
 * Never use this for workspace state restoration or durable ledger/Git writes.
 */
export async function bestEffortCleanup(
  label: string,
  fn: () => unknown,
  logger?: ErrorPolicyLogger,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    logger?.debug?.(`Best-effort cleanup failed (${label}): ${formatErrorMessage(error)}`);
  }
}

/**
 * Execute non-authoritative observability or progress rendering work (writing
 * `progress.json` snapshots, scheduling advisory target index updates, pinning
 * diagnostic refs). Failures are logged rather than silently swallowed.
 */
export async function bestEffortObservability(
  label: string,
  fn: () => unknown,
  logger?: ErrorPolicyLogger,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    const message = `Best-effort observability failed (${label}): ${formatErrorMessage(error)}`;
    if (logger?.warn) {
      logger.warn(message);
    } else {
      logger?.debug?.(message);
    }
  }
}

/**
 * Execute a correctness-critical workspace restoration (`materializeTreeToDir`,
 * `candidate.restore()`). Never swallows failures: invokes `onCorruptWorkspace`
 * if provided and throws `WorkspaceRestoreError` so a tainted worktree is never
 * reused.
 */
export async function requireWorkspaceRestore(
  label: string,
  fn: () => Promise<void> | void,
  onCorruptWorkspace?: ((error: unknown) => void | Promise<void>) | WorkspaceRestoreOptions,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    const options: WorkspaceRestoreOptions =
      typeof onCorruptWorkspace === 'function'
        ? { onCorruptWorkspace }
        : (onCorruptWorkspace ?? {});
    if (options.onCorruptWorkspace) {
      await bestEffortCleanup(
        `corrupt-workspace handler for ${label}`,
        () => options.onCorruptWorkspace!(error),
        options.logger,
      );
    }
    const restoreError = new WorkspaceRestoreError(label, error, {
      ...(options.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
      ...(options.originalError !== undefined ? { originalError: options.originalError } : {}),
    });
    options.logger?.warn?.(restoreError.message);
    throw restoreError;
  }
}
