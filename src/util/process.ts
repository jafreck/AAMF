import { ChildProcess, type SpawnOptions } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { homedir } from 'node:os';
import { delimiter } from 'node:path';
import {
  spawnProcess,
  trackProcess,
  killAllTrackedProcessesAsync,
  terminateProcessGroup,
  ProcessExecutionError,
  assertProcessSuccess,
  execOrThrow,
  ProcessTracker,
} from '@cadre-dev/framework/runtime';

export { ProcessExecutionError, assertProcessSuccess, execOrThrow };

export type MonotonicTimeoutAxis = 'inactivity' | 'progress' | 'total';

export interface ThreeAxisTimeoutConfig {
  /** Resets whenever stdout/stderr emits any bytes. */
  readonly inactivityTimeoutMs?: number;
  /** Resets whenever a meaningful progress event occurs. */
  readonly progressTimeoutMs?: number;
  /** Hard total budget timeout across the entire process lifetime. */
  readonly totalTimeoutMs?: number;
  /** Callback invoked at most once with the axis that fired first. */
  readonly onTimeout: (axis: MonotonicTimeoutAxis, elapsedMs: number) => void;
  /** Optional monotonic clock override (defaults to `performance.now()`). */
  readonly now?: () => number;
}

/**
 * Three-axis monotonic timeout controller tracking inactivity, progress, and
 * total budget using a monotonic clock (`performance.now()`), never affected
 * by wall-clock jumps.
 */
export class ThreeAxisTimeoutController {
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly inactivityMs?: number;
  private readonly progressMs?: number;
  private readonly totalMs?: number;
  private readonly onTimeout: (axis: MonotonicTimeoutAxis, elapsedMs: number) => void;

  private inactivityTimer?: ReturnType<typeof setTimeout>;
  private progressTimer?: ReturnType<typeof setTimeout>;
  private totalTimer?: ReturnType<typeof setTimeout>;
  private firedAxis?: MonotonicTimeoutAxis;
  private disposed = false;

  constructor(config: ThreeAxisTimeoutConfig) {
    this.now = config.now ?? (() => performance.now());
    this.startedAt = this.now();
    this.inactivityMs =
      config.inactivityTimeoutMs !== undefined && config.inactivityTimeoutMs > 0
        ? config.inactivityTimeoutMs
        : undefined;
    this.progressMs =
      config.progressTimeoutMs !== undefined && config.progressTimeoutMs > 0
        ? config.progressTimeoutMs
        : undefined;
    this.totalMs =
      config.totalTimeoutMs !== undefined && config.totalTimeoutMs > 0
        ? config.totalTimeoutMs
        : undefined;
    this.onTimeout = config.onTimeout;

    this.armInactivity();
    this.armProgress();
    if (this.totalMs !== undefined) {
      this.totalTimer = setTimeout(() => this.trigger('total'), this.totalMs);
      this.totalTimer.unref();
    }
  }

  get triggeredAxis(): MonotonicTimeoutAxis | undefined {
    return this.firedAxis;
  }

  get elapsedMs(): number {
    return Math.max(0, Math.round(this.now() - this.startedAt));
  }

  /** Reset the inactivity timer on any stdout/stderr/tool output chunk. */
  noteActivity(): void {
    if (this.disposed || this.firedAxis) return;
    this.armInactivity();
  }

  /** Reset the progress timer on meaningful task/tool progress. */
  noteProgress(): void {
    if (this.disposed || this.firedAxis) return;
    this.armProgress();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    if (this.progressTimer) clearTimeout(this.progressTimer);
    if (this.totalTimer) clearTimeout(this.totalTimer);
    this.inactivityTimer = undefined;
    this.progressTimer = undefined;
    this.totalTimer = undefined;
  }

  private armInactivity(): void {
    if (this.inactivityMs === undefined) return;
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    this.inactivityTimer = setTimeout(() => this.trigger('inactivity'), this.inactivityMs);
    this.inactivityTimer.unref();
  }

  private armProgress(): void {
    if (this.progressMs === undefined) return;
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = setTimeout(() => this.trigger('progress'), this.progressMs);
    this.progressTimer.unref();
  }

