import type { StdioOptions } from 'node:child_process';
import {
  MismatchError,
  commitFiles,
  destroyWorkerSlots,
  httpRequest,
  mapPartitionHandshake,
  mapPartitionRegionFinish,
  mapPartitionRegionStart,
  openConnection,
  openStream,
  pushData,
  pushMergedData,
  reserveSlots,
  sendBufferStreamEnd,
  sendReadAddCredit,
  type PartitionLocationLike,
} from './client.ts';
import type { HdfsBackend } from './hdfs-container.ts';
import type { MockMastersHandle } from './mock-master.ts';
import {
  FRAME_TYPE,
  MESSAGE_TYPE,
  PARTITION_TYPE,
  STATUS_CODE,
  STORAGE_MASK,
  STORAGE_TYPE,
  StreamType,
  buildBatch,
  buildMapRecord,
  decodeBacklogAnnouncementFrame,
  decodeFrame,
  decodeReadDataFrame,
  decodeRpcContent,
  decodeRpcRequestFrame,
  deterministicPayload,
  parsePrometheusMetrics,
  summarizeFrame,
} from './protocol.ts';
import {
  type WorkerHandle,
  assert,
  assertBytesEqual,
  assertNoMasterValidationErrors,
  assertStatus,
  createWorkerHarness,
  makePartitionLocation,
  readAllChunks,
} from './scenarios.ts';

interface WorkerLaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdio: StdioOptions;
}

export interface HdfsOracleContext {
  target: string;
  binary: string;
  listeners: {
    count: number;
    names: string[];
    ports: Record<string, number>;
  };
  masters: MockMastersHandle;
  hdfs: HdfsBackend;
  timeoutMs: number;
  workerLauncher?: (workerArgs: string[], env: NodeJS.ProcessEnv, fds: number[]) => WorkerLaunchSpec;
}

interface HdfsLocationOptions {
  id?: number;
  epoch?: number;
  mode?: number;
}

export interface HdfsScenario {
  id: string;
  run(ctx: HdfsOracleContext): Promise<string>;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function hdfsBaseProps(ctx: HdfsOracleContext, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'celeborn.storage.availableTypes': 'HDFS',
    'celeborn.storage.hdfs.dir': ctx.hdfs.baseDir,
    'celeborn.worker.flusher.hdfs.buffer.size': '32k',
    'celeborn.worker.flusher.hdfs.threads': '2',
    'celeborn.hadoop.fs.defaultFS': ctx.hdfs.hdfsUri,
    'celeborn.hadoop.dfs.replication': '1',
    'celeborn.hadoop.dfs.client.use.datanode.hostname': 'true',
    'celeborn.hadoop.dfs.datanode.use.datanode.hostname': 'true',
    ...extra,
  };
}

function makeHdfsLocation(
  worker: WorkerHandle,
  { id = 0, epoch = 0, mode = 0 }: HdfsLocationOptions = {},
): PartitionLocationLike {
  return makePartitionLocation(worker, {
    id,
    epoch,
    mode,
    storageInfo: {
      type: STORAGE_TYPE.HDFS,
      mountPoint: '',
      availableStorageTypes: STORAGE_MASK.HDFS,
    },
  });
}

