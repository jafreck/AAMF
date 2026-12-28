import { join } from 'node:path';
import { openSession, probeRawFrameRejection } from '../client/session.ts';
import {
  commitFiles,
  destroyWorkerSlots,
  drainCreditStream,
  drainSubPartitionStream,
  fetchChunk,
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
  errorMessage,
  listFilesRecursive,
  requireOpenStream,
} from '../harness/assert.ts';
import {
  type WorkerPortRole,
  assertNoMasterValidationErrors,
  createClusterHarness,
  makePartitionLocation,
  sendSignal,
  waitForExitOrTimeout,
} from '../harness/cluster.ts';
import { buildBatch, buildMapRecord, deterministicPayload, parseBatches } from '../wire/batch.ts';
import { FRAME_TYPE, PARTITION_TYPE, STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import type { Scenario } from './types.ts';

function assertDeterministicAuthReject(error: unknown, label: string): void {
  const msg = errorMessage(error);
  if (/timed out/i.test(msg)) {
    throw new Error(`${label} timed out instead of rejecting deterministically: ${msg}`);
  }
  if (!/Connection closed|Authentication|SASL|authorized|Access denied|SecurityException|RpcFailure|ECONNRESET|EPIPE|failed/i.test(msg)) {
    throw error;
  }
}

export const HARDENING_SCENARIOS: readonly Scenario[] = [
  {
    id: 'hardening-settings-validation',
    suite: 'hardening',
    tags: ['hardening', 'transport', 'config'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const badWorker = await cluster.startWorker({
        id: 'worker-bad-conf',
        prefix: 'worker',
        waitForRegister: false,
        extraProps: { 'celeborn.worker.definitelyUnknownOption': 'true' },
      });
      const exited = await waitForExitOrTimeout(badWorker.child, Math.min(ctx.timeoutMs, 10000));
      assert(exited, 'Worker did not exit on unknown celeborn.worker.* setting');
      assert(
        badWorker.exit?.code !== 0,
        'Worker exited with 0 on unknown celeborn.worker.* setting; expected non-zero exit',
      );

      const goodWorker = await cluster.startWorker({
        id: 'worker-shared-conf',
        prefix: 'worker',
        extraProps: {
          'celeborn.master.ha.enabled': 'false',
          'celeborn.client.push.buffer.max.size': '256k',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        },
      });
      assert(
        !goodWorker.exited,
        `Worker failed to start with non-worker and metrics wildcard properties\n${goodWorker.output}`,
      );
      assertNoMasterValidationErrors(ctx);
      return 'rejected unknown celeborn.worker.* setting and accepted shared namespaces + metrics wildcards';
    },
  },
  {
    id: 'hardening-oversized-frame-rejection',
    suite: 'hardening',
    tags: ['hardening', 'transport', 'framing'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker' });
      const oversizedFrame = Buffer.alloc(9);
      oversizedFrame.writeInt32BE(0x7fffffff, 0);
      oversizedFrame[4] = FRAME_TYPE.RPC_REQUEST;
      oversizedFrame.writeInt32BE(0, 5);

      const roles: readonly WorkerPortRole[] = ['rpc', 'push', 'fetch', 'replicate'];
      for (const role of roles) {
        assert(
          await probeRawFrameRejection(worker.ports[role], oversizedFrame, 3000),
          `Worker ${role} listener did not reject oversized frame length 0x7fffffff`,
        );
      }
      assert(!worker.exited, `Worker crashed after oversized frame probes\n${worker.output}`);
      assertNoMasterValidationErrors(ctx);
      return 'oversized 0x7fffffff frame rejected across rpc/push/fetch/replicate listeners';
    },
  },
  {
    id: 'hardening-post-stream-end-rejection',
    suite: 'hardening',
    tags: ['hardening', 'fetch', 'reduce'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker' });
      const appId = 'oracle-hardening-stream-end';
      const shuffleId = 41;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(post-stream-end)',
      );
      const batch = buildBatch(0, 0, 0, deterministicPayload('stream-end-check', 4096));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(post-stream-end)');
      }
      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(post-stream-end)',
      );

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
          'OpenStream(post-stream-end) failed',
        );
        assertBytesEqual(batch, await readAllChunks(fc, opened, ctx.timeoutMs), 'chunk before BufferStreamEnd');
        const afterEnd = await fetchChunk(fc, { streamId: opened.streamId, chunkIndex: 0 }, ctx.timeoutMs);
        assert(!afterEnd.ok, 'ChunkFetch after BufferStreamEnd must fail');
      }
      assertNoMasterValidationErrors(ctx);
      return 'post-BufferStreamEnd ChunkFetch rejection verified';
    },
  },
  {
    id: 'hardening-sync-crash-recovery-and-map-durability',
    suite: 'hardening',
    tags: ['hardening', 'lifecycle', 'recovery'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const workDir = await cluster.ensureWorkDir();
      const storageDir = join(workDir, 'storage-sync-crash');
      const recoveryDir = join(workDir, 'recovery-sync-crash');
      const recoveryProps = {
        'celeborn.worker.graceful.shutdown.enabled': 'true',
        'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval': '50ms',
        'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync': 'true',
        'celeborn.worker.heartbeat.timeout': '2000',
      };

      const w1 = await cluster.startWorker({
        id: 'worker-before-sync-crash',
        prefix: 'worker',
        storageDir,
        recoveryDir,
        extraProps: recoveryProps,
      });

      const appId = 'oracle-sync-crash';
      const presortKey = `${appId}-1`;
      const mapKey = `${appId}-2`;
      const segMapKey = `${appId}-3`;
      const destroyedKey = `${appId}-4`;

      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 1, primaryLocations: [makePartitionLocation(w1, { id: 0 })], rangeReadFilter: true })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(presorted)',
      );
      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 2, primaryLocations: [makePartitionLocation(w1)], partitionType: PARTITION_TYPE.MAP })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(map)',
      );
      assertStatus(
        (
          await reserveSlots(w1.ports.rpc, {
            applicationId: appId,
            shuffleId: 3,
            primaryLocations: [makePartitionLocation(w1)],
            partitionType: PARTITION_TYPE.MAP,
            isSegmentGranularityVisible: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(seg-map)',
      );
      assertStatus(
        (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryLocations: [makePartitionLocation(w1)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(destroyed)',
      );

      const presortedBatches = [
        buildBatch(2, 0, 0, deterministicPayload('sync-presort-m2', 4096)),
        buildBatch(0, 0, 0, deterministicPayload('sync-presort-m0', 4096)),
      ];
      const mapSub0 = deterministicPayload('sync-map-sub0', 2048);
      const mapSub1 = deterministicPayload('sync-map-sub1', 2048);
      const seg0Payload = deterministicPayload('sync-seg0', 1024);
      const seg1Payload = deterministicPayload('sync-seg1', 1024);
      const destroyedBatch = buildBatch(0, 0, 0, deterministicPayload('sync-destroyed', 2048));

      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        for (const batch of presortedBatches) {
          assertStatus((await pushData(pc, { shuffleKey: presortKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(presort)');
        }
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

        assertStatus((await pushData(pc, { shuffleKey: destroyedKey, partitionUniqueId: '0-0', body: destroyedBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(destroyed)');
      }

      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 1, primaryIds: ['0-0'], mapAttempts: [0, 0, 0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(presort)');
      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 2, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(map)');
      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 3, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(seg-map)');
      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 4, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(destroyed)');

      {
        using preSortFc = await openSession(w1.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const preSorted = requireOpenStream(
          await openStream(preSortFc, { shuffleKey: presortKey, fileName: '0-0-0', startIndex: 0, endIndex: 1 }, ctx.timeoutMs),
          'Pre-crash sort OpenStream failed',
        );
        const preSortedBatches = parseBatches(await readAllChunks(preSortFc, preSorted, ctx.timeoutMs));
        assert(preSortedBatches.length === 1 && preSortedBatches[0].mapId === 0, 'Pre-crash sort [0,1) mismatch');
      }

      assertStatus(
        (await destroyWorkerSlots(w1.ports.rpc, { shuffleKey: destroyedKey, primaryLocations: ['0-0'] })).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots(committed before immediate SIGKILL)',
      );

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
        id: 'worker-after-sync-crash',
        prefix: 'worker',
        storageDir,
        recoveryDir,
        ports: w1.ports,
        extraProps: recoveryProps,
      });

      {
        using fc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const presortOpen = requireOpenStream(
          await openStream(fc, { shuffleKey: presortKey, fileName: '0-0-0', startIndex: 2, endIndex: 3 }, ctx.timeoutMs),
          'Recovered pre-sorted reduce partition [2,3) failed',
        );
        const presortBatches = parseBatches(await readAllChunks(fc, presortOpen, ctx.timeoutMs));
        assert(presortBatches.length === 1 && presortBatches[0].mapId === 2, 'Recovered pre-sorted [2,3) mismatch');
        assert(
          !(await openStream(fc, { shuffleKey: destroyedKey, fileName: '0-0-0' }, ctx.timeoutMs)).ok,
          `Destroyed partition ${destroyedKey} resurrected from recovery DB after immediate SIGKILL`,
        );
      }

      {
        using mapFc = await openSession(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const mapOpen = requireOpenStream(
          await openStream(mapFc, { shuffleKey: mapKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 4 }, ctx.timeoutMs),
          'Committed map partition lost after immediate SIGKILL',
        );
        const { data: mapRecovered } = await drainCreditStream(mapFc, mapOpen.streamId, ctx.timeoutMs);
        assert(mapRecovered.includes(mapSub1), 'Recovered map partition missing subpartition 1 payload');
        assert(!mapRecovered.includes(mapSub0), 'Recovered map partition leaked subpartition 0 payload');

        const segOpen = requireOpenStream(
          await openStream(mapFc, { shuffleKey: segMapKey, fileName: '0-0-0', startIndex: 0, endIndex: 0, initialCredit: 4 }, ctx.timeoutMs),
          'Committed segment-granular map partition lost after immediate SIGKILL',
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
        assert(segAll.includes(seg0Payload) && segAll.includes(seg1Payload), 'Recovered segment-granular map partition missing segment payloads');
      }

      assertNoMasterValidationErrors(ctx);
      return 'immediate zero-delay SIGKILL sync recovery (pre-sorted, map, segment-map, destroyed non-resurrection) verified';
    },
  },
  {
    id: 'hardening-deterministic-sasl-rejection',
    suite: 'hardening',
    tags: ['hardening', 'security', 'sasl'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const appId = 'oracle-hardening-sasl';
      const secret = 'hardening-secret-1';
      const otherApp = 'oracle-hardening-other';
      const otherSecret = 'hardening-secret-2';
      ctx.masters.setApplicationMeta(appId, secret);
      ctx.masters.setApplicationMeta(otherApp, otherSecret);

      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: { 'celeborn.auth.enabled': 'true' },
      });

      const shuffleId = 42;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus(
        (
          await reserveSlots(
            worker.ports.rpc,
            { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] },
            { sasl: { appId, secret }, timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(hardening SASL)',
      );

      let unauthRejected = false;
      try {
        using unauthPush = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        const res = await pushData(unauthPush, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, Buffer.from('unauth')) }, 1500);
        if (res.status !== STATUS_CODE.SUCCESS) unauthRejected = true;
      } catch (error) {
        assertDeterministicAuthReject(error, 'Unauthenticated PushData');
        unauthRejected = true;
      }
      assert(unauthRejected, 'Unauthenticated PushData was not deterministically rejected');

      let crossRejected = false;
      try {
        using crossPush = await openSession(worker.ports.push, { sasl: { appId: otherApp, secret: otherSecret }, timeoutMs: ctx.timeoutMs });
        const res = await pushData(crossPush, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 77, Buffer.from('cross')) }, 1500);
        if (res.status !== STATUS_CODE.SUCCESS) crossRejected = true;
      } catch (error) {
        assertDeterministicAuthReject(error, 'Cross-app PushData');
        crossRejected = true;
      }
      assert(crossRejected, 'Cross-app PushData was not deterministically rejected');
      assertNoMasterValidationErrors(ctx);
      return 'deterministic non-timeout SASL rejection for unauthenticated and cross-app PushData verified';
    },
  },
  {
    id: 'hardening-remote-multipart-abort',
    suite: 'hardening',
    tags: ['hardening', 'storage', 's3', 'oss'],
    async run(ctx) {
      assert(ctx.mockS3, 'Mock S3/OSS loopback listener is required');
      for (const config of [
        {
          label: 'S3',
          appId: 'oracle-hardening-s3-abort',
          shuffleId: 43,
          storageType: STORAGE_TYPE.S3,
          storageMask: STORAGE_MASK.S3,
          extraProps: (port: number) => ({
            'celeborn.storage.availableTypes': 'S3',
            'celeborn.storage.s3.dir': 's3a://celeborn-oracle/shuffle',
            'celeborn.storage.s3.endpoint.region': 'us-east-1',
            'celeborn.worker.flusher.s3.buffer.size': '8k',
            'celeborn.hadoop.fs.s3a.endpoint': `http://127.0.0.1:${port}`,
            'celeborn.hadoop.fs.s3a.path.style.access': 'true',
            'celeborn.hadoop.fs.s3a.access.key': 'oracle-access-key',
            'celeborn.hadoop.fs.s3a.secret.key': 'oracle-secret-key',
            'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
          }),
        },
        {
          label: 'OSS',
          appId: 'oracle-hardening-oss-abort',
          shuffleId: 44,
          storageType: STORAGE_TYPE.OSS,
          storageMask: STORAGE_MASK.OSS,
          extraProps: (port: number) => ({
            'celeborn.storage.availableTypes': 'OSS',
            'celeborn.storage.oss.dir': 'oss://celeborn-oracle/shuffle',
            'celeborn.storage.oss.endpoint': `http://127.0.0.1:${port}`,
            'celeborn.storage.oss.access.key': 'oracle-oss-key',
            'celeborn.storage.oss.secret.key': 'oracle-oss-secret',
            'celeborn.worker.flusher.oss.buffer.size': '8k',
            'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
          }),
        },
      ]) {
        ctx.mockS3.reset();
        await using cluster = createClusterHarness(ctx);
        const worker = await cluster.startWorker({
          id: `worker-${config.label.toLowerCase()}`,
          prefix: 'worker',
          extraProps: config.extraProps(ctx.mockS3.port),
        });
        const shuffleKey = `${config.appId}-${config.shuffleId}`;
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: config.appId,
              shuffleId: config.shuffleId,
              primaryLocations: [
                makePartitionLocation(worker, {
                  id: 0,
                  storageInfo: { type: config.storageType, availableStorageTypes: config.storageMask },
                }),
              ],
              availableStorageTypes: config.storageMask,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          `ReserveSlots(${config.label} abort)`,
        );
        {
          using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload(`${config.label}-abort`, 12288)) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            `PushData(${config.label} abort)`,
          );
        }
        assertStatus(
          (await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['0-0'] })).status,
          STATUS_CODE.SUCCESS,
          `DestroyWorkerSlots(${config.label} abort)`,
        );
        const stats = ctx.mockS3.stats();
        assert(
          stats.multipartAborted >= 1,
          `Expected DestroyWorkerSlots to abort ${config.label} multipart upload (multipartAborted=${stats.multipartAborted})`,
        );
      }
      assertNoMasterValidationErrors(ctx);
      return 'DestroyWorkerSlots explicit S3 and OSS multipart abort verified';
    },
  },
];
