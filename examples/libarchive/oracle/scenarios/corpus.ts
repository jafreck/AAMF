import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import {
  OVER_4GIB_SPARSE_HIGH_OFFSET,
  OVER_4GIB_SPARSE_SIZE,
  UPSTREAM_ENCRYPTED_DECRYPTABLE,
  UPSTREAM_ENCRYPTED_PASSPHRASES,
} from '../fixtures.ts';
import type { InspectOptions, NormalizedInspectResult } from '../types.ts';
import { asUtf8, fileExists, firstDiff } from '../util.ts';
import { type Scenario, normalizeInspectResult, runProbeInspect } from './helpers.ts';

interface EdgeFixtureCase {
  name: string;
  raw?: boolean;
  skipData?: boolean;
  options?: readonly string[];
  compareNoSeek?: boolean;
  scrubPath?: boolean;
}

const EDGE_FIXTURES: readonly EdgeFixtureCase[] = [
  { name: 'tar-pax-global.tar' },
  { name: 'tar-gnu-sparse-00.tar' },
  { name: 'tar-gnu-sparse-01.tar' },
  { name: 'tar-gnu-sparse-10.tar' },
  { name: 'tar-gnu-sparse-over-4gib.tar', skipData: true },
  { name: 'zip-data-descriptor.zip', compareNoSeek: true },
  { name: 'zip-zip64.zip' },
  { name: 'zip-sfx-prepended.zip' },
  { name: 'zip-legacy-cp437.zip', options: ['zip:hdrcharset=CP437'] },
  { name: 'cpio-crc-valid.cpio' },
  { name: 'cpio-newc-hardlinks.cpio' },
  { name: 'empty.archive' },
  { name: 'raw-compressed.gz', raw: true },
  { name: 'raw-multimember.gz', raw: true },
  { name: 'stacked.tar.gz.uu' },
  { name: 'stacked.tar.gz.b64' },
  { name: 'concat-multistream.tar.gz', options: ['read_concatenated_archives'] },
  { name: 'tar-non-utf8-raw-name.tar' },
  { name: 'filter-lrzip-header.lrz', scrubPath: true },
  { name: 'filter-grzip-header.grz', scrubPath: true },
];

