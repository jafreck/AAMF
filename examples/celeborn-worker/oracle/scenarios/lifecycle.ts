import { mkdir } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { applicationLost, requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { httpRequest, nextRequestId, openSession, parseWorkerApi } from '../client/session.ts';
import { createShuffleClient, verifyStandardShuffleReads, writeStandardShuffle } from '../client/shuffle-client.ts';
import {
  assertNoDataWhileBlocked,
  commitFiles,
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
  assertExactMapRecords,
  assertStatus,
  delay,
  listFilesRecursive,
  requireOpenStream,
  waitFor,
} from '../harness/assert.ts';
import {
  type LiveMasterNode,
  assertProcessAlive,
  createClusterHarness,
  makePartitionLocation,
  matchWorkerEntry,
  sendSignal,
  stopProcessGroup,
  waitForExitOrTimeout,
} from '../harness/cluster.ts';
import { allocateFreePorts, releasePorts } from '../harness/listeners.ts';
import { buildBatch, buildMapRecord, deterministicPayload, parseBatches } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK, encodeChunkFetchRequestFrame, encodePushDataFrame } from '../wire/frame.ts';
import { matchesShufflePath, withRecoveryWorkspace } from './storage-helpers.ts';
import type { Scenario } from './types.ts';

async function findActiveLeader(candidates: readonly LiveMasterNode[]): Promise<LiveMasterNode | null> {
  for (const master of candidates) {
    if (master.exited) continue;
    try {
      const info = await master.getGroupInfo();
      const leaderId = info.leader?.id;
      if (!leaderId) continue;
      const leader = candidates.find(m => !m.exited && m.nodeId === leaderId);
      if (leader) return leader;
    } catch {
      continue;
    }
  }
  return null;
}

