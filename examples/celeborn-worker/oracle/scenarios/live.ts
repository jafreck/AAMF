import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicationLost, registerApplication, requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { HandleResponseSchema, WorkerInfoResponseSchema, parseApiJson } from '../client/openapi.ts';
import {
  MismatchError,
  type TlsConnectionOptions,
  httpRequest,
  openSession,
  performSaslDigestMd5,
} from '../client/session.ts';
import {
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
  assertStatus,
  delay,
  errorMessage,
  listFilesRecursive,
  requireOpenStream,
  waitFor,
} from '../harness/assert.ts';
import {
  JVM_FLAGS,
  type LiveMasterNode,
  type WorkerNode,
  assertProcessAlive,
  createClusterHarness,
  makePartitionLocation,
  matchWorkerEntry,
  sendSignal,
  waitForExitOrTimeout,
} from '../harness/cluster.ts';
import { allocateFreePort } from '../harness/listeners.ts';
import { generateTlsFixtures } from '../harness/tls.ts';
import { buildBatch, buildMapRecord, decodeRoaringBitmap, deterministicPayload, parseBatches } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import type { DecodedRequestSlotsResponse, PbPartitionLocation } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

const SHUFFLE_CLIENT_DRIVER_PATH = fileURLToPath(new URL('../harness/ShuffleClientDriver.java', import.meta.url));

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

function sslPropsFor(keyStore: string, trustStore: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const mod of ['push', 'fetch', 'replicate']) {
    props[`celeborn.ssl.${mod}.enabled`] = 'true';
    props[`celeborn.ssl.${mod}.protocol`] = 'TLSv1.3';
    props[`celeborn.ssl.${mod}.keyStore`] = keyStore;
    props[`celeborn.ssl.${mod}.keyStorePassword`] = 'password';
    props[`celeborn.ssl.${mod}.trustStore`] = trustStore;
    props[`celeborn.ssl.${mod}.trustStorePassword`] = 'password';
    props[`celeborn.ssl.${mod}.trustStoreReloadingEnabled`] = 'false';
  }
  return props;
}

function runJvmShuffleClientDriver(
  classpath: string,
  masterEndpoint: string,
  codec: 'LZ4' | 'ZSTD',
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    const child = spawn('java', [...JVM_FLAGS, '-cp', classpath, SHUFFLE_CLIENT_DRIVER_PATH, masterEndpoint, codec], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectOut(new MismatchError(`ShuffleClientDriver (${codec}) timed out after ${timeoutMs}ms\n${output}`));
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      rejectOut(new MismatchError(`ShuffleClientDriver (${codec}) failed to spawn: ${error.message}`));
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && output.includes('JVM_SHUFFLE_CLIENT_OK')) {
        resolveOut(output);
      } else {
        rejectOut(
          new MismatchError(`ShuffleClientDriver (${codec}) failed (code=${code}, signal=${signal}):\n${output}`),
        );
      }
    });
  });
}

async function allocateAndPush({
  master,
  worker,
  appId,
  shuffleId,
  payloadTag,
  payloadBytes = 4096,
  commit = false,
  timeoutMs,
}: {
  master: LiveMasterNode;
  worker: WorkerNode;
  appId: string;
  shuffleId: number;
  payloadTag: string;
  payloadBytes?: number;
  commit?: boolean;
  timeoutMs: number;
}) {
  const shuffleKey = `${appId}-${shuffleId}`;
  const slotResp = await requestSlots(
    master.ports.rpc,
    { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
    { timeoutMs },
  );
  assertStatus(slotResp.status, STATUS_CODE.SUCCESS, `Master RequestSlots(${appId})`);
  const { primaries } = findMasterAllocatedLocations(slotResp, worker);
  assert(primaries.length === 1, `Expected 1 allocated slot for ${shuffleKey}, got ${primaries.length}`);
  const pId = partitionUniqueId(primaries[0]);
  assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: primaries })).status, STATUS_CODE.SUCCESS, `ReserveSlots(${appId})`);
  const batch = buildBatch(0, 0, 0, deterministicPayload(payloadTag, payloadBytes));
  {
    using pc = await openSession(worker.ports.push, { timeoutMs });
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: batch }, timeoutMs)).status, STATUS_CODE.SUCCESS, `PushData(${appId})`);
  }
  if (commit) {
    assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: [pId], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, `CommitFiles(${appId})`);
  }
  return { shuffleKey, primaries, pId, batch };
}

