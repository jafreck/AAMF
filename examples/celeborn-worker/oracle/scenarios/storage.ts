import { chmod, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { requestSlots } from '../client/master-client.ts';
import { openSession } from '../client/session.ts';
import {
  commitFiles,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, listFilesRecursive, requireOpenStream, waitFor } from '../harness/assert.ts';
import { assertProcessAlive, createClusterHarness, makePartitionLocation, matchWorkerEntry } from '../harness/cluster.ts';
import { buildBatch, deterministicPayload } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import { PROMETHEUS_METRICS_PROPS, memoryEvictionProps, runMemoryEvictionFlow } from './storage-helpers.ts';
import type { Scenario } from './types.ts';

function parseDiskEntries(diskInfos: Record<string, unknown> | undefined): Array<{ mountPoint: string; storageType: number; healthy: boolean }> {
  if (!diskInfos) return [];
  return Object.entries(diskInfos).map(([mountPoint, raw]) => {
    const desc = String(raw);
    const storageType = /storageType:\s*SSD\b/.test(desc) ? STORAGE_TYPE.SSD : STORAGE_TYPE.HDD;
    const healthy = /status:\s*HEALTHY\b/.test(desc);
    return { mountPoint, storageType, healthy };
  });
}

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
      return 'MEMORY/SSD/HDD tiering (SSD preferred over HDD), direct memory read, eviction to SSD, and eviction metrics verified';
    },
  },
  {
    id: 'storage-disk-monitor-and-routing',
    suite: 'core',
    tags: ['storage', 'disk'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const baseDir = await cluster.ensureWorkDir();
      const ssdDir = join(baseDir, 'disk-ssd');
      const hddDir = join(baseDir, 'disk-hdd');
      await mkdir(ssdDir, { recursive: true });
      await mkdir(hddDir, { recursive: true });

      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        master,
        storageDir: ssdDir,
        extraProps: {
          'celeborn.worker.storage.dirs': `${ssdDir}:disktype=SSD,${hddDir}:disktype=HDD`,
          'celeborn.worker.monitor.disk.enabled': 'true',
          'celeborn.worker.monitor.disk.check.interval': '100ms',
          'celeborn.worker.monitor.disk.checklist': 'readwrite',
          'celeborn.worker.heartbeat.timeout': '2000',
        },
      });

      const entry = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
      const disks = parseDiskEntries(entry?.diskInfos);
      assert(disks.length >= 1, `Expected >=1 disk on Master /api/v1/workers, got ${disks.length}`);
      const hasMultiMount = disks.length >= 2;
      const ssdDisk = disks.find(d => d.storageType === STORAGE_TYPE.SSD) ?? disks[0];
      const hddDisk = disks.find(d => d.storageType === STORAGE_TYPE.HDD) ?? disks[disks.length - 1];

      const appId = 'oracle-disk-routing';
      const shuffleId = 29;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus(
        (
          await requestSlots(
            master.ports.rpc,
            { applicationId: appId, shuffleId, partitionIdList: [0, 1], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(disk routing)',
      );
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

      const checkAlive = () => {
        assertProcessAlive(master);
        assertProcessAlive(worker);
      };
      if (hasMultiMount) {
        await setDirTreeMode(hddDir, 0o555, true);
        try {
          await waitFor(
            async () => {
              const current = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
              return parseDiskEntries(current?.diskInfos).some(d => !d.healthy);
            },
            {
              timeoutMs: Math.min(ctx.timeoutMs, 15000),
              intervalMs: 150,
              description: 'Master /api/v1/workers reporting non-healthy disk status for read-only disk',
              checkAlive,
            },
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
          await waitFor(
            async () => {
              const current = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
              return parseDiskEntries(current?.diskInfos).some(d => !d.healthy);
            },
            {
              timeoutMs: Math.min(ctx.timeoutMs, 15000),
              intervalMs: 150,
              description: 'Master /api/v1/workers reporting non-healthy disk status for read-only single mount',
              checkAlive,
            },
          );
        } finally {
          await setDirTreeMode(ssdDir, 0o755, false);
          await setDirTreeMode(hddDir, 0o755, false);
        }
        await waitFor(
          async () => {
            const current = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
            const currentDisks = parseDiskEntries(current?.diskInfos);
            return currentDisks.length >= 1 && currentDisks.every(d => d.healthy);
          },
          {
            timeoutMs: Math.min(ctx.timeoutMs, 15000),
            intervalMs: 150,
            description: 'Master /api/v1/workers recovering disk status to HEALTHY after permissions restored',
            checkAlive,
          },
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
      return hasMultiMount
        ? 'multi-disk SSD/HDD mount routing, DiskMonitor unhealthy disk detection on live Master, and healthy-disk resilience verified'
        : 'explicit mountPoint routing, DiskMonitor unhealthy/healthy transition on live Master, and recovery verified on single-mount host';
    },
  },
];
