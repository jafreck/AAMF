import { requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { MismatchError, httpRequest, openSession } from '../client/session.ts';
import { createShuffleClient, verifyStandardShuffleReads, writeStandardShuffle } from '../client/shuffle-client.ts';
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
import { assert, assertBytesEqual, assertStatus, requireOpenStream, waitFor } from '../harness/assert.ts';
import {
  type OracleContext,
  type WorkerNode,
  createClusterHarness,
  makePartitionLocation,
} from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import { type PartitionLocationInit, StreamType } from '../wire/transport.ts';
import {
  PROMETHEUS_METRICS_PROPS,
  matchesShufflePath,
  memoryEvictionProps,
  verifyMemoryEvictionReads,
  writeMemoryEvictionShuffle,
} from './storage-helpers.ts';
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
    'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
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
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({
        extraProps: garageBaseProps(ctx),
      });
      const worker = await cluster.startWorker({
        id: 's3-garage-worker',
        prefix: 'worker',
        master,
        extraProps: garageBaseProps(ctx, { 'celeborn.worker.heartbeat.timeout': '2000' }),
      });

      const appId = 'oracle-garage-s3';
      const shuffleId = 201;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus(
        (
          await requestSlots(
            master.ports.rpc,
            { applicationId: appId, shuffleId, partitionIdList: [0, 1], availableStorageTypes: STORAGE_MASK.S3 },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(Garage S3)',
      );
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

      const activeUploadsBeforeDestroy = await ctx.s3.listMultipartUploads();
      assert(
        activeUploadsBeforeDestroy.length >= 1,
        `Expected >=1 in-progress multipart upload in Garage before DestroyWorkerSlots/CommitFiles, got ${activeUploadsBeforeDestroy.length}`,
      );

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
      assert(commit.totalWritten === BigInt(expectedBytes.length), `Garage CommitFiles totalWritten mismatch: ${commit.totalWritten} != ${expectedBytes.length}`);
      assert(commit.fileCount === 1, `Garage CommitFiles fileCount expected 1, got ${commit.fileCount}`);
      assert(info0.fileSize === BigInt(expectedBytes.length), `Garage storageInfo.fileSize mismatch: ${info0.fileSize} != ${expectedBytes.length}`);

      const head = await ctx.s3.headObject(info0.filePath);
      assert(head !== null, `HEAD ${info0.filePath} failed in Garage`);
      assert(head.contentLength === expectedBytes.length, `Garage HEAD contentLength mismatch: ${head.contentLength} != ${expectedBytes.length}`);
      const multipartEtag = /^[0-9a-f]{32}-(\d+)$/i.exec(head.etag);
      assert(
        multipartEtag !== null && Number(multipartEtag[1]) >= 2,
        `Expected Garage multipart ETag <md5>-<parts>=2 (not single PutObject), got ETag=${JSON.stringify(head.etag)}`,
      );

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

      assertStatus(
        (await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'Master UnregisterShuffle(Garage S3)',
      );
      await waitFor(
        async () => !(await ctx.s3!.objectExists(info0.filePath)),
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 250,
          description: `Garage S3 object deletion for expired shuffle ${shuffleKey}`,
        },
      );
      return `Garage S3 SigV4 multipart upload (${expectedBytes.length}B, etag=${head.etag}), DestroyWorkerSlots abort (0 leaked uploads), and expiry deletion verified`;
    },
  },
  {
    id: 's3-garage-memory-eviction-to-s3',
    suite: 's3',
    dualClient: true,
    tags: ['s3', 'garage', 'tiering'],
    async run(ctx) {
      assert(ctx.s3, 'Garage S3 backend required');
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({
        extraProps: garageBaseProps(ctx),
      });
      const worker = await cluster.startWorker({
        id: 's3-garage-evict-worker',
        prefix: 'worker',
        master,
        extraProps: garageBaseProps(ctx, memoryEvictionProps('MEMORY,S3', PROMETHEUS_METRICS_PROPS)),
      });

      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'NONE',
        availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.S3,
        extraProps: garageBaseProps(ctx, { 'celeborn.storage.availableTypes': 'MEMORY,S3' }),
      });
      const written = await writeMemoryEvictionShuffle(client, {
        shuffleId: 202,
        tagPrefix: 'garage-evict',
      });
      const s3Keys = await ctx.s3.listKeys();
      assert(
        s3Keys.some(k => matchesShufflePath(k, written.appId, written.shuffleId) && k.endsWith('/1-0-0')),
        `Expected evicted partition 1-0-0 in Garage S3, got ${JSON.stringify(s3Keys)}`,
      );
      assert(
        !s3Keys.some(k => matchesShufflePath(k, written.appId, written.shuffleId) && k.endsWith('/0-0-0')),
        `Expected small partition 0-0-0 to stay in MEMORY rather than Garage S3, got ${JSON.stringify(s3Keys)}`,
      );
      await verifyMemoryEvictionReads(client, written);

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
      const evicted = parsePrometheusMetrics(prom.body).find(
        s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedDfsFileCount_Value',
      );
      assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted DFS file metric >= 1');
      await client.cleanupShuffle(written.shuffleId);
      return `[${ctx.clientKind}] MEMORY->Garage S3 eviction (small in MEMORY, large evicted to Garage S3), eviction metrics, and byte-exact read verified`;
    },
  },
  {
    id: 's3-garage-reduce-and-expiry',
    suite: 's3',
    dualClient: true,
    tags: ['s3', 'garage', 'reduce'],
    async run(ctx) {
      assert(ctx.s3, 'Garage S3 backend required');
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({
        extraProps: garageBaseProps(ctx),
      });
      await cluster.startWorker({
        id: 's3-garage-client-worker',
        prefix: 'worker',
        master,
        extraProps: garageBaseProps(ctx, { 'celeborn.worker.heartbeat.timeout': '2000' }),
      });

      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'LZ4',
        availableStorageTypes: STORAGE_MASK.S3,
        extraProps: garageBaseProps(ctx),
      });
      const written = await writeStandardShuffle(client, {
        shuffleId: 203,
        tagPrefix: 'garage-red',
        numMappers: 3,
        numPartitions: 2,
        repeatPerPush: 256,
      });
      await verifyStandardShuffleReads(client, written, { checkSubRange: true });
      await client.cleanupShuffle(written.shuffleId);
      await waitFor(
        async () => !(await ctx.s3!.listKeys()).some(k => matchesShufflePath(k, client.appId, written.shuffleId)),
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 250,
          description: `Garage S3 object cleanup for ${client.appId}-${written.shuffleId}`,
        },
      );
      return `[${ctx.clientKind}] Garage S3 reduce push/merge/commit, sub-range read, and expiry cleanup verified`;
    },
  },
];
