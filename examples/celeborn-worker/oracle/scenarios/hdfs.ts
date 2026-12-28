import { MismatchError, httpRequest, openSession } from '../client/session.ts';
import {
  assertNoDataWhileBlocked,
  commitFiles,
  destroyWorkerSlots,
  drainCreditStream,
  mapPartitionHandshake,
  mapPartitionRegionFinish,
  mapPartitionRegionStart,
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
  assertNoMasterValidationErrors,
  createClusterHarness,
  makePartitionLocation,
} from '../harness/cluster.ts';
import { buildBatch, buildMapRecord, decodeRoaringBitmap, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import { type PartitionLocationInit, StreamType } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

function hdfsBaseProps(ctx: OracleContext, extra: Record<string, string> = {}): Record<string, string> {
  assert(ctx.hdfs, 'HDFS backend required');
  return {
    'celeborn.storage.availableTypes': 'HDFS',
    'celeborn.storage.hdfs.dir': ctx.hdfs.baseDir,
    'celeborn.worker.flusher.hdfs.buffer.size': '32k',
    'celeborn.worker.flusher.hdfs.threads': '2',
    'celeborn.hadoop.fs.defaultFS': ctx.hdfs.hdfsUri,
    'celeborn.hadoop.dfs.replication': '1',
    'celeborn.hadoop.dfs.client.use.datanode.hostname': 'true',
    'celeborn.hadoop.dfs.datanode.use.datanode.hostname': 'true',
    ...extra,
  };
}

function makeHdfsLocation(
  worker: WorkerNode,
  options: { id?: number; epoch?: number; mode?: number; peer?: PartitionLocationInit } = {},
): PartitionLocationInit {
  return makePartitionLocation(worker, {
    ...options,
    storageInfo: { type: STORAGE_TYPE.HDFS, mountPoint: '', availableStorageTypes: STORAGE_MASK.HDFS },
  });
}

export const HDFS_SCENARIOS: readonly Scenario[] = [
  {
    id: 'hdfs-reduce-push-commit-read',
    suite: 'hdfs',
    tags: ['hdfs', 'reduce'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'hdfs-reduce-worker', prefix: 'worker', extraProps: hdfsBaseProps(ctx) });
      const appId = 'oracle-hdfs-reduce';
      const shuffleId = 101;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makeHdfsLocation(worker, { id: 0 }), makeHdfsLocation(worker, { id: 1 })],
            availableStorageTypes: STORAGE_MASK.HDFS,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(HDFS reduce)',
      );

      const b0 = buildBatch(0, 0, 0, deterministicPayload('hdfs-red-0', 40960));
      const b1 = buildBatch(1, 0, 0, deterministicPayload('hdfs-red-1', 40960));
      const b2 = buildBatch(0, 0, 1, deterministicPayload('hdfs-red-2', 24576));
      const b3 = buildBatch(0, 0, 0, deterministicPayload('hdfs-red-p1', 36864));

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: b0 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HDFS 0-0 part 1)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: b1 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HDFS 0-0 part 2)');
        assertStatus(
          (await pushMergedData(pc, { shuffleKey, partitionUniqueIds: ['0-0', '1-0'], batchOffsets: [0, b2.length], body: Buffer.concat([b2, b3]) }, ctx.timeoutMs)).status,
          STATUS_CODE.SUCCESS,
          'PushMergedData(HDFS 0-0, 1-0)',
        );
      }

      const commit = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0', '1-0'], mapAttempts: [0, 0], epoch: 1 });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS reduce)');
      const info0 = commit.committedPrimaryStorageInfos['0-0'];
      const info1 = commit.committedPrimaryStorageInfos['1-0'];
      if (info0?.type !== STORAGE_TYPE.HDFS) throw new MismatchError(`Expected 0-0 storage type HDFS (${STORAGE_TYPE.HDFS}), got ${info0?.type}`);
      if (info1?.type !== STORAGE_TYPE.HDFS) throw new MismatchError(`Expected 1-0 storage type HDFS (${STORAGE_TYPE.HDFS}), got ${info1?.type}`);
      assert(info0.filePath.startsWith('hdfs://') && info1.filePath.startsWith('hdfs://'), 'Expected hdfs:// filePaths');

      const expected0 = Buffer.concat([b0, b1, b2]);
      assertBytesEqual(expected0, await ctx.hdfs.readFile(info0.filePath), 'HDFS committed partition 0-0-0 bytes');
      assertBytesEqual(b3, await ctx.hdfs.readFile(info1.filePath), 'HDFS committed partition 1-0-0 bytes');

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
          'OpenStream(HDFS 0-0-0) failed',
        );
        assert(opened.numChunks === 0, `Expected OpenStream(HDFS reduce) numChunks=0, got ${opened.numChunks}`);
        sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
      }
      assertNoMasterValidationErrors(ctx);
      return `HDFS reduce PushData/PushMergedData/CommitFiles (${expected0.length + b3.length}B verified) and OpenStream(numChunks=0) verified`;
    },
  },
  {
    id: 'hdfs-map-partition-credit-read',
    suite: 'hdfs',
    tags: ['hdfs', 'map'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'hdfs-map-worker', prefix: 'worker', extraProps: hdfsBaseProps(ctx) });
      const appId = 'oracle-hdfs-map';
      const shuffleId = 102;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makeHdfsLocation(worker, { id: 0 })],
            partitionType: PARTITION_TYPE.MAP,
            availableStorageTypes: STORAGE_MASK.HDFS,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(HDFS map)',
      );

      const sub0Payload = deterministicPayload('hdfs-map-sub0', 2048);
      const sub1PayloadA = deterministicPayload('hdfs-map-sub1-a', 2048);
      const sub1PayloadB = deterministicPayload('hdfs-map-sub1-b', 2048);
      const bcastPayload = deterministicPayload('hdfs-map-bcast', 1024);

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, sub0Payload) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'HDFS Map PushData(sub0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, sub1PayloadA) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'HDFS Map PushData(sub1-a)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 2, sub1PayloadB) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'HDFS Map PushData(sub1-b)');
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);

        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 1, isBroadcast: true }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 3, bcastPayload) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'HDFS Map PushData(broadcast)');
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
      }

      const commit = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS map)');
      const info0 = commit.committedPrimaryStorageInfos['0-0'];
      if (info0?.type !== STORAGE_TYPE.HDFS) throw new MismatchError(`Expected HDFS map storage type ${STORAGE_TYPE.HDFS}, got ${info0?.type}`);
      assert(await ctx.hdfs.pathExists(info0.filePath), `Expected HDFS map data file at ${info0.filePath}`);
      assert(await ctx.hdfs.pathExists(`${info0.filePath}.index`), `Expected HDFS map index file at ${info0.filePath}.index`);

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 0 }, ctx.timeoutMs),
          'HDFS Map OpenStream failed',
        );
        const { backlogSeen } = await assertNoDataWhileBlocked(fc, 250, 'HDFS map stream sent data before credit was granted (initialCredit=0)');
        const { data: combined } = await drainCreditStream(fc, opened.streamId, ctx.timeoutMs, Math.max(4, backlogSeen));
        assert(combined.includes(sub1PayloadA) && combined.includes(sub1PayloadB), 'HDFS map credit stream missing subpartition 1 payloads');
        assert(combined.includes(bcastPayload), 'HDFS map credit stream missing broadcast payload');
        assert(!combined.includes(sub0Payload), 'HDFS map credit stream leaked subpartition 0 payload');
      }
      assertNoMasterValidationErrors(ctx);
      return 'HDFS map partition data+index files, initialCredit=0 backpressure, and DfsPartitionDataReader credit stream verified';
    },
  },
  {
    id: 'hdfs-memory-eviction-to-hdfs',
    suite: 'hdfs',
    tags: ['hdfs', 'tiering'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'hdfs-evict-worker',
        prefix: 'worker',
        extraProps: hdfsBaseProps(ctx, {
          'celeborn.storage.availableTypes': 'MEMORY,HDFS',
          'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
          'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
          'celeborn.worker.directMemoryRatioToResume': '0.7',
          'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
          'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
          'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
          'celeborn.worker.storage.createFilePolicy': 'MEMORY,HDFS',
          'celeborn.worker.storage.evictFilePolicy': 'MEMORY,HDFS',
          'celeborn.metrics.enabled': 'true',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        }),
      });
      const appId = 'oracle-hdfs-evict';
      const shuffleId = 103;
      const shuffleKey = `${appId}-${shuffleId}`;
      const mask = STORAGE_MASK.MEMORY | STORAGE_MASK.HDFS;
      const memInfo = { type: STORAGE_TYPE.MEMORY, mountPoint: '', availableStorageTypes: mask };

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [
              makePartitionLocation(worker, { id: 0, storageInfo: memInfo }),
              makePartitionLocation(worker, { id: 1, storageInfo: memInfo }),
            ],
            availableStorageTypes: mask,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(MEMORY,HDFS)',
      );

      const smallBatch = buildBatch(0, 0, 0, deterministicPayload('hdfs-mem-small', 1024));
      const largeBatchA = buildBatch(0, 0, 1, deterministicPayload('hdfs-evict-a', 20480));
      const largeBatchB = buildBatch(0, 0, 2, deterministicPayload('hdfs-evict-b', 20480));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: smallBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(MEMORY small)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchA }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(evict large A)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchB }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(evict large B)');
      }

      const commit = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0', '1-0'], mapAttempts: [0], epoch: 1 });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(MEMORY,HDFS)');
      const smallInfo = commit.committedPrimaryStorageInfos['0-0'];
      const largeInfo = commit.committedPrimaryStorageInfos['1-0'];
      if (smallInfo?.type !== STORAGE_TYPE.MEMORY) throw new MismatchError(`Expected 0-0 to remain MEMORY (${STORAGE_TYPE.MEMORY}), got ${smallInfo?.type}`);
      if (largeInfo?.type !== STORAGE_TYPE.HDFS) throw new MismatchError(`Expected 1-0 to evict to HDFS (${STORAGE_TYPE.HDFS}), got ${largeInfo?.type}`);
      assert(largeInfo.filePath.startsWith('hdfs://'), `Expected evicted 1-0 filePath to start with hdfs://, got ${largeInfo.filePath}`);

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const open0 = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(MEMORY 0-0-0) failed');
        assertBytesEqual(smallBatch, await readAllChunks(fc, open0, ctx.timeoutMs), 'MEMORY-resident partition 0-0-0');
      }
      assertBytesEqual(Buffer.concat([largeBatchA, largeBatchB]), await ctx.hdfs.readFile(largeInfo.filePath), 'Evicted HDFS partition 1-0-0 bytes');

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
      const evicted = parsePrometheusMetrics(prom.body).find(
        s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedDfsFileCount_Value',
      );
      assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted file metric >= 1');
      assertNoMasterValidationErrors(ctx);
      return 'MEMORY->HDFS eviction (small stays in MEMORY, large evicted to HDFS with byte-exact persistence and metrics) verified';
    },
  },
  {
    id: 'hdfs-destroy-and-expiry-cleanup',
    suite: 'hdfs',
    tags: ['hdfs', 'cleanup'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'hdfs-cleanup-worker',
        prefix: 'worker',
        extraProps: hdfsBaseProps(ctx, { 'celeborn.worker.heartbeat.timeout': '2000' }),
      });
      const appId = 'oracle-hdfs-cleanup';
      const destroyShuffleId = 104;
      const expireShuffleId = 105;
      const destroyKey = `${appId}-${destroyShuffleId}`;
      const expireKey = `${appId}-${expireShuffleId}`;

      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: destroyShuffleId, primaryLocations: [makeHdfsLocation(worker)], availableStorageTypes: STORAGE_MASK.HDFS })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(HDFS destroy)');
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: expireShuffleId, primaryLocations: [makeHdfsLocation(worker)], availableStorageTypes: STORAGE_MASK.HDFS })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(HDFS expiry)');

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey: destroyKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('hdfs-destroy', 40960)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HDFS uncommitted destroy)');
        assertStatus((await pushData(pc, { shuffleKey: expireKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('hdfs-expire', 40960)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HDFS commit-then-expire)');
      }

      assertStatus((await destroyWorkerSlots(worker.ports.rpc, { shuffleKey: destroyKey, primaryLocations: ['0-0'] })).status, STATUS_CODE.SUCCESS, 'DestroyWorkerSlots(HDFS)');
      const commitExpire = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId: expireShuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 });
      assertStatus(commitExpire.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS expire)');
      const expireInfo = commitExpire.committedPrimaryStorageInfos['0-0'];
      if (expireInfo?.type !== STORAGE_TYPE.HDFS) throw new MismatchError(`Expected HDFS storage type ${STORAGE_TYPE.HDFS}, got ${expireInfo?.type}`);
      assert(await ctx.hdfs.pathExists(expireInfo.filePath), `Expected committed HDFS file at ${expireInfo.filePath}`);

      const destroyCandidate = expireInfo.filePath.replace(`/${expireShuffleId}/0-0-0`, `/${destroyShuffleId}/0-0-0`);
      assert(!(await ctx.hdfs.pathExists(destroyCandidate)), `Uncommitted HDFS file still present after DestroyWorkerSlots: ${destroyCandidate}`);

      ctx.masters.addExpiredShuffle(expireKey);
      const expireDir = expireInfo.filePath.slice(0, expireInfo.filePath.lastIndexOf('/'));
      await waitFor(
        async () => !(await ctx.hdfs!.pathExists(expireInfo.filePath)) && !(await ctx.hdfs!.pathExists(expireDir)),
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 250, description: `HDFS shuffle directory ${expireDir} deletion` },
      );
      assertNoMasterValidationErrors(ctx);
      return 'HDFS DestroyWorkerSlots cleanup and HeartbeatResponse.expiredShuffleKeys HDFS directory deletion verified';
    },
  },
  {
    id: 'hdfs-range-bitmap-and-replication',
    suite: 'hdfs',
    tags: ['hdfs', 'replication', 'reduce'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const w1 = await cluster.startWorker({ id: 'hdfs-rep-worker1', prefix: 'worker1', extraProps: hdfsBaseProps(ctx) });
      const w2 = await cluster.startWorker({ id: 'hdfs-rep-worker2', prefix: 'worker2', extraProps: hdfsBaseProps(ctx) });

      const appId = 'oracle-hdfs-rep';
      const shuffleId = 106;
      const shuffleKey = `${appId}-${shuffleId}`;
      const replicaLoc0 = makeHdfsLocation(w2, { id: 0, mode: 1 });
      const primaryLoc0 = makeHdfsLocation(w1, { id: 0, mode: 0, peer: replicaLoc0 });
      const replicaLoc1 = makeHdfsLocation(w2, { id: 1, mode: 1 });
      const primaryLoc1 = makeHdfsLocation(w1, { id: 1, mode: 0, peer: replicaLoc1 });

      assertStatus(
        (
          await reserveSlots(w1.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [primaryLoc0, primaryLoc1],
            rangeReadFilter: true,
            availableStorageTypes: STORAGE_MASK.HDFS,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(HDFS primary)',
      );
      assertStatus(
        (
          await reserveSlots(w2.ports.rpc, {
            applicationId: appId,
            shuffleId,
            replicaLocations: [replicaLoc0, replicaLoc1],
            rangeReadFilter: true,
            availableStorageTypes: STORAGE_MASK.HDFS,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(HDFS replica)',
      );

      const b2 = buildBatch(2, 0, 0, deterministicPayload('hdfs-rep-m2', 24576));
      const b0 = buildBatch(0, 0, 0, deterministicPayload('hdfs-rep-m0', 24576));
      const b1 = buildBatch(1, 0, 0, deterministicPayload('hdfs-rep-m1', 24576));
      const bRepOnly = buildBatch(0, 0, 0, deterministicPayload('hdfs-rep-only', 24576));
      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        for (const batch of [b2, b0, b1]) {
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HDFS replicated 0-0)');
        }
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: bRepOnly }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HDFS replicated 1-0)');
      }

      assertStatus(
        (await destroyWorkerSlots(w1.ports.rpc, { shuffleKey, primaryLocations: ['1-0'] })).status,
        STATUS_CODE.SUCCESS,
        'Destroy primary 1-0 before committing replica 1-0 on HDFS',
      );

      const c1 = await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0, 0, 0], epoch: 1 });
      const c2 = await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0', '1-0'], mapAttempts: [0, 0, 0], epoch: 1 });
      assertStatus(c1.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS primary)');
      assertStatus(c2.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS replica)');

      const bitmap = c1.mapIdBitmap['0-0'];
      assert(bitmap !== undefined && bitmap.length > 0, 'HDFS CommitFiles missing mapIdBitmap for 0-0');
      const mapIds = decodeRoaringBitmap(bitmap);
      assert(mapIds.has(0) && mapIds.has(1) && mapIds.has(2), `HDFS mapIdBitmap missing expected map IDs: [${[...mapIds].join(',')}]`);

      const pInfo0 = c1.committedPrimaryStorageInfos['0-0'];
      const rInfo0 = c2.committedReplicaStorageInfos['0-0'];
      const rInfo1 = c2.committedReplicaStorageInfos['1-0'];
      assert(pInfo0?.type === STORAGE_TYPE.HDFS, `Expected primary 0-0 on HDFS, got ${pInfo0?.type}`);
      assert(rInfo1?.type === STORAGE_TYPE.HDFS, `Expected replica 1-0 on HDFS after primary destroy, got ${rInfo1?.type}`);
      const expected0 = Buffer.concat([b2, b0, b1]);
      assertBytesEqual(expected0, await ctx.hdfs.readFile(pInfo0.filePath), 'HDFS replicated primary 0-0-0');
      if (rInfo0?.type === STORAGE_TYPE.HDFS) {
        assertBytesEqual(expected0, await ctx.hdfs.readFile(rInfo0.filePath), 'HDFS replicated replica 0-0-1');
      }
      assertBytesEqual(bRepOnly, await ctx.hdfs.readFile(rInfo1.filePath), 'HDFS replicated replica 1-0-1');
      assertNoMasterValidationErrors(ctx);
      return 'HDFS rangeReadFilter mapIdBitmap and 2-worker primary->replica replication verified';
    },
  },
];
