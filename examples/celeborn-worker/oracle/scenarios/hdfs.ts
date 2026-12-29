import { requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { MismatchError, httpRequest, openSession } from '../client/session.ts';
import { createShuffleClient, verifyStandardShuffleReads, writeStandardShuffle } from '../client/shuffle-client.ts';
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
  reserveSlots,
  sendBufferStreamEnd,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertExactMapRecords, assertStatus, delay, listFilesRecursive, requireOpenStream, waitFor } from '../harness/assert.ts';
import {
  type OracleContext,
  type WorkerNode,
  createClusterHarness,
  makePartitionLocation,
  sendSignal,
  waitForExitOrTimeout,
} from '../harness/cluster.ts';
import { buildBatch, buildMapRecord, decodeRoaringBitmap, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import { type PartitionLocationInit, StreamType } from '../wire/transport.ts';
import {
  PROMETHEUS_METRICS_PROPS,
  matchesShufflePath,
  memoryEvictionProps,
  verifyMemoryEvictionReads,
  withRecoveryWorkspace,
  writeMemoryEvictionShuffle,
} from './storage-helpers.ts';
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
    dualClient: true,
    tags: ['hdfs', 'reduce'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const hdfsEnv = { HADOOP_USER_NAME: 'celeborn' };
      const master = await cluster.startMaster({
        extraProps: hdfsBaseProps(ctx),
        extraEnv: hdfsEnv,
      });
      const worker = await cluster.startWorker({
        id: 'hdfs-reduce-worker',
        prefix: 'worker',
        master,
        extraProps: hdfsBaseProps(ctx),
        extraEnv: hdfsEnv,
      });

      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'LZ4',
        availableStorageTypes: STORAGE_MASK.HDFS,
        extraProps: hdfsBaseProps(ctx),
        env: hdfsEnv,
      });
      const written = await writeStandardShuffle(client, {
        shuffleId: 101,
        tagPrefix: 'hdfs-red',
        repeatPerPush: 256,
      });
      const shuffleKey = `${client.appId}-${written.shuffleId}`;
      const hdfsPaths = await ctx.hdfs.listPaths(ctx.hdfs.baseDir);
      assert(
        hdfsPaths.some(p => matchesShufflePath(p, client.appId, written.shuffleId) && p.endsWith('/0-0-0')),
        `Expected committed HDFS partition 0-0-0 under ${ctx.hdfs.baseDir}, got ${JSON.stringify(hdfsPaths)}`,
      );
      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
          'OpenStream(HDFS 0-0-0) failed',
        );
        assert(opened.numChunks === 0, `Expected OpenStream(HDFS reduce) numChunks=0, got ${opened.numChunks}`);
        sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
      }
      await verifyStandardShuffleReads(client, written, { checkSubRange: true });
      await client.cleanupShuffle(written.shuffleId);
      return `[${ctx.clientKind}] HDFS reduce push/merge/commit, OpenStream(numChunks=0), sub-range read, and cleanup verified`;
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
        assertExactMapRecords(
          combined,
          [
            { partitionId: 1, attemptId: 0, batchId: 1, payload: sub1PayloadA },
            { partitionId: 1, attemptId: 0, batchId: 2, payload: sub1PayloadB },
            { partitionId: 0, attemptId: 0, batchId: 3, payload: bcastPayload },
          ],
          'HDFS map credit stream subpartition [1,1] + broadcast',
        );
      }
      return 'HDFS map partition data+index files, initialCredit=0 backpressure, and DfsPartitionDataReader credit stream verified';
    },
  },
  {
    id: 'hdfs-memory-eviction-to-hdfs',
    suite: 'hdfs',
    dualClient: true,
    tags: ['hdfs', 'tiering'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const hdfsEnv = { HADOOP_USER_NAME: 'celeborn' };
      const master = await cluster.startMaster({
        extraProps: hdfsBaseProps(ctx, { 'celeborn.storage.availableTypes': 'MEMORY,HDFS' }),
        extraEnv: hdfsEnv,
      });
      const worker = await cluster.startWorker({
        id: 'hdfs-evict-worker',
        prefix: 'worker',
        master,
        extraProps: hdfsBaseProps(ctx, memoryEvictionProps('MEMORY,HDFS', PROMETHEUS_METRICS_PROPS)),
        extraEnv: hdfsEnv,
      });

      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'NONE',
        availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.HDFS,
        extraProps: hdfsBaseProps(ctx, { 'celeborn.storage.availableTypes': 'MEMORY,HDFS' }),
        env: hdfsEnv,
      });
      const written = await writeMemoryEvictionShuffle(client, {
        shuffleId: 103,
        tagPrefix: 'hdfs-evict',
      });
      const hdfsPaths = await ctx.hdfs.listPaths(ctx.hdfs.baseDir);
      assert(
        hdfsPaths.some(p => matchesShufflePath(p, written.appId, written.shuffleId) && p.endsWith('/1-0-0')),
        `Expected evicted partition 1-0-0 on HDFS, got ${JSON.stringify(hdfsPaths)}`,
      );
      assert(
        !hdfsPaths.some(p => matchesShufflePath(p, written.appId, written.shuffleId) && p.endsWith('/0-0-0')),
        `Expected small partition 0-0-0 to stay in MEMORY rather than HDFS, got ${JSON.stringify(hdfsPaths)}`,
      );
      await verifyMemoryEvictionReads(client, written);

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
      const evicted = parsePrometheusMetrics(prom.body).find(
        s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedDfsFileCount_Value',
      );
      assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted DFS file metric >= 1');
      await client.cleanupShuffle(written.shuffleId);
      return `[${ctx.clientKind}] MEMORY->HDFS eviction (small in MEMORY, large evicted to HDFS), eviction metrics, and byte-exact read verified`;
    },
  },
  {
    id: 'hdfs-destroy-and-expiry-cleanup',
    suite: 'hdfs',
    tags: ['hdfs', 'cleanup'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({
        extraProps: { 'celeborn.storage.hdfs.dir': ctx.hdfs.baseDir },
      });
      const worker = await cluster.startWorker({
        id: 'hdfs-cleanup-worker',
        prefix: 'worker',
        master,
        extraProps: hdfsBaseProps(ctx, { 'celeborn.worker.heartbeat.timeout': '2000' }),
      });
      const appId = 'oracle-hdfs-cleanup';
      const destroyShuffleId = 104;
      const expireShuffleId = 105;
      const destroyKey = `${appId}-${destroyShuffleId}`;
      const expireKey = `${appId}-${expireShuffleId}`;

      assertStatus(
        (
          await requestSlots(
            master.ports.rpc,
            { applicationId: appId, shuffleId: destroyShuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.HDFS },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(HDFS destroy)',
      );
      assertStatus(
        (
          await requestSlots(
            master.ports.rpc,
            { applicationId: appId, shuffleId: expireShuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.HDFS },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(HDFS expiry)',
      );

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

      assertStatus(
        (await unregisterShuffle(master.ports.rpc, { appId, shuffleId: expireShuffleId }, { timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'Master UnregisterShuffle(HDFS expire)',
      );
      const expireDir = expireInfo.filePath.slice(0, expireInfo.filePath.lastIndexOf('/'));
      await waitFor(
        async () => !(await ctx.hdfs!.pathExists(expireInfo.filePath)) && !(await ctx.hdfs!.pathExists(expireDir)),
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 250, description: `HDFS shuffle directory ${expireDir} deletion` },
      );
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
      return 'HDFS rangeReadFilter mapIdBitmap and 2-worker primary->replica replication verified';
    },
  },
  {
    id: 'hdfs-crash-recovery',
    suite: 'hdfs',
    tags: ['hdfs', 'recovery'],
    async run(ctx) {
      assert(ctx.hdfs, 'HDFS backend required');
      await using cluster = createClusterHarness(ctx);
      const hdfsEnv = { HADOOP_USER_NAME: 'celeborn' };
      const master = await cluster.startMaster({ extraProps: hdfsBaseProps(ctx), extraEnv: hdfsEnv });

      await withRecoveryWorkspace(
        cluster,
        'hdfs-crash',
        hdfsBaseProps(ctx),
        async ({ storageDir, recoveryDir, fixedPorts, recoveryProps }) => {
          const w1 = await cluster.startWorker({
            id: 'hdfs-before-crash',
            prefix: 'worker',
            master,
            storageDir,
            recoveryDir,
            ports: fixedPorts,
            extraProps: recoveryProps,
            extraEnv: hdfsEnv,
          });

          const appId = 'oracle-hdfs-crash';
          const shuffleId = 107;
          const shuffleKey = `${appId}-${shuffleId}`;
          assertStatus(
            (
              await requestSlots(
                master.ports.rpc,
                { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.HDFS },
                { timeoutMs: ctx.timeoutMs },
              )
            ).status,
            STATUS_CODE.SUCCESS,
            'Master RequestSlots(HDFS crash)',
          );
          assertStatus(
            (
              await reserveSlots(w1.ports.rpc, {
                applicationId: appId,
                shuffleId,
                primaryLocations: [makeHdfsLocation(w1, { id: 0 })],
                availableStorageTypes: STORAGE_MASK.HDFS,
              })
            ).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(HDFS crash)',
          );

          const batch = buildBatch(0, 0, 0, deterministicPayload('hdfs-durable-crash', 40960));
          {
            using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
            assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HDFS crash)');
          }
          const commit = await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 });
          assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS crash)');
          const info0 = commit.committedPrimaryStorageInfos['0-0'];
          if (info0?.type !== STORAGE_TYPE.HDFS) throw new MismatchError(`Expected HDFS storage type, got ${info0?.type}`);
          await waitFor(
            async () => (await listFilesRecursive(recoveryDir)).length > 0,
            { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 50, description: 'HDFS recovery metadata under recoverPath' },
          );
          await delay(150);

          sendSignal(w1, 'SIGKILL');
          const exited = await waitForExitOrTimeout(w1.child, 5000);
          assert(exited && w1.exit?.signal === 'SIGKILL', 'HDFS worker did not terminate with SIGKILL');

          const w2 = await cluster.startWorker({
            id: 'hdfs-after-crash',
            prefix: 'worker',
            master,
            storageDir,
            recoveryDir,
            ports: fixedPorts,
            extraProps: recoveryProps,
            extraEnv: hdfsEnv,
          });

          {
            using fc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
            const opened = requireOpenStream(
              await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
              'Post-SIGKILL OpenStream(HDFS 0-0-0) failed',
            );
            assert(opened.numChunks === 0, `Expected post-SIGKILL HDFS OpenStream numChunks=0, got ${opened.numChunks}`);
            sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
          }
          assertBytesEqual(batch, await ctx.hdfs!.readFile(info0.filePath), 'HDFS committed file after SIGKILL recovery');
          assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'UnregisterShuffle(HDFS crash)');
          await waitFor(
            async () => !(await ctx.hdfs!.pathExists(info0.filePath)),
            { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 250, description: `Recovered HDFS file ${info0.filePath} deletion after UnregisterShuffle` },
          );
        },
      );

      return 'HDFS committed FileInfo metadata, data, and expiry cleanup survived SIGKILL worker restart';
    },
  },
];
