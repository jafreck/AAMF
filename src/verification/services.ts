import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { trackProcess } from '@cadre-dev/framework/sandbox';
import { z } from 'zod';
import type { OracleConfinement, OracleNetwork, OracleService } from '../config.ts';
import { errorCode } from '../platform.ts';

const DEFAULT_READY_TIMEOUT_MS = 120_000;
const SHUTDOWN_GRACE_MS = 5_000;
const SIGKILL_REAP_MS = 1_000;
const MAX_STDERR_TAIL = 4096;
const MAX_STDOUT_LINE_BYTES = 1024 * 1024;

const RESERVED_SERVICE_ENV_KEYS = new Set([
  'BASH_ENV',
  'CI',
  'ENV',
  'GIT_SSH_COMMAND',
  'HOME',
  'JAVA_TOOL_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'PATH',
  'PYTHONPATH',
  'RAA_INPUT_PATH',
  'RAA_ORACLE_FILTER',
  'RAA_ORACLE_LOG_DIR',
  'RAA_ORACLE_SOCKET_DIR',
  'RAA_SCOPE',
  'RAA_SOURCE_PATH',
  'RAA_TARGET_PATH',
  'RAA_UNIT_ID',
  'RAA_UNIT_PACKAGE',
  'RAA_UNIT_PATH',
  'RUSTFLAGS',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
]);

const SAFE_HOST_SERVICE_ENV_KEYS = new Set([
  'APPDATA',
  'COMSPEC',
  'DOCKER_CERT_PATH',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_HOST',
  'DOCKER_TLS_VERIFY',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'JAVA_HOME',
  'LANG',
  'LOCALAPPDATA',
  'LOGNAME',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'PATH',
  'PATHEXT',
  'PROGRAMDATA',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'USERPROFILE',
  'WINDIR',
]);

export function sanitizeServiceHostEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SAFE_HOST_SERVICE_ENV_KEYS.has(upper) || upper.startsWith('LC_') || upper.startsWith('XDG_')) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function isReservedServiceEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return RESERVED_SERVICE_ENV_KEYS.has(upper)
    || upper.startsWith('RAA_ORACLE_')
    || upper.startsWith('RAA_UNIT_')
    || upper.startsWith('LD_')
    || upper.startsWith('DYLD_');
}

const serviceEnvKeySchema = z
  .string()
  .regex(/^[A-Z_][A-Z_0-9]*$/i)
  .refine(key => !isReservedServiceEnvKey(key), 'Reserved environment variable cannot be set by an oracle service');

const serviceReadySchema = z.strictObject({
  ready: z.literal(true),
  env: z.record(serviceEnvKeySchema, z.string()).default({}),
  ports: z.array(z.int().min(1).max(65535)).default([]),
});

export type OracleServiceReady = z.infer<typeof serviceReadySchema>;

export type OracleServiceErrorCode =
  | 'SERVICE_STARTUP_FAILED'
  | 'SERVICE_CRASHED'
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
  readonly signal: AbortSignal;
  close(): Promise<void>;
}

function matchesOracleFilter(pattern: string, filter: string): boolean {
  if (pattern.endsWith('*')) {
    return filter.startsWith(pattern.slice(0, -1));
  }
  return filter === pattern;
}

export function selectOracleServices(
  services: readonly OracleService[],
  filter?: string,
): readonly OracleService[] {
  const normalized = filter?.trim();
  if (!normalized) return services;
  return services.filter(service => {
    if (!service.matchFilters?.length) return true;
    return service.matchFilters.some(pattern => matchesOracleFilter(pattern, normalized));
  });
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
  const seenLower = new Map<string, { readonly key: string; readonly value: string }>();
  const ports = new Set<number>();
  for (const entry of entries) {
    for (const [key, value] of Object.entries(entry.ready.env)) {
      if (isReservedServiceEnvKey(key)) {
        throw new OracleServiceError(
          'SERVICE_INVALID_READY',
          entry.name,
          `reserved environment variable ${key}`,
        );
      }
      const lower = key.toLowerCase();
      const existing = seenLower.get(lower);
      if (existing && (existing.key !== key || existing.value !== value)) {
        throw new OracleServiceError(
          'SERVICE_CONFLICTING_ENV',
          entry.name,
          `conflicting environment variable ${key}`,
        );
      }
      seenLower.set(lower, { key, value });
      env[key] = value;
    }
    for (const port of entry.ready.ports) {
      ports.add(port);
    }
  }
  return { env, ports: [...ports] };
}

interface StartedService {
  readonly name: string;
  readonly ready: OracleServiceReady;
  readonly onCrash: (handler: (error: Error) => void) => void;
  close(): Promise<void>;
}

function sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (process.platform !== 'win32' && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ESRCH') return;
      if (code !== 'EPERM') throw error;
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch (error) {
      if (errorCode(error) !== 'ESRCH') throw error;
    }
  }
}

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise<void>(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    void promise.then(finish);
  });
}

