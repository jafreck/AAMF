import { deflateRawSync, gzipSync } from 'node:zlib';
import {
  SetupError,
  encodeBase64Archive,
  encodeUuencode,
  isNonEmptyString,
  isPlainObject,
  sha256,
} from './lib.mjs';
import { crc32 } from './validators.mjs';

export const PINNED_REFERENCE = Object.freeze({
  project: 'libarchive',
  version: '3.8.12',
  commit: '68acf70c1fb6e490e45bbd0c29590945c29a069d',
  manifestVersion: 1,
  manifestKind: 'libarchive-c-control',
});

export const COVERAGE_CATEGORIES = Object.freeze([
  'tar-formats',
  'compression-filters',
  'zip-format',
  'cpio-formats',
  'specialized-archive-formats',
  'streaming-and-chunk-boundaries',
  'entry-metadata-and-sparse',
  'archive-match-engine',
  'bsdtar-cli',
  'bsdcpio-cli',
  'bsdcat-cli',
  'bsdunzip-cli',
  'security-and-extraction-hardening',
  'bidirectional-interop-and-determinism',
]);

function padTarField(buf, offset, length, value) {
  const bytes = Buffer.from(value, 'utf8');
  bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function writeTarOctal(buf, offset, length, number) {
  const text = number.toString(8).padStart(length - 1, '0').slice(-(length - 1));
  buf.write(text, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function finalizeTarChecksum(header) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += header[index];
  const octal = sum.toString(8).padStart(6, '0');
  header.write(octal, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
}

function buildTarHeader({
  name,
  mode = 0o644,
  uid = 1000,
  gid = 1000,
  size = 0,
  mtime = 1700000000,
  typeflag = '0',
  linkname = '',
  uname = 'tester',
  gname = 'staff',
}) {
  const header = Buffer.alloc(512);
  padTarField(header, 0, 100, name);
  writeTarOctal(header, 100, 8, mode);
  writeTarOctal(header, 108, 8, uid);
  writeTarOctal(header, 116, 8, gid);
  writeTarOctal(header, 124, 12, size);
  writeTarOctal(header, 136, 12, mtime);
  header[156] = typeflag.charCodeAt(0);
  padTarField(header, 157, 100, linkname);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  padTarField(header, 265, 32, uname);
  padTarField(header, 297, 32, gname);
  finalizeTarChecksum(header);
  return header;
}

function paxRecord(key, value) {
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

export function buildTarStream(items, globalPax = null) {
  const blocks = [];
  if (globalPax && globalPax.length > 0) {
    const gPayload = Buffer.concat(globalPax.map(([k, v]) => paxRecord(k, v)));
    blocks.push(buildTarHeader({ name: 'pax_global_header', size: gPayload.length, typeflag: 'g' }));
    blocks.push(gPayload);
    const gPad = (512 - (gPayload.length % 512)) % 512;
    if (gPad > 0) blocks.push(Buffer.alloc(gPad));
  }
  for (const item of items) {
    const data = item.data ? Buffer.from(item.data) : Buffer.alloc(0);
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

function buildMinimalZip(entries, options = {}) {
  const localParts = [];
  const centralParts = [];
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
    localHeader.writeUInt32LE(useDataDescriptor ? 0 : (checksum >>> 0), 14);
    localHeader.writeUInt32LE(useDataDescriptor ? 0 : (useZip64 ? 0xffffffff : (item.overrideLocalCompSize ?? compressed.length)), 18);
    localHeader.writeUInt32LE(useDataDescriptor ? 0 : (useZip64 ? 0xffffffff : (item.overrideLocalUncompSize ?? raw.length)), 22);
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
  const parts = [...localParts, cdBuffer];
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

function buildMinimalCpioNewc(entries, variant = 'newc') {
  const magic = variant === 'crc' ? '070702' : '070701';
  const chunks = [];
  let nextIno = 1;
  const all = [...entries, { name: 'TRAILER!!!', mode: 0, ino: 0, nlink: 1, data: Buffer.alloc(0) }];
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

function crc16Ansi(buffer) {
  let crc = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
    }
  }
  return crc & 0xffff;
}

function buildLhaStoredFixture() {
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

function buildCabStoredFixture() {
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

function buildRar4StoredFixture() {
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

function encodeRar5Vint(value) {
  let current = BigInt(value);
  const out = [];
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current > 0n) byte |= 0x80;
    out.push(byte);
  } while (current > 0n);
  return Buffer.from(out);
}

function buildRar5Block(type, flags, extra, data) {
  const parts = [encodeRar5Vint(type), encodeRar5Vint(flags)];
  if ((flags & 0x02) !== 0) parts.push(encodeRar5Vint(data.length));
  if (extra.length > 0) parts.push(extra);
  const body = Buffer.concat(parts);
  const sizeAndBody = Buffer.concat([encodeRar5Vint(body.length), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(sizeAndBody), 0);
  return Buffer.concat([crc, sizeAndBody, data]);
}

function buildRar5StoredFixture() {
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

function buildRpmHeaderSection() {
  const header = Buffer.alloc(16);
  header[0] = 0x8e;
  header[1] = 0xad;
  header[2] = 0xe8;
  header[3] = 0x01;
  header.writeUInt32BE(0, 8);
  header.writeUInt32BE(0, 12);
  return header;
}

function deterministicGzip(data) {
  const out = Buffer.from(gzipSync(data));
  out.writeUInt32LE(0, 4);
  return out;
}

function buildRpmGzipFixture() {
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

function buildWarcSample() {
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
    Buffer.from(rec1, 'utf8'), body1, Buffer.from('\r\n\r\n', 'utf8'),
    Buffer.from(rec2, 'utf8'), body2, Buffer.from('\r\n\r\n', 'utf8'),
  ]);
}

function buildMtreeSample() {
  return Buffer.from([
    '#mtree',
    '/set type=file uid=1000 gid=1000 mode=0644 time=1700000000.0',
    './dir type=dir mode=0755',
    './dir/hello.txt size=12 sha256digest=a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447',
    './dir/link type=link link=hello.txt mode=0777',
    '',
  ].join('\n'), 'utf8');
}

function buildGnuSparse10Tar() {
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

function buildGnuSparse01Tar() {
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

function buildGnuSparse00Tar() {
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

export function buildSyntheticFixtures() {
  const sampleTar = buildTarStream([
    { name: 'alpha.txt', data: Buffer.from('alpha-payload\n', 'utf8'), mode: 0o644 },
    { name: 'dir/', typeflag: '5', mode: 0o755 },
    { name: 'dir/beta.txt', data: Buffer.from('beta-payload-0123456789\n', 'utf8'), mode: 0o640 },
  ]);
  const sampleTarGz = deterministicGzip(sampleTar);
  const rawPayload1 = Buffer.from('first-gzip-member\n', 'utf8');
  const rawPayload2 = Buffer.from('second-gzip-member\n', 'utf8');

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

  const adler32 = buf => {
    let a = 1;
    let b = 0;
    for (let i = 0; i < buf.length; i += 1) {
      a = (a + buf[i]) % 65521;
      b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
  };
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

  const highRatioGzipBomb = deterministicGzip(buildTarStream([
    { name: 'zero-tar-bomb.bin', data: Buffer.alloc(4 * 1024 * 1024, 0), mode: 0o644 },
  ]));

  const streamChunkA = Buffer.alloc(1024 * 1024, 0x41);
  const streamChunkB = Buffer.alloc(1024 * 1024, 0x42);
  const streamChunkC = Buffer.alloc(1024 * 1024, 0x43);
  const largeStreamingTar = buildTarStream([
    { name: 'stream/part-a.bin', data: streamChunkA, mode: 0o644, mtime: 1700000100 },
    { name: 'stream/part-b.bin', data: streamChunkB, mode: 0o640, mtime: 1700000200 },
    { name: 'stream/part-c.bin', data: streamChunkC, mode: 0o600, mtime: 1700000300 },
  ]);
  const largeStreamingTarGz = deterministicGzip(largeStreamingTar);

  const sparseMapNorm = Buffer.from('2\n4096\n16\n16384\n16\n', 'ascii');
  const sparseMapPadded = Buffer.alloc(512);
  sparseMapNorm.copy(sparseMapPadded);
  const extractNormalRichTar = buildTarStream([
    { name: 'ro-dir/', typeflag: '5', mode: 0o555, mtime: 1700000400 },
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
        ['GNU.sparse.realsize', '32768'],
      ],
    },
  ]);

  return {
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
    'tar-pax-global.tar': buildTarStream(
      [
        { name: 'inherited-a.txt', data: Buffer.from('global-a\n', 'utf8') },
        { name: 'inherited-b.txt', data: Buffer.from('global-b\n', 'utf8'), pax: [['uname', 'overrideuser']] },
      ],
      [['uname', 'globaluser'], ['gname', 'globalgroup'], ['mtime', '1700001234.25']],
    ),
    'tar-gnu-sparse-00.tar': buildGnuSparse00Tar(),
    'tar-gnu-sparse-01.tar': buildGnuSparse01Tar(),
    'tar-gnu-sparse-10.tar': buildGnuSparse10Tar(),
    'zip-data-descriptor.zip': buildMinimalZip([
      { name: 'streamed/one.txt', data: 'data-descriptor-entry-one\n', dataDescriptor: true },
      { name: 'streamed/two.txt', data: 'data-descriptor-entry-two\n'.repeat(20), dataDescriptor: true },
    ]),
    'zip-zip64.zip': buildMinimalZip(
      [{ name: 'z64/file.txt', data: 'zip64-record-payload\n', zip64: true }],
      { zip64Eocd: true },
    ),
    'zip-sfx-prepended.zip': buildMinimalZip(
      [{ name: 'sfx/hello.txt', data: 'self-extracting-zip-payload\n' }],
      { preamble: Buffer.from('MZ'.padEnd(128, '\x90'), 'latin1') },
    ),
    'zip-legacy-cp437.zip': buildMinimalZip([
      { name: Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]), data: 'cp437-name\n', utf8: false },
    ]),
    'cpio-crc-valid.cpio': buildMinimalCpioNewc([
      { name: 'crc-one.txt', data: 'valid-cpio-crc-payload\n' },
      { name: 'crc-two.txt', data: 'second-cpio-crc-payload\n' },
    ], 'crc'),
    'cpio-newc-hardlinks.cpio': buildMinimalCpioNewc([
      { name: 'first-link.txt', ino: 42, nlink: 2, data: Buffer.alloc(0) },
      { name: 'second-link.txt', ino: 42, nlink: 2, data: 'deferred-hardlink-body\n' },
    ], 'newc'),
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
    'traversal-hardlink-abs.tar': buildTarStream([
      { name: 'abs_hardlink', typeflag: '1', linkname: '/etc/passwd' },
    ]),
    'traversal-nul-path.tar': nulPathTar,
    'traversal-zip-dotdot.zip': buildMinimalZip([
      { name: '../zip-slip.txt', data: 'zip-escape\n' },
      { name: 'safe-zip.txt', data: 'ok\n' },
    ]),
    'traversal-zip-backslash.zip': buildMinimalZip([
      { name: '..\\win-zip-slip.txt', data: 'win-escape\n' },
    ]),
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
    'malformed-cve-2025-1632-empty.zip': (() => {
      const brokenCd = Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0, 20, 0, 0, 0, 0, 0]);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(brokenCd.length, 12);
      eocd.writeUInt32LE(0, 16);
      return Buffer.concat([brokenCd, eocd]);
    })(),
    'malformed-bad-tar-checksum.tar': badChecksumTar,
    'malformed-bad-tar-octal.tar': badOctalTar,
    'malformed-truncated-gzip.tar.gz': sampleTarGz.subarray(0, Math.max(20, Math.floor(sampleTarGz.length / 2))),
    'malformed-zip-bad-crc.zip': buildMinimalZip([{ name: 'badcrc.txt', data: 'payload', overrideCrc: 0xdeadbeef }]),
    'malformed-zip-size-mismatch.zip': buildMinimalZip([
      { name: 'mismatch.txt', data: 'actual-data', method: 0, overrideLocalUncompSize: 99999 },
    ]),
    'malformed-zip-bomb-header.zip': buildMinimalZip([
      { name: 'bomb.txt', data: 'tiny', method: 8, overrideLocalUncompSize: 0x7fffffff, overrideCentralUncompSize: 0x7fffffff },
    ]),
    'malformed-alloc-bomb.tar': malformedAllocBomb,
    'malformed-7zip-truncated.7z': Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0xff, 0xff, 0xff, 0xff, 0x00, 0x01]),
    'malformed-rar5-truncated.rar': (() => {
      const full = buildRar5StoredFixture();
      return full.subarray(0, full.length - 12);
    })(),
    'malformed-cab-truncated.cab': Buffer.from([0x4d, 0x53, 0x43, 0x46, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 0, 0, 0, 3, 1, 5, 0, 99, 0]),
    'malformed-cpio-bad-crc.cpio': buildMinimalCpioNewc([{ name: 'badcrc.txt', data: 'hello', overrideCheck: 0x12345678 }], 'crc'),
  };
}

const LONG_PATH_260 = `${'segment_long_directory_name/'.repeat(9)}leaf_file_beyond_255_chars.txt`;
const LONG_LINK_130 = `${'nested/'.repeat(17)}symlink_target_beyond_100_bytes.txt`;

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

export function serializeCreateSpec(spec) {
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

export function serializeMatchSpec(spec) {
  const lines = [];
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

const RICH_ENTRIES = [
  { pathname: 'dir/', filetype: 'dir', mode: 0o755, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000000 },
  {
    pathname: 'dir/hello.txt', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs',
    mtime: 1700000100, dataB64: b64('hello libarchive rust migration\n'),
  },
  {
    pathname: 'dir/empty.txt', filetype: 'file', mode: 0o600, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs',
    mtime: 1700000200, size: 0, dataB64: '',
  },
  {
    pathname: 'dir/link.txt', filetype: 'symlink', mode: 0o777, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs',
    mtime: 1700000300, symlink: 'hello.txt',
  },
  {
    pathname: 'dir/hard.txt', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs',
    mtime: 1700000100, hardlink: 'dir/hello.txt', size: 0,
  },
];

const SIMPLE_PORTABLE_ENTRIES = [
  {
    pathname: 'one.txt', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs',
    mtime: 1700000100, dataB64: b64('first portable entry payload\n'),
  },
  {
    pathname: 'two.bin', filetype: 'file', mode: 0o755, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs',
    mtime: 1700000200, dataB64: Buffer.from([0, 1, 2, 3, 255, 254, 253, 128, 64, 32, 16, 8]).toString('base64'),
  },
];

export const SCENARIO_CATALOG = Object.freeze([
  {
    id: 'tar-pax-full',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    validatorOptions: { requirePax: true },
    spec: {
      format: 'pax',
      filters: [],
      entries: [
        ...RICH_ENTRIES,
        {
          pathname: LONG_PATH_260, filetype: 'file', mode: 0o644, uid: 3000000, gid: 3000001,
          uname: 'longuser', gname: 'longgroup', mtime: 2500000000, mtimeNsec: 123456789,
          xattrs: [['user.aamf.tag', Buffer.from([0x00, 0xff, 0x41, 0x42]).toString('hex')]],
          dataB64: b64('pax-extended-long-path-and-post-2038-timestamp\n'),
        },
        {
          pathname: 'unicode/café-日本語-🦀.txt', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000,
          uname: 'alice', gname: 'devs', mtime: -86400, mtimeNsec: 500000000,
          dataB64: b64('pre-1970-negative-timestamp-and-utf8-path\n'),
        },
        {
          pathname: 'long-symlink', filetype: 'symlink', mode: 0o777, uid: 1000, gid: 1000,
          uname: 'alice', gname: 'devs', mtime: 1700000400, symlink: LONG_LINK_130,
        },
      ],
    },
  },
  {
    id: 'tar-ustar-compat',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    spec: {
      format: 'ustar',
      filters: [],
      entries: [
        ...RICH_ENTRIES,
        {
          pathname: 'dev/null-meta', filetype: 'char', mode: 0o666, uid: 0, gid: 0,
          uname: 'root', gname: 'wheel', mtime: 1700000500, rdev: [1, 3],
        },
        {
          pathname: 'dev/disk-meta', filetype: 'block', mode: 0o660, uid: 0, gid: 0,
          uname: 'root', gname: 'wheel', mtime: 1700000550, rdev: [8, 0],
        },
        {
          pathname: 'dev/pipe-meta', filetype: 'fifo', mode: 0o644, uid: 1000, gid: 1000,
          uname: 'alice', gname: 'devs', mtime: 1700000600,
        },
      ],
    },
  },
  {
    id: 'tar-gnutar-extensions',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    validatorOptions: { requireGnu: true },
    spec: {
      format: 'gnutar',
      filters: [],
      entries: [
        ...RICH_ENTRIES,
        {
          pathname: LONG_PATH_260, filetype: 'file', mode: 0o644, uid: 3000000, gid: 3000001,
          uname: 'gnuuser', gname: 'gnugroup', mtime: 1700000700,
          dataB64: b64('gnu-longname-and-base256-uid\n'),
        },
        {
          pathname: 'gnu-long-link', filetype: 'symlink', mode: 0o777, uid: 1000, gid: 1000,
          uname: 'gnuuser', gname: 'gnugroup', mtime: 1700000750, symlink: LONG_LINK_130,
        },
      ],
    },
  },
  {
    id: 'tar-pax-global-and-sparse-variants',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-inspect-fixture',
    fixtures: ['tar-pax-global.tar', 'tar-gnu-sparse-00.tar', 'tar-gnu-sparse-01.tar', 'tar-gnu-sparse-10.tar'],
  },
  {
    id: 'tar-v7-and-paxr',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    variants: ['paxr', 'v7tar'],
    spec: {
      format: 'paxr',
      filters: [],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-gzip',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['gzip'],
      options: ['gzip:compression-level=6', 'gzip:!timestamp'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-gzip-cve-2025-64031-long-filename',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['gzip'],
      options: ['gzip:!timestamp', `gzip:original-filename=${'long_gzip_name_'.repeat(80)}.tar`],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-gzip-multimember-raw',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-inspect-fixture',
    fixture: 'raw-multimember.gz',
    raw: true,
  },
  {
    id: 'filter-bzip2',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['bzip2'],
      options: ['bzip2:compression-level=5'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-xz-and-lzma',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['xz'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-lzma-legacy',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['lzma'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-zstd',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['zstd'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-lz4',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['lz4'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-compress-lzw',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'ustar',
      filters: ['compress'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-lzip',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['lzip'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-stacked-compression',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    variantSpecs: {
      'tar-gz-bz2': {
        format: 'pax',
        filters: ['gzip', 'bzip2'],
        options: ['gzip:!timestamp'],
        entries: SIMPLE_PORTABLE_ENTRIES,
      },
      'tar-xz-zstd': {
        format: 'pax',
        filters: ['xz', 'zstd'],
        entries: SIMPLE_PORTABLE_ENTRIES,
      },
    },
  },
  {
    id: 'filter-lzop-and-external-headers',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-inspect-fixture',
    fixtures: ['filter-lzop-stored.tar.lzo', 'filter-lrzip-header.lrz', 'filter-grzip-header.grz'],
  },
  {
    id: 'filter-stacked-uu-and-b64',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-inspect-fixture',
    fixtures: ['stacked.tar.gz.uu', 'stacked.tar.gz.b64'],
  },
  {
    id: 'zip-store-deflate-streaming',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    spec: {
      format: 'zip',
      filters: [],
      options: ['zip:compression=deflate'],
      entries: [
        { pathname: 'docs/', filetype: 'dir', mode: 0o755, mtime: 1700000100 },
        { pathname: 'docs/readme.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: b64('zip deflate streaming payload '.repeat(40)) },
        { pathname: 'docs/empty.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, size: 0, dataB64: '' },
        { pathname: 'docs/link.txt', filetype: 'symlink', mode: 0o777, mtime: 1700000100, symlink: 'readme.txt' },
      ],
    },
  },
  {
    id: 'zip-store-and-zip64',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    validatorOptions: { requireZip64: true },
    fixtures: ['zip-zip64.zip'],
    spec: {
      format: 'zip',
      filters: [],
      options: ['zip:compression=store', 'zip:zip64'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'zip-data-descriptor-streaming-vs-seeking',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-inspect-fixture',
    fixtures: ['zip-data-descriptor.zip'],
    compareNoSeek: true,
  },
  {
    id: 'zip-zipcrypt-aes128-aes256-encryption',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    passphrase: 'correct-horse-battery-staple',
    wrongPassphrase: 'wrong-passphrase',
    optionVariants: [
      { name: 'zipcrypt', options: ['zip:encryption=zipcrypt'], validatorOptions: {} },
      { name: 'aes128', options: ['zip:encryption=aes128'], validatorOptions: { requireAes: true, expectedAesStrength: 1 } },
      { name: 'aes256', options: ['zip:encryption=aes256'], validatorOptions: { requireAes: true, expectedAesStrength: 3 } },
    ],
    spec: {
      format: 'zip',
      filters: [],
      passphrase: 'correct-horse-battery-staple',
      entries: [
        { pathname: 'secret.txt', filetype: 'file', mode: 0o600, mtime: 1700000100, dataB64: b64('confidential-encrypted-zip-data\n') },
      ],
    },
  },
  {
    id: 'zip-sfx-and-legacy-charset',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-inspect-fixture',
    fixtures: ['zip-sfx-prepended.zip', 'zip-legacy-cp437.zip'],
    fixtureOptions: {
      'zip-legacy-cp437.zip': ['zip:hdrcharset=CP437'],
    },
  },
  {
    id: 'zip-compression-codecs',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    optionVariants: [
      { name: 'zip-bzip2', options: ['zip:compression=bzip2'], validatorOptions: { expectedMethod: 12 } },
      { name: 'zip-lzma', options: ['zip:compression=lzma'], validatorOptions: { expectedMethod: 14 } },
      { name: 'zip-zstd', options: ['zip:compression=zstd'], validatorOptions: { expectedMethod: 93 } },
    ],
    spec: {
      format: 'zip',
      filters: [],
      entries: [
        { pathname: 'codec.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: b64('zip multi-codec compression payload '.repeat(64)) },
      ],
    },
  },
  {
    id: 'cpio-odc-newc-bin-pwb-and-crc',
    category: 'cpio-formats',
    unit: 'format-cpio',
    kind: 'probe-create-inspect',
    variants: ['odc', 'newc', 'bin', 'pwb'],
    fixtures: ['cpio-crc-valid.cpio', 'cpio-newc-hardlinks.cpio'],
    spec: {
      format: 'newc',
      filters: [],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'format-7zip',
    category: 'specialized-archive-formats',
    unit: 'format-7zip',
    kind: 'probe-create-inspect',
    optionVariants: [
      { name: '7z-store', options: ['7zip:compression=store'] },
      { name: '7z-deflate', options: ['7zip:compression=deflate'] },
      { name: '7z-bzip2', options: ['7zip:compression=bzip2'] },
      { name: '7z-lzma1', options: ['7zip:compression=lzma1'] },
      { name: '7z-lzma2', options: ['7zip:compression=lzma2'] },
    ],
    spec: {
      format: '7zip',
      filters: [],
      entries: [
        ...SIMPLE_PORTABLE_ENTRIES,
        {
          pathname: 'code/bcj-delta-sample.bin',
          filetype: 'file',
          mode: 0o755,
          uid: 1000,
          gid: 1000,
          uname: 'alice',
          gname: 'devs',
          mtime: 1700000300,
          dataB64: Buffer.concat(
            Array.from({ length: 128 }, (_, idx) => Buffer.from([0xe8, idx & 0xff, 0x00, 0x00, 0x00, 0x90, (idx * 3) & 0xff, 0xc3])),
          ).toString('base64'),
        },
      ],
    },
  },
  {
    id: 'format-ar-bsd-and-gnu',
    category: 'specialized-archive-formats',
    unit: 'format-ar',
    kind: 'probe-create-inspect',
    variantSpecs: {
      arbsd: {
        format: 'arbsd',
        filters: [],
        entries: [
          { pathname: 'short.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000100, dataB64: b64('object-code-1') },
          { pathname: 'very_long_member_filename_exceeding_16_chars.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000200, dataB64: b64('object-code-2-even') },
        ],
      },
      argnu: {
        format: 'argnu',
        filters: [],
        entries: [
          { pathname: '//', filetype: 'file', mode: 0o644, uid: 0, gid: 0, mtime: 1700000100, dataB64: b64('very_long_gnu_member_name.o/\n') },
          { pathname: 'short.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000100, dataB64: b64('object-code-gnu-1') },
          { pathname: 'very_long_gnu_member_name.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000200, dataB64: b64('object-code-gnu-2') },
        ],
      },
    },
  },
  {
    id: 'format-iso9660-rockridge-joliet',
    category: 'specialized-archive-formats',
    unit: 'format-iso9660',
    kind: 'probe-create-inspect',
    validatorOptions: { requireJoliet: true },
    spec: {
      format: 'iso9660',
      filters: [],
      options: ['iso9660:rockridge', 'iso9660:joliet'],
      entries: [
        { pathname: 'dir/', filetype: 'dir', mode: 0o755, mtime: 1700000100 },
        { pathname: 'dir/LongMixedCaseFileName.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: b64('iso9660-rr-joliet\n') },
        { pathname: 'dir/sym.txt', filetype: 'symlink', mode: 0o777, mtime: 1700000100, symlink: 'LongMixedCaseFileName.txt' },
      ],
    },
  },
  {
    id: 'format-mtree-xar-warc',
    category: 'specialized-archive-formats',
    unit: 'format-specialized',
    kind: 'probe-create-inspect',
    variants: ['mtree', 'xar', 'warc'],
    skipDataFormats: ['mtree'],
    inspectOptionsByFormat: { mtree: ['mtree:!checkfs'] },
    fixtures: ['mtree-sample.mtree', 'warc-sample.warc'],
    fixtureSkipData: ['mtree-sample.mtree'],
    fixtureOptions: { 'mtree-sample.mtree': ['mtree:!checkfs'] },
    spec: {
      format: 'xar',
      filters: [],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'format-shar-and-shardump-write',
    category: 'specialized-archive-formats',
    unit: 'format-specialized',
    kind: 'probe-create-validate',
    variantSpecs: {
      shar: {
        format: 'shar',
        filters: [],
        entries: [
          { pathname: 'notes.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: b64('plain text shar content\n') },
        ],
      },
      shardump: {
        format: 'shardump',
        filters: [],
        entries: SIMPLE_PORTABLE_ENTRIES,
      },
    },
  },
  {
    id: 'format-readonly-synthetic',
    category: 'specialized-archive-formats',
    unit: 'format-readonly',
    kind: 'probe-inspect-fixture',
    fixtures: [
      'readonly-lha-lh0.lzh',
      'readonly-cab-stored.cab',
      'readonly-rar4-stored.rar',
      'readonly-rar5-stored.rar',
      'readonly-rpm-gzip.rpm',
    ],
  },
  {
    id: 'format-empty-and-raw',
    category: 'specialized-archive-formats',
    unit: 'format-specialized',
    kind: 'probe-inspect-fixture',
    fixtures: ['empty.archive', 'raw-compressed.gz'],
    rawFixtures: ['raw-compressed.gz'],
  },
  {
    id: 'format-upstream-uu-corpus',
    category: 'specialized-archive-formats',
    unit: 'format-readonly',
    kind: 'upstream-uu-corpus',
  },
  {
    id: 'streaming-tiny-chunks-and-skip',
    category: 'streaming-and-chunk-boundaries',
    unit: 'core-stream',
    kind: 'probe-streaming-chunks',
    chunkSizes: [1, 3, 7, 13, 513],
    fixtures: ['sample-base.tar', 'sample-base.tar.gz', 'stacked.tar.gz.uu', 'zip-data-descriptor.zip', 'tar-gnu-sparse-10.tar'],
  },
  {
    id: 'streaming-large-and-bomb-bounds',
    category: 'streaming-and-chunk-boundaries',
    unit: 'core-stream',
    kind: 'probe-streaming-bounded',
    streamFixture: 'streaming-large-multi-mb.tar.gz',
    bombFixture: 'malformed-zip-bomb-high-ratio.zip',
    bombFixtures: ['malformed-zip-bomb-high-ratio.zip', 'malformed-gzip-bomb-high-ratio.tar.gz'],
    maxExpandBytes: 262144,
    chunkSizes: [13, 513, 16384],
  },
  {
    id: 'metadata-sparse-xattrs-fflags-acls',
    category: 'entry-metadata-and-sparse',
    unit: 'core-entry',
    kind: 'probe-create-inspect',
    fixtures: ['tar-gnu-sparse-10.tar'],
    spec: {
      format: 'pax',
      filters: [],
      entries: [
        {
          pathname: 'meta/rich.bin',
          filetype: 'file',
          mode: 0o640,
          uid: 1000,
          gid: 1000,
          uname: 'alice',
          gname: 'devs',
          mtime: 1700000100,
          mtimeNsec: 987654321,
          fflags: 'nodump',
          acl: 'user::rw-,user:bob:r--,group::r--,mask::r--,other::---',
          xattrs: [
            ['user.first', Buffer.from('value-one').toString('hex')],
            ['user.binary', Buffer.from([0x00, 0x01, 0xfe, 0xff]).toString('hex')],
          ],
          sparse: [[4096, 8], [16384, 8]],
          size: 32768,
          dataB64: Buffer.concat([Buffer.alloc(4096), Buffer.from('BLK1DATA'), Buffer.alloc(12280), Buffer.from('BLK2DATA'), Buffer.alloc(16376)]).toString('base64'),
        },
        {
          pathname: 'meta/dir/',
          filetype: 'dir',
          mode: 0o755,
          uid: 1000,
          gid: 1000,
          uname: 'alice',
          gname: 'devs',
          mtime: 1700000100,
          acl: 'user::rwx,group::r-x,other::r-x',
          aclDefault: 'user::rwx,group::r-x,other::---',
        },
      ],
    },
  },
  {
    id: 'core-linkresolver-and-readdisk',
    category: 'entry-metadata-and-sparse',
    unit: 'core-entry',
    kind: 'probe-linkresolver-readdisk',
  },
  {
    id: 'extract-disk-normal-workflow',
    category: 'entry-metadata-and-sparse',
    unit: 'core-entry',
    kind: 'probe-extract-normal',
    fixture: 'extract-normal-rich.tar',
  },
  {
    id: 'archive-match-patterns-and-time',
    category: 'archive-match-engine',
    unit: 'core-match',
    kind: 'probe-match',
    fixture: 'sample-base.tar',
    matchSpec: {
      includePatterns: ['dir/*.txt', 'missing-pattern.txt'],
      excludePatterns: ['*alpha*'],
      includeMtimeNewer: 1600000000,
    },
  },
  {
    id: 'bsdtar-cli-full-workflow',
    category: 'bsdtar-cli',
    unit: 'cli-bsdtar',
    kind: 'cli-bsdtar',
  },
  {
    id: 'bsdcpio-cli-full-workflow',
    category: 'bsdcpio-cli',
    unit: 'cli-bsdcpio',
    kind: 'cli-bsdcpio',
  },
  {
    id: 'bsdcat-cli-multi-filter',
    category: 'bsdcat-cli',
    unit: 'cli-bsdcat',
    kind: 'cli-bsdcat',
  },
  {
    id: 'bsdunzip-cli-full-workflow',
    category: 'bsdunzip-cli',
    unit: 'cli-bsdunzip',
    kind: 'cli-bsdunzip',
  },
  {
    id: 'security-path-traversal-hardening',
    category: 'security-and-extraction-hardening',
    unit: 'security-extract',
    kind: 'probe-extract-security',
    fixtures: [
      'traversal-dotdot.tar',
      'traversal-absolute.tar',
      'traversal-symlink-escape.tar',
      'traversal-symlink-abs.tar',
      'traversal-symlink-chained.tar',
      'traversal-dir-over-symlink.tar',
      'traversal-hardlink-escape.tar',
      'traversal-hardlink-abs.tar',
      'traversal-nul-path.tar',
      'traversal-zip-dotdot.zip',
      'traversal-zip-backslash.zip',
      'traversal-cpio-dotdot.cpio',
    ],
  },
  {
    id: 'security-cve-and-malformed-regressions',
    category: 'security-and-extraction-hardening',
    unit: 'security-parsers',
    kind: 'security-reject',
    strictRejectFixtures: [
      'malformed-cve-2026-15028-gnu.tar',
      'malformed-cve-2025-1632-empty.zip',
      'malformed-bad-tar-checksum.tar',
      'malformed-truncated-gzip.tar.gz',
      'malformed-zip-bad-crc.zip',
      'malformed-zip-size-mismatch.zip',
      'malformed-zip-bomb-header.zip',
      'malformed-7zip-truncated.7z',
      'malformed-rar5-truncated.rar',
      'malformed-cab-truncated.cab',
    ],
    boundedParityFixtures: [
      'malformed-cve-2026-15028-sun.tar',
      'malformed-bad-tar-octal.tar',
      'malformed-alloc-bomb.tar',
      'malformed-cpio-bad-crc.cpio',
    ],
  },
  {
    id: 'interop-bidirectional-and-determinism',
    category: 'bidirectional-interop-and-determinism',
    unit: 'interop',
    kind: 'interop-roundtrip',
    matrix: [
      { format: 'pax', filters: [], deterministic: true },
      { format: 'paxr', filters: [], deterministic: true },
      { format: 'ustar', filters: [], deterministic: true },
      { format: 'gnutar', filters: [], deterministic: true },
      { format: 'v7tar', filters: [], deterministic: true },
      { format: 'odc', filters: [], deterministic: true },
      { format: 'newc', filters: [], deterministic: true },
      { format: 'bin', filters: [], deterministic: true },
      { format: 'pwb', filters: [], deterministic: true },
      { format: 'zip', filters: [], deterministic: true },
      { format: '7zip', filters: [], deterministic: true },
      { format: 'arbsd', filters: [], deterministic: true },
      { format: 'argnu', filters: [], deterministic: true },
      { format: 'iso9660', filters: [], deterministic: false },
      { format: 'xar', filters: [], deterministic: false },
      { format: 'mtree', filters: [], deterministic: true, skipData: true, inspectOptions: ['mtree:!checkfs'] },
      { format: 'warc', filters: [], deterministic: false },
      { format: 'pax', filters: ['gzip'], deterministic: true },
      { format: 'pax', filters: ['bzip2'], deterministic: true },
      { format: 'pax', filters: ['xz'], deterministic: true },
      { format: 'pax', filters: ['lzma'], deterministic: true },
      { format: 'pax', filters: ['zstd'], deterministic: true },
      { format: 'pax', filters: ['lz4'], deterministic: true },
      { format: 'pax', filters: ['lzip'], deterministic: true },
      { format: 'ustar', filters: ['compress'], deterministic: true },
      { format: 'pax', filters: ['gzip', 'bzip2'], deterministic: true },
      { format: 'pax', filters: ['gzip', 'uuencode'], deterministic: true },
      { format: 'pax', filters: ['gzip', 'b64encode'], deterministic: true },
    ],
  },
]);

export const CURATED_UPSTREAM_UU_FIXTURES = Object.freeze([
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

export function buildCoverageSummary(cases) {
  const byCategory = new Map();
  for (const category of COVERAGE_CATEGORIES) byCategory.set(category, { cases: [], units: new Set() });
  for (const item of cases) {
    const bucket = byCategory.get(item.category);
    if (!bucket) throw new SetupError(`Unknown coverage category: ${item.category}`);
    bucket.cases.push(item.id);
    bucket.units.add(item.unit);
  }
  return COVERAGE_CATEGORIES.map(category => {
    const bucket = byCategory.get(category);
    return {
      category,
      implemented: bucket.cases.length > 0,
      cases: bucket.cases,
      units: [...bucket.units].sort(),
    };
  });
}

export function buildUnitsMap(cases) {
  const units = {};
  for (const item of cases) {
    if (!Object.hasOwn(units, item.unit)) units[item.unit] = { cases: [] };
    units[item.unit].cases.push(item.id);
  }
  return units;
}

export function validateManifest(manifest) {
  const fail = message => { throw new SetupError(message); };
  if (!isPlainObject(manifest) || manifest.version !== PINNED_REFERENCE.manifestVersion ||
      manifest.kind !== PINNED_REFERENCE.manifestKind) {
    fail('Invalid libarchive oracle manifest');
  }
  if (!isPlainObject(manifest.reference) ||
      manifest.reference.project !== PINNED_REFERENCE.project ||
      manifest.reference.version !== PINNED_REFERENCE.version ||
      manifest.reference.commit !== PINNED_REFERENCE.commit) {
    fail(`Oracle manifest does not pin ${PINNED_REFERENCE.project} ${PINNED_REFERENCE.version} (${PINNED_REFERENCE.commit})`);
  }
  if (!isPlainObject(manifest.provenance) ||
      manifest.provenance.kind !== 'c-reference-control' ||
      manifest.provenance.controlRuns !== 2 ||
      manifest.provenance.deterministic !== true) {
    fail('Oracle manifest does not carry verified two-run deterministic C control provenance');
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    fail('Oracle manifest has no cases');
  }
  const caseIds = new Set();
  for (const item of manifest.cases) {
    if (!isPlainObject(item) || !isNonEmptyString(item.id) || caseIds.has(item.id)) {
      fail('Invalid or duplicate oracle case id');
    }
    if (!isNonEmptyString(item.category) || !isNonEmptyString(item.unit) || !isNonEmptyString(item.expected)) {
      fail(`Oracle case ${item.id} is missing category, unit, or expected baseline file`);
    }
    caseIds.add(item.id);
  }
  if (!Array.isArray(manifest.coverage) || manifest.coverage.length < COVERAGE_CATEGORIES.length) {
    fail('Oracle manifest has incomplete category coverage');
  }
  const seenCategories = new Set();
  for (const entry of manifest.coverage) {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.category) || seenCategories.has(entry.category)) {
      fail('Invalid or duplicate oracle coverage entry');
    }
    seenCategories.add(entry.category);
    if (entry.implemented !== true || !Array.isArray(entry.cases) || entry.cases.length === 0) {
      fail(`Oracle coverage category ${entry.category} is not implemented`);
    }
    for (const id of entry.cases) {
      if (!caseIds.has(id)) fail(`Oracle coverage ${entry.category} references missing case ${id}`);
    }
  }
  for (const required of COVERAGE_CATEGORIES) {
    if (!seenCategories.has(required)) fail(`Oracle manifest missing required coverage category ${required}`);
  }
  if (!isPlainObject(manifest.units) || Object.keys(manifest.units).length === 0) {
    fail('Oracle manifest has no unit mappings');
  }
  for (const [unitId, mapping] of Object.entries(manifest.units)) {
    if (!isPlainObject(mapping) || !Array.isArray(mapping.cases) || mapping.cases.length === 0) {
      fail(`Oracle unit ${unitId} has no mapped cases`);
    }
    for (const id of mapping.cases) {
      if (!caseIds.has(id)) fail(`Oracle unit ${unitId} references missing case ${id}`);
    }
  }
  if (!isPlainObject(manifest.fixtures) || Object.keys(manifest.fixtures).length === 0) {
    fail('Oracle manifest has no fixture digest table');
  }
  return manifest;
}

export function fixtureDigestTable(fixtures) {
  const table = {};
  for (const name of Object.keys(fixtures).sort()) {
    table[name] = { bytes: fixtures[name].length, sha256: sha256(fixtures[name]) };
  }
  return table;
}