export const HDFS_SCENARIOS: HdfsScenario[] = [
  {
    id: 'hdfs-reduce-push-commit-read',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'hdfs-reduce-worker',
          prefix: 'worker',
          extraProps: hdfsBaseProps(ctx),
        });
        const appId = 'oracle-hdfs-reduce';
        const shuffleId = 101;
        const shuffleKey = `${appId}-${shuffleId}`;

        const p0 = makeHdfsLocation(worker, { id: 0, epoch: 0 });
        const p1 = makeHdfsLocation(worker, { id: 1, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [p0, p1],
              availableStorageTypes: STORAGE_MASK.HDFS,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(HDFS reduce)',
        );

        const b0 = buildBatch(0, 0, 0, deterministicPayload('hdfs-red-0', 40960));
        const b1 = buildBatch(1, 0, 0, deterministicPayload('hdfs-red-1', 40960));
        const b2 = buildBatch(0, 0, 1, deterministicPayload('hdfs-red-2', 24576));
        const b3 = buildBatch(0, 0, 0, deterministicPayload('hdfs-red-p1', 36864));

        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: b0 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(HDFS 0-0 part 1)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: b1 }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(HDFS 0-0 part 2)',
          );
          const merged = Buffer.concat([b2, b3]);
          assertStatus(
            (
              await pushMergedData(
                pc,
                { shuffleKey, partitionUniqueIds: ['0-0', '1-0'], batchOffsets: [0, b2.length], body: merged },
                ctx.timeoutMs,
              )
            ).status,
            STATUS_CODE.SUCCESS,
            'PushMergedData(HDFS 0-0, 1-0)',
          );
        } finally {
          pc.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0', '1-0'],
          mapAttempts: [0, 0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS reduce)');
        assert(
          commit.committedPrimaryIds.includes('0-0') && commit.committedPrimaryIds.includes('1-0'),
          'CommitFiles missing committed HDFS reduce partitions',
        );

        const info0 = commit.committedPrimaryStorageInfos['0-0'];
        const info1 = commit.committedPrimaryStorageInfos['1-0'];
        if (info0?.type !== STORAGE_TYPE.HDFS) {
          throw new MismatchError(`Expected 0-0 storage type HDFS (4), got ${info0?.type}`);
        }
        if (info1?.type !== STORAGE_TYPE.HDFS) {
          throw new MismatchError(`Expected 1-0 storage type HDFS (4), got ${info1?.type}`);
        }
        assert(info0.filePath.startsWith('hdfs://'), `Expected hdfs:// filePath for 0-0, got ${info0.filePath}`);
        assert(info1.filePath.startsWith('hdfs://'), `Expected hdfs:// filePath for 1-0, got ${info1.filePath}`);

        const expected0 = Buffer.concat([b0, b1, b2]);
        const hdfsBytes0 = await ctx.hdfs.readFile(info0.filePath);
        assertBytesEqual(expected0, hdfsBytes0, 'HDFS committed partition 0-0-0 bytes');
        const hdfsBytes1 = await ctx.hdfs.readFile(info1.filePath);
        assertBytesEqual(b3, hdfsBytes1, 'HDFS committed partition 1-0-0 bytes');

        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = await openStream(
            fc,
            { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff },
            ctx.timeoutMs,
          );
          if (!opened.ok) throw new MismatchError(`OpenStream(HDFS 0-0-0) failed: ${opened.error}`);
          assert(
            opened.handler.numChunks === 0,
            `Expected OpenStream(HDFS reduce) numChunks=0, got ${opened.handler.numChunks}`,
          );
          await sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: opened.handler.streamId });
        } finally {
          fc.close();
        }

        assertNoMasterValidationErrors(ctx);
        return `HDFS reduce PushData/PushMergedData/CommitFiles (${expected0.length + b3.length}B verified via hdfs dfs -cat) and OpenStream(numChunks=0) verified`;
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'hdfs-map-partition-credit-read',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'hdfs-map-worker',
          prefix: 'worker',
          extraProps: hdfsBaseProps(ctx),
        });
        const appId = 'oracle-hdfs-map';
        const shuffleId = 102;
        const shuffleKey = `${appId}-${shuffleId}`;

        const p0 = makeHdfsLocation(worker, { id: 0, epoch: 0 });
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [p0],
              partitionType: PARTITION_TYPE.MAP,
              availableStorageTypes: STORAGE_MASK.HDFS,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(HDFS map)',
        );

        const sub0Payload = deterministicPayload('hdfs-map-sub0', 2048);
        const sub1PayloadA = deterministicPayload('hdfs-map-sub1-a', 2048);
        const sub1PayloadB = deterministicPayload('hdfs-map-sub1-b', 2048);
        const bcastPayload = deterministicPayload('hdfs-map-bcast', 1024);

        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          await mapPartitionHandshake(
            pc,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 2, bufferSize: 8192 },
            ctx.timeoutMs,
          );
          await mapPartitionRegionStart(
            pc,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 0, isBroadcast: false },
            ctx.timeoutMs,
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 0, sub0Payload) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'HDFS Map PushData(sub0)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 1, sub1PayloadA) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'HDFS Map PushData(sub1-a)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(1, 0, 2, sub1PayloadB) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'HDFS Map PushData(sub1-b)',
          );
          await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);

          await mapPartitionRegionStart(
            pc,
            { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, currentRegionIndex: 1, isBroadcast: true },
            ctx.timeoutMs,
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildMapRecord(0, 0, 3, bcastPayload) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'HDFS Map PushData(broadcast)',
          );
          await mapPartitionRegionFinish(pc, { shuffleKey, partitionUniqueId: '0-0', attemptId: 0 }, ctx.timeoutMs);
        } finally {
          pc.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS map)');
        const info0 = commit.committedPrimaryStorageInfos['0-0'];
        if (info0?.type !== STORAGE_TYPE.HDFS) {
          throw new MismatchError(`Expected HDFS map storage type 4, got ${info0?.type}`);
        }
        assert(await ctx.hdfs.pathExists(info0.filePath), `Expected HDFS map data file at ${info0.filePath}`);
        assert(await ctx.hdfs.pathExists(`${info0.filePath}.index`), `Expected HDFS map index file at ${info0.filePath}.index`);

        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = await openStream(
            fc,
            { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 1, initialCredit: 0 },
            ctx.timeoutMs,
          );
          if (!opened.ok) throw new MismatchError(`HDFS Map OpenStream failed: ${opened.error}`);
          const streamId = opened.handler.streamId;

          const pauseDeadline = Date.now() + 250;
          let backlogSeen = 0;
          while (Date.now() < pauseDeadline) {
            const remaining = Math.max(10, pauseDeadline - Date.now());
            let frame: Buffer;
            try {
              frame = await fc.readFrame(remaining);
            } catch (error) {
              if (error instanceof MismatchError && error.message.startsWith('Timed out')) break;
              throw error;
            }
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
              backlogSeen += decodeBacklogAnnouncementFrame(frame).backlog;
            } else if (decoded.frameType === FRAME_TYPE.READ_DATA || decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
              throw new MismatchError('HDFS map stream sent data before credit was granted (initialCredit=0)');
            } else {
              throw new MismatchError(`Unexpected HDFS map frame while credit=0: ${summarizeFrame(frame)}`);
            }
          }

          await sendReadAddCredit(fc, { streamId, credit: Math.max(4, backlogSeen) });
          const received: Buffer[] = [];
          let ended = false;
          while (!ended) {
            const frame = await fc.readFrame(ctx.timeoutMs);
            const decoded = decodeFrame(frame);
            if (decoded.frameType === FRAME_TYPE.READ_DATA) {
              const rd = decodeReadDataFrame(frame);
              assert(rd.streamId === streamId, `READ_DATA streamId mismatch: ${rd.streamId} !== ${streamId}`);
              received.push(rd.body);
              await sendReadAddCredit(fc, { streamId, credit: 1 });
            } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
              const ann = decodeBacklogAnnouncementFrame(frame);
              if (ann.backlog > 0) await sendReadAddCredit(fc, { streamId, credit: ann.backlog });
            } else if (decoded.frameType === FRAME_TYPE.RPC_REQUEST) {
              const rpc = decodeRpcRequestFrame(frame);
              const inner = decodeRpcContent(rpc.body);
              if (inner.kind === 'transport' && inner.messageType === MESSAGE_TYPE.BUFFER_STREAM_END) {
                ended = true;
              } else {
                throw new MismatchError(`Unexpected HDFS map RPC_REQUEST: ${summarizeFrame(frame)}`);
              }
            } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
              continue;
            } else if (decoded.frameType === FRAME_TYPE.BUFFER_STREAM_END) {
              ended = true;
            } else {
              throw new MismatchError(`Unexpected HDFS map frame: ${summarizeFrame(frame)}`);
            }
          }
          await sendBufferStreamEnd(fc, { streamType: StreamType.CreditStream, streamId });
          const combined = Buffer.concat(received);
          assert(combined.includes(sub1PayloadA) && combined.includes(sub1PayloadB), 'HDFS map credit stream missing subpartition 1 payloads');
          assert(combined.includes(bcastPayload), 'HDFS map credit stream missing broadcast payload');
          assert(!combined.includes(sub0Payload), 'HDFS map credit stream leaked subpartition 0 payload');
        } finally {
          fc.close();
        }

        assertNoMasterValidationErrors(ctx);
        return 'HDFS map partition data+index files, initialCredit=0 backpressure, and DfsPartitionDataReader credit stream verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'hdfs-memory-eviction-to-hdfs',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'hdfs-evict-worker',
          prefix: 'worker',
          extraProps: hdfsBaseProps(ctx, {
            'celeborn.storage.availableTypes': 'MEMORY,HDFS',
            'celeborn.worker.directMemoryRatioForReadBuffer': '0.1',
            'celeborn.worker.directMemoryRatioForMemoryFileStorage': '0.5',
            'celeborn.worker.directMemoryRatioToResume': '0.7',
            'celeborn.worker.directMemoryRatioToPauseReceive': '0.85',
            'celeborn.worker.directMemoryRatioToPauseReplicate': '0.95',
            'celeborn.worker.memoryFileStorage.maxFileSize': '16k',
            'celeborn.worker.storage.createFilePolicy': 'MEMORY,HDFS',
            'celeborn.worker.storage.evictFilePolicy': 'MEMORY,HDFS',
            'celeborn.metrics.enabled': 'true',
            'celeborn.metrics.conf.*.sink.prometheusServlet.class':
              'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
          }),
        });
        const appId = 'oracle-hdfs-evict';
        const shuffleId = 103;
        const shuffleKey = `${appId}-${shuffleId}`;

        const mask = STORAGE_MASK.MEMORY | STORAGE_MASK.HDFS;
        const pSmall = makePartitionLocation(worker, {
          id: 0,
          epoch: 0,
          storageInfo: { type: STORAGE_TYPE.MEMORY, mountPoint: '', availableStorageTypes: mask },
        });
        const pLarge = makePartitionLocation(worker, {
          id: 1,
          epoch: 0,
          storageInfo: { type: STORAGE_TYPE.MEMORY, mountPoint: '', availableStorageTypes: mask },
        });

        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId,
              primaryLocations: [pSmall, pLarge],
              availableStorageTypes: mask,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(MEMORY,HDFS)',
        );

        const smallBatch = buildBatch(0, 0, 0, deterministicPayload('hdfs-mem-small', 1024));
        const largeBatchA = buildBatch(0, 0, 1, deterministicPayload('hdfs-evict-a', 20480));
        const largeBatchB = buildBatch(0, 0, 2, deterministicPayload('hdfs-evict-b', 20480));

        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: smallBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(MEMORY small)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchA }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(evict large A)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: largeBatchB }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(evict large B)',
          );
        } finally {
          pc.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: ['0-0', '1-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(MEMORY,HDFS)');

        const smallInfo = commit.committedPrimaryStorageInfos['0-0'];
        const largeInfo = commit.committedPrimaryStorageInfos['1-0'];
        if (smallInfo?.type !== STORAGE_TYPE.MEMORY) {
          throw new MismatchError(`Expected 0-0 to remain MEMORY (1), got ${smallInfo?.type}`);
        }
        if (largeInfo?.type !== STORAGE_TYPE.HDFS) {
          throw new MismatchError(`Expected 1-0 to evict to HDFS (4), got ${largeInfo?.type}`);
        }
        assert(largeInfo.filePath.startsWith('hdfs://'), `Expected evicted 1-0 filePath to start with hdfs://, got ${largeInfo.filePath}`);

        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const open0 = await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs);
          if (!open0.ok) throw new MismatchError(`OpenStream(MEMORY 0-0-0) failed: ${open0.error}`);
          assertBytesEqual(smallBatch, await readAllChunks(fc, open0.handler, ctx.timeoutMs), 'MEMORY-resident partition 0-0-0');
        } finally {
          fc.close();
        }

        const evictedBytes = await ctx.hdfs.readFile(largeInfo.filePath);
        assertBytesEqual(Buffer.concat([largeBatchA, largeBatchB]), evictedBytes, 'Evicted HDFS partition 1-0-0 bytes');

        const prom = await httpRequest(worker.ports.http, { method: 'GET', path: '/metrics/prometheus' }, ctx.timeoutMs);
        assert(prom.status === 200, `Expected 200 from /metrics/prometheus, got ${prom.status}`);
        const samples = parsePrometheusMetrics(prom.body);
        const evicted = samples.find(
          s => s.name === 'metrics_EvictedFileCount_Value' || s.name === 'metrics_EvictedDfsFileCount_Value',
        );
        assert(evicted && typeof evicted.value === 'number' && evicted.value >= 1, 'Expected evicted file metric >= 1');
        assertNoMasterValidationErrors(ctx);
        return 'MEMORY->HDFS eviction (small stays in MEMORY, large evicted to HDFS with byte-exact persistence and metrics) verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'hdfs-destroy-and-expiry-cleanup',
    async run(ctx) {
      const harness = createWorkerHarness(ctx);
      try {
        const worker = await harness.startWorker({
          id: 'hdfs-cleanup-worker',
          prefix: 'worker',
          extraProps: hdfsBaseProps(ctx, {
            'celeborn.worker.heartbeat.timeout': '2000',
          }),
        });
        const appId = 'oracle-hdfs-cleanup';
        const destroyShuffleId = 104;
        const expireShuffleId = 105;
        const destroyKey = `${appId}-${destroyShuffleId}`;
        const expireKey = `${appId}-${expireShuffleId}`;

        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId: destroyShuffleId,
              primaryLocations: [makeHdfsLocation(worker, { id: 0, epoch: 0 })],
              availableStorageTypes: STORAGE_MASK.HDFS,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(HDFS destroy)',
        );
        assertStatus(
          (
            await reserveSlots(worker.ports.rpc, {
              applicationId: appId,
              shuffleId: expireShuffleId,
              primaryLocations: [makeHdfsLocation(worker, { id: 0, epoch: 0 })],
              availableStorageTypes: STORAGE_MASK.HDFS,
            })
          ).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(HDFS expiry)',
        );

        const destroyBatch = buildBatch(0, 0, 0, deterministicPayload('hdfs-destroy', 40960));
        const expireBatch = buildBatch(0, 0, 0, deterministicPayload('hdfs-expire', 40960));

        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey: destroyKey, partitionUniqueId: '0-0', body: destroyBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(HDFS uncommitted destroy)',
          );
          assertStatus(
            (await pushData(pc, { shuffleKey: expireKey, partitionUniqueId: '0-0', body: expireBatch }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(HDFS commit-then-expire)',
          );
        } finally {
          pc.close();
        }

        const destroyRes = await destroyWorkerSlots(worker.ports.rpc, {
          shuffleKey: destroyKey,
          primaryLocations: ['0-0'],
        });
        assertStatus(destroyRes.status, STATUS_CODE.SUCCESS, 'DestroyWorkerSlots(HDFS)');

        const commitExpire = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId: expireShuffleId,
          primaryIds: ['0-0'],
          mapAttempts: [0],
          epoch: 1,
        });
        assertStatus(commitExpire.status, STATUS_CODE.SUCCESS, 'CommitFiles(HDFS expire)');
        const expireInfo = commitExpire.committedPrimaryStorageInfos['0-0'];
        if (expireInfo?.type !== STORAGE_TYPE.HDFS) {
          throw new MismatchError(`Expected HDFS storage type 4, got ${expireInfo?.type}`);
        }
        assert(await ctx.hdfs.pathExists(expireInfo.filePath), `Expected committed HDFS file at ${expireInfo.filePath}`);

        const destroyCandidate = expireInfo.filePath.replace(`/${expireShuffleId}/0-0-0`, `/${destroyShuffleId}/0-0-0`);
        assert(
          !(await ctx.hdfs.pathExists(destroyCandidate)),
          `Uncommitted HDFS file still present after DestroyWorkerSlots: ${destroyCandidate}`,
        );

        ctx.masters.addExpiredShuffle(expireKey);
        const expireDir = expireInfo.filePath.slice(0, expireInfo.filePath.lastIndexOf('/'));
        const deadline = Date.now() + Math.min(ctx.timeoutMs, 15000);
        let deleted = false;
        while (Date.now() < deadline) {
          if (!(await ctx.hdfs.pathExists(expireInfo.filePath)) && !(await ctx.hdfs.pathExists(expireDir))) {
            deleted = true;
            break;
          }
          await delay(250);
        }
        assert(deleted, `HDFS shuffle directory ${expireDir} was not deleted after expiredShuffleKeys heartbeat`);
        assertNoMasterValidationErrors(ctx);
        return 'HDFS DestroyWorkerSlots cleanup and HeartbeatResponse.expiredShuffleKeys HDFS directory deletion verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
];

export const HDFS_SCENARIO_IDS: string[] = HDFS_SCENARIOS.map(scenario => scenario.id);
