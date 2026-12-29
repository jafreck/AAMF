import { chmodSync, linkSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { expect, it, onTestFinished } from 'vitest';
import { load } from '../../src/config.ts';
import { checkCapabilities } from '../../src/languages/index.ts';
import {
  Mismatch,
  SetupError,
  auditCandidateWorkspace,
  decodeUuencode,
  encodeUuencode,
  formatMismatchEnvelope,
  sha256,
} from '../../examples/libarchive/oracle/lib.mjs';
import {
  COVERAGE_CATEGORIES,
  CURATED_UPSTREAM_UU_FIXTURES,
  SCENARIO_CATALOG,
  buildSyntheticFixtures,
  validateManifest,
} from '../../examples/libarchive/oracle/scenarios.mjs';
import {
  crc32,
  unwrapFilter,
  validate7zip,
  validateArchiveBytes,
  validateCpio,
  validateIso9660,
  validateTar,
  validateXar,
  validateZip,
} from '../../examples/libarchive/oracle/validators.mjs';
import {
  buildReferenceBinaries,
  capture,
  collectUpstreamUuFixtures,
  differential,
  loadManifest,
  runUnit,
  verify,
  verifyReferenceIdentity,
  type ExecFn,
} from '../../examples/libarchive/oracle/oracle.mjs';
import { mutateSource, mutateTarget } from '../../examples/libarchive/oracle/mutate.mjs';

const exampleDir = resolve('examples/libarchive');

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createFakeCargoWorkspace(root: string) {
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

async function createExecutableStubs(dir: string) {
  await mkdir(dir, { recursive: true });
  const names = ['bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip', 'libarchive-probe'];
  const map: Record<string, string> = {};
  for (const name of names) {
    const file = join(dir, name);
    await writeFile(file, '#!/bin/sh\nexit 0\n');
    await chmod(file, 0o755);
    map[name] = file;
  }
  return map;
}

function buildValidV7Tar() {
  const header = Buffer.alloc(512);
  header.write('one.txt', 0, 'ascii');
  header.write('0000644\0', 100, 'ascii');
  header.write('0001750\0', 108, 'ascii');
  header.write('0001750\0', 116, 'ascii');
  header.write('00000000004\0', 124, 'ascii');
  header.write('14524761000\0', 136, 'ascii');
  header[156] = '0'.charCodeAt(0);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  const dataBlock = Buffer.alloc(512);
  dataBlock.write('abcd', 0, 'ascii');
  return Buffer.concat([header, dataBlock, Buffer.alloc(1024)]);
}

function buildValidGnuTar() {
  const longName = Buffer.from('gnu_long_name_entry.txt\0', 'ascii');
  const makeHeader = (name: string, typeflag: string, size: number) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 'ascii');
    h.write('0000644\0', 100, 'ascii');
    h.write('0001750\0', 108, 'ascii');
    h.write('0001750\0', 116, 'ascii');
    h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    h.write('14524761000\0', 136, 'ascii');
    h[156] = typeflag.charCodeAt(0);
    h.write('ustar  \0', 257, 'ascii');
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += h[i];
    h.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
    h[154] = 0;
    h[155] = 0x20;
    return h;
  };
  const pad = (buf: Buffer) => Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
  return Buffer.concat([
    makeHeader('././@LongLink', 'L', longName.length),
    pad(longName),
    makeHeader('gnu_long', '0', 4),
    pad(Buffer.from('data', 'ascii')),
    Buffer.alloc(1024),
  ]);
}

function buildValidXzStream() {
  const buf = Buffer.alloc(32);
  Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x01]).copy(buf, 0);
  buf.writeUInt32LE(crc32(buf.subarray(6, 8)), 8);
  Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x01]).copy(buf, 24);
  buf.writeUInt32LE(crc32(buf.subarray(24, 30)), 20);
  buf[30] = 0x59;
  buf[31] = 0x5a;
  return buf;
}

function buildValidLzipStream() {
  const buf = Buffer.alloc(36);
  buf.write('LZIP', 0, 'ascii');
  buf[4] = 1;
  buf[5] = 12;
  buf.writeBigUInt64LE(36n, 28);
  return buf;
}

