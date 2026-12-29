import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { requestSlots, unregisterShuffle } from '../client/master-client.ts';
import { httpRequest, openSession } from '../client/session.ts';
import {
  commitFiles,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
  sendBufferStreamEnd,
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
import { StreamType } from '../wire/transport.ts';
import { PROMETHEUS_METRICS_PROPS } from './storage-helpers.ts';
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
    tags: ['resource', 'backpressure', 'cleanup'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster();
      const worker = await cluster.startWorker({
        id: 'worker-resource',
        prefix: 'worker',
        master,
        extraProps: {
          'celeborn.worker.flusher.buffer.size': '32k',
          'celeborn.shuffle.chunk.size': '256k',
          'celeborn.worker.heartbeat.timeout': '2000',
          'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
          ...PROMETHEUS_METRICS_PROPS,
        },
      });

      const warmupApp = 'oracle-resource-warmup';
      const warmupKey = `${warmupApp}-1`;
      assertStatus(
        (
          await requestSlots(
            master.ports.rpc,
            {
              applicationId: warmupApp,
              shuffleId: 1,
              partitionIdList: [0],
              availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
            },
            { timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'Master RequestSlots(resource warmup)',
      );
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: warmupApp,
            shuffleId: 1,
            primaryLocations: [makePartitionLocation(worker, { id: 0 })],
            partitionType: PARTITION_TYPE.REDUCE,
            availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(resource warmup)',
      );
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (
            await pushData(
              pc,
              { shuffleKey: warmupKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('res-warmup', 4096)) },
              ctx.timeoutMs,
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'PushData(resource warmup)',
        );
      }
      assertStatus(
        (
          await commitFiles(worker.ports.rpc, {
            applicationId: warmupApp,
            shuffleId: 1,
            primaryIds: ['0-0'],
            mapAttempts: [0],
            epoch: 1,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(resource warmup)',
      );
      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey: warmupKey, fileName: '0-0-0' }, ctx.timeoutMs),
          'OpenStream(resource warmup) failed',
        );
        await readAllChunks(fc, opened, ctx.timeoutMs);
        sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
      }
      assertStatus(
        (await unregisterShuffle(master.ports.rpc, { appId: warmupApp, shuffleId: 1 }, { timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'Master UnregisterShuffle(resource warmup)',
      );
      await waitFor(
        async () => {
          const files = await listFilesRecursive(worker.storage);
          return !files.some(file => file.includes(warmupApp));
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 100, description: 'Resource warmup expiry cleanup' },
      );
      await readPrometheusGaugeTotals(worker.ports.http);

      const baselineFds = await countOpenFds(worker.child.pid);
      const appId = 'oracle-resource';
      const shuffleIds = [50, 51];
      const expectedByPartition = new Map<string, Map<string, string>>();

      for (const shuffleId of shuffleIds) {
        const shuffleKey = `${appId}-${shuffleId}`;
        assertStatus(
          (
            await requestSlots(
              master.ports.rpc,
              {
                applicationId: appId,
                shuffleId,
                partitionIdList: [0, 1],
                availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
              },
              { timeoutMs: ctx.timeoutMs },
            )
          ).status,
          STATUS_CODE.SUCCESS,
          `Master RequestSlots(resource shuffle ${shuffleId})`,
        );
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [
                makePartitionLocation(worker, { id: 0 }),
                makePartitionLocation(worker, { id: 1 }),
              ],
              partitionType: PARTITION_TYPE.REDUCE,
              availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          `ReserveSlots(resource shuffle ${shuffleId})`,
        );

        const sessions = await Promise.all(
          Array.from({ length: 4 }, () => openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs })),
        );
        try {
          const batchesByPart: [Buffer[], Buffer[]] = [[], []];
          for (let partId = 0; partId < 2; partId += 1) {
            const expectedDigests = new Map<string, string>();
            for (let mapId = 0; mapId < 8; mapId += 1) {
              const batchId = shuffleId * 10 + partId;
              const payload = deterministicPayload(`res-${shuffleId}-${partId}-${mapId}`, 256 * 1024);
              const batch = buildBatch(mapId, 0, batchId, payload);
              batchesByPart[partId].push(batch);
              expectedDigests.set(`${mapId}:0:${batchId}`, sha256(payload));
            }
            expectedByPartition.set(`${shuffleKey}:${partId}-0`, expectedDigests);
          }

          await Promise.all(
            [0, 1].flatMap(partId =>
              batchesByPart[partId].map(async (batch, idx) => {
                const session = sessions[(partId * 2 + (idx % 2)) % sessions.length];
                const res = await pushData(
                  session,
                  { shuffleKey, partitionUniqueId: `${partId}-0`, body: batch },
                  ctx.timeoutMs,
                );
                assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(resource ${shuffleKey} p${partId} m${idx})`);
              }),
            ),
          );
        } finally {
          for (const session of sessions) session.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0', '1-0'],
          mapAttempts: [0, 0, 0, 0, 0, 0, 0, 0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, `CommitFiles(resource ${shuffleKey})`);
      }

      const activeMetrics = await readPrometheusGaugeTotals(worker.ports.http);
      assert(activeMetrics !== null, 'Expected HTTP 200 from /metrics/prometheus before expiry');
      assert(
        (activeMetrics.get('metrics_ActiveShuffleFileCount_Value') ?? 0) >= 1,
        `Expected positive metrics_ActiveShuffleFileCount_Value before expiry, got ${activeMetrics.get('metrics_ActiveShuffleFileCount_Value')}`,
      );
      assert(
        (activeMetrics.get('metrics_ActiveShuffleSize_Value') ?? 0) >= 1,
        `Expected positive metrics_ActiveShuffleSize_Value before expiry, got ${activeMetrics.get('metrics_ActiveShuffleSize_Value')}`,
      );

      for (const shuffleId of shuffleIds) {
        const shuffleKey = `${appId}-${shuffleId}`;
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        for (const partId of [0, 1]) {
          const opened = requireOpenStream(
            await openStream(fc, { shuffleKey, fileName: `${partId}-0-0` }, ctx.timeoutMs),
            `OpenStream(resource ${shuffleKey} ${partId}-0-0) failed`,
          );
          assert(opened.numChunks >= 8, `Expected >=8 multi-chunks for ${shuffleKey} ${partId}-0-0, got ${opened.numChunks}`);
          const actual = await readAllChunks(fc, opened, ctx.timeoutMs);
          sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
          const expectedDigests = expectedByPartition.get(`${shuffleKey}:${partId}-0`)!;
          const parsed = parseBatches(actual);
          assert(
            parsed.length === expectedDigests.size,
            `Resource batch count mismatch for ${shuffleKey}:${partId}-0 (${parsed.length} != ${expectedDigests.size})`,
          );
          const seen = new Set<string>();
          for (const batch of parsed) {
            const key = `${batch.mapId}:${batch.attemptId}:${batch.batchId}`;
            const expectedHash = expectedDigests.get(key);
            assert(expectedHash !== undefined, `Unexpected batch ${key} in ${shuffleKey}:${partId}-0`);
            assert(!seen.has(key), `Duplicate batch ${key} in ${shuffleKey}:${partId}-0`);
            seen.add(key);
            assert(
              sha256(batch.payload) === expectedHash,
              `Payload digest mismatch for batch ${key} in ${shuffleKey}:${partId}-0`,
            );
          }
        }
        assertStatus(
          (await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status,
          STATUS_CODE.SUCCESS,
          `Master UnregisterShuffle(resource shuffle ${shuffleId})`,
        );
      }

      await waitFor(
        async () => {
          const files = await listFilesRecursive(worker.storage);
          return !files.some(file => file.includes(appId));
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 15000), intervalMs: 150, description: 'Resource scenario disk cleanup after expiry' },
      );

      await waitFor(
        async () => {
          const byName = await readPrometheusGaugeTotals(worker.ports.http);
          if (!byName) return false;
          return byName.get('metrics_ActiveShuffleFileCount_Value') === 0
            && byName.get('metrics_ActiveShuffleSize_Value') === 0;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 200, description: 'Active shuffle metrics returning to 0 after expiry' },
      );

      const afterFds = await countOpenFds(worker.child.pid);
      if (baselineFds !== null && afterFds !== null) {
        assert(
          afterFds <= baselineFds + 32,
          `Potential file descriptor leak: baseline=${baselineFds}, after cleanup=${afterFds}`,
        );
      }

      return `8 MiB multi-chunk streaming, expiry cleanup, active shuffle metrics (>0->0), and FD stability (${baselineFds ?? 'n/a'}->${afterFds ?? 'n/a'}) verified`;
    },
  },
];
