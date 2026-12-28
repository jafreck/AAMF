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
import { assert, assertBytesEqual, assertStatus, errorMessage, requireOpenStream, tailLog, waitFor } from '../harness/assert.ts';
import {
  type OracleContext,
  type WorkerNode,
  assertNoMasterValidationErrors,
  createClusterHarness,
  makePartitionLocation,
} from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import { type PartitionLocationInit, StreamType } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

function garageBaseProps(ctx: OracleContext, extra: Record<string, string> = {}): Record<string, string> {
  assert(ctx.s3, 'Garage S3 backend required');
  return {
    'celeborn.storage.availableTypes': 'S3',
    'celeborn.storage.s3.dir': ctx.s3.s3Dir,
    'celeborn.storage.s3.endpoint.region': ctx.s3.region,
    'celeborn.worker.flusher.s3.buffer.size': '5m',
    'celeborn.hadoop.fs.s3a.endpoint': ctx.s3.endpoint,
    'celeborn.hadoop.fs.s3a.endpoint.region': ctx.s3.region,
    'celeborn.hadoop.fs.s3a.path.style.access': 'true',
    'celeborn.hadoop.fs.s3a.connection.ssl.enabled': 'false',
    'celeborn.hadoop.fs.s3a.directory.marker.retention': 'keep',
    'celeborn.hadoop.fs.s3a.attempts.maximum': '3',
    'celeborn.hadoop.fs.s3a.retry.limit': '3',
    'celeborn.hadoop.fs.s3a.aws.credentials.provider': 'org.apache.hadoop.fs.s3a.SimpleAWSCredentialsProvider',
    'celeborn.hadoop.fs.s3a.access.key': ctx.s3.accessKey,
    'celeborn.hadoop.fs.s3a.secret.key': ctx.s3.secretKey,
    'celeborn.worker.heartbeat.timeout': '2000',
    ...extra,
  };
}

function makeS3Location(worker: WorkerNode, options: { id?: number; epoch?: number; mode?: number } = {}): PartitionLocationInit {
  return makePartitionLocation(worker, {
    ...options,
    storageInfo: { type: STORAGE_TYPE.S3, mountPoint: '', availableStorageTypes: STORAGE_MASK.S3 },
  });
}

