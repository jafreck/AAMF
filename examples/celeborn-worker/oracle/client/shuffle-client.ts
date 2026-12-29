import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPropertiesText, waitFor } from '../harness/assert.ts';
import {
  type ClientKind,
  JVM_FLAGS,
  type LiveMasterNode,
  type OracleContext,
  stopProcessGroup,
} from '../harness/cluster.ts';
import {
  buildBatch,
  decodeCelebornLz4Block,
  decodeCelebornZstdBlock,
  encodeCelebornLz4Block,
  encodeCelebornZstdBlock,
  parseBatches,
} from '../wire/batch.ts';
import { SPLIT_MODE, STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import type { PbPartitionLocation, PbStorageInfo } from '../wire/transport.ts';
import { registerApplication, requestSlots, unregisterShuffle } from './master-client.ts';
import {
  MismatchError,
  SetupError,
  type TlsConnectionOptions,
  type TransportSession,
  openSession,
} from './session.ts';
import { commitFiles, openStream, pushData, pushMergedData, readAllChunks, reserveSlots } from './worker-client.ts';

const SHUFFLE_CLIENT_BRIDGE_PATH = fileURLToPath(new URL('../harness/ShuffleClientBridge.java', import.meta.url));
const RES_PREFIX = '@RES:';

export type { ClientKind };

export interface ShufflePushParams {
  shuffleId: number;
  mapId: number;
  attemptId?: number;
  partitionId: number;
  numMappers: number;
  numPartitions: number;
  data: Buffer;
}

export interface ShuffleMergeParams {
  shuffleId: number;
  mapId: number;
  attemptId?: number;
  numMappers: number;
  numPartitions: number;
  entries: readonly { partitionId: number; data: Buffer }[];
}

export interface ShuffleMapperEndParams {
  shuffleId: number;
  mapId: number;
  attemptId?: number;
  numMappers: number;
  numPartitions: number;
}

export interface ShuffleReadParams {
  shuffleId: number;
  partitionId: number;
  startMapIndex?: number;
  endMapIndex?: number;
}

export interface OracleShuffleClient extends AsyncDisposable {
  readonly kind: ClientKind;
  readonly appId: string;
  push(params: ShufflePushParams): Promise<void>;
  mergeAndFlush(params: ShuffleMergeParams): Promise<void>;
  mapperEnd(params: ShuffleMapperEndParams): Promise<void>;
  cleanupAttempt(shuffleId: number, mapId: number, attemptId: number): Promise<void>;
  read(params: ShuffleReadParams): Promise<Buffer>;
  cleanupShuffle(shuffleId: number): Promise<void>;
  close(): Promise<void>;
}

export interface CreateShuffleClientOptions {
  masters: LiveMasterNode | readonly LiveMasterNode[];
  appId?: string;
  codec?: 'NONE' | 'LZ4' | 'ZSTD';
  replicate?: boolean;
  splitThreshold?: string;
  splitMode?: 'SOFT' | 'HARD';
  availableStorageTypes?: number;
  tls?: TlsConnectionOptions;
  rpcTls?: TlsConnectionOptions;
  sslProps?: Record<string, string>;
  authEnabled?: boolean;
  extraProps?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function parseByteSize(raw: string | undefined): number {
  if (!raw) return 256 * 1024 * 1024;
  const match = /^(\d+)\s*([kmg]?b?)?$/i.exec(raw.trim());
  if (!match) return 256 * 1024 * 1024;
  const n = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  if (unit.startsWith('k')) return n * 1024;
  if (unit.startsWith('m')) return n * 1024 * 1024;
  if (unit.startsWith('g')) return n * 1024 * 1024 * 1024;
  return n;
}

function isWriteSuccessStatus(status: number): boolean {
  return (
    status === STATUS_CODE.SUCCESS ||
    status === STATUS_CODE.SOFT_SPLIT ||
    status === STATUS_CODE.PUSH_DATA_SUCCESS_PRIMARY_CONGESTED ||
    status === STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED
  );
}

export interface ShuffleClientBridgeSession extends AsyncDisposable {
  readonly appId: string;
  command(line: string, label?: string): Promise<string>;
  close(): Promise<void>;
}

export async function spawnShuffleClientBridge(options: {
  classpath: string;
  appId: string;
  props: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<ShuffleClientBridgeSession> {
  const { classpath, appId, props, env, timeoutMs } = options;
  const workDir = await mkdtemp(join(tmpdir(), 'celeborn-jvm-client-'));
  const confPath = join(workDir, 'client.conf');
  await writeFile(confPath, buildPropertiesText(props), 'utf8');

  const child = spawn(
    'java',
    [...JVM_FLAGS, '-cp', classpath, SHUFFLE_CLIENT_BRIDGE_PATH, '--properties-file', confPath, '--app-id', appId],
    {
      env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1', ...env },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let stdoutBuf = '';
  let stderrLog = '';
  let exited = false;
  let exitDetail = '';
  const queuedResponses: string[] = [];
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null;

  const deliver = (resLine: string) => {
    if (waiter) {
      const active = waiter;
      waiter = null;
      active.resolve(resLine);
    } else {
      queuedResponses.push(resLine);
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8');
    let nl = stdoutBuf.indexOf('\n');
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).replace(/\r$/, '');
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.startsWith(RES_PREFIX)) {
        deliver(line.slice(RES_PREFIX.length));
      } else if (line.length > 0) {
        stderrLog = `${stderrLog}${line}\n`.slice(-16384);
      }
      nl = stdoutBuf.indexOf('\n');
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrLog = `${stderrLog}${chunk.toString('utf8')}`.slice(-16384);
  });
  child.once('error', error => {
    exited = true;
    exitDetail = error.message;
    if (waiter) {
      const active = waiter;
      waiter = null;
      active.reject(new MismatchError(`ShuffleClientBridge spawn error: ${error.message}`));
    }
  });
  child.once('exit', (code, signal) => {
    exited = true;
    exitDetail = `code=${code}, signal=${signal}`;
    if (waiter) {
      const active = waiter;
      waiter = null;
      active.reject(new MismatchError(`ShuffleClientBridge exited unexpectedly (${exitDetail})\n${stderrLog}`));
    }
  });

  function nextResponse(label: string): Promise<string> {
    if (queuedResponses.length > 0) return Promise.resolve(queuedResponses.shift()!);
    if (exited) return Promise.reject(new MismatchError(`ShuffleClientBridge already exited (${exitDetail})\n${stderrLog}`));
    return new Promise<string>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        waiter = null;
        rejectWait(new MismatchError(`ShuffleClientBridge timed out waiting for ${label} after ${timeoutMs}ms\n${stderrLog}`));
      }, timeoutMs);
      waiter = {
        resolve: line => {
          clearTimeout(timer);
          resolveWait(line);
        },
        reject: err => {
          clearTimeout(timer);
          rejectWait(err);
        },
      };
    });
  }

  async function command(line: string, label = line.split(' ')[0]): Promise<string> {
    if (exited) throw new MismatchError(`ShuffleClientBridge exited before ${label} (${exitDetail})\n${stderrLog}`);
    child.stdin?.write(`${line}\n`);
    const res = await nextResponse(label);
    if (res === 'OK') return '';
    if (res.startsWith('OK ')) return res.slice(3);
    if (res.startsWith('ERR ')) {
      throw new MismatchError(`JvmShuffleClient ${label} failed: ${res.slice(4)}\n${stderrLog}`);
    }
    throw new MismatchError(`JvmShuffleClient unexpected response to ${label}: ${res}`);
  }

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    try {
      if (!exited) {
        child.stdin?.write('QUIT\n');
        child.stdin?.end();
        await Promise.race([
          nextResponse('QUIT').catch(() => ''),
          new Promise<void>(r => setTimeout(r, 2000)),
        ]);
      }
    } finally {
      await stopProcessGroup(child);
      await rm(workDir, { recursive: true, force: true });
    }
  }

  try {
    const ready = await nextResponse('READY');
    if (ready !== 'READY') {
      throw new MismatchError(`ShuffleClientBridge expected READY, got ${ready}\n${stderrLog}`);
    }
  } catch (error) {
    await close();
    throw error;
  }

  return { appId, command, close, [Symbol.asyncDispose]: close };
}

