import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SaxesParser } from '../generated/vendor.mjs';
import { SetupError } from '../client/session.ts';
import { delay } from './assert.ts';
import { type ContainerRuntimeSpec, detectContainerRuntime, runRuntime } from './container-runtime.ts';
import { allocateFreePort } from './listeners.ts';

export const DEFAULT_GARAGE_IMAGE = 'dxflrs/garage:v1.1.0';
export const DEFAULT_GARAGE_REGION = 'us-east-1';
export const DEFAULT_GARAGE_BUCKET = 'celeborn-oracle';

export interface GaragePorts {
  s3Port: number;
  rpcPort: number;
  adminPort: number;
}

export interface GarageConfigOptions extends GaragePorts {
  rpcSecret: string;
  adminToken: string;
  region?: string;
}

export interface GarageContainerSpecOptions extends GaragePorts {
  runtime: ContainerRuntimeSpec;
  image?: string;
  containerName: string;
  configPath: string;
}

export interface GarageContainerSpec {
  command: string;
  runArgs: string[];
  containerName: string;
  image: string;
  endpoint: string;
  adminEndpoint: string;
  ports: GaragePorts;
}

export interface S3Backend {
  mode: 'external' | 'container';
  runtime?: string;
  containerName?: string;
  image?: string;
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  s3Dir: string;
  readObject(keyOrUri: string): Promise<Buffer>;
  objectExists(keyOrUri: string): Promise<boolean>;
  listKeys(prefix?: string): Promise<string[]>;
  listMultipartUploads(): Promise<string[]>;
  close(): Promise<void>;
}

export interface StartGarageBackendOptions {
  preferredRuntime?: string;
  image?: string;
  s3Endpoint?: string;
  bucket?: string;
  region?: string;
  accessKey?: string;
  secretKey?: string;
  timeoutMs?: number;
}

export function buildGarageConfigToml({
  s3Port,
  rpcPort,
  adminPort,
  rpcSecret,
  adminToken,
  region = DEFAULT_GARAGE_REGION,
}: GarageConfigOptions): string {
  return [
    'metadata_dir = "/tmp/garage-meta"',
    'data_dir = "/tmp/garage-data"',
    'db_engine = "sqlite"',
    'replication_factor = 1',
    `rpc_bind_addr = "0.0.0.0:${rpcPort}"`,
    `rpc_public_addr = "127.0.0.1:${rpcPort}"`,
    `rpc_secret = "${rpcSecret}"`,
    '',
    '[s3_api]',
    `s3_region = "${region}"`,
    `api_bind_addr = "0.0.0.0:${s3Port}"`,
    'root_domain = ".s3.garage.localhost"',
    '',
    '[admin]',
    `api_bind_addr = "0.0.0.0:${adminPort}"`,
    `admin_token = "${adminToken}"`,
    '',
  ].join('\n');
}

export function buildGarageContainerSpec({
  runtime,
  image = DEFAULT_GARAGE_IMAGE,
  containerName,
  configPath,
  s3Port,
  rpcPort,
  adminPort,
}: GarageContainerSpecOptions): GarageContainerSpec {
  return {
    command: runtime.command,
    runArgs: [
      ...runtime.prefixArgs,
      'run',
      '-d',
      '--name',
      containerName,
      '-p',
      `127.0.0.1:${s3Port}:${s3Port}`,
      '-p',
      `127.0.0.1:${adminPort}:${adminPort}`,
      '-v',
      `${configPath}:/etc/garage.toml:ro`,
      image,
    ],
    containerName,
    image,
    endpoint: `http://127.0.0.1:${s3Port}`,
    adminEndpoint: `http://127.0.0.1:${adminPort}`,
    ports: { s3Port, rpcPort, adminPort },
  };
}

export function parseGarageNodeId(statusOutput: string): string | null {
  for (const rawLine of statusOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^([0-9a-f]{16,64})\s+/.exec(line);
    if (match) return match[1];
  }
  return null;
}

export function parseGarageKeyOutput(output: string): { accessKey: string; secretKey: string } | null {
  const keyId = /Key ID:\s*(\S+)/i.exec(output)?.[1];
  const secretKey = /Secret key:\s*(\S+)/i.exec(output)?.[1];
  if (!keyId || !secretKey) return null;
  return { accessKey: keyId, secretKey };
}

