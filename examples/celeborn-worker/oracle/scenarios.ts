import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { connect as netConnect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { type ChildProcess, type StdioOptions, spawn } from 'node:child_process';
import {
  type FrameClient,
  type OpenStreamResult,
  type PartitionLocationLike,
  type StorageInfoLike,
  type TlsConnectionOptions,
  MismatchError,
  SetupError,
  batchOpenStream,
  commitFiles,
  connectTls,
  destroyWorkerSlots,
  fetchChunk,
  httpRequest,
  mapPartitionHandshake,
  mapPartitionRegionFinish,
  mapPartitionRegionStart,
  mapPartitionSegmentStart,
  openConnection,
  openStream,
  performSaslDigestMd5,
  pushData,
  pushMergedData,
  reserveSlots,
  sendBufferStreamEnd,
  sendNotifyRequiredSegment,
  sendReadAddCredit,
  sendWorkerOneWayRpc,
  verifyWorkerEndpointExists,
} from './client.ts';
import type { MockMastersHandle } from './mock-master.ts';
import type { MockS3Handle } from './mock-s3.ts';
import {
  type PbStreamHandler,
  FRAME_TYPE,
  MESSAGE_TYPE,
  PARTITION_TYPE,
  RPC_ENDPOINT,
  SPLIT_MODE,
  PbApplicationMetaSchema,
  PbBufferStreamEndSchema,
  STATUS_CODE,
  STATUS_CODE_NAME,
  STORAGE_MASK,
  STORAGE_TYPE,
  StreamType,
  WorkerEventType,
  WORKER_STATE,
  buildBatch,
  buildMapRecord,
  decodeBacklogAnnouncementFrame,
  decodeCelebornLz4Block,
  decodeCelebornZstdBlock,
  decodeFrame,
  decodeProto,
  decodeReadDataFrame,
  decodeRoaringBitmap,
  decodeRpcContent,
  decodeRpcRequestFrame,
  decodeSubPartitionReadDataFrame,
  decodeTransportableErrorFrame,
  deterministicPayload,
  encodeCelebornLz4Block,
  encodeCelebornZstdBlock,
  encodeProto,
  formatByteDiff,
  parseBatches,
  parsePrometheusMetrics,
  summarizeFrame,
} from './protocol.ts';
import { generateTlsFixtures } from './tls-fixtures.ts';

export interface InheritedListeners {
  count?: number;
  names: string[];
  ports: Record<string, number>;
}

export interface WorkerLaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdio: StdioOptions;
}

export type WorkerLauncher = (workerArgs: string[], env: NodeJS.ProcessEnv, fds: number[]) => WorkerLaunchSpec;

export interface ScenarioContext {
  target: string;
  binary: string;
  listeners: InheritedListeners;
  masters: MockMastersHandle;
  mockS3?: MockS3Handle | null;
  timeoutMs: number;
  workerLauncher?: WorkerLauncher;
}

export interface Scenario {
  id: string;
  gate?: boolean;
  run(ctx: ScenarioContext): Promise<string>;
}

export interface WorkerPorts {
  rpc: number;
  push: number;
  fetch: number;
  replicate: number;
  http: number;
  internal?: number;
}

export interface WorkerExitInfo {
  code: number | null;
  signal: string | null;
}

export interface WorkerCliArgsContext {
  confPath: string;
  ports: WorkerPorts;
}

export interface WorkerLaunchConfig {
  id?: string;
  prefix?: string;
  masterListeners?: string[];
  internalMasterListeners?: string[];
  includeInternal?: boolean;
  extraProps?: Record<string, string>;
  storageDir?: string;
  recoveryDir?: string;
  waitForRegister?: boolean;
  masterId?: string | null;
  cliArgs?: (context: WorkerCliArgsContext) => string[];
}

export interface WorkerHandle {
  id: string;
  prefix: string;
  child: ChildProcess;
  ports: WorkerPorts;
  storage: string;
  recovery: string;
  confPath: string;
  output: string;
  exited: boolean;
  exit: WorkerExitInfo | null;
  error: Error | null;
  exitPromise: Promise<WorkerExitInfo>;
  mountPoint?: string | null;
}

export interface WorkerHarness {
  startWorker(config?: WorkerLaunchConfig): Promise<WorkerHandle>;
  cleanup(): Promise<void>;
  ensureWorkDir(): Promise<string>;
  workers: WorkerHandle[];
}

export interface PartitionLocationOptions {
  id?: number;
  epoch?: number;
  mode?: number;
  peer?: PartitionLocationLike | null;
  storageInfo?: StorageInfoLike | null;
}

type WorkerPortRole = 'rpc' | 'push' | 'fetch' | 'replicate' | 'http';

interface ListenerRoleMap {
  rpc: string;
  push: string;
  fetch: string;
  replicate: string;
  http: string;
  internal?: string;
}

const WORKER_ROLES: readonly WorkerPortRole[] = ['rpc', 'push', 'fetch', 'replicate', 'http'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireOpenStream(result: OpenStreamResult, label: string): PbStreamHandler {
  if (!result.ok) throw new MismatchError(`${label}: ${result.error}`);
  return result.handler;
}

function isAddressInfo(address: unknown): address is { port: number } {
  return isRecord(address) && typeof address.port === 'number';
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new MismatchError(message);
}

export function assertStatus(actual: number, expected: number, context: string): void {
  if (actual !== expected) {
    throw new MismatchError(
      `${context}: expected status ${STATUS_CODE_NAME[expected] ?? expected} (${expected}), got ${STATUS_CODE_NAME[actual] ?? actual} (${actual})`,
    );
  }
}

export function assertBytesEqual(expected: Uint8Array, actual: Uint8Array, label: string): void {
  if (!Buffer.from(expected).equals(Buffer.from(actual))) {
    throw new MismatchError(formatByteDiff(expected, actual, label));
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function allocateFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    srv.once('error', rejectListen);
    srv.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = srv.address();
  await new Promise<void>(resolveClose => srv.close(() => resolveClose()));
  if (!isAddressInfo(address)) {
    throw new SetupError('Failed to allocate free loopback port');
  }
  return address.port;
}

function waitForExitOrTimeout(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

async function stopProcessGroup(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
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

function sendSignalToWorker(entry: WorkerHandle, signal: NodeJS.Signals): void {
  if (!entry.child.pid) throw new SetupError('Worker process is not running');
  try {
    process.kill(-entry.child.pid, signal);
  } catch {
    entry.child.kill(signal);
  }
}

export async function listFilesRecursive(root: string): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) result.push(relative(root, full).split(sep).join('/'));
    }
  }
  await walk(root);
  return result;
}

function buildPropertiesText(properties: Record<string, string>): string {
  return (
    Object.entries(properties)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n'
  );
}

function listenerRolesFor(prefix: string, includeInternal = false): ListenerRoleMap {
  const map: ListenerRoleMap = {
    rpc: `${prefix}-rpc`,
    push: `${prefix}-push`,
    fetch: `${prefix}-fetch`,
    replicate: `${prefix}-replicate`,
    http: `${prefix}-http`,
  };
  if (includeInternal) map.internal = `${prefix}-internal`;
  return map;
}

export function createWorkerHarness(ctx: ScenarioContext): WorkerHarness {
  const workers: WorkerHandle[] = [];
  let workDir: string | null = null;

  async function ensureWorkDir(): Promise<string> {
    if (!workDir) workDir = await mkdtemp(join(tmpdir(), 'celeborn-oracle-'));
    return workDir;
  }

  function requirePort(name: string): number {
    const port = ctx.listeners.ports[name];
    if (port === undefined || !Number.isInteger(port)) {
      throw new SetupError(`Missing loopback listener port for ${name}`);
    }
    return port;
  }

  function portsFor(roleMap: ListenerRoleMap): WorkerPorts {
    const ports: WorkerPorts = {
      rpc: requirePort(roleMap.rpc),
      push: requirePort(roleMap.push),
      fetch: requirePort(roleMap.fetch),
      replicate: requirePort(roleMap.replicate),
      http: requirePort(roleMap.http),
    };
    if (roleMap.internal !== undefined) {
      ports.internal = requirePort(roleMap.internal);
    }
    return ports;
  }

  async function startWorker({
    id = 'worker',
    prefix = 'worker',
    masterListeners = ['master-rpc'],
    internalMasterListeners,
    includeInternal = false,
    extraProps = {},
    storageDir,
    recoveryDir,
    waitForRegister = true,
    masterId = 'master',
    cliArgs,
  }: WorkerLaunchConfig = {}): Promise<WorkerHandle> {
    const dir = await ensureWorkDir();
    const storage = storageDir ?? join(dir, 'storage', id);
    const recovery = recoveryDir ?? join(dir, 'recovery', id);
    await mkdir(storage, { recursive: true });
    await mkdir(recovery, { recursive: true });

    const roleMap = listenerRolesFor(prefix, includeInternal);
    const ports = portsFor(roleMap);
    const masterEndpoints = masterListeners.map(name => `127.0.0.1:${ctx.listeners.ports[name]}`).join(',');
    const internalEndpoints = (internalMasterListeners ?? masterListeners)
      .map(name => `127.0.0.1:${ctx.listeners.ports[name]}`)
      .join(',');

    const props: Record<string, string> = {
      'celeborn.master.endpoints': masterEndpoints,
      'celeborn.master.internal.endpoints': internalEndpoints,
      'celeborn.master.host': '127.0.0.1',
      'celeborn.master.port': String(ctx.listeners.ports[masterListeners[0]]),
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
      'celeborn.worker.heartbeat.timeout': '3600000',
      'celeborn.internal.port.enabled': includeInternal ? 'true' : 'false',
      ...(includeInternal ? { 'celeborn.worker.internal.port': String(ports.internal) } : {}),
      ...extraProps,
    };

    const confPath = join(dir, `${id}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.conf`);
    await writeFile(confPath, buildPropertiesText(props), 'utf8');

    const names: string[] = WORKER_ROLES.map(role => roleMap[role]);
    if (includeInternal && roleMap.internal !== undefined) names.push(roleMap.internal);
    const listenerPortMap: Record<string, number> = {};
    const fds: number[] = [];
    for (const name of names) {
      const idx = ctx.listeners.names.indexOf(name);
      if (idx < 0) throw new SetupError(`Required listener ${name} not provided by harness`);
      listenerPortMap[name] = ctx.listeners.ports[name];
      fds.push(3 + idx);
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LISTEN_FDS: String(names.length),
      LISTEN_FDNAMES: names.join(':'),
      CADRE_LOOPBACK_PORTS: JSON.stringify(listenerPortMap),
    };
    const workerArgs = cliArgs ? cliArgs({ confPath, ports }) : ['--host', '127.0.0.1', '--properties-file', confPath];
    const spawnSpec: WorkerLaunchSpec = ctx.workerLauncher
      ? ctx.workerLauncher(workerArgs, env, fds)
      : {
          command: process.platform === 'win32' ? ctx.binary : '/bin/sh',
          args:
            process.platform === 'win32'
              ? workerArgs
              : ['-c', 'LISTEN_PID="$$" exec "$@"', 'sh', ctx.binary, ...workerArgs],
          env,
          stdio: ['ignore', 'pipe', 'pipe', ...fds],
        };

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: ctx.target,
      env: spawnSpec.env,
      detached: true,
      stdio: spawnSpec.stdio,
    });

    let resolveExit!: (exit: WorkerExitInfo) => void;
    const exitPromise = new Promise<WorkerExitInfo>(resolve => {
      resolveExit = resolve;
    });

    const entry: WorkerHandle = {
      id,
      prefix,
      child,
      ports,
      storage,
      recovery,
      confPath,
      output: '',
      exited: false,
      exit: null,
      error: null,
      exitPromise,
    };
    child.once('exit', (code, signal) => {
      entry.exited = true;
      entry.exit = { code, signal };
      resolveExit(entry.exit);
    });
    child.once('error', error => {
      entry.error = error;
    });
    const collect = (chunk: Uint8Array | string): void => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      entry.output = `${entry.output}${text}`.slice(-32768);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    workers.push(entry);

    if (waitForRegister) {
      const checkRegistered = (): boolean => {
        if (entry.error) throw new SetupError(`Worker ${id} failed to spawn: ${entry.error.message}`);
        if (entry.exited) {
          throw new MismatchError(
            `Worker ${id} exited prematurely during startup (code=${entry.exit?.code}, signal=${entry.exit?.signal})\n${entry.output}`,
          );
        }
        assertNoMasterValidationErrors(ctx);
        const regs = masterId ? ctx.masters.registrationsFor(masterId) : ctx.masters.allRegistrations();
        const found = regs.find(reg => reg.rpcPort === ports.rpc);
        if (found) {
          entry.mountPoint = found.disks[0]?.mountPoint || null;
          return true;
        }
        return false;
      };
      const deadline = Date.now() + ctx.timeoutMs;
      while (!checkRegistered()) {
        if (Date.now() >= deadline) {
          throw new MismatchError(
            `Worker ${id} did not send valid PbRegisterWorker to master within ${ctx.timeoutMs}ms\n${entry.output}`,
          );
        }
        await delay(40);
      }
    }

    return entry;
  }

  async function cleanup(): Promise<void> {
    for (const entry of workers) await stopProcessGroup(entry.child);
    workers.length = 0;
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
      workDir = null;
    }
  }

  return { startWorker, cleanup, ensureWorkDir, workers };
}

function probeRawFrameRejection(port: number, payload: Uint8Array, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>(resolveProbe => {
    const socket = netConnect({ host: '127.0.0.1', port });
    let settled = false;
    let connected = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.resume();
    socket.once('connect', () => {
      connected = true;
      socket.write(payload);
    });
    socket.once('end', () => finish(connected));
    socket.once('close', () => finish(connected));
    socket.once('error', () => finish(connected));
  });
}

export async function readAllChunks(
  fetchClient: FrameClient,
  handler: PbStreamHandler,
  timeoutMs: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (let i = 0; i < handler.numChunks; i += 1) {
    const res = await fetchChunk(fetchClient, { streamId: handler.streamId, chunkIndex: i }, timeoutMs);
    if (!res.ok) throw new MismatchError(`ChunkFetch(${i}) failed: ${res.error}`);
    chunks.push(res.chunk.body);
  }
  await sendBufferStreamEnd(fetchClient, { streamType: StreamType.ChunkStream, streamId: handler.streamId });
  return Buffer.concat(chunks);
}

export function makePartitionLocation(
  worker: WorkerHandle,
  { id = 0, epoch = 0, mode = 0, peer = null, storageInfo }: PartitionLocationOptions = {},
): PartitionLocationLike {
  const effectiveStorageInfo: StorageInfoLike | null =
    storageInfo !== undefined
      ? storageInfo
      : worker.mountPoint
        ? { type: STORAGE_TYPE.HDD, mountPoint: worker.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK }
        : null;
  return {
    mode,
    id,
    epoch,
    host: '127.0.0.1',
    rpcPort: worker.ports.rpc,
    pushPort: worker.ports.push,
    fetchPort: worker.ports.fetch,
    replicatePort: worker.ports.replicate,
    peer,
    storageInfo: effectiveStorageInfo,
  };
}