  private trigger(axis: MonotonicTimeoutAxis): void {
    if (this.disposed || this.firedAxis) return;
    this.firedAxis = axis;
    const elapsed = this.elapsedMs;
    this.dispose();
    this.onTimeout(axis, elapsed);
  }
}

const processScope = new AsyncLocalStorage<ProcessScope>();

// Node publishes before spawn; capture ownership now, then track the assigned PID.
channel('child_process').subscribe(message => {
  const scope = processScope.getStore();
  if (!scope || typeof message !== 'object' || message === null || !('process' in message)) return;
  const child = message.process;
  if (child instanceof ChildProcess) {
    child.once('spawn', () => scope.track(child));
  }
});

/** Owns subprocesses and backend cancellation for one migration run. */
export class ProcessScope {
  private readonly tracker = new ProcessTracker();
  private readonly tracked = new WeakSet<ChildProcess>();
  private readonly controller = new AbortController();
  private readonly operations = new Set<Promise<unknown>>();

  run<T>(operation: () => T): T {
    return processScope.run(this, operation);
  }

  track(child: ChildProcess): void {
    if (this.tracked.has(child)) return;
    this.tracked.add(child);
    this.tracker.track(child);
  }

  async invoke<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const scopedSignal = signal
      ? AbortSignal.any([signal, this.controller.signal])
      : this.controller.signal;
    scopedSignal.throwIfAborted();
    const pending = operation(scopedSignal);
    this.operations.add(pending);
    try {
      return await pending;
    } finally {
      this.operations.delete(pending);
    }
  }

  async terminate(timeoutMs = 5_000): Promise<void> {
    this.controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([
          this.tracker.killAll(timeoutMs),
          Promise.allSettled([...this.operations]),
        ]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for scoped processes to stop')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export function withProcessSignal<T>(
  operation: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const scope = processScope.getStore();
  return scope ? scope.invoke(operation, signal) : operation(signal);
}

export function trackActiveProcess(child: ChildProcess): void {
  const scope = processScope.getStore();
  if (scope) scope.track(child);
  else trackProcess(child);
}

/** Result returned after a spawned child process completes. */
export interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Wall-clock duration in milliseconds. */
  duration: number;
  /** Whether the process was killed (e.g. due to timeout or abort). */
  killed: boolean;
  /** Whether the process was cancelled via AbortSignal. */
  cancelled?: boolean;
}

export interface SpawnWithTimeoutOptions extends SpawnOptions {
  timeout?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Called with each chunk of stdout data as it arrives (streaming). */
  onStdoutData?: (chunk: Buffer) => void;
  /** Called with each chunk of stderr data as it arrives (streaming). */
  onStderrData?: (chunk: Buffer) => void;
}

/**
 * Spawn a child process via `@cadre-dev/framework/runtime`'s `spawnProcess`,
 * capturing stdout/stderr and enforcing optional timeout / AbortSignal cancellation.
 */
export async function spawnWithTimeout(
  command: string,
  args: string[],
  options: SpawnWithTimeoutOptions = {},
): Promise<SpawnResult> {
  const { timeout, signal, cwd, env, onStdoutData, onStderrData } = options;

  const { promise, process: child } = spawnProcess(command, args, {
    cwd,
    env,
    timeout: timeout && timeout > 0 ? timeout : undefined,
    signal,
    exitCloseGraceMs: 1200,
    onData: (onStdoutData || onStderrData)
      ? (chunk, stream) => {
          const buf = Buffer.from(chunk, 'utf-8');
          if (stream === 'stdout') onStdoutData?.(buf);
          else onStderrData?.(buf);
        }
      : undefined,
  });

  trackActiveProcess(child);
  const result = await promise;

  const killed = result.timedOut || result.cancelled === true || signal?.aborted === true;
  // Cadre's spawnProcess catches child 'error' (e.g. ENOENT) and resolves with
  // exitCode === 1, signal === null, stdout === '', and stderr === err.message.
  if (
    !killed
    && result.signal === null
    && result.stdout === ''
    && (result.exitCode === null || (result.exitCode === 1 && /^spawn\b.*\b(?:ENOENT|EACCES|EISDIR|ENOTDIR)\b/.test(result.stderr)))
  ) {
    throw new ProcessExecutionError(command, args, result);
  }

  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
    duration: result.duration,
    killed,
    ...(result.cancelled ? { cancelled: true } : {}),
  };
}

