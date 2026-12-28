import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { httpRequest, openSession } from '../client/session.ts';
import {
  commitFiles,
  destroyWorkerSlots,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
  sendBufferStreamEnd,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, listFilesRecursive, requireOpenStream, waitFor } from '../harness/assert.ts';
import { assertNoMasterValidationErrors, createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import { StreamType } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

export const STORAGE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'memory-hdd-ssd-tiering',
    suite: 'core',
    tags: ['storage', 'tiering', 'memory'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const baseDir = await cluster.ensureWorkDir();
      const ssdDir = join(baseDir, 'tier-ssd');
      const hddDir = join(baseDir, 'tier-hdd');
      await mkdir(ssdDir, { recursive: true });
      await mkdir(hddDir, { recursive: true });

      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        storageDir: ssdDir,
        extraProps: {
          'celeborn.worker.storage.dirs': `${ssdDir}:disktype=SSD,${hddDir}:disktype=HDD`,
          'celeborn.storage.availableTypes': 'MEMORY,SSD,HDD',
          'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
          'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
          'celeborn.worker.directMemoryRatioToResume': '0.7',
          'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
          'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
          'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
          'celeborn.worker.storage.createFilePolicy': 'MEMORY,SSD,HDD',
          'celeborn.worker.storage.evictFilePolicy': 'MEMORY,SSD,HDD',
          'celeborn.metrics.enabled': 'true',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        },
      });

      const appId = 'oracle-tiering';
      const shuffleId = 6;
      const shuffleKey = `${appId}-${shuffleId}`;
      const storageInfo = {
        type: STORAGE_TYPE.MEMORY,
        mountPoint: worker.mountPoint ?? '/',
        availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
      };
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [
              makePartitionLocation(worker, { id: 0, storageInfo }),
              makePartitionLocation(worker, { id: 1, storageInfo }),
            ],
            availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(tiering)',
      );

      const smallBatch = buildBatch(0, 0, 0, deterministicPayload('mem-small', 1024));
      const largeBatchA = buildBatch(0, 0, 1, deterministicPayload('evict-large-a', 20480));
      const largeBatchB = buildBatch(0, 0, 2, deterministicPayload('evict-large-b', 12288));

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: smallBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(small memory)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchA }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(large evict part A)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchB }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(large evict part B)');
      }

      const commit = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0', '1-0'],
        mapAttempts: [0],
        epoch: 1,
      });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(tiering)');
      const smallStorage = commit.committedPrimaryStorageInfos['0-0'];
      assert(smallStorage?.type === STORAGE_TYPE.MEMORY, `Expected 0-0 type MEMORY (${STORAGE_TYPE.MEMORY}), got ${smallStorage?.type}`);
      const largeStorage = commit.committedPrimaryStorageInfos['1-0'];
      assert(
        largeStorage?.type === STORAGE_TYPE.SSD || largeStorage?.type === STORAGE_TYPE.HDD,
        `Expected 1-0 type SSD (${STORAGE_TYPE.SSD}) or HDD (${STORAGE_TYPE.HDD}), got ${largeStorage?.type}`,
      );

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const open0 = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(small) failed');
        assertBytesEqual(smallBatch, await readAllChunks(fc, open0, ctx.timeoutMs), 'memory-resident partition');

        const open1 = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '1-0-0' }, ctx.timeoutMs), 'OpenStream(evicted) failed');
        assertBytesEqual(Buffer.concat([largeBatchA, largeBatchB]), await readAllChunks(fc, open1, ctx.timeoutMs), 'evicted partition');
      }

      const diskFiles = [...(await listFilesRecursive(ssdDir)), ...(await listFilesRecursive(hddDir))];
      assert(diskFiles.length >= 1, 'Expected evicted partition file on SSD/HDD disk tier');

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
      const evicted = parsePrometheusMetrics(prom.body).find(
        s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedLocalFileCount_Value',
      );
      assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted file metric >= 1');
      assertNoMasterValidationErrors(ctx);
      return 'MEMORY/SSD/HDD tiering, direct memory read, eviction to disk, and eviction metrics verified';
    },
  },
  {
    id: 'remote-storage-s3-multipart',
    suite: 'core',
    tags: ['storage', 's3'],
    async run(ctx) {
      assert(ctx.mockS3, 'Mock S3 loopback listener is required for remote-storage-s3-multipart');
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: {
          'celeborn.storage.availableTypes': 'S3',
          'celeborn.storage.s3.dir': 's3a://celeborn-oracle/shuffle',
          'celeborn.storage.s3.endpoint.region': 'us-east-1',
          'celeborn.worker.flusher.s3.buffer.size': '8k',
          'celeborn.hadoop.fs.s3a.endpoint': `http://127.0.0.1:${ctx.mockS3.port}`,
          'celeborn.hadoop.fs.s3a.path.style.access': 'true',
          'celeborn.hadoop.fs.s3a.access.key': 'oracle-access-key',
          'celeborn.hadoop.fs.s3a.secret.key': 'oracle-secret-key',
          'celeborn.worker.heartbeat.timeout': '2000',
        },
      });

      const appId = 'oracle-s3';
      const shuffleId = 14;
      const shuffleKey = `${appId}-${shuffleId}`;
      const s3Storage = { type: STORAGE_TYPE.S3, availableStorageTypes: STORAGE_MASK.S3 };
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [
              makePartitionLocation(worker, { id: 0, storageInfo: s3Storage }),
              makePartitionLocation(worker, { id: 1, storageInfo: s3Storage }),
            ],
            availableStorageTypes: STORAGE_MASK.S3,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(S3)',
      );

      const batch0 = buildBatch(0, 0, 0, deterministicPayload('s3-part-0', 10240));
      const batch1 = buildBatch(0, 0, 1, deterministicPayload('s3-part-1', 10240));
      const abortBatch = buildBatch(0, 0, 2, deterministicPayload('s3-abort-part', 10240));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch0 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(S3 batch0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch1 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(S3 batch1)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: abortBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(S3 abort target 1-0)');
      }

      assertStatus(
        (await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['1-0'] })).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots(S3 multipart abort)',
      );

      const commit = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0'],
        mapAttempts: [0],
        epoch: 1,
      });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(S3)');

      const stats = ctx.mockS3.stats();
      assert(
        !stats.objectKeys.some(k => k.endsWith('/1-0-0')),
        `Destroyed S3 slot 1-0 must not be finalized in remote storage (keys=${JSON.stringify(stats.objectKeys)})`,
      );
      if (ctx.subjectKind === 'rust') {
        assert(
          stats.multipartAborted >= 1,
          `Expected DestroyWorkerSlots to abort S3 multipart upload for 1-0 (multipartAborted=${stats.multipartAborted})`,
        );
      }
      assert(
        stats.objectKeys.length > 0 && stats.multipartCompleted >= 1 && stats.partsUploaded >= 2,
        `Expected S3 multipart upload (>=1 completed, >=2 parts); stats=${JSON.stringify({
          multipartCompleted: stats.multipartCompleted,
          partsUploaded: stats.partsUploaded,
          singlePuts: stats.singlePuts,
          objectKeys: stats.objectKeys,
        })}`,
      );
      const s3Info = commit.committedPrimaryStorageInfos['0-0'];
      assert(s3Info?.type === STORAGE_TYPE.S3, `Expected 0-0 type S3 (${STORAGE_TYPE.S3}), got ${s3Info?.type}`);

      const expectedBytes = Buffer.concat([batch0, batch1]);
      const dataObjectKey = stats.objectKeys.find(k => k.endsWith('/0-0-0'));
      assert(dataObjectKey, `Expected uploaded S3 data object ending in /0-0-0; keys=${JSON.stringify(stats.objectKeys)}`);
      const s3Get = await httpRequest(ctx.mockS3.port, { path: `/${dataObjectKey}` }, ctx.timeoutMs);
      assert(s3Get.status === 200, `GET /${dataObjectKey} from mock S3 failed with ${s3Get.status}`);
      const dataObject = stats.objects.get(dataObjectKey);
      assert(dataObject !== undefined, `Missing uploaded S3 object data for ${dataObjectKey}`);
      assertBytesEqual(expectedBytes, dataObject.data, 'S3 uploaded object bytes');

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(S3) failed');
        if (opened.numChunks > 0) {
          assertBytesEqual(expectedBytes, await readAllChunks(fc, opened, ctx.timeoutMs), 'S3 committed partition bytes');
        } else {
          sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
        }
      }

      ctx.masters.addExpiredShuffle(shuffleKey);
      await waitFor(
        () => {
          const cur = ctx.mockS3!.stats();
          return cur.deletes >= 1 && !cur.objectKeys.some(k => k.endsWith('/0-0-0'));
        },
        {
          timeoutMs: 8000,
          description: `Expired shuffle ${shuffleKey} S3 data object deletion from remote storage`,
        },
      );
      assertNoMasterValidationErrors(ctx);
      return `S3 remote storage verified (multipart=${stats.multipartCompleted}, parts=${stats.partsUploaded}, aborted=${stats.multipartAborted}, expiry deleted)`;
    },
  },
  {
    id: 'remote-storage-oss-multipart',
    suite: 'core',
    tags: ['storage', 'oss'],
    async run(ctx) {
      assert(ctx.mockS3, 'Mock S3/OSS loopback listener is required for remote-storage-oss-multipart');
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: {
          'celeborn.storage.availableTypes': 'OSS',
          'celeborn.storage.oss.dir': 'oss://celeborn-oracle/shuffle',
          'celeborn.storage.oss.endpoint': `http://127.0.0.1:${ctx.mockS3.port}`,
          'celeborn.storage.oss.access.key': 'oracle-oss-key',
          'celeborn.storage.oss.secret.key': 'oracle-oss-secret',
          'celeborn.worker.flusher.oss.buffer.size': '8k',
          'celeborn.worker.heartbeat.timeout': '2000',
        },
      });

      const appId = 'oracle-oss';
      const shuffleId = 21;
      const shuffleKey = `${appId}-${shuffleId}`;
      const ossStorage = { type: STORAGE_TYPE.OSS, availableStorageTypes: STORAGE_MASK.OSS };
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [
              makePartitionLocation(worker, { id: 0, storageInfo: ossStorage }),
              makePartitionLocation(worker, { id: 1, storageInfo: ossStorage }),
            ],
            availableStorageTypes: STORAGE_MASK.OSS,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(OSS)',
      );

      const batch0 = buildBatch(0, 0, 0, deterministicPayload('oss-part-0', 10240));
      const batch1 = buildBatch(0, 0, 1, deterministicPayload('oss-part-1', 10240));
      const abortBatch = buildBatch(0, 0, 2, deterministicPayload('oss-abort-part', 10240));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch0 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(OSS batch0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch1 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(OSS batch1)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: abortBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(OSS abort target 1-0)');
      }

      assertStatus(
        (await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['1-0'] })).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots(OSS multipart abort)',
      );

      const commit = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0'],
        mapAttempts: [0],
        epoch: 1,
      });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(OSS)');

      const stats = ctx.mockS3.stats();
      assert(
        !stats.objectKeys.some(k => k.endsWith('/1-0-0')),
        `Destroyed OSS slot 1-0 must not be finalized in remote storage (keys=${JSON.stringify(stats.objectKeys)})`,
      );
      if (ctx.subjectKind === 'rust') {
        assert(
          stats.multipartAborted >= 1,
          `Expected DestroyWorkerSlots to abort OSS multipart upload for 1-0 (multipartAborted=${stats.multipartAborted})`,
        );
      }
      assert(
        stats.objectKeys.length > 0 && stats.multipartCompleted >= 1 && stats.partsUploaded >= 2,
        `Expected OSS multipart upload (>=1 completed, >=2 parts); stats=${JSON.stringify({
          multipartCompleted: stats.multipartCompleted,
          partsUploaded: stats.partsUploaded,
          singlePuts: stats.singlePuts,
          objectKeys: stats.objectKeys,
        })}`,
      );
      const ossInfo = commit.committedPrimaryStorageInfos['0-0'];
      assert(ossInfo?.type === STORAGE_TYPE.OSS, `Expected 0-0 type OSS (${STORAGE_TYPE.OSS}), got ${ossInfo?.type}`);

      const expectedBytes = Buffer.concat([batch0, batch1]);
      const dataObjectKey = stats.objectKeys.find(k => k.endsWith('/0-0-0'));
      assert(dataObjectKey, `Expected uploaded OSS data object ending in /0-0-0; keys=${JSON.stringify(stats.objectKeys)}`);
      const dataObject = stats.objects.get(dataObjectKey);
      assert(dataObject !== undefined, `Missing uploaded OSS object data for ${dataObjectKey}`);
      assertBytesEqual(expectedBytes, dataObject.data, 'OSS uploaded object bytes');

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(OSS) failed');
        if (opened.numChunks > 0) {
          assertBytesEqual(expectedBytes, await readAllChunks(fc, opened, ctx.timeoutMs), 'OSS committed partition bytes');
        } else {
          sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
        }
      }

      ctx.masters.addExpiredShuffle(shuffleKey);
      await waitFor(
        () => {
          const cur = ctx.mockS3!.stats();
          return cur.deletes >= 1 && !cur.objectKeys.some(k => k.endsWith('/0-0-0'));
        },
        {
          timeoutMs: 8000,
          description: `Expired shuffle ${shuffleKey} OSS data object deletion from remote storage`,
        },
      );
      assertNoMasterValidationErrors(ctx);
      return `OSS remote storage verified (multipart=${stats.multipartCompleted}, parts=${stats.partsUploaded}, aborted=${stats.multipartAborted}, expiry deleted)`;
    },
  },
  {
    id: 'storage-disk-monitor-and-routing',
    suite: 'core',
    tags: ['storage', 'disk'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const baseDir = await cluster.ensureWorkDir();
      const ssdDir = join(baseDir, 'disk-ssd');
      const hddDir = join(baseDir, 'disk-hdd');
      await mkdir(ssdDir, { recursive: true });
      await mkdir(hddDir, { recursive: true });

      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        storageDir: ssdDir,
        extraProps: {
          'celeborn.worker.storage.dirs': `${ssdDir}:disktype=SSD,${hddDir}:disktype=HDD`,
          'celeborn.worker.disk.monitor.enabled': 'true',
          'celeborn.worker.disk.monitor.checkInterval': '100ms',
          'celeborn.worker.heartbeat.timeout': '2000',
        },
      });

      const reg = ctx.masters.registrationsFor('master').find(r => r.rpcPort === worker.ports.rpc);
      assert(reg !== undefined && reg.disks.length >= 1, `Expected >=1 disk in PbRegisterWorker, got ${reg?.disks.length ?? 0}`);
      if (ctx.subjectKind === 'rust') {
        assert(reg.disks.length >= 2, `Expected >=2 disks in PbRegisterWorker on Rust worker, got ${reg.disks.length}`);
      }
      const hasMultiMount = reg.disks.length >= 2;
      const ssdDisk = reg.disks.find(d => d.storageType === STORAGE_TYPE.SSD) ?? reg.disks[0];
      const hddDisk = reg.disks.find(d => d.storageType === STORAGE_TYPE.HDD) ?? reg.disks[reg.disks.length - 1];

      const appId = 'oracle-disk-routing';
      const shuffleId = 29;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [
              makePartitionLocation(worker, {
                id: 0,
                storageInfo: { type: ssdDisk.storageType, mountPoint: ssdDisk.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
              }),
              makePartitionLocation(worker, {
                id: 1,
                storageInfo: { type: hddDisk.storageType, mountPoint: hddDisk.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
              }),
            ],
            availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(mount routing)',
      );

      const ssdBatch = buildBatch(0, 0, 0, deterministicPayload('ssd-routed', 2048));
      const hddBatch = buildBatch(0, 0, 0, deterministicPayload('hdd-routed', 2048));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: ssdBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(disk 0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: hddBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(disk 1)');
      }
      const commit = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0', '1-0'],
        mapAttempts: [0],
        epoch: 1,
      });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(disk routing)');
      assert(
        commit.committedPrimaryStorageInfos['0-0']?.type === ssdDisk.storageType,
        `Expected 0-0 on storageType=${ssdDisk.storageType}, got ${commit.committedPrimaryStorageInfos['0-0']?.type}`,
      );
      assert(
        commit.committedPrimaryStorageInfos['1-0']?.type === hddDisk.storageType,
        `Expected 1-0 on storageType=${hddDisk.storageType}, got ${commit.committedPrimaryStorageInfos['1-0']?.type}`,
      );

      if (hasMultiMount) {
        await chmod(hddDir, 0o555);
        try {
          await ctx.masters.waitFor(
            () =>
              ctx.masters!
                .heartbeatsFor('master')
                .some(hb => hb.rpcPort === worker.ports.rpc && hb.disks.some(d => d.status !== 0)),
            Math.min(ctx.timeoutMs, 10000),
            'HeartbeatFromWorker reporting non-healthy disk status for read-only disk',
          );
          assertStatus(
            (
              await reserveSlots(worker.ports.rpc, {
                applicationId: appId,
                shuffleId: 30,
                primaryLocations: [
                  makePartitionLocation(worker, {
                    id: 0,
                    storageInfo: { type: ssdDisk.storageType, mountPoint: ssdDisk.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
                  }),
                ],
              })
            ).status,
            STATUS_CODE.SUCCESS,
            'ReserveSlots on remaining healthy disk',
          );
        } finally {
          await chmod(hddDir, 0o755);
        }
      }
      assertNoMasterValidationErrors(ctx);
      return hasMultiMount
        ? 'multi-disk SSD/HDD mount routing, DiskMonitor unhealthy disk detection in heartbeats, and healthy-disk resilience verified'
        : 'explicit mountPoint routing and storageType persistence verified on single-mount host';
    },
  },
  {
    id: 'storage-memory-eviction-to-s3',
    suite: 'core',
    tags: ['storage', 'tiering', 's3'],
    async run(ctx) {
      assert(ctx.mockS3, 'Mock S3 loopback listener required');
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: {
          'celeborn.storage.availableTypes': 'MEMORY,S3',
          'celeborn.storage.s3.dir': 's3a://celeborn-oracle/evict',
          'celeborn.storage.s3.endpoint.region': 'us-east-1',
          'celeborn.hadoop.fs.s3a.endpoint': `http://127.0.0.1:${ctx.mockS3.port}`,
          'celeborn.hadoop.fs.s3a.path.style.access': 'true',
          'celeborn.hadoop.fs.s3a.access.key': 'oracle-access-key',
          'celeborn.hadoop.fs.s3a.secret.key': 'oracle-secret-key',
          'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
          'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
          'celeborn.worker.directMemoryRatioToResume': '0.7',
          'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
          'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
          'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
          'celeborn.worker.storage.createFilePolicy': 'MEMORY,S3',
          'celeborn.worker.storage.evictFilePolicy': 'MEMORY,S3',
        },
      });
      const appId = 'oracle-mem-s3';
      const shuffleId = 31;
      const shuffleKey = `${appId}-${shuffleId}`;
      const mask = STORAGE_MASK.MEMORY | STORAGE_MASK.S3;
      const memInfo = { type: STORAGE_TYPE.MEMORY, mountPoint: '', availableStorageTypes: mask };
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [
              makePartitionLocation(worker, { id: 0, storageInfo: memInfo }),
              makePartitionLocation(worker, { id: 1, storageInfo: memInfo }),
            ],
            availableStorageTypes: mask,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(MEMORY,S3)',
      );
      const small = buildBatch(0, 0, 0, deterministicPayload('mem-s3-small', 1024));
      const largeA = buildBatch(0, 0, 1, deterministicPayload('mem-s3-large-a', 20480));
      const largeB = buildBatch(0, 0, 2, deterministicPayload('mem-s3-large-b', 12288));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: small }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(small MEMORY)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeA }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(large A)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeB }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(large B)');
      }
      const commit = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0', '1-0'], mapAttempts: [0], epoch: 1 });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(MEMORY,S3)');
      assert(commit.committedPrimaryStorageInfos['0-0']?.type === STORAGE_TYPE.MEMORY, 'Small partition should remain in MEMORY');
      assert(commit.committedPrimaryStorageInfos['1-0']?.type === STORAGE_TYPE.S3, 'Large partition should evict to S3');

      const stats = ctx.mockS3.stats();
      const evictedKey = stats.objectKeys.find(k => k.endsWith('/1-0-0'));
      assert(evictedKey !== undefined, `Expected evicted object /1-0-0 in S3, got ${JSON.stringify(stats.objectKeys)}`);
      assertBytesEqual(Buffer.concat([largeA, largeB]), stats.objects.get(evictedKey)!.data, 'MEMORY->S3 evicted object bytes');
      assertNoMasterValidationErrors(ctx);
      return 'MEMORY->S3 multi-tier eviction (small in MEMORY, large evicted to S3) verified';
    },
  },
];
