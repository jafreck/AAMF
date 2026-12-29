import { type ChildProcess, type StdioOptions, spawn, spawnSync } from 'node:child_process';
import { type WriteStream, constants, createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MismatchError, SetupError, httpRequest, parseMasterApi, validateMasterApi } from '../client/session.ts';
import type { MasterSchemas } from '../generated/openapi.d.mts';
import { sha256 } from '../wire/batch.ts';
import { STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import type { PartitionLocationInit } from '../wire/transport.ts';
import { buildPropertiesText, tailLog, waitFor } from './assert.ts';
import type { HdfsBackend } from './hdfs-container.ts';
import { allocateFreePort, releasePorts } from './listeners.ts';
import type { S3Backend } from './s3-container.ts';

export const PINNED_COMMIT = '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23';

export const JVM_FLAGS: readonly string[] = Object.freeze([
  '-Xmx2g',
  '-Djava.net.preferIPv4Stack=true',
  '--add-opens=java.base/java.nio=ALL-UNNAMED',
  '--add-opens=java.base/java.lang=ALL-UNNAMED',
  '--add-opens=java.base/java.util=ALL-UNNAMED',
  '--add-exports=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-exports=java.base/sun.nio.ch=ALL-UNNAMED',
  '--add-opens=java.base/sun.nio.ch=ALL-UNNAMED',
]);

export type SubjectKind = 'rust' | 'jvm';
export type ClientKind = 'jvm' | 'wire';
export type ClientMode = 'both' | 'jvm' | 'wire';
export const VALID_CLIENT_MODES: readonly ClientMode[] = ['jvm', 'wire', 'both'];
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

export type WorkerLauncher = (workerArgs: string[], env: NodeJS.ProcessEnv) => WorkerLaunchSpec;

export interface ProcessLogSnapshot {
  label: string;
  output: string;
}

export interface OracleContext {
  subjectKind: SubjectKind;
  target: string;
  binary: string;
  master?: LiveMasterNode;
  hdfs?: HdfsBackend;
  s3?: S3Backend;
  source?: string;
  classpath?: string;
  clientKind?: ClientKind;
  timeoutMs: number;
  workerLauncher?: WorkerLauncher;
  scenarioLogDir?: string;
  recordProcessLogs?: (logs: readonly ProcessLogSnapshot[]) => void;
}

export interface ManagedProcess {
  label: string;
  child: ChildProcess;
  output: string;
  logFile?: string;
  logStream?: WriteStream;
  exited: boolean;
  exit: ProcessExitInfo | null;
  error: Error | null;
  exitPromise: Promise<ProcessExitInfo>;
  closePromise: Promise<void>;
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

export interface MasterPorts {
  rpc: number;
  http: number;
  internal?: number;
  ratis?: number;
}

export interface LiveMasterNode extends ManagedProcess {
  nodeId?: string;
  ports: MasterPorts;
  getWorkers(): Promise<MasterSchemas['WorkersResponse']>;
  getShuffles(): Promise<string[]>;
  getGroupInfo(): Promise<MasterSchemas['MasterInfoResponse']>;
  sendWorkerEvent(eventType: string, workers: WorkerNode[]): Promise<void>;
}

export interface StartMasterOptions {
  nodeId?: string;
  extraProps?: Record<string, string>;
  extraEnv?: NodeJS.ProcessEnv;
  internalPort?: boolean;
  ports?: MasterPorts;
  waitForReady?: boolean;
}

export interface StartWorkerOptions {
  id?: string;
  kind?: SubjectKind;
  prefix?: string;
  master?: LiveMasterNode;
  masters?: readonly LiveMasterNode[];
  includeInternal?: boolean;
  extraProps?: Record<string, string>;
  extraEnv?: NodeJS.ProcessEnv;
  extraJvmArgs?: readonly string[];
  storageDir?: string;
  recoveryDir?: string;
  ports?: WorkerPorts;
  waitForRegister?: boolean;
  cliArgs?: (context: { confPath: string; ports: WorkerPorts }) => string[];
}

export interface ClusterHarness extends AsyncDisposable {
  readonly workers: WorkerNode[];
  ensureWorkDir(): Promise<string>;
  startMaster(options?: StartMasterOptions): Promise<LiveMasterNode>;
  startHaMasterCluster(options?: { nodeCount?: number; extraProps?: Record<string, string> }): Promise<LiveMasterNode[]>;
  startWorker(options?: StartWorkerOptions): Promise<WorkerNode>;
  cleanup(): Promise<void>;
}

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
  const oracleDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  for (const [oracleRel, sourceRel] of [
    ['TransportMessages.proto', 'common/src/main/proto/TransportMessages.proto'],
    ['worker_rest_v1.yaml', 'openapi/openapi-client/src/main/openapi3/worker_rest_v1.yaml'],
    ['master_rest_v1.yaml', 'openapi/openapi-client/src/main/openapi3/master_rest_v1.yaml'],
  ] as const) {
    const oracleSpec = join(oracleDir, oracleRel);
    const sourceSpec = join(source, sourceRel);
    if (sha256(readFileSync(oracleSpec)) !== sha256(readFileSync(sourceSpec))) {
      throw new SetupError(`Oracle ${oracleRel} drifted from pinned Celeborn source at ${sourceSpec}`);
    }
  }
}

export function buildCelebornJvmClasspath(source: string, skipBuild: boolean | undefined): string {
  const requiredOutputs = [
    join(source, 'worker/target/classes'),
    join(source, 'master/target/classes'),
    join(source, 'client/target/classes'),
    join(source, 'common/target/classes'),
    join(source, 'worker/target/scala-2.12/jars'),
    join(source, 'master/target/scala-2.12/jars'),
    join(source, 'client/target/jars'),
  ];
  const alreadyBuilt = requiredOutputs.every(path => existsSync(path));
  if (!skipBuild && !alreadyBuilt) {
    const build = spawnSync(
      'mvn',
      [
        '-q',
        '-DskipTests',
        '-Paws',
        '-pl',
        'worker,master,client,multipart-uploader/multipart-uploader-s3',
        '-am',
        'package',
        'dependency:copy-dependencies',
        '-DincludeScope=runtime',
        '-DoutputDirectory=target/jars',
      ],
      { cwd: source, stdio: 'inherit' },
    );
    if (build.status !== 0) throw new SetupError('Maven build of pinned Celeborn 0.7.0 failed');
  }
  return [
    join(source, 'worker/target/classes'),
    join(source, 'master/target/classes'),
    join(source, 'client/target/classes'),
    join(source, 'common/target/classes'),
    join(source, 'service/target/classes'),
    join(source, 'spi/target/classes'),
    join(source, 'multipart-uploader/multipart-uploader-s3/target/classes'),
    join(source, 'worker/target/scala-2.12/jars/*'),
    join(source, 'master/target/scala-2.12/jars/*'),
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

export function createJvmWorkerLauncher(
  classpath: string,
  extraEnv: NodeJS.ProcessEnv = {},
  extraJvmArgs: readonly string[] = [],
): WorkerLauncher {
  return (workerArgs, env) => ({
    command: 'java',
    args: [...JVM_FLAGS, ...extraJvmArgs, '-cp', classpath, 'org.apache.celeborn.service.deploy.worker.Worker', ...workerArgs],
    env: { ...env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function createDirectBinaryLauncher(binary: string, extraEnv: NodeJS.ProcessEnv = {}): WorkerLauncher {
  return (workerArgs, env) => ({
    command: binary,
    args: workerArgs,
    env: { ...env, ...extraEnv },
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

function sanitizeLogLabel(label: string): string {
  return label.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'process';
}

function attachManagedProcess<T extends object>(
  label: string,
  spec: WorkerLaunchSpec,
  cwd: string,
  extra: T,
  logFile?: string,
): ManagedProcess & T {
  let logStream: WriteStream | undefined;
  if (logFile) {
    mkdirSync(dirname(logFile), { recursive: true });
    logStream = createWriteStream(logFile, { flags: 'a' });
    logStream.on('error', () => undefined);
  }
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
  let resolveClose!: () => void;
  const closePromise = new Promise<void>(r => {
    resolveClose = r;
  });
  const managed: ManagedProcess & T = Object.assign(
    {
      label,
      child,
      output: '',
      logFile,
      logStream,
      exited: false,
      exit: null,
      error: null,
      exitPromise,
      closePromise,
    } satisfies ManagedProcess,
    extra,
  );
  child.once('exit', (code, signal) => {
    managed.exited = true;
    managed.exit = { code, signal };
    resolveExit(managed.exit);
  });
  child.once('close', () => {
    resolveClose();
  });
  child.once('error', error => {
    managed.error = error;
    managed.exited = true;
    resolveClose();
  });
  const collect = (chunk: Uint8Array | string): void => {
    if (logStream && !logStream.destroyed && !logStream.writableEnded) {
      logStream.write(chunk);
    }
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

export function matchWorkerEntry(entry: MasterSchemas['WorkerData'] | undefined, worker: WorkerNode): boolean {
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
  const ownedPorts: number[] = [];
  const logLabelCounts = new Map<string, number>();
  let workDir: string | null = null;

  function allocateLogFile(label: string): string | undefined {
    if (!ctx.scenarioLogDir) return undefined;
    const safe = sanitizeLogLabel(label);
    const seen = (logLabelCounts.get(safe) ?? 0) + 1;
    logLabelCounts.set(safe, seen);
    return join(ctx.scenarioLogDir, seen === 1 ? `${safe}.log` : `${safe}-${seen}.log`);
  }

  async function ensureWorkDir(): Promise<string> {
    if (!workDir) workDir = await mkdtemp(join(tmpdir(), 'celeborn-oracle-'));
    return workDir;
  }

  async function startMaster(
    { nodeId, extraProps = {}, extraEnv = {}, internalPort = false, ports: fixedPorts, waitForReady = true }: StartMasterOptions = {},
  ): Promise<LiveMasterNode> {
    if (!ctx.source || !ctx.classpath) {
      throw new SetupError('Live JVM Master requires --source and compiled classpath');
    }
    const dir = await ensureWorkDir();
    const rpc = fixedPorts?.rpc ?? (await allocateFreePort());
    const http = fixedPorts?.http ?? (await allocateFreePort());
    const internal = internalPort ? (fixedPorts?.internal ?? (await allocateFreePort())) : undefined;
    const ratis = fixedPorts?.ratis;
    if (!fixedPorts) {
      ownedPorts.push(rpc, http, ...(internal !== undefined ? [internal] : []));
    }
    const confPath = join(dir, `master-${nodeId ?? rpc}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.conf`);
    const props: Record<string, string> = {
      'celeborn.master.host': '127.0.0.1',
      'celeborn.master.port': String(rpc),
      'celeborn.master.endpoints': `127.0.0.1:${rpc}`,
      'celeborn.master.http.host': '127.0.0.1',
      'celeborn.master.http.port': String(http),
      'celeborn.metrics.enabled': 'false',
      'celeborn.master.heartbeat.worker.timeout': '60000',
      'celeborn.master.heartbeat.application.timeout': '60000',
      'celeborn.port.maxRetry': '0',
      ...(internal !== undefined
        ? {
            'celeborn.internal.port.enabled': 'true',
            'celeborn.master.internal.port': String(internal),
            'celeborn.master.internal.endpoints': `127.0.0.1:${internal}`,
          }
        : {}),
      ...extraProps,
    };
    await writeFile(confPath, buildPropertiesText(props), 'utf8');
    const masterLabel = nodeId ? `JVM Master (${nodeId})` : 'JVM Master';
    const master: LiveMasterNode = attachManagedProcess(
      masterLabel,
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
        env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1', ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
      ctx.source,
      {
        nodeId,
        ports: {
          rpc,
          http,
          ...(internal !== undefined ? { internal } : {}),
          ...(ratis !== undefined ? { ratis } : {}),
        },
        async getWorkers() {
          const res = await httpRequest(http, { path: '/api/v1/workers' }, Math.min(ctx.timeoutMs, 5000));
          return parseMasterApi(res, 'GET /api/v1/workers', 'Master GET /api/v1/workers');
        },
        async getShuffles() {
          const res = await httpRequest(http, { path: '/api/v1/shuffles' }, Math.min(ctx.timeoutMs, 5000));
          return parseMasterApi(res, 'GET /api/v1/shuffles', 'Master GET /api/v1/shuffles').shuffleIds ?? [];
        },
        async getGroupInfo() {
          const res = await httpRequest(http, { path: '/api/v1/masters' }, Math.min(ctx.timeoutMs, 5000));
          return parseMasterApi(res, 'GET /api/v1/masters', 'Master GET /api/v1/masters');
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
          const parsed = parseMasterApi(res, 'POST /api/v1/workers/events', `Master POST /api/v1/workers/events (${eventType})`);
          if (!parsed.success) {
            throw new MismatchError(
              `Master POST /api/v1/workers/events (${eventType}) returned success=false: ${res.body}`,
            );
          }
        },
      },
      allocateLogFile(masterLabel),
    );
    processes.push(master);

    if (waitForReady) {
      await waitFor(
        async () => {
          const res = await httpRequest(http, { path: '/api/v1/workers' }, 2000);
          return res.status === 200 && validateMasterApi('GET /api/v1/workers', res.json).ok;
        },
        {
          timeoutMs: ctx.timeoutMs,
          intervalMs: 150,
          description: `${masterLabel} HTTP /api/v1/workers readiness`,
          checkAlive: () => assertProcessAlive(master),
          diagnostics: () => tailLog(master.output),
        },
      );
    }
    return master;
  }

  async function startHaMasterCluster(
    { nodeCount = 3, extraProps = {} }: { nodeCount?: number; extraProps?: Record<string, string> } = {},
  ): Promise<LiveMasterNode[]> {
    const dir = await ensureWorkDir();
    const nodes: Array<{ id: string; rpc: number; http: number; ratis: number; storageDir: string }> = [];
    for (let i = 1; i <= nodeCount; i += 1) {
      const rpc = await allocateFreePort();
      const http = await allocateFreePort();
      const ratis = await allocateFreePort();
      ownedPorts.push(rpc, http, ratis);
      const storageDir = join(dir, `ratis-${i}`);
      await mkdir(storageDir, { recursive: true });
      nodes.push({ id: String(i), rpc, http, ratis, storageDir });
    }
    const endpoints = nodes.map(n => `127.0.0.1:${n.rpc}`).join(',');
    const sharedHaProps: Record<string, string> = {
      'celeborn.master.ha.enabled': 'true',
      'celeborn.master.endpoints': endpoints,
      'celeborn.master.ha.ratis.raft.rpc.type': 'NETTY',
      'celeborn.master.ha.ratis.raft.server.rpc.timeout.min': '1s',
      'celeborn.master.ha.ratis.raft.server.rpc.timeout.max': '2s',
      'celeborn.master.ha.ratis.first.election.timeout.min': '1s',
      'celeborn.master.ha.ratis.first.election.timeout.max': '2s',
      'celeborn.master.ha.ratis.raft.server.notification.no-leader.timeout': '3s',
      'celeborn.master.ha.ratis.raft.server.role.check.interval': '200ms',
      ...extraProps,
    };
    for (const node of nodes) {
      sharedHaProps[`celeborn.master.ha.node.${node.id}.host`] = '127.0.0.1';
      sharedHaProps[`celeborn.master.ha.node.${node.id}.port`] = String(node.rpc);
      sharedHaProps[`celeborn.master.ha.node.${node.id}.ratis.host`] = '127.0.0.1';
      sharedHaProps[`celeborn.master.ha.node.${node.id}.ratis.port`] = String(node.ratis);
    }

    const masters = await Promise.all(
      nodes.map(node =>
        startMaster({
          nodeId: node.id,
          ports: { rpc: node.rpc, http: node.http, ratis: node.ratis },
          waitForReady: false,
          extraProps: {
            ...sharedHaProps,
            'celeborn.master.ha.node.id': node.id,
            'celeborn.master.ha.ratis.raft.server.storage.dir': node.storageDir,
          },
        }),
      ),
    );

    let lastGroupError = '';
    await waitFor(
      async () => {
        for (const m of masters) {
          try {
            const group = await m.getGroupInfo();
            if (group.leader?.id) return true;
            lastGroupError = `${m.label}: ${JSON.stringify(group)}`;
          } catch (error) {
            lastGroupError = `${m.label}: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        return false;
      },
      {
        timeoutMs: Math.max(ctx.timeoutMs, 30000),
        intervalMs: 200,
        description: 'Ratis HA Master cluster leader election',
        checkAlive: () => {
          for (const m of masters) assertProcessAlive(m);
        },
        diagnostics: () =>
          `Last /api/v1/masters probe: ${lastGroupError}\n${masters.map(m => `--- ${m.label} ---\n${tailLog(m.output)}`).join('\n')}`,
      },
    );
    return masters;
  }

  async function startWorker({
    id = 'worker',
    kind = ctx.subjectKind,
    prefix = 'worker',
    master,
    masters,
    includeInternal = false,
    extraProps = {},
    extraEnv = {},
    extraJvmArgs = [],
    storageDir,
    recoveryDir,
    ports: fixedPorts,
    waitForRegister = true,
    cliArgs,
  }: StartWorkerOptions = {}): Promise<WorkerNode> {
    const dir = await ensureWorkDir();
    const storage = storageDir ?? join(dir, 'storage', `${id}-${Date.now()}`);
    const recovery = recoveryDir ?? join(dir, 'recovery', `${id}-${Date.now()}`);
    await mkdir(storage, { recursive: true });
    await mkdir(recovery, { recursive: true });

    const ports: WorkerPorts = fixedPorts ?? {
      rpc: await allocateFreePort(),
      push: await allocateFreePort(),
      fetch: await allocateFreePort(),
      replicate: await allocateFreePort(),
      http: await allocateFreePort(),
      ...(includeInternal ? { internal: await allocateFreePort() } : {}),
    };
    if (!fixedPorts) {
      ownedPorts.push(ports.rpc, ports.push, ports.fetch, ports.replicate, ports.http, ...(ports.internal ? [ports.internal] : []));
    }

    const targetMasters = masters && masters.length > 0 ? masters : master ? [master] : ctx.master ? [ctx.master] : [];
    const hasExplicitEndpoints = Boolean(extraProps['celeborn.master.endpoints']);
    if (targetMasters.length === 0 && (waitForRegister || !hasExplicitEndpoints)) {
      throw new SetupError('startWorker requires a live JVM Master (pass master/masters or configure ctx.master)');
    }
    const masterEndpoints = targetMasters.length > 0
      ? targetMasters.map(m => `127.0.0.1:${m.ports.rpc}`).join(',')
      : extraProps['celeborn.master.endpoints'];
    const internalEndpoints = targetMasters.length > 0
      ? targetMasters.map(m => `127.0.0.1:${m.ports.internal ?? m.ports.rpc}`).join(',')
      : (extraProps['celeborn.master.internal.endpoints'] ?? masterEndpoints);
    const primaryMasterPort = targetMasters[0]?.ports.rpc ?? 9097;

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
      'celeborn.worker.monitor.disk.enabled': 'false',
      'celeborn.metrics.enabled': 'false',
      'celeborn.port.maxRetry': '0',
      'celeborn.worker.register.timeout': '60s',
      'celeborn.worker.heartbeat.timeout': '3600000',
      'celeborn.internal.port.enabled': includeInternal ? 'true' : 'false',
      ...(includeInternal && ports.internal !== undefined ? { 'celeborn.worker.internal.port': String(ports.internal) } : {}),
      ...extraProps,
    };

    const confPath = join(dir, `${id}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.conf`);
    await writeFile(confPath, buildPropertiesText(props), 'utf8');

    const workerArgs = cliArgs ? cliArgs({ confPath, ports }) : ['--host', '127.0.0.1', '--properties-file', confPath];
    let spawnSpec: WorkerLaunchSpec;
    let cwd: string;
    const workerEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
    if (kind === 'jvm' && extraJvmArgs.length > 0) {
      if (!ctx.source || !ctx.classpath) throw new SetupError(`${id} requires JVM source and classpath`);
      spawnSpec = createJvmWorkerLauncher(ctx.classpath, {}, extraJvmArgs)(workerArgs, workerEnv);
      cwd = ctx.source;
    } else if (kind === ctx.subjectKind && ctx.workerLauncher) {
      spawnSpec = ctx.workerLauncher(workerArgs, workerEnv);
      cwd = ctx.target;
    } else if (kind === 'jvm') {
      if (!ctx.source || !ctx.classpath) throw new SetupError(`${id} requires JVM source and classpath`);
      spawnSpec = createJvmWorkerLauncher(ctx.classpath)(workerArgs, workerEnv);
      cwd = ctx.source;
    } else {
      spawnSpec = createDirectBinaryLauncher(ctx.binary)(workerArgs, workerEnv);
      cwd = ctx.target;
    }

    const worker: WorkerNode = attachManagedProcess(
      id,
      spawnSpec,
      cwd,
      {
        id,
        kind,
        prefix,
        ports,
        storage,
        recovery,
        confPath,
        mountPoint: null as string | null,
      },
      allocateLogFile(id),
    );
    processes.push(worker);
    workers.push(worker);

    if (waitForRegister) {
      const checkMastersAlive = () => {
        assertProcessAlive(worker);
        if (targetMasters.length === 1) assertProcessAlive(targetMasters[0]);
      };
      const masterDiagnostics = () =>
        `--- ${id} ---\n${tailLog(worker.output)}\n${targetMasters.map(m => `--- ${m.label} ---\n${tailLog(m.output)}`).join('\n')}`;

      await waitFor(
        async () => {
          const res = await httpRequest(ports.http, { path: '/isRegistered' }, 2000);
          return res.status === 200 && res.body.toLowerCase().includes('true');
        },
        {
          timeoutMs: ctx.timeoutMs,
          intervalMs: 150,
          description: `${id} /isRegistered=true`,
          checkAlive: checkMastersAlive,
          diagnostics: masterDiagnostics,
        },
      );
      await waitFor(
        async () => {
          for (const m of targetMasters) {
            try {
              const info = await m.getWorkers();
              const entry = info.workers.find(item => matchWorkerEntry(item, worker));
              if (entry) {
                const mount = entry.diskInfos ? Object.keys(entry.diskInfos)[0] : undefined;
                if (mount) worker.mountPoint = mount;
                return true;
              }
            } catch {
              continue;
            }
          }
          return false;
        },
        {
          timeoutMs: ctx.timeoutMs,
          intervalMs: 150,
          description: `${id} appearing in Master /api/v1/workers`,
          checkAlive: checkMastersAlive,
          diagnostics: masterDiagnostics,
        },
      );
    }

    return worker;
  }

  async function cleanup(): Promise<void> {
    await Promise.all(
      processes.map(async proc => {
        await stopProcessGroup(proc.child);
        await proc.closePromise;
      }),
    );
    await Promise.all(
      processes.map(
        proc =>
          new Promise<void>(resolveStream => {
            if (!proc.logStream || proc.logStream.closed) {
              resolveStream();
              return;
            }
            proc.logStream.once('close', () => resolveStream());
            proc.logStream.once('error', () => resolveStream());
            proc.logStream.end();
          }),
      ),
    );
    releasePorts(ownedPorts);
    ownedPorts.length = 0;
    if (!ctx.scenarioLogDir && processes.length > 0) {
      ctx.recordProcessLogs?.(processes.map(proc => ({ label: proc.label, output: proc.output })));
    }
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
    startHaMasterCluster,
    startWorker,
    cleanup,
    [Symbol.asyncDispose]: cleanup,
  };
}