/**
 * Kill all active child processes tracked by Cadre's process tracker.
 */
export async function killAllActiveProcesses(timeoutMs = 5_000): Promise<void> {
  await killAllTrackedProcessesAsync(timeoutMs);
}

/**
 * Kill a process and its children via Cadre's cross-platform process-group terminator.
 */
export async function killProcessTree(pid: number): Promise<void> {
  await terminateProcessGroup(pid, 0);
}

/**
 * Resolve the PATH that a user's login shell would see.
 *
 * Spawns the given shell (or `$SHELL`, or `/bin/sh`) with `-l -c 'echo $PATH'`
 * to capture the fully-initialised PATH, including entries added by
 * `~/.zshrc`, `~/.bashrc`, `~/.cargo/env`, etc.
 *
 * The resolved PATH can optionally be extended with `extraPath` entries,
 * which are prepended so they take priority.
 *
 * On failure (e.g. shell not found), falls back to the current `process.env.PATH`.
 */
export async function resolveLoginPath(options: {
  /** Shell binary to invoke for login PATH resolution. */
  shell?: string;
  /** Additional directories to prepend to the resolved PATH. Supports ~ expansion. */
  extraPath?: string[];
  /** Timeout in ms for the shell invocation (default 5 000). */
  timeout?: number;
} = {}): Promise<string> {
  const shell = options.shell ?? process.env.SHELL ?? '/bin/sh';
  const timeout = options.timeout ?? 5_000;

  let resolvedPath = process.env.PATH ?? '';

  try {
    const result = await spawnWithTimeout(shell, ['-l', '-c', 'echo "$PATH"'], { timeout });
    const output = result.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .at(-1) ?? '';
    if (!result.killed && result.exitCode === 0 && output.length > 0) {
      resolvedPath = output;
    }
  } catch {
    // Shell invocation failed — keep current PATH as fallback.
  }

  // Prepend extraPath entries (with ~ expansion)
  if (options.extraPath && options.extraPath.length > 0) {
    resolvedPath = [...expandHomeEntries(options.extraPath), resolvedPath].join(':');
  }

  return resolvedPath;
}

/**
 * Sleep for `ms` milliseconds, rejecting with `cancelMessage` if `signal` aborts.
 */
export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
  cancelMessage = 'Operation cancelled while waiting for backoff',
): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error(cancelMessage));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error(cancelMessage));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function expandHomeEntries(entries: readonly string[]): string[] {
  const home = homedir();
  return entries.map(p => p.replace(/^~(?=\/|$)/, home));
}
export interface CommandPathEnvironment {
  extraPath?: string[];
}

const loginPathCache = new Map<string, Promise<string>>();

/** Clear cached login-shell PATH lookups (intended for tests). */
export function clearCommandPathCache(): void {
  loginPathCache.clear();
}

function mergePathEntries(extraEntries: string[], basePath: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of [...extraEntries, ...basePath.split(delimiter)]) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  return merged.join(delimiter);
}

/**
 * Resolve the effective PATH for build/test/format/lint and git subprocesses
 * from `config.environment`.
 *
 * - Always resolves the login shell PATH via `$SHELL || /bin/sh` once per
 *   shell binary (cached with a short timeout and fallback to `process.env.PATH`).
 * - Expands leading `~` in `extraPath` entries using `homedir()` and prepends
 *   deduplicated `extraPath` entries ahead of the base PATH.
 */
export async function resolveCommandPath(
  environment?: CommandPathEnvironment,
  options: { timeout?: number } = {},
): Promise<string | undefined> {
  if (!environment) return undefined;

  const extraPath = environment.extraPath ?? [];
  const shell = process.env.SHELL ?? '/bin/sh';
  let pending = loginPathCache.get(shell);
  if (!pending) {
    pending = resolveLoginPath({ shell, timeout: options.timeout ?? 5_000 });
    loginPathCache.set(shell, pending);
  }
  const basePath = await pending;

  if (extraPath.length === 0) {
    return basePath;
  }

  return mergePathEntries(expandHomeEntries(extraPath), basePath);
}
