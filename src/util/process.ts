import { spawn, execFile, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { platform, homedir } from 'node:os';
import { delimiter } from 'node:path';
import {
  ProcessTracker,
  trackProcess,
  killAllTrackedProcesses,
} from '@cadre-dev/framework/runtime';

const aamfProcessTracker = new ProcessTracker();

export function trackActiveProcess(child: ChildProcess): void {
  aamfProcessTracker.track(child);
}

/** Result returned after a spawned child process completes. */
export interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Wall-clock duration in milliseconds. */
  duration: number;
  /** Whether the process was killed (e.g. due to timeout). */
  killed: boolean;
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
 * Spawn a child process, capture stdout/stderr, and enforce an optional
 * timeout by killing the process tree if it exceeds the limit.
 */
export async function spawnWithTimeout(
  command: string,
  args: string[],
  options: SpawnWithTimeoutOptions = {},
): Promise<SpawnResult> {
  const { timeout, signal, onStdoutData, onStderrData, ...spawnOpts } = options;
  const start = performance.now();

  return new Promise<SpawnResult>((resolve, reject) => {
    // detached: true gives the child its own process group (PGID = child.pid).
    // This makes killProcessTree(child.pid) correctly sweep all grandchildren
    // (e.g. Electron helpers spawned by the copilot CLI) via process.kill(-pid).
    const child = spawn(command, args, { ...spawnOpts, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });

    trackProcess(child);
    trackActiveProcess(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closeFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let exitCode: number | undefined;
    const onAbort = (): void => {
      killed = true;
      if (child.pid != null) {
        void killProcessTree(child.pid);
      }
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const EXIT_CLOSE_GRACE_MS = 1200;

    const finalize = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (closeFallbackTimer) clearTimeout(closeFallbackTimer);
      signal?.removeEventListener('abort', onAbort);

      // Close read ends so inherited FDs in helper processes cannot keep
      // the parent event loop alive indefinitely.
      child.stdout?.destroy();
      child.stderr?.destroy();

      const duration = performance.now() - start;
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
        duration,
        killed,
      });
    };

    child.stdout!.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      if (onStdoutData) onStdoutData(chunk);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      if (onStderrData) onStderrData(chunk);
    });

    if (timeout !== undefined && timeout > 0) {
      timer = setTimeout(() => {
        killed = true;
        if (child.pid != null) {
          killProcessTree(child.pid).catch(() => {
            // Fallback: kill the child directly if tree-kill fails.
            try { child.kill('SIGKILL'); } catch { /* already exited */ }
          });
        } else {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }
      }, timeout);
    }

    // Prefer 'close' so we capture trailing output flushed right as the child
    // exits. Some Electron-based CLIs can keep stdio open indefinitely via
    // helper descendants; when that happens, a short post-exit fallback timer
    // forces completion.
    child.on('exit', (code) => {
      exitCode = code ?? 1;
      if (!closeFallbackTimer) {
        closeFallbackTimer = setTimeout(() => {
          finalize(exitCode ?? 1);
        }, EXIT_CLOSE_GRACE_MS);
      }
    });

    child.on('close', (code) => {
      finalize(code ?? exitCode ?? 1);
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (closeFallbackTimer) clearTimeout(closeFallbackTimer);
      signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Kill all active child processes tracked by AAMF (`spawnWithTimeout` and agent backends).
 *
 * Delegates to `@cadre-dev/framework/runtime`'s `ProcessTracker.killAll()` which
 * sends SIGTERM, escalates to SIGKILL, and awaits full child & process-group exit.
 */
export async function killAllActiveProcesses(timeoutMs = 5_000): Promise<void> {
  killAllTrackedProcesses();
  await aamfProcessTracker.killAll(timeoutMs);
}

/**
 * Kill a process and its children.
 *
 * On Windows, uses `taskkill /T /F /PID` for tree kill.
 * On Unix, sending a signal to a negative PID targets the entire process group.
 * Falls back to killing just the PID if the group/tree kill fails.
 */
export async function killProcessTree(pid: number): Promise<void> {
  if (platform() === 'win32') {
    return new Promise<void>((resolve) => {
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], (err) => {
        if (err) {
          // taskkill failed — try direct kill as fallback
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Process already exited; nothing to do.
          }
        }
        resolve();
      });
    });
  }

  // Unix: negative PID kills the entire process group.
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Process group kill failed — try killing the individual process.
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already exited; nothing to do.
    }
  }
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
  inheritShellPath?: boolean;
  shell?: string;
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
 * - Returns `undefined` when no shell inheritance or `extraPath` is configured.
 * - Expands leading `~` in `extraPath` entries using `homedir()`.
 * - When `inheritShellPath` is true, resolves the login shell PATH once per
 *   shell binary and caches the result with a short timeout and fallback to
 *   `process.env.PATH`.
 * - Prepends deduplicated `extraPath` entries ahead of the base PATH.
 */
export async function resolveCommandPath(
  environment?: CommandPathEnvironment,
  options: { timeout?: number } = {},
): Promise<string | undefined> {
  if (!environment) return undefined;

  const inheritShellPath = environment.inheritShellPath ?? true;
  const extraPath = environment.extraPath ?? [];

  if (!inheritShellPath && extraPath.length === 0) {
    return undefined;
  }

  let basePath: string;
  if (inheritShellPath) {
    const shell = environment.shell ?? process.env.SHELL ?? '/bin/sh';
    let pending = loginPathCache.get(shell);
    if (!pending) {
      pending = resolveLoginPath({ shell, timeout: options.timeout ?? 5_000 });
      loginPathCache.set(shell, pending);
    }
    basePath = await pending;
  } else {
    basePath = process.env.PATH ?? '';
  }

  if (extraPath.length === 0) {
    return basePath;
  }

  return mergePathEntries(expandHomeEntries(extraPath), basePath);
}
