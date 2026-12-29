import { chmod, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { requestSlots } from '../client/master-client.ts';
import { httpRequest, openSession } from '../client/session.ts';
import { createShuffleClient } from '../client/shuffle-client.ts';
import {
  commitFiles,
  pushData,
  reserveSlots,
} from '../client/worker-client.ts';
import { assert, assertStatus, listFilesRecursive, waitFor } from '../harness/assert.ts';
import { assertProcessAlive, createClusterHarness, makePartitionLocation, matchWorkerEntry } from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { STATUS_CODE, STORAGE_MASK, STORAGE_TYPE } from '../wire/frame.ts';
import {
  PROMETHEUS_METRICS_PROPS,
  matchesShufflePath,
  memoryEvictionProps,
  verifyMemoryEvictionReads,
  writeMemoryEvictionShuffle,
} from './storage-helpers.ts';
import type { Scenario } from './types.ts';

function parseDiskEntries(diskInfos: Record<string, unknown> | null | undefined): Array<{ mountPoint: string; storageType: number; healthy: boolean }> {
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
    dualClient: true,
    tags: ['storage', 'tiering', 'memory'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const baseDir = await cluster.ensureWorkDir();
      const ssdDir = join(baseDir, 'tier-ssd');
      const hddDir = join(baseDir, 'tier-hdd');
      await mkdir(ssdDir, { recursive: true });
      await mkdir(hddDir, { recursive: true });

      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        master,
        storageDir: ssdDir,
        extraProps: memoryEvictionProps('MEMORY,SSD,HDD', {
          'celeborn.worker.storage.dirs': `${ssdDir}:disktype=SSD,${hddDir}:disktype=HDD`,
          ...PROMETHEUS_METRICS_PROPS,
        }),
      });

      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'NONE',
        availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
        extraProps: { 'celeborn.storage.availableTypes': 'MEMORY,SSD,HDD' },
      });
      const written = await writeMemoryEvictionShuffle(client, {
        shuffleId: 6,
        tagPrefix: 'mem-tier',
      });

      const ssdFiles = await listFilesRecursive(ssdDir);
      const hddFiles = await listFilesRecursive(hddDir);
      assert(
        ssdFiles.some(f => matchesShufflePath(f, written.appId, written.shuffleId) && /(?:^|\/)1-0-0$/.test(f)),
        `Expected evicted partition 1-0-0 on SSD tier, got ssd=${JSON.stringify(ssdFiles)} hdd=${JSON.stringify(hddFiles)}`,
      );
      assert(
        !hddFiles.some(f => matchesShufflePath(f, written.appId, written.shuffleId) && /(?:^|\/)1-0-0$/.test(f)),
        `Expected SSD preferred over HDD for evicted partition 1-0-0, got hdd=${JSON.stringify(hddFiles)}`,
      );
      assert(
        ![...ssdFiles, ...hddFiles].some(f => matchesShufflePath(f, written.appId, written.shuffleId) && /(?:^|\/)0-0-0$/.test(f)),
        `Expected small partition 0-0-0 to remain in MEMORY rather than disk, got ssd=${JSON.stringify(ssdFiles)} hdd=${JSON.stringify(hddFiles)}`,
      );

      await verifyMemoryEvictionReads(client, written);

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
      const evicted = parsePrometheusMetrics(prom.body).find(
        s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedLocalFileCount_Value',
      );
      assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted file metric >= 1');

      await client.cleanupShuffle(written.shuffleId);

      const hddFallbackDir = join(baseDir, 'tier-mem-hdd');
      await mkdir(hddFallbackDir, { recursive: true });
      const fallbackMaster = await cluster.startMaster();
      const fallbackWorker = await cluster.startWorker({
        id: 'worker-mem-hdd',
        prefix: 'worker',
        master: fallbackMaster,
        storageDir: hddFallbackDir,
        extraProps: memoryEvictionProps('MEMORY,HDD', {
          'celeborn.worker.storage.dirs': `${hddFallbackDir}:disktype=HDD`,
          'celeborn.worker.memoryFileStorage.evict.ratio': '0.5',
          ...PROMETHEUS_METRICS_PROPS,
        }),
      });
      await using fallbackClient = await createShuffleClient(ctx, {
        masters: fallbackMaster,
        codec: 'NONE',
        availableStorageTypes: STORAGE_MASK.MEMORY | STORAGE_MASK.LOCAL_DISK,
        extraProps: { 'celeborn.storage.availableTypes': 'MEMORY,HDD' },
      });
      const fallbackWritten = await writeMemoryEvictionShuffle(fallbackClient, {
        shuffleId: 41,
        tagPrefix: 'mem-hdd-fallback',
      });
      const fallbackHddFiles = await listFilesRecursive(hddFallbackDir);
      assert(
        fallbackHddFiles.some(f => matchesShufflePath(f, fallbackWritten.appId, fallbackWritten.shuffleId) && /(?:^|\/)1-0-0$/.test(f)),
        `Expected evicted partition 1-0-0 on HDD tier when SSD absent, got ${JSON.stringify(fallbackHddFiles)}`,
      );
      await verifyMemoryEvictionReads(fallbackClient, fallbackWritten);
      const fallbackProm = await httpRequest(fallbackWorker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(fallbackProm.status === 200, `Expected 200 from /metrics/prometheus, got ${fallbackProm.status}`);
      const fallbackEvicted = parsePrometheusMetrics(fallbackProm.body).find(
        s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedLocalFileCount_Value',
      );
      assert(fallbackEvicted && typeof fallbackEvicted.value === 'number' && fallbackEvicted.value >= 1, 'Expected HDD fallback evicted file metric >= 1');
      await fallbackClient.cleanupShuffle(fallbackWritten.shuffleId);
      return `[${ctx.clientKind}] MEMORY/SSD/HDD tiering (SSD preferred over HDD), MEMORY->HDD fallback, eviction metrics, and byte-exact reads verified`;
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
      const ssdDisk = disks.find(d => d.storageType === STORAGE_TYPE.SSD);
      assert(ssdDisk !== undefined, `Expected explicit :disktype=SSD to register as SSD on Master /api/v1/workers, got ${JSON.stringify(disks)}`);
      const hddDisk = disks.find(d => d.storageType === STORAGE_TYPE.HDD) ?? ssdDisk;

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
          await setDirTreeMode(ssdDir, 0o555, true);
          await waitFor(
            async () => {
              const current = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
              const currentDisks = parseDiskEntries(current?.diskInfos);
              return currentDisks.length >= 1 && currentDisks.every(d => !d.healthy);
            },
            {
              timeoutMs: Math.min(ctx.timeoutMs, 15000),
              intervalMs: 150,
              description: 'Master /api/v1/workers reporting all local disks unhealthy',
              checkAlive,
            },
          );
          assertStatus(
            (
              await reserveSlots(worker.ports.rpc, {
                applicationId: appId,
                shuffleId: 39,
                primaryLocations: [
                  makePartitionLocation(worker, {
                    id: 0,
                    storageInfo: { type: ssdDisk.storageType, mountPoint: ssdDisk.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
                  }),
                ],
                availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
              })
            ).status,
            STATUS_CODE.NO_AVAILABLE_WORKING_DIR,
            'ReserveSlots when all local working dirs are unhealthy',
          );
        } finally {
          await setDirTreeMode(ssdDir, 0o755, false);
          await setDirTreeMode(hddDir, 0o755, false);
        }
      } else {
        await setDirTreeMode(ssdDir, 0o555, true);
        await setDirTreeMode(hddDir, 0o555, true);
        try {
          await waitFor(
            async () => {
              const current = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, worker));
              const currentDisks = parseDiskEntries(current?.diskInfos);
              return currentDisks.length >= 1 && currentDisks.every(d => !d.healthy);
            },
            {
              timeoutMs: Math.min(ctx.timeoutMs, 15000),
              intervalMs: 150,
              description: 'Master /api/v1/workers reporting non-healthy disk status for read-only single mount',
              checkAlive,
            },
          );
          assertStatus(
            (
              await reserveSlots(worker.ports.rpc, {
                applicationId: appId,
                shuffleId: 39,
                primaryLocations: [
                  makePartitionLocation(worker, {
                    id: 0,
                    storageInfo: { type: ssdDisk.storageType, mountPoint: ssdDisk.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
                  }),
                ],
                availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
              })
            ).status,
            STATUS_CODE.NO_AVAILABLE_WORKING_DIR,
            'ReserveSlots when all local working dirs are unhealthy',
          );
        } finally {
          await setDirTreeMode(ssdDir, 0o755, false);
          await setDirTreeMode(hddDir, 0o755, false);
        }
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
            shuffleId: 40,
            primaryLocations: [
              makePartitionLocation(worker, {
                id: 0,
                storageInfo: { type: ssdDisk.storageType, mountPoint: ssdDisk.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
              }),
            ],
            availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots after local disk health recovery',
      );

      const dedicatedHddDir = join(baseDir, 'dedicated-hdd');
      await mkdir(dedicatedHddDir, { recursive: true });
      const hddWorker = await cluster.startWorker({
        id: 'worker-hdd',
        prefix: 'worker-hdd',
        master,
        storageDir: dedicatedHddDir,
        extraProps: {
          'celeborn.worker.storage.dirs': `${dedicatedHddDir}:disktype=HDD`,
          'celeborn.worker.flusher.buffer.size': '4k',
        },
      });
      const hddEntry = (await master.getWorkers()).workers.find(item => matchWorkerEntry(item, hddWorker));
      const hddOnlyDisks = parseDiskEntries(hddEntry?.diskInfos);
      const explicitHdd = hddOnlyDisks.find(d => d.storageType === STORAGE_TYPE.HDD);
      assert(explicitHdd !== undefined, `Expected explicit :disktype=HDD worker to report HDD disk, got ${JSON.stringify(hddOnlyDisks)}`);
      const hddApp = 'oracle-hdd-routing';
      const hddShuffleId = 41;
      const hddKey = `${hddApp}-${hddShuffleId}`;
      assertStatus(
        (
          await reserveSlots(hddWorker.ports.rpc, {
            applicationId: hddApp,
            shuffleId: hddShuffleId,
            primaryLocations: [
              makePartitionLocation(hddWorker, {
                id: 0,
                storageInfo: { type: STORAGE_TYPE.HDD, mountPoint: explicitHdd.mountPoint, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
              }),
            ],
            availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(dedicated HDD worker)',
      );
      {
        using pc = await openSession(hddWorker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(pc, { shuffleKey: hddKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('explicit-hdd', 2048)) }, ctx.timeoutMs)).status,
          STATUS_CODE.SUCCESS,
          'PushData(dedicated HDD worker)',
        );
      }
      const hddCommit = await commitFiles(hddWorker.ports.rpc, {
        applicationId: hddApp,
        shuffleId: hddShuffleId,
        primaryIds: ['0-0'],
        mapAttempts: [0],
        epoch: 1,
      });
      assertStatus(hddCommit.status, STATUS_CODE.SUCCESS, 'CommitFiles(dedicated HDD worker)');
      assert(
        hddCommit.committedPrimaryStorageInfos['0-0']?.type === STORAGE_TYPE.HDD,
        `Expected committed partition on explicit HDD worker to report STORAGE_TYPE.HDD, got ${hddCommit.committedPrimaryStorageInfos['0-0']?.type}`,
      );

      return hasMultiMount
        ? 'multi-disk SSD/HDD mount routing, explicit SSD/HDD disktype verification, DiskMonitor unhealthy->NO_AVAILABLE_WORKING_DIR->healthy recovery, and healthy-disk resilience verified'
        : 'explicit SSD & HDD disktype routing, DiskMonitor unhealthy->NO_AVAILABLE_WORKING_DIR->healthy recovery verified';
    },
  },
];