async function runReplicationPair(
  label: string,
  primary: WorkerNode,
  replica: WorkerNode,
  shuffleId: number,
  timeoutMs: number,
  tls?: TlsConnectionOptions,
): Promise<void> {
  const appId = 'qualify-mixed-cluster';
  const shuffleKey = `${appId}-${shuffleId}`;
  const makePair = (id: number) => {
    const replicaLoc = makePartitionLocation(replica, { id, mode: 1, storageInfo: null });
    const primaryLoc = makePartitionLocation(primary, { id, mode: 0, peer: replicaLoc, storageInfo: null });
    return { primaryLoc, replicaLoc };
  };
  const pair0 = makePair(0);
  const pair1 = makePair(1);
  assertStatus((await reserveSlots(primary.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [pair0.primaryLoc, pair1.primaryLoc] })).status, STATUS_CODE.SUCCESS, `${label}: ReserveSlots(primary)`);
  assertStatus((await reserveSlots(replica.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [pair0.replicaLoc, pair1.replicaLoc] })).status, STATUS_CODE.SUCCESS, `${label}: ReserveSlots(replica)`);

  const p0m2Payload = deterministicPayload(`${label}-p0-m2`, 32768);
  const p0m0Payload = deterministicPayload(`${label}-p0-m0`, 16384);
  const p0m1Payload = deterministicPayload(`${label}-p0-m1`, 16384);
  const p1m0Payload = deterministicPayload(`${label}-p1-m0`, 12288);
  const batchA = buildBatch(2, 0, 0, p0m2Payload);
  const batchB = buildBatch(0, 0, 0, p0m0Payload);
  const batchC = buildBatch(1, 0, 0, p0m1Payload);
  const batchP1 = buildBatch(0, 0, 0, p1m0Payload);

  {
    using pc = await openSession(primary.ports.push, { tls, timeoutMs });
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batchA }, timeoutMs)).status, STATUS_CODE.SUCCESS, `${label}: PushData(0-0)`);
    assertStatus(
      (await pushMergedData(pc, { shuffleKey, partitionUniqueIds: ['0-0', '1-0'], batchOffsets: [0, batchB.length], body: Buffer.concat([batchB, batchP1]) }, timeoutMs)).status,
      STATUS_CODE.SUCCESS,
      `${label}: PushMergedData(0-0, 1-0)`,
    );
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batchC }, timeoutMs)).status, STATUS_CODE.SUCCESS, `${label}: PushData(0-0, m1)`);
  }

  const c1 = await commitFiles(primary.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0', '1-0'], mapAttempts: [0, 0, 0], epoch: 1 });
  const c2 = await commitFiles(replica.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0', '1-0'], mapAttempts: [0, 0, 0], epoch: 1 });
  assertStatus(c1.status, STATUS_CODE.SUCCESS, `${label}: CommitFiles(primary)`);
  assertStatus(c2.status, STATUS_CODE.SUCCESS, `${label}: CommitFiles(replica)`);
  assert(c1.committedPrimaryIds.includes('0-0') && c1.committedPrimaryIds.includes('1-0'), `${label}: CommitFiles(primary) missing IDs`);
  assert(c2.committedReplicaIds.includes('0-0') && c2.committedReplicaIds.includes('1-0'), `${label}: CommitFiles(replica) missing IDs`);

  const expected0 = Buffer.concat([batchA, batchB, batchC]);
  for (const [side, worker, mode] of [
    ['primary', primary, 0],
    ['replica', replica, 1],
  ] as const) {
    using fc = await openSession(worker.ports.fetch, { tls, timeoutMs });
    const opened0 = requireOpenStream(await openStream(fc, { shuffleKey, fileName: `0-0-${mode}` }, timeoutMs), `${label}: ${side} OpenStream(0-0-${mode}) failed`);
    assertBytesEqual(expected0, await readAllChunks(fc, opened0, timeoutMs), `${label}: ${side} 0-0-${mode}`);

    const opened1 = requireOpenStream(await openStream(fc, { shuffleKey, fileName: `1-0-${mode}` }, timeoutMs), `${label}: ${side} OpenStream(1-0-${mode}) failed`);
    assertBytesEqual(batchP1, await readAllChunks(fc, opened1, timeoutMs), `${label}: ${side} 1-0-${mode}`);

    const subOpen = requireOpenStream(await openStream(fc, { shuffleKey, fileName: `0-0-${mode}`, startIndex: 1, endIndex: 2 }, timeoutMs), `${label}: ${side} sub-range OpenStream failed`);
    const subBatches = parseBatches(await readAllChunks(fc, subOpen, timeoutMs));
    assert(subBatches.length === 1 && subBatches[0].mapId === 1 && subBatches[0].payload.equals(p0m1Payload), `${label}: ${side} sub-range [1,2) sort/payload verification failed`);
  }
}

async function runMapReplicationPair(
  label: string,
  primary: WorkerNode,
  replica: WorkerNode,
  shuffleId: number,
  timeoutMs: number,
): Promise<void> {
  const appId = 'qualify-mixed-map';
  const shuffleKey = `${appId}-${shuffleId}`;
  const replicaLoc = makePartitionLocation(replica, { id: 0, mode: 1, storageInfo: null });
  const primaryLoc = makePartitionLocation(primary, { id: 0, mode: 0, peer: replicaLoc, storageInfo: null });
  assertStatus(
    (await reserveSlots(primary.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [primaryLoc], partitionType: PARTITION_TYPE.MAP })).status,
    STATUS_CODE.SUCCESS,
    `${label}: ReserveSlots(map primary)`,
  );
  assertStatus(
    (await reserveSlots(replica.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [replicaLoc], partitionType: PARTITION_TYPE.MAP })).status,
    STATUS_CODE.SUCCESS,
    `${label}: ReserveSlots(map replica)`,
  );

  const sub0 = deterministicPayload(`${label}-sub0`, 2048);
  const sub1 = deterministicPayload(`${label}-sub1`, 2048);
  {
    using pc = await openSession(primary.ports.push, { timeoutMs });
    await mapPartitionHandshake(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 }, timeoutMs);
    await mapPartitionRegionStart(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false }, timeoutMs);
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, sub0) }, timeoutMs)).status, STATUS_CODE.SUCCESS, `${label}: PushData(sub0)`);
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, sub1) }, timeoutMs)).status, STATUS_CODE.SUCCESS, `${label}: PushData(sub1)`);
    await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, timeoutMs);
  }
  assertStatus((await commitFiles(primary.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, `${label}: CommitFiles(primary)`);
  assertStatus((await commitFiles(replica.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, `${label}: CommitFiles(replica)`);

  for (const [side, worker, mode] of [
    ['primary', primary, 0],
    ['replica', replica, 1],
  ] as const) {
    using fc = await openSession(worker.ports.fetch, { timeoutMs });
    const opened = requireOpenStream(
      await openStream(fc, { shuffleKey, fileName: `0-0-${mode}`, startIndex: 1, endIndex: 1, initialCredit: 4 }, timeoutMs),
      `${label}: ${side} map OpenStream failed`,
    );
    const { data } = await drainCreditStream(fc, opened.streamId, timeoutMs);
    assert(data.includes(sub1) && !data.includes(sub0), `${label}: ${side} map credit stream payload mismatch`);
  }
}

export const LIVE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'live-register-heartbeat-and-request-slots',
    suite: 'live',
    tags: ['live', 'master'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-worker`, master });

      const info0 = await master.getWorkers();
      const entry0 = info0.workers.find(item => matchWorkerEntry(item, worker));
      if (!entry0) throw new MismatchError('Master /api/v1/workers missing registered worker');
      assert(entry0.host === '127.0.0.1' && entry0.rpcPort === worker.ports.rpc && entry0.pushPort === worker.ports.push && entry0.fetchPort === worker.ports.fetch && entry0.replicatePort === worker.ports.replicate, 'Master worker port metadata mismatch');
      assert(entry0.diskInfos !== undefined && Object.keys(entry0.diskInfos).length >= 1, 'Expected non-empty diskInfos on Master /api/v1/workers');
      assert((entry0.workerState ?? '').toLowerCase() === 'normal', `Expected workerState=Normal, got ${entry0.workerState}`);
      const firstHb = entry0.lastHeartbeatTimestamp ?? 0;
      assert(firstHb > 0, `Expected positive lastHeartbeatTimestamp, got ${firstHb}`);

      await waitFor(
        async () => {
          const entry = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
          return Boolean(entry && (entry.lastHeartbeatTimestamp ?? 0) > firstHb);
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 150,
          description: 'advancing lastHeartbeatTimestamp on live JVM Master',
          checkAlive: () => {
            assertProcessAlive(master);
            assertProcessAlive(worker);
          },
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
      await waitFor(
        async () => !(await master.getShuffles()).includes(shuffleKey),
        {
          timeoutMs: Math.min(ctx.timeoutMs, 10000),
          intervalMs: 150,
          description: `Master removing ${shuffleKey} after UnregisterShuffle`,
          checkAlive: () => {
            assertProcessAlive(master);
            assertProcessAlive(worker);
          },
        },
      );
      return 'Master registration metadata, advancing heartbeat, RequestSlots allocation, mapIdBitmap, and UnregisterShuffle verified';
    },
  },
  {
    id: 'live-shuffle-expiry-and-application-lost',
    suite: 'live',
    tags: ['live', 'expiry'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-worker`, master });

      const appId = 'live-expiry-app';
      const { shuffleKey, pId } = await allocateAndPush({ master, worker, appId, shuffleId: 2, payloadTag: 'expire', commit: true, timeoutMs: ctx.timeoutMs });
      assert((await master.getShuffles()).includes(shuffleKey), `Master missing active shuffle ${shuffleKey}`);
      assertStatus((await applicationLost(master.ports.rpc, { appId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'Master ApplicationLost');

      const checkAlive = () => {
        assertProcessAlive(master);
        assertProcessAlive(worker);
      };
      await waitFor(async () => !(await master.getShuffles()).includes(shuffleKey), { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 150, description: `Master dropping ${shuffleKey}`, checkAlive });
      await waitFor(
        async () => {
          using fc = await openSession(worker.ports.fetch, { timeoutMs: 3000 });
          return !(await openStream(fc, { shuffleKey, fileName: `${pId}-0` }, 3000)).ok;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: `Worker rejecting OpenStream for ${shuffleKey}`, checkAlive },
      );
      await waitFor(
        async () => !(await listFilesRecursive(worker.storage)).some(file => file.includes(shuffleKey)),
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 150, description: `Worker deleting files for ${shuffleKey}`, checkAlive },
      );
      return 'Master ApplicationLost -> HeartbeatFromWorkerResponse.expiredShuffleKeys -> worker disk & stream cleanup verified';
    },
  },
  {
    id: 'live-worker-events-decommission-recommission-and-exit',
    suite: 'live',
    tags: ['live', 'events'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-worker`, master });
      const checkAlive = () => {
        assertProcessAlive(master);
        assertProcessAlive(worker);
      };

      const appId = 'live-events-app';
      await allocateAndPush({ master, worker, appId, shuffleId: 3, payloadTag: 'events', payloadBytes: 1024, commit: true, timeoutMs: ctx.timeoutMs });
      await master.sendWorkerEvent('DECOMMISSIONTHENIDLE', [worker]);
      await waitFor(
        async () => {
          const mInfo = await master.getWorkers();
          const wInfo = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          return Boolean(mInfo.decommissioningWorkers?.some(item => matchWorkerEntry(item, worker)) && wInfo.isDecommissioning && wInfo.isShutdown);
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'Master DECOMMISSIONTHENIDLE -> REPORT_WORKER_DECOMMISSION', checkAlive },
      );

      assertStatus((await applicationLost(master.ports.rpc, { appId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'ApplicationLost(events)');
      await waitFor(
        async () => {
          const wInfo = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          return wInfo.workerState.toLowerCase() === 'idle';
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'Worker transitioning to Idle', checkAlive },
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

      assertStatus(
        (await requestSlots(master.ports.rpc, { applicationId: 'live-after-recomm', shuffleId: 4, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK }, { timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots after RECOMMISSION',
      );

      const exitResp = parseApiJson(
        await httpRequest(worker.ports.http, { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'IMMEDIATELY' }), contentType: 'application/json' }, ctx.timeoutMs),
        HandleResponseSchema,
        'POST /api/v1/workers/exit IMMEDIATELY',
      );
      assert(exitResp.success, 'IMMEDIATELY exit returned success=false');
      assert(await waitForExitOrTimeout(worker.child, Math.min(ctx.timeoutMs, 15000)), 'Worker did not exit on IMMEDIATELY');
      assert(worker.exit?.code === 0, `IMMEDIATELY exit expected code 0, got code=${worker.exit?.code}`);

      await waitFor(
        async () => {
          const mInfo = await master.getWorkers();
          return Boolean(
            mInfo.lostWorkers?.some(item => matchWorkerEntry(item.worker, worker)) &&
              !mInfo.workers.some(item => matchWorkerEntry(item, worker)),
          );
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 150, description: 'Master recording WORKER_LOST', checkAlive: () => assertProcessAlive(master) },
      );
      return 'Master DECOMMISSIONTHENIDLE -> REPORT_WORKER_DECOMMISSION -> Idle -> RECOMMISSION -> Normal -> IMMEDIATELY WORKER_LOST verified';
    },
  },
  {
    id: 'live-graceful-drain-and-unavailable-report',
    suite: 'live',
    tags: ['live', 'graceful'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const recoveryDir = join(await cluster.ensureWorkDir(), 'graceful-recovery');
      const worker = await cluster.startWorker({
        kind: ctx.subjectKind,
        id: `${ctx.subjectKind}-graceful`,
        master,
        recoveryDir,
        extraProps: {
          'celeborn.worker.graceful.shutdown.enabled': 'true',
          'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
          'celeborn.worker.graceful.shutdown.checkSlotsFinished.interval': '100ms',
          'celeborn.worker.graceful.shutdown.checkSlotsFinished.timeout': '15s',
          'celeborn.worker.graceful.shutdown.timeout': '20s',
        },
      });

      const appId = 'live-graceful-app';
      const shuffleId = 5;
      const { shuffleKey, primaries, pId } = await allocateAndPush({ master, worker, appId, shuffleId, payloadTag: 'graceful', payloadBytes: 2048, timeoutMs: ctx.timeoutMs });

      const exitResp = parseApiJson(
        await httpRequest(worker.ports.http, { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'GRACEFUL' }), contentType: 'application/json' }, ctx.timeoutMs),
        HandleResponseSchema,
        'POST /api/v1/workers/exit GRACEFUL',
      );
      assert(exitResp.success, 'GRACEFUL exit returned success=false');

      await waitFor(
        async () => {
          const wInfo = parseApiJson(await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000), WorkerInfoResponseSchema, 'GET /api/v1/workers');
          const mInfo = await master.getWorkers();
          const reported = Boolean(
            mInfo.shutdownWorkers?.some(item => matchWorkerEntry(item, worker)) ||
              mInfo.excludedWorkers?.some(item => matchWorkerEntry(item, worker)),
          );
          return wInfo.isShutdown && reported;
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

      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: 6, primaryLocations: primaries })).status, STATUS_CODE.WORKER_SHUTDOWN, 'ReserveSlots during GRACEFUL drain');
      {
        using drainPc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(drainPc, { shuffleKey, partitionUniqueId: pId, body: buildBatch(0, 0, 1, deterministicPayload('during-drain', 512)) }, ctx.timeoutMs)).status,
          STATUS_CODE.HARD_SPLIT,
          'PushData during GRACEFUL drain',
        );
      }
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: [pId], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(in-flight drain)');
      assert(await waitForExitOrTimeout(worker.child, Math.min(ctx.timeoutMs, 20000)), 'Worker did not exit after GRACEFUL drain');
      assert(worker.exit?.code === 0, `GRACEFUL exit expected code 0, got code=${worker.exit?.code}`);
      return 'Master GRACEFUL drain -> shutdownWorkers/excludedWorkers -> WORKER_SHUTDOWN/HARD_SPLIT -> exit 0 verified';
    },
  },
  {
    id: 'live-crash-recovery-and-master-reregister',
    suite: 'live',
    tags: ['live', 'recovery'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const dir = await cluster.ensureWorkDir();
      const storageDir = join(dir, 'crash-storage');
      const recoveryDir = join(dir, 'crash-recovery');
      const recoveryProps = {
        'celeborn.worker.graceful.shutdown.enabled': 'true',
        'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval': '50ms',
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync': 'true',
      };
      const fixedPorts = {
        rpc: await allocateFreePort(),
        push: await allocateFreePort(),
        fetch: await allocateFreePort(),
        replicate: await allocateFreePort(),
        http: await allocateFreePort(),
      };

      const w1 = await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-before-crash`, master, storageDir, recoveryDir, ports: fixedPorts, extraProps: recoveryProps });
      const appId = 'live-crash-app';
      const committed = await allocateAndPush({ master, worker: w1, appId, shuffleId: 10, payloadTag: 'live-durable', payloadBytes: 6144, commit: true, timeoutMs: ctx.timeoutMs });
      const uncommitted = await allocateAndPush({ master, worker: w1, appId, shuffleId: 11, payloadTag: 'live-ephemeral', payloadBytes: 2048, timeoutMs: ctx.timeoutMs });
      if (ctx.subjectKind === 'jvm') await delay(250);

      sendSignal(w1, 'SIGKILL');
      assert((await waitForExitOrTimeout(w1.child, 5000)) && w1.exit?.signal === 'SIGKILL', 'Expected SIGKILL termination');

      const w2 = await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-after-crash`, master, storageDir, recoveryDir, ports: fixedPorts, extraProps: recoveryProps });
      {
        using fc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const okOpen = requireOpenStream(await openStream(fc, { shuffleKey: committed.shuffleKey, fileName: `${committed.pId}-0` }, ctx.timeoutMs), 'Committed partition lost after SIGKILL + restart');
        assertBytesEqual(committed.batch, await readAllChunks(fc, okOpen, ctx.timeoutMs), 'recovered committed partition');
        assert(!(await openStream(fc, { shuffleKey: uncommitted.shuffleKey, fileName: `${uncommitted.pId}-0` }, ctx.timeoutMs)).ok, 'Uncommitted partition must be rejected after crash recovery');
      }
      return 'SIGKILL crash recovery and re-registration with live JVM Master verified';
    },
  },
  {
    id: 'live-sasl-auth-and-internal-endpoint',
    suite: 'live',
    tags: ['live', 'sasl'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({ internalPort: true, extraProps: { 'celeborn.auth.enabled': 'true' } });
      const worker = await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-sasl`, master, includeInternal: true, extraProps: { 'celeborn.auth.enabled': 'true' } });

      const appId = 'live-sasl-app';
      const secret = 'live-sasl-secret-key';
      let primaries: PbPartitionLocation[];
      {
        using authSession = await registerApplication(master.ports.rpc, { appId, secret }, ctx.timeoutMs);
        const slotResp = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId: 20, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { session: authSession, timeoutMs: ctx.timeoutMs },
        );
        assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master authenticated RequestSlots');
        primaries = findMasterAllocatedLocations(slotResp, worker).primaries;
        assert(primaries.length === 1, 'Expected Master to allocate 1 slot on SASL worker');
      }

      const sasl = { appId, secret };
      const shuffleKey = `${appId}-20`;
      const pId = partitionUniqueId(primaries[0]);

      await waitFor(
        async () => {
          const res = await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId: 20, primaryLocations: primaries }, { sasl, timeoutMs: ctx.timeoutMs });
          assertStatus(res.status, STATUS_CODE.SUCCESS, 'ReserveSlots(SASL)');
          return true;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 100, description: `Worker authenticating ${appId} after Master ApplicationMeta push` },
      );

      const batch = buildBatch(0, 0, 0, deterministicPayload('live-sasl', 4096));
      {
        using pc = await openSession(worker.ports.push, { sasl, timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(SASL)');
      }
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId: 20, primaryIds: [pId], mapAttempts: [0], epoch: 1 }, { sasl, timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'CommitFiles(SASL)');
      {
        using fc = await openSession(worker.ports.fetch, { sasl, timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: `${pId}-0` }, ctx.timeoutMs), 'OpenStream(SASL) failed');
        assertBytesEqual(batch, await readAllChunks(fc, opened, ctx.timeoutMs), 'SASL fetched bytes');
      }
      {
        using badSasl = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        assert(!(await performSaslDigestMd5(badSasl, appId, `${secret}-wrong`, 5000)).ok, 'SASL worker accepted wrong secret');
      }

      let unauthRejected = false;
      try {
        using unauth = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        if (!(await openStream(unauth, { shuffleKey, fileName: `${pId}-0` }, 5000)).ok) unauthRejected = true;
      } catch (error) {
        const msg = errorMessage(error);
        if (!/timed out/i.test(msg) && /Connection closed|Authentication|SASL|ECONNRESET|EPIPE/i.test(msg)) unauthRejected = true;
        else throw error;
      }
      assert(unauthRejected, 'Unauthenticated OpenStream was not rejected');
      return 'Master auth registration -> MasterInternalEndpoint/WorkerInternalEndpoint ApplicationMeta push -> DIGEST-MD5 enforcement verified';
    },
  },
  {
    id: 'live-jvm-shuffle-client-interop',
    suite: 'live',
    tags: ['live', 'client', 'compression'],
    async run(ctx) {
      assert(ctx.classpath, 'Celeborn JVM classpath is required for live-jvm-shuffle-client-interop');
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      await cluster.startWorker({ kind: ctx.subjectKind, id: `${ctx.subjectKind}-client-interop`, master });

      const masterEndpoint = `127.0.0.1:${master.ports.rpc}`;
      const driverTimeout = Math.max(ctx.timeoutMs, 45000);
      await runJvmShuffleClientDriver(ctx.classpath, masterEndpoint, 'LZ4', driverTimeout);
      await runJvmShuffleClientDriver(ctx.classpath, masterEndpoint, 'ZSTD', driverTimeout);
      return 'Real Celeborn 0.7.0 JVM LifecycleManager + ShuffleClient push/merge/commit/read/range-read verified for LZ4 and ZSTD';
    },
  },
  {
    id: 'live-bidirectional-mixed-replication',
    suite: 'live',
    mixedOnly: true,
    tags: ['live', 'mixed', 'replication', 'tls', 'map'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const jvmWorker = await cluster.startWorker({ kind: 'jvm', id: 'JVM Worker', master });
      const rustWorker = await cluster.startWorker({ kind: 'rust', id: 'Rust Worker', master });
      await runReplicationPair('jvm-primary-to-rust-replica', jvmWorker, rustWorker, 100, ctx.timeoutMs);
      await runReplicationPair('rust-primary-to-jvm-replica', rustWorker, jvmWorker, 101, ctx.timeoutMs);
      await runMapReplicationPair('jvm-map-to-rust-replica', jvmWorker, rustWorker, 102, ctx.timeoutMs);
      await runMapReplicationPair('rust-map-to-jvm-replica', rustWorker, jvmWorker, 103, ctx.timeoutMs);

      const tls = await generateTlsFixtures(await cluster.ensureWorkDir());
      const sslProps = sslPropsFor(tls.serverKeyStore, tls.trustStore);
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
      const jvmTlsWorker = await cluster.startWorker({ kind: 'jvm', id: 'JVM TLS Worker', master, extraProps: sslProps });
      const rustTlsWorker = await cluster.startWorker({ kind: 'rust', id: 'Rust TLS Worker', master, extraProps: sslProps });
      await runReplicationPair('jvm-tls-to-rust-replica', jvmTlsWorker, rustTlsWorker, 104, ctx.timeoutMs, validTls);
      await runReplicationPair('rust-tls-to-jvm-replica', rustTlsWorker, jvmTlsWorker, 105, ctx.timeoutMs, validTls);
      return 'Bidirectional live replication (JVM<->Rust) for reduce, map-partition, and TLSv1.3 verified';
    },
  },
];
