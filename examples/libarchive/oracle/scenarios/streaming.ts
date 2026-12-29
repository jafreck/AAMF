import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import {
  LARGE_STREAM_ENTRY_BYTES,
  LARGE_STREAM_ENTRY_COUNT,
  LARGE_STREAM_TOTAL_BYTES,
  MANY_ENTRIES_COUNT,
  SMALL_STREAM_ENTRY_BYTES,
  SMALL_STREAM_ENTRY_COUNT,
  WRITE_STREAM_LARGE_BYTES,
  WRITE_STREAM_SMALL_BYTES,
  writeIncompressibleFile,
  writeManyEntriesTar,
  writeStreamingTarGz,
} from '../fixtures.ts';
import type { ProbeInspectResult } from '../types.ts';
import { asUtf8, assertNoCrash, fileExists, firstDiff, mustExec } from '../util.ts';
import {
  type Scenario,
  entryMetadataSummary,
  measurePeakRss,
  normalizeInspectResult,
  parseJsonOutput,
  readRequiredOutput,
  runProbeInspect,
} from './helpers.ts';

const CHUNK_SIZES = [1, 3, 7, 13, 513] as const;
const EXTRA_SEED_CHUNK_SIZES = [1, 7, 513] as const;
const CHUNK_FIXTURES = [
  'sample-base.tar',
  'sample-base.tar.gz',
  'stacked.tar.gz.uu',
  'stacked.tar.gz.b64',
  'zip-data-descriptor.zip',
  'tar-gnu-sparse-10.tar',
  'cpio-crc-valid.cpio',
  'cpio-newc-hardlinks.cpio',
] as const;

const BOMB_FIXTURES = ['malformed-zip-bomb-high-ratio.zip', 'malformed-gzip-bomb-high-ratio.tar.gz'] as const;
const MAX_BOMB_EXPAND_BYTES = 262144;
export const RSS_DELTA_LIMIT_BYTES = 24 * 1024 * 1024;
export const MIN_PLAUSIBLE_RSS_BYTES = 512 * 1024;
export const RELEASE_STREAM_MAX_MS = 24_000;

function assertRssDelta(
  label: string,
  smallBytes: number,
  largeBytes: number,
  caseId: string,
  phaseId: string,
): void {
  if (smallBytes < MIN_PLAUSIBLE_RSS_BYTES || largeBytes < MIN_PLAUSIBLE_RSS_BYTES) {
    throw new MismatchError(
      `Implausible peak RSS measurements for ${label} (small=${smallBytes}, large=${largeBytes})`,
      { caseId, phaseId },
    );
  }
  const deltaBytes = largeBytes - smallBytes;
  if (deltaBytes > RSS_DELTA_LIMIT_BYTES) {
    throw new MismatchError(
      `${label} RSS grew by ${deltaBytes} bytes (small=${smallBytes}, large=${largeBytes}), exceeding O(1) delta ceiling ${RSS_DELTA_LIMIT_BYTES} bytes`,
      { caseId, phaseId },
    );
  }
}

