import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { SaxesParser } from '../generated/vendor.mjs';
import { verifyAwsV4Request } from './aws-sigv4.ts';

export const DEFAULT_MOCK_S3_CREDENTIALS: Readonly<Record<string, string>> = Object.freeze({
  'oracle-access-key': 'oracle-secret-key',
});

export interface MockS3Spec {
  port?: number;
  credentials?: Readonly<Record<string, string>>;
  requireAuth?: boolean;
}

export interface MockS3Object {
  data: Buffer;
  etag: string;
  lastModified: string;
}

export interface MockS3Stats {
  multipartInitiated: number;
  partsUploaded: number;
  multipartCompleted: number;
  multipartAborted: number;
  singlePuts: number;
  gets: number;
  deletes: number;
  objectKeys: string[];
  objects: Map<string, MockS3Object>;
}

export interface MockS3Handle {
  port: number;
  reset(): void;
  stats(): MockS3Stats;
  close(): Promise<void>;
}

interface MultipartPart {
  data: Buffer;
  etag: string;
  lastModified: string;
}

interface MultipartUpload {
  bucket: string;
  key: string;
  fullKey: string;
  parts: Map<number, MultipartPart>;
}

interface MockS3State {
  objects: Map<string, MockS3Object>;
  uploads: Map<string, MultipartUpload>;
  nextUploadId: number;
  multipartInitiated: number;
  partsUploaded: number;
  multipartCompleted: number;
  multipartAborted: number;
  singlePuts: number;
  gets: number;
  deletes: number;
}

interface CompletePart {
  partNumber: number;
  etag: string;
}

function md5Hex(buffer: Buffer): string {
  return createHash('md5').update(buffer).digest('hex');
}

