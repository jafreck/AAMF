import * as zlibModule from 'node:zlib';
import { gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';
import { MismatchError } from './errors.ts';
import type { ValidatorOptions } from './types.ts';
import { decodeUuencode, sha256 } from './util.ts';

const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC32_TABLE[index] = value >>> 0;
}

export function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isAllZero(buffer: Uint8Array): boolean {
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) return false;
  }
  return true;
}

function parseTarNumber(field: Buffer): number {
  if ((field[0] & 0x80) !== 0) {
    const negative = (field[0] & 0x40) !== 0;
    let value = negative ? -1n : 0n;
    const first = negative ? field[0] | 0x80 : field[0] & 0x7f;
    value = (value << 8n) | BigInt(first);
    for (let index = 1; index < field.length; index += 1) {
      value = (value << 8n) | BigInt(field[index]);
    }
    return Number(value);
  }
  const text = field.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`Invalid tar octal field: ${JSON.stringify(text)}`);
  return Number.parseInt(text, 8);
}

function verifyTarChecksum(header: Buffer): void {
  const stored = parseTarNumber(header.subarray(148, 156));
  let unsignedSum = 0;
  let signedSum = 0;
  for (let index = 0; index < 512; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : header[index];
    unsignedSum += byte;
    signedSum += byte < 128 ? byte : byte - 256;
  }
  if (stored !== unsignedSum && stored !== signedSum) {
    throw new Error(`Tar header checksum mismatch: stored=${stored}, unsigned=${unsignedSum}, signed=${signedSum}`);
  }
}

function validatePaxRecords(payload: Buffer): Array<[string, Buffer]> {
  let offset = 0;
  const records: Array<[string, Buffer]> = [];
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    if (space < 0) throw new Error('PAX extended header missing space delimiter');
    const lenText = payload.subarray(offset, space).toString('ascii');
    if (!/^[0-9]+$/.test(lenText)) throw new Error(`Invalid PAX record length: ${lenText}`);
    const length = Number.parseInt(lenText, 10);
    if (length <= space - offset + 1 || offset + length > payload.length) {
      throw new Error(`PAX record length out of bounds: ${length}`);
    }
    if (payload[offset + length - 1] !== 0x0a) {
      throw new Error('PAX record missing trailing newline');
    }
    const body = payload.subarray(space + 1, offset + length - 1);
    const eq = body.indexOf(0x3d);
    if (eq <= 0) throw new Error(`Invalid PAX key=value record: ${body.toString('latin1')}`);
    const key = body.subarray(0, eq).toString('utf8');
    const valueBytes = body.subarray(eq + 1);
    records.push([key, valueBytes]);
    offset += length;
  }
  return records;
}

export interface TarValidationResult {
  format: string;
  entries: number;
  sawPax: boolean;
  sawGlobalPax: boolean;
  sawGnu: boolean;
}

