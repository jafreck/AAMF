import { type ChildProcess, type StdioOptions, spawn, spawnSync } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HandleResponseSchema,
  MasterWorkersResponseSchema,
  ShufflesResponseSchema,
  type MasterWorkersResponse,
  type WorkerData,
  parseApiJson,
} from '../client/openapi.ts';
import { MismatchError, SetupError, httpRequest } from '../client/session.ts';
import { sha256 } from '../wire/batch.ts';
import { STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import type { PartitionLocationInit } from '../wire/transport.ts';
import { buildPropertiesText, tailLog, waitFor } from './assert.ts';
import type { HdfsBackend } from './hdfs-container.ts';
import { type InheritedListeners, allocateFreePort, stripInheritedListenerEnv } from './listeners.ts';
import type { MockMastersHandle } from './mock-master.ts';
import type { MockS3Handle } from './mock-s3.ts';
import type { S3Backend } from './s3-container.ts';

export const PINNED_COMMIT = '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23';

export const JVM_FLAGS: readonly string[] = Object.freeze([
  '-Xmx2g',
  '--add-opens=java.base/java.nio=ALL-UNNAMED',
  '--add-opens=java.base/java.lang=ALL-UNNAMED',
  '--add-opens=java.base/java.util=ALL-UNNAMED',
  '--add-exports=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-exports=java.base/sun.nio.ch=ALL-UNNAMED',
  '--add-opens=java.base/sun.nio.ch=ALL-UNNAMED',
]);

export type SubjectKind = 'rust' | 'jvm';
export type WorkerPortRole = 'rpc' | 'push' | 'fetch' | 'replicate' | 'http';

export interface WorkerPorts {
  rpc: number;
  push: number;
  fetch: number;
  replicate: number;
  http: number;
  internal?: number;
}

export interface ProcessExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface WorkerLaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdio: StdioOptions;
}

export type WorkerLauncher = (workerArgs: string[], env: NodeJS.ProcessEnv, fds: number[]) => WorkerLaunchSpec;

export interface OracleContext {
  subjectKind: SubjectKind;
  target: string;
  binary: string;
  listeners?: InheritedListeners;
  masters?: MockMastersHandle;
  mockS3?: MockS3Handle | null;
  hdfs?: HdfsBackend;
  s3?: S3Backend;
  source?: string;
  classpath?: string;
  timeoutMs: number;
  workerLauncher?: WorkerLauncher;
}

export interface ManagedProcess {
  label: string;
  child: ChildProcess;
  output: string;
  exited: boolean;
  exit: ProcessExitInfo | null;
  error: Error | null;
  exitPromise: Promise<ProcessExitInfo>;
}

export interface WorkerNode extends ManagedProcess {
  id: string;
  kind: SubjectKind;
  prefix: string;
  ports: WorkerPorts;
  storage: string;
  recovery: string;
  confPath: string;
  mountPoint: string | null;
}

export interface LiveMasterNode extends ManagedProcess {
  ports: { rpc: number; http: number; internal?: number };
  getWorkers(): Promise<MasterWorkersResponse>;
  getShuffles(): Promise<string[]>;
  sendWorkerEvent(eventType: string, workers: WorkerNode[]): Promise<void>;
}

export interface StartWorkerOptions {
  id?: string;
  kind?: SubjectKind;
  prefix?: string;
  master?: LiveMasterNode;
  masterListeners?: string[];
  internalMasterListeners?: string[];
  includeInternal?: boolean;
  extraProps?: Record<string, string>;
  storageDir?: string;
  recoveryDir?: string;
  ports?: WorkerPorts;
  waitForRegister?: boolean;
  masterId?: string | null;
  cliArgs?: (context: { confPath: string; ports: WorkerPorts }) => string[];
}

export interface ClusterHarness extends AsyncDisposable {
  readonly workers: WorkerNode[];
  ensureWorkDir(): Promise<string>;
  startMaster(options?: { extraProps?: Record<string, string>; internalPort?: boolean }): Promise<LiveMasterNode>;
  startWorker(options?: StartWorkerOptions): Promise<WorkerNode>;
  cleanup(): Promise<void>;
}