export const LIFECYCLE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'crash-recovery-durability',
    suite: 'core',
    dualClient: true,
    tags: ['lifecycle', 'recovery', 'fault'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();

      await withRecoveryWorkspace(cluster, 'crash', {}, async ({ storageDir, recoveryDir, fixedPorts, recoveryProps }) => {
        const w1 = await cluster.startWorker({
          id: 'worker-before-crash',
          prefix: 'worker',
          master,
          storageDir,
          recoveryDir,
          ports: fixedPorts,
          extraProps: recoveryProps,
        });

        await using client = await createShuffleClient(ctx, { masters: master, codec: 'LZ4' });
        const written = await writeStandardShuffle(client, {
          shuffleId: 1,
          tagPrefix: 'crash-durable',
          repeatPerPush: 256,
        });
        await waitFor(
          async () => (await listFilesRecursive(recoveryDir)).length > 0,
          { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 50, description: 'recovery metadata under recoverPath' },
        );
        await delay(150);

        sendSignal(w1, 'SIGKILL');
        const exited = await waitForExitOrTimeout(w1.child, 5000);
        assert(exited && w1.exit?.signal === 'SIGKILL', 'Worker did not terminate with SIGKILL');

        const storageFiles = await listFilesRecursive(storageDir);
        assert(
          !storageFiles.some(file => file.endsWith('.redb') || file.includes('recovery')),
          `Recovery metadata must not be stored inside celeborn.worker.storage.dirs: ${storageFiles.join(', ')}`,
        );

        await cluster.startWorker({
          id: 'worker-after-crash',
          prefix: 'worker',
          master,
          storageDir,
          recoveryDir,
          ports: fixedPorts,
          extraProps: recoveryProps,
        });

        await verifyStandardShuffleReads(client, written, { checkSubRange: true });
        await client.cleanupShuffle(written.shuffleId);
      });

      return `[${ctx.clientKind}] SIGKILL crash recovery preserved committed partitions and sub-range reads across worker restart`;
    },
  },
  {
    id: 'crash-recovery-uncommitted-and-expired',
    suite: 'core',
    tags: ['lifecycle', 'recovery', 'fault', 'sort', 'map'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();

      await withRecoveryWorkspace(
        cluster,
        'crash-edge',
        { 'celeborn.shuffle.chunk.size': '16k' },
        async ({ storageDir, recoveryDir, fixedPorts, recoveryProps }) => {
          const w1 = await cluster.startWorker({
            id: 'worker-before-crash',
            prefix: 'worker',
            master,
            storageDir,
            recoveryDir,
            ports: fixedPorts,
            extraProps: recoveryProps,
          });

          const appId = 'oracle-crash';
          const committedKey = `${appId}-1`;
          const uncommittedKey = `${appId}-2`;
          const expiredKey = `${appId}-4`;
          const sortKey = `${appId}-5`;
          const mapKey = `${appId}-6`;

          for (const sid of [1, 2, 4, 5, 6]) {
            assertStatus(
              (
                await requestSlots(
                  master.ports.rpc,
                  { applicationId: appId, shuffleId: sid, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
                  { timeoutMs: ctx.timeoutMs },
                )
              ).status,
              STATUS_CODE.SUCCESS,
              `Master RequestSlots(crash shuffle ${sid})`,
            );
          }

          assertStatus(
            (
              await reserveSlots(w1.ports.rpc, {
                applicationId: appId,
                shuffleId: 1,
                primaryLocations: [makePartitionLocation(w1, { id: 0 })],
                replicaLocations: [makePartitionLocation(w1, { id: 0, mode: 1 })],
                rangeReadFilter: true,
              })
            ).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(committed primary + replica)',
          );
          assertStatus(
            (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 2, primaryLocations: [makePartitionLocation(w1)] })).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(uncommitted)',
          );
          assertStatus(
            (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryLocations: [makePartitionLocation(w1)] })).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(expired before crash)',
          );
          assertStatus(
            (
              await reserveSlots(w1.ports.rpc, {
                applicationId: appId,
                shuffleId: 5,
                primaryLocations: [makePartitionLocation(w1, { id: 0 })],
                replicaLocations: [makePartitionLocation(w1, { id: 0, mode: 1 })],
                partitionType: PARTITION_TYPE.REDUCE,
                rangeReadFilter: true,
              })
            ).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(pre-sorted reduce primary + replica)',
          );
          assertStatus(
            (
              await reserveSlots(w1.ports.rpc, {
                applicationId: appId,
                shuffleId: 6,
                primaryLocations: [makePartitionLocation(w1, { id: 0 })],
                partitionType: PARTITION_TYPE.MAP,
                isSegmentGranularityVisible: true,
              })
            ).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots(crash map)',
          );

          const committedBatch = buildBatch(0, 0, 0, deterministicPayload('durable-primary', 6144));
          const replicaBatch = buildBatch(0, 0, 0, deterministicPayload('durable-replica', 4096));
          const uncommittedBatch = buildBatch(0, 0, 0, deterministicPayload('ephemeral-uncommitted', 4096));
          const expiredBatch = buildBatch(0, 0, 0, deterministicPayload('expired-before-crash', 2048));
          const m2 = deterministicPayload('crash-sort-m2', 18432);
          const m0 = deterministicPayload('crash-sort-m0', 18432);
          const m1 = deterministicPayload('crash-sort-m1', 18432);
          const mapSub0 = Buffer.concat([Buffer.from([1]), deterministicPayload('crash-map-sub0', 2047)]);
          const mapSub1 = Buffer.concat([Buffer.from([1]), deterministicPayload('crash-map-sub1', 2047)]);

          {
            using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
            assertStatus((await pushData(pc, { shuffleKey: committedKey, partitionUniqueId: '0-0', body: committedBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(committed)');
            assertStatus((await pushData(pc, { shuffleKey: uncommittedKey, partitionUniqueId: '0-0', body: uncommittedBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(uncommitted)');
            assertStatus((await pushData(pc, { shuffleKey: expiredKey, partitionUniqueId: '0-0', body: expiredBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(expired before crash)');
            for (const batch of [buildBatch(2, 0, 0, m2), buildBatch(0, 0, 0, m0), buildBatch(1, 0, 0, m1)]) {
              assertStatus((await pushData(pc, { shuffleKey: sortKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(pre-sorted reduce)');
            }
            await mapPartitionHandshake(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, ctx.timeoutMs);
            await mapPartitionRegionStart(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, ctx.timeoutMs);
            await mapPartitionSegmentStart(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 0, segmentId: 0 }, ctx.timeoutMs);
            assertStatus((await pushData(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, mapSub0) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(crash map sub0)');
            await mapPartitionSegmentStart(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0, subPartitionId: 1, segmentId: 0 }, ctx.timeoutMs);
            assertStatus((await pushData(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, mapSub1) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(crash map sub1)');
            await mapPartitionRegionFinish(pc, { shuffleKey: mapKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
          }
          {
            using rc = await openSession(w1.ports.replicate, { timeoutMs: ctx.timeoutMs });
            assertStatus((await pushData(rc, { mode: 1, shuffleKey: committedKey, partitionUniqueId: '0-0', body: replicaBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(replica before crash)');
            for (const batch of [buildBatch(2, 0, 0, m2), buildBatch(0, 0, 0, m0), buildBatch(1, 0, 0, m1)]) {
              assertStatus((await pushData(rc, { mode: 1, shuffleKey: sortKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(pre-sorted reduce replica)');
            }
          }

          assertStatus(
            (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 1, primaryIds: ['0-0'], replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
            STATUS_CODE.SUCCESS,
            'CommitFiles(primary + replica before SIGKILL)',
          );
          assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(expiring before SIGKILL)');
          assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 5, primaryIds: ['0-0'], replicaIds: ['0-0'], mapAttempts: [0, 0, 0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(reduce sort primary + replica before SIGKILL)');
          assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 6, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(crash map before SIGKILL)');

          assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId: 4 }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'Master UnregisterShuffle(expired before SIGKILL)');
          await waitFor(
            async () => {
              using fcCheck = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
              const closed = !(await openStream(fcCheck, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok;
              if (!closed) return false;
              const diskFiles = await listFilesRecursive(storageDir);
              return diskFiles.every(file => !file.includes(`${appId}/4/`) && !file.includes(`${appId}\\4\\`));
            },
            {
              timeoutMs: Math.min(ctx.timeoutMs, 15000),
              intervalMs: 150,
              description: `Expiring shuffle ${expiredKey} cleanup before SIGKILL`,
              checkAlive: () => {
                assertProcessAlive(master);
                assertProcessAlive(w1);
              },
            },
          );
          await waitFor(
            async () => (await listFilesRecursive(recoveryDir)).length > 0,
            { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 50, description: 'recovery metadata under recoverPath' },
          );
          await delay(500);

          const tornPc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
          try {
            const inflight = pushData(
              tornPc,
              { shuffleKey: uncommittedKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 1, deterministicPayload('torn-inflight', 16384)) },
              2000,
            ).catch(() => null);
            sendSignal(w1, 'SIGKILL');
            await inflight;
          } finally {
            tornPc.close();
          }
          const exited = await waitForExitOrTimeout(w1.child, 5000);
          assert(exited && w1.exit?.signal === 'SIGKILL', 'Worker did not terminate with SIGKILL');

          const w2 = await cluster.startWorker({
            id: 'worker-after-crash',
            prefix: 'worker',
            master,
            storageDir,
            recoveryDir,
            ports: fixedPorts,
            extraProps: recoveryProps,
          });

          {
            using fc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
            const repOpen = requireOpenStream(
              await openStream(fc, { shuffleKey: committedKey, fileName: '0-0-1' }, ctx.timeoutMs),
              'Committed replica partition 0-0-1 lost after SIGKILL + restart',
            );
            assertBytesEqual(replicaBatch, await readAllChunks(fc, repOpen, ctx.timeoutMs), 'recovered committed replica partition');
            assert(!(await openStream(fc, { shuffleKey: uncommittedKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, 'Uncommitted partition must be rejected after crash recovery');
            assert(!(await openStream(fc, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, `Expired shuffle ${expiredKey} resurrected from recovery DB after SIGKILL + restart`);

            const postKillMapOpen = requireOpenStream(
              await openStream(fc, { shuffleKey: mapKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 4 }, ctx.timeoutMs),
              'Post-SIGKILL MapPartition OpenStream failed',
            );
            await assertNoDataWhileBlocked(fc, 250, 'Post-SIGKILL map stream sent segment data before NotifyRequiredSegment');
            sendNotifyRequiredSegment(fc, { streamId: postKillMapOpen.streamId, subPartitionId: 1, requiredSegmentId: 0 });
            const { bySub } = await drainSubPartitionStream(fc, postKillMapOpen.streamId, [1], ctx.timeoutMs);
            assertExactMapRecords(
              bySub.get(1) ?? Buffer.alloc(0),
              [{ partitionId: 1, attemptId: 0, batchId: 1, payload: mapSub1 }],
              'post-SIGKILL map stream subpartition 1',
            );

            for (const [label, fileName] of [
              ['post-SIGKILL pre-sorted primary', '0-0-0'],
              ['post-SIGKILL pre-sorted replica', '0-0-1'],
            ] as const) {
              const postKillSub = requireOpenStream(
                await openStream(fc, { shuffleKey: sortKey, fileName, startIndex: 1, endIndex: 2 }, ctx.timeoutMs),
                `${label} OpenStream([1,2)) failed`,
              );
              const subBatches = parseBatches(await readAllChunks(fc, postKillSub, ctx.timeoutMs));
              assert(subBatches.length === 1 && subBatches[0].mapId === 1, `${label} [1,2) mismatch`);
              assertBytesEqual(m1, subBatches[0].payload, `${label} map 1 payload`);

              const postKillFull = requireOpenStream(
                await openStream(fc, { shuffleKey: sortKey, fileName, startIndex: 0, endIndex: 3 }, ctx.timeoutMs),
                `${label} OpenStream([0,3)) failed`,
              );
              const fullBatches = parseBatches(await readAllChunks(fc, postKillFull, ctx.timeoutMs));
              assert(
                JSON.stringify(fullBatches.map(b => b.mapId)) === JSON.stringify([0, 1, 2]),
                `${label} [0,3) expected mapIds [0,1,2], got [${fullBatches.map(b => b.mapId).join(',')}]`,
              );
              assertBytesEqual(Buffer.concat([m0, m1, m2]), Buffer.concat(fullBatches.map(b => b.payload)), `${label} [0,3) payloads`);
            }
          }

          const exitResp = parseWorkerApi(
            await httpRequest(
              w2.ports.http,
              { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'GRACEFUL' }), contentType: 'application/json' },
              ctx.timeoutMs,
            ),
            'POST /api/v1/workers/exit',
            'POST /api/v1/workers/exit GRACEFUL (pre-sorted recovery)',
          );
          assert(exitResp.success, 'POST /api/v1/workers/exit GRACEFUL returned success=false');
          assert(await waitForExitOrTimeout(w2.child, Math.min(ctx.timeoutMs, 20000)), 'Worker did not exit on graceful restart');
          assert(w2.exit?.code === 0, `Graceful restart exited with code=${w2.exit?.code}; expected 0`);

          const w3 = await cluster.startWorker({
            id: 'worker-after-graceful',
            prefix: 'worker',
            master,
            storageDir,
            recoveryDir,
            ports: fixedPorts,
            extraProps: recoveryProps,
          });

          {
            using fc3 = await openSession(w3.ports.fetch, { timeoutMs: ctx.timeoutMs });
            for (const [label, fileName] of [
              ['post-graceful pre-sorted primary', '0-0-0'],
              ['post-graceful pre-sorted replica', '0-0-1'],
            ] as const) {
              const postSubOpen = requireOpenStream(
                await openStream(fc3, { shuffleKey: sortKey, fileName, startIndex: 1, endIndex: 2 }, ctx.timeoutMs),
                `Post-restart OpenStream(${label} [1,2)) failed`,
              );
              const postSub = parseBatches(await readAllChunks(fc3, postSubOpen, ctx.timeoutMs));
              assert(postSub.length === 1 && postSub[0].mapId === 1, `${label} [1,2) mismatch`);
              assertBytesEqual(m1, postSub[0].payload, `${label} map 1 payload`);

              const postFullOpen = requireOpenStream(
                await openStream(fc3, { shuffleKey: sortKey, fileName, startIndex: 0, endIndex: 3 }, ctx.timeoutMs),
                `Post-restart OpenStream(${label} [0,3)) failed`,
              );
              const postFull = parseBatches(await readAllChunks(fc3, postFullOpen, ctx.timeoutMs));
              assert(
                JSON.stringify(postFull.map(b => b.mapId)) === JSON.stringify([0, 1, 2]),
                `${label} [0,3) expected mapIds [0,1,2], got [${postFull.map(b => b.mapId).join(',')}]`,
              );
              assertBytesEqual(Buffer.concat([m0, m1, m2]), Buffer.concat(postFull.map(b => b.payload)), `${label} [0,3) payloads`);
            }
          }
        },
      );

      return 'SIGKILL during active write preserved primary+replica reduce & MapPartition, rejected uncommitted/expired shuffles, and graceful restart preserved pre-sorted primary+replica reduce partitions ([1,2) & [0,3))';
    },
  },
  {
    id: 'ha-master-failover-and-expiry',
    suite: 'core',
    dualClient: true,
    tags: ['lifecycle', 'ha', 'expiry'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const masters = await cluster.startHaMasterCluster();
      const leader1 = await findActiveLeader(masters);
      assert(leader1 !== null, 'Ratis HA Master cluster has no elected leader');

      const fastRpcProps = {
        'celeborn.rpc.askTimeout': '2s',
        'celeborn.rpc.lookupTimeout': '2s',
        'celeborn.masterClient.rpc.askTimeout': '2s',
      };
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        masters,
        extraProps: { 'celeborn.worker.heartbeat.timeout': '2000', ...fastRpcProps },
      });

      await using client = await createShuffleClient(ctx, {
        masters,
        codec: 'LZ4',
        extraProps: fastRpcProps,
      });
      const written = await writeStandardShuffle(client, {
        shuffleId: 8,
        tagPrefix: 'ha',
      });
      const shuffleKey = `${client.appId}-${written.shuffleId}`;

      await stopProcessGroup(leader1.child);
      const survivors = masters.filter(m => m !== leader1);

      let leader2: LiveMasterNode | null = null;
      await waitFor(
        async () => {
          leader2 = await findActiveLeader(survivors);
          return leader2 !== null;
        },
        {
          timeoutMs: Math.max(ctx.timeoutMs, 30000),
          intervalMs: 200,
          description: 'Ratis HA Master cluster electing a new leader after killing primary leader',
          checkAlive: () => {
            assertProcessAlive(worker);
            for (const m of survivors) assertProcessAlive(m);
          },
        },
      );
      assert(leader2 !== null, 'No surviving Ratis HA Master became leader');
      const activeLeader: LiveMasterNode = leader2;

      const checkAlive = () => {
        assertProcessAlive(activeLeader);
        assertProcessAlive(worker);
      };
      let firstHbOnNewLeader = 0;
      await waitFor(
        async () => {
          const entry = (await activeLeader.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
          if (!entry) return false;
          if (firstHbOnNewLeader === 0) {
            firstHbOnNewLeader = entry.lastHeartbeatTimestamp ?? 0;
            return false;
          }
          return (entry.lastHeartbeatTimestamp ?? 0) > firstHbOnNewLeader;
        },
        {
          timeoutMs: Math.max(ctx.timeoutMs, 25000),
          intervalMs: 200,
          description: `worker heartbeating to new HA leader (node ${activeLeader.nodeId})`,
          checkAlive,
        },
      );

      await verifyStandardShuffleReads(client, written, { checkSubRange: true });
      await client.cleanupShuffle(written.shuffleId);
      await waitFor(
        async () => !(await listFilesRecursive(worker.storage)).some(f => matchesShufflePath(f, client.appId, written.shuffleId)),
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: `On-disk file deletion for expired shuffle ${shuffleKey}`, checkAlive },
      );

      const postFailoverWritten = await writeStandardShuffle(client, {
        shuffleId: 9,
        tagPrefix: 'ha-post-failover',
      });
      const postFailoverKey = `${client.appId}-${postFailoverWritten.shuffleId}`;
      await verifyStandardShuffleReads(client, postFailoverWritten, { checkSubRange: true });
      await client.cleanupShuffle(postFailoverWritten.shuffleId);
      await waitFor(
        async () => !(await listFilesRecursive(worker.storage)).some(f => matchesShufflePath(f, client.appId, postFailoverWritten.shuffleId)),
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: `On-disk file deletion for post-failover shuffle ${postFailoverKey}`, checkAlive },
      );
      return `[${ctx.clientKind}] 3-node Ratis HA failover (node ${leader1.nodeId}->node ${activeLeader.nodeId}), post-failover heartbeat, read, new shuffle write/read, and disk cleanup verified`;
    },
  },
  {
    id: 'graceful-drain-active-slot',
    suite: 'core',
    tags: ['lifecycle', 'graceful'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const baseDir = await cluster.ensureWorkDir();
      const storageDir = join(baseDir, 'drain-storage');
      const recoveryDir = join(baseDir, 'drain-recovery');
      await mkdir(storageDir, { recursive: true });
      await mkdir(recoveryDir, { recursive: true });
      const drainProps = {
        'celeborn.worker.graceful.shutdown.enabled': 'true',
        'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
        'celeborn.worker.graceful.shutdown.checkSlotsFinished.interval': '100ms',
        'celeborn.worker.graceful.shutdown.checkSlotsFinished.timeout': '15s',
        'celeborn.worker.graceful.shutdown.timeout': '20s',
        'celeborn.worker.heartbeat.timeout': '2000',
      };
      const [rpc, push, fetchPort, replicate, http] = await allocateFreePorts(5);
      const fixedPorts = { rpc, push, fetch: fetchPort, replicate, http };

      try {
        const worker = await cluster.startWorker({
          id: 'worker',
          prefix: 'worker',
          master,
          storageDir,
          recoveryDir,
          ports: fixedPorts,
          extraProps: drainProps,
        });

        const appId = 'oracle-drain';
        const shuffleId = 9;
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await requestSlots(
              master.ports.rpc,
              { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
              { timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'Master RequestSlots(pre-drain)',
        );
        assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(pre-drain)');
        const preDrainBatch = buildBatch(0, 0, 0, deterministicPayload('drain', 1024));
        {
          using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: preDrainBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(pre-drain)');
        }

        const exitResp = parseWorkerApi(
          await httpRequest(
            worker.ports.http,
            { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'GRACEFUL' }), contentType: 'application/json' },
            ctx.timeoutMs,
          ),
          'POST /api/v1/workers/exit',
          'POST /api/v1/workers/exit GRACEFUL',
        );
        assert(exitResp.success, 'POST /api/v1/workers/exit expected success=true');

        await waitFor(
          async () => {
            const info = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), 'GET /api/v1/workers');
            const mInfo = await master.getWorkers();
            const reported = Boolean(
              mInfo.shutdownWorkers?.some(item => matchWorkerEntry(item, worker)) ||
                mInfo.excludedWorkers?.some(item => matchWorkerEntry(item, worker)),
            );
            return info.isShutdown && reported;
          },
          {
            timeoutMs: Math.min(ctx.timeoutMs, 15000),
            intervalMs: 150,
            description: 'Master recording draining worker in shutdownWorkers/excludedWorkers',
            checkAlive: () => {
              assertProcessAlive(master);
              assertProcessAlive(worker);
            },
          },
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
        assert(await waitForExitOrTimeout(worker.child, Math.min(ctx.timeoutMs, 20000)), 'Worker did not exit after active slots drained');
        assert(worker.exit?.code === 0, `Worker drain exited with code ${worker.exit?.code} signal=${worker.exit?.signal}; expected 0`);

        const restarted = await cluster.startWorker({
          id: 'worker-after-drain',
          prefix: 'worker',
          master,
          storageDir,
          recoveryDir,
          ports: fixedPorts,
          extraProps: drainProps,
        });
        {
          using fc = await openSession(restarted.ports.fetch, { timeoutMs: ctx.timeoutMs });
          const opened = requireOpenStream(
            await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'Committed partition not fetchable after graceful drain restart',
          );
          assertBytesEqual(preDrainBatch, await readAllChunks(fc, opened, ctx.timeoutMs), 'post-drain restarted partition');
        }
      } finally {
        await cluster.cleanup();
        releasePorts([rpc, push, fetchPort, replicate, http]);
      }

      return 'graceful drain (Master shutdownWorkers/excludedWorkers, WORKER_SHUTDOWN, HARD_SPLIT, in-flight commit, exit 0) and restart recovery verified';
    },
  },
  {
    id: 'worker-events-decommission-recommission',
    suite: 'core',
    tags: ['lifecycle', 'events', 'cli'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const fastHb = {
        'celeborn.worker.heartbeat.timeout': '2000',
        'celeborn.worker.decommission.checkInterval': '100ms',
        'celeborn.worker.decommission.forceExitTimeout': '15s',
      };
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        master,
        cliArgs: ({ confPath, ports }) => ['-h', '127.0.0.1', '-p', String(ports.rpc), '--properties-file', confPath],
        extraProps: fastHb,
      });
      const checkAlive = () => {
        assertProcessAlive(master);
        assertProcessAlive(worker);
      };

      const appId = 'oracle-decommission';
      const shuffleId = 18;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus(
        (await requestSlots(master.ports.rpc, { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK }, { timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(before decommission)',
      );
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(before decommission)');
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('decomm', 1024)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(before decommission)');
      }

      await master.sendWorkerEvent('DECOMMISSIONTHENIDLE', [worker]);
      await waitFor(
        async () => {
          const mInfo = await master.getWorkers();
          const wInfo = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), 'GET /api/v1/workers');
          return Boolean(mInfo.decommissioningWorkers?.some(item => matchWorkerEntry(item, worker)) && wInfo.isDecommissioning && wInfo.isShutdown);
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'Master DECOMMISSIONTHENIDLE -> REPORT_WORKER_DECOMMISSION', checkAlive },
      );

      const legacyDecomm = await httpRequest(worker.ports.http, { path: '/isDecommissioning' }, ctx.timeoutMs);
      assert(legacyDecomm.status === 200 && legacyDecomm.body.toLowerCase().includes('true'), `Expected /isDecommissioning true, got ${legacyDecomm.body}`);

      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: 19, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.WORKER_SHUTDOWN,
        'ReserveSlots during DECOMMISSION_THEN_IDLE',
      );
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(during decommission)');
      assertStatus((await applicationLost(master.ports.rpc, { appId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'Master ApplicationLost(decommission)');

      await waitFor(
        async () => {
          const wInfo = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), 'GET /api/v1/workers');
          return (wInfo.workerState ?? '').toLowerCase() === 'idle';
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'workerState=Idle after shuffle expired', checkAlive },
      );

      await master.sendWorkerEvent('RECOMMISSION', [worker]);
      await waitFor(
        async () => {
          const wInfo = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), 'GET /api/v1/workers');
          const mEntry = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
          return Boolean(!wInfo.isShutdown && !wInfo.isDecommissioning && mEntry && (mEntry.workerState ?? '').toLowerCase() === 'normal');
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'Master RECOMMISSION -> worker Normal', checkAlive },
      );

      const exitApp = 'oracle-decomm-exit';
      const exitShuffleId = 23;
      const exitShuffleKey = `${exitApp}-${exitShuffleId}`;
      assertStatus(
        (await requestSlots(master.ports.rpc, { applicationId: exitApp, shuffleId: exitShuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK }, { timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots after RECOMMISSION',
      );
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: exitApp, shuffleId: exitShuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots after RECOMMISSION');
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey: exitShuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('decomm-exit', 1024)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(DECOMMISSION exit)');
      }
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: exitApp, shuffleId: exitShuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(DECOMMISSION exit)');

      await master.sendWorkerEvent('DECOMMISSION', [worker]);
      await waitFor(
        async () => {
          const mInfo = await master.getWorkers();
          const wInfo = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), 'GET /api/v1/workers');
          return Boolean(mInfo.decommissioningWorkers?.some(item => matchWorkerEntry(item, worker)) && wInfo.isDecommissioning && wInfo.isShutdown);
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'Master DECOMMISSION -> decommissioningWorkers and worker isShutdown', checkAlive },
      );
      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: exitApp, shuffleId: 24, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.WORKER_SHUTDOWN,
        'ReserveSlots during DECOMMISSION',
      );
      assertStatus((await applicationLost(master.ports.rpc, { appId: exitApp }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'Master ApplicationLost(DECOMMISSION exit)');
      assert(await waitForExitOrTimeout(worker.child, Math.min(ctx.timeoutMs, 20000)), 'Worker did not exit after DECOMMISSION shuffle expired');
      assert(worker.exit?.code === 0, `DECOMMISSION worker exited with code=${worker.exit?.code}; expected 0`);
      return 'CLI -h/-p flags, Master DECOMMISSIONTHENIDLE -> Idle -> RECOMMISSION -> Normal, and DECOMMISSION drain-then-exit verified';
    },
  },
  {
    id: 'lifecycle-heartbeat-reregister',
    suite: 'core',
    tags: ['lifecycle', 'heartbeat', 'http'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const [masterRpc, masterHttp] = await allocateFreePorts(2);
      const masterPorts = { rpc: masterRpc, http: masterHttp };
      const fastHb = {
        'celeborn.worker.heartbeat.timeout': '2000',
        'celeborn.rpc.askTimeout': '2s',
        'celeborn.rpc.lookupTimeout': '2s',
        'celeborn.masterClient.rpc.askTimeout': '2s',
      };

      try {
        const masterA = await cluster.startMaster({ ports: masterPorts });
        const worker = await cluster.startWorker({ id: 'worker-rereg', prefix: 'worker', master: masterA, extraProps: fastHb });
        const firstEntry = (await masterA.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
        const firstHb = firstEntry?.lastHeartbeatTimestamp ?? 0;
        assert(firstHb > 0, `Expected positive lastHeartbeatTimestamp, got ${firstHb}`);
        await waitFor(
          async () => {
            const current = (await masterA.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
            return Boolean(current && (current.lastHeartbeatTimestamp ?? 0) > firstHb);
          },
          {
            timeoutMs: Math.min(ctx.timeoutMs, 15000),
            intervalMs: 150,
            description: 'advancing HeartbeatFromWorker on Master A',
            checkAlive: () => {
              assertProcessAlive(masterA);
              assertProcessAlive(worker);
            },
          },
        );

        const badExit = await httpRequest(
          worker.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'INVALID_EXIT_TYPE' }), contentType: 'application/json' },
          ctx.timeoutMs,
        );
        const badSuccess =
          badExit.json !== null && typeof badExit.json === 'object' && 'success' in badExit.json
            ? Boolean((badExit.json as { success?: unknown }).success)
            : false;
        assert(badExit.status >= 400 || !badSuccess, `Expected invalid /api/v1/workers/exit type to fail, got status=${badExit.status} body=${badExit.body}`);
        assert(!worker.exited, 'Worker exited on invalid /api/v1/workers/exit type');

        await stopProcessGroup(masterA.child);
        const masterB = await cluster.startMaster({ ports: masterPorts });
        await waitFor(
          async () => {
            const info = await masterB.getWorkers();
            return info.workers.some(item => matchWorkerEntry(item, worker));
          },
          {
            timeoutMs: Math.max(ctx.timeoutMs, 25000),
            intervalMs: 200,
            description: 'Worker re-registering with fresh Master B after HeartbeatFromWorkerResponse(registered=false)',
            checkAlive: () => {
              assertProcessAlive(masterB);
              assertProcessAlive(worker);
            },
          },
        );
      } finally {
        await cluster.cleanup();
        releasePorts([masterRpc, masterHttp]);
      }

      return 'Master restart -> HeartbeatFromWorkerResponse(registered=false) re-registration and invalid exit type rejection verified';
    },
  },
  {
    id: 'lifecycle-exit-modes-and-worker-events',
    suite: 'core',
    tags: ['lifecycle', 'events', 'http'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const fastHb = {
        'celeborn.worker.heartbeat.timeout': '2000',
        'celeborn.worker.decommission.checkInterval': '100ms',
        'celeborn.worker.decommission.forceExitTimeout': '15s',
      };

      const wGraceful = await cluster.startWorker({ id: 'worker-ev-graceful', prefix: 'worker', master, extraProps: fastHb });
      await master.sendWorkerEvent('GRACEFUL', [wGraceful]);
      assert(await waitForExitOrTimeout(wGraceful.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on WorkerEventType.GRACEFUL');
      assert(wGraceful.exit?.code === 0, `WorkerEventType.GRACEFUL exited with code=${wGraceful.exit?.code}; expected 0`);

      const wImm = await cluster.startWorker({ id: 'worker-ev-imm', prefix: 'worker', master, extraProps: fastHb });
      await master.sendWorkerEvent('IMMEDIATELY', [wImm]);
      assert(await waitForExitOrTimeout(wImm.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on WorkerEventType.IMMEDIATELY');
      assert(wImm.exit?.code === 0, `WorkerEventType.IMMEDIATELY exited with code=${wImm.exit?.code}; expected 0`);
      await waitFor(
        async () => {
          const mInfo = await master.getWorkers();
          return Boolean(
            mInfo.lostWorkers?.some(item => matchWorkerEntry(item.worker, wImm)) &&
              !mInfo.workers.some(item => matchWorkerEntry(item, wImm)),
          );
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 10000),
          intervalMs: 150,
          description: 'Master recording WORKER_LOST on WorkerEventType.IMMEDIATELY',
          checkAlive: () => assertProcessAlive(master),
        },
      );

      const wHttpDecomm = await cluster.startWorker({ id: 'worker-http-decomm', prefix: 'worker', master, extraProps: fastHb });
      const decommResp = parseWorkerApi(
        await httpRequest(
          wHttpDecomm.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'DECOMMISSION' }), contentType: 'application/json' },
          ctx.timeoutMs,
        ),
        'POST /api/v1/workers/exit',
        'POST /api/v1/workers/exit DECOMMISSION',
      );
      assert(decommResp.success, 'POST /api/v1/workers/exit DECOMMISSION returned success=false');
      assert(await waitForExitOrTimeout(wHttpDecomm.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on HTTP DECOMMISSION');
      assert(wHttpDecomm.exit?.code === 0, `HTTP DECOMMISSION exited with code=${wHttpDecomm.exit?.code}; expected 0`);

      const wLegacyExit = await cluster.startWorker({ id: 'worker-legacy-exit', prefix: 'worker', master, extraProps: fastHb });
      const legacyExit = await httpRequest(
        wLegacyExit.ports.http,
        { method: 'POST', path: '/exit', body: 'type=IMMEDIATELY', contentType: 'application/x-www-form-urlencoded' },
        ctx.timeoutMs,
      );
      assert(legacyExit.status === 200, `Legacy POST /exit failed with ${legacyExit.status}: ${legacyExit.body}`);
      assert(await waitForExitOrTimeout(wLegacyExit.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on legacy POST /exit');
      assert(wLegacyExit.exit?.code === 0, `Legacy POST /exit exited with code=${wLegacyExit.exit?.code}; expected 0`);
      await waitFor(
        async () => {
          const mInfo = await master.getWorkers();
          return Boolean(
            mInfo.lostWorkers?.some(item => matchWorkerEntry(item.worker, wLegacyExit)) &&
              !mInfo.workers.some(item => matchWorkerEntry(item, wLegacyExit)),
          );
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 10000),
          intervalMs: 150,
          description: 'Master recording WORKER_LOST on legacy POST /exit IMMEDIATELY',
          checkAlive: () => assertProcessAlive(master),
        },
      );

      return 'Master WorkerEvent GRACEFUL/IMMEDIATELY (with WORKER_LOST), HTTP DECOMMISSION, and legacy POST /exit IMMEDIATELY verified';
    },
  },
  {
    id: 'fault-injection-tcp-rst',
    suite: 'core',
    tags: ['lifecycle', 'fault', 'transport'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const w1 = await cluster.startWorker({ id: 'worker-rst', prefix: 'worker' });
      const appId = 'oracle-fault-rst';
      const durableKey = `${appId}-40`;
      const rstPushKey = `${appId}-41`;

      for (const sid of [40, 41]) {
        assertStatus(
          (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: sid, primaryLocations: [makePartitionLocation(w1)] })).status,
          STATUS_CODE.SUCCESS,
          `ReserveSlots(rst shuffle ${sid})`,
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
      return 'mid-flight push and fetch TCP RST resilience verified';
    },
  },
  {
    id: 'fault-injection-commit-push-race',
    suite: 'core',
    tags: ['lifecycle', 'fault', 'reduce'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const w1 = await cluster.startWorker({ id: 'worker-race', prefix: 'worker' });
      const appId = 'oracle-fault-race';
      const raceKey = `${appId}-42`;

      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 42, primaryLocations: [makePartitionLocation(w1)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(race)',
      );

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
      return 'concurrent PushData/CommitFiles race integrity verified';
    },
  },
];
