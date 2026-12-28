import { chmod, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openSession } from '../client/session.ts';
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
import { signAwsV4Headers } from '../harness/aws-sigv4.ts';
import { type OracleContext, assertNoMasterValidationErrors, createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { buildBatch, deterministicPayload } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import { StreamType } from '../wire/transport.ts';
import { PROMETHEUS_METRICS_PROPS, memoryEvictionProps, runMemoryEvictionFlow } from './storage-helpers.ts';
import type { Scenario } from './types.ts';

async function setDirTreeMode(root: string, mode: number, bottomUp: boolean): Promise<void> {
  if (!bottomUp) await chmod(root, mode);
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await setDirTreeMode(join(root, entry.name), mode, bottomUp);
    }
  }
  if (bottomUp) await chmod(root, mode);
}

interface RemoteMultipartConfig {
  label: 'S3' | 'OSS';
  appId: string;
  shuffleId: number;
  storageType: number;
  storageMask: number;
  extraProps: (mockS3Port: number) => Record<string, string>;
  verifySignedGet?: { region: string; accessKey: string; secretKey: string };
}

async function runRemoteMultipartScenario(ctx: OracleContext, config: RemoteMultipartConfig): Promise<string> {
  assert(ctx.mockS3, `Mock S3/OSS loopback listener is required for ${config.label} multipart scenario`);
  assert(ctx.masters, 'Mock masters required');
  await using cluster = createClusterHarness(ctx);
  const worker = await cluster.startWorker({
    id: 'worker',
    prefix: 'worker',
    extraProps: config.extraProps(ctx.mockS3.port),
  });

  const shuffleKey = `${config.appId}-${config.shuffleId}`;
  const remoteStorage = { type: config.storageType, availableStorageTypes: config.storageMask };
  assertStatus(
    (
      await reserveSlots(worker.ports.rpc, {
        applicationId: config.appId,
        shuffleId: config.shuffleId,
        primaryLocations: [
          makePartitionLocation(worker, { id: 0, storageInfo: remoteStorage }),
          makePartitionLocation(worker, { id: 1, storageInfo: remoteStorage }),
        ],
        availableStorageTypes: config.storageMask,
      })
    ).status,
    STATUS_CODE.SUCCESS,
    `ReserveSlots(${config.label})`,
  );

  const tag = config.label.toLowerCase();
  const batch0 = buildBatch(0, 0, 0, deterministicPayload(`${tag}-part-0`, 10240));
  const batch1 = buildBatch(0, 0, 1, deterministicPayload(`${tag}-part-1`, 10240));
  const abortBatch = buildBatch(0, 0, 2, deterministicPayload(`${tag}-abort-part`, 10240));
  {
    using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch0 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, `PushData(${config.label} batch0)`);
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch1 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, `PushData(${config.label} batch1)`);
    assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: abortBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, `PushData(${config.label} abort target 1-0)`);
  }

  assertStatus(
    (await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['1-0'] })).status,
    STATUS_CODE.SUCCESS,
    `DestroyWorkerSlots(${config.label} multipart abort)`,
  );

  const commit = await commitFiles(worker.ports.rpc, {
    applicationId: config.appId,
    shuffleId: config.shuffleId,
    primaryIds: ['0-0'],
    mapAttempts: [0],
    epoch: 1,
  });
  assertStatus(commit.status, STATUS_CODE.SUCCESS, `CommitFiles(${config.label})`);

  const stats = ctx.mockS3.stats();
  assert(
    stats.objectKeys.length > 0 && stats.multipartCompleted >= 1 && stats.partsUploaded >= 2,
    `Expected ${config.label} multipart upload (>=1 completed, >=2 parts); stats=${JSON.stringify({
      multipartCompleted: stats.multipartCompleted,
      partsUploaded: stats.partsUploaded,
      singlePuts: stats.singlePuts,
      objectKeys: stats.objectKeys,
    })}`,
  );
  assert(
    !stats.objectKeys.some(k => k.endsWith('/1-0-0')),
    `Destroyed ${config.label} slot 1-0 must not be finalized in remote storage (keys=${JSON.stringify(stats.objectKeys)})`,
  );
  if (ctx.subjectKind === 'rust') {
    assert(
      stats.multipartAborted >= 1,
      `Expected DestroyWorkerSlots to abort ${config.label} multipart upload for 1-0 (multipartAborted=${stats.multipartAborted})`,
    );
  }
  const remoteInfo = commit.committedPrimaryStorageInfos['0-0'];
  assert(
    remoteInfo?.type === config.storageType,
    `Expected 0-0 type ${config.label} (${config.storageType}), got ${remoteInfo?.type}`,
  );

  const expectedBytes = Buffer.concat([batch0, batch1]);
  assert(commit.totalWritten === BigInt(expectedBytes.length), `CommitFiles(${config.label}) totalWritten mismatch: ${commit.totalWritten} != ${expectedBytes.length}`);
  assert(commit.fileCount === 1, `CommitFiles(${config.label}) fileCount expected 1, got ${commit.fileCount}`);
  assert(remoteInfo.fileSize === BigInt(expectedBytes.length), `CommitFiles(${config.label}) storageInfo.fileSize mismatch: ${remoteInfo.fileSize} != ${expectedBytes.length}`);

  const dataObjectKey = stats.objectKeys.find(k => k.endsWith('/0-0-0'));
  assert(dataObjectKey, `Expected uploaded ${config.label} data object ending in /0-0-0; keys=${JSON.stringify(stats.objectKeys)}`);
  if (config.verifySignedGet) {
    const getUrl = new URL(`http://127.0.0.1:${ctx.mockS3.port}/${dataObjectKey}`);
    const getRes = await fetch(getUrl, {
      method: 'GET',
      headers: signAwsV4Headers({
        method: 'GET',
        url: getUrl,
        region: config.verifySignedGet.region,
        accessKey: config.verifySignedGet.accessKey,
        secretKey: config.verifySignedGet.secretKey,
      }),
    });
    assert(getRes.status === 200, `GET /${dataObjectKey} from mock ${config.label} failed with ${getRes.status}`);
  }
  const dataObject = stats.objects.get(dataObjectKey);
  assert(dataObject !== undefined, `Missing uploaded ${config.label} object data for ${dataObjectKey}`);
  assertBytesEqual(expectedBytes, dataObject.data, `${config.label} uploaded object bytes`);

  {
    using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
    const opened = requireOpenStream(
      await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
      `OpenStream(${config.label}) failed`,
    );
    if (opened.numChunks > 0) {
      assertBytesEqual(expectedBytes, await readAllChunks(fc, opened, ctx.timeoutMs), `${config.label} committed partition bytes`);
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
      description: `Expired shuffle ${shuffleKey} ${config.label} data object deletion from remote storage`,
    },
  );
  assertNoMasterValidationErrors(ctx);
  return `${config.label} remote storage verified (multipart=${stats.multipartCompleted}, parts=${stats.partsUploaded}, aborted=${stats.multipartAborted}, expiry deleted)`;
}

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
        extraProps: memoryEvictionProps('MEMORY,SSD,HDD', {
          'celeborn.worker.storage.dirs': `${ssdDir}:disktype=SSD,${hddDir}:disktype=HDD`,
          ...PROMETHEUS_METRICS_PROPS,
        }),
      });

      const { shuffleKey, largeExpected } = await runMemoryEvictionFlow({
        ctx,
        worker,
        appId: 'oracle-tiering',
        shuffleId: 6,
        tagPrefix: 'mem-tier',
        storageMask: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
        mountPoint: worker.mountPoint ?? '/',
        expectedEvictedType: STORAGE_TYPE.SSD,
        largePartBBytes: 12288,
        evictedMetricNames: ['metrics_EvictedFileCount_Value', 'metrics_EvictedLocalFileCount_Value'],
      });

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const open1 = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '1-0-0' }, ctx.timeoutMs),
          'OpenStream(evicted) failed',
        );
        assertBytesEqual(largeExpected, await readAllChunks(fc, open1, ctx.timeoutMs), 'evicted partition');
      }

      const ssdFiles = await listFilesRecursive(ssdDir);
      const diskFiles = [...ssdFiles, ...(await listFilesRecursive(hddDir))];
      assert(diskFiles.length >= 1, 'Expected evicted partition file on SSD disk tier');
      assertNoMasterValidationErrors(ctx);
      return 'MEMORY/SSD/HDD tiering (SSD preferred over HDD), direct memory read, eviction to SSD, and eviction metrics verified';
    },
  },
  {
    id: 'remote-storage-s3-multipart',
    suite: 'core',
    tags: ['storage', 's3'],
    run: ctx =>
      runRemoteMultipartScenario(ctx, {
        label: 'S3',
        appId: 'oracle-s3',
        shuffleId: 14,
        storageType: STORAGE_TYPE.S3,
        storageMask: STORAGE_MASK.S3,
        extraProps: port => ({
          'celeborn.storage.availableTypes': 'S3',
          'celeborn.storage.s3.dir': 's3a://celeborn-oracle/shuffle',
          'celeborn.storage.s3.endpoint.region': 'us-east-1',
          'celeborn.worker.flusher.s3.buffer.size': '8k',
          'celeborn.hadoop.fs.s3a.endpoint': `http://127.0.0.1:${port}`,
          'celeborn.hadoop.fs.s3a.path.style.access': 'true',
          'celeborn.hadoop.fs.s3a.access.key': 'oracle-access-key',
          'celeborn.hadoop.fs.s3a.secret.key': 'oracle-secret-key',
          'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
          'celeborn.worker.heartbeat.timeout': '2000',
        }),
        verifySignedGet: { region: 'us-east-1', accessKey: 'oracle-access-key', secretKey: 'oracle-secret-key' },
      }),
  },
  {
    id: 'remote-storage-oss-multipart',
    suite: 'core',
    tags: ['storage', 'oss'],
    run: ctx =>
      runRemoteMultipartScenario(ctx, {
        label: 'OSS',
        appId: 'oracle-oss',
        shuffleId: 21,
        storageType: STORAGE_TYPE.OSS,
        storageMask: STORAGE_MASK.OSS,
        extraProps: port => ({
          'celeborn.storage.availableTypes': 'OSS',
          'celeborn.storage.oss.dir': 'oss://celeborn-oracle/shuffle',
          'celeborn.storage.oss.endpoint': `http://127.0.0.1:${port}`,
          'celeborn.storage.oss.access.key': 'oracle-oss-key',
          'celeborn.storage.oss.secret.key': 'oracle-oss-secret',
          'celeborn.worker.flusher.oss.buffer.size': '8k',
          'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
          'celeborn.worker.heartbeat.timeout': '2000',
        }),
      }),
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
          'celeborn.worker.monitor.disk.enabled': 'true',
          'celeborn.worker.monitor.disk.check.interval': '100ms',
          'celeborn.worker.monitor.disk.checklist': 'readwrite',
          'celeborn.worker.heartbeat.timeout': '2000',
        },
      });

      const reg = ctx.masters.registrationsFor('master').find(r => r.rpcPort === worker.ports.rpc);
      assert(reg !== undefined && reg.disks.length >= 1, `Expected >=1 disk in PbRegisterWorker, got ${reg?.disks.length ?? 0}`);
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
        await setDirTreeMode(hddDir, 0o555, true);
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
          await setDirTreeMode(hddDir, 0o755, false);
        }
      } else {
        await setDirTreeMode(ssdDir, 0o555, true);
        await setDirTreeMode(hddDir, 0o555, true);
        try {
          await ctx.masters.waitFor(
            () =>
              ctx.masters!
                .heartbeatsFor('master')
                .some(hb => hb.rpcPort === worker.ports.rpc && hb.disks.some(d => d.status !== 0)),
            Math.min(ctx.timeoutMs, 10000),
            'HeartbeatFromWorker reporting non-healthy disk status for read-only single mount',
          );
        } finally {
          await setDirTreeMode(ssdDir, 0o755, false);
          await setDirTreeMode(hddDir, 0o755, false);
        }
        const hbCountBeforeRecover = ctx.masters.heartbeatsFor('master').length;
        await ctx.masters.waitFor(
          () =>
            ctx.masters!
              .heartbeatsFor('master')
              .slice(hbCountBeforeRecover)
              .some(hb => hb.rpcPort === worker.ports.rpc && hb.disks.every(d => d.status === 0)),
          Math.min(ctx.timeoutMs, 10000),
          'HeartbeatFromWorker recovering disk status to HEALTHY after permissions restored',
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
          'ReserveSlots after single-mount disk health recovery',
        );
      }
      assertNoMasterValidationErrors(ctx);
      return hasMultiMount
        ? 'multi-disk SSD/HDD mount routing, DiskMonitor unhealthy disk detection in heartbeats, and healthy-disk resilience verified'
        : 'explicit mountPoint routing, DiskMonitor unhealthy/healthy transition in heartbeats, and recovery verified on single-mount host';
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
        extraProps: memoryEvictionProps('MEMORY,S3', {
          'celeborn.storage.s3.dir': 's3a://celeborn-oracle/evict',
          'celeborn.storage.s3.endpoint.region': 'us-east-1',
          'celeborn.hadoop.fs.s3a.endpoint': `http://127.0.0.1:${ctx.mockS3.port}`,
          'celeborn.hadoop.fs.s3a.path.style.access': 'true',
          'celeborn.hadoop.fs.s3a.access.key': 'oracle-access-key',
          'celeborn.hadoop.fs.s3a.secret.key': 'oracle-secret-key',
        }),
      });
      const { largeExpected } = await runMemoryEvictionFlow({
        ctx,
        worker,
        appId: 'oracle-mem-s3',
        shuffleId: 31,
        tagPrefix: 'mem-s3',
        storageMask: STORAGE_MASK.MEMORY | STORAGE_MASK.S3,
        expectedEvictedType: STORAGE_TYPE.S3,
        largePartBBytes: 12288,
        verifySmallMemoryRead: false,
      });

      const stats = ctx.mockS3.stats();
      const evictedKey = stats.objectKeys.find(k => k.endsWith('/1-0-0'));
      assert(evictedKey !== undefined, `Expected evicted object /1-0-0 in S3, got ${JSON.stringify(stats.objectKeys)}`);
      assertBytesEqual(largeExpected, stats.objects.get(evictedKey)!.data, 'MEMORY->S3 evicted object bytes');
      assertNoMasterValidationErrors(ctx);
      return 'MEMORY->S3 multi-tier eviction (small in MEMORY, large evicted to S3) verified';
    },
  },
];
