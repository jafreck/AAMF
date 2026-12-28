import { mkdir } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { HandleResponseSchema, WorkerInfoResponseSchema, parseApiJson } from '../client/openapi.ts';
import { httpRequest, nextRequestId, openSession } from '../client/session.ts';
import {
  commitFiles,
  destroyWorkerSlots,
  drainCreditStream,
  drainSubPartitionStream,
  mapPartitionHandshake,
  mapPartitionRegionFinish,
  mapPartitionRegionStart,
  mapPartitionSegmentStart,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
  sendNotifyRequiredSegment,
} from '../client/worker-client.ts';
import {
  assert,
  assertBytesEqual,
  assertStatus,
  delay,
  listFilesRecursive,
  requireOpenStream,
  waitFor,
} from '../harness/assert.ts';
import {
  assertNoMasterValidationErrors,
  createClusterHarness,
  makePartitionLocation,
  sendSignal,
  waitForExitOrTimeout,
} from '../harness/cluster.ts';
import { buildBatch, buildMapRecord, deterministicPayload, parseBatches } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, encodeChunkFetchRequestFrame, encodePushDataFrame } from '../wire/frame.ts';
import { PbWorkerStatus_State, WorkerEventType } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

export const LIFECYCLE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'crash-recovery-durability',
    suite: 'core',
    tags: ['lifecycle', 'recovery'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const baseDir = await cluster.ensureWorkDir();
      const storageDir = join(baseDir, 'crash-storage');
      const recoveryDir = join(baseDir, 'crash-recovery');
      await mkdir(storageDir, { recursive: true });
      await mkdir(recoveryDir, { recursive: true });

      const recoveryProps = {
        'celeborn.worker.graceful.shutdown.enabled': 'true',
        'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval': '50ms',
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync': 'true',
        'celeborn.worker.heartbeat.timeout': '2000',
      };
      const w1 = await cluster.startWorker({
        id: 'worker-before-crash',
        prefix: 'worker',
        storageDir,
        recoveryDir,
        extraProps: recoveryProps,
      });

      const appId = 'oracle-crash';
      const committedKey = `${appId}-1`;
      const uncommittedKey = `${appId}-2`;
      const mapKey = `${appId}-3`;
      const expiredKey = `${appId}-4`;
      const destroyedKey = `${appId}-5`;
      const segMapKey = `${appId}-6`;
      const testMapRecovery = ctx.subjectKind === 'rust';

      assertStatus(
        (
          await reserveSlots(w1.ports.rpc, {
            applicationId: appId,
            shuffleId: 1,
            primaryLocations: [makePartitionLocation(w1, { id: 0 }), makePartitionLocation(w1, { id: 1 })],
            replicaLocations: [makePartitionLocation(w1, { id: 0, mode: 1 })],
            rangeReadFilter: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(committed primary + presorted + replica)',
      );
      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 2, primaryLocations: [makePartitionLocation(w1)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(uncommitted)',
      );
      if (testMapRecovery) {
        assertStatus(
          (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 3, primaryLocations: [makePartitionLocation(w1)], partitionType: PARTITION_TYPE.MAP })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(committed map)',
        );
        assertStatus(
          (
            await reserveSlots(w1.ports.rpc, {
              applicationId: appId,
              shuffleId: 6,
              primaryLocations: [makePartitionLocation(w1)],
              partitionType: PARTITION_TYPE.MAP,
              isSegmentGranularityVisible: true,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(committed segment-granular map)',
        );
      }
      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryLocations: [makePartitionLocation(w1)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(expired before crash)',
      );
      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 5, primaryLocations: [makePartitionLocation(w1)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(destroyed before crash)',
      );

      const m2Payload = deterministicPayload('durable-m2', 6144);
      const m0Payload = deterministicPayload('durable-m0', 6144);
      const m1Payload = deterministicPayload('durable-m1', 6144);
      const committedBatches = [buildBatch(2, 0, 0, m2Payload), buildBatch(0, 0, 0, m0Payload), buildBatch(1, 0, 0, m1Payload)];
      const committedAll = Buffer.concat(committedBatches);
      const presortedBatches = [buildBatch(2, 0, 0, deterministicPayload('presort-m2', 4096)), buildBatch(0, 0, 0, deterministicPayload('presort-m0', 4096))];
      const replicaBatch = buildBatch(0, 0, 0, deterministicPayload('durable-replica', 4096));
      const uncommittedBatch = buildBatch(0, 0, 0, deterministicPayload('ephemeral-uncommitted', 4096));
      const mapSub0 = deterministicPayload('durable-map-sub0', 2048);
      const mapSub1 = deterministicPayload('durable-map-sub1', 2048);
      const seg0Payload = deterministicPayload('durable-seg0', 1024);
      const seg1Payload = deterministicPayload('durable-seg1', 1024);
      const expiredBatch = buildBatch(0, 0, 0, deterministicPayload('expired-before-crash', 2048));
      const destroyedBatch = buildBatch(0, 0, 0, deterministicPayload('destroyed-before-crash', 2048));

      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        for (const batch of committedBatches) {
          assertStatus((await pushData(pc, { shuffleKey: committedKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(committed)');
        }
        for (const batch of presortedBatches) {
          assertStatus((await pushData(pc, { shuffleKey: committedKey, partitionUniqueId: '1-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(presorted)');
        }
        assertStatus((await pushData(pc, { shuffleKey: uncommittedKey, partitionUniqueId: '0-0', body: uncommittedBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(uncommitted)');
        if (testMapRecovery) {
          await mapPartitionHandshake(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
          await mapPartitionRegionStart(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
          assertStatus((await pushData(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, mapSub0) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(map sub0)');
          assertStatus((await pushData(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, mapSub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(map sub1)');
          await mapPartitionRegionFinish(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);

          await mapPartitionHandshake(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 1, bufferSize: 8192 }, ctx.timeoutMs);
          await mapPartitionRegionStart(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
          await mapPartitionSegmentStart(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 0, segmentId: 0 }, ctx.timeoutMs);
          assertStatus((await pushData(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, seg0Payload) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(seg0)');
          await mapPartitionRegionFinish(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
          await mapPartitionRegionStart(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 1, isBroadcast: false }, ctx.timeoutMs);
          await mapPartitionSegmentStart(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 0, segmentId: 1 }, ctx.timeoutMs);
          assertStatus((await pushData(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 1, seg1Payload) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(seg1)');
          await mapPartitionRegionFinish(pc, { shuffleKey: segMapKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
        }
        assertStatus((await pushData(pc, { shuffleKey: expiredKey, partitionUniqueId: '0-0', body: expiredBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(expired before crash)');
        assertStatus((await pushData(pc, { shuffleKey: destroyedKey, partitionUniqueId: '0-0', body: destroyedBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(destroyed before crash)');
      }
      {
        using rc = await openSession(w1.ports.replicate, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(rc, { mode: 1, shuffleKey: committedKey, partitionUniqueId: '0-0', body: replicaBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(replica before crash)');
      }

      assertStatus(
        (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 1, primaryIds: ['0-0', '1-0'], replicaIds: ['0-0'], mapAttempts: [0, 0, 0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(reduce + replica before SIGKILL)',
      );
      if (testMapRecovery) {
        assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 3, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(map before SIGKILL)');
        assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 6, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(seg map before SIGKILL)');
      }
      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(expiring before SIGKILL)');
      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 5, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(destroy-target before SIGKILL)');

      if (testMapRecovery) {
        using preSortFc = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const preSorted = requireOpenStream(
          await openStream(preSortFc, { shuffleKey: committedKey, fileName: '1-0-0', startIndex: 0, endIndex: 1 }, ctx.timeoutMs),
          'Pre-crash sort OpenStream(1-0-0) failed',
        );
        const preSortedBatches = parseBatches(await readAllChunks(preSortFc, preSorted, ctx.timeoutMs));
        assert(preSortedBatches.length === 1 && preSortedBatches[0].mapId === 0, 'Pre-crash sort [0,1) mismatch');
      }

      assertStatus(
        (await destroyWorkerSlots(w1.ports.rpc, { shuffleKey: destroyedKey, primaryLocations: ['0-0'] })).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots(committed partition before SIGKILL)',
      );

      ctx.masters.addExpiredShuffle(expiredKey);
      await waitFor(
        async () => {
          using fcCheck = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
          return !(await openStream(fcCheck, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok;
        },
        { timeoutMs: 8000, description: `Expiring shuffle ${expiredKey} cleanup before SIGKILL` },
      );
      if (ctx.subjectKind === 'jvm') await delay(250);

      sendSignal(w1, 'SIGKILL');
      const exited = await waitForExitOrTimeout(w1.child, 5000);
      assert(exited && w1.exit?.signal === 'SIGKILL', 'Worker did not terminate with SIGKILL');

      const recoveryFiles = await listFilesRecursive(recoveryDir);
      assert(recoveryFiles.length > 0, 'Expected recovery metadata under celeborn.worker.graceful.shutdown.recoverPath');
      const storageFiles = await listFilesRecursive(storageDir);
      assert(
        !storageFiles.some(file => file.endsWith('.redb') || file.includes('recovery')),
        `Recovery metadata must not be stored inside celeborn.worker.storage.dirs: ${storageFiles.join(', ')}`,
      );

      ctx.masters.reset();
      const w2 = await cluster.startWorker({
        id: 'worker-after-crash',
        prefix: 'worker',
        storageDir,
        recoveryDir,
        ports: w1.ports,
        extraProps: recoveryProps,
      });

      {
        using fc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const okOpen = requireOpenStream(
          await openStream(fc, { shuffleKey: committedKey, fileName: '0-0-0' }, ctx.timeoutMs),
          'Committed partition lost after immediate SIGKILL + restart',
        );
        assertBytesEqual(committedAll, await readAllChunks(fc, okOpen, ctx.timeoutMs), 'recovered committed reduce partition');

        const repOpen = requireOpenStream(
          await openStream(fc, { shuffleKey: committedKey, fileName: '0-0-1' }, ctx.timeoutMs),
          'Committed replica partition 0-0-1 lost after SIGKILL + restart',
        );
        assertBytesEqual(replicaBatch, await readAllChunks(fc, repOpen, ctx.timeoutMs), 'recovered committed replica partition');

        const subOpen = requireOpenStream(
          await openStream(fc, { shuffleKey: committedKey, fileName: '0-0-0', startIndex: 1, endIndex: 2 }, ctx.timeoutMs),
          'Recovered reduce partition sub-range [1,2) failed',
        );
        const subBatches = parseBatches(await readAllChunks(fc, subOpen, ctx.timeoutMs));
        assert(subBatches.length === 1 && subBatches[0].mapId === 1, 'Recovered sub-range [1,2) expected single mapId=1 batch');
        assertBytesEqual(m1Payload, subBatches[0].payload, 'recovered sub-range [1,2) payload');

        if (testMapRecovery) {
          const presortOpen = requireOpenStream(
            await openStream(fc, { shuffleKey: committedKey, fileName: '1-0-0', startIndex: 2, endIndex: 3 }, ctx.timeoutMs),
            'Recovered pre-sorted reduce partition 1-0-0 [2,3) failed',
          );
          const presortBatches = parseBatches(await readAllChunks(fc, presortOpen, ctx.timeoutMs));
          assert(presortBatches.length === 1 && presortBatches[0].mapId === 2, 'Recovered pre-sorted [2,3) mismatch');
        }

        assert(!(await openStream(fc, { shuffleKey: uncommittedKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, 'Uncommitted partition must be rejected after crash recovery');
        assert(!(await openStream(fc, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, `Expired shuffle ${expiredKey} resurrected from recovery DB after SIGKILL + restart`);
        if (ctx.subjectKind === 'rust') {
          assert(!(await openStream(fc, { shuffleKey: destroyedKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, `Destroyed partition ${destroyedKey} resurrected from recovery DB after SIGKILL + restart`);
        }
      }

      if (testMapRecovery) {
        using mapFc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const mapOpen = requireOpenStream(
          await openStream(mapFc, { shuffleKey: mapKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 4 }, ctx.timeoutMs),
          'Committed map partition lost after immediate SIGKILL + restart',
        );
        const { data: mapRecovered } = await drainCreditStream(mapFc, mapOpen.streamId, ctx.timeoutMs);
        assert(mapRecovered.includes(mapSub1), 'Recovered map partition missing subpartition 1 payload');
        assert(!mapRecovered.includes(mapSub0), 'Recovered map partition leaked subpartition 0 payload');

        const segOpen = requireOpenStream(
          await openStream(mapFc, { shuffleKey: segMapKey, fileName: '0-0-0', startIndex: 0, endIndex: 0, initialCredit: 4 }, ctx.timeoutMs),
          'Committed segment-granular map partition lost after SIGKILL + restart',
        );
        sendNotifyRequiredSegment(mapFc, { streamId: segOpen.streamId, requiredSegmentId: 0, subPartitionId: 0 });
        let seg1Requested = false;
        const { bySub } = await drainSubPartitionStream(mapFc, segOpen.streamId, [0], ctx.timeoutMs, buckets => {
          if (!seg1Requested && Buffer.concat(buckets.get(0) ?? []).includes(seg0Payload)) {
            seg1Requested = true;
            sendNotifyRequiredSegment(mapFc, { streamId: segOpen.streamId, requiredSegmentId: 1, subPartitionId: 0 });
            return true;
          }
          return false;
        });
        const segAll = bySub.get(0) ?? Buffer.alloc(0);
        assert(segAll.includes(seg0Payload) && segAll.includes(seg1Payload), 'Recovered segment-granular map missing segment payloads');
      }
      assertNoMasterValidationErrors(ctx);
      return 'immediate SIGKILL preserved primary/replica/pre-sorted/map/segment-granular partitions, rejected uncommitted/expired/destroyed data';
    },
  },
  {
    id: 'ha-master-failover-and-expiry',
    suite: 'core',
    tags: ['lifecycle', 'ha', 'expiry'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        masterListeners: ['master1-rpc', 'master2-rpc'],
        masterId: null,
        extraProps: {
          'celeborn.worker.heartbeat.timeout': '2000',
          'celeborn.rpc.askTimeout': '1s',
          'celeborn.rpc.lookupTimeout': '1s',
          'celeborn.masterClient.rpc.askTimeout': '1s',
        },
      });

      const initialRegs = ctx.masters.allRegistrations().filter(r => r.rpcPort === worker.ports.rpc);
      assert(initialRegs.length >= 1, 'Worker did not register with any HA master');
      const activeMaster = initialRegs[0].masterId;
      const standbyMaster = activeMaster === 'master1' ? 'master2' : 'master1';

      const appId = 'oracle-ha';
      const shuffleId = 8;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(HA)');
      const batch = buildBatch(0, 0, 0, deterministicPayload('ha-data', 4096));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HA)');
      }
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(HA)');

      ctx.masters.disableMaster(activeMaster);
      await ctx.masters.waitFor(
        () => ctx.masters!.registrationsFor(standbyMaster).some(r => r.rpcPort === worker.ports.rpc),
        Math.min(ctx.timeoutMs, 20000),
        `worker re-registration on ${standbyMaster} after ${activeMaster} failover`,
      );

      {
        using fc1 = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc1, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'Post-failover fetch failed');
        assertBytesEqual(batch, await readAllChunks(fc1, opened, ctx.timeoutMs), 'post-failover fetched bytes');
      }

      ctx.masters.addExpiredShuffle(shuffleKey);
      const workerKey = `127.0.0.1:${worker.ports.rpc}`;
      await ctx.masters.waitFor(
        () => ctx.masters!.deliveredExpiredFor(workerKey).includes(shuffleKey),
        Math.min(ctx.timeoutMs, 15000),
        `heartbeat delivering expiredShuffleKey ${shuffleKey}`,
      );
      assert(
        ctx.masters.heartbeatsFor(standbyMaster).some(hb => hb.rpcPort === worker.ports.rpc && hb.activeShuffleKeys.includes(shuffleKey)),
        `Expected HeartbeatFromWorker on ${standbyMaster} to report activeShuffleKeys containing ${shuffleKey}`,
      );

      await waitFor(
        async () => {
          using fc2 = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
          return !(await openStream(fc2, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok;
        },
        { timeoutMs: 5000, description: `Worker cleanup of expired shuffle ${shuffleKey} after HeartbeatFromWorkerResponse` },
      );
      await waitFor(
        async () => !(await listFilesRecursive(worker.storage)).some(f => f.includes(shuffleKey)),
        { timeoutMs: 5000, description: `On-disk file deletion for expired shuffle ${shuffleKey}` },
      );
      assertNoMasterValidationErrors(ctx);
      return `HA failover (${activeMaster}->${standbyMaster}), post-failover fetch, and expiredShuffleKeys disk cleanup verified`;
    },
  },
  {
    id: 'graceful-drain-active-slot',
    suite: 'core',
    tags: ['lifecycle', 'graceful'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const baseDir = await cluster.ensureWorkDir();
      const storageDir = join(baseDir, 'drain-storage');
      const recoveryDir = join(baseDir, 'drain-recovery');
      await mkdir(storageDir, { recursive: true });
      await mkdir(recoveryDir, { recursive: true });
      const drainProps = {
        'celeborn.worker.graceful.shutdown.enabled': 'true',
        'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
        'celeborn.worker.graceful.shutdown.checkSlotsFinished.interval': '100ms',
        'celeborn.worker.graceful.shutdown.checkSlotsFinished.timeout': '10s',
        'celeborn.worker.graceful.shutdown.timeout': '15s',
      };
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker', storageDir, recoveryDir, extraProps: drainProps });

      const appId = 'oracle-drain';
      const shuffleId = 9;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(pre-drain)');
      const preDrainBatch = buildBatch(0, 0, 0, deterministicPayload('drain', 1024));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: preDrainBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(pre-drain)');
      }

      const exitResp = parseApiJson(
        await httpRequest(
          worker.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'GRACEFUL' }), contentType: 'application/json' },
          ctx.timeoutMs,
        ),
        HandleResponseSchema,
        'POST /api/v1/workers/exit GRACEFUL',
      );
      assert(exitResp.success, 'POST /api/v1/workers/exit expected success=true');

      await waitFor(
        async () => {
          const info = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          return info.isShutdown;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), description: 'isShutdown=true during active-slot drain' },
      );

      const legacyShutdown = await httpRequest(worker.ports.http, { path: '/isShutdown' }, ctx.timeoutMs);
      assert(legacyShutdown.status === 200 && legacyShutdown.body.trim().toLowerCase().includes('true'), `Expected /isShutdown true, got ${legacyShutdown.body}`);

      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: 10, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.WORKER_SHUTDOWN,
        'ReserveSlots during graceful drain',
      );
      {
        using drainPush = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(drainPush, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 1, deterministicPayload('during-drain', 512)) }, ctx.timeoutMs)).status,
          STATUS_CODE.HARD_SPLIT,
          'PushData during graceful drain',
        );
      }

      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles completing in-flight slot during drain');
      assert(await waitForExitOrTimeout(worker.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit after active slots drained');
      assert(worker.exit?.code === 0, `Worker drain exited with code ${worker.exit?.code} signal=${worker.exit?.signal}; expected 0`);
      assert(
        ctx.masters.unavailableReports().some(rep => rep.unavailable.some(w => w.rpcPort === worker.ports.rpc)),
        'Expected ReportWorkerUnavailable (REPORT_WORKER_FAILURE) for draining worker before graceful exit',
      );

      ctx.masters.reset();
      const restarted = await cluster.startWorker({ id: 'worker-after-drain', prefix: 'worker', storageDir, recoveryDir, ports: worker.ports, extraProps: drainProps });
      {
        using fc = await openSession(restarted.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
          'Committed partition not fetchable after graceful drain restart',
        );
        assertBytesEqual(preDrainBatch, await readAllChunks(fc, opened, ctx.timeoutMs), 'post-drain restarted partition');
      }
      assertNoMasterValidationErrors(ctx);
      return 'graceful drain (WORKER_SHUTDOWN, HARD_SPLIT on push, in-flight commit, exit 0) and restart recovery verified';
    },
  },
  {
    id: 'worker-events-decommission-recommission',
    suite: 'core',
    tags: ['lifecycle', 'events'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: { 'celeborn.worker.heartbeat.timeout': '2000' },
      });
      const appId = 'oracle-decommission';
      const shuffleId = 18;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(before decommission)');
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('decomm', 1024)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(before decommission)');
      }

      ctx.masters.setWorkerEvent(WorkerEventType.DecommissionThenIdle);
      await ctx.masters.waitFor(
        () => ctx.masters!.decommissionReports().length >= 1,
        Math.min(ctx.timeoutMs, 15000),
        'REPORT_WORKER_DECOMMISSION after DECOMMISSION_THEN_IDLE event',
      );
      assertNoMasterValidationErrors(ctx);
      assert(
        ctx.masters.decommissionReports().some(r => r.workers.some(w => w.rpcPort === worker.ports.rpc)),
        `REPORT_WORKER_DECOMMISSION did not include worker rpcPort=${worker.ports.rpc}`,
      );

      await waitFor(
        async () => {
          const info = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          return info.isDecommissioning && info.isShutdown;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), description: 'isDecommissioning=true and isShutdown=true' },
      );
      await ctx.masters.waitFor(
        () =>
          ctx.masters!
            .heartbeatsFor('master')
            .some(hb => hb.rpcPort === worker.ports.rpc && hb.workerStatus?.state === PbWorkerStatus_State.InDecommissionThenIdle),
        Math.min(ctx.timeoutMs, 10000),
        'HeartbeatFromWorker reporting workerStatus=InDecommissionThenIdle',
      );
      const legacyDecomm = await httpRequest(worker.ports.http, { path: '/isDecommissioning' }, ctx.timeoutMs);
      assert(legacyDecomm.status === 200 && legacyDecomm.body.toLowerCase().includes('true'), `Expected /isDecommissioning true, got ${legacyDecomm.body}`);

      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: 19, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.WORKER_SHUTDOWN,
        'ReserveSlots during DECOMMISSION_THEN_IDLE',
      );
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(during decommission)');
      ctx.masters.addExpiredShuffle(shuffleKey);

      await waitFor(
        async () => {
          const info = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          return info.workerState.toLowerCase() === 'idle';
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), description: 'workerState=Idle after shuffle expired' },
      );
      await ctx.masters.waitFor(
        () => ctx.masters!.heartbeatsFor('master').some(hb => hb.rpcPort === worker.ports.rpc && hb.workerStatus?.state === PbWorkerStatus_State.Idle),
        Math.min(ctx.timeoutMs, 10000),
        'HeartbeatFromWorker reporting workerStatus=Idle',
      );

      const hbBeforeRecommission = ctx.masters.heartbeatsFor('master').length;
      ctx.masters.setWorkerEvent(WorkerEventType.Recommission);
      await waitFor(
        async () => {
          const info = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          return !info.isShutdown && !info.isDecommissioning;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), description: 'worker returning to Normal after RECOMMISSION' },
      );
      await ctx.masters.waitFor(
        () =>
          ctx.masters!
            .heartbeatsFor('master')
            .slice(hbBeforeRecommission)
            .some(hb => hb.rpcPort === worker.ports.rpc && hb.workerStatus?.state === PbWorkerStatus_State.Normal),
        Math.min(ctx.timeoutMs, 10000),
        'HeartbeatFromWorker reporting workerStatus=Normal after RECOMMISSION',
      );

      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: 20, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots after RECOMMISSION',
      );
      assertNoMasterValidationErrors(ctx);
      return 'DECOMMISSION_THEN_IDLE -> REPORT_WORKER_DECOMMISSION -> Idle -> RECOMMISSION -> Normal lifecycle verified';
    },
  },
  {
    id: 'lifecycle-heartbeat-reregister-and-events',
    suite: 'core',
    tags: ['lifecycle', 'events', 'http'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const fastHb = {
        'celeborn.worker.heartbeat.timeout': '2000',
        'celeborn.worker.decommission.checkInterval': '100ms',
        'celeborn.worker.decommission.forceExitTimeout': '15s',
      };

      const w1 = await cluster.startWorker({ id: 'worker-rereg', prefix: 'worker', extraProps: fastHb });
      await ctx.masters.waitFor(
        () =>
          ctx.masters!
            .heartbeatsFor('master')
            .some(
              hb =>
                hb.rpcPort === w1.ports.rpc
                && hb.disks.length >= 1
                && hb.disks.every(d => d.usableSpace > 0n && d.totalSpace > 0n && d.totalSpace >= d.usableSpace),
            ),
        Math.min(ctx.timeoutMs, 10000),
        'HeartbeatFromWorker with usableSpace > 0 and totalSpace >= usableSpace',
      );

      ctx.masters.clearRegistrations('master');
      await ctx.masters.waitFor(
        () => ctx.masters!.registrationsFor('master').some(r => r.rpcPort === w1.ports.rpc),
        Math.min(ctx.timeoutMs, 10000),
        'Worker re-registration after HeartbeatFromWorkerResponse(registered=false)',
      );

      const badExit = await httpRequest(
        w1.ports.http,
        { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'INVALID_EXIT_TYPE' }), contentType: 'application/json' },
        ctx.timeoutMs,
      );
      const badSuccess =
        badExit.json !== null && typeof badExit.json === 'object' && 'success' in badExit.json
          ? Boolean((badExit.json as { success?: unknown }).success)
          : false;
      assert(badExit.status >= 400 || !badSuccess, `Expected invalid /api/v1/workers/exit type to fail, got status=${badExit.status} body=${badExit.body}`);
      assert(!w1.exited, 'Worker exited on invalid /api/v1/workers/exit type');

      ctx.masters.setWorkerEvent(WorkerEventType.Graceful);
      assert(await waitForExitOrTimeout(w1.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on WorkerEventType.Graceful');
      assert(w1.exit?.code === 0, `WorkerEventType.Graceful exited with code=${w1.exit?.code}; expected 0`);

      ctx.masters.reset();
      const w2 = await cluster.startWorker({ id: 'worker-ev-imm', prefix: 'worker', extraProps: fastHb });
      ctx.masters.setWorkerEvent(WorkerEventType.Immediately);
      assert(await waitForExitOrTimeout(w2.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on WorkerEventType.Immediately');
      assert(w2.exit?.code === 0, `WorkerEventType.Immediately exited with code=${w2.exit?.code}; expected 0`);
      assert(
        ctx.masters.workerLostReports().some(r => r.rpcPort === w2.ports.rpc),
        'Expected WorkerLost report on WorkerEventType.Immediately',
      );

      ctx.masters.reset();
      const w3 = await cluster.startWorker({ id: 'worker-http-decomm', prefix: 'worker', extraProps: fastHb });
      const decommResp = parseApiJson(
        await httpRequest(
          w3.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'DECOMMISSION' }), contentType: 'application/json' },
          ctx.timeoutMs,
        ),
        HandleResponseSchema,
        'POST /api/v1/workers/exit DECOMMISSION',
      );
      assert(decommResp.success, 'POST /api/v1/workers/exit DECOMMISSION returned success=false');
      assert(await waitForExitOrTimeout(w3.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on HTTP DECOMMISSION');
      assert(w3.exit?.code === 0, `HTTP DECOMMISSION exited with code=${w3.exit?.code}; expected 0`);

      ctx.masters.reset();
      const w4 = await cluster.startWorker({ id: 'worker-legacy-exit', prefix: 'worker', extraProps: fastHb });
      const legacyExit = await httpRequest(
        w4.ports.http,
        { method: 'POST', path: '/exit', body: 'type=IMMEDIATELY', contentType: 'application/x-www-form-urlencoded' },
        ctx.timeoutMs,
      );
      assert(legacyExit.status === 200, `Legacy POST /exit failed with ${legacyExit.status}: ${legacyExit.body}`);
      assert(await waitForExitOrTimeout(w4.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on legacy POST /exit');
      assert(w4.exit?.code === 0, `Legacy POST /exit exited with code=${w4.exit?.code}; expected 0`);
      assertNoMasterValidationErrors(ctx);
      return 'Heartbeat registered=false re-registration, invalid exit rejection, Graceful/Immediately events, HTTP DECOMMISSION, and legacy POST /exit verified';
    },
  },
  {
    id: 'fault-injection-rst-commit-race-and-sigkill',
    suite: 'core',
    tags: ['lifecycle', 'fault', 'recovery'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const baseDir = await cluster.ensureWorkDir();
      const storageDir = join(baseDir, 'fault-storage');
      const recoveryDir = join(baseDir, 'fault-recovery');
      await mkdir(storageDir, { recursive: true });
      await mkdir(recoveryDir, { recursive: true });

      const recoveryProps = {
        'celeborn.worker.graceful.shutdown.enabled': 'true',
        'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval': '50ms',
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync': 'true',
      };
      const w1 = await cluster.startWorker({
        id: 'worker-fault-1',
        prefix: 'worker',
        storageDir,
        recoveryDir,
        extraProps: recoveryProps,
      });

      const appId = 'oracle-fault';
      const durableKey = `${appId}-40`;
      const rstPushKey = `${appId}-41`;
      const raceKey = `${appId}-42`;
      const tornKey = `${appId}-43`;

      for (const sid of [40, 41, 42, 43]) {
        assertStatus(
          (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: sid, primaryLocations: [makePartitionLocation(w1)] })).status,
          STATUS_CODE.SUCCESS,
          `ReserveSlots(fault shuffle ${sid})`,
        );
      }

      const durableBatch = buildBatch(0, 0, 0, deterministicPayload('fault-durable', 8192));
      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey: durableKey, partitionUniqueId: '0-0', body: durableBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(durable)');
      }
      assertStatus(
        (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 40, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(durable)',
      );

      await new Promise<void>((resolveRst, rejectRst) => {
        const sock = netConnect({ host: '127.0.0.1', port: w1.ports.push });
        sock.setNoDelay(true);
        sock.once('error', () => resolveRst());
        sock.once('connect', () => {
          const partial = encodePushDataFrame({
            requestId: nextRequestId(),
            shuffleKey: rstPushKey,
            partitionUniqueId: '0-0',
            body: buildBatch(0, 0, 0, deterministicPayload('rst-partial', 4096)),
          });
          sock.write(partial.subarray(0, 40), () => {
            sock.resetAndDestroy();
            resolveRst();
          });
        });
        setTimeout(() => {
          sock.destroy();
          rejectRst(new Error('Timed out during mid-flight PushData RST probe'));
        }, 3000).unref();
      });

      const cleanAfterRst = buildBatch(0, 0, 1, deterministicPayload('after-rst', 4096));
      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey: rstPushKey, partitionUniqueId: '0-0', body: cleanAfterRst }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(after push RST)');
      }
      assertStatus(
        (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 41, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(after push RST)',
      );
      {
        using fc = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey: rstPushKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(after push RST) failed');
        assertBytesEqual(cleanAfterRst, await readAllChunks(fc, opened, ctx.timeoutMs), 'after push RST fetched bytes');
      }

      {
        const rstFetch = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(rstFetch, { shuffleKey: durableKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(pre-fetch RST) failed');
        rstFetch.write(encodeChunkFetchRequestFrame({ streamId: opened.streamId, chunkIndex: 0 }));
        if ('resetAndDestroy' in rstFetch.socket && typeof rstFetch.socket.resetAndDestroy === 'function') {
          rstFetch.socket.resetAndDestroy();
        } else {
          rstFetch.close();
        }
      }
      {
        using fc = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey: durableKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(after fetch RST) failed');
        assertBytesEqual(durableBatch, await readAllChunks(fc, opened, ctx.timeoutMs), 'durable partition after fetch RST');
      }

      const raceBatches = Array.from({ length: 6 }, (_, i) =>
        buildBatch(0, 0, i, deterministicPayload(`race-${i}`, 4096)),
      );
      let raceCommitted = false;
      {
        using racePc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        const pushPromises = raceBatches.map(body =>
          pushData(racePc, { shuffleKey: raceKey, partitionUniqueId: '0-0', body }, Math.min(ctx.timeoutMs, 8000)),
        );
        const commitPromise = commitFiles(
          w1.ports.rpc,
          { applicationId: appId, shuffleId: 42, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
          { timeoutMs: Math.min(ctx.timeoutMs, 8000) },
        );
        const [commitRes, ...pushResults] = await Promise.all([commitPromise, ...pushPromises]);
        assert(
          commitRes.status === STATUS_CODE.SUCCESS || commitRes.status === STATUS_CODE.PARTIAL_SUCCESS,
          `Concurrent CommitFiles race returned unexpected status ${commitRes.status}`,
        );
        raceCommitted = commitRes.committedPrimaryIds.includes('0-0');
        for (const res of pushResults) {
          assert(
            res.status === STATUS_CODE.SUCCESS
              || res.status === STATUS_CODE.MAP_ENDED
              || res.status === STATUS_CODE.HARD_SPLIT
              || res.status === STATUS_CODE.PUSH_DATA_FAIL_PARTITION_NOT_FOUND,
            `Concurrent PushData during CommitFiles race returned unexpected status ${res.status}`,
          );
        }
      }
      if (raceCommitted) {
        using fc = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey: raceKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(raced partition) failed');
        const raceFetched = await readAllChunks(fc, opened, ctx.timeoutMs);
        const parsed = parseBatches(raceFetched);
        assert(
          parsed.every(b => b.mapId === 0 && b.payload.length === 4096),
          `Raced partition contained corrupted batch headers (count=${parsed.length})`,
        );
      }

      if (ctx.subjectKind === 'jvm') await delay(250);

      const tornPc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
      try {
        const tornBatch = buildBatch(0, 0, 0, deterministicPayload('torn-uncommitted', 16384));
        assertStatus((await pushData(tornPc, { shuffleKey: tornKey, partitionUniqueId: '0-0', body: tornBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(torn uncommitted)');
        const inflight = pushData(
          tornPc,
          { shuffleKey: tornKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 1, deterministicPayload('torn-inflight', 16384)) },
          2000,
        ).catch(() => null);
        sendSignal(w1, 'SIGKILL');
        await inflight;
      } finally {
        tornPc.close();
      }
      const killed = await waitForExitOrTimeout(w1.child, 5000);
      assert(killed && w1.exit?.signal === 'SIGKILL', 'Worker did not terminate on SIGKILL during active write');

      ctx.masters.reset();
      const w2 = await cluster.startWorker({
        id: 'worker-fault-2',
        prefix: 'worker',
        storageDir,
        recoveryDir,
        ports: w1.ports,
        extraProps: recoveryProps,
      });
      {
        using fc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const okOpen = requireOpenStream(await openStream(fc, { shuffleKey: durableKey, fileName: '0-0-0' }, ctx.timeoutMs), 'Committed partition lost after fault SIGKILL');
        assertBytesEqual(durableBatch, await readAllChunks(fc, okOpen, ctx.timeoutMs), 'durable partition after fault SIGKILL');
        assert(!(await openStream(fc, { shuffleKey: tornKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, 'Uncommitted torn partition must be rejected after SIGKILL recovery');
      }
      assertNoMasterValidationErrors(ctx);
      return 'mid-flight push/fetch TCP RST, concurrent PushData/CommitFiles race, and SIGKILL during active writes recovery verified';
    },
  },
];
