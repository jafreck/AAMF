import { requestSlots } from '../client/master-client.ts';
import { RpcFailureError, SetupError, httpRequest, openSession, parseWorkerApi } from '../client/session.ts';
import { spawnShuffleClientBridge } from '../client/shuffle-client.ts';
import {
  assertNoDataWhileBlocked,
  commitFiles,
  drainCreditStream,
  drainSubPartitionStream,
  mapPartitionHandshake,
  mapPartitionRegionFinish,
  mapPartitionRegionStart,
  mapPartitionSegmentStart,
  openStream,
  pushData,
  readSegmentBatch,
  readSingleCreditFrame,
  reserveSlots,
  sendDirectTransportRpc,
  sendNotifyRequiredSegment,
  sendReadAddCredit,
} from '../client/worker-client.ts';
import { assert, assertExactMapRecords, assertStatus, requireOpenStream, waitFor } from '../harness/assert.ts';
import { createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { buildMapRecord, deterministicPayload } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import {
  MessageType,
  PbPartitionLocation_Mode,
  PbPushDataHandShakeSchema,
  PbRegionStartSchema,
  encodeProto,
} from '../wire/transport.ts';
import type { Scenario } from './types.ts';

export const MAP_SCENARIOS: readonly Scenario[] = [
  {
    id: 'map-partition-credit-flow',
    suite: 'core',
    tags: ['map', 'credit'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker' });
      const appId = 'oracle-map-credit';
      const shuffleId = 5;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0 })],
            partitionType: PARTITION_TYPE.MAP,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(MAP)',
      );

      const r0 = deterministicPayload('map-sub0-r0', 4096);
      const r1a = deterministicPayload('map-sub1-r0-a', 4096);
      const r1b = deterministicPayload('map-sub1-r0-b', 4096);
      const rBroadcast = deterministicPayload('map-bcast-r1', 2048);

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, r0) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map PushData(sub=0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, r1a) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map PushData(sub=1 a)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 2, r1b) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map PushData(sub=1 b)');
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);

        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 1, isBroadcast: true }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 3, rBroadcast) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map PushData(broadcast)');
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
      }

      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(MAP)',
      );

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 0 }, ctx.timeoutMs),
          'Map OpenStream failed',
        );
        await assertNoDataWhileBlocked(fc, 300, 'Worker sent READ_DATA while initialCredit=0 before any ReadAddCredit');

        sendReadAddCredit(fc, { streamId: opened.streamId, credit: 1 });
        const firstFrame = await readSingleCreditFrame(fc, opened.streamId, ctx.timeoutMs);
        assert(firstFrame.length > 0, 'First READ_DATA frame after credit=1 was empty');
        await assertNoDataWhileBlocked(
          fc,
          300,
          'Worker sent additional READ_DATA frame after credit=1 was exhausted before next ReadAddCredit',
        );

        const { data: rest, creditsAdded } = await drainCreditStream(fc, opened.streamId, ctx.timeoutMs, 1);
        assert(rest.length > 0, 'Expected remaining map partition buffers after first credit=1 pause');
        const data = Buffer.concat([firstFrame, rest]);
        assertExactMapRecords(
          data,
          [
            { partitionId: 1, attemptId: 0, batchId: 1, payload: r1a },
            { partitionId: 1, attemptId: 0, batchId: 2, payload: r1b },
            { partitionId: 0, attemptId: 0, batchId: 3, payload: rBroadcast },
          ],
          'map credit stream subpartition [1,1] + broadcast',
        );
        assert(creditsAdded >= 2, 'Credit flow did not exercise subsequent ReadAddCredit');
      }
      return 'map partition subpartition [1,1] exact 16B-framed records, broadcast delivery, initialCredit=0 block, and strict credit=1 step-pause backpressure verified';
    },
  },
  {
    id: 'map-partition-segment-granularity',
    suite: 'core',
    tags: ['map', 'segment'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker' });
      const appId = 'oracle-map-segment';
      const shuffleId = 17;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0, mode: 0 })],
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

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
        await mapPartitionSegmentStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 0, segmentId: 0 }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, seg0Sub0) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Segment Map PushData(sub=0, seg=0)');
        await mapPartitionSegmentStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 1, segmentId: 0 }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, seg0Sub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Segment Map PushData(sub=1, seg=0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 2, endOfSegmentMarker) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Segment Map PushData(sub=1, end-of-segment 0)');
        await mapPartitionSegmentStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 1, segmentId: 1 }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 3, seg1Sub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Segment Map PushData(sub=1, seg=1)');
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
      }

      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(segment map)',
      );

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 4 }, ctx.timeoutMs),
          'Segment Map OpenStream failed',
        );
        await assertNoDataWhileBlocked(fc, 250, 'Worker sent segment data before NotifyRequiredSegment');

        sendNotifyRequiredSegment(fc, { streamId: opened.streamId, subPartitionId: 1, requiredSegmentId: 0 });
        const seg0 = await readSegmentBatch(
          fc,
          opened.streamId,
          1,
          buf => buf.includes(seg0Sub1) && buf.includes(endOfSegmentMarker),
          ctx.timeoutMs,
        );
        assertExactMapRecords(
          seg0.data,
          [
            { partitionId: 1, attemptId: 0, batchId: 1, payload: seg0Sub1 },
            { partitionId: 1, attemptId: 0, batchId: 2, payload: endOfSegmentMarker },
          ],
          'segment 0 subpartition 1',
        );

        sendNotifyRequiredSegment(fc, { streamId: opened.streamId, subPartitionId: 1, requiredSegmentId: 1 });
        const seg1 = await drainSubPartitionStream(fc, opened.streamId, [1], ctx.timeoutMs);
        assert(seg0.sawSubPartitionFrame || seg1.sawSubPartitionFrame, 'Expected SUBPARTITION_READ_DATA frames for segment-visible map partition');
        assertExactMapRecords(
          seg1.bySub.get(1) ?? Buffer.alloc(0),
          [{ partitionId: 1, attemptId: 0, batchId: 3, payload: seg1Sub1 }],
          'segment 1 subpartition 1',
        );
      }

      {
        using fcMulti = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const multiOpen = requireOpenStream(
          await openStream(fcMulti, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 1, initialCredit: 8 }, ctx.timeoutMs),
          'Multi-subpartition [0,1] OpenStream failed',
        );
        sendNotifyRequiredSegment(fcMulti, { streamId: multiOpen.streamId, subPartitionId: 0, requiredSegmentId: 0 });
        sendNotifyRequiredSegment(fcMulti, { streamId: multiOpen.streamId, subPartitionId: 1, requiredSegmentId: 0 });
        let notifiedSeg1 = false;
        const multi = await drainSubPartitionStream(fcMulti, multiOpen.streamId, [0, 1], ctx.timeoutMs, buckets => {
          if (!notifiedSeg1 && Buffer.concat(buckets.get(1) ?? []).includes(seg0Sub1)) {
            notifiedSeg1 = true;
            sendNotifyRequiredSegment(fcMulti, { streamId: multiOpen.streamId, subPartitionId: 1, requiredSegmentId: 1 });
            return true;
          }
          return false;
        });
        assertExactMapRecords(
          multi.bySub.get(0) ?? Buffer.alloc(0),
          [{ partitionId: 0, attemptId: 0, batchId: 0, payload: seg0Sub0 }],
          'multi-subpartition [0,1] sub 0',
        );
        assertExactMapRecords(
          multi.bySub.get(1) ?? Buffer.alloc(0),
          [
            { partitionId: 1, attemptId: 0, batchId: 1, payload: seg0Sub1 },
            { partitionId: 1, attemptId: 0, batchId: 2, payload: endOfSegmentMarker },
            { partitionId: 1, attemptId: 0, batchId: 3, payload: seg1Sub1 },
          ],
          'multi-subpartition [0,1] sub 1',
        );
      }
      return 'segment-granular map partition (SegmentStart, NotifyRequiredSegment 0->1 gating, single & multi-subpartition SUBPARTITION_READ_DATA) verified';
    },
  },
  {
    id: 'map-partition-jvm-client-and-replica',
    suite: 'core',
    tags: ['map', 'interop', 'replica'],
    async run(ctx) {
      if (!ctx.classpath) throw new SetupError('Celeborn JVM classpath is required for map-partition-jvm-client-and-replica');
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker', master });

      const appId = `oracle-jvm-map-${Date.now()}`;
      const shuffleId = 35;
      const shuffleKey = `${appId}-${shuffleId}`;
      const jvmSub0 = deterministicPayload('jvm-map-sub0', 2048);
      const jvmSub1a = deterministicPayload('jvm-map-sub1a', 2048);
      const jvmSub1b = deterministicPayload('jvm-map-sub1b', 2048);
      const jvmBcast = deterministicPayload('jvm-map-bcast', 1024);

      let uniqueId: string;
      {
        await using bridge = await spawnShuffleClientBridge({
          classpath: ctx.classpath,
          appId,
          props: {
            'celeborn.master.endpoints': `127.0.0.1:${master.ports.rpc}`,
            'celeborn.shuffle.partition.type': 'MAP',
            'celeborn.client.push.replicate.enabled': 'false',
          },
          timeoutMs: Math.max(ctx.timeoutMs, 60000),
        });
        const regReply = await bridge.command(`MAP_REGISTER ${shuffleId} 1 0 0 0`);
        const regParts = regReply.split(' ');
        assert(regParts.length >= 6, `Unexpected MAP_REGISTER reply: ${regReply}`);
        uniqueId = regParts[5];
        await bridge.command(`MAP_HANDSHAKE ${shuffleId} 0 0 2 8192`);
        await bridge.command(`MAP_REGION_START ${shuffleId} 0 0 0 false`);
        await bridge.command(`MAP_PUSH ${shuffleId} 0 0 0 0 ${jvmSub0.toString('base64')}`);
        await bridge.command(`MAP_PUSH ${shuffleId} 0 1 0 1 ${jvmSub1a.toString('base64')}`);
        await bridge.command(`MAP_PUSH ${shuffleId} 0 1 0 2 ${jvmSub1b.toString('base64')}`);
        await bridge.command(`MAP_REGION_FINISH ${shuffleId} 0 0`);
        await bridge.command(`MAP_REGION_START ${shuffleId} 0 0 1 true`);
        await bridge.command(`MAP_PUSH ${shuffleId} 0 0 0 3 ${jvmBcast.toString('base64')}`);
        await bridge.command(`MAP_REGION_FINISH ${shuffleId} 0 0`);
        await bridge.command(`MAP_END ${shuffleId} 0 0 1 2 0`);
      }

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: `${uniqueId}-0`, startIndex: 1, endIndex: 1, initialCredit: 0 }, ctx.timeoutMs),
          'JVM MapPartition OpenStream failed',
        );
        const { backlogSeen } = await assertNoDataWhileBlocked(fc, 250, 'JVM MapPartition sent READ_DATA while initialCredit=0');
        const { data } = await drainCreditStream(fc, opened.streamId, ctx.timeoutMs, Math.max(4, backlogSeen));
        assertExactMapRecords(
          data,
          [
            { partitionId: 1, attemptId: 0, batchId: 1, payload: jvmSub1a },
            { partitionId: 1, attemptId: 0, batchId: 2, payload: jvmSub1b },
            { partitionId: 0, attemptId: 0, batchId: 3, payload: jvmBcast },
          ],
          'JVM MapPartition credit stream subpartition [1,1] + broadcast',
        );
      }

      const repApp = 'oracle-map-replica';
      const repShuffleId = 36;
      const repKey = `${repApp}-${repShuffleId}`;
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: repApp,
            shuffleId: repShuffleId,
            replicaLocations: [makePartitionLocation(worker, { id: 0, mode: 1 })],
            partitionType: PARTITION_TYPE.MAP,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(MAP replica)',
      );
      const repSub0 = deterministicPayload('map-rep-sub0', 2048);
      const repSub1 = deterministicPayload('map-rep-sub1', 2048);
      const repBcast = deterministicPayload('map-rep-bcast', 1024);
      {
        using rc = await openSession(worker.ports.replicate, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey: repKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 },
          ctx.timeoutMs,
        );
        await mapPartitionRegionStart(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey: repKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false },
          ctx.timeoutMs,
        );
        assertStatus((await pushData(rc, { mode: 1, shuffleKey: repKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, repSub0) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map Replica PushData(sub=0)');
        assertStatus((await pushData(rc, { mode: 1, shuffleKey: repKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, repSub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map Replica PushData(sub=1)');
        await mapPartitionRegionFinish(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey: repKey, partitionUniqueId: '0-0', attemptId: 0 },
          ctx.timeoutMs,
        );
        await mapPartitionRegionStart(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey: repKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 1, isBroadcast: true },
          ctx.timeoutMs,
        );
        assertStatus((await pushData(rc, { mode: 1, shuffleKey: repKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 2, repBcast) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map Replica PushData(broadcast)');
        await mapPartitionRegionFinish(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey: repKey, partitionUniqueId: '0-0', attemptId: 0 },
          ctx.timeoutMs,
        );
      }
      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: repApp, shuffleId: repShuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(MAP replica)',
      );
      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey: repKey, fileName: '0-0-1', startIndex: 1, endIndex: 1, initialCredit: 0 }, ctx.timeoutMs),
          'Map Replica OpenStream(0-0-1) failed',
        );
        const { backlogSeen } = await assertNoDataWhileBlocked(fc, 250, 'Map replica sent READ_DATA while initialCredit=0');
        const { data } = await drainCreditStream(fc, opened.streamId, ctx.timeoutMs, Math.max(4, backlogSeen));
        assertExactMapRecords(
          data,
          [
            { partitionId: 1, attemptId: 0, batchId: 1, payload: repSub1 },
            { partitionId: 0, attemptId: 0, batchId: 2, payload: repBcast },
          ],
          'Map replica credit stream subpartition [1,1] + broadcast',
        );
      }
      return 'real JVM ShuffleClient MapPartition (registerMapPartitionTask, Netty handshake/region/push, mapPartitionMapperEnd) and MapPartition replica slot credit-stream verified';
    },
  },
  {
    id: 'map-partition-errors-and-segment-replica',
    suite: 'core',
    tags: ['map', 'segment', 'replica', 'errors'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        master,
        extraProps: {
          'celeborn.worker.heartbeat.timeout': '2000',
          'celeborn.worker.decommission.checkInterval': '100ms',
        },
      });
      const appId = 'oracle-map-err-seg-rep';
      const shuffleId = 38;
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
        'Master RequestSlots(map errors + segment replica)',
      );
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0, mode: 0 }), makePartitionLocation(worker, { id: 1, mode: 0 })],
            replicaLocations: [makePartitionLocation(worker, { id: 0, mode: 1 })],
            partitionType: PARTITION_TYPE.MAP,
            isSegmentGranularityVisible: true,
            partitionSplitEnabled: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(map errors + segment replica)',
      );

      const seg0Sub1 = Buffer.concat([Buffer.from([1]), deterministicPayload('rep-seg0-sub1', 2047)]);
      const eos = Buffer.from([7, 0, 0, 0]);
      const seg1Sub1 = Buffer.concat([Buffer.from([1]), deterministicPayload('rep-seg1-sub1', 2047)]);

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        let missingHsRejected = false;
        try {
          await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: '99-0', attemptId: 0, numPartitions: 2 }, ctx.timeoutMs);
        } catch (error) {
          if (error instanceof RpcFailureError) missingHsRejected = true;
          else throw error;
        }
        assert(missingHsRejected, 'Map PushDataHandShake for unreserved partition 99-0 must return RPC_FAILURE');

        let missingRsRejected = false;
        try {
          await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '99-0', attemptId: 0, currentRegionIndex: 0 }, ctx.timeoutMs);
        } catch (error) {
          if (error instanceof RpcFailureError) missingRsRejected = true;
          else throw error;
        }
        assert(missingRsRejected, 'Map RegionStart for unreserved partition 99-0 must return RPC_FAILURE');

        const missingPush = await pushData(
          pc,
          { shuffleKey, partitionUniqueId: '99-0', body: buildMapRecord(0, 0, 0, deterministicPayload('map-missing', 256)) },
          ctx.timeoutMs,
        );
        assert(missingPush.status !== STATUS_CODE.SUCCESS, 'Map PushData for unreserved partition 99-0 must fail');

        await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
        await mapPartitionSegmentStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 0, segmentId: 0 }, ctx.timeoutMs);
        assertStatus(
          (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, seg0Sub1) }, ctx.timeoutMs)).status,
          STATUS_CODE.SUCCESS,
          'Map primary PushData(0-0)',
        );
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
      }

      {
        using rc = await openSession(worker.ports.replicate, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 },
          ctx.timeoutMs,
        );
        await mapPartitionRegionStart(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false },
          ctx.timeoutMs,
        );
        await mapPartitionSegmentStart(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 1, segmentId: 0 },
          ctx.timeoutMs,
        );
        assertStatus((await pushData(rc, { mode: 1, shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, seg0Sub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map replica segment 0 push');
        assertStatus((await pushData(rc, { mode: 1, shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 2, eos) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map replica segment 0 eos');
        await mapPartitionSegmentStart(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 1, segmentId: 1 },
          ctx.timeoutMs,
        );
        assertStatus((await pushData(rc, { mode: 1, shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 3, seg1Sub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map replica segment 1 push');
        await mapPartitionRegionFinish(
          rc,
          { mode: PbPartitionLocation_Mode.Replica, shuffleKey, partitionUniqueId: '0-0', attemptId: 0 },
          ctx.timeoutMs,
        );
      }

      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(map errors + segment replica)',
      );

      {
        using closedPc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        const latePush = await pushData(
          closedPc,
          { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 9, deterministicPayload('map-after-commit', 256)) },
          ctx.timeoutMs,
        );
        assert(latePush.status !== STATUS_CODE.SUCCESS, 'Map PushData after CommitFiles must not succeed');
      }

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-1', startIndex: 1, endIndex: 1, initialCredit: 4 }, ctx.timeoutMs),
          'Segment Replica Map OpenStream(0-0-1) failed',
        );
        await assertNoDataWhileBlocked(fc, 250, 'Replica segment map stream sent data before NotifyRequiredSegment');
        sendNotifyRequiredSegment(fc, { streamId: opened.streamId, subPartitionId: 1, requiredSegmentId: 0 });
        const seg0 = await readSegmentBatch(
          fc,
          opened.streamId,
          1,
          buf => buf.includes(seg0Sub1) && buf.includes(eos),
          ctx.timeoutMs,
        );
        assertExactMapRecords(
          seg0.data,
          [
            { partitionId: 1, attemptId: 0, batchId: 1, payload: seg0Sub1 },
            { partitionId: 1, attemptId: 0, batchId: 2, payload: eos },
          ],
          'replica segment 0 subpartition 1',
        );
        sendNotifyRequiredSegment(fc, { streamId: opened.streamId, subPartitionId: 1, requiredSegmentId: 1 });
        const seg1 = await drainSubPartitionStream(fc, opened.streamId, [1], ctx.timeoutMs);
        assert(seg0.sawSubPartitionFrame || seg1.sawSubPartitionFrame, 'Expected SUBPARTITION_READ_DATA on replica segment stream');
        assertExactMapRecords(
          seg1.bySub.get(1) ?? Buffer.alloc(0),
          [{ partitionId: 1, attemptId: 0, batchId: 3, payload: seg1Sub1 }],
          'replica segment 1 subpartition 1',
        );
      }

      await master.sendWorkerEvent('DECOMMISSIONTHENIDLE', [worker]);
      await waitFor(
        async () => parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), 'GET /api/v1/workers').isShutdown,
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'worker entering shutdown state for map HARD_SPLIT check' },
      );

      {
        using drainPc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        const hsReply = await sendDirectTransportRpc(
          drainPc,
          MessageType.PUSH_DATA_HAND_SHAKE,
          encodeProto(PbPushDataHandShakeSchema, {
            mode: PbPartitionLocation_Mode.Primary,
            shuffleKey,
            partitionUniqueId: '1-0',
            attemptId: 0,
            numPartitions: 2,
            bufferSize: 8192,
          }),
          ctx.timeoutMs,
        );
        assert(
          hsReply.ok && hsReply.body.length >= 1 && hsReply.body[0] === STATUS_CODE.HARD_SPLIT,
          `Map PushDataHandShake during shutdown expected HARD_SPLIT, got ${JSON.stringify(hsReply)}`,
        );
        const rsReply = await sendDirectTransportRpc(
          drainPc,
          MessageType.REGION_START,
          encodeProto(PbRegionStartSchema, {
            mode: PbPartitionLocation_Mode.Primary,
            shuffleKey,
            partitionUniqueId: '1-0',
            attemptId: 0,
            currentRegionIndex: 0,
            isBroadcast: false,
          }),
          ctx.timeoutMs,
        );
        assert(
          rsReply.ok && rsReply.body.length >= 1 && rsReply.body[0] === STATUS_CODE.HARD_SPLIT,
          `Map RegionStart during shutdown expected HARD_SPLIT, got ${JSON.stringify(rsReply)}`,
        );
      }
      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['1-0'], mapAttempts: [0], epoch: 2 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(drain map 1-0)',
      );
      return 'MapPartition error paths (unreserved RPC_FAILURE, post-commit rejection, shutdown HARD_SPLIT) and segment-granular replica credit-stream verified';
    },
  },
];
