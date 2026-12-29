import { applicationLost, requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { MismatchError, type TlsConnectionOptions, openSession } from '../client/session.ts';
import { createShuffleClient, verifyStandardShuffleReads, writeStandardShuffle } from '../client/shuffle-client.ts';
import {
  assertNoDataWhileBlocked,
  commitFiles,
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
import {
  assert,
  assertBytesEqual,
  assertExactMapRecords,
  assertStatus,
  listFilesRecursive,
  requireOpenStream,
  waitFor,
} from '../harness/assert.ts';
import {
  type WorkerNode,
  assertProcessAlive,
  createClusterHarness,
  matchWorkerEntry,
  stopProcessGroup,
} from '../harness/cluster.ts';
import { getSharedTlsFixtures, sslPropsFor } from '../harness/tls.ts';
import { buildBatch, buildMapRecord, decodeRoaringBitmap, deterministicPayload, parseBatches } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import type { DecodedRequestSlotsResponse, PbPartitionLocation } from '../wire/transport.ts';
import { verifyReplicaByteParity } from './storage-helpers.ts';
import type { Scenario } from './types.ts';

function partitionUniqueId(loc: PbPartitionLocation): string {
  return `${loc.id}-${loc.epoch}`;
}

function findMasterAllocatedLocations(resp: DecodedRequestSlotsResponse, worker: WorkerNode) {
  const primaries: PbPartitionLocation[] = [];
  const replicas: PbPartitionLocation[] = [];
  for (const resource of Object.values(resp.workerResource)) {
    for (const loc of resource.primaryPartitions) if (loc.rpcPort === worker.ports.rpc) primaries.push(loc);
    for (const loc of resource.replicaPartitions) if (loc.rpcPort === worker.ports.rpc) replicas.push(loc);
  }
  return { primaries, replicas };
}

export const INTEROP_SCENARIOS: readonly Scenario[] = [
  {
    id: 'master-slots-and-shuffle-expiry',
    suite: 'core',
    tags: ['master', 'expiry'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({
        kind: ctx.subjectKind,
        id: `${ctx.subjectKind}-worker`,
        master,
        extraProps: { 'celeborn.worker.heartbeat.timeout': '2000' },
      });

      const info0 = await master.getWorkers();
      const entry0 = info0.workers.find(item => matchWorkerEntry(item, worker));
      if (!entry0) throw new MismatchError('Master /api/v1/workers missing registered worker');
      const firstHb = entry0.lastHeartbeatTimestamp ?? 0;
      assert(firstHb > 0, `Expected positive lastHeartbeatTimestamp, got ${firstHb}`);

      const checkAlive = () => {
        assertProcessAlive(master);
        assertProcessAlive(worker);
      };
      await waitFor(
        async () => {
          const entry = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
          return Boolean(entry && (entry.lastHeartbeatTimestamp ?? 0) > firstHb);
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 150,
          description: 'advancing lastHeartbeatTimestamp on live JVM Master',
          checkAlive,
        },
      );

      const appId = 'live-req-slots';
      const shuffleId = 1;
      const shuffleKey = `${appId}-${shuffleId}`;
      const slotResp = await requestSlots(
        master.ports.rpc,
        { applicationId: appId, shuffleId, partitionIdList: [0, 1], shouldReplicate: false, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
        { timeoutMs: ctx.timeoutMs },
      );
      assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots');
      const { primaries } = findMasterAllocatedLocations(slotResp, worker);
      assert(primaries.length === 2, `Expected Master to allocate 2 primary slots on worker, got ${primaries.length}`);
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: primaries, rangeReadFilter: true })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(Master-allocated)');

      const m2 = deterministicPayload('live-m2', 8192);
      const m0 = deterministicPayload('live-m0', 8192);
      const m1 = deterministicPayload('live-m1', 8192);
      const bA = buildBatch(2, 0, 0, m2);
      const bB = buildBatch(0, 0, 0, m0);
      const bC = buildBatch(1, 0, 0, m1);
      const p0Id = partitionUniqueId(primaries[0]);
      const p1Id = partitionUniqueId(primaries[1]);
      const p1Batch = buildBatch(0, 0, 0, deterministicPayload('live-p1', 4096));

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: p0Id, body: bA }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(m2)');
        assertStatus((await pushMergedData(pc, { shuffleKey, partitionUniqueIds: [p0Id, p1Id], batchOffsets: [0, bB.length], body: Buffer.concat([bB, p1Batch]) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushMergedData');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: p0Id, body: bC }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(m1)');
      }

      const commit = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: [p0Id, p1Id], mapAttempts: [0, 0, 0], epoch: 1 });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles');
      const bitmap = commit.mapIdBitmap[p0Id];
      assert(bitmap && bitmap.length > 0, `CommitFiles missing mapIdBitmap[${p0Id}]`);
      const mapIds = decodeRoaringBitmap(bitmap);
      assert(mapIds.has(0) && mapIds.has(1) && mapIds.has(2), `Unexpected mapIdBitmap: [${[...mapIds].join(',')}]`);
      assert((await master.getShuffles()).includes(shuffleKey), `Master /api/v1/shuffles missing ${shuffleKey}`);

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: `${p0Id}-0` }, ctx.timeoutMs), 'OpenStream failed');
        assertBytesEqual(Buffer.concat([bA, bB, bC]), await readAllChunks(fc, opened, ctx.timeoutMs), 'Master-allocated partition');
        const subOpen = requireOpenStream(await openStream(fc, { shuffleKey, fileName: `${p0Id}-0`, startIndex: 1, endIndex: 2 }, ctx.timeoutMs), 'Sub-range OpenStream failed');
        const subBatches = parseBatches(await readAllChunks(fc, subOpen, ctx.timeoutMs));
        assert(subBatches.length === 1 && subBatches[0].mapId === 1 && subBatches[0].payload.equals(m1), 'Sub-range [1,2) mismatch');
      }

      assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'UnregisterShuffle');
      await waitFor(async () => !(await master.getShuffles()).includes(shuffleKey), {
        timeoutMs: Math.min(ctx.timeoutMs, 10000),
        intervalMs: 150,
        description: `Master removing ${shuffleKey} after UnregisterShuffle`,
        checkAlive,
      });

      const expiryApp = 'live-expiry-app';
      const expiryShuffleId = 2;
      const expiryKey = `${expiryApp}-${expiryShuffleId}`;
      const expSlotResp = await requestSlots(
        master.ports.rpc,
        { applicationId: expiryApp, shuffleId: expiryShuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
        { timeoutMs: ctx.timeoutMs },
      );
      assertStatus(expSlotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots(expiry)');
      const expPrimaries = findMasterAllocatedLocations(expSlotResp, worker).primaries;
      assert(expPrimaries.length === 1, `Expected 1 allocated slot for ${expiryKey}, got ${expPrimaries.length}`);
      const expPId = partitionUniqueId(expPrimaries[0]);
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: expiryApp, shuffleId: expiryShuffleId, primaryLocations: expPrimaries })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(expiry)');
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey: expiryKey, partitionUniqueId: expPId, body: buildBatch(0, 0, 0, deterministicPayload('expire', 4096)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(expiry)');
      }
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: expiryApp, shuffleId: expiryShuffleId, primaryIds: [expPId], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(expiry)');
      assert((await master.getShuffles()).includes(expiryKey), `Master missing active shuffle ${expiryKey}`);

      assertStatus((await applicationLost(master.ports.rpc, { appId: expiryApp }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'Master ApplicationLost');
      await waitFor(async () => !(await master.getShuffles()).includes(expiryKey), {
        timeoutMs: Math.min(ctx.timeoutMs, 10000),
        intervalMs: 150,
        description: `Master dropping ${expiryKey}`,
        checkAlive,
      });
      await waitFor(
        async () => {
          using fc = await openSession(worker.ports.fetch, { timeoutMs: 3000 });
          return !(await openStream(fc, { shuffleKey: expiryKey, fileName: `${expPId}-0` }, 3000)).ok;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: `Worker rejecting OpenStream for ${expiryKey}`, checkAlive },
      );
      await waitFor(
        async () => !(await listFilesRecursive(worker.storage)).some(file => file.includes(expiryKey)),
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 150, description: `Worker deleting files for ${expiryKey}`, checkAlive },
      );

      return 'Master heartbeat advancement, RequestSlots allocation, mapIdBitmap, UnregisterShuffle, and ApplicationLost disk & stream cleanup verified';
    },
  },
  {
    id: 'map-partition-master-interop',
    suite: 'core',
    tags: ['interop', 'map', 'master'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-map-live`, master });

      const appId = 'live-map-app';
      const shuffleId = 30;
      const shuffleKey = `${appId}-${shuffleId}`;
      const slotResp = await requestSlots(
        master.ports.rpc,
        { applicationId: appId, shuffleId, partitionIdList: [0], shouldReplicate: false, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
        { timeoutMs: ctx.timeoutMs },
      );
      assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots(live map)');
      const { primaries } = findMasterAllocatedLocations(slotResp, worker);
      assert(primaries.length === 1, `Expected 1 allocated slot for live map, got ${primaries.length}`);
      const pId = partitionUniqueId(primaries[0]);

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: primaries,
            partitionType: PARTITION_TYPE.MAP,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(live map)',
      );

      const sub0 = deterministicPayload('live-map-sub0', 2048);
      const sub1 = deterministicPayload('live-map-sub1', 2048);
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: pId, attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
        await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: pId, attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: buildMapRecord(0, 0, 0, sub0) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map PushData(sub0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: buildMapRecord(1, 0, 1, sub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'Map PushData(sub1)');
        await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: pId, attemptId: 0 }, ctx.timeoutMs);
      }

      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: [pId], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(live map)',
      );
      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: `${pId}-0`, startIndex: 1, endIndex: 1, initialCredit: 0 }, ctx.timeoutMs),
          'Live Map OpenStream failed',
        );
        const { backlogSeen } = await assertNoDataWhileBlocked(fc, 250, 'Live map stream sent data before credit was granted');
        const { data } = await drainCreditStream(fc, opened.streamId, ctx.timeoutMs, Math.max(4, backlogSeen));
        assertExactMapRecords(
          data,
          [{ partitionId: 1, attemptId: 0, batchId: 1, payload: sub1 }],
          'live map credit stream subpartition [1,1]',
        );
      }
      assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'UnregisterShuffle(live map)');
      return 'Live JVM Master + MapPartition (RequestSlots, ReserveSlots, credit-flow OpenStream, UnregisterShuffle) verified';
    },
  },
  {
    id: 'bidirectional-mixed-replication',
    suite: 'core',
    mixedOnly: true,
    dualClient: true,
    tags: ['interop', 'mixed', 'replication', 'tls'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const splitProps = {
        'celeborn.worker.shuffle.partitionSplit.min': '4k',
        'celeborn.worker.flusher.buffer.size': '4k',
      };
      const master = await cluster.startMaster();
      const jvmWorker = await cluster.startWorker({ kind: 'jvm', id: 'JVM Worker', master, extraProps: splitProps });
      const rustWorker = await cluster.startWorker({ kind: 'rust', id: 'Rust Worker', master, extraProps: splitProps });

      const fastFailoverProps = {
        'celeborn.client.fetch.maxRetriesForEachReplica': '1',
        'celeborn.fetch.io.maxRetries': '1',
        'celeborn.fetch.io.retryWait': '100ms',
      };
      await using plainClient = await createShuffleClient(ctx, {
        masters: master,
        codec: 'LZ4',
        replicate: true,
        splitThreshold: '16k',
        splitMode: 'HARD',
        extraProps: fastFailoverProps,
      });
      const plainWritten = await writeStandardShuffle(plainClient, {
        shuffleId: 100,
        tagPrefix: 'mixed-plain',
        rounds: 3,
        repeatPerPush: 512,
      });
      await verifyReplicaByteParity({
        workerA: jvmWorker,
        workerB: rustWorker,
        appId: plainClient.appId,
        shuffleId: plainWritten.shuffleId,
        timeoutMs: ctx.timeoutMs,
        requireBidirectional: true,
      });
      await verifyStandardShuffleReads(plainClient, plainWritten, { checkSubRange: true });
      await stopProcessGroup(jvmWorker.child);
      await verifyStandardShuffleReads(plainClient, plainWritten, { checkSubRange: true });
      await plainClient.cleanupShuffle(plainWritten.shuffleId);

      const tls = await getSharedTlsFixtures();
      const sslProps = sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3');
      const tlsMaster = await cluster.startMaster();
      const jvmTlsWorker = await cluster.startWorker({ kind: 'jvm', id: 'JVM TLS Worker', master: tlsMaster, extraProps: sslProps });
      const rustTlsWorker = await cluster.startWorker({ kind: 'rust', id: 'Rust TLS Worker', master: tlsMaster, extraProps: sslProps });
      const validTls: TlsConnectionOptions = {
        ca: tls.ca,
        cert: tls.clientCert,
        key: tls.clientKey,
        servername: 'localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        expectedFingerprintSha256: tls.serverFingerprint,
      };
      await using tlsClient = await createShuffleClient(ctx, {
        masters: tlsMaster,
        codec: 'LZ4',
        replicate: true,
        tls: validTls,
        sslProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['data', 'push', 'fetch', 'replicate']),
        extraProps: fastFailoverProps,
      });
      const tlsWritten = await writeStandardShuffle(tlsClient, {
        shuffleId: 104,
        tagPrefix: 'mixed-tls',
      });
      await verifyReplicaByteParity({
        workerA: jvmTlsWorker,
        workerB: rustTlsWorker,
        appId: tlsClient.appId,
        shuffleId: tlsWritten.shuffleId,
        timeoutMs: ctx.timeoutMs,
        tls: validTls,
        requireBidirectional: true,
      });
      await verifyStandardShuffleReads(tlsClient, tlsWritten, { checkSubRange: true });
      await stopProcessGroup(rustTlsWorker.child);
      await verifyStandardShuffleReads(tlsClient, tlsWritten, { checkSubRange: true });
      await tlsClient.cleanupShuffle(tlsWritten.shuffleId);

      return `[${ctx.clientKind}] Bidirectional mixed JVM<->Rust replication (plain + split + TLSv1.3, replica parity & primary-kill failover verified both directions) verified`;
    },
  },
];
