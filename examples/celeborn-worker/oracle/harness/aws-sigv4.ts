import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export interface AwsV4SignParams {
  method: string;
  url: URL;
  region: string;
  accessKey: string;
  secretKey: string;
  service?: string;
  payload?: Buffer;
  now?: Date;
}

export interface AwsV4VerifyParams {
  method: string;
  rawUrl: string;
  headers: IncomingHttpHeaders;
  rawBody: Buffer;
  credentials: Readonly<Record<string, string>>;
}

export type AwsV4VerifyResult =
  | { ok: true; accessKey: string; region: string; service: string }
  | { ok: false; code: string; message: string };

const AWS4_AUTH_RE =
  /^AWS4-HMAC-SHA256\s+Credential=([^/,\s]+)\/(\d{8})\/([^/,\s]+)\/([^/,\s]+)\/aws4_request,\s*SignedHeaders=([^,\s]+),\s*Signature=([0-9a-fA-F]{64})$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

export function hmacSha1(key: Buffer | string, data: string): Buffer {
  return createHmac('sha1', key).update(data).digest();
}

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function compareCodepoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeUri(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  return pathname
    .split('/')
    .map(segment => encodeRfc3986(decodeURIComponent(segment)))
    .join('/');
}

function canonicalizeQuery(searchParams: URLSearchParams): string {
  return [...searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([a, av], [b, bv]) => compareCodepoints(a, b) || compareCodepoints(av, bv))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function deriveSigningKey(secretKey: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function normalizeHeaderValue(raw: string | string[] | undefined): string | null {
  if (raw === undefined) return null;
  const parts = Array.isArray(raw) ? raw : [raw];
  return parts.map(part => part.trim().replace(/[ \t]+/g, ' ')).join(',');
}

export function signAwsV4Headers(params: AwsV4SignParams): Record<string, string> {
  const now = params.now ?? new Date();
  const service = params.service ?? 's3';
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(params.payload ?? Buffer.alloc(0));
  const canonicalUri = canonicalizeUri(params.url.pathname);
  const canonicalQuery = canonicalizeQuery(params.url.searchParams);
  const host = params.url.host;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = deriveSigningKey(params.secretKey, dateStamp, params.region, service);
  const signature = hmacSha256(signingKey, stringToSign).toString('hex');
  return {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function verifyAwsV4Request(params: AwsV4VerifyParams): AwsV4VerifyResult {
  const auth = normalizeHeaderValue(params.headers.authorization);
  if (!auth) {
    return { ok: false, code: 'AccessDenied', message: 'Missing Authorization header' };
  }
  const match = AWS4_AUTH_RE.exec(auth);
  if (!match) {
    return { ok: false, code: 'InvalidSecurity', message: 'Malformed AWS4-HMAC-SHA256 Authorization header' };
  }
  const [, accessKey, dateStamp, region, service, signedHeadersRaw, providedSigHex] = match;
  const secretKey = params.credentials[accessKey];
  if (secretKey === undefined) {
    return { ok: false, code: 'InvalidAccessKeyId', message: `Unknown AWS access key: ${accessKey}` };
  }

  const amzDate = normalizeHeaderValue(params.headers['x-amz-date']);
  if (!amzDate || !amzDate.startsWith(dateStamp)) {
    return { ok: false, code: 'InvalidSecurity', message: 'Missing or mismatched x-amz-date header' };
  }

  const contentShaHeader = normalizeHeaderValue(params.headers['x-amz-content-sha256']);
  let payloadHash: string;
  if (!contentShaHeader) {
    payloadHash = sha256Hex(params.rawBody);
  } else if (
    contentShaHeader === 'UNSIGNED-PAYLOAD'
    || contentShaHeader.startsWith('STREAMING-AWS4-HMAC-SHA256-PAYLOAD')
  ) {
    payloadHash = contentShaHeader;
  } else if (HEX_64_RE.test(contentShaHeader)) {
    const actualHash = sha256Hex(params.rawBody);
    if (contentShaHeader.toLowerCase() !== actualHash) {
      return {
        ok: false,
        code: 'XAmzContentSHA256Mismatch',
        message: `x-amz-content-sha256 mismatch: header=${contentShaHeader} actual=${actualHash}`,
      };
    }
    payloadHash = contentShaHeader.toLowerCase();
  } else {
    return {
      ok: false,
      code: 'InvalidArgument',
      message: `Unsupported x-amz-content-sha256 value: ${contentShaHeader}`,
    };
  }

  const signedHeaderNames = signedHeadersRaw
    .split(';')
    .map(name => name.trim().toLowerCase())
    .filter(Boolean);
  if (signedHeaderNames.length === 0) {
    return { ok: false, code: 'InvalidSecurity', message: 'SignedHeaders cannot be empty' };
  }
  const canonicalHeaderLines: string[] = [];
  for (const name of signedHeaderNames) {
    const val = normalizeHeaderValue(params.headers[name]);
    if (val === null) {
      return { ok: false, code: 'SignatureDoesNotMatch', message: `Signed header missing from request: ${name}` };
    }
    canonicalHeaderLines.push(`${name}:${val}`);
  }

  const parsedUrl = new URL(params.rawUrl, 'http://127.0.0.1');
  const canonicalUri = canonicalizeUri(parsedUrl.pathname);
  const canonicalQuery = canonicalizeQuery(parsedUrl.searchParams);
  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    `${canonicalHeaderLines.join('\n')}\n`,
    signedHeaderNames.join(';'),
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = deriveSigningKey(secretKey, dateStamp, region, service);
  const expectedSig = hmacSha256(signingKey, stringToSign);
  const providedSig = Buffer.from(providedSigHex.toLowerCase(), 'hex');
  if (expectedSig.length !== providedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
    return { ok: false, code: 'SignatureDoesNotMatch', message: 'AWS SigV4 signature mismatch' };
  }
  return { ok: true, accessKey, region, service };
}

const OSS_SUBRESOURCES = new Set([
  'acl',
  'uploads',
  'location',
  'cors',
  'logging',
  'website',
  'referer',
  'lifecycle',
  'delete',
  'append',
  'tagging',
  'objectMeta',
  'uploadId',
  'partNumber',
  'security-token',
  'position',
  'img',
  'style',
  'styleName',
  'replication',
  'replicationProgress',
  'replicationLocation',
  'cname',
  'bucketInfo',
  'comp',
  'qos',
  'live',
  'status',
  'vod',
  'startTime',
  'endTime',
  'symlink',
  'x-oss-process',
  'response-content-type',
  'response-content-language',
  'response-expires',
  'response-cache-control',
  'response-content-disposition',
  'response-content-encoding',
  'udf',
  'udfName',
  'udfImage',
  'udfId',
  'udfImageDesc',
  'udfApplication',
  'udfApplicationLog',
  'restore',
  'callback',
  'callback-var',
  'policy',
  'requestPayment',
  'x-oss-traffic-limit',
  'versionId',
  'versioning',
  'versions',
]);

const OSS_V1_AUTH_RE = /^OSS\s+([^:\s]+):([A-Za-z0-9+/=]+)$/;
const AWS_V2_AUTH_RE = /^AWS\s+([^:\s]+):([A-Za-z0-9+/=]+)$/;
const OSS_V4_AUTH_RE =
  /^OSS4-HMAC-SHA256\s+Credential=([^/,\s]+)\/(\d{8})\/([^/,\s]+)\/oss\/aliyun_v4_request(?:,\s*AdditionalHeaders=([^,\s]+))?,\s*Signature=([0-9a-fA-F]{64})$/;

function buildCanonicalPrefixedHeaders(headers: IncomingHttpHeaders, prefix: string): string {
  const entries: Array<[string, string]> = [];
  for (const [key, raw] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!lower.startsWith(prefix)) continue;
    const val = normalizeHeaderValue(raw);
    if (val !== null) entries.push([lower, val]);
  }
  entries.sort(([a], [b]) => compareCodepoints(a, b));
  return entries.map(([k, v]) => `${k}:${v}\n`).join('');
}

function buildCanonicalSubresources(searchParams: URLSearchParams): string {
  const items: Array<[string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    if (OSS_SUBRESOURCES.has(k)) items.push([k, v]);
  }
  if (items.length === 0) return '';
  items.sort(([a, av], [b, bv]) => compareCodepoints(a, b) || compareCodepoints(av, bv));
  return `?${items.map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join('&')}`;
}

function verifyHmacSha1Scheme(params: {
  scheme: 'OSS' | 'AWS';
  headerPrefix: 'x-oss-' | 'x-amz-';
  dateHeader: 'x-oss-date' | 'x-amz-date';
  method: string;
  rawUrl: string;
  headers: IncomingHttpHeaders;
  credentials: Readonly<Record<string, string>>;
}): AwsV4VerifyResult {
  const auth = normalizeHeaderValue(params.headers.authorization);
  if (!auth) {
    return { ok: false, code: 'AccessDenied', message: 'Missing Authorization header' };
  }
  const match = (params.scheme === 'OSS' ? OSS_V1_AUTH_RE : AWS_V2_AUTH_RE).exec(auth);
  if (!match) {
    return { ok: false, code: 'InvalidSecurity', message: `Malformed ${params.scheme} Authorization header` };
  }
  const [, accessKey, providedSigB64] = match;
  const secretKey = params.credentials[accessKey];
  if (secretKey === undefined) {
    return { ok: false, code: 'InvalidAccessKeyId', message: `Unknown ${params.scheme} access key: ${accessKey}` };
  }

  const contentMd5 = normalizeHeaderValue(params.headers['content-md5']) ?? '';
  const contentType = normalizeHeaderValue(params.headers['content-type']) ?? '';
  const dateHeader = normalizeHeaderValue(params.headers[params.dateHeader]) ?? normalizeHeaderValue(params.headers.date) ?? '';
  const canonicalHeaders = buildCanonicalPrefixedHeaders(params.headers, params.headerPrefix);
  const parsedUrl = new URL(params.rawUrl, 'http://127.0.0.1');
  const decodedPath = decodeURIComponent(parsedUrl.pathname);
  const subresources = buildCanonicalSubresources(parsedUrl.searchParams);
  const pathCandidates = new Set<string>([decodedPath, parsedUrl.pathname]);
  if (!decodedPath.endsWith('/') && decodedPath.split('/').filter(Boolean).length === 1) {
    pathCandidates.add(`${decodedPath}/`);
  }

  const providedSig = Buffer.from(providedSigB64, 'base64');
  for (const resourcePath of pathCandidates) {
    const stringToSign = [
      params.method.toUpperCase(),
      contentMd5,
      contentType,
      dateHeader,
      `${canonicalHeaders}${resourcePath}${subresources}`,
    ].join('\n');
    const expectedSig = hmacSha1(secretKey, stringToSign);
    if (expectedSig.length === providedSig.length && timingSafeEqual(expectedSig, providedSig)) {
      return { ok: true, accessKey, region: '', service: params.scheme.toLowerCase() };
    }
  }
  return { ok: false, code: 'SignatureDoesNotMatch', message: `${params.scheme} signature mismatch` };
}

export function signOssV1Headers(params: {
  method: string;
  url: URL;
  accessKey: string;
  secretKey: string;
  contentType?: string;
  contentMd5?: string;
  date?: string;
  ossHeaders?: Record<string, string>;
}): Record<string, string> {
  const date = params.date ?? new Date().toUTCString();
  const contentMd5 = params.contentMd5 ?? '';
  const contentType = params.contentType ?? '';
  const headers: IncomingHttpHeaders = { ...params.ossHeaders };
  const canonicalHeaders = buildCanonicalPrefixedHeaders(headers, 'x-oss-');
  const resourcePath = decodeURIComponent(params.url.pathname);
  const subresources = buildCanonicalSubresources(params.url.searchParams);
  const stringToSign = [
    params.method.toUpperCase(),
    contentMd5,
    contentType,
    date,
    `${canonicalHeaders}${resourcePath}${subresources}`,
  ].join('\n');
  const signature = hmacSha1(params.secretKey, stringToSign).toString('base64');
  return {
    date,
    ...(contentType ? { 'content-type': contentType } : {}),
    ...(contentMd5 ? { 'content-md5': contentMd5 } : {}),
    ...params.ossHeaders,
    authorization: `OSS ${params.accessKey}:${signature}`,
  };
}

export function verifyOssV1Request(params: Omit<AwsV4VerifyParams, 'rawBody'>): AwsV4VerifyResult {
  return verifyHmacSha1Scheme({
    scheme: 'OSS',
    headerPrefix: 'x-oss-',
    dateHeader: 'x-oss-date',
    ...params,
  });
}

export function verifyAwsV2Request(params: Omit<AwsV4VerifyParams, 'rawBody'>): AwsV4VerifyResult {
  return verifyHmacSha1Scheme({
    scheme: 'AWS',
    headerPrefix: 'x-amz-',
    dateHeader: 'x-amz-date',
    ...params,
  });
}

export function verifyOssV4Request(params: AwsV4VerifyParams): AwsV4VerifyResult {
  const auth = normalizeHeaderValue(params.headers.authorization);
  if (!auth) {
    return { ok: false, code: 'AccessDenied', message: 'Missing Authorization header' };
  }
  const match = OSS_V4_AUTH_RE.exec(auth);
  if (!match) {
    return { ok: false, code: 'InvalidSecurity', message: 'Malformed OSS4-HMAC-SHA256 Authorization header' };
  }
  const [, accessKey, dateStamp, region, additionalRaw, providedSigHex] = match;
  const secretKey = params.credentials[accessKey];
  if (secretKey === undefined) {
    return { ok: false, code: 'InvalidAccessKeyId', message: `Unknown OSS access key: ${accessKey}` };
  }
  const ossDate = normalizeHeaderValue(params.headers['x-oss-date']);
  if (!ossDate || !ossDate.startsWith(dateStamp)) {
    return { ok: false, code: 'InvalidSecurity', message: 'Missing or mismatched x-oss-date header' };
  }
  const additionalHeaders = additionalRaw
    ? additionalRaw.split(';').map(h => h.trim().toLowerCase()).filter(Boolean).sort(compareCodepoints)
    : [];
  const canonicalHeaderNames = new Set<string>(additionalHeaders);
  for (const key of Object.keys(params.headers)) {
    const lower = key.toLowerCase();
    if (lower === 'content-type' || lower === 'content-md5' || lower.startsWith('x-oss-')) {
      canonicalHeaderNames.add(lower);
    }
  }
  const sortedCanonicalHeaders = [...canonicalHeaderNames].sort(compareCodepoints);
  const canonicalHeaderLines: string[] = [];
  for (const name of sortedCanonicalHeaders) {
    const val = normalizeHeaderValue(params.headers[name]);
    if (val === null) {
      return { ok: false, code: 'SignatureDoesNotMatch', message: `Signed header missing from request: ${name}` };
    }
    canonicalHeaderLines.push(`${name}:${val}`);
  }
  const payloadHash = normalizeHeaderValue(params.headers['x-oss-content-sha256']) ?? 'UNSIGNED-PAYLOAD';
  const parsedUrl = new URL(params.rawUrl, 'http://127.0.0.1');
  const canonicalQuery = [...parsedUrl.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([a, av], [b, bv]) => compareCodepoints(a, b) || compareCodepoints(av, bv))
    .map(([k, v]) => (v === '' ? k : `${k}=${v}`))
    .join('&');
  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalizeUri(parsedUrl.pathname),
    canonicalQuery,
    `${canonicalHeaderLines.join('\n')}\n`,
    additionalHeaders.join(';'),
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/oss/aliyun_v4_request`;
  const stringToSign = ['OSS4-HMAC-SHA256', ossDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmacSha256(`aliyun_v4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 'oss');
  const signingKey = hmacSha256(kService, 'aliyun_v4_request');
  const expectedSig = hmacSha256(signingKey, stringToSign);
  const providedSig = Buffer.from(providedSigHex.toLowerCase(), 'hex');
  if (expectedSig.length !== providedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
    return { ok: false, code: 'SignatureDoesNotMatch', message: 'OSS4-HMAC-SHA256 signature mismatch' };
  }
  return { ok: true, accessKey, region, service: 'oss' };
}