const WORKER_ROLES: readonly WorkerPortRole[] = ['rpc', 'push', 'fetch', 'replicate', 'http'];
const MAX_CAPTURED_LOG_BYTES = 32768;

export function verifyPinnedCelebornSource(source: string): void {
  const rev = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (rev.status !== 0 || rev.stdout.trim() !== PINNED_COMMIT) {
    throw new SetupError(`Celeborn source at ${source} must be at pinned commit ${PINNED_COMMIT} (found ${rev.stdout.trim()})`);
  }
  const status = spawnSync('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' });
  if (status.status !== 0 || status.stdout.trim() !== '') {
    throw new SetupError(`Celeborn source at ${source} has tracked modifications`);
  }
  const oracleProto = join(dirname(fileURLToPath(import.meta.url)), '..', 'TransportMessages.proto');
  const sourceProto = join(source, 'common/src/main/proto/TransportMessages.proto');
  if (sha256(readFileSync(oracleProto)) !== sha256(readFileSync(sourceProto))) {
    throw new SetupError(`Oracle TransportMessages.proto drifted from pinned Celeborn source at ${sourceProto}`);
  }
}

export function buildCelebornJvmClasspath(source: string, skipBuild: boolean | undefined): string {
  if (!skipBuild) {
    const build = spawnSync(
      'mvn',
      [
        '-q',
        '-DskipTests',
        '-Paws,aliyun',
        '-pl',
        'worker,master,client,multipart-uploader/multipart-uploader-s3,multipart-uploader/multipart-uploader-oss',
        '-am',
        'install',
      ],
      { cwd: source, stdio: 'inherit' },
    );
    if (build.status !== 0) throw new SetupError('Maven build of pinned Celeborn 0.7.0 failed');
    const clientDeps = spawnSync(
      'mvn',
      ['-q', '-pl', 'client', 'dependency:copy-dependencies', '-DincludeScope=runtime', '-DoutputDirectory=target/jars'],
      { cwd: source, stdio: 'inherit' },
    );
    if (clientDeps.status !== 0) throw new SetupError('Maven copy-dependencies for Celeborn 0.7.0 client failed');
  }
  return [
    join(source, 'worker/target/classes'),
    join(source, 'master/target/classes'),
    join(source, 'client/target/classes'),
    join(source, 'common/target/classes'),
    join(source, 'service/target/classes'),
    join(source, 'spi/target/classes'),
    join(source, 'multipart-uploader/multipart-uploader-s3/target/classes'),
    join(source, 'multipart-uploader/multipart-uploader-oss/target/classes'),
    join(source, 'worker/target/scala-2.12/jars/*'),
    join(source, 'client/target/jars/*'),
  ].join(':');
}

export async function resolveCandidateBinary(
  target: string,
  override: string | undefined,
  profile: 'debug' | 'release' = 'debug',
): Promise<string> {
  const candidates: string[] = [];
  if (override) candidates.push(resolve(override));
  for (const envName of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
    const dir = process.env[envName];
    if (!dir) continue;
    candidates.push(resolve(dir, profile, 'celeborn-worker'));
    candidates.push(resolve(target, dir, profile, 'celeborn-worker'));
  }
  candidates.push(join(target, 'target', profile, 'celeborn-worker'));
  candidates.push(join(target, profile, 'celeborn-worker'));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new SetupError(`Missing Celeborn Worker executable (${profile}); tried: ${candidates.join(', ')}`);
}

