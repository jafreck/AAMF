import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { trackProcess } from '@cadre-dev/framework/sandbox';
import { z } from 'zod';
import type { OracleService } from '../config.ts';
import type { OracleServiceLease, OracleServiceSession } from '../contracts.ts';

const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 15_000;
const MAX_STDERR_TAIL = 4096;

const serviceReadySchema = z.strictObject({
  ready: z.literal(true),
  env: z.record(z.string().regex(/^[A-Z_][A-Z_0-9]*$/i), z.string()).default({}),
  ports: z.array(z.int().min(1).max(65535)).default([]),
});

export type OracleServiceReady = z.infer<typeof serviceReadySchema>;

export type OracleServiceErrorCode =
  | 'SERVICE_STARTUP_FAILED'
  | 'SERVICE_READY_TIMEOUT'
  | 'SERVICE_INVALID_READY'
  | 'SERVICE_CONFLICTING_ENV';

export class OracleServiceError extends Error {
  readonly code: OracleServiceErrorCode;
  readonly serviceName: string;

  constructor(code: OracleServiceErrorCode, serviceName: string, message: string) {
    super(`Oracle service "${serviceName}": ${message}`);
    this.name = 'OracleServiceError';
    this.code = code;
    this.serviceName = serviceName;
  }
}

export interface OracleServiceCluster {
  readonly env: Readonly<Record<string, string>>;
  readonly ports: readonly number[];
  close(): Promise<void>;
}

export function parseServiceReadyLine(
  serviceName: string,
  line: string,
): OracleServiceReady | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || !('ready' in raw) || raw.ready !== true) {
    return undefined;
  }
  const parsed = serviceReadySchema.safeParse(raw);
  if (!parsed.success) {
    throw new OracleServiceError(
      'SERVICE_INVALID_READY',
      serviceName,
      parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    );
  }
  return parsed.data;
}

export function mergeServiceReadiness(
  entries: readonly { readonly name: string; readonly ready: OracleServiceReady }[],
): { readonly env: Record<string, string>; readonly ports: number[] } {
  const env: Record<string, string> = {};
  const ports = new Set<number>();
  for (const entry of entries) {
    for (const [key, value] of Object.entries(entry.ready.env)) {
      if (key in env && env[key] !== value) {
        throw new OracleServiceError(
          'SERVICE_CONFLICTING_ENV',
          entry.name,
          `conflicting environment variable ${key}`,
        );
      }
      env[key] = value;
    }
    for (const port of entry.ready.ports) {
      ports.add(port);
    }
  }
  return { env, ports: [...ports] };
}

export function selectServicesForFilter(
  services: readonly OracleService[],
  oracleFilter?: string,
): OracleService[] {
  const trimmed = oracleFilter?.trim();
  if (!trimmed) return [...services];
  const tokens = trimmed
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.some(token => token.startsWith('tag:'))) return [...services];
  return services.filter(service => {
    if (!service.filters?.length) return true;
    const prefixes = service.filters.map(item => item.toLowerCase());
    return tokens.some(token =>
      prefixes.some(prefix =>
        token === prefix
        || token.startsWith(`${prefix}-`)
        || token.startsWith(`${prefix}:`)
        || token.startsWith(`${prefix}/`),
      ),
    );
  });
}

interface StartedService {
  readonly name: string;
  readonly ready: OracleServiceReady;
  isAlive(): boolean;
  close(): Promise<void>;
}

function sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  const useProcessGroup = process.platform !== 'win32';
  const pid = child.pid;
  if (useProcessGroup && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    return;
  }
}

function stopProcess(child: ChildProcess, exitPromise: Promise<void>, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return exitPromise;
  if (process.platform === 'win32' && child.pid !== undefined && child.pid > 0) {
    execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], error => {
      if (error && child.exitCode === null && child.signalCode === null) {
        sendSignal(child, 'SIGKILL');
      }
    });
  } else {
    sendSignal(child, 'SIGTERM');
  }
  return new Promise<void>(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      resolve();
    };
    const graceTimer = setTimeout(() => {
      sendSignal(child, 'SIGKILL');
      finish();
    }, graceMs);
    graceTimer.unref();
    void exitPromise.then(finish);
  });
}

