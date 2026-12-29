import {
  ApplicationsResponseSchema,
  ShufflesResponseSchema,
  WorkerInfoResponseSchema,
  parseApiJson,
} from '../client/openapi.ts';
import { MismatchError, httpRequest, openSession } from '../client/session.ts';
import {
  commitFiles,
  destroyWorkerSlots,
  openStream,
  pushData,
  pushMergedData,
  readAllChunks,
  reserveSlots,
  sendBufferStreamEnd,
} from '../client/worker-client.ts';
import { buildBatch, decodeRoaringBitmap, deterministicPayload, parseBatches, sha256 } from '../wire/batch.ts';
import { PARTITION_TYPE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import type { RpcSerdeVersion } from '../wire/rpc-envelope.ts';
import { StreamType } from '../wire/transport.ts';
import { assert } from './assert.ts';
import {
  type OracleContext,
  type WorkerNode,
  createClusterHarness,
  createDirectBinaryLauncher,
  createJvmWorkerLauncher,
  makePartitionLocation,
} from './cluster.ts';

export const DEFAULT_DIFF_SEED = 20260700;
export const DEFAULT_DIFF_STEPS = 48;

export interface Prng {
  next(): number;
  int(minInclusive: number, maxInclusive: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
}

export function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(minInclusive, maxInclusive) {
      return minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1));
    },
    bool(probability = 0.5) {
      return next() < probability;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)];
    },
  };
}

export type DiffOp =
  | {
      readonly op: 'reserve';
      readonly shuffleId: number;
      readonly partitionIds: readonly number[];
      readonly epoch: number;
      readonly serdeVersion: RpcSerdeVersion;
      readonly packed: boolean;
      readonly rangeReadFilter: boolean;
    }
  | {
      readonly op: 'push';
      readonly shuffleId: number;
      readonly partitionUniqueId: string;
      readonly mapId: number;
      readonly attemptId: number;
      readonly batchId: number;
      readonly sizeBytes: number;
    }
  | {
      readonly op: 'push_merged';
      readonly shuffleId: number;
      readonly items: ReadonlyArray<{
        readonly partitionUniqueId: string;
        readonly mapId: number;
        readonly attemptId: number;
        readonly batchId: number;
        readonly sizeBytes: number;
      }>;
    }
  | {
      readonly op: 'commit';
      readonly shuffleId: number;
      readonly primaryIds: readonly string[];
      readonly mapAttempts: readonly number[];
      readonly epoch: number;
      readonly mockFailure: boolean;
      readonly serdeVersion: RpcSerdeVersion;
    }
  | {
      readonly op: 'fetch';
      readonly shuffleId: number;
      readonly fileName: string;
      readonly startIndex: number;
      readonly endIndex: number;
    }
  | {
      readonly op: 'destroy';
      readonly shuffleId: number;
      readonly primaryLocations: readonly string[];
      readonly serdeVersion: RpcSerdeVersion;
    }
  | {
      readonly op: 'http';
      readonly path: '/api/v1/workers' | '/api/v1/shuffles' | '/api/v1/applications' | '/ping' | '/isRegistered';
    };

export interface BatchDigest {
  readonly mapId: number;
  readonly attemptId: number;
  readonly batchId: number;
  readonly payloadSha256: string;
}

export type DiffObservation =
  | { readonly op: 'reserve'; readonly status: number }
  | { readonly op: 'push'; readonly status: number }
  | {
      readonly op: 'push_merged';
      readonly status: number;
      readonly splitPartitionIndexes: readonly number[];
      readonly statusCodes: readonly number[];
    }
  | {
      readonly op: 'commit';
      readonly status: number;
      readonly committedPrimaryIds: readonly string[];
      readonly failedPrimaryIds: readonly string[];
      readonly totalWritten: string;
      readonly fileCount: number;
      readonly mapIdBitmap: Readonly<Record<string, readonly number[]>>;
      readonly storageInfos: Readonly<Record<string, { readonly type: string; readonly fileSize: string }>>;
    }
  | {
      readonly op: 'fetch';
      readonly ok: boolean;
      readonly empty: boolean;
      readonly batches: readonly BatchDigest[];
    }
  | {
      readonly op: 'destroy';
      readonly status: number;
      readonly failedPrimaries: readonly string[];
    }
  | {
      readonly op: 'http';
      readonly path: string;
      readonly status: number;
      readonly summary: Record<string, unknown>;
    };

