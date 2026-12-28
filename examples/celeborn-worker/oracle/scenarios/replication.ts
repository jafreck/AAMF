import { UnavailablePeersResponseSchema, parseApiJson } from '../client/openapi.ts';
import { httpRequest, openSession } from '../client/session.ts';
import {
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
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, delay, requireOpenStream, waitFor } from '../harness/assert.ts';
import {
  assertNoMasterValidationErrors,
  createClusterHarness,
  makePartitionLocation,
  stopProcessGroup,
} from '../harness/cluster.ts';
import { buildBatch, buildMapRecord, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { PARTITION_TYPE, SPLIT_MODE, STATUS_CODE } from '../wire/frame.ts';
import type { Scenario } from './types.ts';

export const REPLICATION_SCENARIOS: readonly Scenario[] = [
  {
    id: 'replication-two-workers',
    suite: 'core',
    tags: ['replication'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const w1 = await cluster.startWorker({
        id: 'worker1',
        prefix: 'worker1',
        extraProps: {
          'celeborn.metrics.enabled': 'true',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        },
      });
      const w2 = await cluster.startWorker({ id: 'worker2', prefix: 'worker2' });
      const appId = 'oracle-replication';
      const shuffleId = 7;
      const shuffleKey = `${appId}-${shuffleId}`;

      const replicaLoc = makePartitionLocation(w2, { id: 0, mode: 1 });
      const primaryLoc = makePartitionLocation(w1, { id: 0, mode: 0, peer: replicaLoc });
      assertStatus((await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [primaryLoc] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(worker1 primary)');
      assertStatus((await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [replicaLoc] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(worker2 replica)');

      const b0 = buildBatch(0, 0, 0, deterministicPayload('rep-0', 2048));
      const b1 = buildBatch(0, 0, 1, deterministicPayload('rep-1', 16384));
      const b2 = buildBatch(0, 0, 2, deterministicPayload('rep-2', 4096));
      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: b0 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(replicated b0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: b1 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(replicated b1)');
        assertStatus((await pushMergedData(pc, { shuffleKey, partitionUniqueIds: ['0-0'], batchOffsets: [0], body: b2 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushMergedData(replicated b2)');
      }

      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(worker1)');
      assertStatus((await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(worker2)');

      const expected = Buffer.concat([b0, b1, b2]);
      for (const [label, worker, fileName] of [
        ['worker1 primary', w1, '0-0-0'],
        ['worker2 replica', w2, '0-0-1'],
      ] as const) {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName }, ctx.timeoutMs), `OpenStream(${label}) failed`);
        assertBytesEqual(expected, await readAllChunks(fc, opened, ctx.timeoutMs), `${label} replicated bytes (no double delivery)`);
      }

      const replica2Loc = makePartitionLocation(w2, { id: 1, mode: 1 });
      const primary2Loc = makePartitionLocation(w1, { id: 1, mode: 0, peer: replica2Loc });
      assertStatus((await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [primary2Loc] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(worker1 fail-replica)');
      await stopProcessGroup(w2.child);

      {
        using failPc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        const res = await pushData(
          failPc,
          { shuffleKey, partitionUniqueId: '1-0', body: buildBatch(0, 0, 9, deterministicPayload('rep-fail', 512)) },
          ctx.timeoutMs,
        );
        assert(res.status !== STATUS_CODE.SUCCESS, 'Expected replica failure status when peer worker2 is down, got SUCCESS');
      }

      const unavailable = parseApiJson(
        await httpRequest(w1.ports.http, { path: '/api/v1/workers/unavailable_peers' }, ctx.timeoutMs),
        UnavailablePeersResponseSchema,
        'GET /api/v1/workers/unavailable_peers',
      );
      assert(
        unavailable.peers.some(p => p.worker.rpcPort === w2.ports.rpc && p.worker.replicatePort === w2.ports.replicate),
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
      assertNoMasterValidationErrors(ctx);
      return 'live worker1->worker2 replication (no double delivery), unavailable_peers tracking, and replica failure metrics verified';
    },
  },
  {
    id: 'congestion-control-backpressure',
    suite: 'core',
    tags: ['replication', 'congestion'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const w1 = await cluster.startWorker({ id: 'worker1', prefix: 'worker1' });
      const w2 = await cluster.startWorker({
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
      const w2Primary = makePartitionLocation(w2, { id: 0, mode: 0 });
      const w2Replica = makePartitionLocation(w2, { id: 1, mode: 1 });
      const w1Primary = makePartitionLocation(w1, { id: 1, mode: 0, peer: w2Replica });

      assertStatus((await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [w2Primary], replicaLocations: [w2Replica] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(congested worker2)');
      assertStatus((await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [w1Primary] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(primary worker1)');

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

      await ctx.masters.waitFor(
        () => ctx.masters!.heartbeatsFor('master').some(hb => hb.rpcPort === w2.ports.rpc && hb.highWorkload),
        Math.min(ctx.timeoutMs, 10000),
        'HeartbeatFromWorker reporting highWorkload=true on congested worker2',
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
        },
      );
      const hbCountBeforeClear = ctx.masters.heartbeatsFor('master').length;
      await ctx.masters.waitFor(
        () =>
          ctx.masters!
            .heartbeatsFor('master')
            .slice(hbCountBeforeClear)
            .some(hb => hb.rpcPort === w2.ports.rpc && !hb.highWorkload),
        Math.min(ctx.timeoutMs, 10000),
        'HeartbeatFromWorker clearing highWorkload=false after congestion recovery',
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
      assertNoMasterValidationErrors(ctx);
      return 'CongestionController primary/replica congestion, hysteresis recovery (SUCCESS + highWorkload=false), and zero-loss persistence verified';
    },
  },
  {
    id: 'replication-map-partition-and-errors',
    suite: 'core',
    tags: ['replication', 'map', 'split'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const w1 = await cluster.startWorker({ id: 'worker1', prefix: 'worker1' });
      const w2 = await cluster.startWorker({ id: 'worker2', prefix: 'worker2' });
      const appId = 'oracle-map-rep';
      const shuffleId = 32;
      const shuffleKey = `${appId}-${shuffleId}`;

      const mapReplica = makePartitionLocation(w2, { id: 0, mode: 1 });
      const mapPrimary = makePartitionLocation(w1, { id: 0, mode: 0, peer: mapReplica });
      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [mapPrimary], partitionType: PARTITION_TYPE.MAP })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(map primary)',
      );
      assertStatus(
        (await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [mapReplica], partitionType: PARTITION_TYPE.MAP })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(map replica)',
      );

      const sub0 = deterministicPayload('map-rep-sub0', 2048);
      const sub1 = deterministicPayload('map-rep-sub1', 2048);
      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, sub0) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map Rep PushData(sub0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, sub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map Rep PushData(sub1)');
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
      }

      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(map primary)');
      assertStatus((await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(map replica)');

      for (const [label, worker, fileName] of [
        ['map primary', w1, '0-0-0'],
        ['map replica', w2, '0-0-1'],
      ] as const) {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName, startIndex: 1, endIndex: 1, initialCredit: 4 }, ctx.timeoutMs),
          `OpenStream(${label}) failed`,
        );
        const { data } = await drainCreditStream(fc, opened.streamId, ctx.timeoutMs);
        assert(data.includes(sub1) && !data.includes(sub0), `${label} replicated credit stream payload mismatch`);
      }

      const splitShuffleId = 33;
      const splitKey = `${appId}-${splitShuffleId}`;
      const rSplit = makePartitionLocation(w2, { id: 0, mode: 1 });
      const pSplit = makePartitionLocation(w1, { id: 0, mode: 0, peer: rSplit });
      const rMissing = makePartitionLocation(w2, { id: 1, mode: 1 });
      const pMissing = makePartitionLocation(w1, { id: 1, mode: 0, peer: rMissing });
      assertStatus(
        (
          await reserveSlots(w1.ports.rpc, {
            applicationId: appId,
            shuffleId: splitShuffleId,
            primaryLocations: [pSplit, pMissing],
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
            replicaLocations: [rSplit, rMissing],
            splitThreshold: 4096,
            splitMode: SPLIT_MODE.HARD,
            partitionSplitEnabled: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(rep split replica)',
      );

      assertStatus(
        (await destroyWorkerSlots(w2.ports.rpc, { shuffleKey: splitKey, replicaLocations: ['1-0'] })).status,
        STATUS_CODE.SUCCESS,
        'Destroy replica slot 1-0 on live peer',
      );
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

        const missingRepRes = await pushData(
          pc,
          { shuffleKey: splitKey, partitionUniqueId: '1-0', body: buildBatch(0, 0, 9, deterministicPayload('rep-missing', 512)) },
          ctx.timeoutMs,
        );
        assert(
          missingRepRes.status !== STATUS_CODE.SUCCESS,
          'PushData to destroyed replica slot on live peer must return replica error status',
        );
      }
      assertNoMasterValidationErrors(ctx);
      return 'map-partition replication (primary+replica credit streams), replicated HARD_SPLIT, and live-peer missing-replica error verified';
    },
  },
];
