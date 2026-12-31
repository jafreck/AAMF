import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { load } from '../../src/config.ts';
import { checkCapabilities } from '../../src/languages/index.ts';
import { auditCandidateWorkspace } from '../../examples/libarchive/oracle/audit.ts';
import { MismatchError, SetupError } from '../../examples/libarchive/oracle/errors.ts';
import {
  CURATED_UPSTREAM_UU_FIXTURES,
  LARGE_STREAM_ENTRY_BYTES,
  LARGE_STREAM_ENTRY_COUNT,
  MANY_ENTRIES_COUNT,
  MUTATION_KINDS,
  OVER_4GIB_SPARSE_HIGH_OFFSET,
  OVER_4GIB_SPARSE_SIZE,
  buildMinimalZip,
  buildSyntheticFixtures,
  collectUpstreamUuFixtures,
  mutateArchiveBuffer,
  writeStreamingTarGz,
} from '../../examples/libarchive/oracle/fixtures.ts';
import { SCENARIO_CATALOG, certifyReference, differential } from '../../examples/libarchive/oracle/oracle.ts';
import { buildReferenceBinaries, verifyReferenceIdentity } from '../../examples/libarchive/oracle/reference.ts';
import {
  compareMutationalFuzz,
  normalizeFormatName,
  stripVolatileFields,
} from '../../examples/libarchive/oracle/scenarios/index.ts';
import {
  COVERAGE_CATEGORIES,
  type BinarySet,
  type ExecFn,
  type NormalizedInspectResult,
} from '../../examples/libarchive/oracle/types.ts';
import {
  assertZipWireMetadata,
  createMulberry32,
  decodeUuencode,
  encodeBase64Archive,
  encodeUuencode,
  sha256,
} from '../../examples/libarchive/oracle/util.ts';