export function validateTar(buffer: Buffer, variant = 'pax', options: ValidatorOptions = {}): TarValidationResult {
  if (buffer.length < 1024 || buffer.length % 512 !== 0) {
    throw new Error(`Tar stream size ${buffer.length} is not a valid 512-byte multiple >= 1024`);
  }
  let offset = 0;
  let entries = 0;
  let sawPax = false;
  let sawGlobalPax = false;
  let sawGnu = false;
  let zeroBlocks = 0;
  let pendingPaxSize: number | null = null;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    offset += 512;
    if (isAllZero(header)) {
      zeroBlocks += 1;
      if (zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;
    verifyTarChecksum(header);
    const magicBytes = header.subarray(257, 263);
    const magic = magicBytes.toString('ascii');
    const version = header.subarray(263, 265).toString('ascii');
    if (variant === 'v7tar' && !isAllZero(magicBytes)) {
      throw new Error(`Expected all-zero magic for v7tar, got ${JSON.stringify(magic)}`);
    }
    if (
      (variant === 'ustar' || variant === 'pax' || variant === 'paxr') &&
      (magic !== 'ustar\0' || version !== '00')
    ) {
      throw new Error(
        `Expected ustar\\0 + 00 magic for ${variant}, got ${JSON.stringify(magic)}/${JSON.stringify(version)}`,
      );
    }
    if (variant === 'gnutar' && magic !== 'ustar ' && magic !== 'ustar\0') {
      throw new Error(`Expected GNU tar magic, got ${JSON.stringify(magic)}`);
    }
    const typeflag = String.fromCharCode(header[156]);
    const headerSize = parseTarNumber(header.subarray(124, 136));
    const dataSize = pendingPaxSize !== null && typeflag !== 'x' && typeflag !== 'g' ? pendingPaxSize : headerSize;
    if (typeflag !== 'x' && typeflag !== 'g') pendingPaxSize = null;
    if (dataSize < 0) throw new Error(`Negative tar entry size: ${dataSize}`);
    const padded = Math.ceil(dataSize / 512) * 512;
    if (offset + padded > buffer.length) {
      throw new Error(`Truncated tar entry payload: need ${padded} bytes at ${offset}, total ${buffer.length}`);
    }
    const payload = buffer.subarray(offset, offset + dataSize);
    offset += padded;
    if (typeflag === 'x' || typeflag === 'g') {
      sawPax = true;
      if (typeflag === 'g') sawGlobalPax = true;
      const records = validatePaxRecords(payload);
      if (typeflag === 'x') {
        const sizeRecord = records.find(([key]) => key === 'size');
        if (sizeRecord) {
          const sizeText = sizeRecord[1].toString('ascii');
          if (!/^[0-9]+$/.test(sizeText)) throw new Error(`Invalid PAX size record: ${JSON.stringify(sizeText)}`);
          pendingPaxSize = Number.parseInt(sizeText, 10);
        }
      }
    } else if (typeflag === 'L' || typeflag === 'K' || typeflag === 'S') {
      sawGnu = true;
    } else {
      entries += 1;
    }
  }
  if (zeroBlocks < 2) throw new Error('Tar archive missing double-zero EOF trailer');
  if (entries === 0) throw new Error('Tar archive contains no data entries');
  if (options.requirePax && !sawPax) throw new Error('Expected PAX extended header record');
  if (options.requireGnu && !sawGnu) throw new Error('Expected GNU tar extension header');
  return { format: variant, entries, sawPax, sawGlobalPax, sawGnu };
}

function parseStrictHex(buffer: Buffer, start: number, end: number, label: string): number {
  const text = buffer.subarray(start, end).toString('ascii');
  if (!/^[0-9a-fA-F]+$/.test(text)) throw new Error(`Invalid cpio hex ${label}: ${JSON.stringify(text)}`);
  return Number.parseInt(text, 16);
}

function parseStrictOctal(buffer: Buffer, start: number, end: number, label: string): number {
  const text = buffer.subarray(start, end).toString('ascii');
  if (!/^[0-7]+$/.test(text)) throw new Error(`Invalid cpio octal ${label}: ${JSON.stringify(text)}`);
  return Number.parseInt(text, 8);
}

export interface CpioValidationResult {
  format: string;
  entries: number;
}

export function validateCpio(buffer: Buffer, variant = 'newc'): CpioValidationResult {
  let offset = 0;
  let entries = 0;
  let sawTrailer = false;
  if (variant === 'newc' || variant === 'crc') {
    const expectedMagic = variant === 'crc' ? '070702' : '070701';
    while (offset + 110 <= buffer.length) {
      const magic = buffer.subarray(offset, offset + 6).toString('ascii');
      if (magic !== expectedMagic) {
        throw new Error(`Expected cpio ${expectedMagic} magic at ${offset}, got ${JSON.stringify(magic)}`);
      }
      const filesize = parseStrictHex(buffer, offset + 54, offset + 62, 'filesize');
      const namesize = parseStrictHex(buffer, offset + 94, offset + 102, 'namesize');
      const storedCheck = parseStrictHex(buffer, offset + 102, offset + 110, 'check');
      if (namesize < 1) throw new Error(`Invalid cpio namesize: ${namesize}`);
      const nameStart = offset + 110;
      const nameEnd = nameStart + namesize;
      if (nameEnd > buffer.length) throw new Error('Truncated cpio filename');
      if (buffer[nameEnd - 1] !== 0) throw new Error('CPIO filename missing trailing NUL');
      const name = buffer.subarray(nameStart, nameEnd - 1).toString('utf8');
      const dataStart = (nameEnd + 3) & ~3;
      const dataEnd = dataStart + filesize;
      if (dataEnd > buffer.length) throw new Error(`Truncated cpio payload for ${name}`);
      if (variant === 'crc' && filesize > 0) {
        let sum = 0;
        for (let cursor = dataStart; cursor < dataEnd; cursor += 1) sum = (sum + buffer[cursor]) >>> 0;
        if (sum !== storedCheck) {
          throw new Error(`CPIO CRC mismatch for ${name}: stored=${storedCheck}, computed=${sum}`);
        }
      }
      offset = (dataEnd + 3) & ~3;
      if (name === 'TRAILER!!!') {
        sawTrailer = true;
        break;
      }
      entries += 1;
    }
  } else if (variant === 'odc') {
    while (offset + 76 <= buffer.length) {
      const magic = buffer.subarray(offset, offset + 6).toString('ascii');
      if (magic !== '070707') throw new Error(`Expected cpio 070707 magic at ${offset}, got ${JSON.stringify(magic)}`);
      const namesize = parseStrictOctal(buffer, offset + 59, offset + 65, 'namesize');
      const filesize = parseStrictOctal(buffer, offset + 65, offset + 76, 'filesize');
      if (namesize < 1) throw new Error(`Invalid odc cpio namesize: ${namesize}`);
      const nameStart = offset + 76;
      const nameEnd = nameStart + namesize;
      const dataEnd = nameEnd + filesize;
      if (dataEnd > buffer.length) throw new Error('Truncated odc cpio entry');
      if (buffer[nameEnd - 1] !== 0) throw new Error('ODC cpio filename missing trailing NUL');
      const name = buffer.subarray(nameStart, nameEnd - 1).toString('utf8');
      offset = dataEnd;
      if (name === 'TRAILER!!!') {
        sawTrailer = true;
        break;
      }
      entries += 1;
    }
  } else if (variant === 'bin' || variant === 'pwb') {
    const le = buffer.length >= 2 && buffer.readUInt16LE(0) === 0o070707;
    const be = buffer.length >= 2 && buffer.readUInt16BE(0) === 0o070707;
    if (!le && !be) throw new Error(`Expected binary cpio 070707 magic for ${variant}`);
    const read16 = (pos: number): number => (le ? buffer.readUInt16LE(pos) : buffer.readUInt16BE(pos));
    while (offset + 26 <= buffer.length) {
      if (read16(offset) !== 0o070707) throw new Error(`Invalid binary cpio header magic at ${offset}`);
      const namesize = read16(offset + 20);
      const filesize = ((read16(offset + 22) << 16) | read16(offset + 24)) >>> 0;
      if (namesize < 1) throw new Error(`Invalid binary cpio namesize: ${namesize}`);
      const nameStart = offset + 26;
      const nameEnd = nameStart + namesize;
      const dataStart = nameEnd + (namesize % 2);
      const dataEnd = dataStart + filesize;
      if (dataEnd > buffer.length) throw new Error('Truncated binary cpio entry');
      if (buffer[nameEnd - 1] !== 0) throw new Error('Binary cpio filename missing trailing NUL');
      const name = buffer.subarray(nameStart, nameEnd - 1).toString('utf8');
      offset = dataEnd + (filesize % 2);
      if (name === 'TRAILER!!!') {
        sawTrailer = true;
        break;
      }
      entries += 1;
    }
  } else {
    throw new Error(`Unsupported cpio variant: ${variant}`);
  }
  if (!sawTrailer) throw new Error(`CPIO ${variant} archive missing TRAILER!!!`);
  return { format: variant, entries };
}

export interface ZipValidationItem {
  name: string;
  method: number;
  encrypted: boolean;
  uncompSize: number;
  sha256: string | null;
}

export interface ZipValidationResult {
  format: 'zip';
  entries: number;
  zip64: boolean;
  sawAes: boolean;
  sawDataDescriptor: boolean;
  items: ZipValidationItem[];
}

export function validateZip(buffer: Buffer, options: ValidatorOptions = {}): ZipValidationResult {
  let eocdOffset = -1;
  const searchStart = Math.max(0, buffer.length - 65557);
  for (let cursor = buffer.length - 22; cursor >= searchStart; cursor -= 1) {
    if (buffer.readUInt32LE(cursor) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(cursor + 20);
      if (cursor + 22 + commentLen === buffer.length) {
        eocdOffset = cursor;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP archive missing valid End of Central Directory (PK\\x05\\x06)');
  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdSize = buffer.readUInt32LE(eocdOffset + 12);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  let zip64 = false;
  let sawAes = false;
  const aesStrengths = new Set<number>();
  let sawDataDescriptor = false;
  if (eocdOffset >= 20 && buffer.readUInt32LE(eocdOffset - 20) === 0x07064b50) {
    zip64 = true;
    const z64EocdOffset = Number(buffer.readBigUInt64LE(eocdOffset - 12));
    if (
      z64EocdOffset < 0 ||
      z64EocdOffset + 56 > buffer.length ||
      buffer.readUInt32LE(z64EocdOffset) !== 0x06064b50
    ) {
      throw new Error('ZIP64 EOCD locator points to invalid ZIP64 EOCD record');
    }
    totalEntries = Number(buffer.readBigUInt64LE(z64EocdOffset + 32));
    cdSize = Number(buffer.readBigUInt64LE(z64EocdOffset + 40));
    cdOffset = Number(buffer.readBigUInt64LE(z64EocdOffset + 48));
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > eocdOffset) {
    throw new Error(`ZIP central directory (${cdOffset}+${cdSize}) extends past EOCD (${eocdOffset})`);
  }
  let cursor = cdOffset;
  const parsed: ZipValidationItem[] = [];
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at index ${index}`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const storedCrc = buffer.readUInt32LE(cursor + 16);
    let compSize = buffer.readUInt32LE(cursor + 20);
    let uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    let localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const extra = buffer.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);
    cursor += 46 + nameLen + extraLen + commentLen;
    if ((flags & 0x0008) !== 0) sawDataDescriptor = true;
    let exPos = 0;
    while (exPos + 4 <= extra.length) {
      const tag = extra.readUInt16LE(exPos);
      const size = extra.readUInt16LE(exPos + 2);
      if (tag === 0x0001) {
        zip64 = true;
        let fieldPos = exPos + 4;
        if (uncompSize === 0xffffffff && fieldPos + 8 <= exPos + 4 + size) {
          uncompSize = Number(extra.readBigUInt64LE(fieldPos));
          fieldPos += 8;
        }
        if (compSize === 0xffffffff && fieldPos + 8 <= exPos + 4 + size) {
          compSize = Number(extra.readBigUInt64LE(fieldPos));
          fieldPos += 8;
        }
        if (localOffset === 0xffffffff && fieldPos + 8 <= exPos + 4 + size) {
          localOffset = Number(extra.readBigUInt64LE(fieldPos));
        }
      } else if (tag === 0x9901) {
        if (size < 7 || exPos + 4 + size > extra.length) {
          throw new Error(`Invalid WinZip AES extra field length ${size} for ${name}`);
        }
        const vendor = extra.subarray(exPos + 6, exPos + 8).toString('ascii');
        const strength = extra[exPos + 8];
        if (vendor !== 'AE' || (strength !== 1 && strength !== 2 && strength !== 3)) {
          throw new Error(`Invalid WinZip AES extra field metadata for ${name}`);
        }
        if (method !== 99) {
          throw new Error(`WinZip AES entry ${name} must use compression method 99, got ${method}`);
        }
        sawAes = true;
        aesStrengths.add(strength);
      }
      exPos += 4 + size;
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for ${name} at ${localOffset}`);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buffer.length) {
      throw new Error(`Truncated ZIP entry payload for ${name}`);
    }
    const rawData = buffer.subarray(dataStart, dataStart + compSize);
    const encrypted = (flags & 0x0001) !== 0;
    let payloadSha256: string | null = null;
    if (!encrypted && (method === 0 || method === 8)) {
      const decoded = method === 0 ? rawData : inflateRawSync(rawData);
      if (decoded.length !== uncompSize) {
        throw new Error(`ZIP uncompressed length mismatch for ${name}: expected ${uncompSize}, got ${decoded.length}`);
      }
      const computedCrc = crc32(decoded);
      if (computedCrc !== storedCrc) {
        throw new Error(`ZIP CRC32 mismatch for ${name}: stored=${storedCrc}, computed=${computedCrc}`);
      }
      payloadSha256 = sha256(decoded);
    }
    parsed.push({ name, method, encrypted, uncompSize, sha256: payloadSha256 });
  }
  if (cursor !== cdOffset + cdSize) {
    throw new Error(`ZIP central directory length mismatch: parsed ${cursor - cdOffset}, declared ${cdSize}`);
  }
  if (options.requireZip64 && !zip64) throw new Error('Expected ZIP64 records in ZIP archive');
  if (options.requireAes && !sawAes) throw new Error('Expected WinZip AES (0x9901) extra field in encrypted ZIP');
  if (options.expectedAesStrength !== undefined && !aesStrengths.has(options.expectedAesStrength)) {
    throw new Error(`Expected WinZip AES strength ${options.expectedAesStrength}, saw [${[...aesStrengths].join(',')}]`);
  }
  if (options.requireDataDescriptor && !sawDataDescriptor) {
    throw new Error('Expected ZIP data descriptor flag (bit 3)');
  }
  if (options.expectedMethod !== undefined && !parsed.some(item => item.method === options.expectedMethod)) {
    throw new Error(
      `Expected ZIP compression method ${options.expectedMethod}, saw [${parsed.map(i => i.method).join(',')}]`,
    );
  }
  return { format: 'zip', entries: parsed.length, zip64, sawAes, sawDataDescriptor, items: parsed };
}

export function validateAr(buffer: Buffer, variant = 'arbsd'): { format: string; entries: number } {
  if (buffer.length < 8 || buffer.subarray(0, 8).toString('ascii') !== '!<arch>\n') {
    throw new Error('AR archive missing !<arch>\\n header');
  }
  let offset = 8;
  let entries = 0;
  while (offset + 60 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 60);
    if (header.subarray(58, 60).toString('ascii') !== '`\n') {
      throw new Error(`Invalid AR member trailer at offset ${offset}`);
    }
    const sizeText = header.subarray(48, 58).toString('ascii').trim();
    if (!/^[0-9]+$/.test(sizeText)) throw new Error(`Invalid AR member size: ${sizeText}`);
    const size = Number.parseInt(sizeText, 10);
    offset += 60 + size + (size % 2);
    if (offset > buffer.length) throw new Error('Truncated AR member payload');
    entries += 1;
  }
  if (entries === 0) throw new Error('AR archive has no members');
  return { format: variant, entries };
}