export function createJvmWorkerLauncher(classpath: string, extraEnv: NodeJS.ProcessEnv = {}): WorkerLauncher {
  return (workerArgs, env) => ({
    command: 'java',
    args: [...JVM_FLAGS, '-cp', classpath, 'org.apache.celeborn.service.deploy.worker.Worker', ...workerArgs],
    env: { ...stripInheritedListenerEnv(env), CELEBORN_LOCAL_HOSTNAME: '127.0.0.1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function createDirectBinaryLauncher(binary: string, extraEnv: NodeJS.ProcessEnv = {}): WorkerLauncher {
  return (workerArgs, env) => ({
    command: binary,
    args: workerArgs,
    env: { ...stripInheritedListenerEnv(env), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function waitForExitOrTimeout(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>(resolveWait => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolveWait(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolveWait(true);
    };
    child.once('exit', onExit);
  });
}

export async function stopProcessGroup(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
  }
  if (await waitForExitOrTimeout(child, 1200)) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      return;
    }
  }
  await waitForExitOrTimeout(child, 1200);
}

export function sendSignal(proc: ManagedProcess, signal: NodeJS.Signals): void {
  if (!proc.child.pid) throw new SetupError(`${proc.label} is not running`);
  try {
    process.kill(-proc.child.pid, signal);
  } catch {
    proc.child.kill(signal);
  }
}

function attachManagedProcess<T extends object>(
  label: string,
  spec: WorkerLaunchSpec,
  cwd: string,
  extra: T,
): ManagedProcess & T {
  const child = spawn(spec.command, spec.args, {
    cwd,
    env: spec.env,
    detached: true,
    stdio: spec.stdio,
  });
  let resolveExit!: (exit: ProcessExitInfo) => void;
  const exitPromise = new Promise<ProcessExitInfo>(r => {
    resolveExit = r;
  });
  const managed: ManagedProcess & T = Object.assign(
    {
      label,
      child,
      output: '',
      exited: false,
      exit: null,
      error: null,
      exitPromise,
    } satisfies ManagedProcess,
    extra,
  );
  child.once('exit', (code, signal) => {
    managed.exited = true;
    managed.exit = { code, signal };
    resolveExit(managed.exit);
  });
  child.once('error', error => {
    managed.error = error;
    managed.exited = true;
  });
  const collect = (chunk: Uint8Array | string): void => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    managed.output = `${managed.output}${text}`.slice(-MAX_CAPTURED_LOG_BYTES);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  return managed;
}

export function assertProcessAlive(proc: ManagedProcess): void {
  if (proc.error) throw new SetupError(`${proc.label} failed to spawn: ${proc.error.message}`);
  if (proc.exited) {
    throw new MismatchError(
      `${proc.label} exited prematurely (code=${proc.exit?.code}, signal=${proc.exit?.signal})\n${tailLog(proc.output)}`,
    );
  }
}

export function assertNoMasterValidationErrors(ctx: OracleContext): void {
  const errors = ctx.masters?.validationErrors() ?? [];
  if (errors.length > 0) {
    throw new MismatchError(`Mock master protocol validation errors:\n  - ${errors.join('\n  - ')}`);
  }
}

export function matchWorkerEntry(entry: WorkerData | undefined, worker: WorkerNode): boolean {
  return Boolean(entry && entry.rpcPort === worker.ports.rpc && entry.pushPort === worker.ports.push);
}

export function makePartitionLocation(
  worker: WorkerNode,
  options: {
    id?: number;
    epoch?: number;
    mode?: number;
    peer?: PartitionLocationInit;
    storageInfo?: PartitionLocationInit['storageInfo'] | null;
  } = {},
): PartitionLocationInit {
  const storageInfo =
    options.storageInfo !== undefined
      ? options.storageInfo
      : worker.mountPoint
        ? { type: STORAGE_TYPE.HDD, mountPoint: worker.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK }
        : null;
  return {
    mode: options.mode ?? 0,
    id: options.id ?? 0,
    epoch: options.epoch ?? 0,
    host: '127.0.0.1',
    rpcPort: worker.ports.rpc,
    pushPort: worker.ports.push,
    fetchPort: worker.ports.fetch,
    replicatePort: worker.ports.replicate,
    ...(options.peer ? { peer: options.peer } : {}),
    ...(storageInfo ? { storageInfo } : {}),
  };
}

export function createClusterHarness(ctx: OracleContext): ClusterHarness {
  const processes: ManagedProcess[] = [];
  const workers: WorkerNode[] = [];
  let workDir: string | null = null;

  async function ensureWorkDir(): Promise<string> {
    if (!workDir) workDir = await mkdtemp(join(tmpdir(), 'celeborn-oracle-'));
    return workDir;
  }

  async function startMaster(
    { extraProps = {}, internalPort = false }: { extraProps?: Record<string, string>; internalPort?: boolean } = {},
  ): Promise<LiveMasterNode> {
    if (!ctx.source || !ctx.classpath) {
      throw new SetupError('Live JVM Master requires --source and compiled classpath');
    }
    const dir = await ensureWorkDir();
    const rpc = await allocateFreePort();
    const http = await allocateFreePort();
    const internal = internalPort ? await allocateFreePort() : 0;
    const confPath = join(dir, `master-${rpc}.conf`);
    const props: Record<string, string> = {
      'celeborn.master.host': '127.0.0.1',
      'celeborn.master.port': String(rpc),
      'celeborn.master.endpoints': `127.0.0.1:${rpc}`,
      'celeborn.master.http.host': '127.0.0.1',
      'celeborn.master.http.port': String(http),
      'celeborn.metrics.enabled': 'false',
      'celeborn.master.heartbeat.worker.timeout': '6000',
      'celeborn.master.heartbeat.application.timeout': '60000',
      'celeborn.port.maxRetry': '0',
      ...(internalPort
        ? {
            'celeborn.internal.port.enabled': 'true',
            'celeborn.master.internal.port': String(internal),
            'celeborn.master.internal.endpoints': `127.0.0.1:${internal}`,
          }
        : {}),
      ...extraProps,
    };
    await writeFile(confPath, buildPropertiesText(props), 'utf8');
    const master: LiveMasterNode = attachManagedProcess(
      'JVM Master',
      {
        command: 'java',
        args: [
          ...JVM_FLAGS,
          '-cp',
          ctx.classpath,
          'org.apache.celeborn.service.deploy.master.Master',
          '--host',
          '127.0.0.1',
          '--properties-file',
          confPath,
        ],
        env: { ...stripInheritedListenerEnv(process.env), CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
      ctx.source,
      {
        ports: { rpc, http, ...(internalPort ? { internal } : {}) },
        async getWorkers() {
          const res = await httpRequest(http, { path: '/api/v1/workers' }, Math.min(ctx.timeoutMs, 5000));
          return parseApiJson(res, MasterWorkersResponseSchema, 'Master GET /api/v1/workers');
        },
        async getShuffles() {
          const res = await httpRequest(http, { path: '/api/v1/shuffles' }, Math.min(ctx.timeoutMs, 5000));
          return parseApiJson(res, ShufflesResponseSchema, 'Master GET /api/v1/shuffles').shuffleIds;
        },
        async sendWorkerEvent(eventType: string, targetWorkers: WorkerNode[]) {
          const res = await httpRequest(
            http,
            {
              method: 'POST',
              path: '/api/v1/workers/events',
              body: JSON.stringify({
                eventType,
                workers: targetWorkers.map(w => ({
                  host: '127.0.0.1',
                  rpcPort: w.ports.rpc,
                  pushPort: w.ports.push,
                  fetchPort: w.ports.fetch,
                  replicatePort: w.ports.replicate,
                })),
              }),
              contentType: 'application/json',
            },
            Math.min(ctx.timeoutMs, 5000),
          );
          const parsed = parseApiJson(res, HandleResponseSchema, `Master POST /api/v1/workers/events (${eventType})`);
          if (!parsed.success) {
            throw new MismatchError(
              `Master POST /api/v1/workers/events (${eventType}) returned success=false: ${res.body}`,
            );
          }
        },
      },
    );
    processes.push(master);

    await waitFor(
      async () => {
        const res = await httpRequest(http, { path: '/api/v1/workers' }, 2000);
        return res.status === 200 && MasterWorkersResponseSchema.safeParse(res.json).success;
      },
      {
        timeoutMs: ctx.timeoutMs,
        intervalMs: 150,
        description: 'JVM Master HTTP /api/v1/workers readiness',
        checkAlive: () => assertProcessAlive(master),
        diagnostics: () => tailLog(master.output),
      },
    );
    return master;
  }

  async function startWorker({
    id = 'worker',
    kind = ctx.subjectKind,
    prefix = 'worker',
    master,
    masterListeners = ['master-rpc'],
    internalMasterListeners,
    includeInternal = false,
    extraProps = {},
    storageDir,
    recoveryDir,
    ports: fixedPorts,
    waitForRegister = true,
    masterId = 'master',
    cliArgs,
  }: StartWorkerOptions = {}): Promise<WorkerNode> {
    const dir = await ensureWorkDir();
    const storage = storageDir ?? join(dir, 'storage', `${id}-${Date.now()}`);
    const recovery = recoveryDir ?? join(dir, 'recovery', `${id}-${Date.now()}`);
    await mkdir(storage, { recursive: true });
    await mkdir(recovery, { recursive: true });

    let ports: WorkerPorts;
    let fds: number[] = [];
    let listenerEnv: NodeJS.ProcessEnv = stripInheritedListenerEnv(process.env);
    let masterEndpoints: string;
    let internalEndpoints: string;
    let primaryMasterPort: number;

    if (master) {
      ports = fixedPorts ?? {
        rpc: await allocateFreePort(),
        push: await allocateFreePort(),
        fetch: await allocateFreePort(),
        replicate: await allocateFreePort(),
        http: await allocateFreePort(),
        ...(includeInternal ? { internal: await allocateFreePort() } : {}),
      };
      masterEndpoints = `127.0.0.1:${master.ports.rpc}`;
      internalEndpoints = `127.0.0.1:${master.ports.internal ?? master.ports.rpc}`;
      primaryMasterPort = master.ports.rpc;
    } else {
      const listeners = ctx.listeners;
      if (!listeners) throw new SetupError('startWorker requires either a live master or inherited listeners');
      const roleNames = [...WORKER_ROLES.map(role => `${prefix}-${role}`), ...(includeInternal ? [`${prefix}-internal`] : [])];
      const listenerPortMap: Record<string, number> = {};
      fds = [];
      for (const name of roleNames) {
        const idx = listeners.names.indexOf(name);
        if (idx < 0) throw new SetupError(`Required listener ${name} not provided by harness`);
        listenerPortMap[name] = listeners.ports[name];
        fds.push(3 + idx);
      }
      ports = {
        rpc: listeners.ports[`${prefix}-rpc`],
        push: listeners.ports[`${prefix}-push`],
        fetch: listeners.ports[`${prefix}-fetch`],
        replicate: listeners.ports[`${prefix}-replicate`],
        http: listeners.ports[`${prefix}-http`],
        ...(includeInternal ? { internal: listeners.ports[`${prefix}-internal`] } : {}),
      };
      listenerEnv = {
        ...process.env,
        LISTEN_FDS: String(roleNames.length),
        LISTEN_FDNAMES: roleNames.join(':'),
        CADRE_LOOPBACK_PORTS: JSON.stringify(listenerPortMap),
      };
      masterEndpoints = masterListeners.map(name => `127.0.0.1:${listeners.ports[name]}`).join(',');
      internalEndpoints = (internalMasterListeners ?? masterListeners)
        .map(name => `127.0.0.1:${listeners.ports[name]}`)
        .join(',');
      primaryMasterPort = listeners.ports[masterListeners[0]];
    }

    const props: Record<string, string> = {
      'celeborn.master.endpoints': masterEndpoints,
      'celeborn.master.internal.endpoints': internalEndpoints,
      'celeborn.master.host': '127.0.0.1',
      'celeborn.master.port': String(primaryMasterPort),
      'celeborn.worker.rpc.port': String(ports.rpc),
      'celeborn.worker.push.port': String(ports.push),
      'celeborn.worker.fetch.port': String(ports.fetch),
      'celeborn.worker.replicate.port': String(ports.replicate),
      'celeborn.worker.http.port': String(ports.http),
      'celeborn.worker.http.host': '127.0.0.1',
      'celeborn.worker.storage.dirs': storage,
      'celeborn.worker.disk.monitor.enabled': 'false',
      'celeborn.metrics.enabled': 'false',
      'celeborn.port.maxRetry': '0',
      'celeborn.worker.register.timeout': '60s',
      'celeborn.worker.heartbeat.timeout': master ? '2000' : '3600000',
      'celeborn.internal.port.enabled': includeInternal ? 'true' : 'false',
      ...(includeInternal && ports.internal !== undefined ? { 'celeborn.worker.internal.port': String(ports.internal) } : {}),
      ...extraProps,
    };

    const confPath = join(dir, `${id}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.conf`);
    await writeFile(confPath, buildPropertiesText(props), 'utf8');

    const workerArgs = cliArgs ? cliArgs({ confPath, ports }) : ['--host', '127.0.0.1', '--properties-file', confPath];
    let spawnSpec: WorkerLaunchSpec;
    let cwd: string;
    if (master) {
      if (kind === 'jvm') {
        if (!ctx.source || !ctx.classpath) throw new SetupError(`${id} requires JVM source and classpath`);
        spawnSpec = createJvmWorkerLauncher(ctx.classpath)(workerArgs, listenerEnv, []);
        cwd = ctx.source;
      } else {
        spawnSpec = createDirectBinaryLauncher(ctx.binary)(workerArgs, listenerEnv, []);
        cwd = ctx.target;
      }
    } else if (ctx.workerLauncher) {
      spawnSpec = ctx.workerLauncher(workerArgs, listenerEnv, fds);
      cwd = ctx.target;
    } else {
      spawnSpec = {
        command: process.platform === 'win32' ? ctx.binary : '/bin/sh',
        args:
          process.platform === 'win32'
            ? workerArgs
            : ['-c', 'LISTEN_PID="$$" exec "$@"', 'sh', ctx.binary, ...workerArgs],
        env: listenerEnv,
        stdio: ['ignore', 'pipe', 'pipe', ...fds],
      };
      cwd = ctx.target;
    }

    const worker: WorkerNode = attachManagedProcess(id, spawnSpec, cwd, {
      id,
      kind,
      prefix,
      ports,
      storage,
      recovery,
      confPath,
      mountPoint: null as string | null,
    });
    processes.push(worker);
    workers.push(worker);

    if (waitForRegister) {
      if (master) {
        await waitFor(
          async () => {
            const res = await httpRequest(ports.http, { path: '/isRegistered' }, 2000);
            return res.status === 200 && res.body.toLowerCase().includes('true');
          },
          {
            timeoutMs: ctx.timeoutMs,
            intervalMs: 150,
            description: `${id} /isRegistered=true`,
            checkAlive: () => {
              assertProcessAlive(master);
              assertProcessAlive(worker);
            },
            diagnostics: () => `--- ${id} ---\n${tailLog(worker.output)}\n--- Master ---\n${tailLog(master.output)}`,
          },
        );
        await waitFor(
          async () => {
            const info = await master.getWorkers();
            return info.workers.some(entry => matchWorkerEntry(entry, worker));
          },
          {
            timeoutMs: ctx.timeoutMs,
            intervalMs: 150,
            description: `${id} appearing in Master /api/v1/workers`,
            checkAlive: () => {
              assertProcessAlive(master);
              assertProcessAlive(worker);
            },
            diagnostics: () => `--- ${id} ---\n${tailLog(worker.output)}`,
          },
        );
      } else {
        await waitFor(
          () => {
            assertNoMasterValidationErrors(ctx);
            const regs = masterId ? ctx.masters?.registrationsFor(masterId) : ctx.masters?.allRegistrations();
            const found = regs?.find(reg => reg.rpcPort === ports.rpc);
            if (found) {
              worker.mountPoint = found.disks[0]?.mountPoint || null;
              return true;
            }
            return false;
          },
          {
            timeoutMs: ctx.timeoutMs,
            intervalMs: 40,
            description: `${id} sending valid PbRegisterWorker`,
            checkAlive: () => assertProcessAlive(worker),
            diagnostics: () => tailLog(worker.output),
          },
        );
      }
    }

    return worker;
  }

  async function cleanup(): Promise<void> {
    await Promise.all(processes.map(proc => stopProcessGroup(proc.child)));
    processes.length = 0;
    workers.length = 0;
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
      workDir = null;
    }
  }

  return {
    workers,
    ensureWorkDir,
    startMaster,
    startWorker,
    cleanup,
    [Symbol.asyncDispose]: cleanup,
  };
}