async function createJvmShuffleClient(
  ctx: OracleContext,
  options: CreateShuffleClientOptions,
): Promise<OracleShuffleClient> {
  if (!ctx.classpath) {
    throw new SetupError('Celeborn JVM classpath is required for JvmShuffleClient');
  }
  const masterList = Array.isArray(options.masters) ? options.masters : [options.masters];
  if (masterList.length === 0) throw new SetupError('JvmShuffleClient requires at least one live JVM Master');

  const appId = options.appId ?? `oracle-jvm-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const codec = options.codec ?? 'LZ4';
  const timeoutMs = Math.max(options.timeoutMs ?? ctx.timeoutMs, 60000);
  const props: Record<string, string> = {
    'celeborn.master.endpoints': masterList.map(m => `127.0.0.1:${m.ports.rpc}`).join(','),
    'celeborn.client.push.replicate.enabled': String(Boolean(options.replicate)),
    'celeborn.client.shuffle.expired.checkInterval': '200ms',
    'celeborn.client.shuffle.compression.codec': codec,
    'celeborn.client.shuffle.rangeReadFilter.enabled': 'true',
    'celeborn.client.push.buffer.max.size': '8k',
    ...(options.splitThreshold
      ? {
          'celeborn.client.shuffle.partitionSplit.threshold': options.splitThreshold,
          'celeborn.client.shuffle.partitionSplit.mode': options.splitMode ?? 'HARD',
        }
      : {}),
    ...(options.authEnabled ? { 'celeborn.auth.enabled': 'true' } : {}),
    ...options.sslProps,
    ...options.extraProps,
  };
  const bridge = await spawnShuffleClientBridge({
    classpath: ctx.classpath,
    appId,
    props,
    env: options.env,
    timeoutMs,
  });

  return {
    kind: 'jvm',
    appId,
    async push({ shuffleId, mapId, attemptId = 0, partitionId, numMappers, numPartitions, data }) {
      await bridge.command(
        `PUSH ${shuffleId} ${mapId} ${attemptId} ${partitionId} ${numMappers} ${numPartitions} ${data.toString('base64')}`,
        `PUSH(${shuffleId}, m${mapId}a${attemptId}, p${partitionId})`,
      );
    },
    async mergeAndFlush({ shuffleId, mapId, attemptId = 0, numMappers, numPartitions, entries }) {
      for (const entry of entries) {
        await bridge.command(
          `MERGE ${shuffleId} ${mapId} ${attemptId} ${entry.partitionId} ${numMappers} ${numPartitions} ${entry.data.toString('base64')}`,
          `MERGE(${shuffleId}, m${mapId}a${attemptId}, p${entry.partitionId})`,
        );
      }
      await bridge.command(`FLUSH_MERGED ${shuffleId} ${mapId} ${attemptId}`, `FLUSH_MERGED(${shuffleId}, m${mapId}a${attemptId})`);
    },
    async mapperEnd({ shuffleId, mapId, attemptId = 0, numMappers, numPartitions }) {
      await bridge.command(
        `MAPPER_END ${shuffleId} ${mapId} ${attemptId} ${numMappers} ${numPartitions}`,
        `MAPPER_END(${shuffleId}, m${mapId}a${attemptId})`,
      );
    },
    async cleanupAttempt(shuffleId, mapId, attemptId) {
      await bridge.command(`CLEANUP_ATTEMPT ${shuffleId} ${mapId} ${attemptId}`, `CLEANUP_ATTEMPT(${shuffleId}, m${mapId}a${attemptId})`);
    },
    async read({ shuffleId, partitionId, startMapIndex = 0, endMapIndex = 0x7fffffff }) {
      const b64 = await bridge.command(
        `READ ${shuffleId} ${partitionId} ${startMapIndex} ${endMapIndex}`,
        `READ(${shuffleId}, p${partitionId}, [${startMapIndex},${endMapIndex}))`,
      );
      return Buffer.from(b64, 'base64');
    },
    async cleanupShuffle(shuffleId) {
      await bridge.command(`CLEANUP_SHUFFLE ${shuffleId}`, `CLEANUP_SHUFFLE(${shuffleId})`);
    },
    close: () => bridge.close(),
    [Symbol.asyncDispose]: () => bridge.close(),
  };
}

interface WirePartitionState {
  id: number;
  epochs: PbPartitionLocation[];
}

interface WireShuffleState {
  shuffleId: number;
  numPartitions: number;
  partitions: Map<number, WirePartitionState>;
  mapAttempts: number[];
  endedMappers: Set<number>;
  committed: boolean;
  commitEpoch: number;
  storageInfos: Map<string, PbStorageInfo>;
}

async function createWireShuffleClient(
  ctx: OracleContext,
  options: CreateShuffleClientOptions,
): Promise<OracleShuffleClient> {
  const masterList = Array.isArray(options.masters) ? options.masters : [options.masters];
  if (masterList.length === 0) throw new SetupError('WireShuffleClient requires at least one live JVM Master');

  const appId = options.appId ?? `oracle-wire-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const secret = `secret-${appId}`;
  const codec = options.codec ?? 'LZ4';
  const replicate = Boolean(options.replicate);
  const splitThreshold = parseByteSize(options.splitThreshold);
  const splitMode = options.splitMode === 'SOFT' ? SPLIT_MODE.SOFT : SPLIT_MODE.HARD;
  const partitionSplitEnabled = Boolean(options.splitThreshold);
  const availableStorageTypes = options.availableStorageTypes ?? STORAGE_MASK.LOCAL_DISK;
  const timeoutMs = options.timeoutMs ?? ctx.timeoutMs;
  const dataTls = options.tls;
  const rpcTls = options.rpcTls;

  let sasl: { appId: string; secret: string } | undefined;
  let authSession: TransportSession | null = null;
  let batchSeq = 0;
  const shuffles = new Map<number, WireShuffleState>();

  function encodePayload(data: Buffer): Buffer {
    if (codec === 'LZ4') return encodeCelebornLz4Block(data);
    if (codec === 'ZSTD') return encodeCelebornZstdBlock(data);
    return data;
  }

  function decodePayload(data: Buffer): Buffer {
    if (codec === 'LZ4') return decodeCelebornLz4Block(data);
    if (codec === 'ZSTD') return decodeCelebornZstdBlock(data);
    return data;
  }

  async function withActiveMaster<T>(label: string, fn: (master: LiveMasterNode) => Promise<T>): Promise<T> {
    let lastError: unknown = null;
    let result!: T;
    await waitFor(
      async () => {
        for (const master of masterList) {
          if (master.exited) continue;
          try {
            result = await fn(master);
            return true;
          } catch (error) {
            lastError = error;
          }
        }
        return false;
      },
      {
        timeoutMs: Math.min(timeoutMs, 15000),
        intervalMs: 200,
        description: `WireShuffleClient ${label} against live Master`,
        diagnostics: () => (lastError instanceof Error ? lastError.message : String(lastError)),
      },
    );
    return result;
  }

  async function ensureAuth(master: LiveMasterNode): Promise<void> {
    if (!options.authEnabled || sasl) return;
    authSession = await registerApplication(master.ports.rpc, { appId, secret }, timeoutMs, rpcTls);
    sasl = { appId, secret };
  }

  async function reserveOnWorker(
    rpcPort: number,
    shuffleId: number,
    primaryLocations: PbPartitionLocation[],
    replicaLocations: PbPartitionLocation[],
  ): Promise<void> {
    await waitFor(
      async () => {
        try {
          const res = await reserveSlots(
            rpcPort,
            {
              applicationId: appId,
              shuffleId,
              primaryLocations,
              replicaLocations,
              rangeReadFilter: true,
              splitThreshold,
              splitMode,
              partitionSplitEnabled,
              availableStorageTypes,
            },
            { tls: rpcTls, sasl, timeoutMs },
          );
          if (res.status !== STATUS_CODE.SUCCESS) {
            throw new MismatchError(`ReserveSlots on ${rpcPort} returned status ${res.status}`);
          }
          return true;
        } catch (error) {
          if (sasl && /Authentication|SASL|authorized|SecurityException|RpcFailure|Connection closed/i.test(String(error))) {
            return false;
          }
          throw error;
        }
      },
      {
        timeoutMs: Math.min(timeoutMs, 10000),
        intervalMs: 100,
        description: `WireShuffleClient ReserveSlots(${appId}-${shuffleId}) on worker ${rpcPort}`,
      },
    );
  }

  async function ensureShuffle(shuffleId: number, numMappers: number, numPartitions: number): Promise<WireShuffleState> {
    const existing = shuffles.get(shuffleId);
    if (existing) return existing;

    const partitionIdList = Array.from({ length: numPartitions }, (_, i) => i);
    const slotResp = await withActiveMaster(`RequestSlots(${shuffleId})`, async master => {
      await ensureAuth(master);
      const resp = await requestSlots(
        master.ports.rpc,
        {
          applicationId: appId,
          shuffleId,
          partitionIdList,
          shouldReplicate: replicate,
          availableStorageTypes,
        },
        { session: authSession ?? undefined, tls: rpcTls, timeoutMs },
      );
      if (resp.status !== STATUS_CODE.SUCCESS) {
        throw new MismatchError(`Master RequestSlots(${shuffleId}) returned status ${resp.status}`);
      }
      return resp;
    });

    const partitions = new Map<number, WirePartitionState>();
    for (const resource of Object.values(slotResp.workerResource)) {
      const primaries = resource.primaryPartitions;
      const replicas = resource.replicaPartitions;
      if (primaries.length === 0 && replicas.length === 0) continue;
      const rpcPort = (primaries[0] ?? replicas[0]).rpcPort;
      await reserveOnWorker(rpcPort, shuffleId, primaries, replicas);
      for (const loc of primaries) {
        partitions.set(loc.id, { id: loc.id, epochs: [loc] });
      }
    }
    if (partitions.size !== numPartitions) {
      throw new MismatchError(
        `Master RequestSlots(${shuffleId}) allocated ${partitions.size}/${numPartitions} primary partitions`,
      );
    }

    const state: WireShuffleState = {
      shuffleId,
      numPartitions,
      partitions,
      mapAttempts: Array.from({ length: numMappers }, () => -1),
      endedMappers: new Set<number>(),
      committed: false,
      commitEpoch: 0,
      storageInfos: new Map(),
    };
    shuffles.set(shuffleId, state);
    return state;
  }

  async function rotateEpoch(shuffle: WireShuffleState, partitionId: number): Promise<PbPartitionLocation> {
    const part = shuffle.partitions.get(partitionId);
    if (!part) throw new MismatchError(`Unknown partition ${partitionId} in shuffle ${shuffle.shuffleId}`);
    const current = part.epochs[part.epochs.length - 1];
    const nextEpoch = current.epoch + 1;
    const nextPeer = current.peer ? { ...current.peer, epoch: nextEpoch } : undefined;
    const nextPrimary: PbPartitionLocation = { ...current, epoch: nextEpoch, ...(nextPeer ? { peer: nextPeer } : {}) };
    await reserveOnWorker(nextPrimary.rpcPort, shuffle.shuffleId, [nextPrimary], []);
    if (nextPeer) {
      await reserveOnWorker(nextPeer.rpcPort, shuffle.shuffleId, [], [nextPeer]);
    }
    part.epochs.push(nextPrimary);
    return nextPrimary;
  }

  async function pushOne(
    shuffle: WireShuffleState,
    partitionId: number,
    mapId: number,
    attemptId: number,
    data: Buffer,
    prebuiltBatch?: Buffer,
  ): Promise<void> {
    const shuffleKey = `${appId}-${shuffle.shuffleId}`;
    const body = prebuiltBatch ?? buildBatch(mapId, attemptId, ++batchSeq, encodePayload(data));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const part = shuffle.partitions.get(partitionId);
      if (!part) throw new MismatchError(`Missing partition ${partitionId}`);
      const loc = part.epochs[part.epochs.length - 1];
      const uniqueId = `${loc.id}-${loc.epoch}`;
      using pc = await openSession(loc.pushPort, { tls: dataTls, sasl, timeoutMs });
      const res = await pushData(pc, { shuffleKey, partitionUniqueId: uniqueId, body }, timeoutMs);
      if (res.status === STATUS_CODE.HARD_SPLIT) {
        await rotateEpoch(shuffle, partitionId);
        continue;
      }
      if (!isWriteSuccessStatus(res.status)) {
        throw new MismatchError(`WireShuffleClient PushData(${shuffleKey}, ${uniqueId}) failed with status ${res.status}`);
      }
      if (res.status === STATUS_CODE.SOFT_SPLIT) {
        await rotateEpoch(shuffle, partitionId);
      }
      return;
    }
    throw new MismatchError(`WireShuffleClient PushData(${shuffleKey}, p${partitionId}) exceeded max split retries`);
  }

  async function commitShuffle(shuffle: WireShuffleState): Promise<void> {
    if (shuffle.committed) return;
    shuffle.commitEpoch += 1;
    const byWorker = new Map<number, { primaryIds: string[]; replicaIds: string[] }>();
    const addId = (rpcPort: number, kind: 'primaryIds' | 'replicaIds', id: string) => {
      let entry = byWorker.get(rpcPort);
      if (!entry) {
        entry = { primaryIds: [], replicaIds: [] };
        byWorker.set(rpcPort, entry);
      }
      entry[kind].push(id);
    };

    for (const part of shuffle.partitions.values()) {
      for (const loc of part.epochs) {
        const uniqueId = `${loc.id}-${loc.epoch}`;
        addId(loc.rpcPort, 'primaryIds', uniqueId);
        if (loc.peer) addId(loc.peer.rpcPort, 'replicaIds', uniqueId);
      }
    }

    for (const [rpcPort, ids] of byWorker) {
      const res = await commitFiles(
        rpcPort,
        {
          applicationId: appId,
          shuffleId: shuffle.shuffleId,
          primaryIds: ids.primaryIds,
          replicaIds: ids.replicaIds,
          mapAttempts: shuffle.mapAttempts,
          epoch: shuffle.commitEpoch,
        },
        { tls: rpcTls, sasl, timeoutMs },
      );
      if (res.status !== STATUS_CODE.SUCCESS) {
        throw new MismatchError(`WireShuffleClient CommitFiles on worker ${rpcPort} returned status ${res.status}`);
      }
      for (const [uniqueId, info] of Object.entries(res.committedPrimaryStorageInfos)) {
        shuffle.storageInfos.set(uniqueId, info);
      }
    }
    shuffle.committed = true;
  }

  async function close(): Promise<void> {
    if (authSession) {
      authSession.close();
      authSession = null;
    }
  }

  return {
    kind: 'wire',
    appId,
    async push({ shuffleId, mapId, attemptId = 0, partitionId, numMappers, numPartitions, data }) {
      const shuffle = await ensureShuffle(shuffleId, numMappers, numPartitions);
      await pushOne(shuffle, partitionId, mapId, attemptId, data);
    },
    async mergeAndFlush({ shuffleId, mapId, attemptId = 0, numMappers, numPartitions, entries }) {
      const shuffle = await ensureShuffle(shuffleId, numMappers, numPartitions);
      const shuffleKey = `${appId}-${shuffleId}`;
      const grouped = new Map<number, Array<{ partitionId: number; uniqueId: string; batch: Buffer; raw: Buffer }>>();
      for (const entry of entries) {
        const part = shuffle.partitions.get(entry.partitionId);
        if (!part) throw new MismatchError(`Missing partition ${entry.partitionId}`);
        const loc = part.epochs[part.epochs.length - 1];
        const batch = buildBatch(mapId, attemptId, ++batchSeq, encodePayload(entry.data));
        let group = grouped.get(loc.pushPort);
        if (!group) {
          group = [];
          grouped.set(loc.pushPort, group);
        }
        group.push({ partitionId: entry.partitionId, uniqueId: `${loc.id}-${loc.epoch}`, batch, raw: entry.data });
      }
      for (const [pushPort, group] of grouped) {
        const offsets: number[] = [];
        let cursor = 0;
        for (const item of group) {
          offsets.push(cursor);
          cursor += item.batch.length;
        }
        using pc = await openSession(pushPort, { tls: dataTls, sasl, timeoutMs });
        const res = await pushMergedData(
          pc,
          {
            shuffleKey,
            partitionUniqueIds: group.map(item => item.uniqueId),
            batchOffsets: offsets,
            body: Buffer.concat(group.map(item => item.batch)),
          },
          timeoutMs,
        );
        if (res.status === STATUS_CODE.HARD_SPLIT && 'splitPartitionIndexes' in res) {
          for (const idx of res.splitPartitionIndexes) {
            const item = group[idx];
            await rotateEpoch(shuffle, item.partitionId);
            await pushOne(shuffle, item.partitionId, mapId, attemptId, item.raw, item.batch);
          }
          continue;
        }
        if (!isWriteSuccessStatus(res.status)) {
          throw new MismatchError(`WireShuffleClient PushMergedData(${shuffleKey}) failed with status ${res.status}`);
        }
        if (res.status === STATUS_CODE.SOFT_SPLIT && 'splitPartitionIndexes' in res) {
          for (const idx of res.splitPartitionIndexes) {
            await rotateEpoch(shuffle, group[idx].partitionId);
          }
        }
      }
    },
    async mapperEnd({ shuffleId, mapId, attemptId = 0, numMappers, numPartitions }) {
      const shuffle = await ensureShuffle(shuffleId, numMappers, numPartitions);
      shuffle.mapAttempts[mapId] = attemptId;
      shuffle.endedMappers.add(mapId);
      if (shuffle.endedMappers.size >= numMappers) {
        await commitShuffle(shuffle);
      }
    },
    async cleanupAttempt() {},
    async read({ shuffleId, partitionId, startMapIndex = 0, endMapIndex = 0x7fffffff }) {
      const shuffle = shuffles.get(shuffleId);
      if (!shuffle) throw new MismatchError(`Unknown shuffle ${shuffleId}`);
      if (!shuffle.committed) await commitShuffle(shuffle);
      const part = shuffle.partitions.get(partitionId);
      if (!part) throw new MismatchError(`Unknown partition ${partitionId} in shuffle ${shuffleId}`);
      const shuffleKey = `${appId}-${shuffleId}`;

      const chunks: Buffer[] = [];
      const seenBatches = new Set<string>();
      for (const loc of part.epochs) {
        const uniqueId = `${loc.id}-${loc.epoch}`;
        const storageInfo = shuffle.storageInfos.get(uniqueId);
        let rawBytes: Buffer;
        if (storageInfo?.type === STORAGE_TYPE.HDFS) {
          if (!ctx.hdfs) throw new SetupError('HDFS backend required for WireShuffleClient HDFS read');
          rawBytes = await ctx.hdfs.readFile(storageInfo.filePath);
        } else if (storageInfo?.type === STORAGE_TYPE.S3) {
          if (!ctx.s3) throw new SetupError('S3 backend required for WireShuffleClient S3 read');
          rawBytes = await ctx.s3.readObject(storageInfo.filePath);
        } else {
          const readFromLocation = async (fetchPort: number, fileName: string): Promise<Buffer> => {
            using fc = await openSession(fetchPort, { tls: dataTls, sasl, timeoutMs });
            const opened = await openStream(
              fc,
              { shuffleKey, fileName, startIndex: startMapIndex, endIndex: endMapIndex },
              timeoutMs,
            );
            if (!opened.ok) {
              throw new MismatchError(`WireShuffleClient OpenStream(${shuffleKey}, ${fileName}) failed: ${opened.error}`);
            }
            return opened.handler.numChunks > 0 ? await readAllChunks(fc, opened.handler, timeoutMs) : Buffer.alloc(0);
          };
          try {
            rawBytes = await readFromLocation(loc.fetchPort, `${uniqueId}-0`);
          } catch (primaryErr) {
            if (!loc.peer) throw primaryErr;
            rawBytes = await readFromLocation(loc.peer.fetchPort, `${uniqueId}-1`);
          }
        }

        for (const batch of parseBatches(rawBytes)) {
          if (batch.mapId < startMapIndex || batch.mapId >= endMapIndex) continue;
          const committedAttempt = shuffle.mapAttempts[batch.mapId];
          if (committedAttempt !== undefined && committedAttempt >= 0 && batch.attemptId !== committedAttempt) continue;
          const batchKey = `${batch.mapId}:${batch.attemptId}:${batch.batchId}`;
          if (seenBatches.has(batchKey)) continue;
          seenBatches.add(batchKey);
          chunks.push(decodePayload(batch.payload));
        }
      }
      return Buffer.concat(chunks);
    },
    async cleanupShuffle(shuffleId) {
      await withActiveMaster(`UnregisterShuffle(${shuffleId})`, async master => {
        const session = options.authEnabled && authSession ? authSession : undefined;
        const resp = await unregisterShuffle(
          master.ports.rpc,
          { appId, shuffleId },
          { session, tls: rpcTls, sasl: session ? undefined : sasl, timeoutMs },
        );
        if (resp.status !== STATUS_CODE.SUCCESS) {
          throw new MismatchError(`Master UnregisterShuffle(${shuffleId}) returned status ${resp.status}`);
        }
        return resp;
      });
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}

export function createShuffleClient(
  ctx: OracleContext,
  options: CreateShuffleClientOptions,
): Promise<OracleShuffleClient> {
  const kind: ClientKind = ctx.clientKind ?? 'jvm';
  return kind === 'jvm' ? createJvmShuffleClient(ctx, options) : createWireShuffleClient(ctx, options);
}

export interface StandardShuffleWriteResult {
  shuffleId: number;
  numMappers: number;
  numPartitions: number;
  rounds: number;
  repeatPerPush: number;
  expectedTokens: Map<string, string>;
  discardedTokens: string[];
}

export interface ExpectedTaggedToken {
  readonly token: string;
  readonly repeat: number;
}

export function assertExactTaggedRecords(
  actual: Buffer,
  expectedEntries: readonly ExpectedTaggedToken[],
  label: string,
  discardedTokens: readonly string[] = [],
): void {
  const expectedLines = new Set<string>();
  let expectedBytes = 0;
  for (const { token, repeat } of expectedEntries) {
    for (let i = 0; i < repeat; i += 1) {
      const line = `${token}#${i}`;
      expectedLines.add(line);
      expectedBytes += Buffer.byteLength(line, 'utf8') + 1;
    }
  }
  const text = actual.toString('utf8');
  for (const discarded of discardedTokens) {
    if (text.includes(discarded)) {
      throw new MismatchError(`${label}: leaked uncommitted attempt token ${discarded}`);
    }
  }
  if (actual.length !== expectedBytes) {
    throw new MismatchError(`${label}: byte length mismatch (expected ${expectedBytes}B, got ${actual.length}B)`);
  }
  if (expectedBytes === 0) return;
  if (actual[actual.length - 1] !== 0x0a) {
    throw new MismatchError(`${label}: missing trailing newline`);
  }
  const actualLines = text.slice(0, -1).split('\n');
  if (actualLines.length !== expectedLines.size) {
    throw new MismatchError(`${label}: record count mismatch (expected ${expectedLines.size}, got ${actualLines.length})`);
  }
  const seen = new Set<string>();
  for (const line of actualLines) {
    if (!expectedLines.has(line)) {
      throw new MismatchError(`${label}: unexpected or corrupted record ${JSON.stringify(line.slice(0, 120))}`);
    }
    if (seen.has(line)) {
      throw new MismatchError(`${label}: duplicate record ${JSON.stringify(line)}`);
    }
    seen.add(line);
  }
  if (seen.size !== expectedLines.size) {
    for (const expected of expectedLines) {
      if (!seen.has(expected)) {
        throw new MismatchError(`${label}: missing expected record ${JSON.stringify(expected)}`);
      }
    }
  }
}

function makeTaggedPayload(tag: string, repeat: number): Buffer {
  const chunks: string[] = [];
  for (let i = 0; i < repeat; i += 1) {
    chunks.push(`${tag}#${i}\n`);
  }
  return Buffer.from(chunks.join(''), 'utf8');
}

export async function writeStandardShuffle(
  client: OracleShuffleClient,
  options: {
    shuffleId: number;
    tagPrefix: string;
    numMappers?: number;
    numPartitions?: number;
    rounds?: number;
    repeatPerPush?: number;
    multiAttempt?: boolean;
  },
): Promise<StandardShuffleWriteResult> {
  const {
    shuffleId,
    tagPrefix,
    numMappers = 3,
    numPartitions = 4,
    rounds = 1,
    repeatPerPush = 128,
    multiAttempt = false,
  } = options;
  const expectedTokens = new Map<string, string>();
  const discardedTokens: string[] = [];

  for (let mapId = 0; mapId < numMappers; mapId += 1) {
    if (multiAttempt && mapId === 0) {
      for (let partId = 0; partId < numPartitions; partId += 1) {
        const discarded = `DISCARD-${tagPrefix}-M0-A0-P${partId}`;
        discardedTokens.push(discarded);
        await client.push({
          shuffleId,
          mapId: 0,
          attemptId: 0,
          partitionId: partId,
          numMappers,
          numPartitions,
          data: makeTaggedPayload(discarded, repeatPerPush),
        });
      }
      await client.cleanupAttempt(shuffleId, 0, 0);
    }

    const attemptId = multiAttempt && mapId === 0 ? 1 : 0;
    for (let round = 0; round < rounds; round += 1) {
      const mergedEntries: Array<{ partitionId: number; data: Buffer }> = [];
      for (let partId = 0; partId < numPartitions; partId += 1) {
        const token = `${tagPrefix}-M${mapId}-A${attemptId}-R${round}-P${partId}`;
        expectedTokens.set(`${mapId}:${round}:${partId}`, token);
        const data = makeTaggedPayload(token, repeatPerPush);
        if (partId === 0) {
          await client.push({ shuffleId, mapId, attemptId, partitionId: partId, numMappers, numPartitions, data });
        } else {
          mergedEntries.push({ partitionId: partId, data });
        }
      }
      if (mergedEntries.length > 0) {
        await client.mergeAndFlush({ shuffleId, mapId, attemptId, numMappers, numPartitions, entries: mergedEntries });
      }
    }
    await client.mapperEnd({ shuffleId, mapId, attemptId, numMappers, numPartitions });
  }

  return { shuffleId, numMappers, numPartitions, rounds, repeatPerPush, expectedTokens, discardedTokens };
}

export async function verifyStandardShuffleReads(
  client: OracleShuffleClient,
  written: StandardShuffleWriteResult,
  options: { checkSubRange?: boolean; checkEmptyRange?: boolean } = {},
): Promise<void> {
  const { shuffleId, numMappers, numPartitions, rounds, repeatPerPush, expectedTokens, discardedTokens } = written;
  const checkSubRange = options.checkSubRange ?? numMappers >= 3;
  const checkEmptyRange = options.checkEmptyRange ?? false;

  for (let partId = 0; partId < numPartitions; partId += 1) {
    const full = await client.read({ shuffleId, partitionId: partId });
    const expectedEntries: ExpectedTaggedToken[] = [];
    for (let mapId = 0; mapId < numMappers; mapId += 1) {
      for (let round = 0; round < rounds; round += 1) {
        const token = expectedTokens.get(`${mapId}:${round}:${partId}`);
        if (token) expectedEntries.push({ token, repeat: repeatPerPush });
      }
    }
    assertExactTaggedRecords(
      full,
      expectedEntries,
      `[${client.kind}] Full read partition ${partId}`,
      discardedTokens,
    );
  }

  if (checkSubRange && numMappers >= 3) {
    const sub = await client.read({ shuffleId, partitionId: 0, startMapIndex: 1, endMapIndex: 2 });
    const expectedSubEntries: ExpectedTaggedToken[] = [];
    for (let round = 0; round < rounds; round += 1) {
      const expected = expectedTokens.get(`1:${round}:0`);
      if (expected) expectedSubEntries.push({ token: expected, repeat: repeatPerPush });
    }
    assertExactTaggedRecords(
      sub,
      expectedSubEntries,
      `[${client.kind}] Sub-range [1,2) read partition 0`,
      discardedTokens,
    );
  }

  if (checkEmptyRange) {
    const empty = await client.read({
      shuffleId,
      partitionId: 0,
      startMapIndex: numMappers + 2,
      endMapIndex: numMappers + 3,
    });
    if (empty.length !== 0) {
      throw new MismatchError(`[${client.kind}] Empty sub-range read expected 0 bytes, got ${empty.length}`);
    }
  }
}
