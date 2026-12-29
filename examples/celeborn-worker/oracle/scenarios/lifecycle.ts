import { mkdir } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { applicationLost, requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { HandleResponseSchema, WorkerInfoResponseSchema, parseApiJson } from '../client/openapi.ts';
import { httpRequest, nextRequestId, openSession } from '../client/session.ts';
import {
  commitFiles,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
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
import { buildBatch, deterministicPayload, parseBatches } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_MASK, encodeChunkFetchRequestFrame, encodePushDataFrame } from '../wire/frame.ts';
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
    tags: ['lifecycle', 'recovery', 'fault'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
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
      const [rpc, push, fetchPort, replicate, http] = await allocateFreePorts(5);
      const fixedPorts = { rpc, push, fetch: fetchPort, replicate, http };

      try {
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

        for (const sid of [1, 2, 4]) {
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

        const m2Payload = deterministicPayload('durable-m2', 6144);
        const m0Payload = deterministicPayload('durable-m0', 6144);
        const m1Payload = deterministicPayload('durable-m1', 6144);
        const committedBatches = [buildBatch(2, 0, 0, m2Payload), buildBatch(0, 0, 0, m0Payload), buildBatch(1, 0, 0, m1Payload)];
        const committedAll = Buffer.concat(committedBatches);
        const replicaBatch = buildBatch(0, 0, 0, deterministicPayload('durable-replica', 4096));
        const uncommittedBatch = buildBatch(0, 0, 0, deterministicPayload('ephemeral-uncommitted', 4096));
        const expiredBatch = buildBatch(0, 0, 0, deterministicPayload('expired-before-crash', 2048));

        {
          using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
          for (const batch of committedBatches) {
            assertStatus((await pushData(pc, { shuffleKey: committedKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(committed)');
          }
          assertStatus((await pushData(pc, { shuffleKey: uncommittedKey, partitionUniqueId: '0-0', body: uncommittedBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(uncommitted)');
          assertStatus((await pushData(pc, { shuffleKey: expiredKey, partitionUniqueId: '0-0', body: expiredBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(expired before crash)');
        }
        {
          using rc = await openSession(w1.ports.replicate, { timeoutMs: ctx.timeoutMs });
          assertStatus((await pushData(rc, { mode: 1, shuffleKey: committedKey, partitionUniqueId: '0-0', body: replicaBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(replica before crash)');
        }

        assertStatus(
          (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 1, primaryIds: ['0-0'], replicaIds: ['0-0'], mapAttempts: [0, 0, 0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(reduce + replica before SIGKILL)',
        );
        assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(expiring before SIGKILL)');

        assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId: 4 }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'Master UnregisterShuffle(expired before SIGKILL)');
        await waitFor(
          async () => {
            using fcCheck = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
            return !(await openStream(fcCheck, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok;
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
        await delay(250);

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

        const recoveryFiles = await listFilesRecursive(recoveryDir);
        assert(recoveryFiles.length > 0, 'Expected recovery metadata under celeborn.worker.graceful.shutdown.recoverPath');
        const storageFiles = await listFilesRecursive(storageDir);
        assert(
          !storageFiles.some(file => file.endsWith('.redb') || file.includes('recovery')),
          `Recovery metadata must not be stored inside celeborn.worker.storage.dirs: ${storageFiles.join(', ')}`,
        );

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
          const okOpen = requireOpenStream(
            await openStream(fc, { shuffleKey: committedKey, fileName: '0-0-0' }, ctx.timeoutMs),
            'Committed partition lost after SIGKILL + restart',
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

          assert(!(await openStream(fc, { shuffleKey: uncommittedKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, 'Uncommitted partition must be rejected after crash recovery');
          assert(!(await openStream(fc, { shuffleKey: expiredKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok, `Expired shuffle ${expiredKey} resurrected from recovery DB after SIGKILL + restart`);
        }
      } finally {
        await cluster.cleanup();
        releasePorts([rpc, push, fetchPort, replicate, http]);
      }

      return 'SIGKILL during active write preserved primary/replica/sub-range partitions, re-registered with live Master, and rejected uncommitted/expired data';
    },
  },
  {
    id: 'ha-master-failover-and-expiry',
    suite: 'core',
    tags: ['lifecycle', 'ha', 'expiry'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const masters = await cluster.startHaMasterCluster();
      const leader1 = await findActiveLeader(masters);
      assert(leader1 !== null, 'Ratis HA Master cluster has no elected leader');

      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        masters,
        extraProps: {
          'celeborn.worker.heartbeat.timeout': '2000',
          'celeborn.rpc.askTimeout': '2s',
          'celeborn.rpc.lookupTimeout': '2s',
          'celeborn.masterClient.rpc.askTimeout': '2s',
        },
      });

      const appId = 'oracle-ha';
      const shuffleId = 8;
      const shuffleKey = `${appId}-${shuffleId}`;
      await waitFor(
        async () => {
          try {
            const resp = await requestSlots(
              leader1.ports.rpc,
              { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
              { timeoutMs: 5000 },
            );
            return resp.status === STATUS_CODE.SUCCESS;
          } catch {
            return false;
          }
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 250,
          description: `HA Leader (node ${leader1.nodeId}) ready for RequestSlots`,
          checkAlive: () => {
            assertProcessAlive(leader1);
            assertProcessAlive(worker);
          },
        },
      );
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(HA)');
      const batch = buildBatch(0, 0, 0, deterministicPayload('ha-data', 4096));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(HA)');
      }
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(HA)');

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

      {
        using fc1 = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc1, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'Post-failover fetch failed');
        assertBytesEqual(batch, await readAllChunks(fc1, opened, ctx.timeoutMs), 'post-failover fetched bytes');
      }

      await waitFor(
        async () => {
          try {
            const resp = await applicationLost(activeLeader.ports.rpc, { appId }, { timeoutMs: 5000 });
            return resp.status === STATUS_CODE.SUCCESS;
          } catch {
            return false;
          }
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 250,
          description: `New HA Leader (node ${activeLeader.nodeId}) accepting ApplicationLost`,
          checkAlive,
        },
      );
      await waitFor(
        async () => {
          using fc2 = await openSession(worker.ports.fetch, { timeoutMs: 3000 });
          return !(await openStream(fc2, { shuffleKey, fileName: '0-0-0' }, 3000)).ok;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: `Worker cleanup of expired shuffle ${shuffleKey} after HA failover`, checkAlive },
      );
      await waitFor(
        async () => !(await listFilesRecursive(worker.storage)).some(f => f.includes(shuffleKey)),
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 150, description: `On-disk file deletion for expired shuffle ${shuffleKey}`, checkAlive },
      );
      return `3-node Ratis HA failover (node ${leader1.nodeId}->node ${activeLeader.nodeId}), post-failover heartbeat & fetch, and ApplicationLost disk cleanup verified`;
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
            const info = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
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
          const wInfo = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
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
          const wInfo = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          return wInfo.workerState.toLowerCase() === 'idle';
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'workerState=Idle after shuffle expired', checkAlive },
      );

      await master.sendWorkerEvent('RECOMMISSION', [worker]);
      await waitFor(
        async () => {
          const wInfo = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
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
          const wInfo = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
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
      const decommResp = parseApiJson(
        await httpRequest(
          wHttpDecomm.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'DECOMMISSION' }), contentType: 'application/json' },
          ctx.timeoutMs,
        ),
        HandleResponseSchema,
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
