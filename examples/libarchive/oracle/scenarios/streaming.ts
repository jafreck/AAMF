import { join } from 'node:path';
import { MismatchError } from '../errors.ts';
import {
  LARGE_STREAM_ENTRY_BYTES,
  LARGE_STREAM_ENTRY_COUNT,
  LARGE_STREAM_TOTAL_BYTES,
  SMALL_STREAM_ENTRY_BYTES,
  SMALL_STREAM_ENTRY_COUNT,
  writeStreamingTarGz,
} from '../fixtures.ts';
import type { ProbeInspectResult } from '../types.ts';
import { asUtf8, firstDiff } from '../util.ts';
import {
  type Scenario,
  entryMetadataSummary,
  measurePeakRss,
  normalizeInspectResult,
  parseJsonOutput,
  runProbeInspect,
} from './helpers.ts';

const CHUNK_SIZES = [1, 3, 7, 13, 513] as const;
const CHUNK_FIXTURES = [
  'sample-base.tar',
  'sample-base.tar.gz',
  'stacked.tar.gz.uu',
  'zip-data-descriptor.zip',
  'tar-gnu-sparse-10.tar',
] as const;

const BOMB_FIXTURES = ['malformed-zip-bomb-high-ratio.zip', 'malformed-gzip-bomb-high-ratio.tar.gz'] as const;
const MAX_BOMB_EXPAND_BYTES = 262144;
export const RSS_DELTA_LIMIT_BYTES = 24 * 1024 * 1024;
export const MIN_PLAUSIBLE_RSS_BYTES = 512 * 1024;