function buildValidLzopStream() {
  const buf = Buffer.alloc(28);
  Buffer.from([0x89, 0x4c, 0x5a, 0x4f, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt16BE(0x1030, 9);
  return buf;
}

function buildValidBzip2Stream() {
  return Buffer.concat([Buffer.from('BZh9', 'ascii'), Buffer.from([0x31, 0x41, 0x59, 0x26, 0x53, 0x59]), Buffer.alloc(12)]);
}

function buildValidMethodZip(method: number) {
  const name = Buffer.from('codec.txt', 'utf8');
  const raw = Buffer.from('compressed-by-method', 'utf8');
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(63, 4);
  lh.writeUInt16LE(0x0800, 6);
  lh.writeUInt16LE(method, 8);
  lh.writeUInt32LE(raw.length, 18);
  lh.writeUInt32LE(raw.length, 22);
  lh.writeUInt16LE(name.length, 26);
  const cdOffset = lh.length + name.length + raw.length;
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);
  ch.writeUInt16LE(63, 4);
  ch.writeUInt16LE(63, 6);
  ch.writeUInt16LE(0x0800, 8);
  ch.writeUInt16LE(method, 10);
  ch.writeUInt32LE(raw.length, 20);
  ch.writeUInt32LE(raw.length, 24);
  ch.writeUInt16LE(name.length, 28);
  ch.writeUInt32LE(0, 42);
  const cd = Buffer.concat([ch, name]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([lh, name, raw, cd, eocd]);
}

function buildAesZip(strength = 3) {
  const name = Buffer.from('secret.txt', 'utf8');
  const raw = Buffer.from('encrypted-bytes', 'utf8');
  const aesExtra = Buffer.alloc(11);
  aesExtra.writeUInt16LE(0x9901, 0);
  aesExtra.writeUInt16LE(7, 2);
  aesExtra.writeUInt16LE(2, 4);
  aesExtra.write('AE', 6, 'ascii');
  aesExtra[8] = strength;
  aesExtra.writeUInt16LE(0, 9);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(51, 4);
  lh.writeUInt16LE(0x0001, 6);
  lh.writeUInt16LE(99, 8);
  lh.writeUInt32LE(raw.length, 18);
  lh.writeUInt32LE(raw.length, 22);
  lh.writeUInt16LE(name.length, 26);
  lh.writeUInt16LE(aesExtra.length, 28);
  const cdOffset = lh.length + name.length + aesExtra.length + raw.length;
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);
  ch.writeUInt16LE(51, 4);
  ch.writeUInt16LE(51, 6);
  ch.writeUInt16LE(0x0001, 8);
  ch.writeUInt16LE(99, 10);
  ch.writeUInt32LE(raw.length, 20);
  ch.writeUInt32LE(raw.length, 24);
  ch.writeUInt16LE(name.length, 28);
  ch.writeUInt16LE(aesExtra.length, 30);
  ch.writeUInt32LE(0, 42);
  const cd = Buffer.concat([ch, name, aesExtra]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([lh, name, aesExtra, raw, cd, eocd]);
}

interface FakeExecOptions {
  mutateInspect?: boolean;
  mutateWarning?: boolean;
  ignoreModeFlag?: boolean;
  acceptZipBomb?: boolean;
  acceptGzipBomb?: boolean;
  acceptUnzipTraversal?: boolean;
  acceptDynamicAbsTraversal?: boolean;
  failRefRead?: boolean;
  failRefReadMatching?: string;
  failCandReadRef?: boolean;
  crashOn?: string;
  noopExitZero?: boolean;
}

function makeFakeExec(options: FakeExecOptions = {}): ExecFn {
  const fixtures = buildSyntheticFixtures();
  const sampleTar = fixtures['sample-base.tar'];
  const sampleTarGz = fixtures['sample-base.tar.gz'];
  const samplePaxTar = fixtures['tar-pax-global.tar'];
  const sampleV7Tar = buildValidV7Tar();
  const sampleGnuTar = buildValidGnuTar();
  const sampleZip = fixtures['zip-sfx-prepended.zip'];
  const sampleZip64 = fixtures['zip-zip64.zip'];
  const sampleAes128Zip = buildAesZip(1);
  const sampleAes256Zip = buildAesZip(3);
  const sampleCpio = fixtures['cpio-newc-hardlinks.cpio'];
  const sampleXz = buildValidXzStream();
  const sampleBzip2 = buildValidBzip2Stream();
  const sampleLzip = buildValidLzipStream();
  const sampleLzop = buildValidLzopStream();

  const sampleArchiveFor = (format: string, filters: string[], opts: string[]) => {
    const outer = filters[filters.length - 1];
    if (outer === 'uuencode') return fixtures['stacked.tar.gz.uu'];
    if (outer === 'b64encode') return fixtures['stacked.tar.gz.b64'];
    if (outer === 'bzip2') return sampleBzip2;
    if (outer === 'xz') return sampleXz;
    if (outer === 'lzip') return sampleLzip;
    if (outer === 'lzop') return sampleLzop;
    if (outer === 'zstd') {
      const inner = filters.length > 1 && filters[0] === 'xz' ? sampleXz : sampleTar;
      return zstdCompressSync(inner);
    }
    if (outer === 'gzip') {
      const inner = format === 'odc'
        ? Buffer.from(`070707${'000000'.repeat(7)}0000000000000001300000000000TRAILER!!!\0`, 'ascii')
        : sampleTar;
      return gzipSync(inner);
    }
    if (outer === 'lzma') return Buffer.concat([Buffer.from([0x5d, 0, 0, 0x80, 0]), Buffer.alloc(16)]);
    if (outer === 'lz4') return Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x64, 0x40, 0xa7, 0x00, 0x00, 0x00, 0x00]);
    if (outer === 'compress') return Buffer.from([0x1f, 0x9d, 0x90, 0x00, 0x00]);
    if (format === 'zip') {
      if (opts.some(o => o.includes('aes128'))) return sampleAes128Zip;
      if (opts.some(o => o.includes('aes256'))) return sampleAes256Zip;
      if (opts.some(o => o.includes('zip64'))) return sampleZip64;
      if (opts.some(o => o.includes('compression=bzip2'))) return buildValidMethodZip(12);
      if (opts.some(o => o.includes('compression=lzma'))) return buildValidMethodZip(14);
      if (opts.some(o => o.includes('compression=zstd'))) return buildValidMethodZip(93);
      return sampleZip;
    }
    if (format === 'v7tar') return sampleV7Tar;
    if (format === 'gnutar') return sampleGnuTar;
    if (format === 'pax') return samplePaxTar;
    if (format === 'mtree') return fixtures['mtree-sample.mtree'];
    if (format === 'warc') return fixtures['warc-sample.warc'];
    if (format === 'shar' || format === 'shardump') return Buffer.from('#!/bin/sh\necho notes.txt one.txt two.bin\nexit 0\n');
    if (format === 'arbsd' || format === 'argnu') {
      const member = Buffer.alloc(60, 0x20);
      member.write('short.o/', 0, 'ascii');
      member.write('4', 48, 'ascii');
      member.write('`\n', 58, 'ascii');
      return Buffer.concat([Buffer.from('!<arch>\n', 'ascii'), member, Buffer.from('abcd', 'ascii')]);
    }
    if (format === 'iso9660') {
      const buf = Buffer.alloc(19 * 2048);
      buf[16 * 2048] = 1;
      buf.write('CD001', 16 * 2048 + 1, 'ascii');
      buf[17 * 2048] = 2;
      buf.write('CD001', 17 * 2048 + 1, 'ascii');
      buf.write('%/E', 17 * 2048 + 88, 'ascii');
      buf[18 * 2048] = 255;
      buf.write('CD001', 18 * 2048 + 1, 'ascii');
      return buf;
    }
    if (format === '7zip') {
      const nextHeader = Buffer.from([0x01, 0x00]);
      const buf = Buffer.alloc(32 + nextHeader.length);
      Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]).copy(buf, 0);
      buf.writeBigUInt64LE(0n, 12);
      buf.writeBigUInt64LE(BigInt(nextHeader.length), 20);
      buf.writeUInt32LE(crc32(nextHeader), 28);
      buf.writeUInt32LE(crc32(buf.subarray(12, 32)), 8);
      nextHeader.copy(buf, 32);
      return buf;
    }
    if (format === 'xar') {
      const toc = Buffer.from('<xar><toc><file>café</file></toc></xar>', 'utf8');
      const header = Buffer.alloc(28);
      header.write('xar!', 0, 'ascii');
      header.writeUInt16BE(28, 4);
      const compressed = deflateSync(toc);
      header.writeBigUInt64BE(BigInt(compressed.length), 8);
      header.writeBigUInt64BE(BigInt(toc.length), 16);
      return Buffer.concat([header, compressed]);
    }
    if (format === 'odc') {
      return Buffer.from(`070707${'000000'.repeat(7)}0000000000000001300000000000TRAILER!!!\0`, 'ascii');
    }
    if (format === 'newc' || format === 'crc') {
      const magic = format === 'crc' ? '070702' : '070701';
      return Buffer.from(`${magic}${'00000000'.repeat(11)}0000000b00000000TRAILER!!!\0\0\0\0`, 'ascii');
    }
    if (format === 'bin' || format === 'pwb') {
      const header = Buffer.alloc(26);
      header.writeUInt16LE(0o070707, 0);
      header.writeUInt16LE(11, 20);
      return Buffer.concat([header, Buffer.from('TRAILER!!!\0\0', 'ascii')]);
    }
    return sampleTar;
  };

  return (command, args, runOpts = {}) => {
    const base = command.split('/').pop() ?? command;
    const isRef = command.includes('ref-bins');
    if (options.noopExitZero && !isRef) {
      return { status: 0, signal: null, stdout: '', stderr: '' };
    }
    if (options.crashOn && args.some(arg => arg.includes(options.crashOn!))) {
      return { status: null, signal: 'SIGSEGV', stdout: '', stderr: 'segmentation fault' };
    }
    if (base === 'libarchive-probe') {
      const sub = args[0];
      if (sub === 'version') {
        return {
          status: 0,
          signal: null,
          stdout: JSON.stringify({
            version: 'libarchive 3.8.12',
            details: 'libarchive 3.8.12 zlib/1.3.1 liblzma/5.6.2 bz2lib/1.0.8 liblz4/1.10.0 libzstd/1.5.6',
          }),
          stderr: '',
        };
      }
      if (sub === 'create') {
        const specPath = args[args.indexOf('--spec') + 1];
        const outPath = args[args.indexOf('--output') + 1];
        const specText = readFileSync(specPath, 'utf8');
        let format = 'pax';
        const filters: string[] = [];
        const opts: string[] = [];
        for (const line of specText.split('\n')) {
          const [key, val] = line.split('\t');
          if (key === 'format' && val) format = val;
          if (key === 'filter' && val) filters.push(val);
          if (key === 'option' && val) opts.push(val);
        }
        writeFileSync(outPath, sampleArchiveFor(format, filters, opts));
        return { status: 0, signal: null, stdout: '{"status":"ok"}\n', stderr: '' };
      }
      if (sub === 'inspect') {
        const file = args[args.length - 1];
        const skipData = args.includes('--skip-data');
        const hasCap = args.includes('--max-expand-bytes');
        const passIdx = args.indexOf('--passphrase');
        const pass = passIdx >= 0 ? args[passIdx + 1] : null;
        if (pass === 'wrong-passphrase') {
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', warning_count: 0, warnings: [], error: 'incorrect passphrase', entries: [] }), stderr: '' };
        }
        if (file.includes('malformed-zip-bomb-high-ratio') && hasCap) {
          if (options.acceptZipBomb && !isRef) {
            return { status: 0, signal: null, stdout: JSON.stringify({ status: 'ok', format: 'ZIP', filters: [], warning_count: 0, warnings: [], entries: [] }), stderr: '' };
          }
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', warning_count: 0, warnings: [], error: 'expand cap exceeded', entries: [] }), stderr: '' };
        }
        if (file.includes('malformed-gzip-bomb-high-ratio') && hasCap) {
          if (options.acceptGzipBomb && !isRef) {
            return { status: 0, signal: null, stdout: JSON.stringify({ status: 'ok', format: 'POSIX pax interchange format', filters: ['gzip'], warning_count: 0, warnings: [], entries: [] }), stderr: '' };
          }
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', warning_count: 0, warnings: [], error: 'gzip expand cap exceeded', entries: [] }), stderr: '' };
        }
        if (file.includes('malformed-')) {
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', warning_count: 0, warnings: [], error: 'malformed archive', entries: [] }), stderr: '' };
        }
        if (isRef && (options.failRefRead || (options.failRefReadMatching && file.includes(options.failRefReadMatching)))) {
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', warning_count: 0, warnings: [], error: 'interop mismatch', entries: [] }), stderr: '' };
        }
        if (!isRef && options.failCandReadRef && file.includes('ref-created-')) {
          return { status: 1, signal: null, stdout: JSON.stringify({ status: 'error', warning_count: 0, warnings: [], error: 'c-to-rust mismatch', entries: [] }), stderr: '' };
        }
        if (file.endsWith('mode.tar')) {
          const fileMode = options.ignoreModeFlag && !isRef ? 0o600 : 0o644;
          const dirMode = options.ignoreModeFlag && !isRef ? 0o777 : 0o755;
          return {
            status: 0,
            signal: null,
            stdout: JSON.stringify({
              status: 'ok',
              format: 'POSIX pax interchange format',
              filters: [],
              warning_count: 0,
              warnings: [],
              entries: [
                { pathname: 'mode-file.txt', filetype: 'file', mode: fileMode, size: 17, uid: 1000, gid: 1000, uname: null, gname: null, mtime: 1700000000, mtime_nsec: 0, xattrs: [], sparse: [], data_bytes: 17, sha256: sha256('mode-change-test\n') },
                { pathname: 'mode-dir/', filetype: 'dir', mode: dirMode, size: 0, uid: 1000, gid: 1000, uname: null, gname: null, mtime: 1700000000, mtime_nsec: 0, xattrs: [], sparse: [], data_bytes: 0, sha256: sha256('') },
              ],
            }),
            stderr: '',
          };
        }
        const entryName = options.mutateInspect && !isRef ? 'mutated.txt' : 'alpha.txt';
        const warningCount = options.mutateWarning && !isRef ? 1 : 0;
        const payload = {
          status: 'ok',
          format: 'POSIX pax interchange format',
          filters: [],
          warning_count: warningCount,
          warnings: warningCount > 0 ? ['simulated archive warning'] : [],
          entries: [
            {
              pathname: entryName,
              filetype: 'file',
              mode: 0o644,
              size: 14,
              uid: 1000,
              gid: 1000,
              uname: 'tester',
              gname: 'staff',
              mtime: 1700000000,
              mtime_nsec: 0,
              symlink: null,
              hardlink: null,
              rdevmajor: 0,
              rdevminor: 0,
              is_encrypted: pass !== null,
              fflags: null,
              acl: null,
              acl_default: null,
              xattrs: [],
              sparse: [],
              data_bytes: skipData ? null : 14,
              sha256: skipData ? null : sha256('alpha-payload\n'),
            },
          ],
        };
        return { status: 0, signal: null, stdout: `${JSON.stringify(payload)}\n`, stderr: '' };
      }
      if (sub === 'linkresolver') {
        const format = args[args.indexOf('--format') + 1];
        const entries = format === 'newc'
          ? [
              { pathname: 'a.txt', hardlink: null, size: 0, nlink: 2 },
              { pathname: 'solo.txt', hardlink: null, size: 5, nlink: 1 },
              { pathname: 'b.txt', hardlink: null, size: 12, nlink: 2 },
            ]
          : [
              { pathname: 'a.txt', hardlink: null, size: 12, nlink: 2 },
              { pathname: 'b.txt', hardlink: 'a.txt', size: 0, nlink: 2 },
              { pathname: 'solo.txt', hardlink: null, size: 5, nlink: 1 },
            ];
        return { status: 0, signal: null, stdout: JSON.stringify({ entries }), stderr: '' };
      }
      if (sub === 'read-disk') {
        const logical = args.includes('--logical');
        return {
          status: 0,
          signal: null,
          stdout: JSON.stringify({
            entries: [
              { pathname: '.', filetype: 'dir', mode: 0o755, size: 0, nlink: 3, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, mtime_nsec: 0, symlink: null, rdevmajor: 0, rdevminor: 0, fflags: null, xattrs: [], sparse: [] },
              { pathname: './hard.txt', filetype: 'file', mode: 0o640, size: 15, nlink: 2, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, mtime_nsec: 0, symlink: null, rdevmajor: 0, rdevminor: 0, fflags: null, xattrs: [], sparse: [] },
              { pathname: './orig.txt', filetype: 'file', mode: 0o640, size: 15, nlink: 2, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, mtime_nsec: 0, symlink: null, rdevmajor: 0, rdevminor: 0, fflags: null, xattrs: [], sparse: [] },
              { pathname: './sub', filetype: 'dir', mode: 0o755, size: 0, nlink: 2, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000200, mtime_nsec: 0, symlink: null, rdevmajor: 0, rdevminor: 0, fflags: null, xattrs: [], sparse: [] },
              { pathname: './sub/child.txt', filetype: 'file', mode: 0o755, size: 11, nlink: 1, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000200, mtime_nsec: 0, symlink: null, rdevmajor: 0, rdevminor: 0, fflags: null, xattrs: [], sparse: [] },
              { pathname: './sym.txt', filetype: logical ? 'file' : 'symlink', mode: logical ? 0o640 : 0o777, size: logical ? 15 : 8, nlink: logical ? 2 : 1, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, mtime_nsec: 0, symlink: logical ? null : 'orig.txt', rdevmajor: 0, rdevminor: 0, fflags: null, xattrs: [], sparse: [] },
            ],
          }),
          stderr: '',
        };
      }
      if (sub === 'match') {
        return {
          status: 0,
          signal: null,
          stdout: JSON.stringify({ matched: ['dir/beta.txt'], excluded: ['alpha.txt', 'dir/'], unmatched_inclusions: ['missing-pattern.txt'] }),
          stderr: '',
        };
      }
      if (sub === 'extract') {
        const input = args[args.indexOf('--input') + 1];
        const dest = args[args.indexOf('--dest') + 1];
        const flags = args.includes('--flags') ? args[args.indexOf('--flags') + 1] : '';
        if (input.includes('extract-normal-rich.tar')) {
          if (flags.includes('no_overwrite_newer')) {
            writeFileSync(join(dest, 'empty.bin'), Buffer.alloc(0));
            return { status: 0, signal: null, stdout: JSON.stringify({ status: 'ok', extracted: 1, warning_count: 0, warnings: [], errors: [] }), stderr: '' };
          }
          if (flags.includes('no_overwrite')) {
            return { status: 0, signal: null, stdout: JSON.stringify({ status: 'ok', extracted: 0, warning_count: 0, warnings: [], errors: [] }), stderr: '' };
          }
          mkdirSync(join(dest, 'ro-dir'), { recursive: true });
          writeFileSync(join(dest, 'ro-dir', 'nested.txt'), 'inside-readonly-dir\n');
          chmodSync(join(dest, 'ro-dir', 'nested.txt'), 0o640);
          utimesSync(join(dest, 'ro-dir', 'nested.txt'), 1700000500, 1700000500);
          utimesSync(join(dest, 'ro-dir'), 1700000400, 1700000400);
          chmodSync(join(dest, 'ro-dir'), 0o555);
          writeFileSync(join(dest, 'exec.sh'), '#!/bin/sh\necho ok\n');
          chmodSync(join(dest, 'exec.sh'), 0o755);
          utimesSync(join(dest, 'exec.sh'), 1700000100, 1700000100);
          if (!flags.includes('unlink')) {
            linkSync(join(dest, 'exec.sh'), join(dest, 'exec-hard.sh'));
            symlinkSync('exec.sh', join(dest, 'exec-sym.sh'));
          }
          writeFileSync(join(dest, 'empty.bin'), Buffer.alloc(0));
          chmodSync(join(dest, 'empty.bin'), 0o600);
          utimesSync(join(dest, 'empty.bin'), 1700000300, 1700000300);
          const sparseBuf = Buffer.alloc(32768);
          Buffer.from('SPARSE-BLOCK-ONE').copy(sparseBuf, 4096);
          Buffer.from('SPARSE-BLOCK-TWO').copy(sparseBuf, 16384);
          writeFileSync(join(dest, 'sparse.bin'), sparseBuf);
          chmodSync(join(dest, 'sparse.bin'), 0o644);
          utimesSync(join(dest, 'sparse.bin'), 1700000600, 1700000600);
          return { status: 0, signal: null, stdout: JSON.stringify({ status: 'ok', extracted: 7, warning_count: 0, warnings: [], errors: [] }), stderr: '' };
        }
        if (input.includes('dynamic-abs-') && options.acceptDynamicAbsTraversal && !isRef) {
          return { status: 0, signal: null, stdout: JSON.stringify({ status: 'ok', extracted: 1, warning_count: 0, warnings: [], errors: [] }), stderr: '' };
        }
        return {
          status: 1,
          signal: null,
          stdout: JSON.stringify({ status: 'error', extracted: 0, warning_count: 0, warnings: [], errors: ['Path contains ..'] }),
          stderr: '',
        };
      }
    }
    if (base === 'bsdtar') {
      if (args[0] === '-czf') {
        writeFileSync(args[1], sampleTarGz);
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-caf') {
        writeFileSync(args[1], zstdCompressSync(sampleTar));
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-cf') {
        if (args.includes('invalid=mode')) return { status: 1, signal: null, stdout: '', stderr: 'Invalid file mode' };
        if (args.includes('--mode') || args[1].endsWith('append.tar')) {
          writeFileSync(args[1], samplePaxTar);
          return { status: 0, signal: null, stdout: '', stderr: '' };
        }
        writeFileSync(args[1], sampleZip);
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-rf') {
        writeFileSync(args[1], samplePaxTar);
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-tvf') {
        return { status: 0, signal: null, stdout: '-rw-r--r--  0 1000 1000 20 Nov 14 2023 ./root.txt\n-rw-r--r--  0 1000 1000 20 Nov 14 2023 ./sub/keep.txt\n', stderr: '' };
      }
      if (args[0] === '-tf') {
        if (args[1].includes('does-not-exist')) return { status: 1, signal: null, stdout: '', stderr: 'no such file' };
        if (args[1].endsWith('append.tar')) return { status: 0, signal: null, stdout: 'root.txt\nsub/keep.txt\n', stderr: '' };
        return { status: 0, signal: null, stdout: './\n./root.txt\n./sub/\n./sub/keep.txt\n', stderr: '' };
      }
      if (args[0] === '-xkf') {
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-xf') {
        if (args[1].includes('traversal-') || args[1].includes('malformed-')) return { status: 1, signal: null, stdout: '', stderr: 'Path contains ..' };
        const dest = args[args.indexOf('-C') + 1];
        if (args.includes('--strip-components')) {
          writeFileSync(join(dest, 'keep.txt'), 'bsdtar-keep-content\n');
        } else {
          mkdirSync(join(dest, 'rewritten'), { recursive: true });
          writeFileSync(join(dest, 'root.txt'), 'bsdtar-root-content\n');
          writeFileSync(join(dest, 'rewritten', 'keep.txt'), 'bsdtar-keep-content\n');
        }
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-xOf') {
        if (args[2] === 'sub/keep.txt') return { status: 0, signal: null, stdout: 'bsdtar-keep-content\n', stderr: '' };
        return { status: 0, signal: null, stdout: 'bsdtar-root-content\n', stderr: '' };
      }
    }
    if (base === 'bsdcpio') {
      if (args[0] === '-o') {
        if (args.includes('odc')) {
          const odc = Buffer.from(`070707${'000000'.repeat(7)}0000000000000001300000000000TRAILER!!!\0`, 'ascii');
          return { status: 0, signal: null, stdout: gzipSync(odc), stderr: Buffer.alloc(0) };
        }
        return { status: 0, signal: null, stdout: sampleCpio, stderr: Buffer.alloc(0) };
      }
      if (args[0] === '-it') {
        return { status: 0, signal: null, stdout: 'a.txt\nnested/b.txt\nsym.txt\n', stderr: '' };
      }
      if (args[0] === '-id') {
        if (
          Buffer.isBuffer(runOpts.input)
          && (runOpts.input.includes(Buffer.from('../cpio-slip.txt')) || runOpts.input.includes(Buffer.from('cpio_sym')))
        ) {
          return { status: 1, signal: null, stdout: '', stderr: 'Path escape rejected' };
        }
        const dest = runOpts.cwd!;
        writeFileSync(join(dest, 'a.txt'), 'cpio-alpha\n');
        symlinkSync('a.txt', join(dest, 'sym.txt'));
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-pdlm') {
        const dest = args[args.length - 1];
        mkdirSync(join(dest, 'nested'), { recursive: true });
        writeFileSync(join(dest, 'a.txt'), 'cpio-alpha\n');
        writeFileSync(join(dest, 'nested', 'b.txt'), 'cpio-beta\n');
        symlinkSync('a.txt', join(dest, 'sym.txt'));
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
    }
    if (base === 'bsdcat') {
      if (args[0] === '-') return { status: 0, signal: null, stdout: Buffer.from('first-gzip-member\n'), stderr: Buffer.alloc(0) };
      if (args.length === 2) return { status: 0, signal: null, stdout: Buffer.from('first-gzip-member\nsecond-gzip-member\n'), stderr: Buffer.alloc(0) };
      const target = args[0];
      if (target.includes('malformed-') || target.includes('nonexistent')) {
        return { status: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from('error') };
      }
      if (target.includes('raw-plain')) return { status: 0, signal: null, stdout: Buffer.from('plain-passthrough-payload\n'), stderr: Buffer.alloc(0) };
      if (target.includes('multimember')) return { status: 0, signal: null, stdout: Buffer.from('first-gzip-member\nsecond-gzip-member\n'), stderr: Buffer.alloc(0) };
      if (target.includes('stacked')) return { status: 0, signal: null, stdout: sampleTar, stderr: Buffer.alloc(0) };
      for (const f of ['bzip2', 'xz', 'zstd', 'lz4']) {
        if (target.includes(`bsdcat-${f}`)) return { status: 0, signal: null, stdout: Buffer.from(`bsdcat-${f}-payload\n`), stderr: Buffer.alloc(0) };
      }
      return { status: 0, signal: null, stdout: Buffer.from('first-gzip-member\n'), stderr: Buffer.alloc(0) };
    }
    if (base === 'bsdunzip') {
      if (args[0] === '-P') {
        if (args[1] === 'wrong-password') return { status: 1, signal: null, stdout: '', stderr: 'incorrect password' };
        return { status: 0, signal: null, stdout: 'decrypted-by-bsdunzip\n', stderr: '' };
      }
      if (args[0] === '-l' || args[0] === '-v') return { status: 0, signal: null, stdout: '  26  streamed/one.txt\n', stderr: '' };
      if (args[0] === '-Z1') return { status: 0, signal: null, stdout: 'streamed/one.txt\nstreamed/two.txt\n', stderr: '' };
      if (args[0] === '-tq') {
        if (args[1].includes('malformed-')) return { status: 1, signal: null, stdout: '', stderr: 'bad zip' };
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
      if (args[0] === '-p' || args[0] === '-C') return { status: 0, signal: null, stdout: 'self-extracting-zip-payload\n', stderr: '' };
      if (args.includes('-d')) {
        if (args.includes('-n')) return { status: 0, signal: null, stdout: '', stderr: '' };
        const dest = args[args.indexOf('-d') + 1];
        if (args.some(a => a.includes('traversal-zip-absolute'))) {
          writeFileSync(join(dest, 'safe-zip-abs.txt'), 'ok\n');
          return { status: 0, signal: null, stdout: '', stderr: '' };
        }
        if (args.some(a => a.includes('traversal-'))) {
          writeFileSync(join(dest, 'safe-zip.txt'), 'ok\n');
          return { status: options.acceptUnzipTraversal && !isRef ? 0 : 1, signal: null, stdout: '', stderr: 'skipped ..' };
        }
        if (args.includes('-j')) {
          writeFileSync(join(dest, 'hello.txt'), 'self-extracting-zip-payload\n');
        } else {
          mkdirSync(join(dest, 'streamed'), { recursive: true });
          writeFileSync(join(dest, 'streamed', 'one.txt'), 'data-descriptor-entry-one\n');
        }
        return { status: 0, signal: null, stdout: '', stderr: '' };
      }
    }
    return { status: 2, signal: null, stdout: '', stderr: `unexpected command ${command} ${args.join(' ')}` };
  };
}

it('loads examples/libarchive/migration.config.json cleanly with strict safe Rust, gemini-4-neon-high, ample timeouts, and repair budgets', () => {
  const spec = load(join(exampleDir, 'migration.config.json'));
  expect(spec.name).toBe('libarchive-rs');
  expect(spec.source.languages).toEqual(['c']);
  expect(spec.source.include).toContain('libarchive_fe/**');
  expect(spec.source.exclude).not.toContain('**/build');
  expect(spec.source.exclude).not.toContain('**/build/**');
  const assetPaths = new Set(spec.source.assets.map(a => a.path));
  for (const ep of spec.source.entryPoints) expect(assetPaths.has(ep)).toBe(false);
  expect(assetPaths.has('libarchive/test/list.h')).toBe(false);
  const lintCmd = spec.target.commands.lint;
  expect(lintCmd && typeof lintCmd === 'object' ? lintCmd.workspace : '').toContain('-F unsafe_code');
  expect(lintCmd && typeof lintCmd === 'object' ? lintCmd.unit : '').toContain('-F unsafe_code');
  expect(spec.guidance.join('\n')).toContain('#![forbid(unsafe_code)]');
  expect(spec.guidance.join('\n')).toContain('rustix');
  expect(spec.guidance.join('\n')).not.toContain('libarchive-pal');
  for (const dep of ['libc', 'bzip2', 'delharc', 'cab', 'rpm', 'warc', 'iso9660', 'libarchive3-sys', 'unrar_sys', 'tar', 'zip', 'sevenz-rust', 'cpio', 'ar', 'zstd', 'lz4']) {
    expect(spec.policy.prohibitedDependencies).toContain(dep);
  }
  expect(spec.checks.offline).toBe(false);
  expect(spec.checks.timeoutMs).toBeGreaterThanOrEqual(2_400_000);
  expect(spec.target.oracle?.command).toContain('$RAA_ORACLE_ASSETS/oracle.mjs');
  expect(spec.target.oracle?.timeoutMs).toBeGreaterThanOrEqual(3_600_000);
  expect(spec.budgets.maxRepairAttempts).toBeGreaterThanOrEqual(15);
  expect(spec.budgets.maxReviewRounds).toBeGreaterThanOrEqual(5);
  expect(spec.budgets.maxReplans).toBeGreaterThanOrEqual(10);
  expect(spec.agents.timeoutMs).toBeGreaterThanOrEqual(3_600_000);
  expect(spec.agents.inactivityTimeoutMs).toBeGreaterThanOrEqual(900_000);
  expect(spec.agents.progressTimeoutMs).toBeGreaterThanOrEqual(1_800_000);
  expect(spec.agents.transportRetries).toBeGreaterThanOrEqual(5);
  expect(spec.agents.schemaRetries).toBeGreaterThanOrEqual(4);
  for (const role of ['default', 'planner', 'worker', 'reviewer'] as const) {
    expect(spec.agents.models[role]).toEqual({ model: 'gemini-4-neon-high', effort: 'high' });
  }
  expect(() => checkCapabilities(spec)).not.toThrow();
});

it('validates synthetic fixtures, hardened binary validators, and curated upstream .uu selection', async () => {
  const fixtures = buildSyntheticFixtures();
  expect(Object.keys(fixtures).length).toBeGreaterThanOrEqual(45);
  expect(unwrapFilter(fixtures['filter-lzop-stored.tar.lzo'], 'lzop').validated).toBe(true);
  expect(fixtures['filter-lrzip-header.lrz'].subarray(0, 4).toString('ascii')).toBe('LRZI');
  expect(fixtures['filter-grzip-header.grz'].subarray(0, 7).toString('ascii')).toBe('GRZipII');
  expect(fixtures['streaming-large-multi-mb.tar.gz'].length).toBeGreaterThan(2048);
  expect(fixtures['extract-normal-rich.tar'].length).toBeGreaterThan(4096);
  expect(fixtures['malformed-zip-bomb-high-ratio.zip'].length).toBeLessThan(16384);
  expect(fixtures['malformed-gzip-bomb-high-ratio.tar.gz'].length).toBeLessThan(16384);
  expect(fixtures['traversal-cpio-symlink.cpio'].length).toBeGreaterThan(100);
  expect(fixtures['traversal-zip-absolute.zip'].length).toBeGreaterThan(100);

  expect(validateTar(fixtures['sample-base.tar'], 'ustar').entries).toBe(3);
  expect(validateTar(fixtures['tar-pax-global.tar'], 'pax', { requirePax: true }).sawGlobalPax).toBe(true);
  expect(validateTar(buildValidV7Tar(), 'v7tar').entries).toBe(1);
  expect(() => validateTar(fixtures['sample-base.tar'], 'v7tar')).toThrow(/all-zero magic/i);
  expect(validateZip(fixtures['zip-zip64.zip'], { requireZip64: true }).zip64).toBe(true);
  expect(validateZip(fixtures['zip-data-descriptor.zip'], { requireDataDescriptor: true }).sawDataDescriptor).toBe(true);
  expect(validateZip(buildAesZip(3), { requireAes: true, expectedAesStrength: 3 }).sawAes).toBe(true);
  expect(validateZip(buildAesZip(1), { requireAes: true, expectedAesStrength: 1 }).sawAes).toBe(true);
  expect(() => validateZip(buildAesZip(1), { requireAes: true, expectedAesStrength: 3 })).toThrow(/AES strength 3/);
  expect(validateZip(buildValidMethodZip(93), { expectedMethod: 93 }).entries).toBe(1);
  expect(() => validateZip(buildValidMethodZip(12), { expectedMethod: 93 })).toThrow(/compression method 93/);
  expect(() => validateZip(Buffer.concat([fixtures['zip-zip64.zip'], Buffer.from('trailing')]))).toThrow(/End of Central Directory/);
  expect(validateCpio(fixtures['cpio-crc-valid.cpio'], 'crc').entries).toBe(2);
  expect(validateCpio(fixtures['cpio-newc-hardlinks.cpio'], 'newc').entries).toBe(2);
  expect(validateArchiveBytes(fixtures['sample-base.tar.gz'], 'ustar', ['gzip'])).toMatchObject({ entries: 3 });
  expect(validateArchiveBytes(fixtures['stacked.tar.gz.uu'], 'ustar', ['gzip', 'uuencode'])).toMatchObject({ entries: 3 });
  expect(validateArchiveBytes(fixtures['stacked.tar.gz.b64'], 'ustar', ['gzip', 'b64encode'])).toMatchObject({ entries: 3 });

  expect(unwrapFilter(buildValidXzStream(), 'xz').validated).toBe(true);
  const badXz = buildValidXzStream();
  badXz[8] ^= 0xff;
  expect(() => unwrapFilter(badXz, 'xz')).toThrow(/XZ stream header CRC32/);
  expect(unwrapFilter(buildValidBzip2Stream(), 'bzip2').validated).toBe(true);
  expect(() => unwrapFilter(Buffer.concat([Buffer.from('BZh9'), Buffer.alloc(16)]), 'bzip2')).toThrow(/bzip2 block/);
  expect(unwrapFilter(buildValidLzipStream(), 'lzip').validated).toBe(true);
  expect(() => unwrapFilter(Buffer.concat([Buffer.from('LZIP\x01'), Buffer.alloc(32)]), 'lzip')).toThrow(/lzip trailer member size/);
  expect(unwrapFilter(buildValidLzopStream(), 'lzop').validated).toBe(true);
  expect(() => unwrapFilter(Buffer.concat([Buffer.from([0x89, 0x4c, 0x5a, 0x4f, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]), 'lzop')).toThrow(/lzop header version/);
  expect(() => unwrapFilter(Buffer.from([0x1f, 0x9d, 0x01]), 'compress')).toThrow(/max bits/);

  const utf8Toc = Buffer.from('<xar><toc><name>日本語.txt</name></toc></xar>', 'utf8');
  const xarHeader = Buffer.alloc(28);
  xarHeader.write('xar!', 0, 'ascii');
  xarHeader.writeUInt16BE(28, 4);
  const xarComp = deflateSync(utf8Toc);
  xarHeader.writeBigUInt64BE(BigInt(xarComp.length), 8);
  xarHeader.writeBigUInt64BE(BigInt(utf8Toc.length), 16);
  expect(validateXar(Buffer.concat([xarHeader, xarComp])).tocLength).toBe(utf8Toc.length);

  const isoBuf = Buffer.alloc(19 * 2048);
  isoBuf[16 * 2048] = 1;
  isoBuf.write('CD001', 16 * 2048 + 1, 'ascii');
  isoBuf[17 * 2048] = 2;
  isoBuf.write('CD001', 17 * 2048 + 1, 'ascii');
  isoBuf[18 * 2048] = 255;
  isoBuf.write('CD001', 18 * 2048 + 1, 'ascii');
  expect(() => validateIso9660(isoBuf, { requireJoliet: true })).toThrow(/Joliet/);
  isoBuf.write('%/E', 17 * 2048 + 88, 'ascii');
  expect(validateIso9660(isoBuf, { requireJoliet: true }).sawJoliet).toBe(true);

  const bad7z = Buffer.alloc(34);
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]).copy(bad7z, 0);
  bad7z.writeBigUInt64LE(0n, 12);
  bad7z.writeBigUInt64LE(2n, 20);
  bad7z.writeUInt32LE(0xdeadbeef, 28);
  bad7z.writeUInt32LE(crc32(bad7z.subarray(12, 32)), 8);
  expect(() => validate7zip(bad7z)).toThrow(/NextHeader CRC/);

  const raw = Buffer.from('libarchive uuencode test payload 0123456789\0\xff\n', 'latin1');
  expect(decodeUuencode(encodeUuencode('test.bin', raw).toString('utf8'))).toEqual(raw);
  expect(deflateRawSync(Buffer.from('ok')).length).toBeGreaterThan(0);

  const fakeSrc = await makeTempDir('libarchive-uu-curated-');
  const testDir = join(fakeSrc, 'libarchive', 'test');
  await mkdir(testDir, { recursive: true });
  const encoded = encodeUuencode('sample.bin', Buffer.from('data')).toString('utf8');
  for (let i = 0; i < 12; i += 1) {
    await writeFile(join(testDir, `test_read_format_rar_${String(i).padStart(2, '0')}.rar.uu`), encoded);
  }
  const curatedPick = CURATED_UPSTREAM_UU_FIXTURES[0];
  await writeFile(join(testDir, curatedPick), encoded);
  await writeFile(join(testDir, 'test_read_format_cab_basic.cab.uu'), encoded);
  const collected = await collectUpstreamUuFixtures(fakeSrc);
  const names = Object.keys(collected);
  expect(names[0]).toBe(`upstream/${curatedPick.slice(0, -3)}`);
  expect(names).toContain('upstream/test_read_format_cab_basic.cab');

  await writeFile(join(testDir, 'test_read_format_cab_corrupt.cab.uu'), 'not-valid-uuencode\n');
  await expect(collectUpstreamUuFixtures(fakeSrc)).rejects.toThrow(SetupError);
});

it('enforces reference identity/capabilities and caches compiled C reference binaries across runs', async () => {
  const okDetails = 'libarchive 3.8.12 zlib/1.3.1 liblzma/5.6.2 bz2lib/1.0.8 liblz4/1.10.0 libzstd/1.5.6';
  const noopGit: ExecFn = () => ({ status: 1, signal: null, stdout: '', stderr: '' });
  expect(() => verifyReferenceIdentity({ version: 'libarchive 3.8.12', details: okDetails }, null, noopGit)).not.toThrow();
  expect(() => verifyReferenceIdentity({ version: 'libarchive 3.8.12', details: null }, null, noopGit)).toThrow(/did not report version details/i);
  expect(() => verifyReferenceIdentity({ version: 'libarchive 3.8.6', details: okDetails }, null, noopGit)).toThrow(/version mismatch/i);
  expect(() => verifyReferenceIdentity({ version: 'libarchive 3.8.12', details: 'libarchive 3.8.12 zlib/1.3.1' }, null, noopGit)).toThrow(/missing required native libraries/i);
  const wrongCommitGit: ExecFn = () => ({ status: 0, signal: null, stdout: 'deadbeef\n', stderr: '' });
  expect(() => verifyReferenceIdentity({ version: 'libarchive 3.8.12', details: okDetails }, '/fake/src', wrongCommitGit)).toThrow(/commit mismatch/i);

  const root = await makeTempDir('libarchive-ref-cache-');
  const fakeSource = join(root, 'source');
  const cacheDir = join(root, 'cache');
  await mkdir(fakeSource, { recursive: true });
  let cmakeCalls = 0;
  const fakeCmake: ExecFn = (_cmd, args) => {
    cmakeCalls += 1;
    if (args[0] === '--build') {
      const buildDir = args[1];
      mkdirSync(buildDir, { recursive: true });
      for (const name of ['bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip', 'libarchive-probe']) {
        const file = join(buildDir, name);
        writeFileSync(file, '#!/bin/sh\nexit 0\n');
        chmodSync(file, 0o755);
      }
    }
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  const first = await buildReferenceBinaries(fakeSource, fakeCmake, { cacheDir });
  expect(first.cached).toBe(false);
  expect(cmakeCalls).toBe(2);
  const second = await buildReferenceBinaries(fakeSource, fakeCmake, { cacheDir });
  expect(second.cached).toBe(true);
  expect(cmakeCalls).toBe(2);
  expect(second.binaries).toEqual(first.binaries);
});

it('captures deterministic baseline, verifies all scenarios, supports RAA_ORACLE_FILTER, and catches regressions', async () => {
  const root = await makeTempDir('libarchive-oracle-test-');
  const refDir = join(root, 'ref-bins');
  const candDir = join(root, 'cand-bins');
  const targetDir = join(root, 'target');
  const baselineDir = join(root, 'baseline');
  await createFakeCargoWorkspace(targetDir);
  const refBins = await createExecutableStubs(refDir);
  const candBins = await createExecutableStubs(candDir);

  const exec = makeFakeExec();
  const captured = await capture({ baseline: baselineDir, 'reference-dir': refDir, 'skip-upstream-uu': true }, { exec });
  expect(captured).toContain(`${SCENARIO_CATALOG.length} deterministic libarchive oracle cases`);
  expect(captured).toContain(`${COVERAGE_CATEGORIES.length} categories`);

  const manifest = await loadManifest(baselineDir);
  expect(manifest.coverage.every(item => item.implemented)).toBe(true);

  const verified = await verify(
    { target: targetDir, baseline: baselineDir },
    { exec, candidateBinaries: candBins },
  );
  expect(verified.split('\n')).toHaveLength(SCENARIO_CATALOG.length);

  const filtered = await verify(
    { target: targetDir, baseline: baselineDir },
    { exec, candidateBinaries: candBins, env: { RAA_ORACLE_FILTER: 'format-tar' } },
  );
  expect(filtered).toContain('tar-pax-full: verified');
  expect(filtered.split('\n').length).toBeLessThan(SCENARIO_CATALOG.length);

  const unitResult = await runUnit(
    { unit: 'format-tar', target: targetDir, baseline: baselineDir },
    { exec, candidateBinaries: candBins },
  );
  expect(unitResult).toContain('tar-pax-full: verified');

  for (const diffCase of ['interop-bidirectional-and-determinism', 'bsdtar-cli-full-workflow', 'bsdcpio-cli-full-workflow', 'bsdunzip-cli-full-workflow']) {
    const diffResult = await differential(
      { target: targetDir, baseline: baselineDir, case: diffCase },
      { exec, candidateBinaries: candBins, referenceBinaries: refBins },
    );
    expect(diffResult).toContain(`${diffCase}: differential ok`);
  }

  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'tar-pax-full' }, { exec: makeFakeExec({ mutateWarning: true }), candidateBinaries: candBins }),
  ).rejects.toThrow(/warning_count/);

  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'bsdtar-cli-full-workflow' }, { exec: makeFakeExec({ ignoreModeFlag: true }), candidateBinaries: candBins }),
  ).rejects.toThrow(/--mode a\+rX,go-w failed/);

  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'streaming-large-and-bomb-bounds' }, { exec: makeFakeExec({ acceptZipBomb: true }), candidateBinaries: candBins }),
  ).rejects.toThrow(/decompression bomb malformed-zip-bomb-high-ratio\.zip exceeded maxExpandBytes/);

  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'streaming-large-and-bomb-bounds' }, { exec: makeFakeExec({ acceptGzipBomb: true }), candidateBinaries: candBins }),
  ).rejects.toThrow(/decompression bomb malformed-gzip-bomb-high-ratio\.tar\.gz exceeded maxExpandBytes/);

  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'bsdunzip-cli-full-workflow' }, { exec: makeFakeExec({ acceptUnzipTraversal: true }), candidateBinaries: candBins }),
  ).rejects.toThrow(/bsdunzip failed zip-slip check/);

  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'security-path-traversal-hardening' }, { exec: makeFakeExec({ acceptDynamicAbsTraversal: true }), candidateBinaries: candBins }),
  ).rejects.toThrow(/Expected security rejection on dynamic-abs-/);

  for (const [diffCase, matchPath] of [
    ['bsdtar-cli-full-workflow', 'mode.tar'],
    ['bsdtar-cli-full-workflow', 'auto.tar.zst'],
    ['bsdtar-cli-full-workflow', 'append.tar'],
    ['bsdcpio-cli-full-workflow', 'out.odc.gz'],
    ['bsdunzip-cli-full-workflow', 'enc.zip'],
  ] as const) {
    await expect(
      differential(
        { target: targetDir, baseline: baselineDir, case: diffCase },
        { exec: makeFakeExec({ failRefReadMatching: matchPath }), candidateBinaries: candBins, referenceBinaries: refBins },
      ),
    ).rejects.toBeInstanceOf(Mismatch);
  }

  await expect(
    differential(
      { target: targetDir, baseline: baselineDir, case: 'tar-pax-full' },
      { exec: makeFakeExec({ failCandReadRef: true }), candidateBinaries: candBins, referenceBinaries: refBins },
    ),
  ).rejects.toThrow(/Rust reader rejected C-written/);

  const noopExec = makeFakeExec({ noopExitZero: true });
  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'tar-pax-full' }, { exec: noopExec, candidateBinaries: candBins }),
  ).rejects.toBeInstanceOf(Mismatch);
  await expect(
    verify({ target: targetDir, baseline: baselineDir, case: 'bsdtar-cli-full-workflow' }, { exec: noopExec, candidateBinaries: candBins }),
  ).rejects.toBeInstanceOf(Mismatch);

  const mutatedExec = makeFakeExec({ mutateInspect: true });
  let mismatchError: unknown = null;
  try {
    await verify(
      { target: targetDir, baseline: baselineDir, case: 'tar-pax-full' },
      { exec: mutatedExec, candidateBinaries: candBins },
    );
  } catch (error) {
    mismatchError = error;
  }
  expect(mismatchError).toBeInstanceOf(Mismatch);
  const envelope = await formatMismatchEnvelope(targetDir, mismatchError as Mismatch);
  expect(envelope.startsWith('RAA_ORACLE_FINDINGS_V1 ')).toBe(true);
  const parsed = JSON.parse(envelope.slice('RAA_ORACLE_FINDINGS_V1 '.length)) as {
    findings: { id: string; repairPaths: string[] }[];
  };
  expect(parsed.findings).toHaveLength(1);
  expect(parsed.findings[0].id).toBe('oracle-mismatch.tar-pax-full.parity');
  expect(parsed.findings[0].repairPaths).toEqual(['Cargo.toml', 'Cargo.lock', 'crates/libarchive-cli', 'crates/libarchive-cli/Cargo.toml']);

  const interopFailExec = makeFakeExec({ failRefRead: true });
  await expect(
    differential(
      { target: targetDir, baseline: baselineDir, case: 'interop-bidirectional-and-determinism' },
      { exec: interopFailExec, candidateBinaries: candBins, referenceBinaries: refBins },
    ),
  ).rejects.toBeInstanceOf(Mismatch);

  const crashExec = makeFakeExec({ crashOn: 'malformed-cve-2026-15028-sun.tar' });
  await expect(
    verify(
      { target: targetDir, baseline: baselineDir, case: 'security-cve-and-malformed-regressions' },
      { exec: crashExec, candidateBinaries: candBins },
    ),
  ).rejects.toThrow(/terminated by signal SIGSEGV/);

  await expect(
    runUnit({ unit: 'nonexistent-unit', target: targetDir, baseline: baselineDir }, { exec, candidateBinaries: candBins }),
  ).rejects.toBeInstanceOf(SetupError);

  await expect(
    verify({ target: join(root, 'missing-target'), baseline: baselineDir }, { exec }),
  ).rejects.toBeInstanceOf(SetupError);

  expect(() => validateManifest({ version: 1, kind: 'wrong' })).toThrow(SetupError);
});

