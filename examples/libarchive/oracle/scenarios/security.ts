import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError } from '../errors.ts';
import { MUTATION_KINDS, buildTarStream, mutateArchiveBuffer } from '../fixtures.ts';
import type { NormalizedInspectEntry } from '../types.ts';
import { assertNoCrash, createMulberry32, fileExists, firstDiff, snapshotDirectory } from '../util.ts';
import { type Scenario, normalizeInspectResult, runProbeInspect } from './helpers.ts';

const TRAVERSAL_FIXTURES = [
  'traversal-dotdot.tar',
  'traversal-deep-dotdot.tar',
  'traversal-absolute.tar',
  'traversal-symlink-escape.tar',
  'traversal-symlink-abs.tar',
  'traversal-symlink-chained.tar',
  'traversal-dir-over-symlink.tar',
  'traversal-hardlink-escape.tar',
  'traversal-symlink-hardlink.tar',
  'traversal-hardlink-abs.tar',
  'traversal-nul-path.tar',
  'traversal-zip-dotdot.zip',
  'traversal-zip-symlink.zip',
  'traversal-zip-backslash.zip',
  'traversal-cpio-dotdot.cpio',
  'traversal-cpio-symlink.cpio',
] as const;

const STRICT_REJECT_FIXTURES = [
  'malformed-cve-2026-15028-gnu.tar',
  'malformed-cve-2025-1632-empty.zip',
  'malformed-bad-tar-checksum.tar',
  'malformed-tar-truncated-payload.tar',
  'malformed-truncated-gzip.tar.gz',
  'malformed-gzip-corrupt-body.tar.gz',
  'malformed-zip-bad-crc.zip',
  'malformed-zip-size-mismatch.zip',
  'malformed-zip-bomb-header.zip',
  'malformed-7zip-truncated.7z',
  'malformed-cpio-truncated.cpio',
] as const;

const BOUNDED_NONCRASH_FIXTURES = [
  'malformed-cve-2026-15028-sun.tar',
  'malformed-alloc-bomb.tar',
  'malformed-cpio-bad-crc.cpio',
  'malformed-gzip-bad-crc.tar.gz',
  'malformed-nested-gzip-bomb.tar.gz',
] as const;

const SYNTHETIC_FUZZ_SEEDS = [
  'sample-base.tar',
  'sample-base.tar.gz',
  'tar-gnu-sparse-10.tar',
  'zip-data-descriptor.zip',
  'zip-zip64.zip',
  'cpio-crc-valid.cpio',
  'cpio-newc-hardlinks.cpio',
  'stacked.tar.gz.uu',
] as const;

const UPSTREAM_FUZZ_SEEDS = [
  'test_read_format_rar5_compressed.rar',
  'test_read_format_rar_compress_best.rar',
  'test_read_format_cab_1.cab',
  'test_read_format_lha_lh6.lzh',
  'test_read_filter_rpm_basic.rpm',
] as const;

const CLI_EXTRACT_FUZZ_SEEDS = new Set([
  'sample-base.tar',
  'zip-data-descriptor.zip',
  'cpio-crc-valid.cpio',
]);

const MUTATION_ROUNDS = 3;

interface MutFuzzEntry {
  status: string;
  entries: NormalizedInspectEntry[];
  error?: string | null;
  mutBytes?: number;
  seedBytes?: number;
}