export const STREAMING_SCENARIOS: readonly Scenario[] = [
  {
    id: 'streaming-chunk-boundaries',
    category: 'streaming-and-memory',
    unit: 'core-stream',
    async run({ binaries, fixturesDir, exec }) {
      const caseId = 'streaming-chunk-boundaries';
      const results: Record<string, unknown> = {};
      for (const fixtureName of CHUNK_FIXTURES) {
        const fixturePath = join(fixturesDir, fixtureName);
        const baseline = normalizeInspectResult(
          runProbeInspect(binaries['libarchive-probe'], fixturePath, { chunkSize: 16384, noSeek: true }, exec, caseId, `${fixtureName}-16384`).parsed,
        );
        for (const chunkSize of CHUNK_SIZES) {
          const chunkNorm = normalizeInspectResult(
            runProbeInspect(binaries['libarchive-probe'], fixturePath, { chunkSize, noSeek: true }, exec, caseId, `${fixtureName}-chunk-${chunkSize}`).parsed,
          );
          const diff = firstDiff(baseline, chunkNorm);
          if (diff) {
            throw new MismatchError(`Non-seekable chunk size ${chunkSize} diverged from 16384 on ${fixtureName}: ${diff}`, {
              caseId,
              phaseId: `${fixtureName}-chunk-${chunkSize}`,
            });
          }
        }
        const skipNorm = normalizeInspectResult(
          runProbeInspect(binaries['libarchive-probe'], fixturePath, { chunkSize: 7, skipData: true, noSeek: true }, exec, caseId, `${fixtureName}-skip`).parsed,
        );
        const skipDiff = firstDiff(entryMetadataSummary(baseline), entryMetadataSummary(skipNorm));
        if (skipDiff) {
          throw new MismatchError(`archive_read_data_skip altered entry metadata on ${fixtureName}: ${skipDiff}`, {
            caseId,
            phaseId: `${fixtureName}-skip`,
          });
        }
        results[fixtureName] = { entryCount: baseline.entries.length, inspected: baseline };
      }
      return { result: results, producedArchives: [] };
    },
  },
  {
    id: 'streaming-memory-and-bomb-bounds',
    category: 'streaming-and-memory',
    unit: 'core-stream',
    async run({ binaries, fixturesDir, workDir, exec, rusageExec }) {
      const caseId = 'streaming-memory-and-bomb-bounds';
      const smallPath = join(workDir, 'streaming-small.tar.gz');
      const largePath = join(workDir, 'streaming-96mb.tar.gz');
      await writeStreamingTarGz(smallPath, SMALL_STREAM_ENTRY_BYTES, SMALL_STREAM_ENTRY_COUNT);
      await writeStreamingTarGz(largePath, LARGE_STREAM_ENTRY_BYTES, LARGE_STREAM_ENTRY_COUNT);

      const inspectArgs = (archivePath: string) => [
        'inspect',
        '--no-seek',
        '--chunk-size',
        '4096',
        '--max-expand-bytes',
        String(128 * 1024 * 1024),
        archivePath,
      ];

      let hugeParsed: ProbeInspectResult;
      let rssChecked = false;
      if (rusageExec) {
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
        const largeRun = await measurePeakRss(
          rusageExec,
          join(workDir, 'rss-large.json'),
          binaries['libarchive-probe'],
          inspectArgs(largePath),
          exec,
          caseId,
          'rss-large',
        );
        hugeParsed = parseJsonOutput<ProbeInspectResult>(largeRun.result, 'libarchive-probe inspect (96 MiB)', caseId, 'rss-large');
        if (largeRun.result.status !== 0 || hugeParsed.status !== 'ok') {
          throw new MismatchError(`96 MiB streaming inspect failed: ${hugeParsed.error ?? asUtf8(largeRun.result.stderr)}`, {
            caseId,
            phaseId: 'rss-large',
          });
        }
        if (largeRun.maxRssBytes < MIN_PLAUSIBLE_RSS_BYTES || smallRun.maxRssBytes < MIN_PLAUSIBLE_RSS_BYTES) {
          throw new MismatchError(
            `Implausible peak RSS measurements (small=${smallRun.maxRssBytes}, large=${largeRun.maxRssBytes})`,
            { caseId, phaseId: 'rss-large' },
          );
        }
        const deltaBytes = largeRun.maxRssBytes - smallRun.maxRssBytes;
        if (deltaBytes > RSS_DELTA_LIMIT_BYTES) {
          throw new MismatchError(
            `Streaming RSS grew by ${deltaBytes} bytes (small=${smallRun.maxRssBytes}, large=${largeRun.maxRssBytes}), exceeding O(1) delta ceiling ${RSS_DELTA_LIMIT_BYTES} bytes`,
            { caseId, phaseId: 'rss-large' },
          );
        }

        const tarSmall = await measurePeakRss(rusageExec, join(workDir, 'tar-rss-small.json'), binaries.bsdtar, ['-tf', smallPath], exec, caseId, 'tar-rss-small');
        const tarLarge = await measurePeakRss(rusageExec, join(workDir, 'tar-rss-large.json'), binaries.bsdtar, ['-tf', largePath], exec, caseId, 'tar-rss-large');
        if (tarSmall.result.status !== 0 || tarLarge.result.status !== 0) {
          throw new MismatchError(`bsdtar -tf failed on streaming tar.gz: ${asUtf8(tarLarge.result.stderr)}`, {
            caseId,
            phaseId: 'tar-rss-large',
          });
        }
        const tarDelta = tarLarge.maxRssBytes - tarSmall.maxRssBytes;
        if (tarDelta > RSS_DELTA_LIMIT_BYTES) {
          throw new MismatchError(
            `bsdtar -tf RSS grew by ${tarDelta} bytes (small=${tarSmall.maxRssBytes}, large=${tarLarge.maxRssBytes}), exceeding O(1) delta ceiling ${RSS_DELTA_LIMIT_BYTES} bytes`,
            { caseId, phaseId: 'tar-rss-large' },
          );
        }
        rssChecked = true;
      } else {
        const largeRes = runProbeInspect(
          binaries['libarchive-probe'],
          largePath,
          { chunkSize: 4096, noSeek: true, maxExpandBytes: 128 * 1024 * 1024 },
          exec,
          caseId,
          'rss-large',
        );
        if (largeRes.result.status !== 0 || largeRes.parsed.status !== 'ok') {
          throw new MismatchError(`96 MiB streaming inspect failed: ${largeRes.parsed.error ?? asUtf8(largeRes.result.stderr)}`, {
            caseId,
            phaseId: 'rss-large',
          });
        }
        hugeParsed = largeRes.parsed;
      }

      const hugeNorm = normalizeInspectResult(hugeParsed);
      const hugeTotalBytes = hugeNorm.entries.reduce((sum, entry) => sum + (entry.data_bytes ?? 0), 0);
      if (hugeNorm.entries.length !== LARGE_STREAM_ENTRY_COUNT || hugeTotalBytes !== LARGE_STREAM_TOTAL_BYTES) {
        throw new MismatchError(
          `96 MiB streaming size mismatch: expected ${LARGE_STREAM_ENTRY_COUNT} entries / ${LARGE_STREAM_TOTAL_BYTES} bytes, got ${hugeNorm.entries.length} entries / ${hugeTotalBytes} bytes`,
          { caseId, phaseId: 'rss-large' },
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

      return {
        result: { hugeStream: hugeNorm, boundedRss: rssChecked, bombRejected },
        producedArchives: [],
      };
    },
  },
];