export function assertNoMasterValidationErrors(ctx: ScenarioContext): void {
  const errors = ctx.masters.validationErrors();
  if (errors.length > 0) {
    throw new MismatchError(`Mock master protocol validation errors:\n  - ${errors.join('\n  - ')}`);
  }
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'listener-handoff-and-malformed-input',
    gate: true,
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({ id: 'worker', prefix: 'worker' });
        const invalidType = Buffer.alloc(9);
        invalidType[4] = 127;
        const negativeSize = Buffer.alloc(9);
        negativeSize.writeInt32BE(-1, 0);
        negativeSize[4] = FRAME_TYPE.RPC_REQUEST;
        negativeSize.writeInt32BE(-5, 5);
        const oversizedFrame = Buffer.alloc(9);
        oversizedFrame.writeInt32BE(0x7fffffff, 0);
        oversizedFrame[4] = FRAME_TYPE.RPC_REQUEST;
        oversizedFrame.writeInt32BE(0, 5);

        const listenerRoles: readonly WorkerPortRole[] = ['rpc', 'push', 'fetch', 'replicate'];
        for (const role of listenerRoles) {
          const closedInvalid = await probeRawFrameRejection(worker.ports[role], invalidType, 3000);
          assert(closedInvalid, `Worker ${role} listener did not close connection on invalid frame type 127`);
          const closedNegative = await probeRawFrameRejection(worker.ports[role], negativeSize, 3000);
          assert(closedNegative, `Worker ${role} listener did not reject negative frame lengths`);
          const closedOversized = await probeRawFrameRejection(worker.ports[role], oversizedFrame, ctx.workerLauncher ? 200 : 3000);
          if (!ctx.workerLauncher) {
            assert(closedOversized, `Worker ${role} listener did not reject oversized frame length 0x7fffffff`);
          }
        }
        assert(!worker.exited, `Worker crashed after malformed frame probes\n${worker.output}`);
        const exists = await verifyWorkerEndpointExists(worker.ports.rpc, RPC_ENDPOINT.WORKER, { timeoutMs: ctx.timeoutMs });
        assert(exists === true, 'Worker endpoint-verifier did not confirm WorkerEndpoint existence');
        const regs = ctx.masters.registrationsFor('master').filter(r => r.rpcPort === worker.ports.rpc);
        assert(
          regs.length >= 1 && regs[0].disks.length >= 1 && regs[0].disks.every(d => d.mountPoint && d.usableSpace > 0n),
          `PbRegisterWorker must report >=1 healthy disk with mountPoint and usableSpace > 0`,
        );
        assertNoMasterValidationErrors(ctx);
        return 'inherited FDs adopted, malformed frames rejected safely, WorkerEndpoint and disk registration verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'settings-validation',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const badWorker = await harness.startWorker({
          id: 'worker-bad-conf',
          prefix: 'worker',
          waitForRegister: false,
          extraProps: { 'celeborn.worker.definitelyUnknownOption': 'true' },
        });
        const exited = await waitForExitOrTimeout(badWorker.child, Math.min(ctx.timeoutMs, 10000));
        assert(exited, 'Worker did not exit on unknown celeborn.worker.* setting');
        assert(
          badWorker.exit?.code !== 0,
          `Worker exited with 0 on unknown celeborn.worker.* setting; expected non-zero exit`,
        );

        const goodWorker = await harness.startWorker({
          id: 'worker-shared-conf',
          prefix: 'worker',
          extraProps: {
            'celeborn.master.ha.enabled': 'false',
            'celeborn.client.push.buffer.max.size': '256k',
            'celeborn.metrics.conf.*.sink.prometheusServlet.class':
              'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
          },
        });
        assert(!goodWorker.exited, `Worker failed to start with non-worker and metrics wildcard properties\n${goodWorker.output}`);
        assertNoMasterValidationErrors(ctx);
        return 'rejected unknown celeborn.worker.* setting and accepted shared namespaces + metrics wildcards';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'reduce-push-commit-fetch-none',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({ id: 'worker', prefix: 'worker' });
        const appId = 'oracle-reduce-none';
        const shuffleId = 1;
        const shuffleKey = `${appId}-${shuffleId}`;

        const p0 = makePartitionLocation(worker, { id: 0, epoch: 0 });
        const p1 = makePartitionLocation(worker, { id: 1, epoch: 0 });
        const reserve = await reserveSlots(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryLocations: [p0, p1],
          partitionType: PARTITION_TYPE.REDUCE,
          availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
        });
        assertStatus(reserve.status, STATUS_CODE.SUCCESS, 'ReserveSlots');

        const recA = deterministicPayload('reduce-A', 2048);
        const recB = deterministicPayload('reduce-B', 32768);
        const recC = deterministicPayload('reduce-C', 4096);
        const recD = deterministicPayload('reduce-D', 8192);
        const batch0 = buildBatch(0, 0, 0, recA);
        const batch1 = buildBatch(0, 0, 1, recB);
        const batch2 = buildBatch(0, 0, 2, recC);
        const batch3 = buildBatch(0, 0, 3, recD);

        const pushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const r0 = await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batch0 }, ctx.timeoutMs);
          assertStatus(r0.status, STATUS_CODE.SUCCESS, 'PushData(0-0, batch0)');
          const r1 = await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batch1 }, ctx.timeoutMs);
          assertStatus(r1.status, STATUS_CODE.SUCCESS, 'PushData(0-0, batch1)');
          const mergedBody = Buffer.concat([batch2, batch3]);
          const rmRes = await pushMergedData(
            pushClient,
            {
              shuffleKey,
              partitionUniqueIds: ['0-0', '1-0'],
              batchOffsets: [0, batch2.length],
              body: mergedBody,
            },
            ctx.timeoutMs,
          );
          assertStatus(rmRes.status, STATUS_CODE.SUCCESS, 'PushMergedData(0-0, 1-0)');
        } finally {
          pushClient.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0', '1-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles');
        assert(commit.committedPrimaryIds.includes('0-0') && commit.committedPrimaryIds.includes('1-0'), 'CommitFiles missing committed IDs');

        const fetchClient = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
            'OpenStream(0-0-0) failed',
          );
          const full0 = await readAllChunks(fetchClient, opened, ctx.timeoutMs);
          const expected0 = Buffer.concat([batch0, batch1, batch2]);
          assertBytesEqual(expected0, full0, 'partition 0-0 fetched bytes');

          const sliceStream = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
            'OpenStream(slice) failed',
          );
          const partial = await fetchChunk(
            fetchClient,
            { streamId: sliceStream.streamId, chunkIndex: 0, offset: 16, len: 512, usePb: true },
            ctx.timeoutMs,
          );
          if (!partial.ok) throw new MismatchError(`Partial PbChunkFetch failed: ${partial.error}`);
          assertBytesEqual(expected0.subarray(16, 16 + 512), partial.chunk.body, 'partial PbChunkFetch StreamChunkSlice bytes');
          await sendBufferStreamEnd(fetchClient, { streamType: StreamType.ChunkStream, streamId: sliceStream.streamId });

          const batchOpened = await batchOpenStream(
            fetchClient,
            {
              shuffleKey,
              items: [
                { fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff },
                { fileName: '1-0-0', startIndex: 0, endIndex: 0x7fffffff },
              ],
            },
            ctx.timeoutMs,
          );
          assert(batchOpened.length === 2, `BatchOpenStream expected 2 handlers, got ${batchOpened.length}`);
          assertStatus(batchOpened[1].status, STATUS_CODE.SUCCESS, 'BatchOpenStream[1]');
          const handler0 = batchOpened[0].streamHandler;
          const handler1 = batchOpened[1].streamHandler;
          assert(handler0 !== null && handler1 !== null, 'BatchOpenStream returned null streamHandler');
          const full1 = await readAllChunks(fetchClient, handler1, ctx.timeoutMs);
          assertBytesEqual(batch3, full1, 'partition 1-0 fetched bytes');
          await sendBufferStreamEnd(fetchClient, { streamType: StreamType.ChunkStream, streamId: handler0.streamId });
        } finally {
          fetchClient.close();
        }

        const destroy = await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['0-0', '1-0'] });
        assertStatus(destroy.status, STATUS_CODE.SUCCESS, 'DestroyWorkerSlots');
        assertNoMasterValidationErrors(ctx);
        return 'ReserveSlots, PushData, PushMergedData, CommitFiles, OpenStream, BatchOpenStream, partial ChunkFetch, DestroyWorkerSlots verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'reduce-compression-lz4-zstd',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({ id: 'worker', prefix: 'worker' });
        const appId = 'oracle-compression';
        const shuffleId = 2;
        const shuffleKey = `${appId}-${shuffleId}`;

        const p0 = makePartitionLocation(worker, { id: 0, epoch: 0 });
        const p1 = makePartitionLocation(worker, { id: 1, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [p0, p1],
              partitionType: PARTITION_TYPE.REDUCE,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(compression)',
        );

        const plainLz4 = Buffer.concat([Buffer.from('celeborn-lz4-compressible-record-'.repeat(256)), deterministicPayload('lz4', 2048)]);
        const plainZstd = Buffer.concat([Buffer.from('celeborn-zstd-compressible-record-'.repeat(256)), deterministicPayload('zstd', 2048)]);
        const lz4Block = encodeCelebornLz4Block(plainLz4);
        const zstdBlock = encodeCelebornZstdBlock(plainZstd);
        const batchLz4 = buildBatch(0, 0, 0, lz4Block);
        const batchZstd = buildBatch(0, 0, 0, zstdBlock);

        const pushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batchLz4 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(LZ4)',
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '1-0', body: batchZstd }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(ZSTD)',
          );
        } finally {
          pushClient.close();
        }

        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0', '1-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(compression)',
        );

        const fetchClient = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const openLz4 = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(LZ4) failed',
          );
          const rawLz4 = await readAllChunks(fetchClient, openLz4, ctx.timeoutMs);
          const lz4Batches = parseBatches(rawLz4);
          assert(lz4Batches.length === 1, `Expected 1 LZ4 batch, got ${lz4Batches.length}`);
          assertBytesEqual(plainLz4, decodeCelebornLz4Block(lz4Batches[0].payload), 'LZ4 decompressed payload');

          const openZstd = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '1-0-0' }, ctx.timeoutMs),
            'OpenStream(ZSTD) failed',
          );
          const rawZstd = await readAllChunks(fetchClient, openZstd, ctx.timeoutMs);
          const zstdBatches = parseBatches(rawZstd);
          assert(zstdBatches.length === 1, `Expected 1 ZSTD batch, got ${zstdBatches.length}`);
          assertBytesEqual(plainZstd, decodeCelebornZstdBlock(zstdBatches[0].payload), 'ZSTD decompressed payload');
        } finally {
          fetchClient.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'LZ4Block and ZSTDBlock push, commit, fetch, and checksum/decompression round-trip verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'reduce-sort-subrange-fetch',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          extraProps: { 'celeborn.shuffle.chunk.size': '16k' },
        });
        const appId = 'oracle-sort';
        const shuffleId = 3;
        const shuffleKey = `${appId}-${shuffleId}`;

        const p0 = makePartitionLocation(worker, { id: 0, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [p0],
              partitionType: PARTITION_TYPE.REDUCE,
              rangeReadFilter: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(sort)',
        );

        const m2Rec = deterministicPayload('map-2', 20480);
        const m0Rec = deterministicPayload('map-0', 18432);
        const m1RecA = deterministicPayload('map-1-a', 12288);
        const m1RecB = deterministicPayload('map-1-b', 10240);
        const pushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          for (const batch of [
            buildBatch(2, 0, 0, m2Rec),
            buildBatch(0, 0, 0, m0Rec),
            buildBatch(1, 0, 0, m1RecA),
            buildBatch(1, 0, 1, m1RecB),
          ]) {
            assertStatus(
              (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
              STATUS_CODE.SUCCESS,
              'PushData(sort)',
            );
          }
        } finally {
          pushClient.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0, 0, 0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(sort)');
        const rawBitmap = commit.mapIdBitmap['0-0'];
        assert(rawBitmap && rawBitmap.length > 0, 'CommitFiles(sort) with rangeReadFilter=true must populate mapIdBitmap[0-0]');
        const mapIds = decodeRoaringBitmap(rawBitmap);
        assert(
          mapIds.has(0) && mapIds.has(1) && mapIds.has(2) && !mapIds.has(3),
          `Decoded mapIdBitmap[0-0] expected [0,1,2], got [${[...mapIds].join(',')}]`,
        );

        const latePushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const lateRes = await pushData(
            latePushClient,
            { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, deterministicPayload('late', 256)) },
            ctx.timeoutMs,
          );
          assertStatus(lateRes.status, STATUS_CODE.MAP_ENDED, 'Late PushData for ended mapper');
        } finally {
          latePushClient.close();
        }

        const fetchClient = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const subOpen = requireOpenStream(
            await openStream(
              fetchClient,
              { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 2 },
              ctx.timeoutMs,
            ),
            'OpenStream([1,2)) failed',
          );
          const subBytes = await readAllChunks(fetchClient, subOpen, ctx.timeoutMs);
          const subBatches = parseBatches(subBytes);
          assert(
            subBatches.length === 2 && subBatches.every(b => b.mapId === 1),
            `Sub-range [1,2) must contain only mapId=1 batches; got mapIds=[${subBatches.map(b => b.mapId).join(',')}]`,
          );
          assertBytesEqual(Buffer.concat([m1RecA, m1RecB]), Buffer.concat(subBatches.map(b => b.payload)), 'sub-range [1,2) payloads');

          const emptyOpen = requireOpenStream(
            await openStream(
              fetchClient,
              { shuffleKey, fileName: '0-0-0', startIndex: 5, endIndex: 6 },
              ctx.timeoutMs,
            ),
            'OpenStream(empty [5,6)) failed',
          );
          assert(emptyOpen.numChunks === 0, `Empty sub-range [5,6) expected numChunks=0, got ${emptyOpen.numChunks}`);
          await sendBufferStreamEnd(fetchClient, { streamType: StreamType.ChunkStream, streamId: emptyOpen.streamId });

          const fullOpen = requireOpenStream(
            await openStream(
              fetchClient,
              { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 3 },
              ctx.timeoutMs,
            ),
            'OpenStream([0,3)) failed',
          );
          assert(fullOpen.numChunks >= 3, `Expected multi-chunk sorted stream (>=3 chunks at 16k), got ${fullOpen.numChunks}`);
          const fullBytes = await readAllChunks(fetchClient, fullOpen, ctx.timeoutMs);
          const fullBatches = parseBatches(fullBytes);
          const mapOrder = fullBatches.map(b => b.mapId);
          assert(
            JSON.stringify(mapOrder) === JSON.stringify([0, 1, 1, 2]),
            `Sorted [0,3) expected mapIds [0,1,1,2], got [${mapOrder.join(',')}]`,
          );
          assertBytesEqual(
            Buffer.concat([m0Rec, m1RecA, m1RecB, m2Rec]),
            Buffer.concat(fullBatches.map(b => b.payload)),
            'sorted [0,3) payloads',
          );

          const localOpen = requireOpenStream(
            await openStream(
              fetchClient,
              { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 3, readLocalShuffle: true },
              ctx.timeoutMs,
            ),
            'OpenStream(readLocalShuffle=true) failed',
          );
          assert(
            Boolean(localOpen.fullPath) && localOpen.chunkOffsets.length >= 2,
            `readLocalShuffle expected non-empty fullPath and >=2 chunkOffsets, got fullPath=${localOpen.fullPath} offsets=${localOpen.chunkOffsets.length}`,
          );
          const localDiskBytes = await readFile(localOpen.fullPath);
          const localOffsets = localOpen.chunkOffsets.map(Number);
          const localSlices: Buffer[] = [];
          for (let i = 0; i + 1 < localOffsets.length; i += 1) {
            localSlices.push(localDiskBytes.subarray(localOffsets[i], localOffsets[i + 1]));
          }
          const localBatches = parseBatches(Buffer.concat(localSlices));
          const localMapOrder = localBatches.map(b => b.mapId);
          assert(
            JSON.stringify(localMapOrder) === JSON.stringify([0, 1, 1, 2]),
            `readLocalShuffle file at ${localOpen.fullPath} expected sorted mapIds [0,1,1,2], got [${localMapOrder.join(',')}]`,
          );
          assertBytesEqual(
            Buffer.concat([m0Rec, m1RecA, m1RecB, m2Rec]),
            Buffer.concat(localBatches.map(b => b.payload)),
            'readLocalShuffle sorted disk file payloads',
          );
          await sendBufferStreamEnd(fetchClient, { streamType: StreamType.ChunkStream, streamId: localOpen.streamId });
        } finally {
          fetchClient.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'multi-chunk sort, RoaringBitmap mapIdBitmap, empty [5,6), readLocalShuffle, and late MAP_ENDED verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'reduce-split-revive-lifecycle',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          extraProps: { 'celeborn.worker.flusher.buffer.size': '4k' },
        });
        const appId = 'oracle-split';
        const shuffleId = 4;
        const shuffleKey = `${appId}-${shuffleId}`;

        const pEpoch0 = makePartitionLocation(worker, { id: 0, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [pEpoch0],
              splitThreshold: 4096,
              splitMode: SPLIT_MODE.HARD,
              partitionSplitEnabled: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(epoch0)',
        );

        const epoch0Batches: Buffer[] = [];
        let splitBatch: Uint8Array | null = null;
        let hardSplitSeen = false;
        const pushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          for (let i = 0; i < 8; i += 1) {
            const batch = buildBatch(0, 0, i, deterministicPayload(`epoch0-${i}`, 5000));
            const res = await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs);
            if (res.status === STATUS_CODE.HARD_SPLIT) {
              hardSplitSeen = true;
              splitBatch = batch;
              break;
            }
            assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(epoch0 batch ${i})`);
            epoch0Batches.push(batch);
          }
          assert(hardSplitSeen && epoch0Batches.length > 0 && splitBatch !== null, 'PushData never returned HARD_SPLIT after exceeding 4096B splitThreshold');
        } finally {
          pushClient.close();
        }

        const pEpoch1 = makePartitionLocation(worker, { id: 0, epoch: 1 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [pEpoch1],
              splitThreshold: 1024 * 1024,
              splitMode: SPLIT_MODE.HARD,
              partitionSplitEnabled: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(epoch1)',
        );

        const pSoft = makePartitionLocation(worker, { id: 1, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [pSoft],
              splitThreshold: 4096,
              splitMode: SPLIT_MODE.SOFT,
              partitionSplitEnabled: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(SOFT_SPLIT)',
        );

        const pMergedSplit = makePartitionLocation(worker, { id: 2, epoch: 0 });
        const pMergedOk = makePartitionLocation(worker, { id: 3, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [pMergedSplit, pMergedOk],
              splitThreshold: 4096,
              splitMode: SPLIT_MODE.HARD,
              partitionSplitEnabled: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(PushMergedData split)',
        );

        const softBatches: Buffer[] = [];
        let softSplitSeen = false;
        const mergedPreBatches: Buffer[] = [];
        const mergedOkBatch = buildBatch(0, 0, 50, deterministicPayload('merged-ok', 1024));
        const mergedSplitTriggerBatch = buildBatch(0, 0, 51, deterministicPayload('merged-trigger', 5000));

        const pushClient2 = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pushClient2, { shuffleKey, partitionUniqueId: '0-1', body: Buffer.from(splitBatch) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(epoch1)',
          );

          for (let i = 0; i < 6; i += 1) {
            const batch = buildBatch(0, 0, 20 + i, deterministicPayload(`soft-${i}`, 5000));
            const res = await pushData(pushClient2, { shuffleKey, partitionUniqueId: '1-0', body: batch }, ctx.timeoutMs);
            if (res.status === STATUS_CODE.SOFT_SPLIT) {
              softSplitSeen = true;
              softBatches.push(batch);
              break;
            }
            assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(soft batch ${i})`);
            softBatches.push(batch);
          }
          assert(softSplitSeen, 'PushData never returned SOFT_SPLIT for SOFT splitMode partition');

          for (let i = 0; i < 4; i += 1) {
            const batch = buildBatch(0, 0, 30 + i, deterministicPayload(`merged-pre-${i}`, 5000));
            const res = await pushData(pushClient2, { shuffleKey, partitionUniqueId: '2-0', body: batch }, ctx.timeoutMs);
            if (res.status === STATUS_CODE.HARD_SPLIT) break;
            assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(pre-fill 2-0 batch ${i})`);
            mergedPreBatches.push(batch);
          }

          const mergedRes = await pushMergedData(
            pushClient2,
            {
              shuffleKey,
              partitionUniqueIds: ['2-0', '3-0'],
              batchOffsets: [0, mergedSplitTriggerBatch.length],
              body: Buffer.concat([mergedSplitTriggerBatch, mergedOkBatch]),
            },
            ctx.timeoutMs,
          );
          assertStatus(mergedRes.status, STATUS_CODE.HARD_SPLIT, 'PushMergedData partial HARD_SPLIT');
          if (!('splitPartitionIndexes' in mergedRes)) {
            throw new MismatchError(`PushMergedData failed: ${mergedRes.error}`);
          }
          assert(
            mergedRes.splitPartitionIndexes.length === 1 &&
              mergedRes.splitPartitionIndexes[0] === 0 &&
              mergedRes.statusCodes.length === 1 &&
              mergedRes.statusCodes[0] === STATUS_CODE.HARD_SPLIT,
            `PushMergedData split expected exact PbPushMergedDataSplitPartitionInfo indexes=[0] codes=[HARD_SPLIT], got indexes=[${mergedRes.splitPartitionIndexes.join(',')}] codes=[${mergedRes.statusCodes.join(',')}]`,
          );
        } finally {
          pushClient2.close();
        }

        const commitSplitEpoch = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [-1],
          epoch: 1,
        });
        assertStatus(commitSplitEpoch.status, STATUS_CODE.SUCCESS, 'CommitFiles(epoch 1 HARD_SPLIT commit)');
        assert(commitSplitEpoch.committedPrimaryIds.includes('0-0'), 'Split partition 0-0 must commit on epoch 1');

        const lateSplitPushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const lateSplitRes = await pushData(
            lateSplitPushClient,
            { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, deterministicPayload('late-hard-split', 256)) },
            ctx.timeoutMs,
          );
          assertStatus(
            lateSplitRes.status,
            STATUS_CODE.HARD_SPLIT,
            'Late PushData to HARD_SPLIT committed partition while mapAttempts[0]==-1',
          );
        } finally {
          lateSplitPushClient.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-1', '1-0', '2-0', '3-0'],
          mapAttempts: [0],
          epoch: 2,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(split epochs)');
        for (const id of ['0-1', '1-0', '2-0', '3-0']) {
          assert(commit.committedPrimaryIds.includes(id), `Split partition ${id} must commit`);
        }

        const fetchClient = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const open0 = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(0-0-0) failed',
          );
          assertBytesEqual(Buffer.concat(epoch0Batches), await readAllChunks(fetchClient, open0, ctx.timeoutMs), 'epoch0 pre-split fetched bytes');

          const open1 = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '0-1-0' }, ctx.timeoutMs),
            'OpenStream(0-1-0) failed',
          );
          assertBytesEqual(splitBatch, await readAllChunks(fetchClient, open1, ctx.timeoutMs), 'epoch1 fetched bytes');

          const openSoft = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '1-0-0' }, ctx.timeoutMs),
            'OpenStream(soft 1-0-0) failed',
          );
          assertBytesEqual(Buffer.concat(softBatches), await readAllChunks(fetchClient, openSoft, ctx.timeoutMs), 'SOFT_SPLIT persisted all batches');

          const openMergedSplit = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '2-0-0' }, ctx.timeoutMs),
            'OpenStream(merged split 2-0-0) failed',
          );
          assertBytesEqual(
            Buffer.concat(mergedPreBatches),
            await readAllChunks(fetchClient, openMergedSplit, ctx.timeoutMs),
            'PushMergedData HARD_SPLIT partition 2-0 excluded rejected batch',
          );

          const openMergedOk = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '3-0-0' }, ctx.timeoutMs),
            'OpenStream(merged ok 3-0-0) failed',
          );
          assertBytesEqual(mergedOkBatch, await readAllChunks(fetchClient, openMergedOk, ctx.timeoutMs), 'PushMergedData non-split partition 3-0 bytes');
        } finally {
          fetchClient.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'HARD_SPLIT rotation, SOFT_SPLIT persistence, and PushMergedData PbPushMergedDataSplitPartitionInfo verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'cpp-v2-serde-and-packed-reserve',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const w1 = await harness.startWorker({ id: 'worker1', prefix: 'worker1' });
        const w2 = await harness.startWorker({ id: 'worker2', prefix: 'worker2' });
        const appId = 'oracle-v2-serde';
        const shuffleId = 15;
        const shuffleKey = `${appId}-${shuffleId}`;

        const r0 = makePartitionLocation(w2, { id: 0, epoch: 0, mode: 1 });
        const p0 = makePartitionLocation(w1, { id: 0, epoch: 0, mode: 0, peer: r0 });
        const rSolo = makePartitionLocation(w1, { id: 1, epoch: 0, mode: 1 });
        const reserve1 = await reserveSlots(
          w1.ports.rpc,
          {
            applicationId: appId,
            shuffleId,
            packedLocations: [p0, rSolo],
            partitionType: PARTITION_TYPE.REDUCE,
          },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assertStatus(reserve1.status, STATUS_CODE.SUCCESS, 'ReserveSlots(V2 + packedLocations primary+peer+replica)');
        const reserve2 = await reserveSlots(
          w2.ports.rpc,
          {
            applicationId: appId,
            shuffleId,
            packedLocations: [r0],
            partitionType: PARTITION_TYPE.REDUCE,
          },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assertStatus(reserve2.status, STATUS_CODE.SUCCESS, 'ReserveSlots(V2 + packedLocations replica)');

        const batch = buildBatch(0, 0, 0, deterministicPayload('v2-packed-payload', 4096));
        const pushClient = await openConnection(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(V2 packed replicated)',
          );
        } finally {
          pushClient.close();
        }

        const commit1 = await commitFiles(
          w1.ports.rpc,
          { applicationId: appId, shuffleId, primaryIds: ['0-0'], replicaIds: ['1-0'], mapAttempts: [0], epoch: 1 },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assertStatus(commit1.status, STATUS_CODE.SUCCESS, 'CommitFiles(V2 epoch 1 worker1)');
        assert(commit1.committedPrimaryIds.includes('0-0'), 'CommitFiles(V2) missing 0-0');

        const commit2 = await commitFiles(
          w2.ports.rpc,
          { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assertStatus(commit2.status, STATUS_CODE.SUCCESS, 'CommitFiles(V2 epoch 1 worker2)');
        assert(commit2.committedReplicaIds.includes('0-0'), 'CommitFiles(V2 worker2) missing replica 0-0');

        const commitDup = await commitFiles(
          w1.ports.rpc,
          { applicationId: appId, shuffleId, primaryIds: ['0-0'], replicaIds: ['1-0'], mapAttempts: [0], epoch: 1 },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assertStatus(commitDup.status, STATUS_CODE.SUCCESS, 'CommitFiles(V2 idempotent retry)');
        assert(commitDup.committedPrimaryIds.includes('0-0'), 'Idempotent CommitFiles retry missing 0-0');

        const commitUnknown = await commitFiles(
          w1.ports.rpc,
          { applicationId: appId, shuffleId: 999, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assertStatus(commitUnknown.status, STATUS_CODE.SHUFFLE_UNREGISTERED, 'CommitFiles(unknown shuffle)');

        const v2Targets: Array<[string, WorkerHandle, string]> = [
          ['V2 packed primary', w1, '0-0-0'],
          ['V2 packed peer replica', w2, '0-0-1'],
        ];
        for (const [label, targetWorker, fileName] of v2Targets) {
          const fetchClient = await openConnection(targetWorker.ports.fetch, { timeoutMs: ctx.timeoutMs });
          try {
            const opened = requireOpenStream(
              await openStream(fetchClient, { shuffleKey, fileName }, ctx.timeoutMs),
              `OpenStream(${label}) failed`,
            );
            assertBytesEqual(batch, await readAllChunks(fetchClient, opened, ctx.timeoutMs), `${label} fetched bytes`);
          } finally {
            fetchClient.close();
          }
        }

        const destroyShuffleKey = `${appId}-16`;
        assertStatus(
          (
            await reserveSlots(
              w1.ports.rpc,
              {
                applicationId: appId,
                shuffleId: 16,
                packedLocations: [makePartitionLocation(w1, { id: 0, epoch: 0 })],
              },
              { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(V2 destroy target)',
        );
        const destroy = await destroyWorkerSlots(
          w1.ports.rpc,
          { shuffleKey: destroyShuffleKey, primaryLocations: ['0-0'] },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assertStatus(destroy.status, STATUS_CODE.SUCCESS, 'DestroyWorkerSlots(V2)');
        const postDestroyPush = await openConnection(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const afterDestroy = await pushData(
            postDestroyPush,
            { shuffleKey: destroyShuffleKey, partitionUniqueId: '0-0', body: batch },
            ctx.timeoutMs,
          );
          assert(
            afterDestroy.status !== STATUS_CODE.SUCCESS,
            `PushData to destroyed slot must not succeed (got SUCCESS)`,
          );
        } finally {
          postDestroyPush.close();
        }
        const commitDestroyed = await commitFiles(
          w1.ports.rpc,
          { applicationId: appId, shuffleId: 16, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
          { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
        );
        assert(
          !commitDestroyed.committedPrimaryIds.includes('0-0'),
          `Destroyed slot 0-0 must not commit (got status=${commitDestroyed.status} committed=[${commitDestroyed.committedPrimaryIds.join(',')}])`,
        );
        assertNoMasterValidationErrors(ctx);
        return 'V2 (0xff) serde, PbPackedPartitionLocationsPair (peer+replica), idempotent CommitFiles, SHUFFLE_UNREGISTERED, and verified DestroyWorkerSlots passed';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'map-partition-credit-flow',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({ id: 'worker', prefix: 'worker' });
        const appId = 'oracle-map-credit';
        const shuffleId = 5;
        const shuffleKey = `${appId}-${shuffleId}`;

        const loc = makePartitionLocation(worker, { id: 0, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [loc],
              partitionType: PARTITION_TYPE.MAP,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(MAP)',
        );

        const r0 = deterministicPayload('map-sub0-r0', 4096);
        const r1 = deterministicPayload('map-sub1-r0', 4096);
        const rBroadcast = deterministicPayload('map-bcast-r1', 2048);

        const pushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          await mapPartitionHandshake(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 },
            ctx.timeoutMs,
          );
          await mapPartitionRegionStart(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false },
            ctx.timeoutMs,
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, r0) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'Map PushData(sub=0)',
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, r1) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'Map PushData(sub=1)',
          );
          await mapPartitionRegionFinish(pushClient, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);

          await mapPartitionRegionStart(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 1, isBroadcast: true },
            ctx.timeoutMs,
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 2, rBroadcast) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'Map PushData(broadcast)',
          );
          await mapPartitionRegionFinish(pushClient, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
        } finally {
          pushClient.close();
        }

        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(MAP)',
        );

        const fetchClient = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(
              fetchClient,
              { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 0 },
              ctx.timeoutMs,
            ),
            'Map OpenStream failed',
          );
          const streamId = opened.streamId;
          const received: Buffer[] = [];
          let creditsAdded = 0;
          let ended = false;

          const holdDeadline = Date.now() + 300;
          while (Date.now() < holdDeadline) {
            const remaining = Math.max(10, holdDeadline - Date.now());
            let frame: Buffer;
            try {
              frame = await fetchClient.readFrame(remaining);
            } catch (error) {
              if (error instanceof MismatchError && error.message.startsWith('Timed out')) break;
              throw error;
            }
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
              continue;
            } else if (decoded.frameType === FRAME_TYPE.READ_DATA || decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
              throw new MismatchError('Worker sent READ_DATA while initialCredit=0 before any ReadAddCredit');
            } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
              continue;
            } else {
              throw new MismatchError(`Unexpected frame while credit=0: ${summarizeFrame(frame)}`);
            }
          }

          await sendReadAddCredit(fetchClient, { streamId, credit: 1 });
          creditsAdded += 1;

          while (!ended) {
            const frame = await fetchClient.readFrame(ctx.timeoutMs);
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.READ_DATA) {
              const rd = decodeReadDataFrame(frame);
              assert(rd.streamId === streamId, `READ_DATA streamId ${rd.streamId} != ${streamId}`);
              received.push(rd.body);
              await sendReadAddCredit(fetchClient, { streamId, credit: 1 });
              creditsAdded += 1;
            } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
              const ann = decodeBacklogAnnouncementFrame(frame);
              if (ann.backlog > 0) {
                await sendReadAddCredit(fetchClient, { streamId, credit: ann.backlog });
                creditsAdded += 1;
              }
            } else if (decoded.frameType === FRAME_TYPE.RPC_REQUEST) {
              const rpc = decodeRpcRequestFrame(frame);
              const inner = decodeRpcContent(rpc.body);
              if (inner.kind === 'transport' && inner.messageType === MESSAGE_TYPE.BUFFER_STREAM_END) {
                const endMsg = decodeProto(PbBufferStreamEndSchema, inner.payload);
                assert(endMsg.streamId === streamId, 'BUFFER_STREAM_END streamId mismatch');
                ended = true;
              } else {
                throw new MismatchError(`Unexpected credit-stream RPC_REQUEST: ${summarizeFrame(frame)}`);
              }
            } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
              continue;
            } else if (decoded.frameType === FRAME_TYPE.TRANSPORTABLE_ERROR) {
              const err = decodeTransportableErrorFrame(frame);
              throw new MismatchError(`Credit stream received TRANSPORTABLE_ERROR (streamId=${err.streamId}): ${err.errorMessage}`);
            } else if (decoded.frameType === FRAME_TYPE.BUFFER_STREAM_END) {
              ended = true;
            } else {
              throw new MismatchError(`Unexpected credit-stream frame: ${summarizeFrame(frame)}`);
            }
          }
          await sendBufferStreamEnd(fetchClient, { streamType: StreamType.CreditStream, streamId });
          const allBytes = Buffer.concat(received);
          assert(allBytes.length >= r1.length + rBroadcast.length, `Credit stream returned too few bytes: ${allBytes.length}`);
          assert(allBytes.includes(r1), 'Credit stream missing subpartition 1 payload');
          assert(allBytes.includes(rBroadcast), 'Credit stream missing broadcast region payload');
          assert(!allBytes.includes(r0), 'Credit stream for subpartition [1,1] leaked subpartition 0 payload');
          assert(creditsAdded >= 2, 'Credit flow did not exercise ReadAddCredit');
        } finally {
          fetchClient.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'map partition subpartition [1,1] filtering, broadcast delivery, and strict initialCredit=0 backpressure verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'map-partition-segment-granularity',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({ id: 'worker', prefix: 'worker' });
        const appId = 'oracle-map-segment';
        const shuffleId = 17;
        const shuffleKey = `${appId}-${shuffleId}`;

        const primaryLoc = makePartitionLocation(worker, { id: 0, epoch: 0, mode: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [primaryLoc],
              partitionType: PARTITION_TYPE.MAP,
              isSegmentGranularityVisible: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(segment map primary)',
        );

        const seg0Sub0 = Buffer.concat([Buffer.from([1]), deterministicPayload('seg0-sub0', 2047)]);
        const seg0Sub1 = Buffer.concat([Buffer.from([1]), deterministicPayload('seg0-sub1', 2047)]);
        const endOfSegmentMarker = Buffer.from([7, 0, 0, 0]);
        const seg1Sub1 = Buffer.concat([Buffer.from([1]), deterministicPayload('seg1-sub1', 2047)]);

        const pushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          await mapPartitionHandshake(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 },
            ctx.timeoutMs,
          );
          await mapPartitionRegionStart(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false },
            ctx.timeoutMs,
          );
          await mapPartitionSegmentStart(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 0, segmentId: 0 },
            ctx.timeoutMs,
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, seg0Sub0) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'Segment Map PushData(sub=0, seg=0)',
          );
          await mapPartitionSegmentStart(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 1, segmentId: 0 },
            ctx.timeoutMs,
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, seg0Sub1) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'Segment Map PushData(sub=1, seg=0)',
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 2, endOfSegmentMarker) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'Segment Map PushData(sub=1, end-of-segment 0)',
          );
          await mapPartitionSegmentStart(
            pushClient,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 1, segmentId: 1 },
            ctx.timeoutMs,
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 3, seg1Sub1) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'Segment Map PushData(sub=1, seg=1)',
          );
          await mapPartitionRegionFinish(pushClient, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
        } finally {
          pushClient.close();
        }

        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(segment map)',
        );

        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(
              fc,
              { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 4 },
              ctx.timeoutMs,
            ),
            'Segment Map OpenStream failed',
          );
          const streamId = opened.streamId;

          const gateDeadline = Date.now() + 250;
          while (Date.now() < gateDeadline) {
            const remaining = Math.max(10, gateDeadline - Date.now());
            let frame: Buffer;
            try {
              frame = await fc.readFrame(remaining);
            } catch (error) {
              if (error instanceof MismatchError && error.message.startsWith('Timed out')) break;
              throw error;
            }
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT || decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
              continue;
            }
            if (decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA || decoded.frameType === FRAME_TYPE.READ_DATA) {
              throw new MismatchError('Worker sent segment data before NotifyRequiredSegment');
            }
            throw new MismatchError(`Unexpected frame before NotifyRequiredSegment: ${summarizeFrame(frame)}`);
          }

          await sendNotifyRequiredSegment(fc, { streamId, subPartitionId: 1, requiredSegmentId: 0 });
          const seg0Received: Buffer[] = [];
          let sawSubPartitionFrame = false;
          const seg0Deadline = Date.now() + ctx.timeoutMs;
          while (Date.now() < seg0Deadline) {
            let frame: Buffer;
            try {
              frame = await fc.readFrame(300);
            } catch (error) {
              if (error instanceof MismatchError && error.message.startsWith('Timed out')) {
                if (Buffer.concat(seg0Received).includes(seg0Sub1)) break;
                continue;
              }
              throw error;
            }
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
              const srd = decodeSubPartitionReadDataFrame(frame);
              assert(srd.streamId === streamId, 'SUBPARTITION_READ_DATA streamId mismatch');
              assert(srd.subPartitionId === 1, `Expected subPartitionId=1, got ${srd.subPartitionId}`);
              sawSubPartitionFrame = true;
              seg0Received.push(srd.body);
              await sendReadAddCredit(fc, { streamId, credit: 1 });
            } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
              const ann = decodeBacklogAnnouncementFrame(frame);
              if (ann.backlog > 0) await sendReadAddCredit(fc, { streamId, credit: ann.backlog });
            } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
              continue;
            } else {
              throw new MismatchError(`Unexpected segment 0 frame: ${summarizeFrame(frame)}`);
            }
          }
          const seg0Bytes = Buffer.concat(seg0Received);
          assert(seg0Bytes.includes(seg0Sub1), 'Missing segment 0 payload for subpartition 1');
          assert(!seg0Bytes.includes(seg1Sub1), 'Worker sent segment 1 payload before NotifyRequiredSegment(1)');

          await sendNotifyRequiredSegment(fc, { streamId, subPartitionId: 1, requiredSegmentId: 1 });
          const seg1Received: Buffer[] = [];
          let ended = false;
          while (!ended) {
            const frame = await fc.readFrame(ctx.timeoutMs);
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
              const srd = decodeSubPartitionReadDataFrame(frame);
              assert(srd.streamId === streamId, 'SUBPARTITION_READ_DATA streamId mismatch');
              assert(srd.subPartitionId === 1, `Expected subPartitionId=1, got ${srd.subPartitionId}`);
              sawSubPartitionFrame = true;
              seg1Received.push(srd.body);
              await sendReadAddCredit(fc, { streamId, credit: 1 });
            } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
              const ann = decodeBacklogAnnouncementFrame(frame);
              if (ann.backlog > 0) await sendReadAddCredit(fc, { streamId, credit: ann.backlog });
            } else if (decoded.frameType === FRAME_TYPE.RPC_REQUEST) {
              const rpc = decodeRpcRequestFrame(frame);
              const inner = decodeRpcContent(rpc.body);
              if (inner.kind === 'transport' && inner.messageType === MESSAGE_TYPE.BUFFER_STREAM_END) {
                ended = true;
              } else {
                throw new MismatchError(`Unexpected segment 1 RPC_REQUEST: ${summarizeFrame(frame)}`);
              }
            } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
              continue;
            } else if (decoded.frameType === FRAME_TYPE.BUFFER_STREAM_END) {
              ended = true;
            } else {
              throw new MismatchError(`Unexpected segment 1 frame: ${summarizeFrame(frame)}`);
            }
          }
          await sendBufferStreamEnd(fc, { streamType: StreamType.CreditStream, streamId });
          assert(sawSubPartitionFrame, 'Expected SUBPARTITION_READ_DATA frames for segment-visible map partition');
          const seg1Bytes = Buffer.concat(seg1Received);
          assert(seg1Bytes.includes(seg1Sub1), 'Missing segment 1 payload for subpartition 1');
          assert(!seg0Bytes.includes(seg0Sub0) && !seg1Bytes.includes(seg0Sub0), 'Leaked subpartition 0 payload');
        } finally {
          fc.close();
        }

        const fcMulti = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const multiOpen = requireOpenStream(
            await openStream(
              fcMulti,
              { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 1, initialCredit: 8 },
              ctx.timeoutMs,
            ),
            'Multi-subpartition [0,1] OpenStream failed',
          );
          const multiStreamId = multiOpen.streamId;
          await sendNotifyRequiredSegment(fcMulti, { streamId: multiStreamId, subPartitionId: 0, requiredSegmentId: 0 });
          await sendNotifyRequiredSegment(fcMulti, { streamId: multiStreamId, subPartitionId: 1, requiredSegmentId: 0 });
          const sub0Buffers: Buffer[] = [];
          const sub1Buffers: Buffer[] = [];
          const bySub = new Map<number, Buffer[]>([[0, sub0Buffers], [1, sub1Buffers]]);
          let notifiedSeg1 = false;
          let multiEnded = false;
          while (!multiEnded) {
            let frame: Buffer;
            try {
              frame = await fcMulti.readFrame(350);
            } catch (error) {
              if (error instanceof MismatchError && error.message.startsWith('Timed out')) {
                if (!notifiedSeg1 && Buffer.concat(sub1Buffers).includes(seg0Sub1)) {
                  notifiedSeg1 = true;
                  await sendNotifyRequiredSegment(fcMulti, { streamId: multiStreamId, subPartitionId: 1, requiredSegmentId: 1 });
                  continue;
                }
                throw error;
              }
              throw error;
            }
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
              const srd = decodeSubPartitionReadDataFrame(frame);
              assert(srd.streamId === multiStreamId, 'Multi-subpartition SUBPARTITION_READ_DATA streamId mismatch');
              const bucket = bySub.get(srd.subPartitionId);
              assert(bucket !== undefined, `Unexpected subPartitionId=${srd.subPartitionId}`);
              bucket.push(srd.body);
              await sendReadAddCredit(fcMulti, { streamId: multiStreamId, credit: 1 });
            } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
              const ann = decodeBacklogAnnouncementFrame(frame);
              if (ann.backlog > 0) await sendReadAddCredit(fcMulti, { streamId: multiStreamId, credit: ann.backlog });
            } else if (decoded.frameType === FRAME_TYPE.RPC_REQUEST) {
              const rpc = decodeRpcRequestFrame(frame);
              const inner = decodeRpcContent(rpc.body);
              if (inner.kind === 'transport' && inner.messageType === MESSAGE_TYPE.BUFFER_STREAM_END) {
                multiEnded = true;
              } else {
                throw new MismatchError(`Unexpected multi-subpartition RPC_REQUEST: ${summarizeFrame(frame)}`);
              }
            } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
              continue;
            } else if (decoded.frameType === FRAME_TYPE.BUFFER_STREAM_END) {
              multiEnded = true;
            } else {
              throw new MismatchError(`Unexpected multi-subpartition frame: ${summarizeFrame(frame)}`);
            }
          }
          await sendBufferStreamEnd(fcMulti, { streamType: StreamType.CreditStream, streamId: multiStreamId });
          assert(Buffer.concat(sub0Buffers).includes(seg0Sub0), 'Multi-subpartition [0,1] missing subPartitionId=0 payload');
          const sub1All = Buffer.concat(sub1Buffers);
          assert(sub1All.includes(seg0Sub1) && sub1All.includes(seg1Sub1), 'Multi-subpartition [0,1] missing subPartitionId=1 payloads');
        } finally {
          fcMulti.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'segment-granular map partition (SegmentStart, NotifyRequiredSegment 0->1 gating, single & multi-subpartition SUBPARTITION_READ_DATA) verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'memory-hdd-ssd-tiering',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const baseDir = await harness.ensureWorkDir();
        const ssdDir = join(baseDir, 'tier-ssd');
        const hddDir = join(baseDir, 'tier-hdd');
        await mkdir(ssdDir, { recursive: true });
        await mkdir(hddDir, { recursive: true });

        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          storageDir: ssdDir,
          extraProps: {
            'celeborn.worker.storage.dirs': `${ssdDir}:disktype=SSD,${hddDir}:disktype=HDD`,
            'celeborn.storage.availableTypes': 'MEMORY,SSD,HDD',
            'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
            'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
            'celeborn.worker.directMemoryRatioToResume': '0.7',
            'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
            'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
            'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
            'celeborn.worker.storage.createFilePolicy': 'MEMORY,SSD,HDD',
            'celeborn.worker.storage.evictFilePolicy': 'MEMORY,SSD,HDD',
            'celeborn.metrics.enabled': 'true',
            'celeborn.metrics.conf.*.sink.prometheusServlet.class':
              'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
          },
        });

        const appId = 'oracle-tiering';
        const shuffleId = 6;
        const shuffleKey = `${appId}-${shuffleId}`;
        const pSmall = makePartitionLocation(worker, {
          id: 0,
          epoch: 0,
          storageInfo: {
            type: STORAGE_TYPE.MEMORY,
            mountPoint: worker.mountPoint ?? '/',
            availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
          },
        });
        const pLarge = makePartitionLocation(worker, {
          id: 1,
          epoch: 0,
          storageInfo: {
            type: STORAGE_TYPE.MEMORY,
            mountPoint: worker.mountPoint ?? '/',
            availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
          },
        });

        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [pSmall, pLarge],
              availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(tiering)',
        );

        const smallBatch = buildBatch(0, 0, 0, deterministicPayload('mem-small', 1024));
        const largeBatchA = buildBatch(0, 0, 1, deterministicPayload('evict-large-a', 20480));
        const largeBatchB = buildBatch(0, 0, 2, deterministicPayload('evict-large-b', 12288));

        const pushClient = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: smallBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(small memory)',
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchA }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(large evict part A)',
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchB }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(large evict part B)',
          );
        } finally {
          pushClient.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0', '1-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(tiering)');
        const smallStorage = commit.committedPrimaryStorageInfos['0-0'];
        assert(
          smallStorage?.type === STORAGE_TYPE.MEMORY,
          `Expected committedPrimaryStorageInfos[0-0] type MEMORY (${STORAGE_TYPE.MEMORY}), got ${smallStorage?.type}`,
        );
        const largeStorage = commit.committedPrimaryStorageInfos['1-0'];
        assert(
          largeStorage?.type === STORAGE_TYPE.SSD || largeStorage?.type === STORAGE_TYPE.HDD,
          `Expected committedPrimaryStorageInfos[1-0] type SSD (${STORAGE_TYPE.SSD}) or HDD (${STORAGE_TYPE.HDD}), got ${largeStorage?.type}`,
        );

        const fetchClient = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const open0 = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(small) failed',
          );
          assertBytesEqual(smallBatch, await readAllChunks(fetchClient, open0, ctx.timeoutMs), 'memory-resident partition');

          const open1 = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '1-0-0' }, ctx.timeoutMs),
            'OpenStream(evicted) failed',
          );
          assertBytesEqual(
            Buffer.concat([largeBatchA, largeBatchB]),
            await readAllChunks(fetchClient, open1, ctx.timeoutMs),
            'evicted partition',
          );
        } finally {
          fetchClient.close();
        }

        const diskFiles = [...(await listFilesRecursive(ssdDir)), ...(await listFilesRecursive(hddDir))];
        assert(diskFiles.length >= 1, 'Expected evicted partition file on SSD/HDD disk tier');

        const prom = await httpRequest(worker.ports.http, { method: 'GET', path: '/metrics/prometheus' }, ctx.timeoutMs);
        assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
        const samples = parsePrometheusMetrics(prom.body);
        const evicted = samples.find(s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedLocalFileCount_Value');
        assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted file metric >= 1');
        assertNoMasterValidationErrors(ctx);
        return 'MEMORY/SSD/HDD tiering, direct memory read, eviction to disk, and eviction metrics verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'replication-two-workers',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const w1 = await harness.startWorker({
          id: 'worker1',
          prefix: 'worker1',
          extraProps: {
            'celeborn.metrics.enabled': 'true',
            'celeborn.metrics.conf.*.sink.prometheusServlet.class':
              'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
          },
        });
        const w2 = await harness.startWorker({ id: 'worker2', prefix: 'worker2' });
        const appId = 'oracle-replication';
        const shuffleId = 7;
        const shuffleKey = `${appId}-${shuffleId}`;

        const replicaLoc = makePartitionLocation(w2, { id: 0, epoch: 0, mode: 1 });
        const primaryLoc = makePartitionLocation(w1, { id: 0, epoch: 0, mode: 0, peer: replicaLoc });

        assertStatus(
          (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [primaryLoc] })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(worker1 primary)',
        );
        assertStatus(
          (await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [replicaLoc] })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(worker2 replica)',
        );

        const b0 = buildBatch(0, 0, 0, deterministicPayload('rep-0', 2048));
        const b1 = buildBatch(0, 0, 1, deterministicPayload('rep-1', 16384));
        const b2 = buildBatch(0, 0, 2, deterministicPayload('rep-2', 4096));

        const pushClient = await openConnection(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: b0 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(replicated b0)',
          );
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: b1 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(replicated b1)',
          );
          assertStatus(
            (
              await pushMergedData(
                pushClient,
                { shuffleKey, partitionUniqueIds: ['0-0'], batchOffsets: [0], body: b2 },
                ctx.timeoutMs,
              )
            ).status,
            STATUS_CODE.SUCCESS,
            'PushMergedData(replicated b2)',
          );
        } finally {
          pushClient.close();
        }

        const commit1 = await commitFiles(w1.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        const commit2 = await commitFiles(w2.ports.rpc, {
          applicationId: appId,
          shuffleId,
          replicaIds: ['0-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commit1.status, STATUS_CODE.SUCCESS, 'CommitFiles(worker1)');
        assertStatus(commit2.status, STATUS_CODE.SUCCESS, 'CommitFiles(worker2)');

        const expected = Buffer.concat([b0, b1, b2]);
        const replicationTargets: Array<[string, WorkerHandle, string]> = [
          ['worker1 primary', w1, `${primaryLoc.id}-${primaryLoc.epoch}-${primaryLoc.mode}`],
          ['worker2 replica', w2, `${replicaLoc.id}-${replicaLoc.epoch}-${replicaLoc.mode}`],
        ];
        for (const [label, worker, fileName] of replicationTargets) {
          const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
          try {
            const opened = requireOpenStream(
              await openStream(fc, { shuffleKey, fileName }, ctx.timeoutMs),
              `OpenStream(${label}) failed`,
            );
            const actual = await readAllChunks(fc, opened, ctx.timeoutMs);
            assertBytesEqual(expected, actual, `${label} replicated bytes (no double delivery)`);
          } finally {
            fc.close();
          }
        }

        const replica2Loc = makePartitionLocation(w2, { id: 1, epoch: 0, mode: 1 });
        const primary2Loc = makePartitionLocation(w1, { id: 1, epoch: 0, mode: 0, peer: replica2Loc });
        assertStatus(
          (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [primary2Loc] })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(worker1 fail-replica)',
        );
        await stopProcessGroup(w2.child);

        const pushFailClient = await openConnection(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const res = await pushData(
            pushFailClient,
            { shuffleKey, partitionUniqueId: '1-0', body: buildBatch(0, 0, 9, deterministicPayload('rep-fail', 512)) },
            ctx.timeoutMs,
          );
          assert(
            res.status !== STATUS_CODE.SUCCESS,
            'Expected replica failure status when peer worker2 is down, got SUCCESS',
          );
        } finally {
          pushFailClient.close();
        }

        const unavailable = await httpRequest(
          w1.ports.http,
          { method: 'GET', path: '/api/v1/workers/unavailable_peers' },
          ctx.timeoutMs,
        );
        const unavailableJson = isRecord(unavailable.json) ? unavailable.json : null;
        const peers = unavailableJson && Array.isArray(unavailableJson.peers) ? unavailableJson.peers : null;
        assert(
          unavailable.status === 200 &&
            unavailable.contentType === 'application/json' &&
            peers !== null,
          `GET /api/v1/workers/unavailable_peers failed: ${unavailable.status} ${unavailable.body}`,
        );
        const foundPeer = peers.some(
          p =>
            isRecord(p) &&
            typeof p.timestamp === 'number' &&
            p.timestamp > 0 &&
            isRecord(p.worker) &&
            typeof p.worker.host === 'string' &&
            p.worker.host.length > 0 &&
            p.worker.rpcPort === w2.ports.rpc &&
            p.worker.replicatePort === w2.ports.replicate,
        );
        assert(
          foundPeer,
          `Expected WorkerTimestampData { worker: WorkerData, timestamp } for stopped worker2 in /api/v1/workers/unavailable_peers, got ${unavailable.body}`,
        );

        const prom = await httpRequest(w1.ports.http, { method: 'GET', path: '/metrics/prometheus' }, ctx.timeoutMs);
        assert(prom.status === 200, `GET /metrics/prometheus on worker1 failed: ${prom.status}`);
        const samples = parsePrometheusMetrics(prom.body);
        const failMetric = samples
          .filter(
            s =>
              s.name === 'metrics_ReplicateDataCreateConnectionFailCount_Count' ||
              s.name === 'metrics_ReplicateDataFailCount_Count' ||
              s.name === 'metrics_ReplicateDataWriteFailCount_Count',
          )
          .reduce((acc, s) => acc + (typeof s.value === 'number' ? s.value : 0), 0);
        assert(failMetric >= 1, `Expected Prometheus replica failure counter >= 1 after peer failure, got ${failMetric}`);
        assertNoMasterValidationErrors(ctx);
        return 'live worker1->worker2 replication (no double delivery), unavailable_peers tracking, and replica failure metrics verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'crash-recovery-durability',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const baseDir = await harness.ensureWorkDir();
        const storageDir = join(baseDir, 'crash-storage');
        const recoveryDir = join(baseDir, 'crash-recovery');
        await mkdir(storageDir, { recursive: true });
        await mkdir(recoveryDir, { recursive: true });

        const recoveryProps = {
          'celeborn.worker.graceful.shutdown.enabled': 'true',
          'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
          'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval': '50ms',
          'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync': 'true',
          'celeborn.worker.heartbeat.timeout': '2000',
        };
        const w1 = await harness.startWorker({
          id: 'worker-before-crash',
          prefix: 'worker',
          storageDir,
          recoveryDir,
          extraProps: recoveryProps,
        });

        const appId = 'oracle-crash';
        const committedKey = `${appId}-1`;
        const uncommittedKey = `${appId}-2`;
        const mapKey = `${appId}-3`;
        const expiredKey = `${appId}-4`;

        assertStatus(
          (
            await reserveSlots(w1.ports.rpc, {
              applicationId: appId,
              shuffleId: 1,
              primaryLocations: [makePartitionLocation(w1, { id: 0, epoch: 0 })],
              rangeReadFilter: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(committed)',
        );
        assertStatus(
          (
            await reserveSlots(w1.ports.rpc, {
              applicationId: appId,
              shuffleId: 2,
              primaryLocations: [makePartitionLocation(w1, { id: 0, epoch: 0 })],
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(uncommitted)',
        );
        const testMapRecovery = !ctx.workerLauncher;
        if (testMapRecovery) {
          assertStatus(
            (
              await reserveSlots(w1.ports.rpc, {
                applicationId: appId,
                shuffleId: 3,
                primaryLocations: [makePartitionLocation(w1, { id: 0, epoch: 0 })],
                partitionType: PARTITION_TYPE.MAP,
              })
            ).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(committed map)',
          );
        }
        assertStatus(
          (
            await reserveSlots(w1.ports.rpc, {
              applicationId: appId,
              shuffleId: 4,
              primaryLocations: [makePartitionLocation(w1, { id: 0, epoch: 0 })],
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(expired before crash)',
        );

        const m2Payload = deterministicPayload('durable-m2', 6144);
        const m0Payload = deterministicPayload('durable-m0', 6144);
        const m1Payload = deterministicPayload('durable-m1', 6144);
        const committedBatches = [
          buildBatch(2, 0, 0, m2Payload),
          buildBatch(0, 0, 0, m0Payload),
          buildBatch(1, 0, 0, m1Payload),
        ];
        const committedAll = Buffer.concat(committedBatches);
        const uncommittedBatch = buildBatch(0, 0, 0, deterministicPayload('ephemeral-uncommitted', 4096));
        const mapSub0 = deterministicPayload('durable-map-sub0', 2048);
        const mapSub1 = deterministicPayload('durable-map-sub1', 2048);
        const expiredBatch = buildBatch(0, 0, 0, deterministicPayload('expired-before-crash', 2048));

        const pushClient = await openConnection(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          for (const batch of committedBatches) {
            assertStatus(
              (await pushData(pushClient, { shuffleKey: committedKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
              STATUS_CODE.SUCCESS,
              'PushData(committed)',
            );
          }
          assertStatus(
            (await pushData(pushClient, { shuffleKey: uncommittedKey, partitionUniqueId: '0-0', body: uncommittedBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(uncommitted)',
          );
          if (testMapRecovery) {
            await mapPartitionHandshake(
              pushClient,
              { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 },
              ctx.timeoutMs,
            );
            await mapPartitionRegionStart(
              pushClient,
              { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false },
              ctx.timeoutMs,
            );
            assertStatus(
              (await pushData(pushClient, { shuffleKey: mapKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, mapSub0) }, ctx.timeoutMs)).status,
              STATUS_CODE.SUCCESS,
              'PushData(map sub0)',
            );
            assertStatus(
              (await pushData(pushClient, { shuffleKey: mapKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, mapSub1) }, ctx.timeoutMs)).status,
              STATUS_CODE.SUCCESS,
              'PushData(map sub1)',
            );
            await mapPartitionRegionFinish(pushClient, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
          }
          assertStatus(
            (await pushData(pushClient, { shuffleKey: expiredKey, partitionUniqueId: '0-0', body: expiredBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(expired before crash)',
          );
        } finally {
          pushClient.close();
        }

        assertStatus(
          (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 1, primaryIds: ['0-0'], mapAttempts: [0, 0, 0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(reduce before SIGKILL)',
        );
        if (testMapRecovery) {
          assertStatus(
            (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 3, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
            STATUS_CODE.SUCCESS,
            'CommitFiles(map before SIGKILL)',
          );
        }
        assertStatus(
          (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(expiring before SIGKILL)',
        );
        ctx.masters.addExpiredShuffle(expiredKey);
        const expireDeadline = Date.now() + 8000;
        let expiredCleanedBeforeCrash = false;
        while (Date.now() < expireDeadline) {
          const fcCheck = await openConnection(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
          try {
            const checkRes = await openStream(fcCheck, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs);
            if (!checkRes.ok) {
              expiredCleanedBeforeCrash = true;
              break;
            }
          } finally {
            fcCheck.close();
          }
          await delay(100);
        }
        assert(expiredCleanedBeforeCrash, `Expiring shuffle ${expiredKey} was not cleaned up before SIGKILL`);
        if (ctx.workerLauncher) await delay(250);

        sendSignalToWorker(w1, 'SIGKILL');
        const exited = await waitForExitOrTimeout(w1.child, 5000);
        assert(exited && w1.exit?.signal === 'SIGKILL', 'Worker did not terminate with SIGKILL');

        const recoveryFiles = await listFilesRecursive(recoveryDir);
        assert(recoveryFiles.length > 0, 'Expected recovery metadata under celeborn.worker.graceful.shutdown.recoverPath');
        const storageFiles = await listFilesRecursive(storageDir);
        assert(
          !storageFiles.some(file => file.endsWith('.redb') || file.includes('recovery')),
          `Recovery metadata must not be stored inside celeborn.worker.storage.dirs: ${storageFiles.join(', ')}`,
        );

        ctx.masters.reset();
        const w2 = await harness.startWorker({
          id: 'worker-after-crash',
          prefix: 'worker',
          storageDir,
          recoveryDir,
          extraProps: recoveryProps,
        });

        const fetchClient = await openConnection(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const okOpen = requireOpenStream(
            await openStream(fetchClient, { shuffleKey: committedKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'Committed partition lost after immediate SIGKILL + restart',
          );
          const recovered = await readAllChunks(fetchClient, okOpen, ctx.timeoutMs);
          assertBytesEqual(committedAll, recovered, 'recovered committed reduce partition');

          const subOpen = requireOpenStream(
            await openStream(
              fetchClient,
              { shuffleKey: committedKey, fileName: '0-0-0', startIndex: 1, endIndex: 2 },
              ctx.timeoutMs,
            ),
            'Recovered reduce partition sub-range [1,2) failed',
          );
          const subBatches = parseBatches(await readAllChunks(fetchClient, subOpen, ctx.timeoutMs));
          assert(
            subBatches.length === 1 && subBatches[0].mapId === 1,
            `Recovered sub-range [1,2) expected single mapId=1 batch, got [${subBatches.map(b => b.mapId).join(',')}]`,
          );
          assertBytesEqual(m1Payload, subBatches[0].payload, 'recovered sub-range [1,2) payload');

          const badOpen = await openStream(fetchClient, { shuffleKey: uncommittedKey, fileName: '0-0-0' }, ctx.timeoutMs);
          assert(!badOpen.ok, 'Uncommitted partition must be rejected after crash recovery');

          const resurrectedOpen = await openStream(fetchClient, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs);
          assert(!resurrectedOpen.ok, `Expired shuffle ${expiredKey} resurrected from recovery DB after SIGKILL + restart`);
        } finally {
          fetchClient.close();
        }
        if (testMapRecovery) {
          const mapFetchClient = await openConnection(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
          try {
            const mapOpen = requireOpenStream(
              await openStream(
                mapFetchClient,
                { shuffleKey: mapKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 4 },
                ctx.timeoutMs,
              ),
              'Committed map partition lost after immediate SIGKILL + restart',
            );
            const mapStreamId = mapOpen.streamId;
            const mapChunks: Buffer[] = [];
            let mapEnded = false;
            while (!mapEnded) {
              const frame = await mapFetchClient.readFrame(ctx.timeoutMs);
              const decoded = decodeFrame(frame);
              if (decoded.frameType === FRAME_TYPE.READ_DATA) {
                const rd = decodeReadDataFrame(frame);
                mapChunks.push(rd.body);
                await sendReadAddCredit(mapFetchClient, { streamId: mapStreamId, credit: 1 });
              } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
                const ann = decodeBacklogAnnouncementFrame(frame);
                if (ann.backlog > 0) await sendReadAddCredit(mapFetchClient, { streamId: mapStreamId, credit: ann.backlog });
              } else if (decoded.frameType === FRAME_TYPE.RPC_REQUEST) {
                const rpc = decodeRpcRequestFrame(frame);
                const inner = decodeRpcContent(rpc.body);
                if (inner.kind === 'transport' && inner.messageType === MESSAGE_TYPE.BUFFER_STREAM_END) mapEnded = true;
              } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
                continue;
              } else if (decoded.frameType === FRAME_TYPE.BUFFER_STREAM_END) {
                mapEnded = true;
              }
            }
            await sendBufferStreamEnd(mapFetchClient, { streamType: StreamType.CreditStream, streamId: mapStreamId });
            const mapRecovered = Buffer.concat(mapChunks);
            assert(mapRecovered.includes(mapSub1), 'Recovered map partition missing subpartition 1 payload');
            assert(!mapRecovered.includes(mapSub0), 'Recovered map partition leaked subpartition 0 payload');
          } finally {
            mapFetchClient.close();
          }
        }
        assertNoMasterValidationErrors(ctx);
        return 'immediate SIGKILL preserved reduce/sorted/map partitions, rejected uncommitted data, and prevented expired shuffle resurrection';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'ha-master-failover-and-expiry',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          masterListeners: ['master1-rpc', 'master2-rpc'],
          masterId: null,
          extraProps: {
            'celeborn.worker.heartbeat.timeout': '2000',
            'celeborn.rpc.askTimeout': '1s',
            'celeborn.rpc.lookupTimeout': '1s',
            'celeborn.masterClient.rpc.askTimeout': '1s',
          },
        });

        const initialRegs = ctx.masters.allRegistrations().filter(r => r.rpcPort === worker.ports.rpc);
        assert(initialRegs.length >= 1, 'Worker did not register with any HA master');
        const activeMaster = initialRegs[0].masterId;
        const standbyMaster = activeMaster === 'master1' ? 'master2' : 'master1';

        const appId = 'oracle-ha';
        const shuffleId = 8;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(HA)',
        );
        const batch = buildBatch(0, 0, 0, deterministicPayload('ha-data', 4096));
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(HA)',
          );
        } finally {
          pc.close();
        }
        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(HA)',
        );

        ctx.masters.disableMaster(activeMaster);
        await ctx.masters.waitFor(
          () => ctx.masters.registrationsFor(standbyMaster).some(r => r.rpcPort === worker.ports.rpc),
          Math.min(ctx.timeoutMs, 20000),
          `worker re-registration on ${standbyMaster} after ${activeMaster} failover`,
        );

        const fc1 = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(fc1, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'Post-failover fetch failed',
          );
          assertBytesEqual(batch, await readAllChunks(fc1, opened, ctx.timeoutMs), 'post-failover fetched bytes');
        } finally {
          fc1.close();
        }

        ctx.masters.addExpiredShuffle(shuffleKey);
        const workerKey = `127.0.0.1:${worker.ports.rpc}`;
        await ctx.masters.waitFor(
          () => ctx.masters.deliveredExpiredFor(workerKey).includes(shuffleKey),
          Math.min(ctx.timeoutMs, 15000),
          `heartbeat delivering expiredShuffleKey ${shuffleKey}`,
        );
        const standbyHeartbeats = ctx.masters.heartbeatsFor(standbyMaster).filter(hb => hb.rpcPort === worker.ports.rpc);
        assert(
          standbyHeartbeats.some(hb => hb.activeShuffleKeys.includes(shuffleKey)),
          `Expected HeartbeatFromWorker on ${standbyMaster} to report activeShuffleKeys containing ${shuffleKey}`,
        );

        const deadline = Date.now() + 5000;
        let expiredRejected = false;
        while (Date.now() < deadline) {
          const fc2 = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
          try {
            const res = await openStream(fc2, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs);
            if (!res.ok) {
              expiredRejected = true;
              break;
            }
          } finally {
            fc2.close();
          }
          await delay(100);
        }
        assert(expiredRejected, `Worker failed to clean up expired shuffle ${shuffleKey} after HeartbeatFromWorkerResponse`);
        const diskCleanDeadline = Date.now() + 5000;
        let remainingFiles = await listFilesRecursive(worker.storage);
        while (remainingFiles.some(f => f.includes(shuffleKey)) && Date.now() < diskCleanDeadline) {
          await delay(100);
          remainingFiles = await listFilesRecursive(worker.storage);
        }
        assert(
          !remainingFiles.some(f => f.includes(shuffleKey)),
          `Expired shuffle ${shuffleKey} files still remain on disk: ${remainingFiles.join(', ')}`,
        );
        assertNoMasterValidationErrors(ctx);
        return `HA failover (${activeMaster}->${standbyMaster}), post-failover fetch, and expiredShuffleKeys disk cleanup verified`;
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'graceful-drain-active-slot',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const baseDir = await harness.ensureWorkDir();
        const storageDir = join(baseDir, 'drain-storage');
        const recoveryDir = join(baseDir, 'drain-recovery');
        await mkdir(storageDir, { recursive: true });
        await mkdir(recoveryDir, { recursive: true });
        const drainProps = {
          'celeborn.worker.graceful.shutdown.enabled': 'true',
          'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
          'celeborn.worker.graceful.shutdown.checkSlotsFinished.interval': '100ms',
          'celeborn.worker.graceful.shutdown.checkSlotsFinished.timeout': '10s',
          'celeborn.worker.graceful.shutdown.timeout': '15s',
        };
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          storageDir,
          recoveryDir,
          extraProps: drainProps,
        });

        const appId = 'oracle-drain';
        const shuffleId = 9;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(pre-drain)',
        );
        const preDrainBatch = buildBatch(0, 0, 0, deterministicPayload('drain', 1024));
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: preDrainBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(pre-drain)',
          );
        } finally {
          pc.close();
        }

        const exitResp = await httpRequest(
          worker.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'GRACEFUL' }), contentType: 'application/json' },
          ctx.timeoutMs,
        );
        assert(exitResp.status === 200, `POST /api/v1/workers/exit returned ${exitResp.status}: ${exitResp.body}`);
        assert(isRecord(exitResp.json) && exitResp.json.success === true, `POST /api/v1/workers/exit expected success=true, got ${exitResp.body}`);

        let infoResp: Awaited<ReturnType<typeof httpRequest>> | null = null;
        const shutdownDeadline = Date.now() + Math.min(ctx.timeoutMs, 15000);
        while (Date.now() < shutdownDeadline) {
          infoResp = await httpRequest(worker.ports.http, { method: 'GET', path: '/api/v1/workers' }, ctx.timeoutMs);
          if (infoResp.status === 200 && isRecord(infoResp.json) && infoResp.json.isShutdown === true) break;
          await delay(100);
        }
        assert(
          infoResp?.status === 200 && isRecord(infoResp.json) && infoResp.json.isShutdown === true,
          `Expected isShutdown=true during active-slot drain, got ${infoResp?.body}`,
        );

        const legacyShutdown = await httpRequest(worker.ports.http, { method: 'GET', path: '/isShutdown' }, ctx.timeoutMs);
        assert(legacyShutdown.status === 200 && legacyShutdown.body.trim().toLowerCase().includes('true'), `Expected /isShutdown true, got ${legacyShutdown.body}`);

        const rejectedReserve = await reserveSlots(worker.ports.rpc, {
          applicationId: appId,
          shuffleId: 10,
          primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
        });
        assertStatus(rejectedReserve.status, STATUS_CODE.WORKER_SHUTDOWN, 'ReserveSlots during graceful drain');

        const drainPush = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const drainPushRes = await pushData(
            drainPush,
            { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 1, deterministicPayload('during-drain', 512)) },
            ctx.timeoutMs,
          );
          assertStatus(drainPushRes.status, STATUS_CODE.HARD_SPLIT, 'PushData during graceful drain');
        } finally {
          drainPush.close();
        }

        const commitRes = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commitRes.status, STATUS_CODE.SUCCESS, 'CommitFiles completing in-flight slot during drain');

        const exited = await waitForExitOrTimeout(worker.child, Math.min(ctx.timeoutMs, 15000));
        assert(exited, 'Worker did not exit after active slots drained');
        assert(worker.exit?.code === 0, `Worker drain exited with code ${worker.exit?.code} signal=${worker.exit?.signal}; expected exit code 0`);
        assert(
          ctx.masters
            .unavailableReports()
            .some(rep => rep.unavailable.some(w => w.rpcPort === worker.ports.rpc)),
          'Expected ReportWorkerUnavailable (REPORT_WORKER_FAILURE) for draining worker before graceful exit',
        );

        ctx.masters.reset();
        const restarted = await harness.startWorker({
          id: 'worker-after-drain',
          prefix: 'worker',
          storageDir,
          recoveryDir,
          extraProps: drainProps,
        });
        const fc = await openConnection(restarted.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'Committed partition not fetchable after graceful drain restart',
          );
          assertBytesEqual(preDrainBatch, await readAllChunks(fc, opened, ctx.timeoutMs), 'post-drain restarted partition');
        } finally {
          fc.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'graceful drain (WORKER_SHUTDOWN, HARD_SPLIT on push, in-flight commit, exit 0) and restart recovery verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'worker-events-decommission-recommission',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          extraProps: {
            'celeborn.worker.heartbeat.timeout': '2000',
          },
        });
        const appId = 'oracle-decommission';
        const shuffleId = 18;
        const shuffleKey = `${appId}-${shuffleId}`;

        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(before decommission)',
        );
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('decomm', 1024)) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(before decommission)',
          );
        } finally {
          pc.close();
        }

        ctx.masters.setWorkerEvent(WorkerEventType.DecommissionThenIdle);
        await ctx.masters.waitFor(
          () => ctx.masters.decommissionReports().length >= 1,
          Math.min(ctx.timeoutMs, 15000),
          'REPORT_WORKER_DECOMMISSION after DECOMMISSION_THEN_IDLE event',
        );
        assertNoMasterValidationErrors(ctx);
        assert(
          ctx.masters.decommissionReports().some(r => r.workers.some(w => w.rpcPort === worker.ports.rpc)),
          `REPORT_WORKER_DECOMMISSION did not include worker rpcPort=${worker.ports.rpc}`,
        );

        let info: Awaited<ReturnType<typeof httpRequest>> | null = null;
        const decommDeadline = Date.now() + Math.min(ctx.timeoutMs, 10000);
        while (Date.now() < decommDeadline) {
          info = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs);
          if (info.status === 200 && isRecord(info.json) && info.json.isDecommissioning === true) break;
          await delay(100);
        }
        assert(
          info?.status === 200 && isRecord(info.json) && info.json.isDecommissioning === true && info.json.isShutdown === true,
          `Expected isDecommissioning=true and isShutdown=true, got ${info?.body}`,
        );
        await ctx.masters.waitFor(
          () =>
            ctx.masters
              .heartbeatsFor('master')
              .some(hb => hb.rpcPort === worker.ports.rpc && hb.workerStatus?.state === WORKER_STATE.IN_DECOMMISSION_THEN_IDLE),
          Math.min(ctx.timeoutMs, 10000),
          'HeartbeatFromWorker reporting workerStatus=InDecommissionThenIdle',
        );
        const legacyDecomm = await httpRequest(worker.ports.http, { path: '/isDecommissioning' }, ctx.timeoutMs);
        assert(legacyDecomm.status === 200 && legacyDecomm.body.toLowerCase().includes('true'), `Expected /isDecommissioning true, got ${legacyDecomm.body}`);

        const rejected = await reserveSlots(worker.ports.rpc, {
          applicationId: appId,
          shuffleId: 19,
          primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
        });
        assertStatus(rejected.status, STATUS_CODE.WORKER_SHUTDOWN, 'ReserveSlots during DECOMMISSION_THEN_IDLE');

        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(during decommission)',
        );
        ctx.masters.addExpiredShuffle(shuffleKey);

        let idleInfo: Awaited<ReturnType<typeof httpRequest>> | null = null;
        const idleDeadline = Date.now() + Math.min(ctx.timeoutMs, 15000);
        while (Date.now() < idleDeadline) {
          idleInfo = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs);
          if (
            idleInfo.status === 200 &&
            isRecord(idleInfo.json) &&
            typeof idleInfo.json.workerState === 'string' &&
            idleInfo.json.workerState.toLowerCase() === 'idle'
          ) {
            break;
          }
          await delay(100);
        }
        assert(
          idleInfo?.status === 200 &&
            isRecord(idleInfo.json) &&
            typeof idleInfo.json.workerState === 'string' &&
            idleInfo.json.workerState.toLowerCase() === 'idle',
          `Expected workerState=Idle after shuffle expired, got ${idleInfo?.body}`,
        );
        await ctx.masters.waitFor(
          () =>
            ctx.masters
              .heartbeatsFor('master')
              .some(hb => hb.rpcPort === worker.ports.rpc && hb.workerStatus?.state === WORKER_STATE.IDLE),
          Math.min(ctx.timeoutMs, 10000),
          'HeartbeatFromWorker reporting workerStatus=Idle',
        );

        const hbCountBeforeRecommission = ctx.masters.heartbeatsFor('master').length;
        ctx.masters.setWorkerEvent(WorkerEventType.Recommission);
        let normalInfo: Awaited<ReturnType<typeof httpRequest>> | null = null;
        const recommDeadline = Date.now() + Math.min(ctx.timeoutMs, 15000);
        while (Date.now() < recommDeadline) {
          normalInfo = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs);
          if (normalInfo.status === 200 && isRecord(normalInfo.json) && normalInfo.json.isShutdown === false && normalInfo.json.isDecommissioning === false) {
            break;
          }
          await delay(100);
        }
        assert(
          normalInfo?.status === 200 && isRecord(normalInfo.json) && normalInfo.json.isShutdown === false && normalInfo.json.isDecommissioning === false,
          `Expected worker to return to Normal after RECOMMISSION, got ${normalInfo?.body}`,
        );
        await ctx.masters.waitFor(
          () =>
            ctx.masters
              .heartbeatsFor('master')
              .slice(hbCountBeforeRecommission)
              .some(hb => hb.rpcPort === worker.ports.rpc && hb.workerStatus?.state === WORKER_STATE.NORMAL),
          Math.min(ctx.timeoutMs, 10000),
          'HeartbeatFromWorker reporting workerStatus=Normal after RECOMMISSION',
        );

        const resumed = await reserveSlots(worker.ports.rpc, {
          applicationId: appId,
          shuffleId: 20,
          primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
        });
        assertStatus(resumed.status, STATUS_CODE.SUCCESS, 'ReserveSlots after RECOMMISSION');
        assertNoMasterValidationErrors(ctx);
        return 'DECOMMISSION_THEN_IDLE -> REPORT_WORKER_DECOMMISSION -> Idle -> RECOMMISSION -> Normal lifecycle verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'tls-pkcs12-transport',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const tls = await generateTlsFixtures(await harness.ensureWorkDir());
        const sslProps: Record<string, string> = {};
        for (const mod of ['push', 'fetch', 'replicate']) {
          sslProps[`celeborn.ssl.${mod}.enabled`] = 'true';
          sslProps[`celeborn.ssl.${mod}.protocol`] = 'TLSv1.3';
          sslProps[`celeborn.ssl.${mod}.keyStore`] = tls.serverKeyStore;
          sslProps[`celeborn.ssl.${mod}.keyStorePassword`] = 'password';
          sslProps[`celeborn.ssl.${mod}.trustStore`] = tls.trustStore;
          sslProps[`celeborn.ssl.${mod}.trustStorePassword`] = 'password';
          sslProps[`celeborn.ssl.${mod}.trustStoreReloadingEnabled`] = 'false';
        }

        const worker = await harness.startWorker({ id: 'worker1', prefix: 'worker1', extraProps: sslProps });
        const worker2 = await harness.startWorker({ id: 'worker2', prefix: 'worker2', extraProps: sslProps });
        const validTls: TlsConnectionOptions = {
          ca: tls.ca,
          cert: tls.clientCert,
          key: tls.clientKey,
          servername: 'localhost',
          minVersion: 'TLSv1.3',
          maxVersion: 'TLSv1.3',
          rejectUnauthorized: true,
          expectedFingerprintSha256: tls.serverFingerprint,
        };

        const plaintextProbe = await probeRawFrameRejection(
          worker.ports.push,
          Buffer.from([0, 0, 0, 12, 3, 0, 0, 0, 0]),
          3000,
        );
        assert(plaintextProbe, 'TLS-enabled push listener did not reject plaintext traffic');

        const untrustedTls: TlsConnectionOptions = {
          ca: tls.ca,
          cert: tls.untrustedCert,
          key: tls.untrustedKey,
          servername: 'localhost',
          minVersion: 'TLSv1.3',
          maxVersion: 'TLSv1.3',
          rejectUnauthorized: true,
        };
        const isExpectedTlsRejectError = (error: unknown): boolean => {
          const msg = errorMessage(error);
          if (/timed out/i.test(msg)) return false;
          return /TLS connect failed|certificate|alert|handshake|Connection closed|ECONNRESET|EPIPE|socket hang up/i.test(msg);
        };
        let untrustedRejected = false;
        let unexpectedTlsError: unknown = null;
        try {
          const badConn = await connectTls(worker.ports.push, untrustedTls, 5000);
          try {
            await pushData(
              badConn.client,
              { shuffleKey: 'untrusted-0', partitionUniqueId: '0-0', body: Buffer.alloc(16) },
              3000,
            );
          } catch (error) {
            if (isExpectedTlsRejectError(error)) untrustedRejected = true;
            else unexpectedTlsError = error;
          } finally {
            badConn.client.close();
          }
        } catch (error) {
          if (isExpectedTlsRejectError(error)) untrustedRejected = true;
          else unexpectedTlsError = error;
        }
        if (unexpectedTlsError) throw unexpectedTlsError;
        assert(untrustedRejected, 'mTLS push listener did not reject untrusted client certificate');

        const replicateTls = await connectTls(worker.ports.replicate, validTls, ctx.timeoutMs);
        assert(replicateTls.protocol === 'TLSv1.3', `Expected TLSv1.3 on replicate port, got ${replicateTls.protocol}`);
        replicateTls.client.close();

        const appId = 'oracle-tls';
        const shuffleId = 11;
        const shuffleKey = `${appId}-${shuffleId}`;
        const replicaLoc = makePartitionLocation(worker2, { id: 0, epoch: 0, mode: 1 });
        const primaryLoc = makePartitionLocation(worker, { id: 0, epoch: 0, mode: 0, peer: replicaLoc });
        assertStatus(
          (
            await reserveSlots(
              worker.ports.rpc,
              { applicationId: appId, shuffleId, primaryLocations: [primaryLoc] },
              { timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(TLS worker1)',
        );
        assertStatus(
          (
            await reserveSlots(
              worker2.ports.rpc,
              { applicationId: appId, shuffleId, replicaLocations: [replicaLoc] },
              { timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(TLS worker2)',
        );

        const batch = buildBatch(0, 0, 0, deterministicPayload('tls-secret-payload', 8192));
        const pushClient = await openConnection(worker.ports.push, { tls: validTls, timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(TLS replicated)',
          );
        } finally {
          pushClient.close();
        }

        assertStatus(
          (
            await commitFiles(
              worker.ports.rpc,
              { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
              { timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(TLS worker1)',
        );
        assertStatus(
          (
            await commitFiles(
              worker2.ports.rpc,
              { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 },
              { timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(TLS worker2)',
        );

        const tlsTargets: Array<[string, WorkerHandle, string]> = [
          ['worker1 primary', worker, '0-0-0'],
          ['worker2 replica', worker2, '0-0-1'],
        ];
        for (const [label, targetWorker, fileName] of tlsTargets) {
          const fetchClient = await openConnection(targetWorker.ports.fetch, { tls: validTls, timeoutMs: ctx.timeoutMs });
          try {
            const opened = requireOpenStream(
              await openStream(fetchClient, { shuffleKey, fileName }, ctx.timeoutMs),
              `OpenStream(TLS ${label}) failed`,
            );
            assertBytesEqual(batch, await readAllChunks(fetchClient, opened, ctx.timeoutMs), `TLS ${label} fetched bytes`);
          } finally {
            fetchClient.close();
          }
        }

        const ssl12Props: Record<string, string> = {};
        for (const mod of ['push', 'fetch', 'replicate']) {
          ssl12Props[`celeborn.ssl.${mod}.enabled`] = 'true';
          ssl12Props[`celeborn.ssl.${mod}.protocol`] = 'TLSv1.2';
          ssl12Props[`celeborn.ssl.${mod}.keyStore`] = tls.serverKeyStore;
          ssl12Props[`celeborn.ssl.${mod}.keyStorePassword`] = 'password';
          ssl12Props[`celeborn.ssl.${mod}.trustStore`] = tls.trustStore;
          ssl12Props[`celeborn.ssl.${mod}.trustStorePassword`] = 'password';
          ssl12Props[`celeborn.ssl.${mod}.trustStoreReloadingEnabled`] = 'false';
        }
        const worker12 = await harness.startWorker({ id: 'worker-tls12', prefix: 'worker', extraProps: ssl12Props });
        const tls12Opts: TlsConnectionOptions = {
          ca: tls.ca,
          cert: tls.clientCert,
          key: tls.clientKey,
          servername: 'localhost',
          minVersion: 'TLSv1.2',
          maxVersion: 'TLSv1.2',
          rejectUnauthorized: true,
          expectedFingerprintSha256: tls.serverFingerprint,
        };
        const tls12Conn = await connectTls(worker12.ports.push, tls12Opts, ctx.timeoutMs);
        assert(tls12Conn.protocol === 'TLSv1.2', `Expected TLSv1.2 on push port, got ${tls12Conn.protocol}`);
        try {
          const shuffle12Key = `${appId}-112`;
          assertStatus(
            (
              await reserveSlots(
                worker12.ports.rpc,
                { applicationId: appId, shuffleId: 112, primaryLocations: [makePartitionLocation(worker12, { id: 0, epoch: 0 })] },
                { timeoutMs: ctx.timeoutMs },
              )
            ).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(TLSv1.2)',
          );
          const batch12 = buildBatch(0, 0, 0, deterministicPayload('tls12-payload', 4096));
          assertStatus(
            (await pushData(tls12Conn.client, { shuffleKey: shuffle12Key, partitionUniqueId: '0-0', body: batch12 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(TLSv1.2)',
          );
          assertStatus(
            (
              await commitFiles(
                worker12.ports.rpc,
                { applicationId: appId, shuffleId: 112, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
                { timeoutMs: ctx.timeoutMs },
              )
            ).status,
            STATUS_CODE.SUCCESS,
            'CommitFiles(TLSv1.2)',
          );
          const fc12 = await openConnection(worker12.ports.fetch, { tls: tls12Opts, timeoutMs: ctx.timeoutMs });
          try {
            const opened12 = requireOpenStream(
              await openStream(fc12, { shuffleKey: shuffle12Key, fileName: '0-0-0' }, ctx.timeoutMs),
              'OpenStream(TLSv1.2) failed',
            );
            assertBytesEqual(batch12, await readAllChunks(fc12, opened12, ctx.timeoutMs), 'TLSv1.2 fetched bytes');
          } finally {
            fc12.close();
          }
        } finally {
          tls12Conn.client.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'modern PKCS#12, strict CA-verified TLSv1.3 & TLSv1.2 on push/fetch/replicate, plaintext/untrusted rejection, and 2-worker TLS replication verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'sasl-digest-md5-enforcement',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const appId = 'oracle-sasl-app';
        const secret = 'oracle-sasl-secret-key';
        const appPush = 'oracle-sasl-pushed-app';
        const secretPush = 'oracle-sasl-pushed-secret';
        ctx.masters.setApplicationMeta(appId, secret);

        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          masterListeners: ['master-rpc'],
          internalMasterListeners: ['master-internal-rpc'],
          includeInternal: true,
          extraProps: {
            'celeborn.auth.enabled': 'true',
            'celeborn.internal.port.enabled': 'true',
          },
        });

        const internalPort = worker.ports.internal;
        assert(internalPort !== undefined, 'Worker internal port is required for SASL ApplicationMeta push');
        await sendWorkerOneWayRpc(
          internalPort,
          MESSAGE_TYPE.APPLICATION_META,
          encodeProto(PbApplicationMetaSchema, { appId: appPush, secret: secretPush }),
          { endpoint: RPC_ENDPOINT.WORKER_INTERNAL, timeoutMs: ctx.timeoutMs },
        );

        const sasl = { appId, secret };
        const shuffleId = 12;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await reserveSlots(
              worker.ports.rpc,
              { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })] },
              { sasl, timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(SASL)',
        );

        const assertRejectedNotTimeout = (error: unknown, label: string): void => {
          const msg = errorMessage(error);
          if (/timed out/i.test(msg)) {
            throw new MismatchError(`${label} timed out instead of rejecting: ${msg}`);
          }
        };

        let crossAppRejected = false;
        try {
          const crossRes = await reserveSlots(
            worker.ports.rpc,
            { applicationId: appPush, shuffleId: 99, primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })] },
            { sasl, timeoutMs: 5000 },
          );
          if (crossRes.status !== STATUS_CODE.SUCCESS) crossAppRejected = true;
        } catch (error) {
          assertRejectedNotTimeout(error, 'Cross-app ReserveSlots');
          crossAppRejected = true;
        }
        assert(crossAppRejected, `Cross-app ReserveSlots (authenticated as ${appId}, requesting ${appPush}) was NOT rejected`);

        const unauthFetch = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        let unauthRpcRejected = false;
        let unexpectedRpcSaslError: unknown = null;
        try {
          const opened = await openStream(unauthFetch, { shuffleKey, fileName: '0-0-0' }, 5000);
          if (!opened.ok) unauthRpcRejected = true;
        } catch (error) {
          const msg = errorMessage(error);
          if (!/timed out/i.test(msg) && /Connection closed|Authentication|SASL|ECONNRESET|EPIPE/i.test(msg)) {
            unauthRpcRejected = true;
          } else {
            unexpectedRpcSaslError = error;
          }
        } finally {
          unauthFetch.close();
        }
        if (unexpectedRpcSaslError) throw unexpectedRpcSaslError;
        assert(unauthRpcRejected, 'Unauthenticated OpenStream RPC was NOT rejected when celeborn.auth.enabled=true');

        const unauthPush = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        let unauthPushRejected = false;
        try {
          const res = await pushData(
            unauthPush,
            { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, Buffer.from('unauth')) },
            1500,
          );
          if (res.status !== STATUS_CODE.SUCCESS) unauthPushRejected = true;
        } catch (error) {
          const msg = errorMessage(error);
          if (/Connection closed|Authentication|SASL|ECONNRESET|EPIPE|Timed out/i.test(msg)) {
            unauthPushRejected = true;
          } else {
            throw error;
          }
        } finally {
          unauthPush.close();
        }
        assert(unauthPushRejected, 'Unauthenticated PushData to an active slot was NOT rejected when celeborn.auth.enabled=true');

        const badSasl = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const auth = await performSaslDigestMd5(badSasl, appId, `${secret}-wrong`, 5000);
          assert(!auth.ok, 'SASL accepted wrong secret on push port');
        } finally {
          badSasl.close();
        }

        const batch = buildBatch(0, 0, 0, deterministicPayload('sasl-payload', 4096));
        const pushClient = await openConnection(worker.ports.push, { sasl, timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pushClient, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(SASL)',
          );
        } finally {
          pushClient.close();
        }

        assertStatus(
          (
            await commitFiles(
              worker.ports.rpc,
              { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
              { sasl, timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(SASL)',
        );

        const fetchClient = await openConnection(worker.ports.fetch, { sasl, timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(fetchClient, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(SASL) failed',
          );
          assertBytesEqual(batch, await readAllChunks(fetchClient, opened, ctx.timeoutMs), 'SASL fetched bytes');
        } finally {
          fetchClient.close();
        }

        const saslPush = { appId: appPush, secret: secretPush };
        let pushedAppReserved = false;
        let lastPushReserveErr: unknown = null;
        const pushMetaDeadline = Date.now() + 3000;
        while (Date.now() < pushMetaDeadline) {
          try {
            const res = await reserveSlots(
              worker.ports.rpc,
              { applicationId: appPush, shuffleId: 120, primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })] },
              { sasl: saslPush, timeoutMs: ctx.timeoutMs },
            );
            assertStatus(res.status, STATUS_CODE.SUCCESS, 'ReserveSlots(proactively pushed ApplicationMeta on WorkerInternalEndpoint)');
            pushedAppReserved = true;
            break;
          } catch (error) {
            lastPushReserveErr = error;
            await delay(50);
          }
        }
        assert(pushedAppReserved, `Proactively pushed ApplicationMeta on WorkerInternalEndpoint failed: ${errorMessage(lastPushReserveErr)}`);

        const crossPushClient = await openConnection(worker.ports.push, { sasl: saslPush, timeoutMs: ctx.timeoutMs });
        let crossPushRejected = false;
        try {
          const res = await pushData(
            crossPushClient,
            { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 77, Buffer.from('cross-app')) },
            1500,
          );
          if (res.status !== STATUS_CODE.SUCCESS) crossPushRejected = true;
        } catch (error) {
          const msg = errorMessage(error);
          if (/Connection closed|Authentication|SASL|authorized|ECONNRESET|EPIPE|Timed out/i.test(msg)) {
            crossPushRejected = true;
          } else {
            throw error;
          }
        } finally {
          crossPushClient.close();
        }
        assert(crossPushRejected, `Cross-app PushData (authenticated as ${appPush}, targeting ${appId}) was NOT rejected`);

        let crossCommitRejected = false;
        try {
          const res = await commitFiles(
            worker.ports.rpc,
            { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 2 },
            { sasl: saslPush, timeoutMs: 5000 },
          );
          if (res.status !== STATUS_CODE.SUCCESS) crossCommitRejected = true;
        } catch (error) {
          assertRejectedNotTimeout(error, 'Cross-app CommitFiles');
          crossCommitRejected = true;
        }
        assert(crossCommitRejected, `Cross-app CommitFiles (authenticated as ${appPush}, targeting ${appId}) was NOT rejected`);

        const crossFetchClient = await openConnection(worker.ports.fetch, { sasl: saslPush, timeoutMs: ctx.timeoutMs });
        let crossFetchRejected = false;
        try {
          const opened = await openStream(crossFetchClient, { shuffleKey, fileName: '0-0-0' }, 5000);
          if (!opened.ok) crossFetchRejected = true;
        } catch (error) {
          assertRejectedNotTimeout(error, 'Cross-app OpenStream');
          crossFetchRejected = true;
        } finally {
          crossFetchClient.close();
        }
        assert(crossFetchRejected, `Cross-app OpenStream (authenticated as ${appPush}, targeting ${appId}) was NOT rejected`);
        assertNoMasterValidationErrors(ctx);
        return 'SASL DIGEST-MD5 enforcement (pull + proactive WorkerInternalEndpoint ApplicationMeta, cross-app authZ on Reserve/Push/Commit/Fetch, unauth/wrong-secret rejection) verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'rest-v1-legacy-and-metrics',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          extraProps: {
            'celeborn.metrics.enabled': 'true',
            'celeborn.metrics.conf.*.sink.prometheusServlet.class':
              'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
          },
        });

        const appId = 'oracle-rest-metrics';
        const shuffleId = 13;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(REST)',
        );

        const batch = buildBatch(0, 0, 0, deterministicPayload('rest-data', 4096));
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(REST)',
          );
        } finally {
          pc.close();
        }

        const v1PartsActive = await httpRequest(worker.ports.http, { path: '/api/v1/shuffles/partitions' }, ctx.timeoutMs);
        const partsJson = isRecord(v1PartsActive.json) ? v1PartsActive.json : null;
        const primaryParts = partsJson && isRecord(partsJson.primaryPartitions) ? partsJson.primaryPartitions : null;
        const shuffleParts = primaryParts && isRecord(primaryParts[shuffleKey]) ? primaryParts[shuffleKey] : null;
        const activePart = shuffleParts && isRecord(shuffleParts['0-0']) ? shuffleParts['0-0'] : null;
        assert(
          v1PartsActive.status === 200 &&
            v1PartsActive.contentType === 'application/json' &&
            activePart !== null &&
            activePart.idEpoch === '0-0' &&
            typeof activePart.hostAndPorts === 'string' &&
            activePart.hostAndPorts.includes(String(worker.ports.rpc)) &&
            activePart.mode === 'PRIMARY' &&
            typeof activePart.storage === 'string' &&
            ['MEMORY', 'HDD', 'SSD', 'HDFS', 'OSS', 'S3'].includes(activePart.storage),
          `GET /api/v1/shuffles/partitions PartitionLocationData schema mismatch: ${v1PartsActive.body}`,
        );

        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(REST)',
        );
        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(REST) failed',
          );
          await readAllChunks(fc, opened, ctx.timeoutMs);
        } finally {
          fc.close();
        }

        const v1Workers = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs);
        const workersJson = isRecord(v1Workers.json) ? v1Workers.json : null;
        assert(
          v1Workers.status === 200 && v1Workers.contentType === 'application/json' && workersJson !== null,
          `GET /api/v1/workers failed: ${v1Workers.status} ct=${v1Workers.contentType}`,
        );
        assert(typeof workersJson.host === 'string' && workersJson.host.length > 0, `GET /api/v1/workers missing host: ${v1Workers.body}`);
        assert(workersJson.rpcPort === worker.ports.rpc, `GET /api/v1/workers rpcPort mismatch: ${v1Workers.body}`);
        assert(workersJson.pushPort === worker.ports.push, `GET /api/v1/workers pushPort mismatch`);
        assert(workersJson.fetchPort === worker.ports.fetch, `GET /api/v1/workers fetchPort mismatch`);
        assert(workersJson.replicatePort === worker.ports.replicate, `GET /api/v1/workers replicatePort mismatch`);
        assert(typeof workersJson.internalPort === 'number', `GET /api/v1/workers missing internalPort`);
        assert(workersJson.isRegistered === true, `GET /api/v1/workers isRegistered expected true`);
        assert(workersJson.isShutdown === false, `GET /api/v1/workers isShutdown expected false`);
        assert(workersJson.isDecommissioning === false, `GET /api/v1/workers isDecommissioning expected false`);
        assert(typeof workersJson.workerState === 'string' && workersJson.workerState.length > 0, `GET /api/v1/workers missing workerState`);
        assert(
          isRecord(workersJson.diskInfos) &&
            Object.keys(workersJson.diskInfos).length >= 1 &&
            Object.values(workersJson.diskInfos).every(val => typeof val === 'string' && val.length > 0),
          `GET /api/v1/workers diskInfos must map mount points to non-empty strings per OpenAPI schema: ${v1Workers.body}`,
        );

        const v1Conf = await httpRequest(worker.ports.http, { path: '/api/v1/conf' }, ctx.timeoutMs);
        const confJson = isRecord(v1Conf.json) ? v1Conf.json : null;
        assert(v1Conf.status === 200 && v1Conf.contentType === 'application/json' && confJson !== null && Array.isArray(confJson.configs) && confJson.configs.length > 0, `GET /api/v1/conf invalid: ${v1Conf.body}`);

        const v1DynConf = await httpRequest(worker.ports.http, { path: '/api/v1/conf/dynamic' }, ctx.timeoutMs);
        assert(v1DynConf.status === 503 || v1DynConf.status === 200, `GET /api/v1/conf/dynamic unexpected status ${v1DynConf.status}`);

        const v1Container = await httpRequest(worker.ports.http, { path: '/api/v1/container_info' }, ctx.timeoutMs);
        assert(v1Container.status === 200 && v1Container.contentType === 'application/json', `GET /api/v1/container_info invalid: ${v1Container.status} ${v1Container.body}`);

        const v1Loggers = await httpRequest(worker.ports.http, { path: '/api/v1/loggers' }, ctx.timeoutMs);
        const loggersJson = isRecord(v1Loggers.json) ? v1Loggers.json : null;
        assert(v1Loggers.status === 200 && v1Loggers.contentType === 'application/json' && loggersJson !== null && Array.isArray(loggersJson.loggers), `GET /api/v1/loggers invalid: ${v1Loggers.status} ${v1Loggers.body}`);

        const v1Shuffles = await httpRequest(worker.ports.http, { path: '/api/v1/shuffles' }, ctx.timeoutMs);
        const shufflesJson = isRecord(v1Shuffles.json) ? v1Shuffles.json : null;
        const shuffleIds = shufflesJson && Array.isArray(shufflesJson.shuffleIds) ? shufflesJson.shuffleIds : null;
        assert(v1Shuffles.status === 200 && shuffleIds !== null, `GET /api/v1/shuffles invalid: ${v1Shuffles.body}`);
        assert(shuffleIds.includes(shuffleKey), `GET /api/v1/shuffles missing ${shuffleKey}: ${v1Shuffles.body}`);

        const v1Apps = await httpRequest(worker.ports.http, { path: '/api/v1/applications' }, ctx.timeoutMs);
        const appsJson = isRecord(v1Apps.json) ? v1Apps.json : null;
        const applications = appsJson && Array.isArray(appsJson.applications) ? appsJson.applications : null;
        assert(v1Apps.status === 200 && applications !== null, `GET /api/v1/applications invalid: ${v1Apps.body}`);
        assert(applications.includes(appId), `GET /api/v1/applications missing ${appId}: ${v1Apps.body}`);

        const v1Peers = await httpRequest(worker.ports.http, { path: '/api/v1/workers/unavailable_peers' }, ctx.timeoutMs);
        const peersJson = isRecord(v1Peers.json) ? v1Peers.json : null;
        assert(v1Peers.status === 200 && peersJson !== null && Array.isArray(peersJson.peers), `GET /api/v1/workers/unavailable_peers invalid: ${v1Peers.body}`);

        const v1Threads = await httpRequest(worker.ports.http, { path: '/api/v1/thread_dump' }, ctx.timeoutMs);
        const threadsJson = isRecord(v1Threads.json) ? v1Threads.json : null;
        assert(v1Threads.status === 200 && threadsJson !== null && Array.isArray(threadsJson.threadStacks), `GET /api/v1/thread_dump invalid: ${v1Threads.body}`);

        const ping = await httpRequest(worker.ports.http, { path: '/ping' }, ctx.timeoutMs);
        assert(ping.status === 200 && ping.contentType === 'text/plain' && ping.body.toLowerCase().includes('pong'), `GET /ping invalid: ${ping.status} ct=${ping.contentType} ${ping.body}`);
        const isReg = await httpRequest(worker.ports.http, { path: '/isRegistered' }, ctx.timeoutMs);
        assert(isReg.status === 200 && isReg.body.toLowerCase().includes('true'), `GET /isRegistered invalid: ${isReg.body}`);
        const isDecomm = await httpRequest(worker.ports.http, { path: '/isDecommissioning' }, ctx.timeoutMs);
        assert(isDecomm.status === 200 && isDecomm.body.toLowerCase().includes('false'), `GET /isDecommissioning invalid: ${isDecomm.body}`);
        const legacyPeers = await httpRequest(worker.ports.http, { path: '/unavailablePeers' }, ctx.timeoutMs);
        assert(legacyPeers.status === 200, `GET /unavailablePeers failed: ${legacyPeers.status}`);
        const legacyShuffle = await httpRequest(worker.ports.http, { path: '/shuffle' }, ctx.timeoutMs);
        assert(legacyShuffle.status === 200 && legacyShuffle.body.includes(shuffleKey), `GET /shuffle missing ${shuffleKey}`);
        const legacyApps = await httpRequest(worker.ports.http, { path: '/applications' }, ctx.timeoutMs);
        assert(legacyApps.status === 200 && legacyApps.body.includes(appId), `GET /applications missing ${appId}`);
        const legacyParts = await httpRequest(worker.ports.http, { path: '/listPartitionLocationInfo' }, ctx.timeoutMs);
        assert(legacyParts.status === 200, `GET /listPartitionLocationInfo failed: ${legacyParts.status}`);

        const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
        assert(prom.status === 200, `GET /metrics/prometheus failed: ${prom.status}`);
        const samples = parsePrometheusMetrics(prom.body);
        const byName = new Map<string, number>();
        for (const sample of samples) {
          if (typeof sample.value === 'number') byName.set(sample.name, (byName.get(sample.name) ?? 0) + sample.value);
        }
        for (const required of [
          'metrics_SlotsAllocated_Count',
          'metrics_WriteDataSuccessCount_Count',
          'metrics_OpenStreamSuccessCount_Count',
          'metrics_FetchLocalChunkSuccessCount_Count',
        ]) {
          const val = byName.get(required);
          assert(val !== undefined && val >= 1, `Prometheus metric ${required} expected >= 1, got ${val}`);
        }
        for (const zeroExpected of [
          'metrics_WriteDataFailCount_Count',
          'metrics_CommitFilesFailCount_Count',
          'metrics_OpenStreamFailCount_Count',
        ]) {
          const val = byName.get(zeroExpected);
          assert(val !== undefined && val === 0, `Prometheus metric ${zeroExpected} expected 0, got ${val}`);
        }
        assertNoMasterValidationErrors(ctx);
        return 'OpenAPI /api/v1/* JSON, active partitions, Content-Type headers, legacy routes, and Prometheus invariants verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'remote-storage-s3-multipart',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        assert(ctx.mockS3, 'Mock S3 loopback listener is required for remote-storage-s3-multipart');
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          extraProps: {
            'celeborn.storage.availableTypes': 'S3',
            'celeborn.storage.s3.dir': 's3a://celeborn-oracle/shuffle',
            'celeborn.storage.s3.endpoint.region': 'us-east-1',
            'celeborn.worker.flusher.s3.buffer.size': '8k',
            'celeborn.hadoop.fs.s3a.endpoint': `http://127.0.0.1:${ctx.mockS3.port}`,
            'celeborn.hadoop.fs.s3a.path.style.access': 'true',
            'celeborn.hadoop.fs.s3a.access.key': 'oracle-access-key',
            'celeborn.hadoop.fs.s3a.secret.key': 'oracle-secret-key',
            'celeborn.worker.heartbeat.timeout': '2000',
          },
        });

        const appId = 'oracle-s3';
        const shuffleId = 14;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [
                makePartitionLocation(worker, {
                  id: 0,
                  epoch: 0,
                  storageInfo: { type: STORAGE_TYPE.S3, availableStorageTypes: STORAGE_MASK.S3 },
                }),
                makePartitionLocation(worker, {
                  id: 1,
                  epoch: 0,
                  storageInfo: { type: STORAGE_TYPE.S3, availableStorageTypes: STORAGE_MASK.S3 },
                }),
              ],
              availableStorageTypes: STORAGE_MASK.S3,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(S3)',
        );

        const batch0 = buildBatch(0, 0, 0, deterministicPayload('s3-part-0', 10240));
        const batch1 = buildBatch(0, 0, 1, deterministicPayload('s3-part-1', 10240));
        const abortBatch = buildBatch(0, 0, 2, deterministicPayload('s3-abort-part', 10240));
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch0 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(S3 batch0)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch1 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(S3 batch1)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: abortBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(S3 abort target 1-0)',
          );
        } finally {
          pc.close();
        }

        const destroyAborted = await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['1-0'] });
        assertStatus(destroyAborted.status, STATUS_CODE.SUCCESS, 'DestroyWorkerSlots(S3 multipart abort)');

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(S3)');

        const s3Stats = ctx.mockS3.stats();
        assert(
          !s3Stats.objectKeys.some(k => k.endsWith('/1-0-0')),
          `Destroyed S3 slot 1-0 must not be finalized in remote storage (keys=${JSON.stringify(s3Stats.objectKeys)})`,
        );
        if (!ctx.workerLauncher) {
          assert(
            s3Stats.multipartAborted >= 1,
            `Expected DestroyWorkerSlots to abort S3 multipart upload for 1-0 (multipartAborted=${s3Stats.multipartAborted}, keys=${JSON.stringify(s3Stats.objectKeys)})`,
          );
        }
        assert(
          s3Stats.objectKeys.length > 0 && s3Stats.multipartCompleted >= 1 && s3Stats.partsUploaded >= 2,
          `Expected S3 multipart upload (>=1 completed, >=2 parts); stats=${JSON.stringify({
            multipartCompleted: s3Stats.multipartCompleted,
            partsUploaded: s3Stats.partsUploaded,
            singlePuts: s3Stats.singlePuts,
            objectKeys: s3Stats.objectKeys,
          })}`,
        );
        const s3Info = commit.committedPrimaryStorageInfos['0-0'];
        assert(
          s3Info?.type === STORAGE_TYPE.S3,
          `Expected committedPrimaryStorageInfos[0-0] type S3 (${STORAGE_TYPE.S3}), got ${s3Info?.type}`,
        );
        const expectedBytes = Buffer.concat([batch0, batch1]);
        const dataObjectKey = s3Stats.objectKeys.find(k => k.endsWith('/0-0-0'));
        assert(dataObjectKey, `Expected uploaded S3 data object ending in /0-0-0; keys=${JSON.stringify(s3Stats.objectKeys)}`);
        const s3Get = await httpRequest(ctx.mockS3.port, { method: 'GET', path: `/${dataObjectKey}` }, ctx.timeoutMs);
        assert(s3Get.status === 200, `GET /${dataObjectKey} from mock S3 failed with ${s3Get.status}`);
        const dataObject = s3Stats.objects.get(dataObjectKey);
        assert(dataObject !== undefined, `Missing uploaded S3 object data for ${dataObjectKey}`);
        assertBytesEqual(expectedBytes, dataObject.data, 'S3 uploaded object bytes');

        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(S3) failed',
          );
          if (opened.numChunks > 0) {
            const fetched = await readAllChunks(fc, opened, ctx.timeoutMs);
            assertBytesEqual(expectedBytes, fetched, 'S3 committed partition bytes');
          } else {
            await sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
          }
        } finally {
          fc.close();
        }
        ctx.masters.addExpiredShuffle(shuffleKey);
        const s3ExpireDeadline = Date.now() + 8000;
        let s3Cleaned = false;
        while (Date.now() < s3ExpireDeadline) {
          const cur = ctx.mockS3.stats();
          if (cur.deletes >= 1 && !cur.objectKeys.some(k => k.endsWith('/0-0-0'))) {
            s3Cleaned = true;
            break;
          }
          await delay(100);
        }
        assert(
          s3Cleaned,
          `Expired shuffle ${shuffleKey} S3 data object was not deleted from remote storage (stats=${JSON.stringify({ deletes: ctx.mockS3.stats().deletes, objectKeys: ctx.mockS3.stats().objectKeys })})`,
        );
        assertNoMasterValidationErrors(ctx);
        return `S3 remote storage verified (multipart=${s3Stats.multipartCompleted}, parts=${s3Stats.partsUploaded}, aborted=${s3Stats.multipartAborted}, expiry deleted)`;
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'remote-storage-oss-multipart',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        assert(ctx.mockS3, 'Mock S3/OSS loopback listener is required for remote-storage-oss-multipart');
        const worker = await harness.startWorker({
          id: 'worker',
          prefix: 'worker',
          extraProps: {
            'celeborn.storage.availableTypes': 'OSS',
            'celeborn.storage.oss.dir': 'oss://celeborn-oracle/shuffle',
            'celeborn.storage.oss.endpoint': `http://127.0.0.1:${ctx.mockS3.port}`,
            'celeborn.storage.oss.access.key': 'oracle-oss-key',
            'celeborn.storage.oss.secret.key': 'oracle-oss-secret',
            'celeborn.worker.flusher.oss.buffer.size': '8k',
            'celeborn.worker.heartbeat.timeout': '2000',
          },
        });

        const appId = 'oracle-oss';
        const shuffleId = 21;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [
                makePartitionLocation(worker, {
                  id: 0,
                  epoch: 0,
                  storageInfo: { type: STORAGE_TYPE.OSS, availableStorageTypes: STORAGE_MASK.OSS },
                }),
              ],
              availableStorageTypes: STORAGE_MASK.OSS,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(OSS)',
        );

        const batch0 = buildBatch(0, 0, 0, deterministicPayload('oss-part-0', 10240));
        const batch1 = buildBatch(0, 0, 1, deterministicPayload('oss-part-1', 10240));
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch0 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(OSS batch0)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch1 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(OSS batch1)',
          );
        } finally {
          pc.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(OSS)');

        const ossStats = ctx.mockS3.stats();
        assert(
          ossStats.objectKeys.length > 0 && ossStats.multipartCompleted >= 1 && ossStats.partsUploaded >= 2,
          `Expected OSS multipart upload (>=1 completed, >=2 parts); stats=${JSON.stringify({
            multipartCompleted: ossStats.multipartCompleted,
            partsUploaded: ossStats.partsUploaded,
            singlePuts: ossStats.singlePuts,
            objectKeys: ossStats.objectKeys,
          })}`,
        );
        const ossInfo = commit.committedPrimaryStorageInfos['0-0'];
        assert(
          ossInfo?.type === STORAGE_TYPE.OSS,
          `Expected committedPrimaryStorageInfos[0-0] type OSS (${STORAGE_TYPE.OSS}), got ${ossInfo?.type}`,
        );
        const expectedBytes = Buffer.concat([batch0, batch1]);
        const dataObjectKey = ossStats.objectKeys.find(k => k.endsWith('/0-0-0'));
        assert(dataObjectKey, `Expected uploaded OSS data object ending in /0-0-0; keys=${JSON.stringify(ossStats.objectKeys)}`);
        const dataObject = ossStats.objects.get(dataObjectKey);
        assert(dataObject !== undefined, `Missing uploaded OSS object data for ${dataObjectKey}`);
        assertBytesEqual(expectedBytes, dataObject.data, 'OSS uploaded object bytes');

        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = requireOpenStream(
            await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(OSS) failed',
          );
          if (opened.numChunks > 0) {
            const fetched = await readAllChunks(fc, opened, ctx.timeoutMs);
            assertBytesEqual(expectedBytes, fetched, 'OSS committed partition bytes');
          } else {
            await sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
          }
        } finally {
          fc.close();
        }
        ctx.masters.addExpiredShuffle(shuffleKey);
        const ossExpireDeadline = Date.now() + 8000;
        let ossCleaned = false;
        while (Date.now() < ossExpireDeadline) {
          const cur = ctx.mockS3.stats();
          if (cur.deletes >= 1 && !cur.objectKeys.some(k => k.endsWith('/0-0-0'))) {
            ossCleaned = true;
            break;
          }
          await delay(100);
        }
        assert(
          ossCleaned,
          `Expired shuffle ${shuffleKey} OSS data object was not deleted from remote storage (stats=${JSON.stringify({ deletes: ctx.mockS3.stats().deletes, objectKeys: ctx.mockS3.stats().objectKeys })})`,
        );
        assertNoMasterValidationErrors(ctx);
        return `OSS remote storage verified (multipart=${ossStats.multipartCompleted}, parts=${ossStats.partsUploaded}, expiry deleted)`;
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'congestion-control-backpressure',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const w1 = await harness.startWorker({ id: 'worker1', prefix: 'worker1' });
        const w2 = await harness.startWorker({
          id: 'worker2',
          prefix: 'worker2',
          extraProps: {
            'celeborn.worker.congestionControl.enabled': 'true',
            'celeborn.worker.congestionControl.sample.time.window': '2s',
            'celeborn.worker.congestionControl.check.interval': '50ms',
            'celeborn.worker.congestionControl.userProduceSpeed.high.watermark': '1024',
            'celeborn.worker.congestionControl.userProduceSpeed.low.watermark': '512',
            'celeborn.worker.congestionControl.workerProduceSpeed.high.watermark': '1024',
            'celeborn.worker.congestionControl.workerProduceSpeed.low.watermark': '512',
            'celeborn.worker.heartbeat.timeout': '2000',
          },
        });

        const appId = 'oracle-congestion';
        const shuffleId = 22;
        const shuffleKey = `${appId}-${shuffleId}`;

        const w2PrimaryLoc = makePartitionLocation(w2, { id: 0, epoch: 0, mode: 0 });
        const w2ReplicaLoc = makePartitionLocation(w2, { id: 1, epoch: 0, mode: 1 });
        const w1PrimaryLoc = makePartitionLocation(w1, { id: 1, epoch: 0, mode: 0, peer: w2ReplicaLoc });

        assertStatus(
          (await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [w2PrimaryLoc], replicaLocations: [w2ReplicaLoc] })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(congested worker2)',
        );
        assertStatus(
          (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [w1PrimaryLoc] })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(primary worker1)',
        );

        const primaryBatches = [];
        let sawPrimaryCongested = false;
        const pc2 = await openConnection(w2.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          for (let i = 0; i < 10; i += 1) {
            const batch = buildBatch(0, 0, i, deterministicPayload(`cong-p-${i}`, 8192));
            const res = await pushData(pc2, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs);
            primaryBatches.push(batch);
            if (res.status === STATUS_CODE.PUSH_DATA_SUCCESS_PRIMARY_CONGESTED) {
              sawPrimaryCongested = true;
              break;
            }
            assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(primary congestion ${i})`);
            await delay(60);
          }
        } finally {
          pc2.close();
        }
        assert(sawPrimaryCongested, 'Worker did not return PUSH_DATA_SUCCESS_PRIMARY_CONGESTED after exceeding userProduceSpeed high watermark');

        await ctx.masters.waitFor(
          () => ctx.masters.heartbeatsFor('master').some(hb => hb.rpcPort === w2.ports.rpc && hb.highWorkload === true),
          Math.min(ctx.timeoutMs, 10000),
          'HeartbeatFromWorker reporting highWorkload=true on congested worker2',
        );

        const replicaBatches = [];
        let sawReplicaCongested = false;
        const pc1 = await openConnection(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          for (let i = 0; i < 10; i += 1) {
            const batch = buildBatch(0, 0, 20 + i, deterministicPayload(`cong-r-${i}`, 8192));
            const res = await pushData(pc1, { shuffleKey, partitionUniqueId: '1-0', body: batch }, ctx.timeoutMs);
            replicaBatches.push(batch);
            if (res.status === STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED) {
              sawReplicaCongested = true;
              break;
            }
            assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(replica congestion ${i})`);
            await delay(60);
          }
        } finally {
          pc1.close();
        }
        assert(sawReplicaCongested, 'Primary worker1 did not propagate PUSH_DATA_SUCCESS_REPLICA_CONGESTED from congested replica worker2');

        assertStatus(
          (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['1-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(worker1 congested)',
        );
        assertStatus(
          (await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], replicaIds: ['1-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(worker2 congested)',
        );

        const fc2 = await openConnection(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const openP = requireOpenStream(
            await openStream(fc2, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'OpenStream(primary congested 0-0-0) failed',
          );
          assertBytesEqual(Buffer.concat(primaryBatches), await readAllChunks(fc2, openP, ctx.timeoutMs), 'congested primary partition bytes');

          const openR = requireOpenStream(
            await openStream(fc2, { shuffleKey, fileName: '1-0-1' }, ctx.timeoutMs),
            'OpenStream(replica congested 1-0-1) failed',
          );
          assertBytesEqual(Buffer.concat(replicaBatches), await readAllChunks(fc2, openR, ctx.timeoutMs), 'congested replica partition bytes');
        } finally {
          fc2.close();
        }
        assertNoMasterValidationErrors(ctx);
        return 'CongestionController PUSH_DATA_SUCCESS_PRIMARY_CONGESTED, PUSH_DATA_SUCCESS_REPLICA_CONGESTED, HeartbeatFromWorker highWorkload=true, and zero-loss persistence verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'exit-modes-and-cli-flags',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const wDecomm = await harness.startWorker({
          id: 'worker-cli-decomm',
          prefix: 'worker',
          cliArgs: ({ confPath, ports }) => ['-h', '127.0.0.1', '-p', String(ports.rpc), '--properties-file', confPath],
          extraProps: {
            'celeborn.worker.heartbeat.timeout': '2000',
            'celeborn.worker.decommission.checkInterval': '100ms',
            'celeborn.worker.decommission.forceExitTimeout': '15s',
          },
        });

        const appId = 'oracle-exit-modes';
        const shuffleId = 23;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await reserveSlots(wDecomm.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [makePartitionLocation(wDecomm, { id: 0, epoch: 0 })],
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(DECOMMISSION exit)',
        );
        const pc = await openConnection(wDecomm.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('decomm-exit', 1024)) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(DECOMMISSION exit)',
          );
        } finally {
          pc.close();
        }
        assertStatus(
          (await commitFiles(wDecomm.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(DECOMMISSION exit)',
        );

        ctx.masters.setWorkerEvent(WorkerEventType.Decommission);
        await ctx.masters.waitFor(
          () => ctx.masters.decommissionReports().some(r => r.workers.some(w => w.rpcPort === wDecomm.ports.rpc)),
          Math.min(ctx.timeoutMs, 15000),
          'REPORT_WORKER_DECOMMISSION on WorkerEventType.DECOMMISSION',
        );
        const rejectedReserve = await reserveSlots(wDecomm.ports.rpc, {
          applicationId: appId,
          shuffleId: 24,
          primaryLocations: [makePartitionLocation(wDecomm, { id: 0, epoch: 0 })],
        });
        assertStatus(rejectedReserve.status, STATUS_CODE.WORKER_SHUTDOWN, 'ReserveSlots during DECOMMISSION');

        ctx.masters.addExpiredShuffle(shuffleKey);
        const decommExited = await waitForExitOrTimeout(wDecomm.child, Math.min(ctx.timeoutMs, 20000));
        assert(decommExited, 'Worker did not exit after DECOMMISSION shuffle expired');
        assert(wDecomm.exit?.code === 0, `DECOMMISSION worker exited with code=${wDecomm.exit?.code} signal=${wDecomm.exit?.signal}; expected 0`);

        ctx.masters.reset();
        const wImm = await harness.startWorker({ id: 'worker-immediately', prefix: 'worker' });
        const immResp = await httpRequest(
          wImm.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'IMMEDIATELY' }), contentType: 'application/json' },
          ctx.timeoutMs,
        );
        assert(immResp.status === 200 && isRecord(immResp.json) && immResp.json.success === true, `POST /api/v1/workers/exit IMMEDIATELY failed: ${immResp.status} ${immResp.body}`);
        const immExited = await waitForExitOrTimeout(wImm.child, Math.min(ctx.timeoutMs, 20000));
        assert(immExited, 'Worker did not exit on POST /api/v1/workers/exit IMMEDIATELY');
        assert(wImm.exit?.code === 0, `IMMEDIATELY worker exited with code=${wImm.exit?.code} signal=${wImm.exit?.signal}; expected 0`);
        assert(
          ctx.masters.workerLostReports().some(r => r.rpcPort === wImm.ports.rpc),
          `Expected WorkerLost (WORKER_LOST) report on IMMEDIATELY exit for rpcPort=${wImm.ports.rpc}`,
        );
        assertNoMasterValidationErrors(ctx);
        return 'CLI -h/-p flags, WorkerEventType.DECOMMISSION drain-then-exit, and HTTP IMMEDIATELY exit verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
];

export const SCENARIO_IDS: string[] = SCENARIOS.map(scenario => scenario.id);