async function startOneService(
  service: OracleService,
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly signal: AbortSignal;
  },
): Promise<StartedService> {
  options.signal.throwIfAborted();
  const useProcessGroup = process.platform !== 'win32';
  const child = spawn(service.command, {
    cwd: options.cwd,
    env: options.env,
    detached: useProcessGroup,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  trackProcess(child);

  let exited = false;
  const exitPromise = new Promise<void>(resolve => {
    const done = (): void => {
      exited = true;
      resolve();
    };
    child.once('close', done);
    child.once('error', done);
  });

  const shutdownGraceMs = service.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await stopProcess(child, exitPromise, shutdownGraceMs);
  };

  let stderrTail = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_TAIL);
  });

  const timeoutMs = service.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const ready = await new Promise<OracleServiceReady>((resolveReady, rejectReady) => {
    let settled = false;
    let stdoutBuffer = '';

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      child.stdout.off('data', onStdout);
      child.off('error', onError);
      child.off('close', onClose);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void close().finally(() => rejectReady(error));
    };

    const succeed = (payload: OracleServiceReady): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout.resume();
      child.stderr.resume();
      resolveReady(payload);
    };

    const onStdout = (chunk: Buffer): void => {
      stdoutBuffer += chunk.toString('utf8');
      for (;;) {
        const newlineIndex = stdoutBuffer.indexOf('\n');
        if (newlineIndex < 0) break;
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        try {
          const parsed = parseServiceReadyLine(service.name, line);
          if (parsed) {
            succeed(parsed);
            return;
          }
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }
      }
    };

    const onError = (error: Error): void => {
      fail(new OracleServiceError('SERVICE_STARTUP_FAILED', service.name, error.message));
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (stdoutBuffer.trim()) {
        try {
          const parsed = parseServiceReadyLine(service.name, stdoutBuffer);
          if (parsed) {
            succeed(parsed);
            return;
          }
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }
      }
      const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : '';
      const status = signal ? `signal ${signal}` : `exit ${code ?? 1}`;
      fail(
        new OracleServiceError(
          'SERVICE_STARTUP_FAILED',
          service.name,
          `exited before reporting ready (${status})${detail}`,
        ),
      );
    };

    const onAbort = (): void => {
      fail(
        new OracleServiceError(
          'SERVICE_STARTUP_FAILED',
          service.name,
          'aborted during startup',
        ),
      );
    };

    const timer = setTimeout(() => {
      const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : '';
      fail(
        new OracleServiceError(
          'SERVICE_READY_TIMEOUT',
          service.name,
          `did not report ready within ${timeoutMs}ms${detail}`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', onStdout);
    child.once('error', onError);
    child.once('close', onClose);
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();
    if (exited) onClose(child.exitCode, child.signalCode);
  });

  return {
    name: service.name,
    ready,
    isAlive: () => !closed && !exited && child.exitCode === null && child.signalCode === null,
    close,
  };
}

export function createOracleServiceSession(
  services: readonly OracleService[],
): OracleServiceSession {
  const running = new Map<string, StartedService>();
  const sessionAbort = new AbortController();
  let closed = false;
  let chain: Promise<void> = Promise.resolve();

  const serialize = async <T>(fn: () => Promise<T>): Promise<T> => {
    let release!: () => void;
    const prev = chain;
    chain = new Promise<void>(resolveLock => {
      release = resolveLock;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  return {
    acquire(options): Promise<OracleServiceLease> {
      return serialize(async () => {
        if (closed) throw new Error('Oracle service session is closed');
        const needed = selectServicesForFilter(services, options.oracleFilter);
        if (needed.length === 0) return { env: {}, ports: [] };

        const toStart: OracleService[] = [];
        for (const service of needed) {
          const existing = running.get(service.name);
          if (existing && existing.isAlive()) continue;
          if (existing) {
            running.delete(service.name);
            await existing.close();
          }
          toStart.push(service);
        }

        if (toStart.length > 0) {
          const startSignal = AbortSignal.any([options.signal, sessionAbort.signal]);
          const settled = await Promise.allSettled(
            toStart.map(service => startOneService(service, { ...options, signal: startSignal })),
          );
          let firstError: unknown;
          const newlyStarted: StartedService[] = [];
          for (const result of settled) {
            if (result.status === 'fulfilled') {
              newlyStarted.push(result.value);
            } else if (firstError === undefined) {
              firstError = result.reason;
            }
          }
          if (closed || firstError !== undefined) {
            await Promise.allSettled(newlyStarted.map(item => item.close()));
            if (closed) throw new Error('Oracle service session is closed');
            throw firstError;
          }
          for (const item of newlyStarted) running.set(item.name, item);
        }

        const active = needed.map(service => running.get(service.name)!);
        return mergeServiceReadiness(active);
      });
    },
    close(): Promise<void> {
      if (!closed) {
        closed = true;
        sessionAbort.abort(new Error('Oracle service session closed'));
      }
      return serialize(async () => {
        const items = [...running.values()];
        running.clear();
        await Promise.allSettled(items.map(item => item.close()));
      });
    },
  };
}

export async function startOracleServices(
  services: readonly OracleService[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly signal: AbortSignal;
  },
): Promise<OracleServiceCluster> {
  if (services.length === 0) {
    return { env: {}, ports: [], close: async () => undefined };
  }

  const settled = await Promise.allSettled(
    services.map(service => startOneService(service, options)),
  );
  const started: StartedService[] = [];
  let firstError: unknown;
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      started.push(result.value);
    } else if (firstError === undefined) {
      firstError = result.reason;
    }
  }

  const closeAll = async (): Promise<void> => {
    await Promise.allSettled(started.map(service => service.close()));
  };

  if (firstError !== undefined) {
    await closeAll();
    throw firstError;
  }

  try {
    const merged = mergeServiceReadiness(started);
    let closed = false;
    return {
      env: merged.env,
      ports: merged.ports,
      async close() {
        if (closed) return;
        closed = true;
        await closeAll();
      },
    };
  } catch (error) {
    await closeAll();
    throw error;
  }
}