export function validateIso9660(
  buffer: Buffer,
  options: ValidatorOptions = {},
): { format: 'iso9660'; sectors: number; sawJoliet: boolean } {
  if (buffer.length < 18 * 2048 || buffer.length % 2048 !== 0) {
    throw new Error(`ISO-9660 image length ${buffer.length} is not a valid 2048-byte sector multiple`);
  }
  let sawPrimary = false;
  let sawJoliet = false;
  let sawTerminator = false;
  for (let sector = 16; (sector + 1) * 2048 <= buffer.length && sector < 64; sector += 1) {
    const base = sector * 2048;
    const type = buffer[base];
    const id = buffer.subarray(base + 1, base + 6).toString('ascii');
    if (id !== 'CD001') break;
    if (type === 1) sawPrimary = true;
    if (type === 2) {
      const esc = buffer.subarray(base + 88, base + 91).toString('ascii');
      if (esc === '%/@' || esc === '%/C' || esc === '%/E') sawJoliet = true;
    }
    if (type === 255) {
      sawTerminator = true;
      break;
    }
  }
  if (!sawPrimary || !sawTerminator) {
    throw new Error(`ISO-9660 missing volume descriptors (primary=${sawPrimary}, terminator=${sawTerminator})`);
  }
  if (options.requireJoliet && !sawJoliet) {
    throw new Error('ISO-9660 image missing Joliet Supplementary Volume Descriptor');
  }
  return { format: 'iso9660', sectors: buffer.length / 2048, sawJoliet };
}

