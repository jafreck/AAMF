import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import { MismatchError, SetupError } from './errors.ts';
import { type PgClientOptions, PgWireClient } from './pgwire.ts';
import type { ExecFn, PgEndpoint } from './types.ts';
import { allocateFreePort, asUtf8, delay } from './util.ts';

export interface ManagedServerOptions {
  role: 'reference' | 'candidate';
  postgresBin: string;
  initdbBin: string;
  pgdata: string;
  exec: ExecFn;
  password?: string;
  socketDir?: string;
  readySsl?: boolean;
  readyTlsOptions?: ConnectionOptions;
  extraArgs?: readonly string[];
  extraEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function waitForExitOrTimeout(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolveExit => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolveExit(true);
    };
    child.once('exit', onExit);
  });
}

async function stopFast(child: ChildProcess | null): Promise<void> {
  if (!child?.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGINT');
  } catch {
    try {
      child.kill('SIGINT');
    } catch {
      return;
    }
  }
  if (await waitForExitOrTimeout(child, 20_000)) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      return;
    }
  }
  await waitForExitOrTimeout(child, 5000);
}

export class ManagedPgServer {
  readonly role: 'reference' | 'candidate';
  readonly postgresBin: string;
  readonly initdbBin: string;
  readonly pgdata: string;
  private readonly exec: ExecFn;
  private readonly password: string;
  private readonly socketDir: string | null;
  private readonly readySsl: boolean;
  private readonly readyTlsOptions: ConnectionOptions;
  private readonly extraArgs: readonly string[];
  private readonly extraEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private port = 0;
  private child: ChildProcess | null = null;
  private output = '';
  private exited = false;
  private exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null = null;

  constructor(options: ManagedServerOptions) {
    this.role = options.role;
    this.postgresBin = options.postgresBin;
    this.initdbBin = options.initdbBin;
    this.pgdata = options.pgdata;
    this.exec = options.exec;
    this.password = options.password ?? '';
    this.socketDir = options.socketDir ?? null;
    this.readySsl = options.readySsl ?? false;
    this.readyTlsOptions = options.readyTlsOptions ?? {};
    this.extraArgs = options.extraArgs ?? [];
    this.extraEnv = options.extraEnv ?? {};
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  initCluster(
    initArgs: readonly string[] = [
      '--username=postgres',
      '--auth=trust',
      '--encoding=UTF8',
      '--locale=C',
      '--data-checksums',
    ],
  ): void {
    const result = this.exec(this.initdbBin, ['-D', this.pgdata, ...initArgs], {
      env: { ...process.env, ...this.extraEnv },
      timeoutMs: Math.max(this.timeoutMs, 60_000),
      isSetup: this.role === 'reference',
    });
    if (result.status !== 0) {
      const detail = `${asUtf8(result.stderr)} ${asUtf8(result.stdout)}`.trim();
      const msg = `${this.role} initdb failed (exit ${result.status}): ${detail}`;
      if (this.role === 'candidate') throw new MismatchError(msg, { phaseId: 'initdb' });
      throw new SetupError(msg);
    }
  }

  endpoint(): PgEndpoint {
    return {
      host: '127.0.0.1',
      port: this.port,
      ...(this.socketDir ? { socketPath: join(this.socketDir, `.s.PGSQL.${this.port}`) } : {}),
    };
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  async start(): Promise<void> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      this.port = await allocateFreePort();
      const args = [
        '-D', this.pgdata,
        '-h', '127.0.0.1',
        '-p', String(this.port),
        '-c', 'listen_addresses=127.0.0.1',
        ...(this.socketDir ? ['-k', this.socketDir] : ['-c', 'unix_socket_directories=']),
        '-c', 'fsync=on',
        '-c', 'synchronous_commit=on',
        '-c', 'log_min_messages=warning',
        ...this.extraArgs,
      ];
      this.exited = false;
      this.exit = null;
      this.output = '';
      this.child = spawn(this.postgresBin, args, {
        env: { ...process.env, ...this.extraEnv },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.exitPromise = new Promise(resolveExit => {
        this.child!.once('exit', (code, signal) => {
          this.exited = true;
          this.exit = { code, signal };
          resolveExit(this.exit);
        });
      });
      const collect = (chunk: Buffer): void => {
        this.output = `${this.output}${chunk.toString('utf8')}`.slice(-65536);
      };
      this.child.stdout?.on('data', collect);
      this.child.stderr?.on('data', collect);
      try {
        await this.waitUntilReady();
        return;
      } catch (error) {
        const isPortConflict =
          this.exited && /(?:address already in use|could not bind|eaddrinuse)/i.test(this.output);
        if (isPortConflict && attempt < maxAttempts) {
          this.child = null;
          continue;
        }
        throw error;
      }
    }
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      if (this.exited) {
        const msg = `${this.role} postgres exited during startup (${JSON.stringify(this.exit)})\n${this.output}`;
        if (this.role === 'candidate') throw new MismatchError(msg, { phaseId: 'startup' });
        throw new SetupError(msg);
      }
      const client = new PgWireClient({
        host: '127.0.0.1',
        port: this.port,
        password: this.password,
        ssl: this.readySsl,
        tlsOptions: this.readyTlsOptions,
        timeoutMs: 1500,
      });
      try {
        await client.connect();
        const res = await client.query('SELECT 1');
        client.close();
        if (res.ok) return;
      } catch {
        client.close();
      }
      await delay(40);
    }
    const msg = `${this.role} postgres did not become ready within ${this.timeoutMs}ms\n${this.output}`;
    if (this.role === 'candidate') throw new MismatchError(msg, { phaseId: 'startup' });
    throw new SetupError(msg);
  }

  async openClient(
    options: Omit<PgClientOptions, 'host' | 'port'> & {
      startupParams?: Record<string, string>;
      useUnixSocket?: boolean;
    } = {},
  ): Promise<PgWireClient> {
    const ep = this.endpoint();
    const client = new PgWireClient({
      host: ep.host,
      port: ep.port,
      socketPath: options.useUnixSocket ? ep.socketPath : options.socketPath,
      user: options.user ?? 'postgres',
      database: options.database ?? 'postgres',
      password: options.password ?? this.password,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      ssl: options.ssl ?? false,
      channelBinding: options.channelBinding,
      tlsOptions: options.tlsOptions ?? {},
    });
    await client.connect(options.startupParams ?? {});
    return client;
  }

  async killHard(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.child?.pid || !this.exitPromise) {
      throw new SetupError(`${this.role} server is not running`);
    }
    try {
      process.kill(-this.child.pid, 'SIGKILL');
    } catch {
      this.child.kill('SIGKILL');
    }
    return this.exitPromise;
  }

  async stop(): Promise<void> {
    await stopFast(this.child);
    this.child = null;
  }
}
