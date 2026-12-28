import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export interface MockS3Spec {
  fd?: number;
  port?: number;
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

interface ListedObject {
  key: string;
  size: number;
  etag: string;
  lastModified: string;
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

function unescapeXml(text: string): string {
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function normalizeEtag(raw: string): string {
  return unescapeXml(raw).trim().replace(/^"+|"+$/g, '');
}

function parseCompleteMultipartParts(xmlText: string): CompletePart[] | null {
  const parts: CompletePart[] = [];
  const partPattern = /<Part\b[^>]*>([\s\S]*?)<\/Part>/gi;
  let match: RegExpExecArray | null;
  while ((match = partPattern.exec(xmlText)) !== null) {
    const block = match[1];
    const numMatch = /<PartNumber\b[^>]*>\s*([^<\s]+)\s*<\/PartNumber>/i.exec(block);
    const etagMatch = /<ETag\b[^>]*>\s*([^<]+?)\s*<\/ETag>/i.exec(block);
    if (!numMatch || !etagMatch) return null;
    const partNumber = Number(numMatch[1]);
    if (!Number.isInteger(partNumber) || partNumber < 1) return null;
    parts.push({ partNumber, etag: normalizeEtag(etagMatch[1]) });
  }
  return parts;
}

function parseDeleteObjectsKeys(xmlText: string): string[] | null {
  const keys: string[] = [];
  const objectPattern = /<Object\b[^>]*>([\s\S]*?)<\/Object>/gi;
  let match: RegExpExecArray | null;
  while ((match = objectPattern.exec(xmlText)) !== null) {
    const keyMatch = /<Key\b[^>]*>([\s\S]*?)<\/Key>/i.exec(match[1]);
    if (!keyMatch) return null;
    keys.push(unescapeXml(keyMatch[1]));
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

async function readPayload(req: IncomingMessage): Promise<Buffer> {
  const raw = await readBody(req);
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
    objects: new Map<string, MockS3Object>(),
    uploads: new Map<string, MultipartUpload>(),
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

export async function startMockS3(spec: MockS3Spec): Promise<MockS3Handle> {
  let state = createEmptyState();

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const { bucket, key, searchParams } = parsePath(req.url ?? '/');
      const fullKey = `${bucket}/${key}`;
      const method = req.method ?? 'GET';
      const authHeader = headerString(req.headers.authorization);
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
          const bodyText = (await readBody(req)).toString('utf8');
          const keys = parseDeleteObjectsKeys(bodyText);
          if (!keys || keys.length === 0) {
            res.writeHead(400, { 'content-type': 'application/xml' });
            res.end('<Error><Code>MalformedXML</Code><Message>Delete request contained no valid object keys</Message></Error>');
            return;
          }
          const deletedXml: string[] = [];
          for (const targetKey of keys) {
            state.objects.delete(`${bucket}/${targetKey}`);
            state.deletes += 1;
            deletedXml.push(`<Deleted><Key>${escapeXml(targetKey)}</Key></Deleted>`);
          }
          const xml =
            `<?xml version="1.0" encoding="UTF-8"?>` +
            `<DeleteResult${xmlNs}>${deletedXml.join('')}</DeleteResult>`;
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.end(xml);
          return;
        }
        if (method === 'GET') {
          const prefix = searchParams.get('prefix') ?? '';
          const delimiter = searchParams.get('delimiter') ?? '';
          const isV2 = searchParams.get('list-type') === '2';
          const continuationToken = isV2 ? searchParams.get('continuation-token') ?? '' : '';
          const startAfter = isV2 ? searchParams.get('start-after') ?? '' : searchParams.get('marker') ?? '';
          const cursor = continuationToken || startAfter;
          const rawMaxKeys = Number(searchParams.get('max-keys') ?? '1000');
          const maxKeys = Number.isInteger(rawMaxKeys) && rawMaxKeys >= 0 ? rawMaxKeys : 1000;

          const matching: ListedObject[] = [];
          const commonPrefixes = new Set<string>();
          for (const [objKey, obj] of state.objects) {
            if (!objKey.startsWith(`${bucket}/`)) continue;
            const rel = objKey.slice(bucket.length + 1);
            if (!rel.startsWith(prefix)) continue;
            if (cursor && rel <= cursor) continue;
            if (delimiter) {
              const rest = rel.slice(prefix.length);
              const delimIdx = rest.indexOf(delimiter);
              if (delimIdx >= 0) {
                commonPrefixes.add(prefix + rest.slice(0, delimIdx + delimiter.length));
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
            ? `${continuationToken ? `<ContinuationToken>${escapeXml(continuationToken)}</ContinuationToken>` : ''}` +
              `<KeyCount>${page.length + sortedPrefixes.length}</KeyCount>` +
              `${nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : ''}`
            : `${startAfter ? `<Marker>${escapeXml(startAfter)}</Marker>` : ''}` +
              `${nextToken ? `<NextMarker>${escapeXml(nextToken)}</NextMarker>` : ''}`;
          const xml =
            `<?xml version="1.0" encoding="UTF-8"?>` +
            `<ListBucketResult${xmlNs}>` +
            `<Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix>` +
            `${delimiter ? `<Delimiter>${escapeXml(delimiter)}</Delimiter>` : ''}` +
            `<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>` +
            `${extraV2}${itemsXml}${prefixesXml}</ListBucketResult>`;
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.end(xml);
          return;
        }
        res.writeHead(200);
        res.end();
        return;
      }

      if (method === 'POST' && searchParams.has('uploads')) {
        await readBody(req);
        const uploadId = `upload-${state.nextUploadId++}`;
        state.uploads.set(uploadId, { bucket, key, fullKey, parts: new Map<number, MultipartPart>() });
        state.multipartInitiated += 1;
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<InitiateMultipartUploadResult${xmlNs}>` +
          `<Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key>` +
          `<UploadId>${escapeXml(uploadId)}</UploadId></InitiateMultipartUploadResult>`;
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(xml);
        return;
      }

      if (method === 'PUT' && searchParams.has('uploadId') && searchParams.has('partNumber')) {
        const uploadId = searchParams.get('uploadId');
        const partNumber = Number(searchParams.get('partNumber'));
        const upload = uploadId !== null ? state.uploads.get(uploadId) : undefined;
        if (!upload || upload.bucket !== bucket || upload.key !== key || !Number.isInteger(partNumber) || partNumber < 1) {
          res.writeHead(404, { 'content-type': 'application/xml' });
          res.end('<Error><Code>NoSuchUpload</Code></Error>');
          return;
        }
        const data = await readPayload(req);
        const etag = md5Hex(data);
        upload.parts.set(partNumber, { data, etag, lastModified: new Date().toISOString() });
        state.partsUploaded += 1;
        res.writeHead(200, { etag: `"${etag}"` });
        res.end();
        return;
      }

      if (method === 'GET' && searchParams.has('uploadId')) {
        const uploadId = searchParams.get('uploadId');
        const upload = uploadId !== null ? state.uploads.get(uploadId) : undefined;
        if (uploadId === null || !upload || upload.bucket !== bucket || upload.key !== key) {
          res.writeHead(404, { 'content-type': 'application/xml' });
          res.end('<Error><Code>NoSuchUpload</Code></Error>');
          return;
        }
        const partsXml = [...upload.parts.entries()]
          .sort(([a], [b]) => a - b)
          .map(
            ([num, part]) =>
              `<Part><PartNumber>${num}</PartNumber><LastModified>${escapeXml(part.lastModified)}</LastModified><ETag>&quot;${part.etag}&quot;</ETag><Size>${part.data.length}</Size></Part>`,
          )
          .join('');
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<ListPartsResult${xmlNs}>` +
          `<Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key>` +
          `<UploadId>${escapeXml(uploadId)}</UploadId><StorageClass>STANDARD</StorageClass>` +
          `<PartNumberMarker>0</PartNumberMarker><NextPartNumberMarker>0</NextPartNumberMarker>` +
          `<MaxParts>1000</MaxParts><IsTruncated>false</IsTruncated>${partsXml}</ListPartsResult>`;
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(xml);
        return;
      }

      if (method === 'POST' && searchParams.has('uploadId')) {
        const bodyText = (await readPayload(req)).toString('utf8');
        const uploadId = searchParams.get('uploadId');
        const upload = uploadId !== null ? state.uploads.get(uploadId) : undefined;
        if (uploadId === null || !upload || upload.bucket !== bucket || upload.key !== key) {
          res.writeHead(404, { 'content-type': 'application/xml' });
          res.end('<Error><Code>NoSuchUpload</Code></Error>');
          return;
        }
        const requestedParts = parseCompleteMultipartParts(bodyText);
        if (!requestedParts || requestedParts.length === 0) {
          res.writeHead(400, { 'content-type': 'application/xml' });
          res.end('<Error><Code>MalformedXML</Code><Message>CompleteMultipartUpload must specify at least one valid part</Message></Error>');
          return;
        }
        let prevPartNumber = 0;
        const ordered: Buffer[] = [];
        for (const requested of requestedParts) {
          if (requested.partNumber <= prevPartNumber) {
            res.writeHead(400, { 'content-type': 'application/xml' });
            res.end('<Error><Code>InvalidPartOrder</Code><Message>Parts must be in ascending order</Message></Error>');
            return;
          }
          prevPartNumber = requested.partNumber;
          const uploaded = upload.parts.get(requested.partNumber);
          if (!uploaded || uploaded.etag !== requested.etag) {
            res.writeHead(400, { 'content-type': 'application/xml' });
            res.end('<Error><Code>InvalidPart</Code><Message>Part number or ETag mismatch</Message></Error>');
            return;
          }
          ordered.push(uploaded.data);
        }
        const combined = Buffer.concat(ordered);
        const etag = `${md5Hex(combined)}-${ordered.length}`;
        state.objects.set(fullKey, { data: combined, etag, lastModified: new Date().toISOString() });
        state.uploads.delete(uploadId);
        state.multipartCompleted += 1;
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<CompleteMultipartUploadResult${xmlNs}>` +
          `<Location>http://127.0.0.1/${escapeXml(fullKey)}</Location>` +
          `<Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key>` +
          `<ETag>&quot;${etag}&quot;</ETag></CompleteMultipartUploadResult>`;
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(xml);
        return;
      }

      if (method === 'DELETE' && searchParams.has('uploadId')) {
        const uploadId = searchParams.get('uploadId');
        const upload = uploadId !== null ? state.uploads.get(uploadId) : undefined;
        if (uploadId === null || !upload || upload.bucket !== bucket || upload.key !== key) {
          res.writeHead(404, { 'content-type': 'application/xml' });
          res.end('<Error><Code>NoSuchUpload</Code></Error>');
          return;
        }
        state.uploads.delete(uploadId);
        state.multipartAborted += 1;
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'PUT') {
        const data = await readPayload(req);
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
          res.writeHead(404, { 'content-type': 'application/xml' });
          res.end('<Error><Code>NoSuchKey</Code></Error>');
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
              res.writeHead(416, {
                'content-range': `bytes */${obj.data.length}`,
                'content-type': 'application/xml',
              });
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
      const message = error instanceof Error ? error.message : String(error);
      res.end(message);
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    if (spec.fd !== undefined) {
      server.listen({ fd: spec.fd }, resolveListen);
    } else {
      server.listen(spec.port ?? 0, '127.0.0.1', resolveListen);
    }
  });
  let port: number;
  if (spec.port !== undefined) {
    port = spec.port;
  } else {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected TCP address for mock S3 server');
    }
    port = address.port;
  }

  return {
    port,
    reset() {
      state = createEmptyState();
    },
    stats() {
      return {
        multipartInitiated: state.multipartInitiated,
        partsUploaded: state.partsUploaded,
        multipartCompleted: state.multipartCompleted,
        multipartAborted: state.multipartAborted,
        singlePuts: state.singlePuts,
        gets: state.gets,
        deletes: state.deletes,
        objectKeys: [...state.objects.keys()].sort(),
        objects: state.objects,
      };
    },
    async close() {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    },
  };
}