export function validate7zip(buffer: Buffer): { format: '7zip'; major: number; minor: number } {
  const sig = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
  if (buffer.length < 32 || !buffer.subarray(0, 6).equals(sig)) {
    throw new Error('7-Zip archive missing 37 7a bc af 27 1c signature');
  }
  const storedCrc = buffer.readUInt32LE(8);
  const computedCrc = crc32(buffer.subarray(12, 32));
  if (storedCrc !== computedCrc) {
    throw new Error(`7-Zip StartHeader CRC mismatch: stored=${storedCrc}, computed=${computedCrc}`);
  }
  const nextOffset = Number(buffer.readBigUInt64LE(12));
  const nextSize = Number(buffer.readBigUInt64LE(20));
  const nextCrc = buffer.readUInt32LE(28);
  if (32 + nextOffset + nextSize > buffer.length) {
    throw new Error('7-Zip NextHeader extends past end of file');
  }
  if (nextSize > 0) {
    const actualNextCrc = crc32(buffer.subarray(32 + nextOffset, 32 + nextOffset + nextSize));
    if (actualNextCrc !== nextCrc) {
      throw new Error(`7-Zip NextHeader CRC mismatch: stored=${nextCrc}, computed=${actualNextCrc}`);
    }
  }
  return { format: '7zip', major: buffer[6], minor: buffer[7] };
}

