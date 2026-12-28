import { openSession } from '../client/session.ts';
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
  sendNotifyRequiredSegment,
  sendReadAddCredit,
} from '../client/worker-client.ts';
import { assert, assertStatus, requireOpenStream } from '../harness/assert.ts';
import { assertNoMasterValidationErrors, createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { buildMapRecord, deterministicPayload } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE } from '../wire/frame.ts';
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
        assert(data.length >= r1a.length + r1b.length + rBroadcast.length, `Credit stream returned too few bytes: ${data.length}`);
        assert(data.includes(r1a) && data.includes(r1b), 'Credit stream missing subpartition 1 payloads');
        assert(data.includes(rBroadcast), 'Credit stream missing broadcast region payload');
        assert(!data.includes(r0), 'Credit stream for subpartition [1,1] leaked subpartition 0 payload');
        assert(creditsAdded >= 2, 'Credit flow did not exercise subsequent ReadAddCredit');
      }
      assertNoMasterValidationErrors(ctx);
      return 'map partition subpartition [1,1] filtering, broadcast delivery, initialCredit=0 block, and strict credit=1 step-pause backpressure verified';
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
        const seg0 = await readSegmentBatch(fc, opened.streamId, 1, buf => buf.includes(seg0Sub1), ctx.timeoutMs);
        assert(seg0.data.includes(seg0Sub1), 'Missing segment 0 payload for subpartition 1');
        assert(!seg0.data.includes(seg1Sub1), 'Worker sent segment 1 payload before NotifyRequiredSegment(1)');

        sendNotifyRequiredSegment(fc, { streamId: opened.streamId, subPartitionId: 1, requiredSegmentId: 1 });
        const seg1 = await drainSubPartitionStream(fc, opened.streamId, [1], ctx.timeoutMs);
        assert(seg0.sawSubPartitionFrame || seg1.sawSubPartitionFrame, 'Expected SUBPARTITION_READ_DATA frames for segment-visible map partition');
        const seg1Bytes = seg1.bySub.get(1) ?? Buffer.alloc(0);
        assert(seg1Bytes.includes(seg1Sub1), 'Missing segment 1 payload for subpartition 1');
        assert(!seg0.data.includes(seg0Sub0) && !seg1Bytes.includes(seg0Sub0), 'Leaked subpartition 0 payload');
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
        assert((multi.bySub.get(0) ?? Buffer.alloc(0)).includes(seg0Sub0), 'Multi-subpartition [0,1] missing subPartitionId=0 payload');
        const sub1All = multi.bySub.get(1) ?? Buffer.alloc(0);
        assert(sub1All.includes(seg0Sub1) && sub1All.includes(seg1Sub1), 'Multi-subpartition [0,1] missing subPartitionId=1 payloads');
      }
      assertNoMasterValidationErrors(ctx);
      return 'segment-granular map partition (SegmentStart, NotifyRequiredSegment 0->1 gating, single & multi-subpartition SUBPARTITION_READ_DATA) verified';
    },
  },
];