interface ModelShuffle {
  readonly shuffleId: number;
  readonly activeIds: string[];
  readonly committedIds: string[];
  readonly rangeReadFilter: boolean;
  commitEpoch: number;
}

export function generateDiffOps(seed: number, steps: number): DiffOp[] {
  const rng = createPrng(seed);
  const shuffles = new Map<number, ModelShuffle>();
  const ops: DiffOp[] = [];
  let nextShuffleId = 1;
  let nextBatchId = 1;

  const ensureReserve = (): DiffOp => {
    const shuffleId = nextShuffleId++;
    const count = rng.int(1, 3);
    const partitionIds = Array.from({ length: count }, (_, idx) => idx);
    const rangeReadFilter = rng.bool(0.7);
    const op: DiffOp = {
      op: 'reserve',
      shuffleId,
      partitionIds,
      epoch: 0,
      serdeVersion: rng.bool(0.4) ? 'V2' : 'V1',
      packed: rng.bool(0.45),
      rangeReadFilter,
    };
    shuffles.set(shuffleId, {
      shuffleId,
      activeIds: partitionIds.map(id => `${id}-0`),
      committedIds: [],
      rangeReadFilter,
      commitEpoch: 0,
    });
    return op;
  };

  ops.push(ensureReserve());

  while (ops.length < steps) {
    const activeShuffles = [...shuffles.values()].filter(s => s.activeIds.length > 0);
    const committedShuffles = [...shuffles.values()].filter(s => s.committedIds.length > 0);
    const roll = rng.next();

    if (roll < 0.14 || (activeShuffles.length === 0 && committedShuffles.length === 0)) {
      ops.push(ensureReserve());
      continue;
    }

    if (roll < 0.42 && activeShuffles.length > 0) {
      const target = rng.pick(activeShuffles);
      const useUnknown = rng.bool(0.12);
      const partitionUniqueId = useUnknown ? '99-0' : rng.pick(target.activeIds);
      ops.push({
        op: 'push',
        shuffleId: target.shuffleId,
        partitionUniqueId,
        mapId: rng.int(0, 2),
        attemptId: rng.int(0, 1),
        batchId: nextBatchId++,
        sizeBytes: rng.pick([512, 1536, 4608]),
      });
      continue;
    }

    if (roll < 0.58 && activeShuffles.length > 0) {
      const target = rng.pick(activeShuffles);
      const itemCount = rng.int(1, Math.min(3, target.activeIds.length + 1));
      const items = Array.from({ length: itemCount }, () => ({
        partitionUniqueId: rng.bool(0.1) ? '99-0' : rng.pick(target.activeIds),
        mapId: rng.int(0, 2),
        attemptId: 0,
        batchId: nextBatchId++,
        sizeBytes: rng.pick([512, 2048]),
      }));
      ops.push({ op: 'push_merged', shuffleId: target.shuffleId, items });
      continue;
    }

    if (roll < 0.74) {
      const pool = [...shuffles.values()];
      const pickUnregistered = pool.length === 0 || rng.bool(0.1);
      if (pickUnregistered) {
        ops.push({
          op: 'commit',
          shuffleId: 999,
          primaryIds: ['0-0'],
          mapAttempts: [0, 0, 0],
          epoch: 1,
          mockFailure: false,
          serdeVersion: rng.bool(0.5) ? 'V2' : 'V1',
        });
        continue;
      }
      const target = activeShuffles.length > 0 && rng.bool(0.75) ? rng.pick(activeShuffles) : rng.pick(pool);
      const mockFailure = rng.bool(0.12);
      const includeMissing = rng.bool(0.2);
      const chosen = target.activeIds.length > 0
        ? target.activeIds.slice(0, rng.int(1, target.activeIds.length))
        : target.committedIds.slice(0, 1);
      const primaryIds = includeMissing ? [...chosen, '99-0'] : [...chosen];
      const mapAttempts = rng.bool(0.35) ? [0, -1, 0] : [0, 0, 0];
      const nextEpoch = target.commitEpoch + (mockFailure ? 0 : 1);
      ops.push({
        op: 'commit',
        shuffleId: target.shuffleId,
        primaryIds,
        mapAttempts,
        epoch: Math.max(1, nextEpoch),
        mockFailure,
        serdeVersion: rng.bool(0.4) ? 'V2' : 'V1',
      });
      if (!mockFailure) {
        target.commitEpoch = Math.max(1, nextEpoch);
        for (const id of chosen) {
          const idx = target.activeIds.indexOf(id);
          if (idx >= 0) target.activeIds.splice(idx, 1);
          if (!target.committedIds.includes(id)) target.committedIds.push(id);
        }
      }
      continue;
    }

    if (roll < 0.88 && committedShuffles.length > 0) {
      const target = rng.pick(committedShuffles);
      const missingFile = rng.bool(0.15);
      const partId = missingFile ? '99-0' : rng.pick(target.committedIds);
      const rangeRoll = rng.next();
      let startIndex = 0;
      let endIndex = 0x7fffffff;
      if (target.rangeReadFilter && !missingFile && rangeRoll < 0.5) {
        if (rangeRoll < 0.25) {
          startIndex = 1;
          endIndex = 2;
        } else {
          startIndex = 5;
          endIndex = 6;
        }
      }
      ops.push({
        op: 'fetch',
        shuffleId: target.shuffleId,
        fileName: `${partId}-0`,
        startIndex,
        endIndex,
      });
      continue;
    }

    if (roll < 0.94 && activeShuffles.length > 0) {
      const target = rng.pick(activeShuffles);
      const victim = target.activeIds.pop()!;
      ops.push({
        op: 'destroy',
        shuffleId: target.shuffleId,
        primaryLocations: [victim],
        serdeVersion: rng.bool(0.5) ? 'V2' : 'V1',
      });
      continue;
    }

    ops.push({
      op: 'http',
      path: rng.pick([
        '/api/v1/workers',
        '/api/v1/shuffles',
        '/api/v1/applications',
        '/ping',
        '/isRegistered',
      ] as const),
    });
  }

  return ops;
}

