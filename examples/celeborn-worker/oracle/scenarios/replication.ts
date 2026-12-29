import { requestSlots } from '../client/master-client.ts';
import { httpRequest, openSession, parseWorkerApi } from '../client/session.ts';
import { createShuffleClient, verifyStandardShuffleReads, writeStandardShuffle } from '../client/shuffle-client.ts';
import {
  commitFiles,
  destroyWorkerSlots,
  openStream,
  pushData,
  pushMergedData,
  readAllChunks,
  reserveSlots,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, delay, requireOpenStream, waitFor } from '../harness/assert.ts';
import {
  assertProcessAlive,
  createClusterHarness,
  makePartitionLocation,
  matchWorkerEntry,
  stopProcessGroup,
} from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { SPLIT_MODE, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import { verifyReplicaByteParity } from './storage-helpers.ts';
import type { Scenario } from './types.ts';

const REPLICA_FAILURE_STATUSES: ReadonlySet<number> = new Set([
  STATUS_CODE.PUSH_DATA_CREATE_CONNECTION_FAIL_REPLICA,
  STATUS_CODE.PUSH_DATA_CONNECTION_EXCEPTION_REPLICA,
  STATUS_CODE.PUSH_DATA_WRITE_FAIL_REPLICA,
  STATUS_CODE.PUSH_DATA_TIMEOUT_REPLICA,
  STATUS_CODE.PUSH_DATA_FAIL_NON_CRITICAL_CAUSE_REPLICA,
  STATUS_CODE.REPLICA_PARTITION_NOT_FOUND,
  STATUS_CODE.PUSH_DATA_FAIL_PARTITION_NOT_FOUND,
]);

const REPLICA_ERROR_PATTERN =
  /PUSH_DATA_(?:CREATE_CONNECTION_FAIL|CONNECTION_EXCEPTION|WRITE_FAIL|TIMEOUT|FAIL_NON_CRITICAL_CAUSE)_REPLICA|REPLICA_PARTITION_NOT_FOUND|PUSH_DATA_FAIL_PARTITION_NOT_FOUND|REPLICA/i;

function isReplicaFailureReply(res: { status: number; error?: string }, allowHardSplit = false): boolean {
  if (REPLICA_FAILURE_STATUSES.has(res.status)) return true;
  if (allowHardSplit && res.status === STATUS_CODE.HARD_SPLIT) return true;
  return res.status === STATUS_CODE.REQUEST_FAILED && typeof res.error === 'string' && REPLICA_ERROR_PATTERN.test(res.error);
}

export const REPLICATION_SCENARIOS: readonly Scenario[] = [
  {
    id: 'replication-two-workers',
    suite: 'core',
    dualClient: true,
    tags: ['replication', 'split'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const splitProps = {
        'celeborn.worker.shuffle.partitionSplit.min': '4k',
        'celeborn.worker.flusher.buffer.size': '4k',
      };
      const w1 = await cluster.startWorker({ id: 'worker1', prefix: 'worker1', master, extraProps: splitProps });
      const w2 = await cluster.startWorker({ id: 'worker2', prefix: 'worker2', master, extraProps: splitProps });

      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'LZ4',
        replicate: true,
        splitThreshold: '16k',
        splitMode: 'HARD',
        extraProps: {
          'celeborn.client.fetch.maxRetriesForEachReplica': '1',
          'celeborn.fetch.io.maxRetries': '1',
          'celeborn.fetch.io.retryWait': '100ms',
        },
      });
      const written = await writeStandardShuffle(client, {
        shuffleId: 7,
        tagPrefix: 'rep-split',
        rounds: 3,
        repeatPerPush: 512,
      });
      const verifiedPairs = await verifyReplicaByteParity({
        workerA: w1,
        workerB: w2,
        appId: client.appId,
        shuffleId: written.shuffleId,
        timeoutMs: ctx.timeoutMs,
        requireBidirectional: true,
      });
      await verifyStandardShuffleReads(client, written, { checkSubRange: true });

      await stopProcessGroup(w1.child);
      await verifyStandardShuffleReads(client, written, { checkSubRange: true });

      await client.cleanupShuffle(written.shuffleId);
      return `[${ctx.clientKind}] 2-worker primary->replica replication (${verifiedPairs} primary/replica pair(s) byte-verified), split/revive, and post-kill replica failover read verified`;
    },
  },
  {
    id: 'congestion-control-backpressure',
    suite: 'core',
    tags: ['replication', 'congestion'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({
        extraProps: { 'celeborn.master.excludeWorker.autoReleaseHighWorkLoadEnabled': 'false' },
      });
      const w1 = await cluster.startWorker({ id: 'worker1', prefix: 'worker1', master });
      const w2 = await cluster.startWorker({
        id: 'worker2',
        prefix: 'worker2',
        master,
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
      assertStatus(
        (
          await requestSlots(
            master.ports.rpc,
            { applicationId: appId, shuffleId, partitionIdList: [0, 1], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(congestion)',
      );
      const w2Primary = makePartitionLocation(w2, { id: 0, mode: 0 });
      const w2Replica = makePartitionLocation(w2, { id: 1, mode: 1 });
      const w1Primary = makePartitionLocation(w1, { id: 1, mode: 0, peer: w2Replica });

      assertStatus((await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [w2Primary], replicaLocations: [w2Replica] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(congested worker2)');
      assertStatus((await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [w1Primary] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(primary worker1)');

      const checkAlive = () => {
        assertProcessAlive(master);
        assertProcessAlive(w1);
        assertProcessAlive(w2);
      };

      const primaryBatches: Buffer[] = [];
      let sawPrimaryCongested = false;
      {
        using pc2 = await openSession(w2.ports.push, { timeoutMs: ctx.timeoutMs });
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
      }
      assert(sawPrimaryCongested, 'Worker did not return PUSH_DATA_SUCCESS_PRIMARY_CONGESTED after exceeding userProduceSpeed high watermark');

      await waitFor(
        async () => {
          const info = await master.getWorkers();
          return Boolean(info.excludedWorkers?.some(item => matchWorkerEntry(item, w2)));
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 150,
          description: 'Master excluding congested worker2 after HeartbeatFromWorker(highWorkload=true)',
          checkAlive,
        },
      );

      const replicaBatches: Buffer[] = [];
      let sawReplicaCongested = false;
      {
        using pc1 = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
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
        const mergedCongBatch = buildBatch(0, 0, 40, deterministicPayload('cong-merged-r', 4096));
        const mergedRes = await pushMergedData(
          pc1,
          { shuffleKey, partitionUniqueIds: ['1-0'], batchOffsets: [0], body: mergedCongBatch },
          ctx.timeoutMs,
        );
        replicaBatches.push(mergedCongBatch);
        assert(
          mergedRes.status === STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED ||
            mergedRes.status === STATUS_CODE.SUCCESS,
          `Unexpected PushMergedData congestion status: ${mergedRes.status}`,
        );
      }
      assert(sawReplicaCongested, 'Primary worker1 did not propagate PUSH_DATA_SUCCESS_REPLICA_CONGESTED from congested replica worker2');

      const recoveryBatch = buildBatch(0, 0, 50, deterministicPayload('cong-recover', 64));
      await waitFor(
        async () => {
          using pcRecover = await openSession(w2.ports.push, { timeoutMs: ctx.timeoutMs });
          const res = await pushData(pcRecover, { shuffleKey, partitionUniqueId: '0-0', body: recoveryBatch }, ctx.timeoutMs);
          primaryBatches.push(recoveryBatch);
          return res.status === STATUS_CODE.SUCCESS;
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 10000),
          intervalMs: 400,
          description: 'CongestionController recovering below low watermark back to SUCCESS',
          checkAlive,
        },
      );
      await waitFor(
        async () => {
          const info = await master.getWorkers();
          return !(info.excludedWorkers?.some(item => matchWorkerEntry(item, w2)) ?? false);
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 150,
          description: 'Master un-excluding worker2 after HeartbeatFromWorker(highWorkload=false)',
          checkAlive,
        },
      );

      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['1-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(worker1 congested)');
      assertStatus((await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], replicaIds: ['1-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(worker2 congested)');

      {
        using fc2 = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const openP = requireOpenStream(await openStream(fc2, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(primary congested 0-0-0) failed');
        assertBytesEqual(Buffer.concat(primaryBatches), await readAllChunks(fc2, openP, ctx.timeoutMs), 'congested primary partition bytes');
        const openR = requireOpenStream(await openStream(fc2, { shuffleKey, fileName: '1-0-1' }, ctx.timeoutMs), 'OpenStream(replica congested 1-0-1) failed');
        assertBytesEqual(Buffer.concat(replicaBatches), await readAllChunks(fc2, openR, ctx.timeoutMs), 'congested replica partition bytes');
      }
      return 'CongestionController primary/replica congestion, live Master exclusion/recovery (highWorkload=true/false), and zero-loss persistence verified';
    },
  },
  {
    id: 'replication-split-and-error-paths',
    suite: 'core',
    tags: ['replication', 'split'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const flusherProps = { 'celeborn.worker.flusher.buffer.size': '4k' };
      const w1 = await cluster.startWorker({
        id: 'worker1',
        prefix: 'worker1',
        extraProps: {
          ...flusherProps,
          'celeborn.metrics.enabled': 'true',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        },
      });
      const w2 = await cluster.startWorker({ id: 'worker2', prefix: 'worker2', extraProps: flusherProps });
      const appId = 'oracle-rep-split';
      const splitShuffleId = 33;
      const splitKey = `${appId}-${splitShuffleId}`;
      const rSplit = makePartitionLocation(w2, { id: 0, mode: 1 });
      const pSplit = makePartitionLocation(w1, { id: 0, mode: 0, peer: rSplit });
      const rMissing = makePartitionLocation(w2, { id: 1, mode: 1 });
      const pMissing = makePartitionLocation(w1, { id: 1, mode: 0, peer: rMissing });
      const rOk = makePartitionLocation(w2, { id: 2, mode: 1 });
      const pOk = makePartitionLocation(w1, { id: 2, mode: 0, peer: rOk });
      const rSoft = makePartitionLocation(w2, { id: 4, mode: 1 });
      const pSoft = makePartitionLocation(w1, { id: 4, mode: 0, peer: rSoft });
      assertStatus(
        (
          await reserveSlots(w1.ports.rpc, {
            applicationId: appId,
            shuffleId: splitShuffleId,
            primaryLocations: [pSplit, pMissing, pOk],
            splitThreshold: 4096,
            splitMode: SPLIT_MODE.HARD,
            partitionSplitEnabled: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(rep split primary)',
      );
      assertStatus(
        (
          await reserveSlots(w2.ports.rpc, {
            applicationId: appId,
            shuffleId: splitShuffleId,
            replicaLocations: [rSplit, rMissing, rOk],
            splitThreshold: 4096,
            splitMode: SPLIT_MODE.HARD,
            partitionSplitEnabled: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(rep split replica)',
      );
      assertStatus(
        (
          await reserveSlots(w1.ports.rpc, {
            applicationId: appId,
            shuffleId: splitShuffleId,
            primaryLocations: [pSoft],
            splitThreshold: 4096,
            splitMode: SPLIT_MODE.SOFT,
            partitionSplitEnabled: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(rep SOFT_SPLIT primary)',
      );
      assertStatus(
        (
          await reserveSlots(w2.ports.rpc, {
            applicationId: appId,
            shuffleId: splitShuffleId,
            replicaLocations: [rSoft],
            splitThreshold: 4096,
            splitMode: SPLIT_MODE.SOFT,
            partitionSplitEnabled: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(rep SOFT_SPLIT replica)',
      );

      assertStatus(
        (await destroyWorkerSlots(w2.ports.rpc, { shuffleKey: splitKey, replicaLocations: ['1-0'] })).status,
        STATUS_CODE.SUCCESS,
        'Destroy replica slot 1-0 on live peer',
      );
      const okBatch = buildBatch(0, 0, 12, deterministicPayload('rep-merged-ok', 1024));
      const repSoftBatches: Buffer[] = [];
      let sawRepSoftSplit = false;
      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        let sawSplit = false;
        for (let i = 0; i < 4; i += 1) {
          const res = await pushData(pc, { shuffleKey: splitKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, i, deterministicPayload(`rep-split-${i}`, 5000)) }, ctx.timeoutMs);
          if (res.status === STATUS_CODE.HARD_SPLIT) {
            sawSplit = true;
            break;
          }
          assertStatus(res.status, STATUS_CODE.SUCCESS, `Replicated PushData before split ${i}`);
        }
        assert(sawSplit, 'Replicated partition never triggered HARD_SPLIT');

        for (let i = 0; i < 6; i += 1) {
          const batch = buildBatch(0, 0, 30 + i, deterministicPayload(`rep-soft-${i}`, 5000));
          const res = await pushData(pc, { shuffleKey: splitKey, partitionUniqueId: '4-0', body: batch }, ctx.timeoutMs);
          repSoftBatches.push(batch);
          if (res.status === STATUS_CODE.SOFT_SPLIT) {
            sawRepSoftSplit = true;
            break;
          }
          assertStatus(res.status, STATUS_CODE.SUCCESS, `Replicated SOFT_SPLIT PushData ${i}`);
        }
        assert(sawRepSoftSplit, 'Replicated SOFT_SPLIT partition never returned SOFT_SPLIT');

        const mergedTrigger = buildBatch(0, 0, 11, deterministicPayload('rep-merged-split', 5000));
        const mergedSplitRes = await pushMergedData(
          pc,
          {
            shuffleKey: splitKey,
            partitionUniqueIds: ['0-0', '2-0'],
            batchOffsets: [0, mergedTrigger.length],
            body: Buffer.concat([mergedTrigger, okBatch]),
          },
          ctx.timeoutMs,
        );
        assertStatus(mergedSplitRes.status, STATUS_CODE.HARD_SPLIT, 'Replicated PushMergedData partial HARD_SPLIT');
        assert(
          'splitPartitionIndexes' in mergedSplitRes && mergedSplitRes.splitPartitionIndexes.includes(0),
          'Replicated PushMergedData missing split index 0',
        );

        const missingRepRes = await pushData(
          pc,
          { shuffleKey: splitKey, partitionUniqueId: '1-0', body: buildBatch(0, 0, 9, deterministicPayload('rep-missing', 512)) },
          ctx.timeoutMs,
        );
        assert(
          isReplicaFailureReply(missingRepRes, true),
          `PushData to destroyed replica slot on live peer must return Celeborn replica error or HARD_SPLIT status, got ${JSON.stringify(missingRepRes)}`,
        );
      }

      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: splitShuffleId, primaryIds: ['2-0', '4-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(rep ok+soft primary)');
      assertStatus((await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId: splitShuffleId, replicaIds: ['2-0', '4-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(rep ok+soft replica)');
      const expectedRepSoft = Buffer.concat(repSoftBatches);
      for (const [label, worker, fileName, expected] of [
        ['primary 2-0', w1, '2-0-0', okBatch],
        ['replica 2-0', w2, '2-0-1', okBatch],
        ['primary SOFT_SPLIT 4-0', w1, '4-0-0', expectedRepSoft],
        ['replica SOFT_SPLIT 4-0', w2, '4-0-1', expectedRepSoft],
      ] as const) {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey: splitKey, fileName }, ctx.timeoutMs), `OpenStream(${label}) failed`);
        assertBytesEqual(expected, await readAllChunks(fc, opened, ctx.timeoutMs), `${label} bytes`);
      }

      const replicaDownLoc = makePartitionLocation(w2, { id: 3, mode: 1 });
      const primaryDownLoc = makePartitionLocation(w1, { id: 3, mode: 0, peer: replicaDownLoc });
      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: splitShuffleId, primaryLocations: [primaryDownLoc] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(worker1 peer-down)',
      );
      await stopProcessGroup(w2.child);
      {
        using failPc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        const res = await pushData(
          failPc,
          { shuffleKey: splitKey, partitionUniqueId: '3-0', body: buildBatch(0, 0, 99, deterministicPayload('rep-fail', 512)) },
          ctx.timeoutMs,
        );
        assert(
          isReplicaFailureReply(res),
          `Expected Celeborn replica failure status when peer worker2 is down, got ${JSON.stringify(res)}`,
        );
      }
      const unavailable = parseWorkerApi(
        await httpRequest(w1.ports.http, { path: '/api/v1/workers/unavailable_peers' }, ctx.timeoutMs),
        'GET /api/v1/workers/unavailable_peers',
      );
      assert(
        (unavailable.peers ?? []).some(p => p.worker.rpcPort === w2.ports.rpc && p.worker.replicatePort === w2.ports.replicate),
        `Expected stopped worker2 in /api/v1/workers/unavailable_peers, got ${JSON.stringify(unavailable)}`,
      );
      const prom = await httpRequest(w1.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `GET /metrics/prometheus on worker1 failed: ${prom.status}`);
      const failMetric = parsePrometheusMetrics(prom.body)
        .filter(
          s =>
            s.name === 'metrics_ReplicateDataCreateConnectionFailCount_Count' ||
            s.name === 'metrics_ReplicateDataFailCount_Count' ||
            s.name === 'metrics_ReplicateDataWriteFailCount_Count',
        )
        .reduce((acc, s) => acc + (typeof s.value === 'number' ? s.value : 0), 0);
      assert(failMetric >= 1, `Expected Prometheus replica failure counter >= 1 after peer failure, got ${failMetric}`);
      return 'replicated HARD_SPLIT, replicated PushMergedData partial split, missing-replica error, unavailable_peers, and replica failure metrics verified';
    },
  },
];