export const S3_SCENARIOS: readonly Scenario[] = [
  {
    id: 's3-garage-reduce-multipart-and-expiry',
    suite: 's3',
    tags: ['s3', 'garage', 'reduce'],
    async run(ctx) {
      assert(ctx.s3, 'Garage S3 backend required');
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 's3-garage-worker',
        prefix: 'worker',
        extraProps: garageBaseProps(ctx),
      });

      try {
      const appId = 'oracle-garage-s3';
      const shuffleId = 201;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus(
        (
          await reserveSlots(
            worker.ports.rpc,
            {
              applicationId: appId,
              shuffleId,
              primaryLocations: [makeS3Location(worker, { id: 0 }), makeS3Location(worker, { id: 1 })],
              availableStorageTypes: STORAGE_MASK.S3,
            },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(Garage S3)',
      );

      const part1Bytes = 5 * 1024 * 1024 + 65536;
      const b0 = buildBatch(0, 0, 0, deterministicPayload('garage-part-1', part1Bytes));
      const b1 = buildBatch(1, 0, 0, deterministicPayload('garage-part-2', 65536));
      const bAbort = buildBatch(0, 0, 1, deterministicPayload('garage-abort', part1Bytes));

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: b0 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(Garage S3 part 1)');
        assertStatus(
          (await pushMergedData(pc, { shuffleKey, partitionUniqueIds: ['0-0'], batchOffsets: [0], body: b1 }, ctx.timeoutMs)).status,
          STATUS_CODE.SUCCESS,
          'PushMergedData(Garage S3 part 2)',
        );
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: bAbort }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(Garage S3 abort target)');
      }

      assertStatus(
        (
          await destroyWorkerSlots(
            worker.ports.rpc,
            { shuffleKey, primaryLocations: ['1-0'] },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots(Garage S3 1-0)',
      );

      const commit = await commitFiles(
        worker.ports.rpc,
        {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0, 0],
          epoch: 1,
        },
        { timeoutMs: ctx.timeoutMs },
      );
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(Garage S3)');
      const info0 = commit.committedPrimaryStorageInfos['0-0'];
      if (info0?.type !== STORAGE_TYPE.S3) {
        throw new MismatchError(`Expected 0-0 storage type S3 (${STORAGE_TYPE.S3}), got ${info0?.type}`);
      }
      assert(info0.filePath.includes('/0-0-0'), `Expected S3 filePath ending in /0-0-0, got ${info0.filePath}`);

      const expectedBytes = Buffer.concat([b0, b1]);
      assertBytesEqual(expectedBytes, await ctx.s3.readObject(info0.filePath), 'Garage S3 committed 0-0-0 bytes');

      const keys = await ctx.s3.listKeys();
      assert(!keys.some(k => k.endsWith('/1-0-0')), `Destroyed slot 1-0 should not exist in Garage bucket: ${JSON.stringify(keys)}`);
      const leakedUploads = await ctx.s3.listMultipartUploads();
      assert(leakedUploads.length === 0, `Expected 0 leaked multipart uploads in Garage, got ${JSON.stringify(leakedUploads)}`);

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
          'OpenStream(Garage S3 0-0-0) failed',
        );
        if (opened.numChunks > 0) {
          assertBytesEqual(expectedBytes, await readAllChunks(fc, opened, ctx.timeoutMs), 'Garage S3 fetched bytes');
        } else {
          sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
        }
      }

      ctx.masters.addExpiredShuffle(shuffleKey);
      await waitFor(
        async () => !(await ctx.s3!.objectExists(info0.filePath)),
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 250,
          description: `Garage S3 object deletion for expired shuffle ${shuffleKey}`,
        },
      );
      assertNoMasterValidationErrors(ctx);
      return `Garage S3 SigV4 multipart upload (${expectedBytes.length}B), DestroyWorkerSlots abort (0 leaked uploads), and expiry deletion verified`;
      } catch (error) {
        throw new MismatchError(`${errorMessage(error)}\n--- worker output ---\n${tailLog(worker.output)}`);
      }
    },
  },
  {
    id: 's3-garage-memory-eviction-to-s3',
    suite: 's3',
    tags: ['s3', 'garage', 'tiering'],
    async run(ctx) {
      assert(ctx.s3, 'Garage S3 backend required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 's3-garage-evict-worker',
        prefix: 'worker',
        extraProps: garageBaseProps(ctx, {
          'celeborn.storage.availableTypes': 'MEMORY,S3',
          'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
          'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
          'celeborn.worker.directMemoryRatioToResume': '0.7',
          'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
          'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
          'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
          'celeborn.worker.storage.createFilePolicy': 'MEMORY,S3',
          'celeborn.worker.storage.evictFilePolicy': 'MEMORY,S3',
          'celeborn.metrics.enabled': 'true',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        }),
      });

      try {
      const appId = 'oracle-garage-evict';
      const shuffleId = 202;
      const shuffleKey = `${appId}-${shuffleId}`;
      const mask = STORAGE_MASK.MEMORY | STORAGE_MASK.S3;
      const memInfo = { type: STORAGE_TYPE.MEMORY, mountPoint: '', availableStorageTypes: mask };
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
              availableStorageTypes: mask,
            },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(MEMORY,S3 Garage)',
      );

      const small = buildBatch(0, 0, 0, deterministicPayload('garage-mem-small', 1024));
      const largeA = buildBatch(0, 0, 1, deterministicPayload('garage-evict-a', 20480));
      const largeB = buildBatch(0, 0, 2, deterministicPayload('garage-evict-b', 20480));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: small }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(MEMORY small)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeA }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(evict large A)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeB }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(evict large B)');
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
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(MEMORY,S3 Garage)');
      const smallInfo = commit.committedPrimaryStorageInfos['0-0'];
      const largeInfo = commit.committedPrimaryStorageInfos['1-0'];
      if (smallInfo?.type !== STORAGE_TYPE.MEMORY) {
        throw new MismatchError(`Expected 0-0 to remain MEMORY (${STORAGE_TYPE.MEMORY}), got ${smallInfo?.type}`);
      }
      if (largeInfo?.type !== STORAGE_TYPE.S3) {
        throw new MismatchError(`Expected 1-0 to evict to S3 (${STORAGE_TYPE.S3}), got ${largeInfo?.type}`);
      }

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const open0 = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(MEMORY 0-0-0) failed');
        assertBytesEqual(small, await readAllChunks(fc, open0, ctx.timeoutMs), 'MEMORY-resident partition 0-0-0');
      }
      assertBytesEqual(Buffer.concat([largeA, largeB]), await ctx.s3.readObject(largeInfo.filePath), 'Evicted Garage S3 partition 1-0-0 bytes');

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
      const evicted = parsePrometheusMetrics(prom.body).find(
        s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedDfsFileCount_Value',
      );
      assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted file metric >= 1');
      assertNoMasterValidationErrors(ctx);
      return 'MEMORY->Garage S3 eviction (small stays in MEMORY, large evicted to Garage S3 with byte-exact persistence and metrics) verified';
      } catch (error) {
        throw new MismatchError(`${errorMessage(error)}\n--- worker output ---\n${tailLog(worker.output)}`);
      }
    },
  },
];