export function compareObservations(
  seed: number,
  step: number,
  op: DiffOp,
  reference: DiffObservation,
  candidate: DiffObservation,
): string | null {
  const refJson = JSON.stringify(reference);
  const candJson = JSON.stringify(candidate);
  if (refJson === candJson) return null;
  return [
    `Differential divergence at seed=${seed} step=${step} op=${JSON.stringify(op)}`,
    `  JVM reference: ${refJson}`,
    `  Candidate:     ${candJson}`,
  ].join('\n');
}

function normalizeStorageType(type: number): string {
  if (type === STORAGE_TYPE.HDD || type === STORAGE_TYPE.SSD) return 'LOCAL';
  return String(type);
}

async function executeDiffOp(
  worker: WorkerNode,
  appId: string,
  op: DiffOp,
  timeoutMs: number,
): Promise<DiffObservation> {
  if (op.op === 'reserve') {
    const locations = op.partitionIds.map(id => makePartitionLocation(worker, { id, epoch: op.epoch }));
    const res = await reserveSlots(
      worker.ports.rpc,
      {
        applicationId: appId,
        shuffleId: op.shuffleId,
        ...(op.packed ? { packedLocations: locations } : { primaryLocations: locations }),
        partitionType: PARTITION_TYPE.REDUCE,
        availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
        rangeReadFilter: op.rangeReadFilter,
      },
      { serdeVersion: op.serdeVersion, timeoutMs },
    );
    return { op: 'reserve', status: res.status };
  }

  if (op.op === 'push') {
    const shuffleKey = `${appId}-${op.shuffleId}`;
    const body = buildBatch(
      op.mapId,
      op.attemptId,
      op.batchId,
      deterministicPayload(`diff-${op.shuffleId}-${op.batchId}`, op.sizeBytes),
    );
    using pc = await openSession(worker.ports.push, { timeoutMs });
    const res = await pushData(pc, { shuffleKey, partitionUniqueId: op.partitionUniqueId, body }, timeoutMs);
    return { op: 'push', status: res.status };
  }

  if (op.op === 'push_merged') {
    const shuffleKey = `${appId}-${op.shuffleId}`;
    const bodies: Buffer[] = [];
    const batchOffsets: number[] = [];
    let offset = 0;
    for (const item of op.items) {
      batchOffsets.push(offset);
      const batch = buildBatch(
        item.mapId,
        item.attemptId,
        item.batchId,
        deterministicPayload(`diff-m-${op.shuffleId}-${item.batchId}`, item.sizeBytes),
      );
      bodies.push(batch);
      offset += batch.length;
    }
    using pc = await openSession(worker.ports.push, { timeoutMs });
    const res = await pushMergedData(
      pc,
      {
        shuffleKey,
        partitionUniqueIds: op.items.map(item => item.partitionUniqueId),
        batchOffsets,
        body: Buffer.concat(bodies),
      },
      timeoutMs,
    );
    const splitPartitionIndexes = 'splitPartitionIndexes' in res ? [...res.splitPartitionIndexes].sort((a, b) => a - b) : [];
    const statusCodes = 'statusCodes' in res ? [...res.statusCodes].sort((a, b) => a - b) : [];
    return { op: 'push_merged', status: res.status, splitPartitionIndexes, statusCodes };
  }

  if (op.op === 'commit') {
    const res = await commitFiles(
      worker.ports.rpc,
      {
        applicationId: appId,
        shuffleId: op.shuffleId,
        primaryIds: [...op.primaryIds],
        mapAttempts: [...op.mapAttempts],
        epoch: op.epoch,
        mockFailure: op.mockFailure,
      },
      { serdeVersion: op.serdeVersion, timeoutMs },
    );
    const mapIdBitmap: Record<string, number[]> = {};
    for (const key of Object.keys(res.mapIdBitmap).sort()) {
      const raw = res.mapIdBitmap[key];
      if (raw && raw.length > 0) {
        mapIdBitmap[key] = [...decodeRoaringBitmap(raw)].sort((a, b) => a - b);
      }
    }
    const storageInfos: Record<string, { type: string; fileSize: string }> = {};
    for (const key of Object.keys(res.committedPrimaryStorageInfos).sort()) {
      const info = res.committedPrimaryStorageInfos[key];
      if (info) storageInfos[key] = { type: normalizeStorageType(info.type), fileSize: String(info.fileSize) };
    }
    return {
      op: 'commit',
      status: res.status,
      committedPrimaryIds: [...res.committedPrimaryIds].sort(),
      failedPrimaryIds: [...res.failedPrimaryIds].sort(),
      totalWritten: String(res.totalWritten),
      fileCount: res.fileCount,
      mapIdBitmap,
      storageInfos,
    };
  }

  if (op.op === 'fetch') {
    const shuffleKey = `${appId}-${op.shuffleId}`;
    using fc = await openSession(worker.ports.fetch, { timeoutMs });
    const opened = await openStream(
      fc,
      { shuffleKey, fileName: op.fileName, startIndex: op.startIndex, endIndex: op.endIndex },
      timeoutMs,
    );
    if (!opened.ok) {
      return { op: 'fetch', ok: false, empty: true, batches: [] };
    }
    if (opened.handler.numChunks === 0) {
      sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.handler.streamId });
      return { op: 'fetch', ok: true, empty: true, batches: [] };
    }
    const rawBytes = await readAllChunks(fc, opened.handler, timeoutMs);
    const batches: BatchDigest[] = parseBatches(rawBytes).map(b => ({
      mapId: b.mapId,
      attemptId: b.attemptId,
      batchId: b.batchId,
      payloadSha256: sha256(b.payload),
    }));
    return {
      op: 'fetch',
      ok: true,
      empty: false,
      batches,
    };
  }

  if (op.op === 'destroy') {
    const shuffleKey = `${appId}-${op.shuffleId}`;
    const res = await destroyWorkerSlots(
      worker.ports.rpc,
      { shuffleKey, primaryLocations: [...op.primaryLocations] },
      { serdeVersion: op.serdeVersion, timeoutMs },
    );
    return {
      op: 'destroy',
      status: res.status,
      failedPrimaries: [...res.failedPrimaries].sort(),
    };
  }

  const httpRes = await httpRequest(worker.ports.http, { path: op.path }, timeoutMs);
  if (op.path === '/api/v1/workers') {
    const parsed = parseApiJson(httpRes, WorkerInfoResponseSchema, 'GET /api/v1/workers');
    return {
      op: 'http',
      path: op.path,
      status: httpRes.status,
      summary: {
        isRegistered: parsed.isRegistered,
        isShutdown: parsed.isShutdown,
        isDecommissioning: parsed.isDecommissioning,
        workerState: parsed.workerState.toLowerCase(),
      },
    };
  }
  if (op.path === '/api/v1/shuffles') {
    const parsed = parseApiJson(httpRes, ShufflesResponseSchema, 'GET /api/v1/shuffles');
    return {
      op: 'http',
      path: op.path,
      status: httpRes.status,
      summary: { shuffleIds: parsed.shuffleIds.filter(id => id.startsWith(`${appId}-`)).sort() },
    };
  }
  if (op.path === '/api/v1/applications') {
    const parsed = parseApiJson(httpRes, ApplicationsResponseSchema, 'GET /api/v1/applications');
    return {
      op: 'http',
      path: op.path,
      status: httpRes.status,
      summary: { hasApp: parsed.applications.includes(appId) },
    };
  }
  return {
    op: 'http',
    path: op.path,
    status: httpRes.status,
    summary: { body: httpRes.body.trim().toLowerCase() },
  };
}