function headerString(value: string | string[] | undefined): string {
  if (value === undefined) return '';
  return Array.isArray(value) ? value.join(',') : value;
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function normalizeEtag(raw: string): string {
  return raw.trim().replace(/^"+|"+$/g, '');
}

function parseXmlRecords(xmlText: string, recordTag: string): Array<Record<string, string>> | null {
  const parser = new SaxesParser({ xmlns: false });
  const records: Array<Record<string, string>> = [];
  const stack: string[] = [];
  let currentRecord: Record<string, string> | null = null;
  let currentField: string | null = null;
  let currentText = '';
  let failed = false;

  parser.on('error', () => {
    failed = true;
  });
  parser.on('opentag', tag => {
    const name = tag.name.toLowerCase();
    stack.push(name);
    if (name === recordTag) {
      currentRecord = {};
    } else if (currentRecord && stack.length >= 2 && stack[stack.length - 2] === recordTag) {
      currentField = name;
      currentText = '';
    }
  });
  parser.on('text', text => {
    if (currentField !== null) currentText += text;
  });
  parser.on('closetag', tag => {
    const name = tag.name.toLowerCase();
    if (currentRecord && currentField === name) {
      currentRecord[currentField] = currentText;
      currentField = null;
      currentText = '';
    } else if (name === recordTag && currentRecord) {
      records.push(currentRecord);
      currentRecord = null;
    }
    stack.pop();
  });

  try {
    parser.write(xmlText).close();
  } catch {
    return null;
  }
  return failed ? null : records;
}

function parseCompleteMultipartParts(xmlText: string): CompletePart[] | null {
  const records = parseXmlRecords(xmlText, 'part');
  if (!records) return null;
  const parts: CompletePart[] = [];
  for (const record of records) {
    const rawNum = record.partnumber?.trim();
    const rawEtag = record.etag?.trim();
    if (!rawNum || !rawEtag) return null;
    const partNumber = Number(rawNum);
    if (!Number.isInteger(partNumber) || partNumber < 1) return null;
    parts.push({ partNumber, etag: normalizeEtag(rawEtag) });
  }
  return parts;
}

function parseDeleteObjectsKeys(xmlText: string): string[] | null {
  const records = parseXmlRecords(xmlText, 'object');
  if (!records) return null;
  const keys: string[] = [];
  for (const record of records) {
    if (record.key === undefined) return null;
    keys.push(record.key);
  }
  return keys;
}

function decodeAwsChunkedPayload(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const crlf = raw.indexOf('\r\n', offset);
    if (crlf < 0) return raw;
    const headerLine = raw.subarray(offset, crlf).toString('ascii');
    const semi = headerLine.indexOf(';');
    const sizeHex = (semi >= 0 ? headerLine.slice(0, semi) : headerLine).trim();
    const size = Number.parseInt(sizeHex, 16);
    if (!Number.isInteger(size) || size < 0) return raw;
    offset = crlf + 2;
    if (size === 0) break;
    if (offset + size > raw.length) return raw;
    parts.push(raw.subarray(offset, offset + size));
    offset += size;
    if (raw[offset] === 0x0d && raw[offset + 1] === 0x0a) offset += 2;
  }
  return Buffer.concat(parts);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (chunk: Uint8Array | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

function decodePayload(req: IncomingMessage, raw: Buffer): Buffer {
  const shaHeader = headerString(req.headers['x-amz-content-sha256']);
  const contentEncoding = headerString(req.headers['content-encoding']).toLowerCase();
  if (shaHeader.startsWith('STREAMING-AWS4-HMAC-SHA256-PAYLOAD') || contentEncoding.includes('aws-chunked')) {
    return decodeAwsChunkedPayload(raw);
  }
  return raw;
}

function parsePath(rawUrl: string): { bucket: string; key: string; searchParams: URLSearchParams } {
  const parsed = new URL(rawUrl, 'http://127.0.0.1');
  const trimmed = parsed.pathname.replace(/^\/+/, '');
  const slash = trimmed.indexOf('/');
  const bucket = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const key = slash === -1 ? '' : decodeURIComponent(trimmed.slice(slash + 1));
  return { bucket, key, searchParams: parsed.searchParams };
}

function createEmptyState(): MockS3State {
  return {
    objects: new Map(),
    uploads: new Map(),
    nextUploadId: 1,
    multipartInitiated: 0,
    partsUploaded: 0,
    multipartCompleted: 0,
    multipartAborted: 0,
    singlePuts: 0,
    gets: 0,
    deletes: 0,
  };
}

function sendXml(res: ServerResponse, status: number, xml: string): void {
  res.writeHead(status, { 'content-type': 'application/xml' });
  res.end(xml);
}

export async function startMockS3(spec: MockS3Spec = {}): Promise<MockS3Handle> {
  let state = createEmptyState();
  const credentials = spec.credentials ?? DEFAULT_MOCK_S3_CREDENTIALS;
  const requireAuth = Boolean(spec.requireAuth);

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const rawUrl = req.url ?? '/';
      const { bucket, key, searchParams } = parsePath(rawUrl);
      const fullKey = `${bucket}/${key}`;
      const method = req.method ?? 'GET';
      const rawBody = await readBody(req);
      const authHeader = headerString(req.headers.authorization).trim();
      if (!authHeader && requireAuth) {
        sendXml(res, 403, '<Error><Code>AccessDenied</Code><Message>Missing Authorization header</Message></Error>');
        return;
      }
      if (authHeader) {
        if (authHeader.startsWith('AWS4-HMAC-SHA256')) {
          const verified = verifyAwsV4Request({
            method,
            rawUrl,
            headers: req.headers,
            rawBody,
            credentials,
          });
          if (!verified.ok) {
            sendXml(
              res,
              403,
              `<Error><Code>${escapeXml(verified.code)}</Code><Message>${escapeXml(verified.message)}</Message></Error>`,
            );
            return;
          }
        } else {
          const isValidAwsV2 = /^AWS\s+[^:\s]+:[^:\s]+$/.test(authHeader);
          const isValidOss = /^OSS4?(?:\s+|-HMAC-SHA256\s+)/i.test(authHeader);
          if (!isValidAwsV2 && !isValidOss) {
            sendXml(res, 403, '<Error><Code>InvalidSecurity</Code><Message>Malformed Authorization header</Message></Error>');
            return;
          }
        }
      }
      const isOss =
        /^OSS4?(?:\s|-)/i.test(authHeader) ||
        headerString(req.headers['user-agent']).toLowerCase().includes('aliyun');
      const xmlNs = isOss ? '' : ' xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';

      if (!key) {
        if (method === 'HEAD') {
          res.writeHead(200);
          res.end();
          return;
        }
        if (method === 'POST' && searchParams.has('delete')) {
          const keys = parseDeleteObjectsKeys(decodePayload(req, rawBody).toString('utf8'));
          if (!keys || keys.length === 0) {
            sendXml(res, 400, '<Error><Code>MalformedXML</Code><Message>Delete request contained no valid object keys</Message></Error>');
            return;
          }
          const deletedXml = keys.map(targetKey => {
            state.objects.delete(`${bucket}/${targetKey}`);
            state.deletes += 1;
            return `<Deleted><Key>${escapeXml(targetKey)}</Key></Deleted>`;
          });
          sendXml(res, 200, `<?xml version="1.0" encoding="UTF-8"?><DeleteResult${xmlNs}>${deletedXml.join('')}</DeleteResult>`);
          return;
        }
        if (method === 'GET') {
          const prefix = searchParams.get('prefix') ?? '';
          const delimiter = searchParams.get('delimiter') ?? '';
          const isV2 = searchParams.get('list-type') === '2';
          const continuationToken = isV2 ? (searchParams.get('continuation-token') ?? '') : '';
          const startAfter = isV2 ? (searchParams.get('start-after') ?? '') : (searchParams.get('marker') ?? '');
          const cursor = continuationToken || startAfter;
          const rawMaxKeys = Number(searchParams.get('max-keys') ?? '1000');
          const maxKeys = Number.isInteger(rawMaxKeys) && rawMaxKeys >= 0 ? rawMaxKeys : 1000;

          const matching: Array<{ key: string; size: number; etag: string; lastModified: string }> = [];
          const commonPrefixes = new Set<string>();
          for (const [objKey, obj] of state.objects) {
            if (!objKey.startsWith(`${bucket}/`)) continue;
            const rel = objKey.slice(bucket.length + 1);
            if (!rel.startsWith(prefix) || (cursor && rel <= cursor)) continue;
            if (delimiter) {
              const delimIdx = rel.slice(prefix.length).indexOf(delimiter);
              if (delimIdx >= 0) {
                commonPrefixes.add(prefix + rel.slice(prefix.length, prefix.length + delimIdx + delimiter.length));
                continue;
              }
            }
            matching.push({ key: rel, size: obj.data.length, etag: obj.etag, lastModified: obj.lastModified });
          }
          matching.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
          const truncated = matching.length > maxKeys;
          const page = truncated ? matching.slice(0, maxKeys) : matching;
          const nextToken = truncated && page.length > 0 ? page[page.length - 1].key : '';
          const sortedPrefixes = [...commonPrefixes].sort();
          const itemsXml = page
            .map(
              item =>
                `<Contents><Key>${escapeXml(item.key)}</Key><LastModified>${escapeXml(item.lastModified)}</LastModified><ETag>&quot;${item.etag}&quot;</ETag><Size>${item.size}</Size><StorageClass>STANDARD</StorageClass><Owner><ID>oracle</ID><DisplayName>oracle</DisplayName></Owner></Contents>`,
            )
            .join('');
          const prefixesXml = sortedPrefixes
            .map(p => `<CommonPrefixes><Prefix>${escapeXml(p)}</Prefix></CommonPrefixes>`)
            .join('');
          const extraV2 = isV2
            ? `${continuationToken ? `<ContinuationToken>${escapeXml(continuationToken)}</ContinuationToken>` : ''}<KeyCount>${page.length + sortedPrefixes.length}</KeyCount>${nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : ''}`
            : `${startAfter ? `<Marker>${escapeXml(startAfter)}</Marker>` : ''}${nextToken ? `<NextMarker>${escapeXml(nextToken)}</NextMarker>` : ''}`;
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult${xmlNs}><Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix>${delimiter ? `<Delimiter>${escapeXml(delimiter)}</Delimiter>` : ''}<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>${extraV2}${itemsXml}${prefixesXml}</ListBucketResult>`,
          );
          return;
        }
        res.writeHead(200);
        res.end();
        return;
      }

      if (method === 'POST' && searchParams.has('uploads')) {
        const uploadId = `upload-${state.nextUploadId++}`;
        state.uploads.set(uploadId, { bucket, key, fullKey, parts: new Map() });
        state.multipartInitiated += 1;
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult${xmlNs}><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId></InitiateMultipartUploadResult>`,
        );
        return;
      }

      const uploadId = searchParams.get('uploadId');
      if (uploadId !== null) {
        const upload = state.uploads.get(uploadId);
        if (!upload || upload.bucket !== bucket || upload.key !== key) {
          sendXml(res, 404, '<Error><Code>NoSuchUpload</Code></Error>');
          return;
        }
        if (method === 'PUT' && searchParams.has('partNumber')) {
          const partNumber = Number(searchParams.get('partNumber'));
          if (!Number.isInteger(partNumber) || partNumber < 1) {
            sendXml(res, 404, '<Error><Code>NoSuchUpload</Code></Error>');
            return;
          }
          const data = decodePayload(req, rawBody);
          const etag = md5Hex(data);
          upload.parts.set(partNumber, { data, etag, lastModified: new Date().toISOString() });
          state.partsUploaded += 1;
          res.writeHead(200, { etag: `"${etag}"` });
          res.end();
          return;
        }
        if (method === 'GET') {
          const partsXml = [...upload.parts.entries()]
            .sort(([a], [b]) => a - b)
            .map(
              ([num, part]) =>
                `<Part><PartNumber>${num}</PartNumber><LastModified>${escapeXml(part.lastModified)}</LastModified><ETag>&quot;${part.etag}&quot;</ETag><Size>${part.data.length}</Size></Part>`,
            )
            .join('');
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult${xmlNs}><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId><StorageClass>STANDARD</StorageClass><PartNumberMarker>0</PartNumberMarker><NextPartNumberMarker>0</NextPartNumberMarker><MaxParts>1000</MaxParts><IsTruncated>false</IsTruncated>${partsXml}</ListPartsResult>`,
          );
          return;
        }
        if (method === 'POST') {
          const requestedParts = parseCompleteMultipartParts(decodePayload(req, rawBody).toString('utf8'));
          if (!requestedParts || requestedParts.length === 0) {
            sendXml(res, 400, '<Error><Code>MalformedXML</Code><Message>CompleteMultipartUpload must specify at least one valid part</Message></Error>');
            return;
          }
          let prev = 0;
          const ordered: Buffer[] = [];
          for (const requested of requestedParts) {
            if (requested.partNumber <= prev) {
              sendXml(res, 400, '<Error><Code>InvalidPartOrder</Code><Message>Parts must be in ascending order</Message></Error>');
              return;
            }
            prev = requested.partNumber;
            const uploaded = upload.parts.get(requested.partNumber);
            if (!uploaded || uploaded.etag !== requested.etag) {
              sendXml(res, 400, '<Error><Code>InvalidPart</Code><Message>Part number or ETag mismatch</Message></Error>');
              return;
            }
            ordered.push(uploaded.data);
          }
          const combined = Buffer.concat(ordered);
          const etag = `${md5Hex(combined)}-${ordered.length}`;
          state.objects.set(fullKey, { data: combined, etag, lastModified: new Date().toISOString() });
          state.uploads.delete(uploadId);
          state.multipartCompleted += 1;
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult${xmlNs}><Location>http://127.0.0.1/${escapeXml(fullKey)}</Location><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><ETag>&quot;${etag}&quot;</ETag></CompleteMultipartUploadResult>`,
          );
          return;
        }
        if (method === 'DELETE') {
          state.uploads.delete(uploadId);
          state.multipartAborted += 1;
          res.writeHead(204);
          res.end();
          return;
        }
      }

      if (method === 'PUT') {
        const data = decodePayload(req, rawBody);
        const etag = md5Hex(data);
        state.objects.set(fullKey, { data, etag, lastModified: new Date().toISOString() });
        state.singlePuts += 1;
        res.writeHead(200, { etag: `"${etag}"` });
        res.end();
        return;
      }

      if (method === 'HEAD') {
        const obj = state.objects.get(fullKey);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-length': String(obj.data.length),
          etag: `"${obj.etag}"`,
          'last-modified': new Date(obj.lastModified).toUTCString(),
          'accept-ranges': 'bytes',
        });
        res.end();
        return;
      }

      if (method === 'GET') {
        const obj = state.objects.get(fullKey);
        if (!obj) {
          sendXml(res, 404, '<Error><Code>NoSuchKey</Code></Error>');
          return;
        }
        state.gets += 1;
        const range = req.headers.range;
        if (typeof range === 'string') {
          const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
          if (match) {
            const start = Number(match[1]);
            const end = match[2] ? Math.min(Number(match[2]), obj.data.length - 1) : obj.data.length - 1;
            if (obj.data.length === 0 || start >= obj.data.length || start > end) {
              res.writeHead(416, { 'content-range': `bytes */${obj.data.length}`, 'content-type': 'application/xml' });
              res.end('<Error><Code>InvalidRange</Code></Error>');
              return;
            }
            const slice = obj.data.subarray(start, end + 1);
            res.writeHead(206, {
              'content-length': String(slice.length),
              'content-range': `bytes ${start}-${end}/${obj.data.length}`,
              etag: `"${obj.etag}"`,
              'accept-ranges': 'bytes',
            });
            res.end(slice);
            return;
          }
        }
        res.writeHead(200, {
          'content-length': String(obj.data.length),
          etag: `"${obj.etag}"`,
          'last-modified': new Date(obj.lastModified).toUTCString(),
          'accept-ranges': 'bytes',
        });
        res.end(obj.data);
        return;
      }

      if (method === 'DELETE') {
        state.objects.delete(fullKey);
        state.deletes += 1;
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    } catch (error: unknown) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(error instanceof Error ? error.message : String(error));
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(spec.port ?? 0, '127.0.0.1', resolveListen);
  });
  const addr = server.address();
  const port = spec.port ?? (addr && typeof addr !== 'string' ? addr.port : 0);
  if (!port) throw new Error('Expected TCP address for mock S3 server');

  return {
    port,
    reset() {
      state = createEmptyState();
    },
    stats: () => ({
      multipartInitiated: state.multipartInitiated,
      partsUploaded: state.partsUploaded,
      multipartCompleted: state.multipartCompleted,
      multipartAborted: state.multipartAborted,
      singlePuts: state.singlePuts,
      gets: state.gets,
      deletes: state.deletes,
      objectKeys: [...state.objects.keys()].sort(),
      objects: state.objects,
    }),
    close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
  };
}