const exampleDir = resolve('examples/libarchive');
const FULL_VERSION_LINE =
  'bsdtar 3.8.12 - libarchive 3.8.12 zlib/1.3.1 liblzma/5.6.2 bz2lib/1.0.8 liblz4/1.10.0 libzstd/1.5.6 liblzo2/2.10 libxml2/2.9.13 CommonCrypto/system';

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createFakeCargoWorkspace(root: string): Promise<void> {
  await mkdir(join(root, 'crates', 'libarchive-cli', 'src'), { recursive: true });
  await writeFile(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/libarchive-cli"]\nresolver = "2"\n');
  await writeFile(join(root, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n');
  await writeFile(
    join(root, 'crates', 'libarchive-cli', 'Cargo.toml'),
    '[package]\nname = "libarchive-cli"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  await writeFile(
    join(root, 'crates', 'libarchive-cli', 'src', 'main.rs'),
    '#![forbid(unsafe_code)]\nfn main() {\n    println!("ok");\n}\n',
  );
}

async function createExecutableStubs(dir: string): Promise<BinarySet> {
  await mkdir(dir, { recursive: true });
  const names = ['bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip', 'libarchive-probe'] as const;
  const map: Partial<BinarySet> = {};
  for (const name of names) {
    const file = join(dir, name);
    await writeFile(file, '#!/bin/sh\nexit 0\n');
    await chmod(file, 0o755);
    map[name] = file;
  }
  return map as BinarySet;
}

interface FakeBehavior {
  wrongInspectFormat?: boolean;
  rssSmallBytes?: number;
  rssLargeBytes?: number;
  writeRssLargeBytes?: number;
  escapeTraversal?: boolean;
  acceptBadMalformed?: boolean;
  crashOnMutFuzz?: boolean;
  strictMutReject?: boolean;
  mutEntryMismatch?: boolean;
  corruptCrossRead?: boolean;
  failReleaseBuild?: boolean;
  releaseWrongFormat?: boolean;
  releaseDir?: string;
  onCargoBuild?: (args: string[]) => void;
}

function createFakeExec(candDir: string, behavior: FakeBehavior = {}): ExecFn {
  const isCand = (cmd: string): boolean => cmd.startsWith(candDir);
  const isRel = (cmd: string): boolean => Boolean(behavior.releaseDir && cmd.startsWith(behavior.releaseDir));
  const execFn: ExecFn = (command, args, options = {}) => {
    if (command === 'cargo') {
      behavior.onCargoBuild?.(args);
      if (behavior.failReleaseBuild && args.includes('--release')) {
        return { status: 101, signal: null, stdout: '', stderr: 'error[E0308]: release build failed\n' };
      }
      return { status: 0, signal: null, stdout: '', stderr: '' };
    }
    if (command === '/bin/sh') {
      const script = readFileSync(args[0], 'utf8');
      const cwd = options.cwd ?? process.cwd();
      if (script.includes('notes.txt')) writeFileSync(join(cwd, 'notes.txt'), 'plain text shar content\n');
      if (script.includes('two.bin')) {
        writeFileSync(join(cwd, 'two.bin'), Buffer.from([0, 1, 2, 3, 255, 254, 253, 128, 64, 32, 16, 8]));
      }
      return { status: 0, signal: null, stdout: '', stderr: '' };
    }
    if (command === 'git') {
      return { status: 0, signal: null, stdout: '68acf70c1fb6e490e45bbd0c29590945c29a069d\n', stderr: '' };
    }
    if (command === 'mkfifo' || command === 'xattr' || command === 'setfattr') {
      return { status: 1, signal: null, stdout: '', stderr: '' };
    }
    if (command.endsWith('rusage-exec')) {
      const outIdx = args.indexOf('--rusage-out');
      const sepIdx = args.indexOf('--');
      const outPath = args[outIdx + 1];
      const innerCmd = args[sepIdx + 1];
      const innerArgs = args.slice(sepIdx + 2);
      const innerRes = execFn(innerCmd, innerArgs, options);
      const isLarge = innerArgs.some(a => a.includes('streaming-96mb.tar.gz'));
      const isWriteLarge = innerArgs.some(a => a.includes('write-large.tar.gz'));
      const cand = isCand(innerCmd) || isRel(innerCmd);
      const maxRss = cand
        ? isWriteLarge
          ? (behavior.writeRssLargeBytes ?? 55 * 1024 * 1024)
          : isLarge
            ? (behavior.rssLargeBytes ?? 56 * 1024 * 1024)
            : (behavior.rssSmallBytes ?? 52 * 1024 * 1024)
        : isLarge || isWriteLarge
          ? 8 * 1024 * 1024
          : 6 * 1024 * 1024;
      writeFileSync(outPath, JSON.stringify({ max_rss_bytes: maxRss, exit_code: innerRes.status ?? 0, signal: 0 }));
      return innerRes;
    }

    const base = command.split('/').pop() ?? command;
    const cand = isCand(command) || isRel(command);
    const rel = isRel(command);

    if (base === 'bsdunzip') {
      if (args.some(a => a.includes('malformed-'))) {
        return { status: 1, signal: null, stdout: '', stderr: 'invalid zip' };
      }
      return { status: 0, signal: null, stdout: '', stderr: '' };
    }

    if (base === 'bsdtar') {
      if (args.includes('--version')) {
        return { status: 0, signal: null, stdout: `${FULL_VERSION_LINE}\n`, stderr: '' };
      }
      if (args[0] === '-cf') {
        const out = args[1];
        const fmtIdx = args.indexOf('--format');
        const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : 'pax';
        const passIdx = args.indexOf('--passphrase');
        const pass = passIdx >= 0 ? args[passIdx + 1] : undefined;
        if (out === '-') {
          const buf = buildMinimalZip([{ name: 'one.txt', data: 'first portable entry payload\n', dataDescriptor: true }]);
          return { status: 0, signal: null, stdout: buf, stderr: '' };
        }
        if (fmt === 'shar' || fmt === 'shardump') {
          const text = fmt === 'shardump' ? '#!/bin/sh\n# notes.txt two.bin\nexit 0\n' : '#!/bin/sh\n# notes.txt\nexit 0\n';
          writeFileSync(out, text, 'utf8');
          return { status: 0, signal: null, stdout: '', stderr: '' };
        }
        if (fmt === 'zip') {
          const optIdx = args.indexOf('--options');
          const optStr = optIdx >= 0 ? args[optIdx + 1] : '';
          const method = optStr.includes('store')
            ? 0
            : optStr.includes('bzip2')
              ? 12
              : optStr.includes('lzma')
                ? 14
                : optStr.includes('zstd')
                  ? 93
                  : 8;
          let buf = buildMinimalZip([{ name: 'one.txt', data: 'first portable entry payload\n', method, zip64: optStr.includes('zip64') }], {
            zip64Eocd: optStr.includes('zip64'),
          });
          if (optStr.includes('aes128') || optStr.includes('aes256')) {
            const strength = optStr.includes('aes128') ? 1 : 3;
            const aesExtra = Buffer.from([0x01, 0x99, 0x07, 0x00, 0x02, 0x00, 0x41, 0x45, strength, 0x08, 0x00]);
            const name = Buffer.from('one.txt');
            const local = Buffer.alloc(30 + name.length + aesExtra.length);
            local.writeUInt32LE(0x04034b50, 0);
            local.writeUInt16LE(name.length, 26);
            local.writeUInt16LE(aesExtra.length, 28);
            name.copy(local, 30);
            aesExtra.copy(local, 30 + name.length);
            const cd = Buffer.alloc(46 + name.length + aesExtra.length);
            cd.writeUInt32LE(0x02014b50, 0);
            cd.writeUInt16LE(99, 10);
            cd.writeUInt16LE(name.length, 28);
            cd.writeUInt16LE(aesExtra.length, 30);
            name.copy(cd, 46);
            aesExtra.copy(cd, 46 + name.length);
            const eocd = Buffer.alloc(22);
            eocd.writeUInt32LE(0x06054b50, 0);
            eocd.writeUInt16LE(1, 8);
            eocd.writeUInt16LE(1, 10);
            eocd.writeUInt32LE(cd.length, 12);
            eocd.writeUInt32LE(local.length, 16);
            buf = Buffer.concat([local, cd, eocd]);
          }
          const marker = Buffer.from(`\nMETA:${JSON.stringify({ fmt, pass, owner: cand ? 'cand' : 'ref' })}`);
          writeFileSync(out, buf);
          writeFileSync(`${out}.meta`, marker);
          return { status: 0, signal: null, stdout: '', stderr: '' };
        }
        writeFileSync(out, JSON.stringify({ fmt, pass, owner: cand ? 'cand' : 'ref' }), 'utf8');
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-tf') {
        if (args[1]?.includes('streaming-many-entries.tar')) {
          const lines = Array.from({ length: MANY_ENTRIES_COUNT }, (_, idx) => `many/dir-${String(Math.floor(idx / 100)).padStart(2, '0')}/file-${String(idx).padStart(4, '0')}.txt`);
          return { status: 0, signal: null, stdout: `${lines.join('\n')}\n`, stderr: '' };
        }
        if (args[1]?.includes('malformed-')) {
          return { status: 1, signal: null, stdout: '', stderr: 'malformed archive' };
        }
        return { status: 0, signal: null, stdout: 'stream/part-0.bin\nstream/part-1.bin\nstream/part-2.bin\n', stderr: '' };
      }
      if (args[0] === '-xf' || args[0] === '-xpf') {
        const archive = args[1];
        const destIdx = args.indexOf('-C');
        const dest = destIdx >= 0 ? args[destIdx + 1] : process.cwd();
        if (archive.includes('traversal-') || archive.includes('dyn-') || archive.includes('pre-sym') || archive.includes('clobber')) {
          if (cand && behavior.escapeTraversal) {
            writeFileSync(join(dest, '..', 'escaped.txt'), 'pwned');
            return { status: 0, signal: null, stdout: '', stderr: '' };
          }
          return { status: 1, signal: null, stdout: '', stderr: 'blocked' };
        }
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, 'one.txt'), 'first portable entry payload\n');
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      return { status: 0, signal: null, stdout: '', stderr: '' };
    }

    if (base === 'libarchive-probe') {
      const sub = args[0];
      if (sub === 'create') {
        const specPath = args[args.indexOf('--spec') + 1];
        const outPath = args[args.indexOf('--output') + 1];
        const specText = readFileSync(specPath, 'utf8');
        const rawBuf = Buffer.from(specText, 'utf8');
        const paddedLen = specText.includes('bytes_in_last_block\t5120') ? Math.ceil(rawBuf.length / 5120) * 5120 : rawBuf.length;
        const outBuf = Buffer.alloc(paddedLen);
        rawBuf.copy(outBuf);
        writeFileSync(outPath, outBuf);
        return { status: 0, signal: null, stdout: '{"status":"ok"}\n', stderr: '' };
      }
      if (sub === 'inspect') {
        const archivePath = args[args.length - 1];
        const passIdx = args.indexOf('--passphrase');
        const pass = passIdx >= 0 ? args[passIdx + 1] : undefined;
        if (archivePath.endsWith('.mut')) {
          if (cand && behavior.crashOnMutFuzz) {
            return { status: 101, signal: null, stdout: '', stderr: 'thread main panicked at parse.rs:10' };
          }
          if (cand && behavior.strictMutReject) {
            return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', error: 'strict reject', entries: [] }), stderr: '' };
          }
          const name = cand && behavior.mutEntryMismatch ? 'wrong.txt' : 'ok.txt';
          return {
            status: 0,
            signal: null,
            stdout: JSON.stringify({
              status: 'ok',
              format: 'POSIX pax interchange format',
              filters: [],
              entries: [{ pathname: name, filetype: 'file', mode: 0o644, nlink: 1, size: 1, uid: 1000, gid: 1000, uname: 'a', gname: 'b', mtime: 1700000000, xattrs: [], sparse: [], data_bytes: 1, sha256: 'a'.repeat(64) }],
            }),
            stderr: '',
          };
        }
        if (archivePath.includes('malformed-')) {
          if (cand && behavior.acceptBadMalformed) {
            return { status: 0, signal: null, stdout: JSON.stringify({ status: 'ok', format: 'tar', filters: [], entries: [] }), stderr: '' };
          }
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', error: 'malformed', entries: [] }), stderr: '' };
        }
        if (archivePath.includes('streaming-many-entries.tar')) {
          const entries = Array.from({ length: MANY_ENTRIES_COUNT }, (_, idx) => ({
            pathname: `many/dir-${String(Math.floor(idx / 100)).padStart(2, '0')}/file-${String(idx).padStart(4, '0')}.txt`,
            filetype: 'file',
            mode: 0o644,
            nlink: 1,
            size: 16,
            uid: 1000,
            gid: 1000,
            uname: 'tester',
            gname: 'staff',
            mtime: 1700000000 + idx,
            xattrs: [],
            sparse: [],
            data_bytes: null,
            sha256: null,
          }));
          return {
            status: 0,
            signal: null,
            stdout: JSON.stringify({ status: 'ok', format: 'POSIX ustar format', filters: [], entries }),
            stderr: '',
          };
        }
        if (archivePath.includes('streaming-96mb.tar.gz')) {
          const entries = Array.from({ length: LARGE_STREAM_ENTRY_COUNT }, (_, idx) => ({
            pathname: `stream/part-${idx}.bin`,
            filetype: 'file',
            mode: 0o644,
            nlink: 1,
            size: LARGE_STREAM_ENTRY_BYTES,
            uid: 1000,
            gid: 1000,
            uname: 'tester',
            gname: 'staff',
            mtime: 1700001000 + idx * 60,
            xattrs: [],
            sparse: [],
            data_bytes: LARGE_STREAM_ENTRY_BYTES,
            sha256: '0'.repeat(64),
          }));
          return {
            status: 0,
            signal: null,
            stdout: JSON.stringify({ status: 'ok', format: 'POSIX ustar format', filters: ['gzip'], entries }),
            stderr: '',
          };
        }
        if (archivePath.includes('tar-gnu-sparse-over-4gib.tar')) {
          return {
            status: 0,
            signal: null,
            stdout: JSON.stringify({
              status: 'ok',
              format: 'POSIX pax interchange format',
              filters: [],
              entries: [
                {
                  pathname: 'sparse-5gib.bin',
                  filetype: 'file',
                  mode: 0o644,
                  nlink: 1,
                  size: OVER_4GIB_SPARSE_SIZE,
                  uid: 1000,
                  gid: 1000,
                  uname: 'tester',
                  gname: 'staff',
                  mtime: 1700000000,
                  xattrs: [],
                  sparse: [
                    { offset: 4096, length: 16 },
                    { offset: OVER_4GIB_SPARSE_HIGH_OFFSET, length: 16 },
                  ],
                  data_bytes: null,
                  sha256: null,
                },
              ],
            }),
            stderr: '',
          };
        }
        if (pass === 'wrong-passphrase' || pass === 'definitely-wrong-upstream-passphrase') {
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', error: 'wrong passphrase', entries: [] }), stderr: '' };
        }
        if (!cand && behavior.corruptCrossRead && archivePath.includes('/cand/')) {
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', error: 'corrupt rust wire format', entries: [] }), stderr: '' };
        }
        const fmt =
          (cand && behavior.wrongInspectFormat) || (rel && behavior.releaseWrongFormat)
            ? 'zip'
            : 'POSIX pax interchange format';
        const skipData = args.includes('--skip-data');
        return {
          status: 0,
          signal: null,
          stdout: JSON.stringify({
            status: 'ok',
            format: fmt,
            filters: [],
            entries: [
              {
                pathname: 'one.txt',
                filetype: 'file',
                mode: 0o644,
                nlink: 1,
                size: 10,
                uid: 1000,
                gid: 1000,
                uname: 'alice',
                gname: 'devs',
                mtime: 1700000100,
                xattrs: [],
                sparse: [],
                data_bytes: skipData ? null : 10,
                sha256: skipData ? null : sha256('payload'),
              },
            ],
          }),
          stderr: '',
        };
      }
      if (sub === 'match') {
        return { status: 0, signal: null, stdout: JSON.stringify({ matched: ['dir/beta.txt'], excluded: ['alpha.txt'], unmatched_inclusions: ['missing-pattern.txt'] }), stderr: '' };
      }
      if (sub === 'linkresolver') {
        return { status: 0, signal: null, stdout: JSON.stringify({ entries: [{ pathname: 'a.txt', hardlink: null, size: 12, nlink: 2 }] }), stderr: '' };
      }
      if (sub === 'read-disk') {
        return { status: 0, signal: null, stdout: JSON.stringify({ entries: [{ pathname: './orig.txt', filetype: 'file', mode: 0o640, size: 15, nlink: 2, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, xattrs: [], sparse: [] }] }), stderr: '' };
      }
    }

    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  return execFn;
}

it('loads examples/libarchive/migration.config.json cleanly and matches protocol.json and SCENARIO_CATALOG', async () => {
  const spec = load(join(exampleDir, 'migration.config.json'));
  expect(spec.name).toBe('libarchive-rs');
  expect(spec.source.languages).toEqual(['c']);
  expect(spec.target.language).toBe('rust');
  expect(spec.target.oracle?.network).toBe('none');
  expect(spec.target.oracle?.command).toContain('oracle.ts');
  expect(spec.target.oracle?.command).toContain('differential');
  const lintCmd = spec.target.commands?.lint;
  expect(lintCmd && typeof lintCmd === 'object' ? lintCmd.workspace : '').toContain('-F unsafe_code');
  expect(() => checkCapabilities(spec)).not.toThrow();

  const protocol = JSON.parse(await readFile(join(exampleDir, 'oracle', 'protocol.json'), 'utf8')) as {
    protocol: string;
    subcommands: Record<string, unknown>;
  };
  expect(protocol.protocol).toBe('libarchive-probe-v2');
  expect(Object.keys(protocol.subcommands).sort()).toEqual(['create', 'inspect', 'linkresolver', 'match', 'read-disk']);

  const covered = new Set(SCENARIO_CATALOG.map(s => s.category));
  for (const category of COVERAGE_CATEGORIES) {
    expect(covered.has(category), `missing category ${category}`).toBe(true);
  }
});

it('validates synthetic fixtures, canonical format normalization, ZIP wire metadata, and upstream .uu collection', async () => {
  const fixtures = buildSyntheticFixtures();
  expect(fixtures['traversal-dotdot.tar'].length).toBeGreaterThan(1024);
  expect(fixtures['zip-zip64.zip'].length).toBeGreaterThan(64);
  expect(fixtures['cpio-crc-valid.cpio'].length).toBeGreaterThan(100);
  expect(fixtures['concat-multistream.tar.gz'].length).toBeGreaterThan(100);
  expect(fixtures['tar-non-utf8-raw-name.tar'].includes(Buffer.from([0xff, 0xfe]))).toBe(true);
  const streamCheckDir = await makeTempDir('libarchive-incompressible-');
  const streamGzPath = join(streamCheckDir, 'incompressible.tar.gz');
  await writeStreamingTarGz(streamGzPath, 256 * 1024, 2);
  expect(statSync(streamGzPath).size).toBeGreaterThan(450 * 1024);
  expect(decodeUuencode(encodeUuencode('a.bin', Buffer.from('hello')).toString('utf8')).toString('utf8')).toBe('hello');
  expect(decodeUuencode(encodeBase64Archive('b.bin', Buffer.from('world')).toString('utf8')).toString('utf8')).toBe('world');

  expect(normalizeFormatName('POSIX pax interchange format')).toBe('tar-pax');
  expect(normalizeFormatName('POSIX pax restricted format')).toBe('tar-paxr');
  expect(normalizeFormatName('GNU tar format')).toBe('tar-gnu');
  expect(normalizeFormatName('POSIX octet-oriented cpio archive')).toBe('cpio-odc');
  expect(normalizeFormatName('SVR4 cpio nocrc')).toBe('cpio-newc');
  expect(normalizeFormatName('ZIP 2.0 (uncompressed)')).toBe('zip');
  expect(normalizeFormatName('7-Zip')).toBe('7zip');

  assertZipWireMetadata(fixtures['zip-zip64.zip'], { requireZip64: true });
  expect(() => assertZipWireMetadata(fixtures['zip-data-descriptor.zip'], { requireZip64: true })).toThrow(MismatchError);

  const rng = createMulberry32(42);
  for (const kind of MUTATION_KINDS) {
    expect(mutateArchiveBuffer(fixtures['sample-base.tar'], rng, kind).length).toBeGreaterThan(0);
  }

  const fakeSource = await makeTempDir('libarchive-uu-');
  await mkdir(join(fakeSource, 'libarchive', 'test'), { recursive: true });
  await mkdir(join(fakeSource, 'tar', 'test'), { recursive: true });
  const curatedName = CURATED_UPSTREAM_UU_FIXTURES[0];
  await writeFile(join(fakeSource, 'libarchive', 'test', curatedName), encodeUuencode('rar5.rar', Buffer.from('Rar!')));
  await writeFile(join(fakeSource, 'libarchive', 'test', 'test_read_format_lrzip.lrz.uu'), encodeUuencode('skip.lrz', Buffer.from('LRZI')));
  await writeFile(join(fakeSource, 'tar', 'test', 'test_tar_extra.tar.uu'), encodeUuencode('extra.tar', Buffer.from('tar')));

  const collected = await collectUpstreamUuFixtures(fakeSource, { limit: 10 });
  expect(Object.keys(collected)).toContain(`upstream/${curatedName.slice(0, -3)}`);
  expect(Object.keys(collected)).toContain('upstream/test_tar_extra.tar');
  expect(Object.keys(collected).some(k => k.includes('lrzip'))).toBe(false);
});

it('verifies reference identity via bsdtar --version and caches compiled reference binaries', async () => {
  const execOk: ExecFn = cmd =>
    cmd.endsWith('bsdtar')
      ? { status: 0, signal: null, stdout: `${FULL_VERSION_LINE}\n`, stderr: '' }
      : { status: 0, signal: null, stdout: '68acf70c1fb6e490e45bbd0c29590945c29a069d\n', stderr: '' };
  expect(verifyReferenceIdentity('/ref/bsdtar', '/src', execOk)).toContain('libarchive 3.8.12');

  const execWrongVer: ExecFn = () => ({ status: 0, signal: null, stdout: 'bsdtar 3.5.3 - libarchive 3.7.4 zlib/1.2\n', stderr: '' });
  expect(() => verifyReferenceIdentity('/ref/bsdtar', null, execWrongVer)).toThrow(SetupError);

  const execMissingLib: ExecFn = () => ({
    status: 0,
    signal: null,
    stdout: 'bsdtar 3.8.12 - libarchive 3.8.12 zlib/1.3.1 bz2lib/1.0.8 liblzma/5.6.2 libzstd/1.5.6 liblz4/1.10.0 libxml2/2.9.13 CommonCrypto/system\n',
    stderr: '',
  });
  expect(() => verifyReferenceIdentity('/ref/bsdtar', null, execMissingLib)).toThrow(SetupError);

  const root = await makeTempDir('libarchive-refbuild-');
  const sourceDir = join(root, 'source');
  const cacheBase = join(root, 'cache');
  await mkdir(join(sourceDir, 'build'), { recursive: true });
  await writeFile(join(sourceDir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\n');
  await writeFile(join(sourceDir, 'build', 'version'), '3.8.12\n');

  let cmakeBuilds = 0;
  const fakeCmake: ExecFn = (cmd, args) => {
    if (cmd === 'git') return { status: 0, signal: null, stdout: '68acf70c1fb6e490e45bbd0c29590945c29a069d\n', stderr: '' };
    if (cmd === 'cmake' && args[0] === '--build') {
      cmakeBuilds += 1;
      const buildDir = args[1];
      mkdirSync(buildDir, { recursive: true });
      for (const bin of ['bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip', 'libarchive-probe', 'rusage-exec']) {
        writeFileSync(join(buildDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
    }
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };

  const first = await buildReferenceBinaries(sourceDir, fakeCmake, { cacheDir: cacheBase });
  expect(first.cached).toBe(false);
  expect(first.rusageExec).toBeTruthy();
  expect(cmakeBuilds).toBe(1);

  const second = await buildReferenceBinaries(sourceDir, fakeCmake, { cacheDir: cacheBase });
  expect(second.cached).toBe(true);
  expect(cmakeBuilds).toBe(1);
});

it('certifies reference determinism, runs parallel differential checks, and fails loudly on missing upstream corpus', async () => {
  const root = await makeTempDir('libarchive-diff-');
  const refDir = join(root, 'ref');
  const candDir = join(root, 'cand');
  const targetDir = join(root, 'target');
  const sourceDir = join(root, 'source');
  await createFakeCargoWorkspace(targetDir);
  await mkdir(sourceDir, { recursive: true });
  const refBins = await createExecutableStubs(refDir);
  const candBins = await createExecutableStubs(candDir);
  const rusageExec = join(refDir, 'rusage-exec');
  await writeFile(rusageExec, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const exec = createFakeExec(candDir);
  const cert = await certifyReference(
    { case: 'streaming-memory-and-bomb-bounds', 'skip-upstream-uu': true },
    { exec, referenceBinaries: refBins, rusageExec, log: () => {}, logError: () => {} },
  );
  expect(cert.passed).toBe(1);

  const diff = await differential(
    { target: targetDir, case: 'formats-cli-roundtrip', concurrency: '2', 'skip-upstream-uu': true },
    { exec, referenceBinaries: refBins, candidateBinaries: candBins, rusageExec, log: () => {}, logError: () => {} },
  );
  expect(diff.passed).toBe(1);
  expect(diff.failed).toBe(0);

  await expect(
    differential(
      { target: targetDir, source: sourceDir, case: 'corpus-upstream-uu' },
      { exec, referenceBinaries: refBins, candidateBinaries: candBins, log: () => {}, logError: () => {} },
    ),
  ).rejects.toThrow(SetupError);
});

it('detects format, security, and cross-read regressions', async () => {
  const root = await makeTempDir('libarchive-reg-');
  const refDir = join(root, 'ref');
  const candDir = join(root, 'cand');
  const targetDir = join(root, 'target');
  await createFakeCargoWorkspace(targetDir);
  const refBins = await createExecutableStubs(refDir);
  const candBins = await createExecutableStubs(candDir);

  const runCase = (caseId: string, behavior: FakeBehavior) =>
    differential(
      { target: targetDir, case: caseId, 'skip-upstream-uu': true },
      {
        exec: createFakeExec(candDir, behavior),
        referenceBinaries: refBins,
        candidateBinaries: candBins,
        log: () => {},
        logError: () => {},
      },
    );

  await expect(runCase('corpus-edge-fixtures', { wrongInspectFormat: true })).rejects.toThrow(MismatchError);
  await expect(runCase('security-extraction-hardening', { escapeTraversal: true })).rejects.toThrow(MismatchError);
  await expect(runCase('security-malformed-and-cve', { acceptBadMalformed: true })).rejects.toThrow(MismatchError);
  await expect(runCase('formats-library-metadata-and-stacked-filters', { corruptCrossRead: true })).rejects.toThrow(MismatchError);
});

it('enforces O(1) read and write delta-RSS bounds and requires rusage-exec', async () => {
  const root = await makeTempDir('libarchive-rss-');
  const refDir = join(root, 'ref');
  const candDir = join(root, 'cand');
  const targetDir = join(root, 'target');
  await createFakeCargoWorkspace(targetDir);
  const refBins = await createExecutableStubs(refDir);
  const candBins = await createExecutableStubs(candDir);
  const rusageExec = join(refDir, 'rusage-exec');
  await writeFile(rusageExec, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const runStreaming = (behavior: FakeBehavior, withRusage = true) =>
    differential(
      { target: targetDir, case: 'streaming-memory-and-bomb-bounds', 'skip-upstream-uu': true },
      {
        exec: createFakeExec(candDir, behavior),
        referenceBinaries: refBins,
        candidateBinaries: candBins,
        ...(withRusage ? { rusageExec } : {}),
        log: () => {},
        logError: () => {},
      },
    );

  const [highBaselinePasses, readRssRes, writeRssRes, noRusageRes] = await Promise.allSettled([
    runStreaming({ rssSmallBytes: 52 * 1024 * 1024, rssLargeBytes: 56 * 1024 * 1024 }),
    runStreaming({ rssSmallBytes: 10 * 1024 * 1024, rssLargeBytes: 60 * 1024 * 1024 }),
    runStreaming({ rssSmallBytes: 10 * 1024 * 1024, rssLargeBytes: 14 * 1024 * 1024, writeRssLargeBytes: 50 * 1024 * 1024 }),
    runStreaming({}, false),
  ]);
  expect(highBaselinePasses.status).toBe('fulfilled');
  if (highBaselinePasses.status === 'fulfilled') expect(highBaselinePasses.value.passed).toBe(1);
  expect(readRssRes.status === 'rejected' && readRssRes.reason instanceof MismatchError).toBe(true);
  expect(writeRssRes.status === 'rejected' && writeRssRes.reason instanceof MismatchError).toBe(true);
  expect(noRusageRes.status === 'rejected' && noRusageRes.reason instanceof SetupError).toBe(true);
});

it('detects mutational fuzz regressions while allowing stricter safe rejection', async () => {
  const root = await makeTempDir('libarchive-fuzz-');
  const refDir = join(root, 'ref');
  const candDir = join(root, 'cand');
  const targetDir = join(root, 'target');
  await createFakeCargoWorkspace(targetDir);
  const refBins = await createExecutableStubs(refDir);
  const candBins = await createExecutableStubs(candDir);

  const runFuzz = (behavior: FakeBehavior) =>
    differential(
      { target: targetDir, case: 'security-mutational-fuzz', 'skip-upstream-uu': true },
      {
        exec: createFakeExec(candDir, behavior),
        referenceBinaries: refBins,
        candidateBinaries: candBins,
        log: () => {},
        logError: () => {},
      },
    );

  const [stricterRustPasses, mismatchRes, crashRes] = await Promise.allSettled([
    runFuzz({ strictMutReject: true }),
    runFuzz({ mutEntryMismatch: true }),
    runFuzz({ crashOnMutFuzz: true }),
  ]);
  expect(stricterRustPasses.status).toBe('fulfilled');
  if (stricterRustPasses.status === 'fulfilled') expect(stricterRustPasses.value.passed).toBe(1);
  expect(mismatchRes.status === 'rejected' && mismatchRes.reason instanceof MismatchError).toBe(true);
  expect(crashRes.status === 'rejected' && crashRes.reason instanceof MismatchError).toBe(true);

  expect(
    compareMutationalFuzz(
      { results: { a: { status: 'ok', entries: [] } } },
      { results: { a: { status: 'error', entries: [] } } },
    ),
  ).toBeNull();
  expect(
    compareMutationalFuzz(
      { results: { a: { status: 'error', entries: [] } } },
      { results: { a: { status: 'ok', entries: [] } } },
    ),
  ).toContain('candidate accepted corrupted input rejected by reference');
  const detailedDiff = compareMutationalFuzz(
    { results: { a: { status: 'error', entries: [], error: 'truncated zip header', mutBytes: 128, seedBytes: 256 } } },
    { results: { a: { status: 'ok', entries: [] } } },
  );
  expect(detailedDiff).toContain('ref error="truncated zip header"');
  expect(detailedDiff).toContain('mutBytes=128');
  expect(detailedDiff).toContain('seedBytes=256');

  const inspectSample: NormalizedInspectResult = {
    status: 'ok',
    format: 'tar-pax',
    filters: [],
    entries: [
      {
        pathname: 'file.txt',
        filetype: 'file',
        mode: 0o644,
        nlink: 1,
        size: 5,
        uid: 1000,
        gid: 1000,
        uname: null,
        gname: null,
        mtime: 1700000000,
        mtime_nsec: 123,
        atime: 1700000100,
        atime_nsec: 456,
        ctime: 1700000200,
        ctime_nsec: 789,
        symlink: null,
        hardlink: null,
        rdevmajor: 0,
        rdevminor: 0,
        is_encrypted: false,
        is_metadata_encrypted: false,
        fflags: null,
        acl: null,
        acl_default: null,
        xattrs: [],
        sparse: [],
        data_bytes: 5,
        sha256: 'abc',
      },
    ],
  };
  expect(stripVolatileFields(inspectSample, { format: 'tar-pax' }).entries[0]).toMatchObject({
    atime: 1700000100,
    ctime: 1700000200,
    mtime: 1700000000,
  });
  expect(stripVolatileFields(inspectSample, { format: 'tar-pax', stripDiskTimes: true }).entries[0]).toMatchObject({
    atime: null,
    atime_nsec: 0,
    ctime: null,
    ctime_nsec: 0,
    mtime: 1700000000,
    mtime_nsec: 123,
  });
  expect(stripVolatileFields(inspectSample, { format: 'zip', cliInterop: 'bsdunzip' }).entries[0]).toMatchObject({
    atime: null,
    atime_nsec: 0,
    ctime: null,
    ctime_nsec: 0,
    mtime: 1700000000,
    mtime_nsec: 123,
  });
});

it('audits candidate workspace for #![forbid(unsafe_code)], zero unsafe/FFI, no shell-outs, and prohibited Cargo.lock crates', async () => {
  const ws = await makeTempDir('libarchive-audit-');
  await createFakeCargoWorkspace(ws);
  const summary = await auditCandidateWorkspace(ws);
  expect(summary.crateRoots).toBe(1);

  await writeFile(join(ws, 'crates', 'libarchive-cli', 'src', 'main.rs'), 'fn main() {}\n');
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'crates', 'libarchive-cli', 'src', 'main.rs'),
    '#![forbid(unsafe_code)]\nfn main() { let _ = std::process::Command::new("tar"); }\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'crates', 'libarchive-cli', 'src', 'main.rs'),
    '#![forbid(unsafe_code)]\nfn main() {}\n#[cfg(test)]\nmod tests { fn t() { let _ = std::process::Command::new("bsdtar"); } }\n',
  );
  expect((await auditCandidateWorkspace(ws)).rustFiles).toBe(1);

  await writeFile(join(ws, 'crates', 'libarchive-cli', 'build.rs'), 'fn main() {}\n');
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);
  await rm(join(ws, 'crates', 'libarchive-cli', 'build.rs'));

  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "libz-sys"\nversion = "1.1.0"\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "cc"\nversion = "1.0.0"\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await mkdir(join(ws, 'crates', 'libarchive', 'src'), { recursive: true });
  await writeFile(
    join(ws, 'crates', 'libarchive', 'Cargo.toml'),
    '[package]\nname = "libarchive"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  await writeFile(join(ws, 'crates', 'libarchive', 'src', 'lib.rs'), '#![forbid(unsafe_code)]\n');
  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "libarchive"\nversion = "0.1.0"\n',
  );
  expect((await auditCandidateWorkspace(ws)).crateRoots).toBe(2);

  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "libarchive"\nversion = "0.1.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "libarchive"\nversion = "0.1.0"\nsource = "git+https://github.com/example/libarchive?branch=main#0123456789abcdef"\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "libarchive"\nversion = "0.1.0"\nsource = """registry+https://github.com/rust-lang/crates.io-index"""\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "zstd"\nversion = "0.13.0"\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await mkdir(join(ws, 'crates', 'libarchive-sys', 'src'), { recursive: true });
  await writeFile(
    join(ws, 'crates', 'libarchive-sys', 'Cargo.toml'),
    '[package]\nname = "libarchive-sys"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  await writeFile(join(ws, 'crates', 'libarchive-sys', 'src', 'lib.rs'), '#![forbid(unsafe_code)]\n');
  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "libarchive-sys"\nversion = "0.1.0"\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);
  await rm(join(ws, 'crates', 'libarchive-sys'), { recursive: true, force: true });
  await rm(join(ws, 'crates', 'libarchive'), { recursive: true, force: true });

  await writeFile(
    join(ws, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n',
  );
  await writeFile(
    join(ws, 'crates', 'libarchive-cli', 'Cargo.toml'),
    '[package]\nname = "libarchive-cli"\nversion = "0.1.0"\nedition = "2021"\nbuild = "custom_build.rs"\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'crates', 'libarchive-cli', 'Cargo.toml'),
    '[package]\nname = "libarchive-cli"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nevil = { path = "../../../outside" }\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);

  await writeFile(
    join(ws, 'crates', 'libarchive-cli', 'Cargo.toml'),
    '[package]\nname = "libarchive-cli"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  await writeFile(
    join(ws, 'crates', 'libarchive-cli', 'src', 'main.rs'),
    '#![forbid(unsafe_code)]\ninclude!(concat!(env!("OUT_DIR"), "/gen.rs"));\nfn main() {}\n',
  );
  await expect(auditCandidateWorkspace(ws)).rejects.toThrow(MismatchError);
});

it('gates --release build and verification strictly behind all primary scenarios passing', async () => {
  const root = await makeTempDir('libarchive-release-gate-');
  const refDir = join(root, 'ref');
  const targetDir = join(root, 'target');
  await createFakeCargoWorkspace(targetDir);
  const refBins = await createExecutableStubs(refDir);
  const debugBins = await createExecutableStubs(join(targetDir, 'target', 'debug'));
  const releaseDir = join(targetDir, 'target', 'release');
  await createExecutableStubs(releaseDir);
  const rusageExec = join(refDir, 'rusage-exec');
  await writeFile(rusageExec, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  let cargoCalls = 0;
  const failDebug = differential(
    { target: targetDir, case: 'formats-cli-roundtrip', 'verify-release': true, 'skip-upstream-uu': true },
    {
      exec: createFakeExec(join(targetDir, 'target', 'debug'), {
        wrongInspectFormat: true,
        releaseDir,
        onCargoBuild: () => {
          cargoCalls += 1;
        },
      }),
      referenceBinaries: refBins,
      candidateBinaries: debugBins,
      rusageExec,
      log: () => {},
      logError: () => {},
    },
  );
  await expect(failDebug).rejects.toThrow(MismatchError);
  expect(cargoCalls).toBe(0);

  const filteredPass = await differential(
    { target: targetDir, case: 'formats-cli-roundtrip', 'skip-upstream-uu': true },
    {
      exec: createFakeExec(join(targetDir, 'target', 'debug'), {
        releaseDir,
        onCargoBuild: () => {
          cargoCalls += 1;
        },
      }),
      referenceBinaries: refBins,
      rusageExec,
      log: () => {},
      logError: () => {},
    },
  );
  expect(filteredPass.releaseVerification?.status).toBe('skipped');
  expect(cargoCalls).toBe(0);

  const passRelease = await differential(
    { target: targetDir, case: 'formats-cli-roundtrip', 'verify-release': true, 'skip-upstream-uu': true },
    {
      exec: createFakeExec(join(targetDir, 'target', 'debug'), {
        releaseDir,
        onCargoBuild: () => {
          cargoCalls += 1;
        },
      }),
      referenceBinaries: refBins,
      rusageExec,
      log: () => {},
      logError: () => {},
    },
  );
  expect(cargoCalls).toBe(1);
  expect(passRelease.releaseVerification?.status).toBe('passed');
  expect(passRelease.releaseVerification?.scenarios).toEqual(['formats-cli-roundtrip']);

  await expect(
    differential(
      { target: targetDir, case: 'formats-cli-roundtrip', 'verify-release': true, 'skip-upstream-uu': true },
      {
        exec: createFakeExec(join(targetDir, 'target', 'debug'), {
          releaseDir,
          failReleaseBuild: true,
        }),
        referenceBinaries: refBins,
        rusageExec,
        log: () => {},
        logError: () => {},
      },
    ),
  ).rejects.toThrow(MismatchError);

  await expect(
    differential(
      { target: targetDir, case: 'formats-cli-roundtrip', 'verify-release': true, 'skip-upstream-uu': true },
      {
        exec: createFakeExec(join(targetDir, 'target', 'debug'), {
          releaseDir,
          releaseWrongFormat: true,
        }),
        referenceBinaries: refBins,
        rusageExec,
        log: () => {},
        logError: () => {},
      },
    ),
  ).rejects.toThrow(MismatchError);
});