export async function runDifferentialComparison(
  ctx: OracleContext,
  options: { readonly seed?: number; readonly steps?: number } = {},
): Promise<string> {
  assert(ctx.classpath && ctx.source, 'Pinned Celeborn 0.7.0 JVM classpath and source are required for differential oracle');
  const seed = options.seed ?? ctx.diffSeed ?? DEFAULT_DIFF_SEED;
  const steps = options.steps ?? ctx.diffSteps ?? DEFAULT_DIFF_STEPS;
  const ops = generateDiffOps(seed, steps);

  await using cluster = createClusterHarness(ctx);
  const master = ctx.master ?? (await cluster.startMaster({
    extraProps: { 'celeborn.master.heartbeat.worker.timeout': '60000' },
  }));
  const workerProps = {
    'celeborn.shuffle.chunk.size': '16k',
    'celeborn.worker.flusher.buffer.size': '4k',
    'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
  };
  const jvmRef = await cluster.startWorker({
    id: 'jvm-reference',
    kind: 'jvm',
    master,
    launcher: createJvmWorkerLauncher(ctx.classpath),
    cwd: ctx.source,
    extraProps: workerProps,
  });
  const candidate = await cluster.startWorker({
    id: ctx.subjectKind === 'jvm' ? 'jvm-candidate' : 'rust-candidate',
    kind: ctx.subjectKind,
    master,
    launcher:
      ctx.subjectKind === 'jvm'
        ? createJvmWorkerLauncher(ctx.classpath)
        : createDirectBinaryLauncher(ctx.binary),
    cwd: ctx.subjectKind === 'jvm' ? ctx.source : ctx.target,
    extraProps: workerProps,
  });

  const appId = `oracle-diff-${seed}`;
  for (let step = 0; step < ops.length; step += 1) {
    const op = ops[step];
    const [refObs, candObs] = await Promise.all([
      executeDiffOp(jvmRef, appId, op, ctx.timeoutMs),
      executeDiffOp(candidate, appId, op, ctx.timeoutMs),
    ]);
    const diff = compareObservations(seed, step, op, refObs, candObs);
    if (diff !== null) {
      throw new MismatchError(diff);
    }
  }

  return `Differential oracle matched JVM Celeborn 0.7.0 across ${ops.length} steps (seed=${seed}, subject=${ctx.subjectKind})`;
}
