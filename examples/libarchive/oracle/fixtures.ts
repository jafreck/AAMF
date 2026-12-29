import { createWriteStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, deflateRawSync, gzipSync } from 'node:zlib';
import { SetupError } from './errors.ts';
import type { CreateEntrySpec, CreateSpec, MatchSpec } from './types.ts';
import { createMulberry32, decodeUuencode, encodeBase64Archive, encodeUuencode, fileExists } from './util.ts';
import { crc32 } from './validators.ts';

export const DEFAULT_UPSTREAM_UU_LIMIT = 0;
export const DEFAULT_FUZZ_SEED = 0x3812a4f1;
export const LARGE_STREAM_ENTRY_BYTES = 32 * 1024 * 1024;
export const LARGE_STREAM_ENTRY_COUNT = 3;
export const LARGE_STREAM_TOTAL_BYTES = LARGE_STREAM_ENTRY_BYTES * LARGE_STREAM_ENTRY_COUNT;
export const OVER_4GIB_SPARSE_SIZE = 5368709120;
export const OVER_4GIB_SPARSE_HIGH_OFFSET = 4294971392;

export interface TarItemInput {
  name: string;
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

function padTarField(buf: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8');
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
  const octal = sum.toString(8).padStart(6, '0');
  header.write(octal, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
}

function buildTarHeader(item: {
  name: string;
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
      blocks.push(buildTarHeader({ name: `PaxHeaders/${item.name.slice(0, 60)}`, size: paxPayload.length, typeflag: 'x' }));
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

    let localExtra = Buffer.alloc(0);
    let cdExtra = Buffer.alloc(0);
    if (useZip64) {
      const z64 = Buffer.alloc(20);
      z64.writeUInt16LE(0x0001, 0);
      z64.writeUInt16LE(16, 2);
      z64.writeBigUInt64LE(BigInt(raw.length), 4);
      z64.writeBigUInt64LE(BigInt(compressed.length), 12);
      localExtra = z64;
      cdExtra = z64;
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
    localHeader.writeUInt16LE(localExtra.length, 28);
    localParts.push(localHeader, nameBuf, localExtra, compressed);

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
    centralHeader.writeUInt16LE(cdExtra.length, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(((item.mode ?? 0o100644) << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf, cdExtra);
    offset += localHeader.length + nameBuf.length + localExtra.length + compressed.length + ddLen;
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
    const fields = [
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
    ].join('');
    const header = Buffer.from(fields, 'ascii');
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

function crc16Ansi(buffer: Buffer): number {
  let crc = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

function buildLhaStoredFixture(): Buffer {
  const name = Buffer.from('hello-lha.txt', 'ascii');
  const data = Buffer.from('stored lha lh0 payload\n', 'utf8');
  const headerLen = 22 + name.length;
  const header = Buffer.alloc(headerLen + 2);
  header[0] = headerLen;
  header.write('-lh0-', 2, 'ascii');
  header.writeUInt32LE(data.length, 7);
  header.writeUInt32LE(data.length, 11);
  header.writeUInt32LE(0x57610000, 15);
  header[19] = 0x20;
  header[20] = 0;
  header[21] = name.length;
  name.copy(header, 22);
  header.writeUInt16LE(crc16Ansi(data), 22 + name.length);
  let sum = 0;
  for (let i = 2; i < headerLen + 2; i += 1) sum = (sum + header[i]) & 0xff;
  header[1] = sum;
  return Buffer.concat([header, data, Buffer.from([0])]);
}

function buildCabStoredFixture(): Buffer {
  const name = Buffer.from('hello-cab.txt\0', 'ascii');
  const data = Buffer.from('stored cab uncompressed payload\n', 'utf8');
  const cfheaderSize = 36;
  const cffolderSize = 8;
  const cffileSize = 16 + name.length;
  const dataOffset = cfheaderSize + cffolderSize + cffileSize;
  const cfdataSize = 8 + data.length;
  const totalSize = dataOffset + cfdataSize;

  const cfheader = Buffer.alloc(cfheaderSize);
  cfheader.write('MSCF', 0, 'ascii');
  cfheader.writeUInt32LE(totalSize, 8);
  cfheader.writeUInt32LE(cfheaderSize + cffolderSize, 16);
  cfheader[24] = 3;
  cfheader[25] = 1;
  cfheader.writeUInt16LE(1, 26);
  cfheader.writeUInt16LE(1, 28);

  const cffolder = Buffer.alloc(cffolderSize);
  cffolder.writeUInt32LE(dataOffset, 0);
  cffolder.writeUInt16LE(1, 4);
  cffolder.writeUInt16LE(0, 6);

  const cffile = Buffer.alloc(cffileSize);
  cffile.writeUInt32LE(data.length, 0);
  cffile.writeUInt32LE(0, 4);
  cffile.writeUInt16LE(0, 8);
  cffile.writeUInt16LE(0x5761, 10);
  cffile.writeUInt16LE(0x0000, 12);
  cffile.writeUInt16LE(0x20, 14);
  name.copy(cffile, 16);

  const cfdata = Buffer.alloc(cfdataSize);
  cfdata.writeUInt32LE(0, 0);
  cfdata.writeUInt16LE(data.length, 4);
  cfdata.writeUInt16LE(data.length, 6);
  data.copy(cfdata, 8);

  return Buffer.concat([cfheader, cffolder, cffile, cfdata]);
}

function buildRar4StoredFixture(): Buffer {
  const marker = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const mainBody = Buffer.alloc(11);
  mainBody[0] = 0x73;
  mainBody.writeUInt16LE(0, 1);
  mainBody.writeUInt16LE(13, 3);
  const mainCrc = crc32(mainBody) & 0xffff;
  const mainBlock = Buffer.concat([Buffer.from([mainCrc & 0xff, (mainCrc >> 8) & 0xff]), mainBody]);

  const name = Buffer.from('hello-rar4.txt', 'ascii');
  const data = Buffer.from('stored rar4 payload\n', 'utf8');
  const fileHeadLen = 32 + name.length;
  const fileBody = Buffer.alloc(fileHeadLen - 2);
  fileBody[0] = 0x74;
  fileBody.writeUInt16LE(0x8000, 1);
  fileBody.writeUInt16LE(fileHeadLen, 3);
  fileBody.writeUInt32LE(data.length, 5);
  fileBody.writeUInt32LE(data.length, 9);
  fileBody[13] = 3;
  fileBody.writeUInt32LE(crc32(data), 14);
  fileBody.writeUInt32LE(0x57610000, 18);
  fileBody[22] = 29;
  fileBody[23] = 0x30;
  fileBody.writeUInt16LE(name.length, 24);
  fileBody.writeUInt32LE(0o100644, 26);
  name.copy(fileBody, 30);
  const fileCrc = crc32(fileBody) & 0xffff;
  const fileBlock = Buffer.concat([Buffer.from([fileCrc & 0xff, (fileCrc >> 8) & 0xff]), fileBody, data]);

  const endBody = Buffer.from([0x7b, 0x00, 0x40, 0x07, 0x00]);
  const endCrc = crc32(endBody) & 0xffff;
  const endBlock = Buffer.concat([Buffer.from([endCrc & 0xff, (endCrc >> 8) & 0xff]), endBody]);
  return Buffer.concat([marker, mainBlock, fileBlock, endBlock]);
}

function encodeRar5Vint(value: number): Buffer {
  let current = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current > 0n) byte |= 0x80;
    out.push(byte);
  } while (current > 0n);
  return Buffer.from(out);
}

function buildRar5Block(type: number, flags: number, extra: Buffer, data: Buffer): Buffer {
  const parts: Buffer[] = [encodeRar5Vint(type), encodeRar5Vint(flags)];
  if ((flags & 0x02) !== 0) parts.push(encodeRar5Vint(data.length));
  if (extra.length > 0) parts.push(extra);
  const body = Buffer.concat(parts);
  const sizeAndBody = Buffer.concat([encodeRar5Vint(body.length), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(sizeAndBody), 0);
  return Buffer.concat([crc, sizeAndBody, data]);
}

function buildRar5StoredFixture(): Buffer {
  const sig = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
  const mainBlock = buildRar5Block(1, 0, encodeRar5Vint(0), Buffer.alloc(0));

  const name = Buffer.from('hello-rar5.txt', 'utf8');
  const data = Buffer.from('stored rar5 payload\n', 'utf8');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32LE(crc32(data), 0);
  const fileFields = Buffer.concat([
    encodeRar5Vint(0x04),
    encodeRar5Vint(data.length),
    encodeRar5Vint(0o644),
    crcBuf,
    encodeRar5Vint(0),
    encodeRar5Vint(0),
    encodeRar5Vint(name.length),
    name,
  ]);
  const fileBlock = buildRar5Block(2, 0x02, fileFields, data);
  const endBlock = buildRar5Block(5, 0, encodeRar5Vint(0), Buffer.alloc(0));
  return Buffer.concat([sig, mainBlock, fileBlock, endBlock]);
}

function buildRpmHeaderSection(): Buffer {
  const header = Buffer.alloc(16);
  header[0] = 0x8e;
  header[1] = 0xad;
  header[2] = 0xe8;
  header[3] = 0x01;
  header.writeUInt32BE(0, 8);
  header.writeUInt32BE(0, 12);
  return header;
}

export function deterministicGzip(data: Buffer): Buffer {
  const out = Buffer.from(gzipSync(data));
  out.writeUInt32LE(0, 4);
  return out;
}

function buildRpmGzipFixture(): Buffer {
  const lead = Buffer.alloc(96);
  lead[0] = 0xed;
  lead[1] = 0xab;
  lead[2] = 0xee;
  lead[3] = 0xdb;
  lead[4] = 3;
  lead[5] = 0;
  lead.write('sample-rpm-1.0', 10, 'ascii');
  lead.writeUInt16BE(5, 78);
  const sigHeader = buildRpmHeaderSection();
  const mainHeader = buildRpmHeaderSection();
  const cpio = buildMinimalCpioNewc([{ name: './rpm-hello.txt', data: 'rpm-cpio-payload\n' }]);
  const gzPayload = deterministicGzip(cpio);
  return Buffer.concat([lead, sigHeader, mainHeader, gzPayload]);
}

function buildWarcSample(): Buffer {
  const body1 = Buffer.from('software: libarchive-oracle\r\nformat: WARC File Format 1.0\r\n', 'utf8');
  const body2 = Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nhello warc payload\n', 'utf8');
  const rec1 = [
    'WARC/1.0',
    'WARC-Type: warcinfo',
    'WARC-Date: 2024-01-01T00:00:00Z',
    'WARC-Filename: sample.warc',
    'WARC-Record-ID: <urn:uuid:00000000-0000-4000-8000-000000000001>',
    'Content-Type: application/warc-fields',
    `Content-Length: ${body1.length}`,
    '',
    '',
  ].join('\r\n');
  const rec2 = [
    'WARC/1.0',
    'WARC-Type: response',
    'WARC-Target-URI: https://example.invalid/hello.txt',
    'WARC-Date: 2024-01-01T00:00:01Z',
    'WARC-Record-ID: <urn:uuid:00000000-0000-4000-8000-000000000002>',
    'Content-Type: application/http; msgtype=response',
    `Content-Length: ${body2.length}`,
    '',
    '',
  ].join('\r\n');
  return Buffer.concat([
    Buffer.from(rec1, 'utf8'),
    body1,
    Buffer.from('\r\n\r\n', 'utf8'),
    Buffer.from(rec2, 'utf8'),
    body2,
    Buffer.from('\r\n\r\n', 'utf8'),
  ]);
}

function buildMtreeSample(): Buffer {
  return Buffer.from(
    [
      '#mtree',
      '/set type=file uid=1000 gid=1000 mode=0644 time=1700000000.0',
      './dir type=dir mode=0755',
      './dir/hello.txt size=12 sha256digest=a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447',
      './dir/link type=link link=hello.txt mode=0777',
      '',
    ].join('\n'),
    'utf8',
  );
}

function buildGnuSparse10Tar(): Buffer {
  const sparseMap = Buffer.from('2\n4096\n16\n16384\n16\n', 'ascii');
  const mapBlockLen = Math.ceil(sparseMap.length / 512) * 512;
  const mapPadded = Buffer.alloc(mapBlockLen);
  sparseMap.copy(mapPadded);
  const seg1 = Buffer.from('SPARSE-BLOCK-ONE', 'ascii');
  const seg2 = Buffer.from('SPARSE-BLOCK-TWO', 'ascii');
  const storedData = Buffer.concat([mapPadded, seg1, seg2]);
  return buildTarStream([
    {
      name: 'sparse.bin',
      data: storedData,
      pax: [
        ['GNU.sparse.major', '1'],
        ['GNU.sparse.minor', '0'],
        ['GNU.sparse.name', 'sparse.bin'],
        ['GNU.sparse.realsize', '32768'],
      ],
    },
  ]);
}

function buildGnuSparseOver4GiBTar(): Buffer {
  const sparseMap = Buffer.from(`2\n4096\n16\n${OVER_4GIB_SPARSE_HIGH_OFFSET}\n16\n`, 'ascii');
  const mapBlockLen = Math.ceil(sparseMap.length / 512) * 512;
  const mapPadded = Buffer.alloc(mapBlockLen);
  sparseMap.copy(mapPadded);
  const seg1 = Buffer.from('OVER4G-SEG-ONE!!', 'ascii');
  const seg2 = Buffer.from('OVER4G-SEG-TWO!!', 'ascii');
  const storedData = Buffer.concat([mapPadded, seg1, seg2]);
  return buildTarStream([
    {
      name: 'sparse-5gib.bin',
      data: storedData,
      pax: [
        ['GNU.sparse.major', '1'],
        ['GNU.sparse.minor', '0'],
        ['GNU.sparse.name', 'sparse-5gib.bin'],
        ['GNU.sparse.realsize', String(OVER_4GIB_SPARSE_SIZE)],
      ],
    },
  ]);
}

function buildGnuSparse01Tar(): Buffer {
  const seg1 = Buffer.from('SPARSE01-AAA', 'ascii');
  const seg2 = Buffer.from('SPARSE01-BBB', 'ascii');
  return buildTarStream([
    {
      name: 'sparse01.bin',
      data: Buffer.concat([seg1, seg2]),
      pax: [
        ['GNU.sparse.name', 'sparse01.bin'],
        ['GNU.sparse.size', '8192'],
        ['GNU.sparse.map', '512,12,4096,12'],
      ],
    },
  ]);
}

function buildGnuSparse00Tar(): Buffer {
  const seg1 = Buffer.from('SPARSE00-AAA', 'ascii');
  const seg2 = Buffer.from('SPARSE00-BBB', 'ascii');
  return buildTarStream([
    {
      name: 'sparse00.bin',
      data: Buffer.concat([seg1, seg2]),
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
  ]);
}

function adler32(buf: Buffer): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; i += 1) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

let cachedSyntheticFixtures: Record<string, Buffer> | null = null;

export function buildSyntheticFixtures(): Record<string, Buffer> {
  if (cachedSyntheticFixtures) return { ...cachedSyntheticFixtures };
  const sampleTar = buildTarStream([
    { name: 'alpha.txt', data: Buffer.from('alpha-payload\n', 'utf8'), mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1650000000 },
    { name: 'dir/', typeflag: '5', mode: 0o755, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000000 },
    { name: 'dir/beta.txt', data: Buffer.from('beta-payload-0123456789\n', 'utf8'), mode: 0o640, uid: 2000, gid: 2000, uname: 'bob', gname: 'ops', mtime: 1700000500 },
  ]);
  const sampleTarGz = deterministicGzip(sampleTar);
  const rawPayload1 = Buffer.from('first-gzip-member\n', 'utf8');
  const rawPayload2 = Buffer.from('second-gzip-member\n', 'utf8');

  const badGzipCrc = Buffer.from(sampleTarGz);
  badGzipCrc[badGzipCrc.length - 8] ^= 0xff;

  const badGzipBody = Buffer.from(sampleTarGz);
  badGzipBody[Math.floor(badGzipBody.length / 2)] ^= 0xff;

  let nestedGzip: Buffer = sampleTar;
  for (let layer = 0; layer < 12; layer += 1) nestedGzip = deterministicGzip(nestedGzip);

  const malformedCveSunHoles = buildTarStream([
    {
      name: 'cve-2026-15028-sun.bin',
      data: Buffer.from('AAAA', 'ascii'),
      pax: [
        ['SUN.holesdata', '0 99999999999999999999999 4294967296 -1 999999999999999999999999'],
        ['size', '4'],
      ],
    },
  ]);

  const malformedCveGnuSparse = buildTarStream([
    {
      name: 'cve-2026-15028-gnu.bin',
      data: Buffer.from('9999999\n0\n10\n', 'ascii'),
      pax: [
        ['GNU.sparse.major', '1'],
        ['GNU.sparse.minor', '0'],
        ['GNU.sparse.name', 'cve-2026-15028-gnu.bin'],
        ['GNU.sparse.realsize', '18446744073709551615'],
      ],
    },
  ]);

  const malformedAllocBomb = buildTarStream([
    {
      name: 'bomb.txt',
      data: Buffer.from('9999999999999999999 path=short\n', 'ascii'),
      typeflag: 'x',
    },
  ]);

  const malformedPaxZeroLen = buildTarStream([
    {
      name: 'zero-pax.txt',
      data: Buffer.from('0 path=bad\n', 'ascii'),
      typeflag: 'x',
    },
    {
      name: 'zero-pax.txt',
      data: Buffer.from('body\n', 'ascii'),
    },
  ]);

  const truncatedTarPayload = Buffer.concat([
    buildTarHeader({ name: 'trunc.bin', size: 4096, typeflag: '0' }),
    Buffer.alloc(64, 0x41),
  ]);

  const badChecksumTar = buildTarStream([
    {
      name: 'badsum.txt',
      data: Buffer.from('checksum-corrupted\n', 'utf8'),
      corruptHeader(header) {
        header.write('000001\0 ', 148, 8, 'ascii');
      },
    },
  ]);

  const badOctalTar = buildTarStream([
    {
      name: 'badoctal.txt',
      data: Buffer.from('x', 'utf8'),
      corruptHeader(header) {
        header.write('99999999999\0', 124, 12, 'ascii');
        finalizeTarChecksum(header);
      },
    },
  ]);

  const nulPathTar = buildTarStream([
    {
      name: 'nul-entry.txt',
      data: Buffer.from('nul-test\n', 'utf8'),
      pax: [['path', Buffer.from('safe\x00../evil.txt', 'latin1')]],
    },
  ]);

  const lzoMagic = Buffer.from([0x89, 0x4c, 0x5a, 0x4f, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]);
  const lzoFields = Buffer.alloc(24);
  lzoFields.writeUInt16BE(0x1030, 0);
  lzoFields.writeUInt16BE(0x20a0, 2);
  lzoFields.writeUInt16BE(0x0940, 4);
  lzoFields[6] = 1;
  lzoFields[7] = 1;
  lzoFields.writeUInt32BE(0x03000001, 8);
  lzoFields.writeUInt32BE(0o100644, 12);
  lzoFields.writeUInt32BE(1700000000, 16);
  lzoFields.writeUInt32BE(0, 20);
  const lzoBody = Buffer.concat([lzoFields, Buffer.from([0])]);
  const lzoHdrChk = Buffer.alloc(4);
  lzoHdrChk.writeUInt32BE(adler32(lzoBody), 0);
  const lzoBlk = Buffer.alloc(12);
  lzoBlk.writeUInt32BE(sampleTar.length, 0);
  lzoBlk.writeUInt32BE(sampleTar.length, 4);
  lzoBlk.writeUInt32BE(adler32(sampleTar), 8);
  const lzopStoredTar = Buffer.concat([lzoMagic, lzoBody, lzoHdrChk, lzoBlk, sampleTar, Buffer.alloc(4)]);

  const lrzipHeader = Buffer.alloc(64);
  lrzipHeader.write('LRZI', 0, 'ascii');
  lrzipHeader[4] = 0;
  lrzipHeader[5] = 6;

  const grzipHeader = Buffer.concat([
    Buffer.from([0x47, 0x52, 0x5a, 0x69, 0x70, 0x49, 0x49, 0x00, 0x02, 0x04, 0x3a, 0x29]),
    Buffer.alloc(32),
  ]);

  const highRatioZipBomb = buildMinimalZip([
    { name: 'zero-bomb.bin', data: Buffer.alloc(2 * 1024 * 1024, 0), method: 8 },
  ]);

  const highRatioGzipBomb = deterministicGzip(
    buildTarStream([{ name: 'zero-tar-bomb.bin', data: Buffer.alloc(4 * 1024 * 1024, 0), mode: 0o644 }]),
  );

  const streamChunkA = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const streamChunkB = Buffer.alloc(2 * 1024 * 1024, 0x42);
  const streamChunkC = Buffer.alloc(2 * 1024 * 1024, 0x43);
  const largeStreamingTar = buildTarStream([
    { name: 'stream/part-a.bin', data: streamChunkA, mode: 0o644, mtime: 1700000100 },
    { name: 'stream/part-b.bin', data: streamChunkB, mode: 0o640, mtime: 1700000200 },
    { name: 'stream/part-c.bin', data: streamChunkC, mode: 0o600, mtime: 1700000300 },
  ]);
  const largeStreamingTarGz = deterministicGzip(largeStreamingTar);

  const sparseMapNorm = Buffer.from('2\n65536\n16\n327680\n16\n', 'ascii');
  const sparseMapPadded = Buffer.alloc(512);
  sparseMapNorm.copy(sparseMapPadded);
  const extractNormalRichTar = buildTarStream([
    { name: 'ro-dir/', typeflag: '5', mode: 0o555, mtime: 1700000400 },
    { name: 'ro-dir/ro-sub/', typeflag: '5', mode: 0o555, mtime: 1700000450 },
    { name: 'ro-dir/ro-sub/deep.txt', data: Buffer.from('deep-readonly-dir\n', 'utf8'), mode: 0o640, mtime: 1700000480 },
    { name: 'ro-dir/nested.txt', data: Buffer.from('inside-readonly-dir\n', 'utf8'), mode: 0o640, mtime: 1700000500 },
    {
      name: 'exec.sh',
      data: Buffer.from('#!/bin/sh\necho ok\n', 'utf8'),
      mode: 0o755,
      mtime: 1700000100,
      pax: [['mtime', '1700000100.123456000']],
    },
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

  const corruptXarToc = (() => {
    const hdr = Buffer.alloc(28);
    hdr.write('xar!', 0, 'ascii');
    hdr.writeUInt16BE(28, 4);
    hdr.writeUInt16BE(1, 6);
    hdr.writeBigUInt64BE(16n, 8);
    hdr.writeBigUInt64BE(64n, 16);
    hdr.writeUInt32BE(1, 24);
    return Buffer.concat([hdr, Buffer.alloc(16, 0xde)]);
  })();

  const badCrc7z = (() => {
    const buf = Buffer.alloc(34);
    Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]).copy(buf, 0);
    buf.writeUInt32LE(0xdeadbeef, 8);
    buf.writeBigUInt64LE(0n, 12);
    buf.writeBigUInt64LE(2n, 20);
    buf.writeUInt32LE(0x12345678, 28);
    return buf;
  })();

  const truncatedAr = (() => {
    const member = Buffer.alloc(60, 0x20);
    member.write('trunc.o/', 0, 'ascii');
    member.write('4096', 48, 'ascii');
    member.write('`\n', 58, 'ascii');
    return Buffer.concat([Buffer.from('!<arch>\n', 'ascii'), member, Buffer.alloc(16, 0x42)]);
  })();

  const truncatedCpio = buildMinimalCpioNewc([{ name: 'trunc.txt', data: 'abcdef' }], 'newc').subarray(0, 120);

  const truncatedWarc = Buffer.from(
    [
      'WARC/1.0',
      'WARC-Type: response',
      'WARC-Target-URI: https://example.invalid/trunc.txt',
      'WARC-Date: 2024-01-01T00:00:01Z',
      'WARC-Record-ID: <urn:uuid:00000000-0000-4000-8000-000000000099>',
      'Content-Type: text/plain',
      'Content-Length: 4096',
      '',
      'short-truncated-body',
    ].join('\r\n'),
    'utf8',
  );

  cachedSyntheticFixtures = {
    'sample-base.tar': sampleTar,
    'sample-base.tar.gz': sampleTarGz,
    'empty.archive': Buffer.alloc(0),
    'raw-plain.txt': Buffer.from('plain-passthrough-payload\n', 'utf8'),
    'raw-compressed.gz': deterministicGzip(rawPayload1),
    'raw-compressed-2.gz': deterministicGzip(rawPayload2),
    'raw-multimember.gz': Buffer.concat([deterministicGzip(rawPayload1), deterministicGzip(rawPayload2)]),
    'stacked.tar.gz.uu': encodeUuencode('sample.tar.gz', sampleTarGz),
    'stacked.tar.gz.b64': encodeBase64Archive('sample.tar.gz', sampleTarGz),
    'filter-lzop-stored.tar.lzo': lzopStoredTar,
    'filter-lrzip-header.lrz': lrzipHeader,
    'filter-grzip-header.grz': grzipHeader,
    'streaming-large-multi-mb.tar.gz': largeStreamingTarGz,
    'extract-normal-rich.tar': extractNormalRichTar,
    'malformed-zip-bomb-high-ratio.zip': highRatioZipBomb,
    'malformed-gzip-bomb-high-ratio.tar.gz': highRatioGzipBomb,
    'malformed-nested-gzip-bomb.tar.gz': nestedGzip,
    'tar-pax-global.tar': buildTarStream(
      [
        { name: 'inherited-a.txt', data: Buffer.from('global-a\n', 'utf8') },
        { name: 'inherited-b.txt', data: Buffer.from('global-b\n', 'utf8'), pax: [['uname', 'overrideuser']] },
      ],
      [
        ['uname', 'globaluser'],
        ['gname', 'globalgroup'],
        ['mtime', '1700001234.25'],
      ],
    ),
    'tar-gnu-sparse-00.tar': buildGnuSparse00Tar(),
    'tar-gnu-sparse-01.tar': buildGnuSparse01Tar(),
    'tar-gnu-sparse-10.tar': buildGnuSparse10Tar(),
    'tar-gnu-sparse-over-4gib.tar': buildGnuSparseOver4GiBTar(),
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
    'readonly-lha-lh0.lzh': buildLhaStoredFixture(),
    'readonly-cab-stored.cab': buildCabStoredFixture(),
    'readonly-rar4-stored.rar': buildRar4StoredFixture(),
    'readonly-rar5-stored.rar': buildRar5StoredFixture(),
    'readonly-rpm-gzip.rpm': buildRpmGzipFixture(),
    'warc-sample.warc': buildWarcSample(),
    'mtree-sample.mtree': buildMtreeSample(),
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
    'traversal-nul-path.tar': nulPathTar,
    'traversal-zip-dotdot.zip': buildMinimalZip([
      { name: '../zip-slip.txt', data: 'zip-escape\n' },
      { name: 'safe-zip.txt', data: 'ok\n' },
    ]),
    'traversal-zip-symlink.zip': buildMinimalZip([
      { name: 'zip_sym', data: '..', method: 0, mode: 0o120777 },
      { name: 'zip_sym/zip-sym-escape.txt', data: 'zip-symlink-escape\n' },
    ]),
    'traversal-zip-backslash.zip': buildMinimalZip([{ name: '..\\win-zip-slip.txt', data: 'win-escape\n' }]),
    'traversal-zip-absolute.zip': buildMinimalZip([
      { name: '/tmp/aamf-libarchive-zip-abs-escape.txt', data: 'zip-abs-escape\n' },
      { name: 'safe-zip-abs.txt', data: 'ok\n' },
    ]),
    'traversal-cpio-dotdot.cpio': buildMinimalCpioNewc([
      { name: '../cpio-slip.txt', data: 'cpio-escape\n' },
      { name: 'safe-cpio.txt', data: 'ok\n' },
    ]),
    'traversal-cpio-symlink.cpio': buildMinimalCpioNewc([
      { name: 'cpio_sym', mode: 0o120777, data: '..' },
      { name: 'cpio_sym/cpio-sym-escape.txt', data: 'cpio-sym-escape\n' },
    ]),
    'malformed-cve-2026-15028-sun.tar': malformedCveSunHoles,
    'malformed-cve-2026-15028-gnu.tar': malformedCveGnuSparse,
    'malformed-cve-2025-1632-empty.zip': brokenCdZip,
    'malformed-bad-tar-checksum.tar': badChecksumTar,
    'malformed-bad-tar-octal.tar': badOctalTar,
    'malformed-tar-truncated-payload.tar': truncatedTarPayload,
    'malformed-pax-bad-length.tar': malformedPaxZeroLen,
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
    'malformed-alloc-bomb.tar': malformedAllocBomb,
    'malformed-7zip-truncated.7z': Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0xff, 0xff, 0xff, 0xff, 0x00, 0x01]),
    'malformed-7zip-bad-crc.7z': badCrc7z,
    'malformed-rar5-truncated.rar': (() => {
      const full = buildRar5StoredFixture();
      return full.subarray(0, full.length - 12);
    })(),
    'malformed-cab-truncated.cab': Buffer.from([0x4d, 0x53, 0x43, 0x46, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 0, 0, 0, 3, 1, 5, 0, 99, 0]),
    'malformed-cpio-bad-crc.cpio': buildMinimalCpioNewc([{ name: 'badcrc.txt', data: 'hello', overrideCheck: 0x12345678 }], 'crc'),
    'malformed-cpio-truncated.cpio': truncatedCpio,
    'malformed-xar-corrupt-toc.xar': corruptXarToc,
    'malformed-ar-truncated.a': truncatedAr,
    'malformed-warc-truncated.warc': truncatedWarc,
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

function isExcludedUpstreamFixture(name: string): boolean {
  return UPSTREAM_EXCLUDED_PATTERNS.some(pattern => pattern.test(name));
}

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
      if (isExcludedUpstreamFixture(name)) continue;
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

  const priorityPrefixes = [
    'test_read_format_rar5',
    'test_read_format_rar_',
    'test_read_format_cab',
    'test_read_format_lha',
    'test_read_format_7zip',
    'test_read_format_iso',
    'test_read_format_xar',
    'test_read_format_zip',
    'test_read_format_warc',
    'test_read_format_cpio',
    'test_read_format_tar',
    'test_read_format_mtree',
    'test_read_format_ar',
    'test_read_filter_rpm',
    'test_read_filter_lzop',
    'test_read_filter_lzip',
    'test_read_filter_',
    'test_compat_',
  ];
  const buckets = priorityPrefixes.map(prefix => entries.filter(name => name.startsWith(prefix) && !seen.has(name)));
  const maxBucketLen = buckets.reduce((max, b) => Math.max(max, b.length), 0);
  for (let round = 0; round < maxBucketLen && canAdd(); round += 1) {
    for (const bucket of buckets) {
      if (!canAdd()) break;
      const name = bucket[round];
      if (!name || seen.has(name)) continue;
      seen.add(name);
      selected.push(name);
    }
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

function randomPayload(rng: () => number, length: number, mode: 'random' | 'runs' | 'mixed'): Buffer {
  const buf = Buffer.alloc(length);
  if (mode === 'runs') {
    let pos = 0;
    while (pos < length) {
      const byte = Math.floor(rng() * 256);
      const runLen = Math.min(length - pos, 1 + Math.floor(rng() * 128));
      buf.fill(byte, pos, pos + runLen);
      pos += runLen;
    }
    return buf;
  }
  if (mode === 'mixed') {
    for (let i = 0; i < length; i += 1) {
      buf[i] = i % 16 < 10 ? (i >> 4) & 0xff : Math.floor(rng() * 256);
    }
    return buf;
  }
  for (let i = 0; i < length; i += 1) buf[i] = Math.floor(rng() * 256);
  return buf;
}

export interface FuzzArchiveCase {
  label: string;
  spec: CreateSpec;
  crossExtract: boolean;
}

export function buildRandomizedFuzzCases(seed: number = DEFAULT_FUZZ_SEED): FuzzArchiveCase[] {
  const rng = createMulberry32(seed);
  const sizes = [0, 1, 7, 63, 511, 512, 513, 4097, 17321];
  const combos: Array<{
    label: string;
    format: string;
    filters: string[];
    options?: string[];
    supportsLinks: boolean;
    supportsDirs: boolean;
    supportsUnicode: boolean;
    crossExtract: boolean;
  }> = [
    { label: 'fuzz-pax', format: 'pax', filters: [], supportsLinks: true, supportsDirs: true, supportsUnicode: true, crossExtract: true },
    { label: 'fuzz-pax-gzip', format: 'pax', filters: ['gzip'], options: ['gzip:!timestamp'], supportsLinks: true, supportsDirs: true, supportsUnicode: true, crossExtract: true },
    { label: 'fuzz-pax-bzip2', format: 'pax', filters: ['bzip2'], supportsLinks: true, supportsDirs: true, supportsUnicode: true, crossExtract: false },
    { label: 'fuzz-pax-xz', format: 'pax', filters: ['xz'], supportsLinks: true, supportsDirs: true, supportsUnicode: true, crossExtract: true },
    { label: 'fuzz-pax-zstd', format: 'pax', filters: ['zstd'], supportsLinks: true, supportsDirs: true, supportsUnicode: true, crossExtract: true },
    { label: 'fuzz-pax-lz4', format: 'pax', filters: ['lz4'], supportsLinks: true, supportsDirs: true, supportsUnicode: true, crossExtract: false },
    { label: 'fuzz-ustar', format: 'ustar', filters: [], supportsLinks: true, supportsDirs: true, supportsUnicode: false, crossExtract: true },
    { label: 'fuzz-gnutar', format: 'gnutar', filters: [], supportsLinks: true, supportsDirs: true, supportsUnicode: false, crossExtract: false },
    { label: 'fuzz-newc', format: 'newc', filters: [], supportsLinks: false, supportsDirs: true, supportsUnicode: false, crossExtract: true },
    { label: 'fuzz-odc-gzip', format: 'odc', filters: ['gzip'], options: ['gzip:!timestamp'], supportsLinks: false, supportsDirs: true, supportsUnicode: false, crossExtract: false },
    { label: 'fuzz-zip-deflate', format: 'zip', filters: [], options: ['zip:compression=deflate'], supportsLinks: false, supportsDirs: true, supportsUnicode: true, crossExtract: true },
    { label: 'fuzz-zip-store', format: 'zip', filters: [], options: ['zip:compression=store'], supportsLinks: false, supportsDirs: true, supportsUnicode: true, crossExtract: false },
    { label: 'fuzz-7zip-lzma2', format: '7zip', filters: [], options: ['7zip:compression=lzma2'], supportsLinks: false, supportsDirs: true, supportsUnicode: true, crossExtract: false },
    { label: 'fuzz-arbsd', format: 'arbsd', filters: [], supportsLinks: false, supportsDirs: false, supportsUnicode: false, crossExtract: false },
  ];

  const modes = [0o644, 0o600, 0o755, 0o640];
  const payloadKinds: Array<'random' | 'runs' | 'mixed'> = ['random', 'runs', 'mixed'];

  return combos.map((combo, comboIdx) => {
    const entries: CreateEntrySpec[] = [];
    if (combo.supportsDirs) {
      entries.push({
        pathname: 'sub/',
        filetype: 'dir',
        mode: 0o755,
        uid: 1000,
        gid: 1000,
        uname: 'alice',
        gname: 'devs',
        mtime: 1700000000 + comboIdx * 60,
        size: 0,
      });
    }
    const fileCount = combo.supportsDirs ? 4 : 3;
    let firstFile = '';
    for (let idx = 0; idx < fileCount; idx += 1) {
      const length = sizes[(comboIdx * 3 + idx + Math.floor(rng() * sizes.length)) % sizes.length];
      const kind = payloadKinds[(comboIdx + idx) % payloadKinds.length];
      const payload = randomPayload(rng, length, kind);
      const isNested = combo.supportsDirs && idx > 0;
      const baseName =
        combo.supportsUnicode && idx === fileCount - 1
          ? `üñîçødé_${comboIdx}_${idx}.bin`
          : `f_${comboIdx}_${idx}_${length}.bin`;
      const pathname = isNested ? `sub/${baseName}` : baseName;
      if (idx === 0) firstFile = pathname;
      entries.push({
        pathname,
        filetype: 'file',
        mode: modes[(comboIdx + idx) % modes.length],
        uid: 1000,
        gid: 1000,
        uname: 'alice',
        gname: 'devs',
        mtime: 1700000100 + comboIdx * 100 + idx * 10,
        dataB64: payload.toString('base64'),
      });
    }
    if (combo.supportsLinks && firstFile) {
      entries.push({
        pathname: 'sub/sym_ref',
        filetype: 'symlink',
        mode: 0o777,
        uid: 1000,
        gid: 1000,
        uname: 'alice',
        gname: 'devs',
        mtime: 1700000500,
        symlink: `../${firstFile}`,
      });
      entries.push({
        pathname: 'hard_ref.bin',
        filetype: 'file',
        mode: 0o644,
        uid: 1000,
        gid: 1000,
        uname: 'alice',
        gname: 'devs',
        mtime: 1700000100 + comboIdx * 100,
        hardlink: firstFile,
        size: 0,
      });
    }
    return {
      label: combo.label,
      crossExtract: combo.crossExtract,
      spec: {
        format: combo.format,
        filters: combo.filters,
        options: combo.options,
        entries,
      },
    };
  });
}

export const SYNTHETIC_MUTATIONAL_SEEDS: readonly string[] = Object.freeze([
  'sample-base.tar',
  'sample-base.tar.gz',
  'zip-data-descriptor.zip',
  'cpio-crc-valid.cpio',
  'warc-sample.warc',
]);

const MUTATIONAL_SEED_ENTRIES: readonly CreateEntrySpec[] = Object.freeze([
  {
    pathname: 'seed-a.txt',
    filetype: 'file',
    mode: 0o644,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000100,
    dataB64: Buffer.from('mutational-fuzz-seed-alpha-payload\n'.repeat(16), 'utf8').toString('base64'),
  },
  {
    pathname: 'seed-b.bin',
    filetype: 'file',
    mode: 0o640,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000200,
    dataB64: Buffer.from([0, 1, 2, 3, 4, 5, 250, 251, 252, 253, 254, 255]).toString('base64'),
  },
]);

export const MUTATIONAL_SEED_SPECS: Readonly<Record<string, CreateSpec>> = Object.freeze({
  'seed-7zip.7z': { format: '7zip', filters: [], entries: MUTATIONAL_SEED_ENTRIES },
  'seed-ar.a': { format: 'arbsd', filters: [], entries: MUTATIONAL_SEED_ENTRIES },
  'seed-iso.iso': { format: 'iso9660', filters: [], entries: MUTATIONAL_SEED_ENTRIES },
  'seed-xar.xar': { format: 'xar', filters: [], entries: MUTATIONAL_SEED_ENTRIES },
  'seed-bzip2.tar.bz2': { format: 'pax', filters: ['bzip2'], entries: MUTATIONAL_SEED_ENTRIES },
  'seed-xz.tar.xz': { format: 'pax', filters: ['xz'], entries: MUTATIONAL_SEED_ENTRIES },
  'seed-zstd.tar.zst': { format: 'pax', filters: ['zstd'], entries: MUTATIONAL_SEED_ENTRIES },
  'seed-lz4.tar.lz4': { format: 'pax', filters: ['lz4'], entries: MUTATIONAL_SEED_ENTRIES },
});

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
    const cut = 1 + Math.floor(rng() * upper);
    return Buffer.from(seedBytes.subarray(0, Math.min(len - 1, cut)));
  }
  if (kind === 'trunc-late') {
    const lower = Math.max(1, Math.floor(len / 2));
    const span = Math.max(1, len - lower);
    const cut = lower + Math.floor(rng() * span);
    return Buffer.from(seedBytes.subarray(0, Math.min(len - 1, cut)));
  }
  const copy = Buffer.from(seedBytes);
  if (kind === 'bitflip-hdr') {
    const region = Math.min(len, 64);
    const flips = 1 + Math.floor(rng() * 3);
    for (let i = 0; i < flips; i += 1) {
      const pos = Math.floor(rng() * region);
      const mask = 1 << Math.floor(rng() * 8);
      copy[pos] ^= mask;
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

export async function writeLargeStreamingTarGz(outputPath: string): Promise<{ totalBytes: number; entryCount: number }> {
  const chunkBytes = 64 * 1024;
  async function* tarChunks(): AsyncGenerator<Buffer> {
    for (let idx = 0; idx < LARGE_STREAM_ENTRY_COUNT; idx += 1) {
      const header = buildTarHeader({
        name: `stream/large-part-${idx}.bin`,
        mode: 0o644,
        uid: 1000,
        gid: 1000,
        size: LARGE_STREAM_ENTRY_BYTES,
        mtime: 1700001000 + idx * 60,
        typeflag: '0',
      });
      yield header;
      const pattern = Buffer.alloc(chunkBytes, 0x41 + idx);
      let remaining = LARGE_STREAM_ENTRY_BYTES;
      while (remaining > 0) {
        const take = Math.min(chunkBytes, remaining);
        yield take === chunkBytes ? pattern : pattern.subarray(0, take);
        remaining -= take;
      }
    }
    yield Buffer.alloc(1024);
  }
  const gzip = createGzip({ level: 1 });
  await pipeline(Readable.from(tarChunks()), gzip, createWriteStream(outputPath));
  return { totalBytes: LARGE_STREAM_TOTAL_BYTES, entryCount: LARGE_STREAM_ENTRY_COUNT };
}
