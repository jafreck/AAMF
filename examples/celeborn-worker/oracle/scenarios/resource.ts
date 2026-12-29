import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { httpRequest, openSession } from '../client/session.ts';
import {
  commitFiles,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
} from '../client/worker-client.ts';
import {
  assert,
  assertStatus,
  listFilesRecursive,
  requireOpenStream,
  waitFor,
} from '../harness/assert.ts';
import { createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parseBatches, parsePrometheusMetrics, sha256 } from '../wire/batch.ts';
import { PARTITION_TYPE, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import { PROMETHEUS_METRICS_PROPS, matchesShufflePath } from './storage-helpers.ts';
import type { Scenario } from './types.ts';

export async function countOpenFds(pid: number | undefined): Promise<number | null> {
  if (!pid || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      return (await readdir(`/proc/${pid}/fd`)).length;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const res = spawnSync('lsof', ['-Fn', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    if (!res.error && res.status === 0) {
      return res.stdout.split('\n').filter(line => line.startsWith('f')).length;
    }
  }
  return null;
}

export async function countProcessRssBytes(pid: number | undefined): Promise<number | null> {
  if (!pid || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
      if (match) return Number(match[1]) * 1024;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const res = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    if (!res.error && res.status === 0) {
      const kb = Number(res.stdout.trim());
      if (Number.isFinite(kb) && kb > 0) return kb * 1024;
    }
  }
  return null;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function readPrometheusGaugeTotals(httpPort: number): Promise<Map<string, number> | null> {
  const prom = await httpRequest(httpPort, { path: '/metrics/prometheus' }, 5000);
  if (prom.status !== 200) return null;
  const byName = new Map<string, number>();
  for (const sample of parsePrometheusMetrics(prom.body)) {
    if (typeof sample.value === 'number') byName.set(sample.name, (byName.get(sample.name) ?? 0) + sample.value);
  }
  return byName;
}

export const RESOURCE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'resource-bounds-backpressure-and-cleanup',
    suite: 'core',
    serialized: true,
    tags: ['resource', 'backpressure', 'cleanup', 'perf', 'concurrency', 'replication'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const workerProps = {
        'celeborn.worker.flusher.buffer.size': '32k',
        'celeborn.shuffle.chunk.size': '256k',
        'celeborn.worker.heartbeat.timeout': '2000',
        'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
        ...PROMETHEUS_METRICS_PROPS,
      };
      const w1 = await cluster.startWorker({ id: 'worker-resource-1', prefix: 'worker1', master, extraProps: workerProps });
      const w2 = await cluster.startWorker({ id: 'worker-resource-2', prefix: 'worker2', master, extraProps: workerProps });
      const workers = [w1, w2] as const;

      const warmupApp = 'oracle-resource-warmup';
      const warmupKey = `${warmupApp}-1`;
      assertStatus(
        (
          await requestSlots(
            master.ports.rpc,
            { applicationId: warmupApp, shuffleId: 1, partitionIdList: [0], shouldReplicate: true, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(resource warmup)',
      );
      const wRep = makePartitionLocation(w2, { id: 0, mode: 1 });
      const wPri = makePartitionLocation(w1, { id: 0, mode: 0, peer: wRep });
      assertStatus((await reserveSlots(w1.ports.rpc, { applicationId: warmupApp, shuffleId: 1, primaryLocations: [wPri], rangeReadFilter: true })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(resource warmup primary)');
      assertStatus((await reserveSlots(w2.ports.rpc, { applicationId: warmupApp, shuffleId: 1, replicaLocations: [wRep], rangeReadFilter: true })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(resource warmup replica)');
      {
        using pc = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey: warmupKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('res-warmup', 4096)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(resource warmup)');
      }
      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: warmupApp, shuffleId: 1, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(resource warmup primary)');
      assertStatus((await commitFiles(w2.ports.rpc, { applicationId: warmupApp, shuffleId: 1, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(resource warmup replica)');
      for (const [worker, fileName] of [
        [w1, '0-0-0'],
        [w2, '0-0-1'],
      ] as const) {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey: warmupKey, fileName }, ctx.timeoutMs),
          `OpenStream(resource warmup ${worker.id}) failed`,
        );
        await readAllChunks(fc, opened, ctx.timeoutMs);
        await readPrometheusGaugeTotals(worker.ports.http);
      }
      assertStatus((await unregisterShuffle(master.ports.rpc, { appId: warmupApp, shuffleId: 1 }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'UnregisterShuffle(resource warmup)');
      await waitFor(
        async () =>
          !(await listFilesRecursive(w1.storage)).some(f => matchesShufflePath(f, warmupApp, 1)) &&
          !(await listFilesRecursive(w2.storage)).some(f => matchesShufflePath(f, warmupApp, 1)),
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 100, description: 'Resource warmup expiry cleanup' },
      );

      const baselineFds = await Promise.all(workers.map(w => countOpenFds(w.child.pid)));
      const baselineRss = await Promise.all(workers.map(w => countProcessRssBytes(w.child.pid)));

      const appId = 'oracle-resource';
      const waves = [60, 61];
      const numPartitions = 2;
      const numMappers = 16;
      const payloadBytes = 256 * 1024;
      const pushLatenciesMs: number[] = [];
      let totalPushedBytes = 0;
      let totalPushMs = 0;
      let totalFetchedBytes = 0;
      let totalFetchMs = 0;
      const waveRss: [number[], number[]] = [[], []];

      for (const shuffleId of waves) {
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await requestSlots(
              master.ports.rpc,
              { applicationId: appId, shuffleId, partitionIdList: [0, 1], shouldReplicate: true, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
              { timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          `Master RequestSlots(resource wave ${shuffleId})`,
        );

        const replicas = Array.from({ length: numPartitions }, (_, id) => makePartitionLocation(w2, { id, mode: 1 }));
        const primaries = Array.from({ length: numPartitions }, (_, id) =>
          makePartitionLocation(w1, { id, mode: 0, peer: replicas[id] }),
        );
        assertStatus(
          (await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: primaries, partitionType: PARTITION_TYPE.REDUCE, rangeReadFilter: true })).status,
          STATUS_CODE.SUCCESS,
          `ReserveSlots(resource primary wave ${shuffleId})`,
        );
        assertStatus(
          (await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: replicas, partitionType: PARTITION_TYPE.REDUCE, rangeReadFilter: true })).status,
          STATUS_CODE.SUCCESS,
          `ReserveSlots(resource replica wave ${shuffleId})`,
        );

        const expectedByPart = new Map<number, Map<string, string>>();
        const pushWork: Array<{ partId: number; mapId: number; batch: Buffer }> = [];
        for (let partId = 0; partId < numPartitions; partId += 1) {
          const digests = new Map<string, string>();
          for (let i = 0; i < numMappers; i += 1) {
            const mapId = (i * 5 + 3) % numMappers;
            const batchId = shuffleId * 100 + partId * 32 + mapId;
            const payload = deterministicPayload(`res-w${shuffleId}-p${partId}-m${mapId}`, payloadBytes);
            digests.set(`${mapId}:0:${batchId}`, sha256(payload));
            pushWork.push({ partId, mapId, batch: buildBatch(mapId, 0, batchId, payload) });
          }
          expectedByPart.set(partId, digests);
        }

        const pushSessions = await Promise.all(
          Array.from({ length: 16 }, () => openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs })),
        );
        const pushStart = performance.now();
        try {
          await Promise.all(
            pushWork.map(async (item, idx) => {
              const session = pushSessions[idx % pushSessions.length];
              const t0 = performance.now();
              const res = await pushData(
                session,
                { shuffleKey, partitionUniqueId: `${item.partId}-0`, body: item.batch },
                ctx.timeoutMs,
              );
              pushLatenciesMs.push(performance.now() - t0);
              assertStatus(res.status, STATUS_CODE.SUCCESS, `Resource PushData(${shuffleKey} p${item.partId} m${item.mapId})`);
              totalPushedBytes += item.batch.length;
            }),
          );
        } finally {
          for (const session of pushSessions) session.close();
        }
        totalPushMs += performance.now() - pushStart;

        const mapAttempts = Array.from({ length: numMappers }, () => 0);
        assertStatus(
          (await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0', '1-0'], mapAttempts, epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          `CommitFiles(resource primary wave ${shuffleId})`,
        );
        assertStatus(
          (await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0', '1-0'], mapAttempts, epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          `CommitFiles(resource replica wave ${shuffleId})`,
        );

        for (const worker of workers) {
          const activeMetrics = await readPrometheusGaugeTotals(worker.ports.http);
          assert(activeMetrics !== null, `Expected HTTP 200 from ${worker.id} /metrics/prometheus before expiry`);
          assert(
            (activeMetrics.get('metrics_ActiveShuffleFileCount_Value') ?? 0) >= 1,
            `Expected positive metrics_ActiveShuffleFileCount_Value on ${worker.id} before expiry, got ${activeMetrics.get('metrics_ActiveShuffleFileCount_Value')}`,
          );
          assert(
            (activeMetrics.get('metrics_ActiveShuffleSize_Value') ?? 0) >= 1,
            `Expected positive metrics_ActiveShuffleSize_Value on ${worker.id} before expiry, got ${activeMetrics.get('metrics_ActiveShuffleSize_Value')}`,
          );
        }

        const fetchStart = performance.now();
        const fetchTasks = [
          { worker: w1, fileName: '0-0-0', partId: 0, startIndex: 0, endIndex: 0x7fffffff },
          { worker: w1, fileName: '1-0-0', partId: 1, startIndex: 0, endIndex: 0x7fffffff },
          { worker: w2, fileName: '0-0-1', partId: 0, startIndex: 0, endIndex: 0x7fffffff },
          { worker: w2, fileName: '1-0-1', partId: 1, startIndex: 0, endIndex: 0x7fffffff },
          { worker: w1, fileName: '0-0-0', partId: 0, startIndex: 4, endIndex: 12 },
          { worker: w1, fileName: '1-0-0', partId: 1, startIndex: 4, endIndex: 12 },
          { worker: w2, fileName: '0-0-1', partId: 0, startIndex: 4, endIndex: 12 },
          { worker: w2, fileName: '1-0-1', partId: 1, startIndex: 4, endIndex: 12 },
        ];
        await Promise.all(
          fetchTasks.map(async task => {
            using fc = await openSession(task.worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
            const opened = requireOpenStream(
              await openStream(fc, { shuffleKey, fileName: task.fileName, startIndex: task.startIndex, endIndex: task.endIndex }, ctx.timeoutMs),
              `Resource OpenStream(${task.worker.id} ${task.fileName}) failed`,
            );
            const isFull = task.endIndex === 0x7fffffff;
            if (isFull) {
              assert(opened.numChunks >= 8, `Expected >=8 multi-chunks for ${shuffleKey} ${task.fileName}, got ${opened.numChunks}`);
            }
            const raw = await readAllChunks(fc, opened, ctx.timeoutMs);
            totalFetchedBytes += raw.length;
            const parsed = parseBatches(raw);
            const expectedDigests = expectedByPart.get(task.partId)!;
            const expectedCount = isFull ? numMappers : task.endIndex - task.startIndex;
            assert(parsed.length === expectedCount, `Resource fetch batch count mismatch for ${task.fileName} (${parsed.length} != ${expectedCount})`);
            const seen = new Set<string>();
            for (let i = 0; i < parsed.length; i += 1) {
              const b = parsed[i];
              if (!isFull) {
                assert(b.mapId >= task.startIndex && b.mapId < task.endIndex, `Resource sorted sub-range out of bounds: mapId=${b.mapId}`);
                if (i > 0) assert(b.mapId >= parsed[i - 1].mapId, `Resource sorted sub-range violated ascending mapId order for ${task.fileName}`);
              }
              const key = `${b.mapId}:${b.attemptId}:${b.batchId}`;
              assert(!seen.has(key), `Duplicate resource batch ${key}`);
              seen.add(key);
              assert(sha256(b.payload) === expectedDigests.get(key), `Resource payload digest mismatch for ${key}`);
            }
          }),
        );
        totalFetchMs += performance.now() - fetchStart;

        assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, `UnregisterShuffle(resource wave ${shuffleId})`);
        await waitFor(
          async () =>
            !(await listFilesRecursive(w1.storage)).some(f => matchesShufflePath(f, appId, shuffleId)) &&
            !(await listFilesRecursive(w2.storage)).some(f => matchesShufflePath(f, appId, shuffleId)),
          { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: `Resource wave ${shuffleId} disk cleanup` },
        );
        for (let idx = 0; idx < workers.length; idx += 1) {
          const rss = await countProcessRssBytes(workers[idx].child.pid);
          if (rss !== null) waveRss[idx].push(rss);
        }
      }

      for (const worker of workers) {
        await waitFor(
          async () => {
            const byName = await readPrometheusGaugeTotals(worker.ports.http);
            return Boolean(
              byName &&
                byName.get('metrics_ActiveShuffleFileCount_Value') === 0 &&
                byName.get('metrics_ActiveShuffleSize_Value') === 0,
            );
          },
          { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 200, description: `${worker.id} active shuffle metrics returning to 0` },
        );
      }

      const pushMbps = totalPushedBytes / (1024 * 1024) / Math.max(0.001, totalPushMs / 1000);
      const fetchMbps = totalFetchedBytes / (1024 * 1024) / Math.max(0.001, totalFetchMs / 1000);
      const p99PushMs = percentile(pushLatenciesMs, 99);
      assert(pushMbps >= 1.0, `Sustained replicated push throughput too low: ${pushMbps.toFixed(2)} MiB/s`);
      assert(fetchMbps >= 1.0, `Sustained concurrent fetch throughput too low: ${fetchMbps.toFixed(2)} MiB/s`);
      assert(p99PushMs <= 15000, `Sustained push p99 latency too high: ${p99PushMs.toFixed(1)}ms`);

      const afterFds = await Promise.all(workers.map(w => countOpenFds(w.child.pid)));
      const afterRss = await Promise.all(workers.map(w => countProcessRssBytes(w.child.pid)));
      for (let idx = 0; idx < workers.length; idx += 1) {
        const w = workers[idx];
        const baseFd = baselineFds[idx];
        const endFd = afterFds[idx];
        if (baseFd !== null && endFd !== null) {
          assert(endFd <= baseFd + 64, `Potential FD leak on ${w.id}: baseline=${baseFd}, after=${endFd}`);
        }
        if (waveRss[idx].length === 2) {
          const growthMiB = (waveRss[idx][1] - waveRss[idx][0]) / (1024 * 1024);
          assert(
            growthMiB <= 256,
            `Unbounded RSS growth across waves on ${w.id}: wave1=${(waveRss[idx][0] / (1024 * 1024)).toFixed(1)}MiB wave2=${(waveRss[idx][1] / (1024 * 1024)).toFixed(1)}MiB`,
          );
        }
      }
      const rssNote =
        baselineRss[0] !== null && afterRss[0] !== null
          ? `${(baselineRss[0] / (1024 * 1024)).toFixed(0)}->${(afterRss[0] / (1024 * 1024)).toFixed(0)}MiB`
          : 'n/a';
      return `16-conn replicated push (${pushMbps.toFixed(1)} MiB/s, p99=${p99PushMs.toFixed(0)}ms), 8-conn multi-chunk full+sorted fetch (${fetchMbps.toFixed(1)} MiB/s), active metrics (>0->0), FD (${baselineFds[0] ?? 'n/a'}->${afterFds[0] ?? 'n/a'}), and RSS (${rssNote}) verified`;
    },
  },
];
