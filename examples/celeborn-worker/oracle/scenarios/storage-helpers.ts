import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type TlsConnectionOptions, openSession } from '../client/session.ts';
import { type OracleShuffleClient, assertExactTaggedRecords } from '../client/shuffle-client.ts';
import { openStream, readAllChunks, sendBufferStreamEnd } from '../client/worker-client.ts';
import { assert, listFilesRecursive, requireOpenStream } from '../harness/assert.ts';
import type { ClusterHarness, WorkerNode, WorkerPorts } from '../harness/cluster.ts';
import { allocateFreePorts, releasePorts } from '../harness/listeners.ts';
import { parseBatches, sha256 } from '../wire/batch.ts';
import { StreamType } from '../wire/transport.ts';

export const PROMETHEUS_METRICS_PROPS: Readonly<Record<string, string>> = Object.freeze({
  'celeborn.metrics.enabled': 'true',
  'celeborn.metrics.conf.*.sink.prometheusServlet.class':
    'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
});

export function memoryEvictionProps(
  tiers: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'celeborn.storage.availableTypes': tiers,
    'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
    'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
    'celeborn.worker.directMemoryRatioToResume': '0.7',
    'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
    'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
    'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
    'celeborn.worker.storage.createFilePolicy': tiers,
    'celeborn.worker.storage.evictFilePolicy': tiers,
    ...extra,
  };
}

function makeEvictionPayload(tag: string, repeat: number): Buffer {
  const chunks: string[] = [];
  for (let i = 0; i < repeat; i += 1) {
    chunks.push(`${tag}#${i}\n`);
  }
  return Buffer.from(chunks.join(''), 'utf8');
}

export interface MemoryEvictionShuffleResult {
  readonly appId: string;
  readonly shuffleId: number;
  readonly shuffleKey: string;
  readonly smallToken: string;
  readonly smallRepeat: number;
  readonly largeTokens: readonly string[];
  readonly largeRepeat: number;
}

export function matchesShufflePath(filePath: string, appId: string, shuffleId: number): boolean {
  return filePath.includes(`${appId}/${shuffleId}/`) || filePath.includes(`${appId}-${shuffleId}`);
}

export interface RecoveryWorkspace {
  readonly storageDir: string;
  readonly recoveryDir: string;
  readonly fixedPorts: WorkerPorts;
  readonly recoveryProps: Record<string, string>;
}

export async function withRecoveryWorkspace<T>(
  cluster: ClusterHarness,
  prefix: string,
  extraProps: Record<string, string>,
  fn: (ws: RecoveryWorkspace) => Promise<T>,
): Promise<T> {
  const baseDir = await cluster.ensureWorkDir();
  const storageDir = join(baseDir, `${prefix}-storage`);
  const recoveryDir = join(baseDir, `${prefix}-recovery`);
  await mkdir(storageDir, { recursive: true });
  await mkdir(recoveryDir, { recursive: true });
  const recoveryProps: Record<string, string> = {
    'celeborn.worker.graceful.shutdown.enabled': 'true',
    'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
    'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval': '50ms',
    'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync': 'true',
    'celeborn.worker.heartbeat.timeout': '2000',
    ...extraProps,
  };
  const [rpc, push, fetchPort, replicate, http] = await allocateFreePorts(5);
  const fixedPorts: WorkerPorts = { rpc, push, fetch: fetchPort, replicate, http };
  try {
    return await fn({ storageDir, recoveryDir, fixedPorts, recoveryProps });
  } finally {
    await cluster.cleanup();
    releasePorts([rpc, push, fetchPort, replicate, http]);
  }
}