export function normalizeS3Key(keyOrUri: string, bucket: string): string {
  const trimmed = keyOrUri.trim();
  const s3Match = /^s3a?:\/\/([^/]+)\/(.+)$/.exec(trimmed);
  if (s3Match) return s3Match[2].replace(/^\/+/, '');
  const withoutLeading = trimmed.replace(/^\/+/, '');
  return withoutLeading.startsWith(`${bucket}/`) ? withoutLeading.slice(bucket.length + 1) : withoutLeading;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function signAwsV4Headers(params: {
  method: string;
  url: URL;
  region: string;
  accessKey: string;
  secretKey: string;
  payload?: Buffer;
  now?: Date;
}): Record<string, string> {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(params.payload ?? Buffer.alloc(0));
  const canonicalUri = params.url.pathname
    .split('/')
    .map(segment => encodeRfc3986(decodeURIComponent(segment)))
    .join('/');
  const sortedQuery = [...params.url.searchParams.entries()]
    .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');
  const host = params.url.host;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalUri || '/',
    sortedQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmacSha256(`AWS4${params.secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');
  return {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function parseXmlTagValues(xmlText: string, parentTag: string, childTag: string): string[] {
  const parser = new SaxesParser({ xmlns: false });
  const values: string[] = [];
  const stack: string[] = [];
  let collecting = false;
  let current = '';
  parser.on('opentag', tag => {
    const name = tag.name.toLowerCase();
    stack.push(name);
    if (name === childTag && stack.length >= 2 && stack[stack.length - 2] === parentTag) {
      collecting = true;
      current = '';
    }
  });
  parser.on('text', text => {
    if (collecting) current += text;
  });
  parser.on('closetag', tag => {
    if (collecting && tag.name.toLowerCase() === childTag) {
      values.push(current);
      collecting = false;
      current = '';
    }
    stack.pop();
  });
  parser.write(xmlText).close();
  return values;
}

function createS3ClientBackend(params: {
  mode: 'external' | 'container';
  runtime?: string;
  containerName?: string;
  image?: string;
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  close: () => Promise<void>;
}): S3Backend {
  const endpoint = params.endpoint.replace(/\/+$/, '');
  const signedFetch = async (method: string, pathWithQuery: string): Promise<Response> => {
    const url = new URL(pathWithQuery, endpoint);
    const headers = signAwsV4Headers({
      method,
      url,
      region: params.region,
      accessKey: params.accessKey,
      secretKey: params.secretKey,
    });
    return fetch(url, { method, headers });
  };

  return {
    mode: params.mode,
    runtime: params.runtime,
    containerName: params.containerName,
    image: params.image,
    endpoint,
    bucket: params.bucket,
    region: params.region,
    accessKey: params.accessKey,
    secretKey: params.secretKey,
    s3Dir: `s3a://${params.bucket}/shuffle`,
    async readObject(keyOrUri: string): Promise<Buffer> {
      const key = normalizeS3Key(keyOrUri, params.bucket);
      const res = await signedFetch('GET', `/${params.bucket}/${key}`);
      if (!res.ok) throw new Error(`S3 GET ${key} failed: HTTP ${res.status} ${await res.text()}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async objectExists(keyOrUri: string): Promise<boolean> {
      const key = normalizeS3Key(keyOrUri, params.bucket);
      const res = await signedFetch('HEAD', `/${params.bucket}/${key}`);
      return res.ok;
    },
    async listKeys(prefix = ''): Promise<string[]> {
      const q = new URLSearchParams({ 'list-type': '2' });
      if (prefix) q.set('prefix', prefix);
      const res = await signedFetch('GET', `/${params.bucket}?${q.toString()}`);
      if (!res.ok) throw new Error(`S3 ListObjectsV2 failed: HTTP ${res.status} ${await res.text()}`);
      return parseXmlTagValues(await res.text(), 'contents', 'key').sort();
    },
    async listMultipartUploads(): Promise<string[]> {
      const res = await signedFetch('GET', `/${params.bucket}?uploads=`);
      if (!res.ok) throw new Error(`S3 ListMultipartUploads failed: HTTP ${res.status} ${await res.text()}`);
      return parseXmlTagValues(await res.text(), 'upload', 'uploadid');
    },
    close: params.close,
  };
}

export async function startGarageBackend({
  preferredRuntime,
  image = process.env.CELEBORN_GARAGE_IMAGE ?? DEFAULT_GARAGE_IMAGE,
  s3Endpoint,
  bucket = DEFAULT_GARAGE_BUCKET,
  region = DEFAULT_GARAGE_REGION,
  accessKey,
  secretKey,
  timeoutMs = 60000,
}: StartGarageBackendOptions = {}): Promise<S3Backend> {
  if (s3Endpoint) {
    if (!accessKey || !secretKey) {
      throw new SetupError('External --s3-endpoint requires --s3-access-key and --s3-secret-key');
    }
    return createS3ClientBackend({
      mode: 'external',
      endpoint: s3Endpoint,
      bucket,
      region,
      accessKey,
      secretKey,
      close: async () => undefined,
    });
  }

  const runtime = detectContainerRuntime(
    preferredRuntime,
    undefined,
    'or pass `--s3-endpoint http://127.0.0.1:<port> --s3-access-key <key> --s3-secret-key <secret>` to target an existing Garage/S3 endpoint.',
  );
  const [s3Port, rpcPort, adminPort] = await Promise.all([
    allocateFreePort(),
    allocateFreePort(),
    allocateFreePort(),
  ]);
  const rpcSecret = randomBytes(32).toString('hex');
  const adminToken = randomBytes(24).toString('hex');
  const configDir = await mkdtemp(join(tmpdir(), 'celeborn-garage-'));
  const configPath = join(configDir, 'garage.toml');
  await writeFile(configPath, buildGarageConfigToml({ s3Port, rpcPort, adminPort, rpcSecret, adminToken, region }), 'utf8');

  const containerName = `celeborn-garage-oracle-${process.pid}-${randomBytes(4).toString('hex')}`;
  const spec = buildGarageContainerSpec({ runtime, image, containerName, configPath, s3Port, rpcPort, adminPort });

  const cleanup = async (): Promise<void> => {
    try {
      runRuntime(runtime, ['rm', '-f', containerName], { timeout: 15000 });
    } catch {
      void 0;
    }
    await rm(configDir, { recursive: true, force: true });
  };

  const started = spawnSync(spec.command, spec.runArgs, { encoding: 'utf8', timeout: 120000 });
  if (started.error || started.status !== 0) {
    await cleanup();
    const detail = started.error ? started.error.message : (started.stderr || started.stdout).trim();
    throw new SetupError(`Failed to start Garage container (${runtime.id}, image=${image}): ${detail}`);
  }

  const garageExec = (args: readonly string[]) => runRuntime(runtime, ['exec', containerName, '/garage', ...args], { timeout: 20000 });

  try {
    const deadline = Date.now() + timeoutMs;
    let nodeId: string | null = null;
    while (Date.now() < deadline) {
      const inspect = runRuntime(runtime, ['inspect', '-f', '{{.State.Running}}', containerName], { timeout: 10000 });
      if (inspect.status !== 0 || inspect.stdout.trim() !== 'true') {
        const logs = runRuntime(runtime, ['logs', containerName], { timeout: 10000 });
        throw new SetupError(`Garage container ${containerName} exited during startup:\n${logs.stdout}\n${logs.stderr}`);
      }
      const status = garageExec(['status']);
      if (status.status === 0) {
        nodeId = parseGarageNodeId(status.stdout);
        if (nodeId) break;
      }
      await delay(300);
    }
    if (!nodeId) {
      const logs = runRuntime(runtime, ['logs', containerName], { timeout: 10000 });
      throw new SetupError(`Garage container ${containerName} did not report a node ID within ${timeoutMs}ms:\n${logs.stdout}\n${logs.stderr}`);
    }

    for (const cmd of [
      ['layout', 'assign', '-z', 'dc1', '-c', '1G', nodeId],
      ['layout', 'apply', '--version', '1'],
      ['bucket', 'create', bucket],
    ]) {
      const res = garageExec(cmd);
      if (res.status !== 0) {
        throw new SetupError(`Garage CLI '${cmd.join(' ')}' failed: ${res.stderr || res.stdout}`);
      }
    }

    const keyName = `oracle-${randomBytes(3).toString('hex')}`;
    const keyRes = garageExec(['key', 'create', keyName]);
    if (keyRes.status !== 0) {
      throw new SetupError(`Garage key create failed: ${keyRes.stderr || keyRes.stdout}`);
    }
    const creds = parseGarageKeyOutput(`${keyRes.stdout}\n${keyRes.stderr}`);
    if (!creds) {
      throw new SetupError(`Unable to parse Garage key credentials from output:\n${keyRes.stdout}`);
    }

    const allowRes = garageExec(['bucket', 'allow', '--read', '--write', '--owner', bucket, '--key', keyName]);
    if (allowRes.status !== 0) {
      throw new SetupError(`Garage bucket allow failed: ${allowRes.stderr || allowRes.stdout}`);
    }

    const backend = createS3ClientBackend({
      mode: 'container',
      runtime: runtime.id,
      containerName,
      image,
      endpoint: spec.endpoint,
      bucket,
      region,
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
      close: cleanup,
    });
    const readyDeadline = Date.now() + 10000;
    let lastReadyError = '';
    while (Date.now() < readyDeadline) {
      try {
        await backend.listKeys();
        return backend;
      } catch (error) {
        lastReadyError = error instanceof Error ? error.message : String(error);
        await delay(200);
      }
    }
    throw new SetupError(`Garage S3 API at ${spec.endpoint} did not become ready for bucket ${bucket}: ${lastReadyError}`);
  } catch (error) {
    await cleanup();
    throw error;
  }
}