export const STREAMING_SCENARIOS: readonly Scenario[] = [
  {
    id: 'streaming-chunk-boundaries',
    category: 'streaming-and-memory',
    unit: 'core-stream',
    async run({ binaries, fixturesDir, exec }) {
      const caseId = 'streaming-chunk-boundaries';
      const results: Record<string, unknown> = {};
      const verifyChunked = (
        label: string,
        fixturePath: string,
        sizes: readonly number[],
        noSeek: boolean,
        extraOpts: readonly string[] = [],
      ) => {
        const baseline = normalizeInspectResult(
          runProbeInspect(
            binaries['libarchive-probe'],
            fixturePath,
            { chunkSize: 16384, noSeek, options: [...extraOpts] },
            exec,
            caseId,
            `${label}-16384`,
          ).parsed,
        );
        for (const chunkSize of sizes) {
          const chunkNorm = normalizeInspectResult(
            runProbeInspect(
              binaries['libarchive-probe'],
              fixturePath,
              { chunkSize, noSeek, options: [...extraOpts] },
              exec,
              caseId,
              `${label}-chunk-${chunkSize}`,
            ).parsed,
          );
          const diff = firstDiff(baseline, chunkNorm);
          if (diff) {
            throw new MismatchError(`Chunk size ${chunkSize} diverged from 16384 on ${label}: ${diff}`, {
              caseId,
              phaseId: `${label}-chunk-${chunkSize}`,
            });
          }
        }
        const skipNorm = normalizeInspectResult(
          runProbeInspect(
            binaries['libarchive-probe'],
            fixturePath,
            { chunkSize: Math.max(7, sizes[0]), skipData: true, noSeek, options: [...extraOpts] },
            exec,
            caseId,
            `${label}-skip`,
          ).parsed,
        );
        const skipDiff = firstDiff(entryMetadataSummary(baseline), entryMetadataSummary(skipNorm));
        if (skipDiff) {
          throw new MismatchError(`archive_read_data_skip altered entry metadata on ${label}: ${skipDiff}`, {
            caseId,
            phaseId: `${label}-skip`,
          });
        }
        results[label] = { entryCount: baseline.entries.length, inspected: baseline };
      };

      for (const fixtureName of CHUNK_FIXTURES) {
        verifyChunked(fixtureName, join(fixturesDir, fixtureName), CHUNK_SIZES, true);
      }

      const generatedDir = join(fixturesDir, 'streaming-seeds');
      if (await fileExists(generatedDir)) {
        for (const name of (await readdir(generatedDir)).sort()) {
          const isXar = name.endsWith('.xar');
          const noSeek = !name.endsWith('.7z') && !isXar;
          const sizes = isXar ? [513] : EXTRA_SEED_CHUNK_SIZES;
          const extraOpts = name.endsWith('.mtree') ? ['mtree:!checkfs'] : [];
          verifyChunked(`seed/${name}`, join(generatedDir, name), sizes, noSeek, extraOpts);
        }
      }

      return { result: results, producedArchives: [] };
    },
  },
  {
    id: 'streaming-memory-and-bomb-bounds',
    category: 'streaming-and-memory',
    unit: 'core-stream',
    async run({ binaries, fixturesDir, workDir, exec, rusageExec, isRelease }) {
      const caseId = 'streaming-memory-and-bomb-bounds';
      if (!rusageExec) {
        throw new SetupError('streaming-memory-and-bomb-bounds requires compiled rusage-exec to enforce O(1) RSS bounds');
      }

      const streamDir = join(fixturesDir, 'streaming');
      const smallPath = join(streamDir, 'streaming-small.tar.gz');
      const largePath = join(streamDir, 'streaming-96mb.tar.gz');
      const writeSrc = join(streamDir, 'write-src');
      const manyTarPath = join(streamDir, 'streaming-many-entries.tar');
      if (!(await fileExists(smallPath))) {
        await mkdir(writeSrc, { recursive: true });
        await Promise.all([
          writeStreamingTarGz(smallPath, SMALL_STREAM_ENTRY_BYTES, SMALL_STREAM_ENTRY_COUNT),
          writeStreamingTarGz(largePath, LARGE_STREAM_ENTRY_BYTES, LARGE_STREAM_ENTRY_COUNT),
          writeIncompressibleFile(join(writeSrc, 'small.bin'), WRITE_STREAM_SMALL_BYTES, 0x11111111),
          writeIncompressibleFile(join(writeSrc, 'large.bin'), WRITE_STREAM_LARGE_BYTES, 0x22222222),
          writeManyEntriesTar(manyTarPath, MANY_ENTRIES_COUNT),
        ]);
      }

      const inspectArgs = (archivePath: string) => [
        'inspect',
        '--no-seek',
        '--chunk-size',
        '4096',
        '--max-expand-bytes',
        String(128 * 1024 * 1024),
        archivePath,
      ];

      const smallRun = await measurePeakRss(
        rusageExec,
        join(workDir, 'rss-small.json'),
        binaries['libarchive-probe'],
        inspectArgs(smallPath),
        exec,
        caseId,
        'rss-small',
      );
      if (smallRun.result.status !== 0) {
        throw new MismatchError(`Small stream inspect failed: ${asUtf8(smallRun.result.stderr)}`, {
          caseId,
          phaseId: 'rss-small',
        });
      }
      const largeStart = Date.now();
      const largeRun = await measurePeakRss(
        rusageExec,
        join(workDir, 'rss-large.json'),
        binaries['libarchive-probe'],
        inspectArgs(largePath),
        exec,
        caseId,
        'rss-large',
      );
      const largeElapsedMs = Date.now() - largeStart;
      const hugeParsed = parseJsonOutput<ProbeInspectResult>(
        largeRun.result,
        'libarchive-probe inspect (96 MiB)',
        caseId,
        'rss-large',
      );
      if (largeRun.result.status !== 0 || hugeParsed.status !== 'ok') {
        throw new MismatchError(`96 MiB streaming inspect failed: ${hugeParsed.error ?? asUtf8(largeRun.result.stderr)}`, {
          caseId,
          phaseId: 'rss-large',
        });
      }
      assertRssDelta('probe inspect', smallRun.maxRssBytes, largeRun.maxRssBytes, caseId, 'rss-large');
      if (isRelease && largeElapsedMs > RELEASE_STREAM_MAX_MS) {
        throw new MismatchError(
          `Release streaming throughput too slow: 96 MiB incompressible tar.gz took ${largeElapsedMs}ms (limit ${RELEASE_STREAM_MAX_MS}ms)`,
          { caseId, phaseId: 'release-throughput' },
        );
      }

      const tarSmall = await measurePeakRss(
        rusageExec,
        join(workDir, 'tar-rss-small.json'),
        binaries.bsdtar,
        ['-tf', smallPath],
        exec,
        caseId,
        'tar-rss-small',
      );
      const tarLarge = await measurePeakRss(
        rusageExec,
        join(workDir, 'tar-rss-large.json'),
        binaries.bsdtar,
        ['-tf', largePath],
        exec,
        caseId,
        'tar-rss-large',
      );
      if (tarSmall.result.status !== 0 || tarLarge.result.status !== 0) {
        throw new MismatchError(`bsdtar -tf failed on streaming tar.gz: ${asUtf8(tarLarge.result.stderr)}`, {
          caseId,
          phaseId: 'tar-rss-large',
        });
      }
      assertRssDelta('bsdtar -tf', tarSmall.maxRssBytes, tarLarge.maxRssBytes, caseId, 'tar-rss-large');

      const writeSmallOut = join(workDir, 'write-small.tar.gz');
      const writeLargeOut = join(workDir, 'write-large.tar.gz');
      const writeSmall = await measurePeakRss(
        rusageExec,
        join(workDir, 'write-rss-small.json'),
        binaries.bsdtar,
        ['-cf', writeSmallOut, '--format', 'pax', '--gzip', '--options', 'gzip:compression-level=1', '-C', writeSrc, 'small.bin'],
        exec,
        caseId,
        'write-rss-small',
      );
      const writeLarge = await measurePeakRss(
        rusageExec,
        join(workDir, 'write-rss-large.json'),
        binaries.bsdtar,
        ['-cf', writeLargeOut, '--format', 'pax', '--gzip', '--options', 'gzip:compression-level=1', '-C', writeSrc, 'large.bin'],
        exec,
        caseId,
        'write-rss-large',
      );
      if (writeSmall.result.status !== 0 || writeLarge.result.status !== 0) {
        throw new MismatchError(`bsdtar -cf streaming write failed: ${asUtf8(writeLarge.result.stderr)}`, {
          caseId,
          phaseId: 'write-rss-large',
        });
      }
      await readRequiredOutput(writeLargeOut, 'bsdtar -cf streaming write', caseId, 'write-rss-large');
      assertRssDelta('bsdtar -cf write', writeSmall.maxRssBytes, writeLarge.maxRssBytes, caseId, 'write-rss-large');
      await rm(writeSmallOut, { force: true });
      await rm(writeLargeOut, { force: true });

      const extSmallDir = join(workDir, 'ext-small');
      const extLargeDir = join(workDir, 'ext-large');
      await Promise.all([mkdir(extSmallDir, { recursive: true }), mkdir(extLargeDir, { recursive: true })]);
      const extSmall = await measurePeakRss(
        rusageExec,
        join(workDir, 'ext-rss-small.json'),
        binaries.bsdtar,
        ['-xf', smallPath, '-C', extSmallDir],
        exec,
        caseId,
        'ext-rss-small',
      );
      const extLarge = await measurePeakRss(
        rusageExec,
        join(workDir, 'ext-rss-large.json'),
        binaries.bsdtar,
        ['-xf', largePath, '-C', extLargeDir],
        exec,
        caseId,
        'ext-rss-large',
      );
      await rm(extSmallDir, { recursive: true, force: true });
      await rm(extLargeDir, { recursive: true, force: true });
      if (extSmall.result.status !== 0 || extLarge.result.status !== 0) {
        throw new MismatchError(`bsdtar -xf streaming extract failed: ${asUtf8(extLarge.result.stderr)}`, {
          caseId,
          phaseId: 'ext-rss-large',
        });
      }
      assertRssDelta('bsdtar -xf extract', extSmall.maxRssBytes, extLarge.maxRssBytes, caseId, 'ext-rss-large');

      const hugeNorm = normalizeInspectResult(hugeParsed);
      const hugeTotalBytes = hugeNorm.entries.reduce((sum, entry) => sum + (entry.data_bytes ?? 0), 0);
      if (hugeNorm.entries.length !== LARGE_STREAM_ENTRY_COUNT || hugeTotalBytes !== LARGE_STREAM_TOTAL_BYTES) {
        throw new MismatchError(
          `96 MiB streaming size mismatch: expected ${LARGE_STREAM_ENTRY_COUNT} entries / ${LARGE_STREAM_TOTAL_BYTES} bytes, got ${hugeNorm.entries.length} entries / ${hugeTotalBytes} bytes`,
          { caseId, phaseId: 'rss-large' },
        );
      }

      const manyInspect = runProbeInspect(
        binaries['libarchive-probe'],
        manyTarPath,
        { noSeek: true, skipData: true },
        exec,
        caseId,
        'many-entries-inspect',
      );
      if (manyInspect.result.status !== 0 || manyInspect.parsed.status !== 'ok') {
        throw new MismatchError(
          `Many-entries streaming inspect failed: ${manyInspect.parsed.error ?? asUtf8(manyInspect.result.stderr)}`,
          { caseId, phaseId: 'many-entries-inspect' },
        );
      }
      const manyCount = manyInspect.parsed.entries?.length ?? 0;
      const manyTarList = mustExec(exec, binaries.bsdtar, ['-tf', manyTarPath], {
        label: 'bsdtar -tf many-entries',
        caseId,
        phaseId: 'many-entries-bsdtar',
      });
      const manyListedCount = asUtf8(manyTarList.stdout).split(/\r?\n/).filter(Boolean).length;
      if (manyCount !== MANY_ENTRIES_COUNT || manyListedCount !== MANY_ENTRIES_COUNT) {
        throw new MismatchError(
          `Many-entries count mismatch: expected ${MANY_ENTRIES_COUNT}, inspect=${manyCount}, bsdtar=${manyListedCount}`,
          { caseId, phaseId: 'many-entries-inspect' },
        );
      }

      const bombRejected: Record<string, boolean> = {};
      for (const bombName of BOMB_FIXTURES) {
        const bomb = runProbeInspect(
          binaries['libarchive-probe'],
          join(fixturesDir, bombName),
          { maxExpandBytes: MAX_BOMB_EXPAND_BYTES },
          exec,
          caseId,
          `bomb-${bombName}`,
        );
        if (bomb.result.status === 0 && bomb.parsed.status === 'ok') {
          throw new MismatchError(`Decompression bomb ${bombName} exceeded maxExpandBytes without error`, {
            caseId,
            phaseId: `bomb-${bombName}`,
          });
        }
        bombRejected[bombName] = true;
      }

      const cliZipBombHeader = exec(binaries.bsdunzip, ['-tq', join(fixturesDir, 'malformed-zip-bomb-header.zip')]);
      assertNoCrash(cliZipBombHeader, 'bsdunzip zip-bomb-header', caseId, 'cli-bomb-zip-header');
      if (cliZipBombHeader.status === 0) {
        throw new MismatchError('bsdunzip -tq accepted malformed-zip-bomb-header.zip', {
          caseId,
          phaseId: 'cli-bomb-zip-header',
        });
      }
      const cliTarZipBomb = exec(binaries.bsdtar, ['-tf', join(fixturesDir, 'malformed-zip-bomb-header.zip')]);
      assertNoCrash(cliTarZipBomb, 'bsdtar zip-bomb-header', caseId, 'cli-bomb-tar-zip');
      const cliNestedGzip = exec(binaries.bsdtar, ['-tf', join(fixturesDir, 'malformed-nested-gzip-bomb.tar.gz')]);
      assertNoCrash(cliNestedGzip, 'bsdtar nested-gzip-bomb', caseId, 'cli-bomb-nested-gzip');

      return {
        result: {
          hugeStream: hugeNorm,
          boundedRss: true,
          writeBoundedRss: true,
          extractBoundedRss: true,
          manyEntriesCount: manyCount,
          bombRejected,
          cliBombHeaderRejected: true,
        },
        producedArchives: [],
      };
    },
  },
];
