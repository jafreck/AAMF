import { MismatchError, httpRequest, openSession } from '../client/session.ts';
import { commitFiles, openStream, pushData, readAllChunks, reserveSlots } from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, requireOpenStream } from '../harness/assert.ts';
import { type OracleContext, type WorkerNode, makePartitionLocation } from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_TYPE } from '../wire/frame.ts';
import type { PbCommitFilesResponse, PbStorageInfo } from '../wire/transport.ts';

export const PROMETHEUS_METRICS_PROPS: Readonly<Record<string, string>> = Object.freeze({
  'celeborn.metrics.enabled': 'true',
  'celeborn.metrics.conf.*.sink.prometheusServlet.class':
    'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
});

export function memoryEvictionProps(
  tiers: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'celeborn.storage.availableTypes': tiers,
    'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
    'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
    'celeborn.worker.directMemoryRatioToResume': '0.7',
    'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
    'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
    'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
    'celeborn.worker.storage.createFilePolicy': tiers,
    'celeborn.worker.storage.evictFilePolicy': tiers,
    ...extra,
  };
}

export interface MemoryEvictionFlowParams {
  ctx: OracleContext;
  worker: WorkerNode;
  appId: string;
  shuffleId: number;
  tagPrefix: string;
  storageMask: number;
  mountPoint?: string;
  expectedEvictedType: number;
  largePartBBytes?: number;
  verifySmallMemoryRead?: boolean;
  evictedMetricNames?: readonly string[];
}

export interface MemoryEvictionFlowResult {
  shuffleKey: string;
  small: Buffer;
  largeExpected: Buffer;
  smallInfo: PbStorageInfo;
  largeInfo: PbStorageInfo;
  commit: PbCommitFilesResponse;
}

export async function runMemoryEvictionFlow(
  params: MemoryEvictionFlowParams,
): Promise<MemoryEvictionFlowResult> {
  const {
    ctx,
    worker,
    appId,
    shuffleId,
    tagPrefix,
    storageMask,
    mountPoint = '',
    expectedEvictedType,
    largePartBBytes = 20480,
    verifySmallMemoryRead = true,
    evictedMetricNames,
  } = params;
  const shuffleKey = `${appId}-${shuffleId}`;
  const memInfo = { type: STORAGE_TYPE.MEMORY, mountPoint, availableStorageTypes: storageMask };
  assertStatus(
    (
      await reserveSlots(
        worker.ports.rpc,
        {
          applicationId: appId,
          shuffleId,
          primaryLocations: [
            makePartitionLocation(worker, { id: 0, storageInfo: memInfo }),
            makePartitionLocation(worker, { id: 1, storageInfo: memInfo }),
          ],
          availableStorageTypes: storageMask,
        },
        { timeoutMs: ctx.timeoutMs },
      )
    ).status,
    STATUS_CODE.SUCCESS,
    `ReserveSlots(${tagPrefix})`,
  );

  const small = buildBatch(0, 0, 0, deterministicPayload(`${tagPrefix}-small`, 1024));
  const largeA = buildBatch(0, 0, 1, deterministicPayload(`${tagPrefix}-large-a`, 20480));
  const largeB = buildBatch(0, 0, 2, deterministicPayload(`${tagPrefix}-large-b`, largePartBBytes));
  {
    using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
    assertStatus(
      (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: small }, ctx.timeoutMs)).status,
      STATUS_CODE.SUCCESS,
      `PushData(${tagPrefix} small)`,
    );
    assertStatus(
      (await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeA }, ctx.timeoutMs)).status,
      STATUS_CODE.SUCCESS,
      `PushData(${tagPrefix} large A)`,
    );
    assertStatus(
      (await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeB }, ctx.timeoutMs)).status,
      STATUS_CODE.SUCCESS,
      `PushData(${tagPrefix} large B)`,
    );
  }

  const commit = await commitFiles(
    worker.ports.rpc,
    {
      applicationId: appId,
      shuffleId,
      primaryIds: ['0-0', '1-0'],
      mapAttempts: [0],
      epoch: 1,
    },
    { timeoutMs: ctx.timeoutMs },
  );
  assertStatus(commit.status, STATUS_CODE.SUCCESS, `CommitFiles(${tagPrefix})`);
  const smallInfo = commit.committedPrimaryStorageInfos['0-0'];
  const largeInfo = commit.committedPrimaryStorageInfos['1-0'];
  if (smallInfo?.type !== STORAGE_TYPE.MEMORY) {
    throw new MismatchError(`Expected 0-0 to remain MEMORY (${STORAGE_TYPE.MEMORY}), got ${smallInfo?.type}`);
  }
  if (largeInfo?.type !== expectedEvictedType) {
    throw new MismatchError(`Expected 1-0 to evict to storageType ${expectedEvictedType}, got ${largeInfo?.type}`);
  }

  if (verifySmallMemoryRead) {
    using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
    const open0 = requireOpenStream(
      await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
      `OpenStream(${tagPrefix} MEMORY 0-0-0) failed`,
    );
    assertBytesEqual(small, await readAllChunks(fc, open0, ctx.timeoutMs), `${tagPrefix} MEMORY-resident 0-0-0`);
  }

  if (evictedMetricNames && evictedMetricNames.length > 0) {
    const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
    assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
    const evicted = parsePrometheusMetrics(prom.body).find(s => evictedMetricNames.includes(s.name));
    assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted file metric >= 1');
  }

  return {
    shuffleKey,
    small,
    largeExpected: Buffer.concat([largeA, largeB]),
    smallInfo,
    largeInfo,
    commit,
  };
}