async function stopProcess(child: ChildProcess, exitPromise: Promise<void>): Promise<void> {
  const pid = child.pid;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (process.platform === 'win32') {
    if (alreadyExited) {
      await waitWithTimeout(exitPromise, SIGKILL_REAP_MS);
      return;
    }
    if (pid !== undefined && pid > 0) {
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], error => {
        if (error && child.exitCode === null && child.signalCode === null) {
          sendSignal(child, 'SIGKILL');
        }
      });
    } else {
      sendSignal(child, 'SIGKILL');
    }
  } else {
    sendSignal(child, 'SIGTERM');
  }

  let closed = false;
  const trackedExit = exitPromise.then(() => {
    closed = true;
  });
  await waitWithTimeout(trackedExit, SHUTDOWN_GRACE_MS);
  if (closed) return;

  sendSignal(child, 'SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
  await waitWithTimeout(trackedExit, SIGKILL_REAP_MS);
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
  let crashHandler: ((error: Error) => void) | undefined;
  let closing = false;
  let postReadyError: Error | undefined;
  const exitPromise = new Promise<void>(resolve => {
    const notifyCrash = (detail: string): void => {
      if (closing) return;
      const err = new OracleServiceError('SERVICE_CRASHED', service.name, detail);
      postReadyError ??= err;
      crashHandler?.(err);
    };
    child.once('close', (code, signal) => {
      exited = true;
      const status = signal ? `signal ${signal}` : `exit ${code ?? 1}`;
      notifyCrash(`exited unexpectedly (${status})`);
      resolve();
    });
    child.once('error', error => {
      exited = true;
      notifyCrash(error.message);
      resolve();
    });
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    closing = true;
    await stopProcess(child, exitPromise);
  };

  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stderrTail = '';
  const onStderr = (chunk: Buffer): void => {
    stderrTail = (stderrTail + stderrDecoder.write(chunk)).slice(-MAX_STDERR_TAIL);
  };
  child.stderr.on('data', onStderr);

  const timeoutMs = service.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const ready = await new Promise<OracleServiceReady>((resolveReady, rejectReady) => {
    let settled = false;
    let stdoutBuffer = '';
    let discardingLine = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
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
      child.on('error', () => undefined);
      child.stdout.resume();
      child.stderr.resume();
      resolveReady(payload);
    };

    const onStdout = (chunk: Buffer): void => {
      stdoutBuffer += stdoutDecoder.write(chunk);
      for (;;) {
        const newlineIndex = stdoutBuffer.indexOf('\n');
        if (newlineIndex < 0) {
          if (stdoutBuffer.length > MAX_STDOUT_LINE_BYTES) {
            stdoutBuffer = '';
            discardingLine = true;
          }
          break;
        }
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (discardingLine) {
          discardingLine = false;
          continue;
        }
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
      stderrTail = (stderrTail + stderrDecoder.end()).slice(-MAX_STDERR_TAIL);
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
    onCrash(handler) {
      crashHandler = handler;
      if (postReadyError) handler(postReadyError);
    },
    close,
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
    return { env: {}, ports: [], signal: new AbortController().signal, close: async () => undefined };
  }

  const startupAbort = new AbortController();
  const onParentAbort = (): void => startupAbort.abort(options.signal.reason);
  if (options.signal.aborted) {
    startupAbort.abort(options.signal.reason);
  } else {
    options.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const started: StartedService[] = [];
  let firstError: unknown;
  try {
    const settled = await Promise.allSettled(
      services.map(service =>
        startOneService(service, { ...options, signal: startupAbort.signal }).catch(error => {
          if (firstError === undefined) firstError = error;
          startupAbort.abort(error);
          throw error;
        }),
      ),
    );
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        started.push(result.value);
      } else if (firstError === undefined) {
        firstError = result.reason;
      }
    }
  } finally {
    options.signal.removeEventListener('abort', onParentAbort);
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
    const clusterAbort = new AbortController();
    let closed = false;
    for (const service of started) {
      service.onCrash(error => {
        if (!closed && !clusterAbort.signal.aborted) {
          clusterAbort.abort(error);
        }
      });
    }
    return {
      env: merged.env,
      ports: merged.ports,
      signal: clusterAbort.signal,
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

export async function withOracleServices<T>(
  services: readonly OracleService[] | undefined,
  options: {
    readonly filter?: string;
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly signal: AbortSignal;
    readonly confinement?: OracleConfinement;
    readonly network?: OracleNetwork;
    readonly onCrash?: () => void;
  },
  fn: (cluster: OracleServiceCluster | undefined) => Promise<T>,
): Promise<T> {
  const selected = selectOracleServices(services ?? [], options.filter);
  if (!selected.length) return fn(undefined);
  if (options.confinement !== 'none' && options.network !== 'loopback') {
    throw new Error('Oracle services require network: loopback when confined');
  }
  const cluster = await startOracleServices(selected, {
    cwd: options.cwd,
    env: sanitizeServiceHostEnv(process.env, options.env),
    signal: options.signal,
  });
  try {
    const result = await fn(cluster);
    if (cluster.signal.aborted && !options.signal.aborted) {
      options.onCrash?.();
      cluster.signal.throwIfAborted();
    }
    return result;
  } catch (error) {
    if (cluster.signal.aborted && !options.signal.aborted) {
      options.onCrash?.();
    }
    throw error;
  } finally {
    await cluster.close();
  }
}
