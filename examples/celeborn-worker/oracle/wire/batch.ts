import { createHash } from 'node:crypto';
import { endianness } from 'node:os';
import { crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import lz4js from 'lz4js';
import parsePrometheusTextFormat from 'parse-prometheus-text-format';
import { RoaringBitmap32, roaringLibraryInitialize } from 'roaring-wasm';
import xxhashInit from 'xxhash-wasm';

const [, xxhash] = await Promise.all([roaringLibraryInitialize(), xxhashInit()]);

export function xxhash32(data: Uint8Array, seed = 0x9747b28c): number {
  return xxhash.h32Raw(data, seed) >>> 0;
}

export function encodeRoaringBitmap(values: Iterable<number>): Buffer {
  const bm = new RoaringBitmap32();
  try {
    for (const v of values) bm.add(v >>> 0);
    return Buffer.from(bm.serialize('portable'));
  } finally {
    bm.dispose();
  }
}

export function decodeRoaringBitmap(bytes: Uint8Array): Set<number> {
  const bm = RoaringBitmap32.deserialize('portable', bytes);
  try {
    return new Set(bm.toArray());
  } finally {
    bm.dispose();
  }
}

function lz4CompressBlock(src: Uint8Array, dst: Uint8Array): number {
  const hashTable = new Uint32Array(1 << 16);
  return lz4js.compressBlock(src, dst, 0, src.length, hashTable);
}

function lz4DecompressBlock(src: Uint8Array, dst: Uint8Array): number {
  return lz4js.decompressBlock(src, dst, 0, src.length, 0);
}

function lz4CompressBound(length: number): number {
  return lz4js.compressBound(length);
}

export interface CelebornBatch {
  mapId: number;
  attemptId: number;
  batchId: number;
  payload: Buffer;
}

export interface DigestMd5Response {
  response: string;
  expectedRspauth: string;
}

export interface PrometheusSample {
  name: string;
  labels: Record<string, string>;
  value: number | string;
}

const HOST_IS_BE = endianness() === 'BE';
const LZ4_MAGIC = Buffer.from('LZ4Block', 'ascii');
const ZSTD_MAGIC = Buffer.from('ZSTDBlock', 'ascii');

export function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function buildBatch(mapId: number, attemptId: number, batchId: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(16);
  if (HOST_IS_BE) {
    header.writeInt32BE(mapId, 0);
    header.writeInt32BE(attemptId, 4);
    header.writeInt32BE(batchId, 8);
    header.writeInt32BE(payload.length, 12);
  } else {
    header.writeInt32LE(mapId, 0);
    header.writeInt32LE(attemptId, 4);
    header.writeInt32LE(batchId, 8);
    header.writeInt32LE(payload.length, 12);
  }
  return Buffer.concat([header, payload]);
}

export function parseBatches(buffer: Buffer): CelebornBatch[] {
  const batches: CelebornBatch[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (offset + 16 > buffer.length) {
      throw new Error(`Truncated Celeborn batch header at offset ${offset}/${buffer.length}`);
    }
    const mapId = HOST_IS_BE ? buffer.readInt32BE(offset) : buffer.readInt32LE(offset);
    const attemptId = HOST_IS_BE ? buffer.readInt32BE(offset + 4) : buffer.readInt32LE(offset + 4);
    const batchId = HOST_IS_BE ? buffer.readInt32BE(offset + 8) : buffer.readInt32LE(offset + 8);
    const length = HOST_IS_BE ? buffer.readInt32BE(offset + 12) : buffer.readInt32LE(offset + 12);
    offset += 16;
    if (length < 0 || offset + length > buffer.length) {
      throw new Error(`Invalid Celeborn batch length ${length} at offset ${offset}/${buffer.length}`);
    }
    batches.push({ mapId, attemptId, batchId, payload: Buffer.from(buffer.subarray(offset, offset + length)) });
    offset += length;
  }
  return batches;
}

export function buildMapRecord(partitionId: number, attemptId: number, batchId: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(16);
  header.writeInt32BE(partitionId, 0);
  header.writeInt32BE(attemptId, 4);
  header.writeInt32BE(batchId, 8);
  header.writeInt32BE(payload.length, 12);
  return Buffer.concat([header, payload]);
}

export function parseMapRecords(buffer: Buffer): CelebornBatch[] {
  const records: CelebornBatch[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (offset + 16 > buffer.length) {
      throw new Error(`Truncated Celeborn map record header at offset ${offset}/${buffer.length}`);
    }
    const mapId = buffer.readInt32BE(offset);
    const attemptId = buffer.readInt32BE(offset + 4);
    const batchId = buffer.readInt32BE(offset + 8);
    const length = buffer.readInt32BE(offset + 12);
    offset += 16;
    if (length < 0 || offset + length > buffer.length) {
      throw new Error(`Invalid Celeborn map record length ${length} at offset ${offset}/${buffer.length}`);
    }
    records.push({ mapId, attemptId, batchId, payload: Buffer.from(buffer.subarray(offset, offset + length)) });
    offset += length;
  }
  return records;
}

export function deterministicPayload(tag: string, length: number): Buffer {
  const seed = Buffer.from(`celeborn-oracle:${tag}:`, 'utf8');
  const chunks: Buffer[] = [seed];
  let total = seed.length;
  let counter = 0;
  while (total < length) {
    const block = createHash('sha256').update(`${tag}:${counter}`).digest();
    const take = Math.min(block.length, length - total);
    chunks.push(block.subarray(0, take));
    total += take;
    counter += 1;
  }
  return Buffer.concat(chunks, length);
}

export function encodeCelebornLz4Block(plain: Buffer): Buffer {
  let body: Uint8Array = plain;
  let useLz4 = false;
  if (plain.length >= 13) {
    const dst = new Uint8Array(lz4CompressBound(plain.length));
    const compressedLen = lz4CompressBlock(plain, dst);
    if (compressedLen > 0 && compressedLen < plain.length) {
      body = dst.subarray(0, compressedLen);
      useLz4 = true;
    }
  }
  const header = Buffer.alloc(21);
  LZ4_MAGIC.copy(header, 0);
  header[8] = useLz4 ? 0x20 : 0x10;
  header.writeInt32LE(body.length, 9);
  header.writeInt32LE(plain.length, 13);
  header.writeUInt32LE(xxhash32(plain, 0x9747b28c), 17);
  return Buffer.concat([header, body]);
}

export function decodeCelebornLz4Block(block: Buffer): Buffer {
  if (block.length < 21 || !block.subarray(0, 8).equals(LZ4_MAGIC)) {
    throw new Error('Invalid Celeborn LZ4Block header');
  }
  const method = block[8];
  const compLen = block.readInt32LE(9);
  const plainLen = block.readInt32LE(13);
  const expectedCheck = block.readUInt32LE(17);
  if (compLen < 0 || plainLen < 0 || 21 + compLen > block.length) {
    throw new Error(`Invalid LZ4Block lengths: compLen=${compLen} plainLen=${plainLen} blockLen=${block.length}`);
  }
  const payload = block.subarray(21, 21 + compLen);
  let plain: Buffer;
  if (method === 0x10) {
    plain = Buffer.from(payload);
  } else if (method === 0x20) {
    const out = Buffer.alloc(plainLen);
    const written = lz4DecompressBlock(payload, out);
    if (written !== plainLen) {
      throw new Error(`LZ4Block decompressed length ${written} != expected ${plainLen}`);
    }
    plain = out;
  } else {
    throw new Error(`Unsupported LZ4Block compression method 0x${method.toString(16)}`);
  }
  const actualCheck = xxhash32(plain, 0x9747b28c);
  if (actualCheck !== expectedCheck) {
    throw new Error(
      `LZ4Block checksum mismatch: expected 0x${expectedCheck.toString(16)}, got 0x${actualCheck.toString(16)}`,
    );
  }
  return plain;
}

export function encodeCelebornZstdBlock(plain: Buffer): Buffer {
  const compressed = zstdCompressSync(plain);
  const useZstd = compressed.length < plain.length;
  const body = useZstd ? compressed : plain;
  const header = Buffer.alloc(22);
  ZSTD_MAGIC.copy(header, 0);
  header[9] = useZstd ? 0x30 : 0x10;
  header.writeInt32LE(body.length, 10);
  header.writeInt32LE(plain.length, 14);
  header.writeUInt32LE(crc32(plain) >>> 0, 18);
  return Buffer.concat([header, body]);
}

export function decodeCelebornZstdBlock(block: Buffer): Buffer {
  if (block.length < 22 || !block.subarray(0, 9).equals(ZSTD_MAGIC)) {
    throw new Error('Invalid Celeborn ZSTDBlock header');
  }
  const method = block[9];
  const compLen = block.readInt32LE(10);
  const plainLen = block.readInt32LE(14);
  const expectedCheck = block.readUInt32LE(18);
  if (compLen < 0 || plainLen < 0 || 22 + compLen > block.length) {
    throw new Error(`Invalid ZSTDBlock lengths: compLen=${compLen} plainLen=${plainLen} blockLen=${block.length}`);
  }
  const payload = block.subarray(22, 22 + compLen);
  let plain: Buffer;
  if (method === 0x10) {
    plain = Buffer.from(payload);
  } else if (method === 0x30) {
    plain = Buffer.from(zstdDecompressSync(payload));
  } else {
    throw new Error(`Unsupported ZSTDBlock compression method 0x${method.toString(16)}`);
  }
  if (plain.length !== plainLen) throw new Error(`ZSTDBlock length ${plain.length} != expected ${plainLen}`);
  const actualCheck = crc32(plain) >>> 0;
  if (actualCheck !== expectedCheck) {
    throw new Error(
      `ZSTDBlock CRC32 mismatch: expected 0x${expectedCheck.toString(16)}, got 0x${actualCheck.toString(16)}`,
    );
  }
  return plain;
}

export function parseDigestAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([a-zA-Z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    attributes[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
  }
  return attributes;
}

export function computeDigestMd5Hashes(
  usernameB64: string,
  passwordB64: string,
  realm: string,
  nonce: string,
  cnonce: string,
  nc: string,
  qop: string,
  digestUri: string,
): { response: string; rspauth: string } {
  const inner = createHash('md5').update(`${usernameB64}:${realm}:${passwordB64}`).digest();
  const ha1 = createHash('md5').update(Buffer.concat([inner, Buffer.from(`:${nonce}:${cnonce}`)])).digest('hex');
  const ha2 = createHash('md5').update(`AUTHENTICATE:${digestUri}`).digest('hex');
  const rspHa2 = createHash('md5').update(`:${digestUri}`).digest('hex');
  const response = createHash('md5').update(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`).digest('hex');
  const rspauth = createHash('md5').update(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${rspHa2}`).digest('hex');
  return { response, rspauth };
}

export function computeDigestMd5Response(challenge: string, appId: string, secret: string): DigestMd5Response {
  const attributes = parseDigestAttributes(challenge);
  const realm = attributes.realm ?? 'default';
  const nonce = attributes.nonce;
  if (!nonce) throw new Error(`DIGEST-MD5 challenge missing nonce: ${challenge}`);
  const qop = (attributes.qop ?? 'auth').split(',')[0];
  const cnonce = 'celebornoraclecnonce01';
  const nc = '00000001';
  const digestUri = 'null/default';
  const username = Buffer.from(appId, 'utf8').toString('base64');
  const password = Buffer.from(secret, 'utf8').toString('base64');
  const { response, rspauth } = computeDigestMd5Hashes(username, password, realm, nonce, cnonce, nc, qop, digestUri);
  return {
    response: `username="${username}",realm="${realm}",nonce="${nonce}",cnonce="${cnonce}",nc=${nc},qop=${qop},digest-uri="${digestUri}",response=${response},charset=utf-8`,
    expectedRspauth: rspauth,
  };
}

export function parsePrometheusMetrics(text: string): PrometheusSample[] {
  const normalized =
    text
      .split(/\r?\n/)
      .map(line => {
        const trimmed = line.trim();
        if (trimmed.startsWith('# HELP ')) {
          const rest = trimmed.slice(7).trim();
          if (rest && !rest.includes(' ')) return `# HELP ${rest} -`;
        }
        return line;
      })
      .join('\n') + '\n';
  const samples: PrometheusSample[] = [];
  for (const family of parsePrometheusTextFormat(normalized)) {
    for (const metric of family.metrics) {
      const parsed = Number(metric.value);
      samples.push({
        name: family.name,
        labels: metric.labels ?? {},
        value: Number.isFinite(parsed) ? parsed : metric.value,
      });
    }
  }
  return samples;
}

export function formatByteDiff(expected: Uint8Array, actual: Uint8Array, label = 'bytes'): string {
  const exp = Buffer.from(expected);
  const act = Buffer.from(actual);
  const minLen = Math.min(exp.length, act.length);
  let diffAt = minLen;
  for (let i = 0; i < minLen; i += 1) {
    if (exp[i] !== act[i]) {
      diffAt = i;
      break;
    }
  }
  const start = Math.max(0, diffAt - 8);
  const end = Math.min(Math.max(exp.length, act.length), diffAt + 24);
  return [
    `${label} mismatch: expected ${exp.length}B (sha256=${sha256(exp).slice(0, 16)}) vs actual ${act.length}B (sha256=${sha256(act).slice(0, 16)}); first diff at byte ${diffAt}`,
    `  expected[${start}..${Math.min(end, exp.length)}]: ${exp.subarray(start, Math.min(end, exp.length)).toString('hex')}`,
    `  actual  [${start}..${Math.min(end, act.length)}]: ${act.subarray(start, Math.min(end, act.length)).toString('hex')}`,
  ].join('\n');
}
