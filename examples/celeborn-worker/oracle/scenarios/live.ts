import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applicationLost, requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { MismatchError, type TlsConnectionOptions, httpRequest, openSession } from '../client/session.ts';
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
  assertStatus,
  listFilesRecursive,
  requireOpenStream,
  waitFor,
} from '../harness/assert.ts';
import {
  JVM_FLAGS,
  type WorkerNode,
  assertProcessAlive,
  createClusterHarness,
  makePartitionLocation,
  matchWorkerEntry,
} from '../harness/cluster.ts';
import { getSharedTlsFixtures, sslPropsFor } from '../harness/tls.ts';
import { buildBatch, buildMapRecord, decodeRoaringBitmap, deterministicPayload, parseBatches, parsePrometheusMetrics } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import type { DecodedRequestSlotsResponse, PbPartitionLocation } from '../wire/transport.ts';
import { PROMETHEUS_METRICS_PROPS } from './storage-helpers.ts';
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

export function runJvmShuffleClientDriver(
  classpath: string,
  masterEndpoint: string,
  codec: 'LZ4' | 'ZSTD',
  timeoutMs: number,
  options: { replicate?: boolean; splitThreshold?: string; extraConf?: Record<string, string>; extraEnv?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const confArgs = Object.entries(options.extraConf ?? {}).map(([k, v]) => `${k}=${v}`);
  const args = [
    ...JVM_FLAGS,
    '-cp',
    classpath,
    SHUFFLE_CLIENT_DRIVER_PATH,
    masterEndpoint,
    codec,
    String(Boolean(options.replicate)),
    options.splitThreshold ?? '',
    ...confArgs,
  ];
  return new Promise((resolveOut, rejectOut) => {
    const child = spawn('java', args, {
      env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1', HADOOP_USER_NAME: 'celeborn', ...options.extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const label = `${codec}, replicate=${Boolean(options.replicate)}${options.splitThreshold ? `, split=${options.splitThreshold}` : ''}`;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectOut(new MismatchError(`ShuffleClientDriver (${label}) timed out after ${timeoutMs}ms\n${output}`));
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      rejectOut(new MismatchError(`ShuffleClientDriver (${label}) failed to spawn: ${error.message}`));
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && output.includes('JVM_SHUFFLE_CLIENT_OK')) {
        resolveOut(output);
      } else {
        rejectOut(
          new MismatchError(`ShuffleClientDriver (${label}) failed (code=${code}, signal=${signal}):\n${output}`),
        );
      }
    });
  });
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
    id: 'jvm-shuffle-client-interop',
    suite: 'core',
    tags: ['interop', 'client', 'compression', 'replication', 'split'],
    async run(ctx) {
      assert(ctx.classpath, 'Celeborn JVM classpath is required for jvm-shuffle-client-interop');
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const splitWorkerProps = {
        'celeborn.worker.shuffle.partitionSplit.min': '4k',
        'celeborn.worker.flusher.buffer.size': '4k',
        ...PROMETHEUS_METRICS_PROPS,
      };
      const subjectWorker = await cluster.startWorker({
        kind: ctx.subjectKind,
        id: `${ctx.subjectKind}-client-interop-1`,
        master,
        extraProps: splitWorkerProps,
      });

      const readMetric = async (name: string): Promise<number> => {
        const res = await httpRequest(subjectWorker.ports.http, { path: '/metrics/prometheus' }, 5000);
        assert(res.status === 200, `GET /metrics/prometheus failed: ${res.status}`);
        return parsePrometheusMetrics(res.body)
          .filter(s => s.name === name && typeof s.value === 'number')
          .reduce((acc, s) => acc + (s.value as number), 0);
      };

      const masterEndpoint = `127.0.0.1:${master.ports.rpc}`;
      const driverTimeout = Math.max(ctx.timeoutMs, 60000);
      await runJvmShuffleClientDriver(ctx.classpath, masterEndpoint, 'LZ4', driverTimeout, { replicate: false });
      await runJvmShuffleClientDriver(ctx.classpath, masterEndpoint, 'ZSTD', driverTimeout, { replicate: false });

      const writesAfterSingle = await readMetric('metrics_WriteDataSuccessCount_Count');
      const opensAfterSingle = await readMetric('metrics_OpenStreamSuccessCount_Count');
      assert(writesAfterSingle >= 1, `Expected subject worker WriteDataSuccessCount >= 1 after single-worker ShuffleClient runs, got ${writesAfterSingle}`);
      assert(opensAfterSingle >= 1, `Expected subject worker OpenStreamSuccessCount >= 1 after single-worker ShuffleClient runs, got ${opensAfterSingle}`);

      await cluster.startWorker({
        kind: 'jvm',
        id: ctx.subjectKind === 'jvm' ? 'jvm-client-interop-2' : 'jvm-client-interop-peer',
        master,
        extraProps: splitWorkerProps,
      });
      await runJvmShuffleClientDriver(ctx.classpath, masterEndpoint, 'LZ4', driverTimeout, {
        replicate: true,
        splitThreshold: '16k',
      });
      const writesAfterReplicate = await readMetric('metrics_WriteDataSuccessCount_Count');
      assert(
        writesAfterReplicate > writesAfterSingle,
        `Expected subject worker WriteDataSuccessCount to advance during replicated split run (${writesAfterReplicate} <= ${writesAfterSingle})`,
      );
      return 'Real Celeborn 0.7.0 JVM LifecycleManager + ShuffleClient verified with guaranteed subject-worker traffic for LZ4, ZSTD, and replicated 2-worker split/revive';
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
        assert(data.includes(sub1), 'Live map stream missing subpartition 1 payload');
        assert(!data.includes(sub0), 'Live map stream leaked subpartition 0 payload');
      }
      assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'UnregisterShuffle(live map)');
      return 'Live JVM Master + MapPartition (RequestSlots, ReserveSlots, credit-flow OpenStream, UnregisterShuffle) verified';
    },
  },
  {
    id: 'bidirectional-mixed-replication',
    suite: 'core',
    mixedOnly: true,
    tags: ['interop', 'mixed', 'replication', 'tls'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const jvmWorker = await cluster.startWorker({ kind: 'jvm', id: 'JVM Worker', master });
      const rustWorker = await cluster.startWorker({ kind: 'rust', id: 'Rust Worker', master });
      await runReplicationPair('jvm-primary-to-rust-replica', jvmWorker, rustWorker, 100, ctx.timeoutMs);
      await runReplicationPair('rust-primary-to-jvm-replica', rustWorker, jvmWorker, 101, ctx.timeoutMs);

      const tls = await getSharedTlsFixtures();
      const sslProps = sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3');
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
      return 'Bidirectional live replication (JVM<->Rust) for reduce and TLSv1.3 verified';
    },
  },
];
