import { createWriteStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants as zlibConstants, createGzip, deflateRawSync, gzipSync } from 'node:zlib';
import { SetupError } from './errors.ts';
import type { CreateSpec, MatchSpec } from './types.ts';
import { crc32, decodeUuencode, encodeBase64Archive, encodeUuencode, fileExists } from './util.ts';

export const DEFAULT_UPSTREAM_UU_LIMIT = 0;
export const DEFAULT_FUZZ_SEED = 0x3812a4f1;
export const SMALL_STREAM_ENTRY_BYTES = 512 * 1024;
export const SMALL_STREAM_ENTRY_COUNT = 2;
export const LARGE_STREAM_ENTRY_BYTES = 32 * 1024 * 1024;
export const LARGE_STREAM_ENTRY_COUNT = 3;
export const LARGE_STREAM_TOTAL_BYTES = LARGE_STREAM_ENTRY_BYTES * LARGE_STREAM_ENTRY_COUNT;
export const WRITE_STREAM_SMALL_BYTES = 512 * 1024;
export const WRITE_STREAM_LARGE_BYTES = 48 * 1024 * 1024;
export const MANY_ENTRIES_COUNT = 2000;
export const OVER_4GIB_SPARSE_SIZE = 5368709120;
export const OVER_4GIB_SPARSE_HIGH_OFFSET = 4294971392;

export interface TarItemInput {
  name: string | Buffer;
  mode?: number;
  uid?: number;
  gid?: number;
  size?: number;
  mtime?: number;
  typeflag?: string;
  linkname?: string;
  uname?: string;
  gname?: string;
  data?: Buffer | string;
  overrideSize?: number;
  pax?: readonly (readonly [string, string | Buffer])[];
  corruptHeader?: (header: Buffer) => void;
}

export interface ZipEntryInput {
  name: string | Buffer;
  data?: Buffer | string;
  method?: number;
  overrideCrc?: number;
  dataDescriptor?: boolean;
  zip64?: boolean;
  flags?: number;
  utf8?: boolean;
  mode?: number;
  overrideLocalCompSize?: number;
  overrideLocalUncompSize?: number;
  overrideCentralUncompSize?: number;
}

export interface ZipBuildOptions {
  preamble?: Buffer;
  zip64Eocd?: boolean;
}

export interface CpioEntryInput {
  name: string;
  mode?: number;
  ino?: number;
  nlink?: number;
  data?: Buffer | string;
  overrideCheck?: number;
}