export const CORPUS_SCENARIOS: readonly Scenario[] = [
  {
    id: 'corpus-edge-fixtures',
    category: 'upstream-and-edge-corpus',
    unit: 'formats',
    async run({ binaries, fixturesDir, exec }) {
      const caseId = 'corpus-edge-fixtures';
      const results: Record<string, unknown> = {};

      for (const item of EDGE_FIXTURES) {
        const fixturePath = join(fixturesDir, item.name);
        const opts: InspectOptions = {
          raw: Boolean(item.raw),
          skipData: Boolean(item.skipData),
          options: [...(item.options ?? [])],
        };
        const env = item.scrubPath ? { ...process.env, PATH: '' } : undefined;
        const inspected = runProbeInspect(binaries['libarchive-probe'], fixturePath, opts, exec, caseId, item.name, env);
        const normalized = normalizeInspectResult(inspected.parsed);

        if (item.name === 'tar-gnu-sparse-over-4gib.tar') {
          const entry = normalized.entries[0];
          const expectedSparse = [
            { offset: 4096, length: 16 },
            { offset: OVER_4GIB_SPARSE_HIGH_OFFSET, length: 16 },
          ];
          if (
            normalized.status !== 'ok' ||
            !entry ||
            entry.size !== OVER_4GIB_SPARSE_SIZE ||
            firstDiff(expectedSparse, entry.sparse) !== null
          ) {
            throw new MismatchError(
              `>4 GiB sparse TAR mismatch: size=${entry?.size}, sparse=${JSON.stringify(entry?.sparse ?? [])}`,
              { caseId, phaseId: item.name },
            );
          }
        }

        if (item.compareNoSeek) {
          const streamed = runProbeInspect(
            binaries['libarchive-probe'],
            fixturePath,
            { ...opts, noSeek: true },
            exec,
            caseId,
            `${item.name}-noseek`,
          );
          const streamedNorm = normalizeInspectResult(streamed.parsed);
          const payloadSummary = (r: NormalizedInspectResult) => ({
            status: r.status,
            format: r.format,
            filters: r.filters,
            entries: r.entries.map(e => ({
              pathname: e.pathname,
              filetype: e.filetype,
              data_bytes: e.data_bytes,
              sha256: e.sha256,
            })),
          });
          const diff = firstDiff(payloadSummary(normalized), payloadSummary(streamedNorm));
          if (diff) {
            throw new MismatchError(`Streaming (--no-seek) diverged from seeking on ${item.name}: ${diff}`, {
              caseId,
              phaseId: `${item.name}-noseek`,
            });
          }
          results[item.name] = { exitCode: inspected.result.status, seeking: normalized, streaming: streamedNorm };
        } else {
          results[item.name] = { exitCode: inspected.result.status, inspected: normalized };
        }
      }
      return { result: results, producedArchives: [] };
    },
  },
  {
    id: 'corpus-upstream-uu',
    category: 'upstream-and-edge-corpus',
    unit: 'format-readonly',
    async run({ binaries, fixturesDir, exec, requireUpstreamUu }) {
      const caseId = 'corpus-upstream-uu';
      const upstreamDir = join(fixturesDir, 'upstream');
      const hasDir = await fileExists(upstreamDir);
      const files = hasDir ? (await readdir(upstreamDir)).sort() : [];
      if (files.length === 0) {
        if (requireUpstreamUu) {
          throw new SetupError('No upstream .uu fixtures were materialized (pass --skip-upstream-uu to opt out)');
        }
        return { result: { count: 0, results: {} }, producedArchives: [] };
      }

      const results: Record<string, unknown> = {};
      for (const name of files) {
        const full = join(upstreamDir, name);
        const inspected = runProbeInspect(binaries['libarchive-probe'], full, {}, exec, caseId, name);
        const normalized = normalizeInspectResult(inspected.parsed);
        results[name] =
          normalized.status === 'ok'
            ? { exitCode: inspected.result.status, inspected: normalized }
            : { exitCode: inspected.result.status === 0 ? 0 : 1, status: 'error' };

        const passphrases = UPSTREAM_ENCRYPTED_PASSPHRASES[name];
        if (passphrases && passphrases.length > 0) {
          const decrypted = runProbeInspect(
            binaries['libarchive-probe'],
            full,
            { passphrases: [...passphrases] },
            exec,
            caseId,
            `decrypt-${name}`,
          );
          const decryptedNorm = normalizeInspectResult(decrypted.parsed);
          if (UPSTREAM_ENCRYPTED_DECRYPTABLE.has(name)) {
            if (decrypted.result.status !== 0 || decryptedNorm.status !== 'ok') {
              throw new MismatchError(
                `Encrypted upstream fixture ${name} failed to decrypt: ${decrypted.parsed.error ?? asUtf8(decrypted.result.stderr)}`,
                { caseId, phaseId: `decrypt-${name}` },
              );
            }
            const wrongPass = runProbeInspect(
              binaries['libarchive-probe'],
              full,
              { passphrases: ['definitely-wrong-upstream-passphrase'] },
              exec,
              caseId,
              `wrong-pass-${name}`,
            );
            if (wrongPass.result.status === 0 && wrongPass.parsed.status === 'ok') {
              throw new MismatchError(`Encrypted upstream fixture ${name} accepted wrong passphrase`, {
                caseId,
                phaseId: `wrong-pass-${name}`,
              });
            }
          }
          results[`decrypted:${name}`] =
            decryptedNorm.status === 'ok'
              ? { exitCode: decrypted.result.status, inspected: decryptedNorm }
              : { exitCode: decrypted.result.status === 0 ? 0 : 1, status: 'error' };
        }
      }
      return { result: { count: files.length, results }, producedArchives: [] };
    },
  },
];