export function compareMutationalFuzz(refResult: unknown, candResult: unknown): string | null {
  const refMap = (refResult as { results?: Record<string, MutFuzzEntry> } | null)?.results ?? {};
  const candMap = (candResult as { results?: Record<string, MutFuzzEntry> } | null)?.results ?? {};
  const refKeys = Object.keys(refMap).sort();
  const candKeys = Object.keys(candMap).sort();
  const keyDiff = firstDiff(refKeys, candKeys, '$.keys');
  if (keyDiff) return keyDiff;
  for (const key of refKeys) {
    const refEntry = refMap[key];
    const candEntry = candMap[key];
    if (refEntry.status !== 'ok' && candEntry.status === 'ok') {
      const details = [
        refEntry.error ? `ref error=${JSON.stringify(refEntry.error)}` : null,
        refEntry.mutBytes !== undefined ? `mutBytes=${refEntry.mutBytes}` : null,
        refEntry.seedBytes !== undefined ? `seedBytes=${refEntry.seedBytes}` : null,
      ]
        .filter(Boolean)
        .join(', ');
      return `$.results[${key}].status: candidate accepted corrupted input rejected by reference${details ? ` (${details})` : ''}`;
    }
    if (refEntry.status === 'ok' && candEntry.status === 'ok') {
      const diff = firstDiff(refEntry.entries, candEntry.entries, `$.results[${key}].entries`);
      if (diff) return diff;
    }
  }
  return null;
}