export function validateXar(buffer: Buffer): { format: 'xar'; tocLength: number } {
  if (buffer.length < 28 || buffer.subarray(0, 4).toString('ascii') !== 'xar!') {
    throw new Error('XAR archive missing xar! magic');
  }
  const headerSize = buffer.readUInt16BE(4);
  const tocCompressedLen = Number(buffer.readBigUInt64BE(8));
  const tocUncompressedLen = Number(buffer.readBigUInt64BE(16));
  if (headerSize < 28 || headerSize + tocCompressedLen > buffer.length) {
    throw new Error('XAR header or TOC length out of bounds');
  }
  const tocBytes = inflateSync(buffer.subarray(headerSize, headerSize + tocCompressedLen));
  const tocXml = tocBytes.toString('utf8');
  if (tocBytes.length !== tocUncompressedLen || !tocXml.includes('<xar>') || !tocXml.includes('<toc>')) {
    throw new Error('XAR decompressed TOC is not valid <xar><toc> XML');
  }
  return { format: 'xar', tocLength: tocBytes.length };
}

export function validateMtree(buffer: Buffer): { format: 'mtree'; lines: number } {
  const text = buffer.toString('utf8');
  const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (!lines[0]?.startsWith('#mtree')) throw new Error('MTREE output missing #mtree header');
  if (lines.length < 2) throw new Error('MTREE output contains no entries');
  return { format: 'mtree', lines: lines.length };
}