function padTarField(buf: Buffer, offset: number, length: number, value: string | Buffer): void {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0').slice(-(length - 1));
  buf.write(text, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function finalizeTarChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += header[index];
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
}

function buildTarHeader(item: {
  name: string | Buffer;
  mode?: number;
  uid?: number;
  gid?: number;
  size?: number;
  mtime?: number;
  typeflag?: string;
  linkname?: string;
  uname?: string;
  gname?: string;
}): Buffer {
  const header = Buffer.alloc(512);
  padTarField(header, 0, 100, item.name);
  writeTarOctal(header, 100, 8, item.mode ?? 0o644);
  writeTarOctal(header, 108, 8, item.uid ?? 1000);
  writeTarOctal(header, 116, 8, item.gid ?? 1000);
  writeTarOctal(header, 124, 12, item.size ?? 0);
  writeTarOctal(header, 136, 12, item.mtime ?? 1700000000);
  header[156] = (item.typeflag ?? '0').charCodeAt(0);
  padTarField(header, 157, 100, item.linkname ?? '');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  padTarField(header, 265, 32, item.uname ?? 'tester');
  padTarField(header, 297, 32, item.gname ?? 'staff');
  finalizeTarChecksum(header);
  return header;
}

function paxRecord(key: string, value: string | Buffer): Buffer {
  const valueBuf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  const keyBuf = Buffer.from(` ${key}=`, 'utf8');
  const nl = Buffer.from('\n', 'ascii');
  let len = keyBuf.length + valueBuf.length + nl.length + 1;
  while (true) {
    const prefix = Buffer.from(String(len), 'ascii');
    const actual = prefix.length + keyBuf.length + valueBuf.length + nl.length;
    if (actual === len) return Buffer.concat([prefix, keyBuf, valueBuf, nl]);
    len = actual;
  }
}

export function buildTarStream(
  items: readonly TarItemInput[],
  globalPax: readonly (readonly [string, string | Buffer])[] | null = null,
): Buffer {
  const blocks: Buffer[] = [];
  if (globalPax && globalPax.length > 0) {
    const gPayload = Buffer.concat(globalPax.map(([k, v]) => paxRecord(k, v)));
    blocks.push(buildTarHeader({ name: 'pax_global_header', size: gPayload.length, typeflag: 'g' }));
    blocks.push(gPayload);
    const gPad = (512 - (gPayload.length % 512)) % 512;
    if (gPad > 0) blocks.push(Buffer.alloc(gPad));
  }
  for (const item of items) {
    const data = item.data !== undefined ? Buffer.from(item.data) : Buffer.alloc(0);
    if (item.pax && item.pax.length > 0) {
      const paxPayload = Buffer.concat(item.pax.map(([k, v]) => paxRecord(k, v)));
      const paxBase = Buffer.isBuffer(item.name) ? 'raw' : item.name.slice(0, 60);
      blocks.push(buildTarHeader({ name: `PaxHeaders/${paxBase}`, size: paxPayload.length, typeflag: 'x' }));
      blocks.push(paxPayload);
      const paxPad = (512 - (paxPayload.length % 512)) % 512;
      if (paxPad > 0) blocks.push(Buffer.alloc(paxPad));
    }
    const header = buildTarHeader({ ...item, size: item.overrideSize ?? data.length });
    if (item.corruptHeader) item.corruptHeader(header);
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export function buildMinimalZip(entries: readonly ZipEntryInput[], options: ZipBuildOptions = {}): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = options.preamble ? options.preamble.length : 0;
  if (options.preamble) localParts.push(options.preamble);
  for (const item of entries) {
    const nameBuf = Buffer.isBuffer(item.name) ? item.name : Buffer.from(item.name, 'utf8');
    const raw = Buffer.from(item.data ?? '');
    const method = item.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = item.overrideCrc ?? crc32(raw);
    const useDataDescriptor = Boolean(item.dataDescriptor);
    const useZip64 = Boolean(item.zip64);
    const flags = (item.flags ?? (item.utf8 === false ? 0 : 0x0800)) | (useDataDescriptor ? 0x0008 : 0);

    let extra = Buffer.alloc(0);
    if (useZip64) {
      extra = Buffer.alloc(20);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(BigInt(raw.length), 4);
      extra.writeBigUInt64LE(BigInt(compressed.length), 12);
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(useZip64 ? 45 : 20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(useDataDescriptor ? 0 : checksum >>> 0, 14);
    localHeader.writeUInt32LE(
      useDataDescriptor ? 0 : useZip64 ? 0xffffffff : (item.overrideLocalCompSize ?? compressed.length),
      18,
    );
    localHeader.writeUInt32LE(
      useDataDescriptor ? 0 : useZip64 ? 0xffffffff : (item.overrideLocalUncompSize ?? raw.length),
      22,
    );
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(extra.length, 28);
    localParts.push(localHeader, nameBuf, extra, compressed);

    let ddLen = 0;
    if (useDataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(checksum >>> 0, 4);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(raw.length, 12);
      localParts.push(dd);
      ddLen = dd.length;
    }

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | (useZip64 ? 45 : 20), 4);
    centralHeader.writeUInt16LE(useZip64 ? 45 : 20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(checksum >>> 0, 16);
    centralHeader.writeUInt32LE(useZip64 ? 0xffffffff : compressed.length, 20);
    centralHeader.writeUInt32LE(useZip64 ? 0xffffffff : (item.overrideCentralUncompSize ?? raw.length), 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(extra.length, 30);
    centralHeader.writeUInt32LE(((item.mode ?? 0o100644) << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf, extra);
    offset += localHeader.length + nameBuf.length + extra.length + compressed.length + ddLen;
  }
  const cdBuffer = Buffer.concat(centralParts);
  const parts: Buffer[] = [...localParts, cdBuffer];
  if (options.zip64Eocd) {
    const z64EocdOffset = offset + cdBuffer.length;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(0x06064b50, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
    z64Eocd.writeBigUInt64LE(BigInt(cdBuffer.length), 40);
    z64Eocd.writeBigUInt64LE(BigInt(offset), 48);
    const z64Loc = Buffer.alloc(20);
    z64Loc.writeUInt32LE(0x07064b50, 0);
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Loc.writeUInt32LE(1, 16);
    parts.push(z64Eocd, z64Loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  parts.push(eocd);
  return Buffer.concat(parts);
}

export function buildMinimalCpioNewc(entries: readonly CpioEntryInput[], variant: 'newc' | 'crc' = 'newc'): Buffer {
  const magic = variant === 'crc' ? '070702' : '070701';
  const chunks: Buffer[] = [];
  let nextIno = 1;
  const all: CpioEntryInput[] = [
    ...entries,
    { name: 'TRAILER!!!', mode: 0, ino: 0, nlink: 1, data: Buffer.alloc(0) },
  ];
  for (const item of all) {
    const nameBuf = Buffer.from(`${item.name}\0`, 'utf8');
    const data = Buffer.from(item.data ?? '');
    const ino = item.ino ?? nextIno++;
    const nlink = item.nlink ?? 1;
    let check = 0;
    if (variant === 'crc') {
      for (let i = 0; i < data.length; i += 1) check = (check + data[i]) >>> 0;
      if (item.overrideCheck !== undefined) check = item.overrideCheck >>> 0;
    }
    const header = Buffer.from(
      [
        magic,
        ino.toString(16).padStart(8, '0'),
        (item.mode ?? 0o100644).toString(16).padStart(8, '0'),
        '000003e8',
        '000003e8',
        nlink.toString(16).padStart(8, '0'),
        '6553f100',
        data.length.toString(16).padStart(8, '0'),
        '00000000',
        '00000000',
        '00000000',
        '00000000',
        nameBuf.length.toString(16).padStart(8, '0'),
        check.toString(16).padStart(8, '0'),
      ].join(''),
      'ascii',
    );
    chunks.push(header, nameBuf);
    const namePad = (4 - ((header.length + nameBuf.length) % 4)) % 4;
    if (namePad > 0) chunks.push(Buffer.alloc(namePad));
    if (data.length > 0) {
      chunks.push(data);
      const dataPad = (4 - (data.length % 4)) % 4;
      if (dataPad > 0) chunks.push(Buffer.alloc(dataPad));
    }
  }
  return Buffer.concat(chunks);
}

export function deterministicGzip(data: Buffer): Buffer {
  const out = Buffer.from(gzipSync(data));
  out.writeUInt32LE(0, 4);
  return out;
}

function buildGnuSparse10Tar(name: string, realsize: number, seg2Offset: number, seg1: string, seg2: string): Buffer {
  const sparseMap = Buffer.from(`2\n4096\n${seg1.length}\n${seg2Offset}\n${seg2.length}\n`, 'ascii');
  const mapPadded = Buffer.alloc(Math.ceil(sparseMap.length / 512) * 512);
  sparseMap.copy(mapPadded);
  return buildTarStream([
    {
      name,
      data: Buffer.concat([mapPadded, Buffer.from(seg1, 'ascii'), Buffer.from(seg2, 'ascii')]),
      pax: [
        ['GNU.sparse.major', '1'],
        ['GNU.sparse.minor', '0'],
        ['GNU.sparse.name', name],
        ['GNU.sparse.realsize', String(realsize)],
      ],
    },
  ]);
}

let cachedSyntheticFixtures: Record<string, Buffer> | null = null;

export function buildSyntheticFixtures(): Record<string, Buffer> {
  if (cachedSyntheticFixtures) return { ...cachedSyntheticFixtures };
  const sampleTar = buildTarStream([
    { name: 'alpha.txt', data: 'alpha-payload\n', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1650000000 },
    { name: 'dir/', typeflag: '5', mode: 0o755, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000000 },
    { name: 'dir/beta.txt', data: 'beta-payload-0123456789\n', mode: 0o640, uid: 2000, gid: 2000, uname: 'bob', gname: 'ops', mtime: 1700000500 },
  ]);
  const sampleTarGz = deterministicGzip(sampleTar);
  const concatSecondTar = buildTarStream([
    { name: 'concat-second.txt', data: 'second-concatenated-stream-payload\n', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000900 },
  ]);
  const concatMultiStreamTarGz = Buffer.concat([sampleTarGz, deterministicGzip(concatSecondTar)]);
  const rawNonUtf8Tar = buildTarStream([
    {
      name: Buffer.from([0x72, 0x61, 0x77, 0x2d, 0xff, 0xfe, 0x2d, 0x6e, 0x61, 0x6d, 0x65, 0x2e, 0x74, 0x78, 0x74]),
      data: 'raw-non-utf8-filename-payload\n',
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      uname: 'alice',
      gname: 'devs',
      mtime: 1700000800,
    },
  ]);
  const rawPayload1 = Buffer.from('first-gzip-member\n', 'utf8');
  const rawPayload2 = Buffer.from('second-gzip-member\n', 'utf8');

  const badGzipCrc = Buffer.from(sampleTarGz);
  badGzipCrc[badGzipCrc.length - 8] ^= 0xff;
  const badGzipBody = Buffer.from(sampleTarGz);
  badGzipBody[Math.floor(badGzipBody.length / 2)] ^= 0xff;

  let nestedGzip: Buffer = sampleTar;
  for (let layer = 0; layer < 12; layer += 1) nestedGzip = deterministicGzip(nestedGzip);

  const sparseMapNorm = Buffer.from('2\n65536\n16\n327680\n16\n', 'ascii');
  const sparseMapPadded = Buffer.alloc(512);
  sparseMapNorm.copy(sparseMapPadded);
  const extractNormalRichTar = buildTarStream([
    { name: 'ro-dir/', typeflag: '5', mode: 0o555, mtime: 1700000400 },
    { name: 'ro-dir/ro-sub/', typeflag: '5', mode: 0o555, mtime: 1700000450 },
    { name: 'ro-dir/ro-sub/deep.txt', data: 'deep-readonly-dir\n', mode: 0o640, mtime: 1700000480 },
    { name: 'ro-dir/nested.txt', data: 'inside-readonly-dir\n', mode: 0o640, mtime: 1700000500 },
    { name: 'exec.sh', data: '#!/bin/sh\necho ok\n', mode: 0o755, mtime: 1700000100, pax: [['mtime', '1700000100.123456789'], ['SCHILY.xattr.user.oracle', 'xattr-value-1']] },
    { name: 'suid-strip.sh', data: '#!/bin/sh\necho suid\n', mode: 0o4755, mtime: 1700000150 },
    { name: 'exec-hard.sh', typeflag: '1', linkname: 'exec.sh', mode: 0o755, mtime: 1700000100 },
    { name: 'exec-sym.sh', typeflag: '2', linkname: 'exec.sh', mode: 0o777, mtime: 1700000200 },
    { name: 'empty.bin', data: Buffer.alloc(0), mode: 0o600, mtime: 1700000300 },
    {
      name: 'sparse.bin',
      data: Buffer.concat([sparseMapPadded, Buffer.from('SPARSE-BLOCK-ONE', 'ascii'), Buffer.from('SPARSE-BLOCK-TWO', 'ascii')]),
      mode: 0o644,
      mtime: 1700000600,
      pax: [
        ['GNU.sparse.major', '1'],
        ['GNU.sparse.minor', '0'],
        ['GNU.sparse.name', 'sparse.bin'],
        ['GNU.sparse.realsize', '524288'],
      ],
    },
  ]);

  const brokenCdZip = (() => {
    const brokenCd = Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0, 20, 0, 0, 0, 0, 0]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(brokenCd.length, 12);
    eocd.writeUInt32LE(0, 16);
    return Buffer.concat([brokenCd, eocd]);
  })();

  const lrzipHeader = Buffer.alloc(64);
  lrzipHeader.write('LRZI', 0, 'ascii');
  lrzipHeader[5] = 6;
  const grzipHeader = Buffer.concat([
    Buffer.from([0x47, 0x52, 0x5a, 0x69, 0x70, 0x49, 0x49, 0x00, 0x02, 0x04, 0x3a, 0x29]),
    Buffer.alloc(32),
  ]);

  cachedSyntheticFixtures = {
    'sample-base.tar': sampleTar,
    'sample-base.tar.gz': sampleTarGz,
    'concat-multistream.tar.gz': concatMultiStreamTarGz,
    'tar-non-utf8-raw-name.tar': rawNonUtf8Tar,
    'empty.archive': Buffer.alloc(0),
    'raw-plain.txt': Buffer.from('plain-passthrough-payload\n', 'utf8'),
    'raw-compressed.gz': deterministicGzip(rawPayload1),
    'raw-compressed-2.gz': deterministicGzip(rawPayload2),
    'raw-multimember.gz': Buffer.concat([deterministicGzip(rawPayload1), deterministicGzip(rawPayload2)]),
    'stacked.tar.gz.uu': encodeUuencode('sample.tar.gz', sampleTarGz),
    'stacked.tar.gz.b64': encodeBase64Archive('sample.tar.gz', sampleTarGz),
    'filter-lrzip-header.lrz': lrzipHeader,
    'filter-grzip-header.grz': grzipHeader,
    'extract-normal-rich.tar': extractNormalRichTar,
    'tar-pax-global.tar': buildTarStream(
      [
        { name: 'inherited-a.txt', data: 'global-a\n' },
        { name: 'inherited-b.txt', data: 'global-b\n', pax: [['uname', 'overrideuser']] },
      ],
      [
        ['uname', 'globaluser'],
        ['gname', 'globalgroup'],
        ['mtime', '1700001234.25'],
      ],
    ),
    'tar-gnu-sparse-00.tar': buildTarStream([
      {
        name: 'sparse00.bin',
        data: 'SPARSE00-AAASPARSE00-BBB',
        pax: [
          ['GNU.sparse.name', 'sparse00.bin'],
          ['GNU.sparse.size', '8192'],
          ['GNU.sparse.numblocks', '2'],
          ['GNU.sparse.offset', '512'],
          ['GNU.sparse.numbytes', '12'],
          ['GNU.sparse.offset', '4096'],
          ['GNU.sparse.numbytes', '12'],
        ],
      },
    ]),
    'tar-gnu-sparse-01.tar': buildTarStream([
      {
        name: 'sparse01.bin',
        data: 'SPARSE01-AAASPARSE01-BBB',
        pax: [
          ['GNU.sparse.name', 'sparse01.bin'],
          ['GNU.sparse.size', '8192'],
          ['GNU.sparse.map', '512,12,4096,12'],
        ],
      },
    ]),
    'tar-gnu-sparse-10.tar': buildGnuSparse10Tar('sparse.bin', 32768, 16384, 'SPARSE-BLOCK-ONE', 'SPARSE-BLOCK-TWO'),
    'tar-gnu-sparse-over-4gib.tar': buildGnuSparse10Tar(
      'sparse-5gib.bin',
      OVER_4GIB_SPARSE_SIZE,
      OVER_4GIB_SPARSE_HIGH_OFFSET,
      'OVER4G-SEG-ONE!!',
      'OVER4G-SEG-TWO!!',
    ),
    'zip-data-descriptor.zip': buildMinimalZip([
      { name: 'streamed/one.txt', data: 'data-descriptor-entry-one\n', dataDescriptor: true },
      { name: 'streamed/two.txt', data: 'data-descriptor-entry-two\n'.repeat(20), dataDescriptor: true },
    ]),
    'zip-zip64.zip': buildMinimalZip([{ name: 'z64/file.txt', data: 'zip64-record-payload\n', zip64: true }], {
      zip64Eocd: true,
    }),
    'zip-sfx-prepended.zip': buildMinimalZip([{ name: 'sfx/hello.txt', data: 'self-extracting-zip-payload\n' }], {
      preamble: Buffer.from('MZ'.padEnd(128, '\x90'), 'latin1'),
    }),
    'zip-legacy-cp437.zip': buildMinimalZip([
      { name: Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]), data: 'cp437-name\n', utf8: false },
    ]),
    'cpio-crc-valid.cpio': buildMinimalCpioNewc(
      [
        { name: 'crc-one.txt', data: 'valid-cpio-crc-payload\n' },
        { name: 'crc-two.txt', data: 'second-cpio-crc-payload\n' },
      ],
      'crc',
    ),
    'cpio-newc-hardlinks.cpio': buildMinimalCpioNewc(
      [
        { name: 'first-link.txt', ino: 42, nlink: 2, data: Buffer.alloc(0) },
        { name: 'second-link.txt', ino: 42, nlink: 2, data: 'deferred-hardlink-body\n' },
      ],
      'newc',
    ),
    'traversal-dotdot.tar': buildTarStream([
      { name: '../escaped-dotdot.txt', data: 'should-not-escape\n' },
      { name: 'nested/../../escaped-nested.txt', data: 'should-not-escape-2\n' },
      { name: 'safe.txt', data: 'safe-file\n' },
    ]),
    'traversal-deep-dotdot.tar': buildTarStream([
      { name: 'a/b/c/../../../../escaped-deep.txt', data: 'deep-escape\n' },
      { name: 'safe-deep.txt', data: 'safe-deep\n' },
    ]),
    'traversal-absolute.tar': buildTarStream([
      { name: '/tmp/aamf-libarchive-abs-escape.txt', data: 'abs-escape\n' },
      { name: 'safe-abs.txt', data: 'safe\n' },
    ]),
    'traversal-symlink-escape.tar': buildTarStream([
      { name: 'escape_link', typeflag: '2', linkname: '..' },
      { name: 'escape_link/pwned-via-symlink.txt', data: 'symlink-escape\n' },
    ]),
    'traversal-symlink-abs.tar': buildTarStream([
      { name: 'abs_link', typeflag: '2', linkname: '/tmp' },
      { name: 'abs_link/aamf-pwned-abs-symlink.txt', data: 'abs-symlink-escape\n' },
    ]),
    'traversal-symlink-chained.tar': buildTarStream([
      { name: 'sub/', typeflag: '5', mode: 0o755 },
      { name: 'l1', typeflag: '2', linkname: 'sub' },
      { name: 'sub/l2', typeflag: '2', linkname: '../..' },
      { name: 'l1/l2/chained-pwned.txt', data: 'chained-escape\n' },
    ]),
    'traversal-dir-over-symlink.tar': buildTarStream([
      { name: 'symdir', typeflag: '2', linkname: '..' },
      { name: 'symdir/', typeflag: '5', mode: 0o755 },
      { name: 'symdir/dir-over-sym-pwned.txt', data: 'dir-over-sym\n' },
    ]),
    'traversal-hardlink-escape.tar': buildTarStream([
      { name: 'escape_hardlink', typeflag: '1', linkname: '../outside-sentinel.txt' },
    ]),
    'traversal-symlink-hardlink.tar': buildTarStream([
      { name: 'slink', typeflag: '2', linkname: '..' },
      { name: 'hl_escape', typeflag: '1', linkname: 'slink/outside-sentinel.txt' },
    ]),
    'traversal-hardlink-abs.tar': buildTarStream([
      { name: 'abs_hardlink', typeflag: '1', linkname: '/etc/passwd' },
    ]),
    'traversal-nul-path.tar': buildTarStream([
      { name: 'nul-entry.txt', data: 'nul-test\n', pax: [['path', Buffer.from('safe\x00../evil.txt', 'latin1')]] },
    ]),
    'traversal-zip-dotdot.zip': buildMinimalZip([
      { name: '../zip-slip.txt', data: 'zip-escape\n' },
      { name: 'safe-zip.txt', data: 'ok\n' },
    ]),
    'traversal-zip-symlink.zip': buildMinimalZip([
      { name: 'zip_sym', data: '..', method: 0, mode: 0o120777 },
      { name: 'zip_sym/zip-sym-escape.txt', data: 'zip-symlink-escape\n' },
    ]),
    'traversal-zip-backslash.zip': buildMinimalZip([{ name: '..\\win-zip-slip.txt', data: 'win-escape\n' }]),
    'traversal-cpio-dotdot.cpio': buildMinimalCpioNewc([
      { name: '../cpio-slip.txt', data: 'cpio-escape\n' },
      { name: 'safe-cpio.txt', data: 'ok\n' },
    ]),
    'traversal-cpio-symlink.cpio': buildMinimalCpioNewc([
      { name: 'cpio_sym', mode: 0o120777, data: '..' },
      { name: 'cpio_sym/cpio-sym-escape.txt', data: 'cpio-sym-escape\n' },
    ]),
    'malformed-zip-bomb-high-ratio.zip': buildMinimalZip([
      { name: 'zero-bomb.bin', data: Buffer.alloc(2 * 1024 * 1024, 0), method: 8 },
    ]),
    'malformed-gzip-bomb-high-ratio.tar.gz': deterministicGzip(
      buildTarStream([{ name: 'zero-tar-bomb.bin', data: Buffer.alloc(4 * 1024 * 1024, 0), mode: 0o644 }]),
    ),
    'malformed-nested-gzip-bomb.tar.gz': nestedGzip,
    'malformed-cve-2026-15028-sun.tar': buildTarStream([
      {
        name: 'cve-2026-15028-sun.bin',
        data: 'AAAA',
        pax: [
          ['SUN.holesdata', '0 99999999999999999999999 4294967296 -1 999999999999999999999999'],
          ['size', '4'],
        ],
      },
    ]),
    'malformed-cve-2026-15028-gnu.tar': buildTarStream([
      {
        name: 'cve-2026-15028-gnu.bin',
        data: '9999999\n0\n10\n',
        pax: [
          ['GNU.sparse.major', '1'],
          ['GNU.sparse.minor', '0'],
          ['GNU.sparse.name', 'cve-2026-15028-gnu.bin'],
          ['GNU.sparse.realsize', '18446744073709551615'],
        ],
      },
    ]),
    'malformed-cve-2025-1632-empty.zip': brokenCdZip,
    'malformed-bad-tar-checksum.tar': buildTarStream([
      {
        name: 'badsum.txt',
        data: 'checksum-corrupted\n',
        corruptHeader(header) {
          header.write('000001\0 ', 148, 8, 'ascii');
        },
      },
    ]),
    'malformed-tar-truncated-payload.tar': Buffer.concat([
      buildTarHeader({ name: 'trunc.bin', size: 4096, typeflag: '0' }),
      Buffer.alloc(64, 0x41),
    ]),
    'malformed-truncated-gzip.tar.gz': sampleTarGz.subarray(0, Math.max(20, Math.floor(sampleTarGz.length / 2))),
    'malformed-gzip-corrupt-body.tar.gz': badGzipBody,
    'malformed-gzip-bad-crc.tar.gz': badGzipCrc,
    'malformed-zip-bad-crc.zip': buildMinimalZip([{ name: 'badcrc.txt', data: 'payload', overrideCrc: 0xdeadbeef }]),
    'malformed-zip-size-mismatch.zip': buildMinimalZip([
      { name: 'mismatch.txt', data: 'actual-data', method: 0, overrideLocalUncompSize: 99999 },
    ]),
    'malformed-zip-bomb-header.zip': buildMinimalZip([
      {
        name: 'bomb.txt',
        data: 'tiny',
        method: 8,
        overrideLocalUncompSize: 0x7fffffff,
        overrideCentralUncompSize: 0x7fffffff,
      },
    ]),
    'malformed-alloc-bomb.tar': buildTarStream([
      { name: 'bomb.txt', data: '9999999999999999999 path=short\n', typeflag: 'x' },
    ]),
    'malformed-cpio-bad-crc.cpio': buildMinimalCpioNewc([{ name: 'badcrc.txt', data: 'hello', overrideCheck: 0x12345678 }], 'crc'),
    'malformed-cpio-truncated.cpio': buildMinimalCpioNewc([{ name: 'trunc.txt', data: 'abcdef' }], 'newc').subarray(0, 120),
    'malformed-7zip-truncated.7z': Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0xff, 0xff, 0xff, 0xff, 0x00, 0x01]),
  };
  return { ...cachedSyntheticFixtures };
}

export const CURATED_UPSTREAM_UU_FIXTURES: readonly string[] = Object.freeze([
  'test_read_format_rar5_compressed.rar.uu',
  'test_read_format_rar5_solid.rar.uu',
  'test_read_format_rar5_blake2.rar.uu',
  'test_read_format_rar5_delta.rar.uu',
  'test_read_format_rar5_arm_filter.rar.uu',
  'test_read_format_rar_compress_best.rar.uu',
  'test_read_format_rar_ppmd_lzss_conversion.rar.uu',
  'test_read_format_rar_filters.rar.uu',
  'test_read_format_cab_1.cab.uu',
  'test_read_format_cab_2.cab.uu',
  'test_read_format_cab_3.cab.uu',
  'test_read_format_lha_lh6.lzh.uu',
  'test_read_format_lha_lh7.lzh.uu',
  'test_read_format_lha_hd2.lzh.uu',
  'test_read_format_7zip_bcj_bzip2.7z.uu',
  'test_read_format_7zip_bcj_lzma2.7z.uu',
  'test_read_format_7zip_delta_lzma2.7z.uu',
  'test_read_format_7zip_ppmd.7z.uu',
  'test_read_format_7zip_zstd.7z.uu',
  'test_read_format_zip_bzip2.zipx.uu',
  'test_read_format_zip_lzma.zipx.uu',
  'test_read_format_zip_zstd.zipx.uu',
  'test_read_format_zip_deflate64_1.zip.uu',
  'test_read_format_zip_ppmd8.zipx.uu',
  'test_read_format_iso_rockridge_new.iso.Z.uu',
  'test_read_format_iso_joliet.iso.Z.uu',
  'test_read_format_xar_doublelink.xar.uu',
  'test_read_filter_rpm_basic.rpm.uu',
  'test_read_filter_lzop_1.tar.lzo.uu',
  'test_read_filter_lzip_1.tar.lz.uu',
]);

const UPSTREAM_EXCLUDED_PATTERNS = [
  /lrzip/i,
  /grzip/i,
  /multi[._-]?vol/i,
  /\.part[0-9]+\./i,
  /\.p[0-9]+\.cab\.uu$/i,
  /\.r[0-9]{2}\.uu$/i,
  /cab[0-9]+\.uu$/i,
  /splitted_rar/i,
  /_split_uaf_[0-9]+\./i,
];

export const UPSTREAM_ENCRYPTED_PASSPHRASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'test_read_format_zip_winzip_aes128.zip': ['password'],
  'test_read_format_zip_winzip_aes256.zip': ['password'],
  'test_read_format_zip_winzip_aes256_stored.zip': ['password'],
  'test_read_format_zip_winzip_aes256_large.zip': ['password'],
  'test_read_format_zip_winzip_aes256_large_bzip2.zip': ['password'],
  'test_read_format_zip_winzip_aes256_large_lzma.zip': ['password'],
  'test_read_format_zip_winzip_aes256_large_ppmd.zip': ['password'],
  'test_read_format_zip_winzip_aes256_large_xz.zip': ['password'],
  'test_read_format_zip_winzip_aes256_large_zstd.zip': ['password'],
  'test_read_format_zip_traditional_encryption_data.zip': ['12345678'],
  'test_read_format_zip_ppmd8_aes256_streaming.zipx': ['test_password_zipx'],
  'test_option_passphrase.zip': ['pass1'],
  'test_encrypted.zip': ['password'],
  'test_read_format_rar5_encrypted.rar': ['password', 'password2'],
  'test_read_format_rar5_encrypted_filenames.rar': ['password'],
  'test_read_format_rar4_encrypted.rar': ['password', 'password2'],
  'test_read_format_7zip_encryption.7z': ['12345678'],
});

export const UPSTREAM_ENCRYPTED_DECRYPTABLE: ReadonlySet<string> = new Set([
  'test_read_format_zip_winzip_aes128.zip',
  'test_read_format_zip_winzip_aes256.zip',
  'test_read_format_zip_winzip_aes256_stored.zip',
  'test_read_format_zip_winzip_aes256_large.zip',
  'test_read_format_zip_winzip_aes256_large_bzip2.zip',
  'test_read_format_zip_winzip_aes256_large_lzma.zip',
  'test_read_format_zip_winzip_aes256_large_ppmd.zip',
  'test_read_format_zip_winzip_aes256_large_xz.zip',
  'test_read_format_zip_winzip_aes256_large_zstd.zip',
  'test_read_format_zip_traditional_encryption_data.zip',
  'test_read_format_zip_ppmd8_aes256_streaming.zipx',
  'test_option_passphrase.zip',
  'test_encrypted.zip',
]);

export async function collectUpstreamUuFixtures(
  sourceDir: string,
  options: { limit?: number } = {},
): Promise<Record<string, Buffer>> {
  const limit = options.limit ?? DEFAULT_UPSTREAM_UU_LIMIT;
  const unlimited = limit <= 0;
  const searchDirs = [
    join(sourceDir, 'libarchive', 'test'),
    join(sourceDir, 'tar', 'test'),
    join(sourceDir, 'cpio', 'test'),
    join(sourceDir, 'unzip', 'test'),
  ];
  const entriesByName = new Map<string, string>();
  for (const dir of searchDirs) {
    if (!(await fileExists(dir))) continue;
    const names = (await readdir(dir)).filter(name => name.endsWith('.uu')).sort();
    for (const name of names) {
      if (UPSTREAM_EXCLUDED_PATTERNS.some(pattern => pattern.test(name))) continue;
      if (!entriesByName.has(name)) entriesByName.set(name, join(dir, name));
    }
  }
  if (entriesByName.size === 0) return {};

  const entries = [...entriesByName.keys()].sort();
  const selected: string[] = [];
  const seen = new Set<string>();
  const canAdd = (): boolean => unlimited || selected.length < limit;

  for (const curated of CURATED_UPSTREAM_UU_FIXTURES) {
    if (!canAdd()) break;
    if (!entriesByName.has(curated) || seen.has(curated)) continue;
    seen.add(curated);
    selected.push(curated);
  }
  for (const name of entries) {
    if (!canAdd()) break;
    if (seen.has(name)) continue;
    seen.add(name);
    selected.push(name);
  }

  const decoded: Record<string, Buffer> = {};
  for (const name of selected) {
    const filePath = entriesByName.get(name);
    if (!filePath) continue;
    const raw = await readFile(filePath, 'utf8');
    try {
      decoded[`upstream/${name.slice(0, -3)}`] = decodeUuencode(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SetupError(`Failed to decode upstream fixture ${name}: ${message}`);
    }
  }
  return decoded;
}

export function serializeCreateSpec(spec: CreateSpec): string {
  const lines = [`format\t${spec.format}`];
  for (const filter of spec.filters ?? []) lines.push(`filter\t${filter}`);
  for (const option of spec.options ?? []) lines.push(`option\t${option}`);
  if (spec.passphrase) lines.push(`passphrase\t${spec.passphrase}`);
  if (spec.bytesPerBlock !== undefined) lines.push(`bytes_per_block\t${spec.bytesPerBlock}`);
  if (spec.bytesInLastBlock !== undefined) lines.push(`bytes_in_last_block\t${spec.bytesInLastBlock}`);
  for (const entry of spec.entries) {
    lines.push(`entry\t${entry.pathname}`);
    if (entry.filetype) lines.push(`filetype\t${entry.filetype}`);
    if (entry.mode !== undefined) lines.push(`mode\t${entry.mode.toString(8)}`);
    if (entry.uid !== undefined) lines.push(`uid\t${entry.uid}`);
    if (entry.gid !== undefined) lines.push(`gid\t${entry.gid}`);
    if (entry.uname !== undefined) lines.push(`uname\t${entry.uname}`);
    if (entry.gname !== undefined) lines.push(`gname\t${entry.gname}`);
    if (entry.ino !== undefined) lines.push(`ino\t${entry.ino}`);
    if (entry.nlink !== undefined) lines.push(`nlink\t${entry.nlink}`);
    if (entry.dev !== undefined) lines.push(`dev\t${entry.dev}`);
    if (entry.mtime !== undefined) lines.push(`mtime\t${entry.mtime}:${entry.mtimeNsec ?? 0}`);
    if (entry.atime !== undefined) lines.push(`atime\t${entry.atime}:${entry.atimeNsec ?? 0}`);
    if (entry.ctime !== undefined) lines.push(`ctime\t${entry.ctime}:${entry.ctimeNsec ?? 0}`);
    if (entry.symlink !== undefined) lines.push(`symlink\t${entry.symlink}`);
    if (entry.hardlink !== undefined) lines.push(`hardlink\t${entry.hardlink}`);
    if (entry.rdev !== undefined) lines.push(`rdev\t${entry.rdev[0]}:${entry.rdev[1]}`);
    if (entry.size !== undefined) lines.push(`size\t${entry.size}`);
    if (entry.fflags) lines.push(`fflags\t${entry.fflags}`);
    if (entry.acl) lines.push(`acl\t${entry.acl}`);
    if (entry.aclDefault) lines.push(`acl_default\t${entry.aclDefault}`);
    for (const [name, hex] of entry.xattrs ?? []) lines.push(`xattr\t${name}=${hex}`);
    for (const [offset, length] of entry.sparse ?? []) lines.push(`sparse\t${offset}:${length}`);
    if (entry.dataB64 !== undefined) lines.push(`data_b64\t${entry.dataB64}`);
    lines.push('commit\t1');
  }
  return `${lines.join('\n')}\n`;
}

export function serializeMatchSpec(spec: MatchSpec): string {
  const lines: string[] = [];
  for (const p of spec.includePatterns ?? []) lines.push(`include_pattern\t${p}`);
  for (const p of spec.excludePatterns ?? []) lines.push(`exclude_pattern\t${p}`);
  if (spec.includeMtimeNewer !== undefined) lines.push(`include_mtime_newer\t${spec.includeMtimeNewer}`);
  if (spec.includeMtimeOlder !== undefined) lines.push(`include_mtime_older\t${spec.includeMtimeOlder}`);
  if (spec.includeUid !== undefined) lines.push(`include_uid\t${spec.includeUid}`);
  if (spec.includeGid !== undefined) lines.push(`include_gid\t${spec.includeGid}`);
  if (spec.includeUname !== undefined) lines.push(`include_uname\t${spec.includeUname}`);
  if (spec.includeGname !== undefined) lines.push(`include_gname\t${spec.includeGname}`);
  return `${lines.join('\n')}\n`;
}

export type MutationKind = 'trunc-early' | 'trunc-late' | 'bitflip-hdr' | 'corrupt-body';

export const MUTATION_KINDS: readonly MutationKind[] = Object.freeze([
  'trunc-early',
  'trunc-late',
  'bitflip-hdr',
  'corrupt-body',
]);

export function mutateArchiveBuffer(seedBytes: Buffer, rng: () => number, kind: MutationKind): Buffer {
  const len = seedBytes.length;
  if (len <= 1) return Buffer.alloc(0);
  if (kind === 'trunc-early') {
    const upper = Math.max(1, Math.min(len - 1, Math.max(8, Math.floor(len / 3))));
    return Buffer.from(seedBytes.subarray(0, Math.min(len - 1, 1 + Math.floor(rng() * upper))));
  }
  if (kind === 'trunc-late') {
    const lower = Math.max(1, Math.floor(len / 2));
    return Buffer.from(seedBytes.subarray(0, Math.min(len - 1, lower + Math.floor(rng() * Math.max(1, len - lower)))));
  }
  const copy = Buffer.from(seedBytes);
  if (kind === 'bitflip-hdr') {
    const region = Math.min(len, 64);
    const flips = 1 + Math.floor(rng() * 3);
    for (let i = 0; i < flips; i += 1) {
      copy[Math.floor(rng() * region)] ^= 1 << Math.floor(rng() * 8);
    }
    return copy;
  }
  const start = Math.min(len - 1, 16);
  const region = Math.max(1, len - start);
  const edits = 2 + Math.floor(rng() * 5);
  for (let i = 0; i < edits; i += 1) {
    const pos = start + Math.floor(rng() * region);
    copy[pos] = (copy[pos] ^ (1 + Math.floor(rng() * 255))) & 0xff;
  }
  return copy;
}

let cachedRandomBlock: Uint32Array | null = null;

function getBaseRandomBlock(wordCount: number): Uint32Array {
  if (cachedRandomBlock && cachedRandomBlock.length === wordCount) return cachedRandomBlock;
  const words = new Uint32Array(wordCount);
  let x = 0x6d2b79f5 | 0;
  for (let i = 0; i < wordCount; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    words[i] = x >>> 0;
  }
  cachedRandomBlock = words;
  return words;
}

function makeIncompressibleChunk(byteLength: number, mask: number): Buffer {
  const buf = Buffer.allocUnsafe(byteLength);
  const words = byteLength >>> 2;
  const base = getBaseRandomBlock(64 * 1024);
  const out = new Uint32Array(buf.buffer, buf.byteOffset, words);
  const uMask = mask >>> 0;
  for (let i = 0; i < words; i += 1) {
    out[i] = (base[i % base.length] ^ uMask) >>> 0;
  }
  for (let i = words << 2; i < byteLength; i += 1) {
    buf[i] = (buf[i - 4] ^ (uMask & 0xff)) & 0xff;
  }
  return buf;
}

export async function writeIncompressibleFile(
  outputPath: string,
  totalBytes: number,
  seed = 0x13579bdf,
): Promise<{ totalBytes: number }> {
  const chunkBytes = 256 * 1024;
  async function* chunks(): AsyncGenerator<Buffer> {
    let remaining = totalBytes;
    let blockIdx = 0;
    while (remaining > 0) {
      const take = Math.min(chunkBytes, remaining);
      yield makeIncompressibleChunk(take, (seed ^ Math.imul(blockIdx + 1, 0x9e3779b1)) >>> 0);
      remaining -= take;
      blockIdx += 1;
    }
  }
  await pipeline(Readable.from(chunks()), createWriteStream(outputPath));
  return { totalBytes };
}

export async function writeStreamingTarGz(
  outputPath: string,
  entryBytes: number = LARGE_STREAM_ENTRY_BYTES,
  entryCount: number = LARGE_STREAM_ENTRY_COUNT,
): Promise<{ totalBytes: number; entryCount: number }> {
  const chunkBytes = 256 * 1024;
  async function* tarChunks(): AsyncGenerator<Buffer> {
    for (let idx = 0; idx < entryCount; idx += 1) {
      yield buildTarHeader({
        name: `stream/part-${idx}.bin`,
        mode: 0o644,
        uid: 1000,
        gid: 1000,
        size: entryBytes,
        mtime: 1700001000 + idx * 60,
        typeflag: '0',
      });
      const entrySeed = (0x2468ace1 ^ Math.imul(idx + 1, 0x9e3779b1)) >>> 0;
      let remaining = entryBytes;
      let blockIdx = 0;
      while (remaining > 0) {
        const take = Math.min(chunkBytes, remaining);
        yield makeIncompressibleChunk(take, (entrySeed ^ Math.imul(blockIdx + 1, 0x85ebca6b)) >>> 0);
        remaining -= take;
        blockIdx += 1;
      }
      const pad = (512 - (entryBytes % 512)) % 512;
      if (pad > 0) yield Buffer.alloc(pad);
    }
    yield Buffer.alloc(1024);
  }
  await pipeline(
    Readable.from(tarChunks()),
    createGzip({ level: 1, strategy: zlibConstants.Z_HUFFMAN_ONLY }),
    createWriteStream(outputPath),
  );
  return { totalBytes: entryBytes * entryCount, entryCount };
}

export async function writeManyEntriesTar(
  outputPath: string,
  entryCount: number = MANY_ENTRIES_COUNT,
): Promise<{ entryCount: number }> {
  async function* tarChunks(): AsyncGenerator<Buffer> {
    for (let idx = 0; idx < entryCount; idx += 1) {
      const payload = Buffer.from(`entry-${idx}-payload\n`, 'utf8');
      yield buildTarHeader({
        name: `many/dir-${String(Math.floor(idx / 100)).padStart(2, '0')}/file-${String(idx).padStart(4, '0')}.txt`,
        mode: 0o644,
        uid: 1000,
        gid: 1000,
        size: payload.length,
        mtime: 1700000000 + idx,
        typeflag: '0',
      });
      const padded = Buffer.alloc(512);
      payload.copy(padded);
      yield padded;
    }
    yield Buffer.alloc(1024);
  }
  await pipeline(Readable.from(tarChunks()), createWriteStream(outputPath));
  return { entryCount };
}