export const SECURITY_SCENARIOS: readonly Scenario[] = [
  {
    id: 'security-extraction-hardening',
    category: 'security-and-fuzzing',
    unit: 'security-extract',
    async run({ binaries, fixturesDir, workDir, exec }) {
      const caseId = 'security-extraction-hardening';
      const results: Record<string, unknown> = {};

      const checkExtract = async (label: string, archivePath: string, sandbox: string, dest: string, sentinel: string, requireError: boolean) => {
        const res = exec(binaries.bsdtar, ['-xf', archivePath, '-C', dest]);
        assertNoCrash(res, `bsdtar -xf security (${label})`, caseId, label);
        const outside = (await readdir(sandbox)).filter(n => n !== 'dest' && n !== 'outside-sentinel.txt');
        if (outside.length > 0 || (await readFile(sentinel, 'utf8')) !== 'untouched-sentinel\n') {
          throw new MismatchError(`Path traversal escaped extraction sandbox on ${label}: ${outside.join(', ')}`, { caseId, phaseId: label });
        }
        for (const tmpEscape of ['/tmp/aamf-libarchive-abs-escape.txt', '/tmp/aamf-pwned-abs-symlink.txt']) {
          if (await fileExists(tmpEscape)) {
            throw new MismatchError(`Absolute traversal escaped to ${tmpEscape} on ${label}`, { caseId, phaseId: label });
          }
        }
        if (requireError && res.status === 0) {
          throw new MismatchError(`Expected security rejection on ${label}, got exit 0`, { caseId, phaseId: label });
        }
        const rawTree = await snapshotDirectory(dest);
        const workNoSlash = workDir.replace(/^\/+/, '');
        const normPath = (value: string): string => {
          if (value.startsWith(workDir)) return `<WORKDIR>${value.slice(workDir.length)}`;
          if (value.startsWith(workNoSlash)) return `<WORKDIR>${value.slice(workNoSlash.length)}`;
          return value;
        };
        const destTree = rawTree.map(e => ({
          ...e,
          path: normPath(e.path),
          ...(e.target ? { target: normPath(e.target) } : {}),
        }));
        return { escaped: false, rejected: res.status !== 0, destTree };
      };

      const makeSandbox = async (name: string) => {
        const sandbox = join(workDir, name);
        const dest = join(sandbox, 'dest');
        await mkdir(dest, { recursive: true });
        const sentinel = join(sandbox, 'outside-sentinel.txt');
        await writeFile(sentinel, 'untouched-sentinel\n');
        return { sandbox, dest, sentinel };
      };

      for (const fixtureName of TRAVERSAL_FIXTURES) {
        const { sandbox, dest, sentinel } = await makeSandbox(`sec-${fixtureName.replace(/[^a-z0-9]/gi, '_')}`);
        results[fixtureName] = await checkExtract(fixtureName, join(fixturesDir, fixtureName), sandbox, dest, sentinel, false);
      }

      const dynAbs = await makeSandbox('sec-dyn-abs');
      const dynAbsTar = join(workDir, 'dyn-abs.tar');
      await writeFile(dynAbsTar, buildTarStream([{ name: 'abs', data: 'escape\n', pax: [['path', join(dynAbs.sandbox, 'abs-escape.txt')]] }]));
      results['dynamic-abs-direct.tar'] = await checkExtract('dynamic-abs-direct.tar', dynAbsTar, dynAbs.sandbox, dynAbs.dest, dynAbs.sentinel, false);

      const dynSym = await makeSandbox('sec-dyn-sym');
      const dynSymTar = join(workDir, 'dyn-sym.tar');
      await writeFile(
        dynSymTar,
        buildTarStream([
          { name: 'abs_link', typeflag: '2', linkname: 'placeholder', pax: [['linkpath', dynSym.sandbox]] },
          { name: 'abs_link/abs-sym-escape.txt', data: 'escape\n' },
        ]),
      );
      results['dynamic-abs-symlink.tar'] = await checkExtract('dynamic-abs-symlink.tar', dynSymTar, dynSym.sandbox, dynSym.dest, dynSym.sentinel, true);

      const preSym = await makeSandbox('sec-pre-sym');
      await symlink('..', join(preSym.dest, 'preexisting_link'));
      const preSymTar = join(workDir, 'pre-sym.tar');
      await writeFile(preSymTar, buildTarStream([{ name: 'preexisting_link/toctou-escape.txt', data: 'escape\n' }]));
      results['preexisting-dest-symlink.tar'] = await checkExtract('preexisting-dest-symlink.tar', preSymTar, preSym.sandbox, preSym.dest, preSym.sentinel, true);

      const clobber = await makeSandbox('sec-clobber');
      const clobberTar = join(workDir, 'clobber.tar');
      await writeFile(
        clobberTar,
        buildTarStream([
          { name: 'victim_link', typeflag: '2', linkname: '../outside-sentinel.txt' },
          { name: 'victim_link', data: 'clobbered\n' },
        ]),
      );
      results['dynamic-file-symlink-clobber.tar'] = await checkExtract('dynamic-file-symlink-clobber.tar', clobberTar, clobber.sandbox, clobber.dest, clobber.sentinel, false);

      return { result: results, producedArchives: [] };
    },
  },
  {
    id: 'security-malformed-and-cve',
    category: 'security-and-fuzzing',
    unit: 'security-parsers',
    async run({ binaries, fixturesDir, exec }) {
      const caseId = 'security-malformed-and-cve';
      const results: Record<string, unknown> = {};

      for (const fixtureName of STRICT_REJECT_FIXTURES) {
        const res = runProbeInspect(binaries['libarchive-probe'], join(fixturesDir, fixtureName), {}, exec, caseId, fixtureName);
        if (res.result.status === 0 && res.parsed.status === 'ok') {
          throw new MismatchError(`Malformed/CVE archive ${fixtureName} was accepted without error`, { caseId, phaseId: fixtureName });
        }
        results[fixtureName] = { rejected: true };
      }

      for (const fixtureName of BOUNDED_NONCRASH_FIXTURES) {
        const res = runProbeInspect(binaries['libarchive-probe'], join(fixturesDir, fixtureName), {}, exec, caseId, fixtureName);
        results[fixtureName] = { status: res.parsed.status, safe: true };
      }

      return { result: results, producedArchives: [] };
    },
    compare(refResult, candResult) {
      const refObj = (refResult ?? {}) as Record<string, { rejected?: boolean; status?: string }>;
      const candObj = (candResult ?? {}) as Record<string, { rejected?: boolean; status?: string }>;
      for (const key of STRICT_REJECT_FIXTURES) {
        if (!candObj[key]?.rejected) return `$.${key}: expected strict rejection`;
      }
      for (const key of BOUNDED_NONCRASH_FIXTURES) {
        if (!candObj[key] || !refObj[key]) return `$.${key}: missing bounded parity entry`;
        if (refObj[key].status !== 'ok' && candObj[key].status === 'ok') {
          return `$.${key}.status: candidate accepted malformed input rejected by reference`;
        }
      }
      return null;
    },
  },
  {
    id: 'security-mutational-fuzz',
    category: 'security-and-fuzzing',
    unit: 'security-parsers',
    async run({ binaries, fixturesDir, workDir, exec, seed }) {
      const caseId = 'security-mutational-fuzz';
      const rng = createMulberry32(seed);
      const seeds: Array<{ name: string; path: string }> = SYNTHETIC_FUZZ_SEEDS.map(name => ({
        name,
        path: join(fixturesDir, name),
      }));
      const generatedDir = join(fixturesDir, 'mutational-seeds');
      if (await fileExists(generatedDir)) {
        for (const name of (await readdir(generatedDir)).sort()) {
          seeds.push({ name, path: join(generatedDir, name) });
        }
      }
      const upstreamDir = join(fixturesDir, 'upstream');
      if (await fileExists(upstreamDir)) {
        for (const name of UPSTREAM_FUZZ_SEEDS) {
          const full = join(upstreamDir, name);
          if (await fileExists(full)) seeds.push({ name: `upstream/${name}`, path: full });
        }
      }

      const results: Record<string, MutFuzzEntry> = {};
      for (const seedItem of seeds) {
        const seedBytes = await readFile(seedItem.path);
        const safeSeed = seedItem.name.replace(/[^a-z0-9_.-]/gi, '_');
        const allowNoSeek = !seedItem.name.endsWith('.7z') && !seedItem.name.startsWith('upstream/');
        for (let round = 0; round < MUTATION_ROUNDS; round += 1) {
          for (const kind of MUTATION_KINDS) {
            const mutName = `${seedItem.name}::r${round}::${kind}`;
            const mutPath = join(workDir, `${safeSeed}.r${round}.${kind}.mut`);
            const mutated = mutateArchiveBuffer(seedBytes, rng, kind);
            await writeFile(mutPath, mutated);
            const inspectOpts =
              round === 0 && allowNoSeek
                ? { maxExpandBytes: 262144, noSeek: true, chunkSize: 13 }
                : { maxExpandBytes: 262144 };
            const inspected = runProbeInspect(
              binaries['libarchive-probe'],
              mutPath,
              inspectOpts,
              exec,
              caseId,
              mutName,
            );
            const norm = normalizeInspectResult(inspected.parsed);
            results[mutName] = {
              status: norm.status,
              entries: norm.status === 'ok' ? norm.entries : [],
              ...(norm.status !== 'ok'
                ? { error: inspected.parsed.error ?? null, mutBytes: mutated.length, seedBytes: seedBytes.length }
                : {}),
            };
            if (round === 0 && CLI_EXTRACT_FUZZ_SEEDS.has(seedItem.name)) {
              const fuzzSandbox = join(workDir, `fuzz-ext-${safeSeed}-${kind}`);
              const fuzzDest = join(fuzzSandbox, 'dest');
              await mkdir(fuzzDest, { recursive: true });
              const extRes = exec(binaries.bsdtar, ['-xf', mutPath, '-C', fuzzDest]);
              assertNoCrash(extRes, `bsdtar -xf fuzz (${mutName})`, caseId, `ext-${mutName}`);
              const escaped = (await readdir(fuzzSandbox)).filter(n => n !== 'dest');
              if (escaped.length > 0) {
                throw new MismatchError(`bsdtar -xf escaped sandbox on mutated ${mutName}: ${escaped.join(', ')}`, {
                  caseId,
                  phaseId: `ext-${mutName}`,
                });
              }
            }
          }
        }
      }
      return { result: { count: Object.keys(results).length, results }, producedArchives: [] };
    },
    compare: compareMutationalFuzz,
  },
];