export function validateShar(buffer: Buffer): { format: 'shar'; bytes: number } {
  const text = buffer.toString('utf8');
  if (!text.startsWith('#!/bin/sh') || !text.includes('exit')) {
    throw new Error('SHAR output missing #!/bin/sh header or exit footer');
  }
  return { format: 'shar', bytes: buffer.length };
}

export function validateWarc(buffer: Buffer): { format: 'warc'; bytes: number } {
  const text = buffer.toString('utf8');
  if (!/^WARC\/1\.[01]\r\n/.test(text) || !text.includes('WARC-Type:')) {
    throw new Error('WARC output missing valid WARC/1.x record headers');
  }
  const lenMatch = /\r\nContent-Length:\s*([0-9]+)\r\n/i.exec(text);
  if (!lenMatch) throw new Error('WARC output missing numeric Content-Length header');
  return { format: 'warc', bytes: buffer.length };
}

export function unwrapFilter(buffer: Buffer, filter: string): { validated: true; inner: Buffer | null } {
  if (filter === 'none') return { validated: true, inner: buffer };
  if (filter === 'gzip') {
    if (buffer.length < 18 || buffer[0] !== 0x1f || buffer[1] !== 0x8b || buffer[2] !== 0x08) {
      throw new Error('Invalid gzip header magic');
    }
    return { validated: true, inner: gunzipSync(buffer) };
  }
  if (filter === 'bzip2') {
    if (
      buffer.length < 14 ||
      buffer.subarray(0, 3).toString('ascii') !== 'BZh' ||
      buffer[3] < 0x31 ||
      buffer[3] > 0x39
    ) {
      throw new Error('Invalid bzip2 header magic');
    }
    const blockMagic = buffer.subarray(4, 10);
    const isBlock = blockMagic.equals(Buffer.from([0x31, 0x41, 0x59, 0x26, 0x53, 0x59]));
    const isEmpty = blockMagic.equals(Buffer.from([0x17, 0x72, 0x45, 0x38, 0x50, 0x90]));
    if (!isBlock && !isEmpty) throw new Error('Invalid bzip2 block or end-of-stream magic');
    return { validated: true, inner: null };
  }
  if (filter === 'xz') {
    const magic = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
    let end = buffer.length;
    while (
      end >= 32 &&
      buffer[end - 4] === 0 &&
      buffer[end - 3] === 0 &&
      buffer[end - 2] === 0 &&
      buffer[end - 1] === 0
    ) {
      end -= 4;
    }
    if (
      end < 32 ||
      !buffer.subarray(0, 6).equals(magic) ||
      buffer[end - 2] !== 0x59 ||
      buffer[end - 1] !== 0x5a
    ) {
      throw new Error('Invalid XZ stream header or footer magic');
    }
    const headerCrc = buffer.readUInt32LE(8);
    if (headerCrc !== crc32(buffer.subarray(6, 8))) throw new Error('Invalid XZ stream header CRC32');
    const footerCrc = buffer.readUInt32LE(end - 12);
    if (footerCrc !== crc32(buffer.subarray(end - 8, end - 2))) {
      throw new Error('Invalid XZ stream footer CRC32');
    }
    return { validated: true, inner: null };
  }
  if (filter === 'lzma') {
    if (buffer.length < 14 || buffer[0] >= 225) throw new Error('Invalid legacy LZMA header');
    const dictSize = buffer.readUInt32LE(1);
    if (dictSize === 0) throw new Error('Invalid legacy LZMA dictionary size');
    return { validated: true, inner: null };
  }
  if (filter === 'lzip') {
    if (buffer.length < 36 || buffer.subarray(0, 4).toString('ascii') !== 'LZIP' || buffer[4] !== 1) {
      throw new Error('Invalid lzip header magic');
    }
    const memberSize = Number(buffer.readBigUInt64LE(buffer.length - 8));
    if (memberSize <= 0 || memberSize > buffer.length) {
      throw new Error(`Invalid lzip trailer member size: ${memberSize}`);
    }
    return { validated: true, inner: null };
  }
  if (filter === 'lzop') {
    const magic = Buffer.from([0x89, 0x4c, 0x5a, 0x4f, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buffer.length < 24 || !buffer.subarray(0, 9).equals(magic)) {
      throw new Error('Invalid lzop header magic');
    }
    const version = buffer.readUInt16BE(9);
    if (version < 0x0900) throw new Error(`Invalid lzop header version: 0x${version.toString(16)}`);
    return { validated: true, inner: null };
  }
  if (filter === 'zstd') {
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
    if (buffer.length < 9 || !buffer.subarray(0, 4).equals(magic)) {
      throw new Error('Invalid zstd frame magic');
    }
    const inner = typeof zlibModule.zstdDecompressSync === 'function' ? zlibModule.zstdDecompressSync(buffer) : null;
    return { validated: true, inner };
  }
  if (filter === 'lz4') {
    const magic = Buffer.from([0x04, 0x22, 0x4d, 0x18]);
    if (buffer.length < 11 || !buffer.subarray(0, 4).equals(magic)) {
      throw new Error('Invalid LZ4 frame magic');
    }
    const flg = buffer[4];
    if (((flg >> 6) & 0x03) !== 1) throw new Error('Invalid LZ4 frame version bits');
    return { validated: true, inner: null };
  }
  if (filter === 'compress') {
    if (buffer.length < 3 || buffer[0] !== 0x1f || buffer[1] !== 0x9d) {
      throw new Error('Invalid UNIX compress (.Z) header magic');
    }
    const maxBits = buffer[2] & 0x1f;
    if (maxBits < 9 || maxBits > 16) throw new Error(`Invalid UNIX compress max bits: ${maxBits}`);
    return { validated: true, inner: null };
  }
  if (filter === 'uuencode') {
    const text = buffer.toString('utf8');
    if (!/^begin\s+[0-7]{3,4}\s+/m.test(text) || !/\nend\s*$/m.test(text)) {
      throw new Error('Invalid uuencode framing');
    }
    return { validated: true, inner: decodeUuencode(text) };
  }
  if (filter === 'b64encode') {
    const text = buffer.toString('utf8');
    const match = /^begin-base64\s+[0-7]{3,4}\s+\S+\r?\n([\s\S]*?)\r?\n====\s*$/m.exec(text);
    if (!match) throw new Error('Invalid base64 archive framing');
    return { validated: true, inner: Buffer.from(match[1].replace(/\s+/g, ''), 'base64') };
  }
  throw new Error(`Unsupported filter validator: ${filter}`);
}

export function validateArchiveBytes(
  buffer: Buffer,
  format: string,
  filters: readonly string[] = [],
  caseId?: string,
  phaseId?: string,
  options: ValidatorOptions = {},
): Record<string, unknown> {
  try {
    let current = buffer;
    for (let index = filters.length - 1; index >= 0; index -= 1) {
      const filter = filters[index];
      if (!filter || filter === 'none') continue;
      const result = unwrapFilter(current, filter);
      if (result.inner === null) return { format, filters: [...filters], outerFilterValidated: filter };
      current = result.inner;
    }
    if (format === 'raw') {
      if (current.length === 0) throw new Error('Raw format payload is empty');
      return { format: 'raw', bytes: current.length };
    }
    if (format === 'pax' || format === 'paxr' || format === 'ustar' || format === 'gnutar' || format === 'v7tar') {
      return { ...validateTar(current, format, options) };
    }
    if (format === 'odc' || format === 'newc' || format === 'crc' || format === 'bin' || format === 'pwb') {
      return { ...validateCpio(current, format) };
    }
    if (format === 'zip') return { ...validateZip(current, options) };
    if (format === 'arbsd' || format === 'argnu') return { ...validateAr(current, format) };
    if (format === 'iso9660') return { ...validateIso9660(current, options) };
    if (format === '7zip') return { ...validate7zip(current) };
    if (format === 'xar') return { ...validateXar(current) };
    if (format === 'mtree') return { ...validateMtree(current) };
    if (format === 'shar' || format === 'shardump') return { ...validateShar(current) };
    if (format === 'warc') return { ...validateWarc(current) };
    throw new Error(`No binary validator defined for format: ${format}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new MismatchError(`Binary validation failed for ${format} [${filters.join(',')}]: ${message}`, {
      caseId,
      phaseId,
    });
  }
}