export async function writeMemoryEvictionShuffle(
  client: OracleShuffleClient,
  options: { readonly shuffleId: number; readonly tagPrefix: string },
): Promise<MemoryEvictionShuffleResult> {
  const { shuffleId, tagPrefix } = options;
  const numMappers = 3;
  const numPartitions = 2;
  const smallRepeat = 16;
  const largeRepeat = 512;
  const smallToken = `${tagPrefix}-SMALL-P0`;
  const largeTokens: string[] = [];

  for (let mapId = 0; mapId < numMappers; mapId += 1) {
    if (mapId === 0) {
      await client.push({
        shuffleId,
        mapId,
        attemptId: 0,
        partitionId: 0,
        numMappers,
        numPartitions,
        data: makeEvictionPayload(smallToken, smallRepeat),
      });
    }
    for (let round = 0; round < 2; round += 1) {
      const token = `${tagPrefix}-LARGE-M${mapId}-R${round}-P1`;
      largeTokens.push(token);
      await client.push({
        shuffleId,
        mapId,
        attemptId: 0,
        partitionId: 1,
        numMappers,
        numPartitions,
        data: makeEvictionPayload(token, largeRepeat),
      });
    }
    await client.mapperEnd({ shuffleId, mapId, attemptId: 0, numMappers, numPartitions });
  }

  return {
    appId: client.appId,
    shuffleId,
    shuffleKey: `${client.appId}-${shuffleId}`,
    smallToken,
    smallRepeat,
    largeTokens,
    largeRepeat,
  };
}

export async function verifyMemoryEvictionReads(
  client: OracleShuffleClient,
  written: MemoryEvictionShuffleResult,
  { checkSubRange = true }: { checkSubRange?: boolean } = {},
): Promise<void> {
  const small = await client.read({ shuffleId: written.shuffleId, partitionId: 0 });
  assertExactTaggedRecords(
    small,
    [{ token: written.smallToken, repeat: written.smallRepeat }],
    `[${client.kind}] MEMORY-resident partition 0`,
  );
  const large = await client.read({ shuffleId: written.shuffleId, partitionId: 1 });
  assertExactTaggedRecords(
    large,
    written.largeTokens.map(token => ({ token, repeat: written.largeRepeat })),
    `[${client.kind}] Evicted partition 1`,
  );
  if (!checkSubRange) return;
  const sub = await client.read({ shuffleId: written.shuffleId, partitionId: 1, startMapIndex: 1, endMapIndex: 2 });
  assertExactTaggedRecords(
    sub,
    written.largeTokens.filter(token => token.includes('-M1-')).map(token => ({ token, repeat: written.largeRepeat })),
    `[${client.kind}] Evicted partition 1 sub-range [1,2)`,
  );
}

async function listShufflePartitionFiles(
  worker: WorkerNode,
  appId: string,
  shuffleId: number,
): Promise<{ readonly primaries: Set<string>; readonly replicas: Set<string> }> {
  const files = await listFilesRecursive(worker.storage);
  const primaries = new Set<string>();
  const replicas = new Set<string>();
  for (const file of files) {
    if (!matchesShufflePath(file, appId, shuffleId)) continue;
    const base = file.slice(file.lastIndexOf('/') + 1);
    const match = /^(\d+-\d+)-([01])$/.exec(base);
    if (!match) continue;
    if (match[2] === '0') primaries.add(match[1]);
    else replicas.add(match[1]);
  }
  return { primaries, replicas };
}

async function fetchRawPartition(
  worker: WorkerNode,
  shuffleKey: string,
  fileName: string,
  timeoutMs: number,
  tls?: TlsConnectionOptions,
): Promise<Buffer> {
  using fc = await openSession(worker.ports.fetch, { tls, timeoutMs });
  const opened = requireOpenStream(
    await openStream(fc, { shuffleKey, fileName }, timeoutMs),
    `OpenStream(${worker.id}, ${shuffleKey}, ${fileName}) failed`,
  );
  if (opened.numChunks === 0) {
    sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.streamId });
    return Buffer.alloc(0);
  }
  return await readAllChunks(fc, opened, timeoutMs);
}

function batchFingerprints(raw: Buffer): string[] {
  return parseBatches(raw)
    .map(b => `${b.mapId}:${b.attemptId}:${b.batchId}:${sha256(b.payload)}`)
    .sort();
}

function batchPayloadFingerprints(raw: Buffer): string[] {
  return parseBatches(raw).map(b => `${b.mapId}:${b.attemptId}:${sha256(b.payload)}`);
}