it('mutates Rust binary entrypoints cleanly without lint suppressions and fails with exit 2 when none exist', async () => {
  const root = await makeTempDir('libarchive-mutate-test-');
  await createFakeCargoWorkspace(root);
  const count = await mutateTarget(root);
  expect(count).toBe(1);
  const mutated = await readFile(join(root, 'crates', 'libarchive-cli', 'src', 'main.rs'), 'utf8');
  expect(mutated).toContain('std::process::exit(0);');
  expect(mutated).not.toContain('#![allow(');
  expect(mutateSource('fn helper() {}\n')).toBeNull();

  const empty = await makeTempDir('libarchive-mutate-empty-');
  await writeFile(join(empty, 'Cargo.toml'), '[package]\nname = "lib"\nversion = "0.1.0"\nedition = "2021"\n');
  await expect(mutateTarget(empty)).rejects.toThrow(/no Rust binary entrypoint/);
});

it('audits candidate workspace for #![forbid(unsafe_code)], zero unsafe/FFI, no shell-outs, and no transitive prohibited crates', async () => {
  const clean = await makeTempDir('libarchive-audit-clean-');
  await createFakeCargoWorkspace(clean);
  await mkdir(join(clean, 'crates', 'libarchive-cli', 'tests'), { recursive: true });
  await writeFile(
    join(clean, 'crates', 'libarchive-cli', 'tests', 'cli.rs'),
    'use std::process::Command;\nfn check() { let _ = Command::new(env!("CARGO_BIN_EXE_bsdtar")); let _ = "unsafe extern"; }\n',
  );
  const summary = await auditCandidateWorkspace(clean);
  expect(summary.crateRoots).toBe(1);
  expect(summary.rustFiles).toBe(2);

  const noForbid = await makeTempDir('libarchive-audit-noforbid-');
  await createFakeCargoWorkspace(noForbid);
  await writeFile(join(noForbid, 'crates', 'libarchive-cli', 'src', 'main.rs'), 'fn main() {}\n');
  await expect(auditCandidateWorkspace(noForbid)).rejects.toThrow(/missing #!\[forbid\(unsafe_code\)\]/);

  const hasUnsafe = await makeTempDir('libarchive-audit-unsafe-');
  await createFakeCargoWorkspace(hasUnsafe);
  await writeFile(
    join(hasUnsafe, 'crates', 'libarchive-cli', 'src', 'helper.rs'),
    'pub fn bad() { unsafe { std::hint::unreachable_unchecked(); } }\n',
  );
  await expect(auditCandidateWorkspace(hasUnsafe)).rejects.toThrow(/forbidden unsafe code/);

  const hasFfi = await makeTempDir('libarchive-audit-ffi-');
  await createFakeCargoWorkspace(hasFfi);
  await writeFile(
    join(hasFfi, 'crates', 'libarchive-cli', 'src', 'ffi.rs'),
    'extern "C" { fn abort(); }\n',
  );
  await expect(auditCandidateWorkspace(hasFfi)).rejects.toThrow(/forbidden extern FFI/);

  const hasShellout = await makeTempDir('libarchive-audit-shellout-');
  await createFakeCargoWorkspace(hasShellout);
  await writeFile(
    join(hasShellout, 'crates', 'libarchive-cli', 'src', 'cheat.rs'),
    'use std::process::Command;\npub fn run() { let _ = Command::new("/usr/bin/bsdtar").status(); }\n',
  );
  await expect(auditCandidateWorkspace(hasShellout)).rejects.toThrow(/shells out to forbidden external binary/);

  const hasProhibitedLock = await makeTempDir('libarchive-audit-lock-');
  await createFakeCargoWorkspace(hasProhibitedLock);
  await writeFile(
    join(hasProhibitedLock, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n\n[[package]]\nname = "libz-sys"\nversion = "1.1.0"\n',
  );
  await expect(auditCandidateWorkspace(hasProhibitedLock)).rejects.toThrow(/Cargo\.lock contains prohibited crate libz-sys/);
});
