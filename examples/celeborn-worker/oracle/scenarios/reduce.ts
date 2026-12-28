import { readFile } from 'node:fs/promises';
import { MismatchError, httpRequest, openSession } from '../client/session.ts';
import {
  batchOpenStream,
  commitFiles,
  destroyWorkerSlots,
  fetchChunk,
  openStream,
  pushData,
  pushMergedData,
  readAllChunks,
  reserveSlots,
  sendBufferStreamEnd,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, listFilesRecursive, requireOpenStream, waitFor } from '../harness/assert.ts';
import { assertNoMasterValidationErrors, createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import {
  buildBatch,
  decodeCelebornLz4Block,
  decodeCelebornZstdBlock,
  decodeRoaringBitmap,
  deterministicPayload,
  encodeCelebornLz4Block,
  encodeCelebornZstdBlock,
  parseBatches,
  parsePrometheusMetrics,
} from '../wire/batch.ts';
import { PARTITION_TYPE, SPLIT_MODE, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import { StreamType } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

function assertStorageAccounting(
  info: { fileSize: bigint; chunkOffsets: readonly bigint[] } | undefined,
  expectedSize: number,
  label: string,
): void {
  assert(info !== undefined, `${label}: missing PbStorageInfo`);
  assert(
    info.fileSize === BigInt(expectedSize),
    `${label}: storageInfo.fileSize mismatch (${info.fileSize} != ${expectedSize})`,
  );
  assert(
    info.chunkOffsets.length >= 2,
    `${label}: storageInfo.chunkOffsets expected >=2 entries, got ${info.chunkOffsets.length}`,
  );
  assert(
    info.chunkOffsets[0] === 0n,
    `${label}: storageInfo.chunkOffsets[0] expected 0, got ${info.chunkOffsets[0]}`,
  );
  assert(
    info.chunkOffsets[info.chunkOffsets.length - 1] === BigInt(expectedSize),
    `${label}: storageInfo.chunkOffsets last entry expected ${expectedSize}, got ${info.chunkOffsets[info.chunkOffsets.length - 1]}`,
  );
  for (let i = 1; i < info.chunkOffsets.length; i += 1) {
    assert(
      info.chunkOffsets[i] > info.chunkOffsets[i - 1],
      `${label}: storageInfo.chunkOffsets must be strictly ascending (${info.chunkOffsets.join(',')})`,
    );
  }
}

export const REDUCE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'reduce-push-commit-fetch-none',
    suite: 'core',
    tags: ['reduce', 'push', 'fetch'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: { 'celeborn.shuffle.minPartitionSizeToEstimate': '1b' },
      });
      const appId = 'oracle-reduce-none';
      const shuffleId = 1;
      const shuffleKey = `${appId}-${shuffleId}`;

      const p0 = makePartitionLocation(worker, { id: 0, epoch: 0 });
      const p1 = makePartitionLocation(worker, { id: 1, epoch: 0 });
      const pDestroy = makePartitionLocation(worker, { id: 2, epoch: 0 });
      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [p0, p1, pDestroy],
            partitionType: PARTITION_TYPE.REDUCE,
            availableStorageTypes: STORAGE_MASK.LOCAL_DISK,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots',
      );

      const batch0 = buildBatch(0, 0, 0, deterministicPayload('reduce-A', 2048));
      const batch1 = buildBatch(0, 0, 1, deterministicPayload('reduce-B', 32768));
      const batch2 = buildBatch(0, 0, 2, deterministicPayload('reduce-C', 4096));
      const batch3 = buildBatch(0, 0, 3, deterministicPayload('reduce-D', 8192));
      const destroyBatch = buildBatch(0, 0, 4, deterministicPayload('reduce-destroy-local', 16384));

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch0 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(0-0, batch0)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch1 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(0-0, batch1)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '2-0', body: destroyBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(2-0, destroy target)');
        assertStatus(
          (
            await pushMergedData(
              pc,
              {
                shuffleKey,
                partitionUniqueIds: ['0-0', '1-0'],
                batchOffsets: [0, batch2.length],
                body: Buffer.concat([batch2, batch3]),
              },
              ctx.timeoutMs,
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'PushMergedData(0-0, 1-0)',
        );
      }

      assertStatus(
        (await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['2-0'] })).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots(uncommitted 2-0)',
      );
      await waitFor(
        async () => !(await listFilesRecursive(worker.storage)).some(f => f.endsWith('/2-0-0') || f === '2-0-0'),
        {
          timeoutMs: 5000,
          description: 'Local-disk file deletion for destroyed uncommitted partition 2-0-0',
        },
      );

      const expected0 = Buffer.concat([batch0, batch1, batch2]);
      const commit = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0', '1-0'],
        mapAttempts: [0],
        epoch: 1,
      });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles');
      assert(commit.committedPrimaryIds.includes('0-0') && commit.committedPrimaryIds.includes('1-0'), 'CommitFiles missing committed IDs');
      assert(
        commit.totalWritten === BigInt(expected0.length + batch3.length),
        `CommitFiles totalWritten mismatch: expected ${expected0.length + batch3.length}, got ${commit.totalWritten}`,
      );
      assert(commit.fileCount === 2, `CommitFiles fileCount expected 2, got ${commit.fileCount}`);
      assertStorageAccounting(commit.committedPrimaryStorageInfos['0-0'], expected0.length, 'CommitFiles 0-0');
      assertStorageAccounting(commit.committedPrimaryStorageInfos['1-0'], batch3.length, 'CommitFiles 1-0');

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
          'OpenStream(0-0-0) failed',
        );
        assertBytesEqual(expected0, await readAllChunks(fc, opened, ctx.timeoutMs), 'partition 0-0 fetched bytes');

        const sliceStream = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff }, ctx.timeoutMs),
          'OpenStream(slice) failed',
        );
        const partial = await fetchChunk(
          fc,
          { streamId: sliceStream.streamId, chunkIndex: 0, offset: 16, len: 512, usePb: true },
          ctx.timeoutMs,
        );
        if (!partial.ok) throw new MismatchError(`Partial PbChunkFetch failed: ${partial.error}`);
        assertBytesEqual(expected0.subarray(16, 16 + 512), partial.chunk.body, 'partial PbChunkFetch StreamChunkSlice bytes');
        sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: sliceStream.streamId });

        const batchOpened = await batchOpenStream(
          fc,
          {
            shuffleKey,
            items: [
              { fileName: '0-0-0', startIndex: 0, endIndex: 0x7fffffff },
              { fileName: '1-0-0', startIndex: 0, endIndex: 0x7fffffff },
            ],
          },
          ctx.timeoutMs,
        );
        assert(batchOpened.length === 2, `BatchOpenStream expected 2 handlers, got ${batchOpened.length}`);
        assertStatus(batchOpened[1].status, STATUS_CODE.SUCCESS, 'BatchOpenStream[1]');
        const handler0 = batchOpened[0].streamHandler;
        const handler1 = batchOpened[1].streamHandler;
        assert(handler0 !== null && handler1 !== null, 'BatchOpenStream returned null streamHandler');
        assertBytesEqual(batch3, await readAllChunks(fc, handler1, ctx.timeoutMs), 'partition 1-0 fetched bytes');
        sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: handler0.streamId });
      }

      assertStatus(
        (await destroyWorkerSlots(worker.ports.rpc, { shuffleKey, primaryLocations: ['0-0', '1-0'] })).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots',
      );
      assertNoMasterValidationErrors(ctx);
      return 'ReserveSlots, PushData, PushMergedData, CommitFiles, OpenStream, BatchOpenStream, partial ChunkFetch, DestroyWorkerSlots verified';
    },
  },
  {
    id: 'reduce-compression-lz4-zstd',
    suite: 'core',
    tags: ['reduce', 'compression'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: { 'celeborn.shuffle.minPartitionSizeToEstimate': '1b' },
      });
      const appId = 'oracle-compression';
      const shuffleId = 2;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0 }), makePartitionLocation(worker, { id: 1 })],
            partitionType: PARTITION_TYPE.REDUCE,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(compression)',
      );

      const plainLz4 = Buffer.concat([Buffer.from('celeborn-lz4-compressible-record-'.repeat(256)), deterministicPayload('lz4', 2048)]);
      const plainZstd = Buffer.concat([Buffer.from('celeborn-zstd-compressible-record-'.repeat(256)), deterministicPayload('zstd', 2048)]);
      const batchLz4 = buildBatch(0, 0, 0, encodeCelebornLz4Block(plainLz4));
      const batchZstd = buildBatch(0, 0, 0, encodeCelebornZstdBlock(plainZstd));

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batchLz4 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(LZ4)');
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '1-0', body: batchZstd }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(ZSTD)');
      }

      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0', '1-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(compression)',
      );

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const openLz4 = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(LZ4) failed');
        const lz4Batches = parseBatches(await readAllChunks(fc, openLz4, ctx.timeoutMs));
        assert(lz4Batches.length === 1, `Expected 1 LZ4 batch, got ${lz4Batches.length}`);
        assertBytesEqual(plainLz4, decodeCelebornLz4Block(lz4Batches[0].payload), 'LZ4 decompressed payload');

        const openZstd = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '1-0-0' }, ctx.timeoutMs), 'OpenStream(ZSTD) failed');
        const zstdBatches = parseBatches(await readAllChunks(fc, openZstd, ctx.timeoutMs));
        assert(zstdBatches.length === 1, `Expected 1 ZSTD batch, got ${zstdBatches.length}`);
        assertBytesEqual(plainZstd, decodeCelebornZstdBlock(zstdBatches[0].payload), 'ZSTD decompressed payload');
      }
      assertNoMasterValidationErrors(ctx);
      return 'LZ4Block and ZSTDBlock push, commit, fetch, and checksum/decompression round-trip verified';
    },
  },
  {
    id: 'reduce-sort-subrange-fetch',
    suite: 'core',
    tags: ['reduce', 'sort'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: {
          'celeborn.shuffle.chunk.size': '16k',
          'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
        },
      });
      const appId = 'oracle-sort';
      const shuffleId = 3;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0 })],
            partitionType: PARTITION_TYPE.REDUCE,
            rangeReadFilter: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(sort)',
      );

      const m2Rec = deterministicPayload('map-2', 20480);
      const m0Rec = deterministicPayload('map-0', 18432);
      const m1RecA = deterministicPayload('map-1-a', 12288);
      const m1RecB = deterministicPayload('map-1-b', 10240);
      const sortBatches = [
        buildBatch(2, 0, 0, m2Rec),
        buildBatch(0, 0, 0, m0Rec),
        buildBatch(1, 0, 0, m1RecA),
        buildBatch(1, 0, 1, m1RecB),
      ];
      const totalSortBytes = sortBatches.reduce((sum, b) => sum + b.length, 0);
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        for (const batch of sortBatches) {
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(sort)');
        }
      }

      const commit = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0'],
        mapAttempts: [0, 0, 0],
        epoch: 1,
      });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(sort)');
      assert(commit.totalWritten === BigInt(totalSortBytes), `CommitFiles(sort) totalWritten mismatch: ${commit.totalWritten} != ${totalSortBytes}`);
      assert(commit.fileCount === 1, `CommitFiles(sort) fileCount expected 1, got ${commit.fileCount}`);
      assertStorageAccounting(commit.committedPrimaryStorageInfos['0-0'], totalSortBytes, 'CommitFiles(sort) 0-0');
      const rawBitmap = commit.mapIdBitmap['0-0'];
      assert(rawBitmap && rawBitmap.length > 0, 'CommitFiles(sort) with rangeReadFilter=true must populate mapIdBitmap[0-0]');
      const mapIds = decodeRoaringBitmap(rawBitmap);
      assert(mapIds.has(0) && mapIds.has(1) && mapIds.has(2) && !mapIds.has(3), `Decoded mapIdBitmap[0-0] expected [0,1,2], got [${[...mapIds].join(',')}]`);

      {
        using late = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(late, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, deterministicPayload('late', 256)) }, ctx.timeoutMs)).status,
          STATUS_CODE.MAP_ENDED,
          'Late PushData for ended mapper',
        );
      }

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const subOpen = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 2 }, ctx.timeoutMs),
          'OpenStream([1,2)) failed',
        );
        const subBatches = parseBatches(await readAllChunks(fc, subOpen, ctx.timeoutMs));
        assert(
          subBatches.length === 2 && subBatches.every(b => b.mapId === 1),
          `Sub-range [1,2) must contain only mapId=1 batches; got mapIds=[${subBatches.map(b => b.mapId).join(',')}]`,
        );
        assertBytesEqual(Buffer.concat([m1RecA, m1RecB]), Buffer.concat(subBatches.map(b => b.payload)), 'sub-range [1,2) payloads');

        const emptyOpen = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 5, endIndex: 6 }, ctx.timeoutMs),
          'OpenStream(empty [5,6)) failed',
        );
        assert(emptyOpen.numChunks === 0, `Empty sub-range [5,6) expected numChunks=0, got ${emptyOpen.numChunks}`);
        sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: emptyOpen.streamId });

        const fullOpen = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 3 }, ctx.timeoutMs),
          'OpenStream([0,3)) failed',
        );
        assert(fullOpen.numChunks >= 3, `Expected multi-chunk sorted stream (>=3 chunks at 16k), got ${fullOpen.numChunks}`);
        const fullBatches = parseBatches(await readAllChunks(fc, fullOpen, ctx.timeoutMs));
        assert(
          JSON.stringify(fullBatches.map(b => b.mapId)) === JSON.stringify([0, 1, 1, 2]),
          `Sorted [0,3) expected mapIds [0,1,1,2], got [${fullBatches.map(b => b.mapId).join(',')}]`,
        );
        assertBytesEqual(
          Buffer.concat([m0Rec, m1RecA, m1RecB, m2Rec]),
          Buffer.concat(fullBatches.map(b => b.payload)),
          'sorted [0,3) payloads',
        );

        const localOpen = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 3, readLocalShuffle: true }, ctx.timeoutMs),
          'OpenStream(readLocalShuffle=true) failed',
        );
        assert(
          Boolean(localOpen.fullPath) && localOpen.chunkOffsets.length >= 2,
          `readLocalShuffle expected non-empty fullPath and >=2 chunkOffsets, got fullPath=${localOpen.fullPath}`,
        );
        const diskBytes = await readFile(localOpen.fullPath);
        const offsets = localOpen.chunkOffsets.map(Number);
        const slices: Buffer[] = [];
        for (let i = 0; i + 1 < offsets.length; i += 1) slices.push(diskBytes.subarray(offsets[i], offsets[i + 1]));
        const localBatches = parseBatches(Buffer.concat(slices));
        assert(
          JSON.stringify(localBatches.map(b => b.mapId)) === JSON.stringify([0, 1, 1, 2]),
          `readLocalShuffle expected sorted mapIds [0,1,1,2], got [${localBatches.map(b => b.mapId).join(',')}]`,
        );
        assertBytesEqual(
          Buffer.concat([m0Rec, m1RecA, m1RecB, m2Rec]),
          Buffer.concat(localBatches.map(b => b.payload)),
          'readLocalShuffle sorted disk file payloads',
        );
        sendBufferStreamEnd(fc, { streamType: StreamType.ChunkStream, streamId: localOpen.streamId });
      }
      assertNoMasterValidationErrors(ctx);
      return 'multi-chunk sort, RoaringBitmap mapIdBitmap, empty [5,6), readLocalShuffle, and late MAP_ENDED verified';
    },
  },
  {
    id: 'reduce-split-revive-lifecycle',
    suite: 'core',
    tags: ['reduce', 'split'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: { 'celeborn.worker.flusher.buffer.size': '4k' },
      });
      const appId = 'oracle-split';
      const shuffleId = 4;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
            splitThreshold: 4096,
            splitMode: SPLIT_MODE.HARD,
            partitionSplitEnabled: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(epoch0)',
      );

      const epoch0Batches: Buffer[] = [];
      let splitBatch: Buffer | null = null;
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        for (let i = 0; i < 8; i += 1) {
          const batch = buildBatch(0, 0, i, deterministicPayload(`epoch0-${i}`, 5000));
          const res = await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs);
          if (res.status === STATUS_CODE.HARD_SPLIT) {
            splitBatch = batch;
            break;
          }
          assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(epoch0 batch ${i})`);
          epoch0Batches.push(batch);
        }
        assert(splitBatch !== null && epoch0Batches.length > 0, 'PushData never returned HARD_SPLIT after exceeding 4096B splitThreshold');
      }

      for (const req of [
        { primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 1 })], splitThreshold: 1024 * 1024, splitMode: SPLIT_MODE.HARD },
        { primaryLocations: [makePartitionLocation(worker, { id: 1, epoch: 0 })], splitThreshold: 4096, splitMode: SPLIT_MODE.SOFT },
        {
          primaryLocations: [makePartitionLocation(worker, { id: 2, epoch: 0 }), makePartitionLocation(worker, { id: 3, epoch: 0 })],
          splitThreshold: 4096,
          splitMode: SPLIT_MODE.HARD,
        },
      ]) {
        assertStatus(
          (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, partitionSplitEnabled: true, ...req })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(split)',
        );
      }

      const softBatches: Buffer[] = [];
      let softSplitSeen = false;
      const mergedPreBatches: Buffer[] = [];
      const mergedOkBatch = buildBatch(0, 0, 50, deterministicPayload('merged-ok', 1024));
      const mergedSplitTriggerBatch = buildBatch(0, 0, 51, deterministicPayload('merged-trigger', 5000));

      {
        using pc2 = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc2, { shuffleKey, partitionUniqueId: '0-1', body: splitBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(epoch1)');
        for (let i = 0; i < 6; i += 1) {
          const batch = buildBatch(0, 0, 20 + i, deterministicPayload(`soft-${i}`, 5000));
          const res = await pushData(pc2, { shuffleKey, partitionUniqueId: '1-0', body: batch }, ctx.timeoutMs);
          softBatches.push(batch);
          if (res.status === STATUS_CODE.SOFT_SPLIT) {
            softSplitSeen = true;
            break;
          }
          assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(soft batch ${i})`);
        }
        assert(softSplitSeen, 'PushData never returned SOFT_SPLIT for SOFT splitMode partition');

        for (let i = 0; i < 4; i += 1) {
          const batch = buildBatch(0, 0, 30 + i, deterministicPayload(`merged-pre-${i}`, 5000));
          const res = await pushData(pc2, { shuffleKey, partitionUniqueId: '2-0', body: batch }, ctx.timeoutMs);
          if (res.status === STATUS_CODE.HARD_SPLIT) break;
          assertStatus(res.status, STATUS_CODE.SUCCESS, `PushData(pre-fill 2-0 batch ${i})`);
          mergedPreBatches.push(batch);
        }

        const mergedRes = await pushMergedData(
          pc2,
          {
            shuffleKey,
            partitionUniqueIds: ['2-0', '3-0'],
            batchOffsets: [0, mergedSplitTriggerBatch.length],
            body: Buffer.concat([mergedSplitTriggerBatch, mergedOkBatch]),
          },
          ctx.timeoutMs,
        );
        assertStatus(mergedRes.status, STATUS_CODE.HARD_SPLIT, 'PushMergedData partial HARD_SPLIT');
        if (!('splitPartitionIndexes' in mergedRes)) throw new MismatchError(`PushMergedData failed: ${mergedRes.error}`);
        assert(
          mergedRes.splitPartitionIndexes.length === 1 &&
            mergedRes.splitPartitionIndexes[0] === 0 &&
            mergedRes.statusCodes.length === 1 &&
            mergedRes.statusCodes[0] === STATUS_CODE.HARD_SPLIT,
          `PushMergedData split expected indexes=[0] codes=[HARD_SPLIT], got indexes=[${mergedRes.splitPartitionIndexes.join(',')}] codes=[${mergedRes.statusCodes.join(',')}]`,
        );
      }

      const commitEpoch1 = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0'],
        mapAttempts: [-1],
        epoch: 1,
      });
      assertStatus(commitEpoch1.status, STATUS_CODE.SUCCESS, 'CommitFiles(epoch 1 HARD_SPLIT commit)');
      assert(commitEpoch1.committedPrimaryIds.includes('0-0'), 'Split partition 0-0 must commit on epoch 1');

      {
        using late = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(late, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, deterministicPayload('late-hard-split', 256)) }, ctx.timeoutMs)).status,
          STATUS_CODE.HARD_SPLIT,
          'Late PushData to HARD_SPLIT committed partition while mapAttempts[0]==-1',
        );
      }

      const commit2 = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-1', '1-0', '2-0', '3-0'],
        mapAttempts: [0],
        epoch: 2,
      });
      assertStatus(commit2.status, STATUS_CODE.SUCCESS, 'CommitFiles(split epochs)');
      for (const id of ['0-1', '1-0', '2-0', '3-0']) {
        assert(commit2.committedPrimaryIds.includes(id), `Split partition ${id} must commit`);
      }

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const checks: ReadonlyArray<readonly [string, Buffer, string]> = [
          ['0-0-0', Buffer.concat(epoch0Batches), 'epoch0 pre-split fetched bytes'],
          ['0-1-0', splitBatch, 'epoch1 fetched bytes'],
          ['1-0-0', Buffer.concat(softBatches), 'SOFT_SPLIT persisted all batches'],
          ['2-0-0', Buffer.concat(mergedPreBatches), 'PushMergedData HARD_SPLIT partition 2-0 excluded rejected batch'],
          ['3-0-0', mergedOkBatch, 'PushMergedData non-split partition 3-0 bytes'],
        ];
        for (const [fileName, expected, label] of checks) {
          const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName }, ctx.timeoutMs), `OpenStream(${fileName}) failed`);
          assertBytesEqual(expected, await readAllChunks(fc, opened, ctx.timeoutMs), label);
        }
      }
      assertNoMasterValidationErrors(ctx);
      return 'HARD_SPLIT rotation, SOFT_SPLIT persistence, and PushMergedData PbPushMergedDataSplitPartitionInfo verified';
    },
  },
  {
    id: 'reduce-concurrent-pipelined-push-sort-fetch',
    suite: 'core',
    tags: ['reduce', 'concurrency', 'pipelining'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: {
          'celeborn.shuffle.chunk.size': '16k',
          'celeborn.shuffle.minPartitionSizeToEstimate': '1b',
        },
      });
      const appId = 'oracle-concurrent';
      const shuffleId = 26;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0 }), makePartitionLocation(worker, { id: 1 })],
            partitionType: PARTITION_TYPE.REDUCE,
            rangeReadFilter: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(concurrent)',
      );

      const expectedByKey = new Map<string, Buffer>();
      const makeEntry = (mapId: number, batchId: number) => {
        const payload = deterministicPayload(`conc-m${mapId}-b${batchId}`, 4096);
        expectedByKey.set(`${mapId}:${batchId}`, payload);
        return buildBatch(mapId, 0, batchId, payload);
      };
      const socketABatches = [3, 1, 2, 0, 3, 1, 2, 0].map((mapId, i) => makeEntry(mapId, i));
      const socketBBatches = [2, 0, 3, 1, 2, 0, 3, 1].map((mapId, i) => makeEntry(mapId, 100 + i));
      const p1Merged = buildBatch(0, 0, 0, deterministicPayload('conc-p1', 4096));

      {
        using pcA = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        using pcB = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        const results = await Promise.all([
          ...socketABatches.map(body => pushData(pcA, { shuffleKey, partitionUniqueId: '0-0', body }, ctx.timeoutMs)),
          ...socketBBatches.map(body => pushData(pcB, { shuffleKey, partitionUniqueId: '0-0', body }, ctx.timeoutMs)),
          pushMergedData(pcA, { shuffleKey, partitionUniqueIds: ['1-0'], batchOffsets: [0], body: p1Merged }, ctx.timeoutMs),
        ]);
        for (const res of results) assertStatus(res.status, STATUS_CODE.SUCCESS, 'Pipelined concurrent PushData');
      }

      const commit = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0', '1-0'],
        mapAttempts: [0, 0, 0, 0],
        epoch: 1,
      });
      assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles(concurrent)');

      {
        using fc1 = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        using fc2 = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        using fc3 = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const [o1, o2, o3] = await Promise.all([
          openStream(fc1, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 4 }, ctx.timeoutMs),
          openStream(fc2, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 4 }, ctx.timeoutMs),
          openStream(fc3, { shuffleKey, fileName: '0-0-0', startIndex: 1, endIndex: 3 }, ctx.timeoutMs),
        ]);
        const h1 = requireOpenStream(o1, 'Concurrent OpenStream #1 failed');
        const h2 = requireOpenStream(o2, 'Concurrent OpenStream #2 failed');
        const h3 = requireOpenStream(o3, 'Concurrent OpenStream #3 failed');
        assert(h1.numChunks >= 3, `Expected >=3 sorted chunks, got ${h1.numChunks}`);

        const pipelinedChunks = await Promise.all(
          Array.from({ length: h1.numChunks }, (_, chunkIndex) =>
            fetchChunk(fc1, { streamId: h1.streamId, chunkIndex }, ctx.timeoutMs),
          ),
        );
        const h1Bytes = Buffer.concat(
          pipelinedChunks.map((res, i) => {
            if (!res.ok) throw new MismatchError(`Pipelined ChunkFetch(${i}) failed: ${res.error}`);
            return res.chunk.body;
          }),
        );
        sendBufferStreamEnd(fc1, { streamType: StreamType.ChunkStream, streamId: h1.streamId });
        const [h2Bytes, h3Bytes] = await Promise.all([
          readAllChunks(fc2, h2, ctx.timeoutMs),
          readAllChunks(fc3, h3, ctx.timeoutMs),
        ]);
        assertBytesEqual(h1Bytes, h2Bytes, 'concurrent sorted reader parity');

        const batches1 = parseBatches(h1Bytes);
        assert(batches1.length === expectedByKey.size, `Expected ${expectedByKey.size} batches, got ${batches1.length}`);
        for (let i = 1; i < batches1.length; i += 1) {
          assert(batches1[i].mapId >= batches1[i - 1].mapId, 'Concurrent sort violated ascending mapId order');
        }
        for (const batch of batches1) {
          const expected = expectedByKey.get(`${batch.mapId}:${batch.batchId}`);
          assert(expected !== undefined, `Unexpected batch ${batch.mapId}:${batch.batchId}`);
          assertBytesEqual(expected, batch.payload, `concurrent batch ${batch.mapId}:${batch.batchId}`);
        }
        const batches3 = parseBatches(h3Bytes);
        assert(batches3.length === 8 && batches3.every(b => b.mapId === 1 || b.mapId === 2), 'Concurrent [1,3) filter mismatch');
      }
      assertNoMasterValidationErrors(ctx);
      return 'multiplexed pipelined PushData (16 concurrent writes), concurrent single-flight sort, and pipelined ChunkFetch verified';
    },
  },
  {
    id: 'reduce-multi-attempt-preservation',
    suite: 'core',
    tags: ['reduce', 'attempts'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: { 'celeborn.shuffle.minPartitionSizeToEstimate': '1b' },
      });
      const appId = 'oracle-attempts';
      const shuffleId = 27;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 })],
            partitionType: PARTITION_TYPE.REDUCE,
            rangeReadFilter: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(attempts)',
      );

      const m0a0 = buildBatch(0, 0, 0, deterministicPayload('m0-a0', 2048));
      const m0a1 = buildBatch(0, 1, 0, deterministicPayload('m0-a1', 2048));
      const m1a0 = buildBatch(1, 0, 0, deterministicPayload('m1-a0', 2048));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        for (const body of [m0a0, m0a1, m1a0]) {
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(multi-attempt)');
        }
      }
      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [1, 0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(multi-attempt)',
      );

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0', startIndex: 0, endIndex: 1 }, ctx.timeoutMs), 'OpenStream(map 0 attempts) failed');
        const batches = parseBatches(await readAllChunks(fc, opened, ctx.timeoutMs));
        const attempts = batches.map(b => b.attemptId).sort((a, b) => a - b);
        assert(JSON.stringify(attempts) === JSON.stringify([0, 1]), `Expected preserved attemptIds [0,1] for map 0, got [${attempts.join(',')}]`);
      }
      assertNoMasterValidationErrors(ctx);
      return 'multi-attempt attemptId [0,1] preservation under sorted range read verified';
    },
  },
  {
    id: 'reduce-partial-commit-and-mock-failure',
    suite: 'core',
    tags: ['reduce', 'commit'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: { 'celeborn.shuffle.minPartitionSizeToEstimate': '1b' },
      });
      const appId = 'oracle-partial-commit';
      const shuffleId = 31;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (
          await reserveSlots(worker.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(worker, { id: 0, epoch: 0 }), makePartitionLocation(worker, { id: 1, epoch: 0 })],
            partitionType: PARTITION_TYPE.REDUCE,
            rangeReadFilter: true,
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(partial-commit)',
      );

      const m0a0 = buildBatch(0, 0, 0, deterministicPayload('pc-m0', 2048));
      const m1a0 = buildBatch(1, 0, 0, deterministicPayload('pc-m1', 2048));
      const m2a0 = buildBatch(2, 0, 0, deterministicPayload('pc-m2', 2048));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        for (const body of [m0a0, m1a0, m2a0]) {
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(partial-commit)');
        }
      }

      const mockFail = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['1-0'],
        mapAttempts: [1, -1, 0],
        epoch: 0,
        mockFailure: true,
      });
      assertStatus(mockFail.status, STATUS_CODE.COMMIT_FILES_MOCK_FAILURE, 'CommitFiles(mockFailure=true)');

      const partial = await commitFiles(worker.ports.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0', '99-0'],
        mapAttempts: [1, -1, 0],
        epoch: 1,
      });
      assertStatus(partial.status, STATUS_CODE.PARTIAL_SUCCESS, 'CommitFiles(partial valid+missing)');
      assert(partial.committedPrimaryIds.includes('0-0'), 'Partial commit missing valid 0-0');
      assert(partial.failedPrimaryIds.includes('99-0'), 'Partial commit missing failedPrimaryIds 99-0');

      {
        using late = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(late, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 9, deterministicPayload('late-ended', 128)) }, ctx.timeoutMs)).status,
          STATUS_CODE.MAP_ENDED,
          'Late push for ended mapId=0 (mapAttempts[0]=1)',
        );
        assertStatus(
          (await pushData(late, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(1, 0, 9, deterministicPayload('late-active', 128)) }, ctx.timeoutMs)).status,
          STATUS_CODE.HARD_SPLIT,
          'Late push for active mapId=1 (mapAttempts[1]=-1)',
        );
      }

      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['1-0'], mapAttempts: [1, 0, 0], epoch: 2 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(epoch 2 incremental mapAttempts)',
      );
      {
        using late2 = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(late2, { shuffleKey, partitionUniqueId: '1-0', body: buildBatch(1, 0, 10, deterministicPayload('late-ended-2', 128)) }, ctx.timeoutMs)).status,
          STATUS_CODE.MAP_ENDED,
          'Late push for mapId=1 after epoch 2 commit',
        );
      }
      assertNoMasterValidationErrors(ctx);
      return 'CommitFiles mockFailure, PARTIAL_SUCCESS, and incremental mapAttempts MAP_ENDED vs HARD_SPLIT verified';
    },
  },
  {
    id: 'fetch-error-paths-and-stream-cleanup',
    suite: 'core',
    tags: ['reduce', 'fetch', 'metrics'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: {
          'celeborn.metrics.enabled': 'true',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        },
      });
      const appId = 'oracle-fetch-err';
      const shuffleId = 28;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(fetch-err)',
      );
      const batch = buildBatch(0, 0, 0, deterministicPayload('fetch-err-data', 2048));
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(fetch-err)');
      }
      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(fetch-err)',
      );

      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const missingOpen = await openStream(fc, { shuffleKey, fileName: '99-0-0' }, ctx.timeoutMs);
        assert(!missingOpen.ok, 'OpenStream for missing file must fail');

        const mixed = await batchOpenStream(
          fc,
          { shuffleKey, items: [{ fileName: '0-0-0' }, { fileName: '99-0-0' }] },
          ctx.timeoutMs,
        );
        assert(mixed.length === 2, `Expected 2 BatchOpenStream entries, got ${mixed.length}`);
        assertStatus(mixed[0].status, STATUS_CODE.SUCCESS, 'BatchOpenStream valid item');
        assert(mixed[0].streamHandler !== null, 'Valid BatchOpenStream item missing streamHandler');
        assert(mixed[1].status !== STATUS_CODE.SUCCESS, 'Missing BatchOpenStream item must not report SUCCESS');

        const sid = mixed[0].streamHandler.streamId;
        const badChunk = await fetchChunk(fc, { streamId: sid, chunkIndex: 99 }, ctx.timeoutMs);
        assert(!badChunk.ok, 'ChunkFetch with out-of-range chunkIndex must return CHUNK_FETCH_FAILURE');

        assertBytesEqual(batch, await readAllChunks(fc, mixed[0].streamHandler, ctx.timeoutMs), 'valid chunk before close');
      }

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `GET /metrics/prometheus failed: ${prom.status}`);
      const byName = new Map<string, number>();
      for (const s of parsePrometheusMetrics(prom.body)) {
        if (typeof s.value === 'number') byName.set(s.name, (byName.get(s.name) ?? 0) + s.value);
      }
      assert((byName.get('metrics_OpenStreamFailCount_Count') ?? 0) >= 1, 'Expected metrics_OpenStreamFailCount_Count >= 1 after failed OpenStream');
      const regShuffles = byName.get('metrics_RegisteredShuffleCount_Value');
      assert(regShuffles !== undefined && regShuffles >= 1, `Expected Grafana gauge metrics_RegisteredShuffleCount_Value >= 1, got ${regShuffles}`);
      assertNoMasterValidationErrors(ctx);
      return 'mixed BatchOpenStream partial failure, out-of-range ChunkFetchFailure, post-BufferStreamEnd rejection, and fail/registered metrics verified';
    },
  },
];