export async function verifyReplicaByteParity(options: {
  readonly workerA: WorkerNode;
  readonly workerB: WorkerNode;
  readonly appId: string;
  readonly shuffleId: number;
  readonly timeoutMs: number;
  readonly tls?: TlsConnectionOptions;
  readonly requireBidirectional?: boolean;
}): Promise<number> {
  const { workerA, workerB, appId, shuffleId, timeoutMs, tls, requireBidirectional = false } = options;
  const shuffleKey = `${appId}-${shuffleId}`;
  const filesA = await listShufflePartitionFiles(workerA, appId, shuffleId);
  const filesB = await listShufflePartitionFiles(workerB, appId, shuffleId);

  const totalPrimaries = filesA.primaries.size + filesB.primaries.size;
  assert(totalPrimaries >= 1, `Expected >= 1 committed primary partition for ${shuffleKey}`);
  if (requireBidirectional) {
    assert(
      filesA.primaries.size >= 1 && filesB.primaries.size >= 1,
      `Expected bidirectional primaries on both ${workerA.id} (${filesA.primaries.size}) and ${workerB.id} (${filesB.primaries.size}) for ${shuffleKey}`,
    );
  }

  const byPart = new Map<
    string,
    Array<{
      readonly idEpoch: string;
      readonly primaryWorker: WorkerNode;
      readonly replicaWorker: WorkerNode;
      readonly replicaSet: ReadonlySet<string>;
    }>
  >();
  for (const [primaryWorker, primarySet, replicaWorker, replicaSet] of [
    [workerA, filesA.primaries, workerB, filesB.replicas],
    [workerB, filesB.primaries, workerA, filesA.replicas],
  ] as const) {
    for (const idEpoch of [...primarySet].sort()) {
      const partId = idEpoch.slice(0, idEpoch.indexOf('-'));
      const list = byPart.get(partId) ?? [];
      list.push({ idEpoch, primaryWorker, replicaWorker, replicaSet });
      byPart.set(partId, list);
    }
  }

  let verifiedPairs = 0;
  for (const [partId, entries] of byPart) {
    const primaryUnique = new Set<string>();
    const replicaUnique = new Set<string>();
    for (const { idEpoch, primaryWorker, replicaWorker, replicaSet } of entries) {
      assert(
        replicaSet.has(idEpoch),
        `Missing replica ${idEpoch}-1 on ${replicaWorker.id} for primary ${idEpoch}-0 on ${primaryWorker.id} (${shuffleKey})`,
      );
      const primaryBytes = await fetchRawPartition(primaryWorker, shuffleKey, `${idEpoch}-0`, timeoutMs, tls);
      const replicaBytes = await fetchRawPartition(replicaWorker, shuffleKey, `${idEpoch}-1`, timeoutMs, tls);
      const primaryBatches = batchFingerprints(primaryBytes);
      const replicaBatches = batchFingerprints(replicaBytes);
      if (entries.length === 1) {
        assert(
          primaryBytes.length === replicaBytes.length,
          `Primary/replica byte length mismatch for ${shuffleKey} ${idEpoch}: ${primaryWorker.id}=${primaryBytes.length}B vs ${replicaWorker.id}=${replicaBytes.length}B`,
        );
        assert(
          primaryBatches.length === replicaBatches.length &&
            primaryBatches.every((entry, idx) => entry === replicaBatches[idx]),
          `Primary/replica batch payload mismatch for ${shuffleKey} ${idEpoch} (${primaryWorker.id} -> ${replicaWorker.id})`,
        );
      } else {
        for (const fp of batchPayloadFingerprints(primaryBytes)) primaryUnique.add(fp);
        for (const fp of batchPayloadFingerprints(replicaBytes)) replicaUnique.add(fp);
      }
      verifiedPairs += 1;
    }
    if (entries.length > 1) {
      const primarySorted = [...primaryUnique].sort();
      const replicaSorted = [...replicaUnique].sort();
      const onlyPrimary = primarySorted.filter(fp => !replicaUnique.has(fp));
      const onlyReplica = replicaSorted.filter(fp => !primaryUnique.has(fp));
      assert(
        onlyPrimary.length === 0 && onlyReplica.length === 0,
        `Split partition ${partId} primary/replica batch set mismatch for ${shuffleKey}: epochs=[${entries.map(e => `${e.idEpoch}:${e.primaryWorker.id}->${e.replicaWorker.id}`).join(',')}], primary=${primarySorted.length}, replica=${replicaSorted.length}, onlyPrimary=${onlyPrimary.length} (${onlyPrimary.slice(0, 2).join(',')}), onlyReplica=${onlyReplica.length} (${onlyReplica.slice(0, 2).join(',')})`,
      );
    }
  }
  return verifiedPairs;
}
