import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupError } from '../client/session.ts';
import { delay } from './assert.ts';
import { signAwsV4Headers } from './aws-sigv4.ts';
import {
  type ContainerRuntimeSpec,
  detectContainerRuntime,
  removeContainer,
  runRuntime,
  startDetachedContainer,
  waitForContainerCondition,
} from './container-runtime.ts';
import { allocateFreePorts, releasePorts } from './listeners.ts';
import { parseXmlRecords, parseXmlTagValues } from './xml.ts';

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
  ports: readonly number[];
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  runPrefix: string;
  s3Dir: string;
  readObject(keyOrUri: string): Promise<Buffer>;
  headObject(keyOrUri: string): Promise<{ etag: string; contentLength: number } | null>;
  objectExists(keyOrUri: string): Promise<boolean>;
  listKeys(prefix?: string): Promise<string[]>;
  listMultipartUploads(prefix?: string): Promise<string[]>;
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
  signal?: AbortSignal;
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

function createS3ClientBackend(params: {
  mode: 'external' | 'container';
  runtime?: string;
  containerName?: string;
  image?: string;
  endpoint: string;
  ports: readonly number[];
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  runPrefix?: string;
  close?: () => Promise<void>;
}): S3Backend {
  const endpoint = params.endpoint.replace(/\/+$/, '');
  const runPrefix = params.runPrefix ?? `run-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const defaultPrefix = `${runPrefix}/`;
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

  const listUploadRecords = async (prefix: string): Promise<Array<{ key: string; uploadId: string }>> => {
    const q = new URLSearchParams({ uploads: '' });
    if (prefix) q.set('prefix', prefix);
    const res = await signedFetch('GET', `/${params.bucket}?${q.toString()}`);
    if (!res.ok) throw new Error(`S3 ListMultipartUploads failed: HTTP ${res.status} ${await res.text()}`);
    const records = parseXmlRecords(await res.text(), 'upload') ?? [];
    const uploads: Array<{ key: string; uploadId: string }> = [];
    for (const record of records) {
      if (record.key && record.uploadid && (!prefix || record.key.startsWith(prefix))) {
        uploads.push({ key: record.key, uploadId: record.uploadid });
      }
    }
    return uploads;
  };

  const listKeys = async (prefix = defaultPrefix): Promise<string[]> => {
    const q = new URLSearchParams({ 'list-type': '2' });
    if (prefix) q.set('prefix', prefix);
    const res = await signedFetch('GET', `/${params.bucket}?${q.toString()}`);
    if (!res.ok) throw new Error(`S3 ListObjectsV2 failed: HTTP ${res.status} ${await res.text()}`);
    return parseXmlTagValues(await res.text(), 'contents', 'key').sort();
  };

  const cleanupPrefix = async (): Promise<void> => {
    try {
      const uploads = await listUploadRecords(defaultPrefix);
      for (const upload of uploads) {
        const q = new URLSearchParams({ uploadId: upload.uploadId });
        await signedFetch('DELETE', `/${params.bucket}/${upload.key}?${q.toString()}`);
      }
      const keys = await listKeys(defaultPrefix);
      for (const key of keys) {
        await signedFetch('DELETE', `/${params.bucket}/${key}`);
      }
    } catch (error) {
      process.emitWarning(
        `Failed to clean up S3 prefix ${defaultPrefix}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return {
    mode: params.mode,
    runtime: params.runtime,
    containerName: params.containerName,
    image: params.image,
    endpoint,
    ports: params.ports,
    bucket: params.bucket,
    region: params.region,
    accessKey: params.accessKey,
    secretKey: params.secretKey,
    runPrefix,
    s3Dir: `s3a://${params.bucket}/${runPrefix}/shuffle`,
    async readObject(keyOrUri: string): Promise<Buffer> {
      const key = normalizeS3Key(keyOrUri, params.bucket);
      const res = await signedFetch('GET', `/${params.bucket}/${key}`);
      if (!res.ok) throw new Error(`S3 GET ${key} failed: HTTP ${res.status} ${await res.text()}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async headObject(keyOrUri: string): Promise<{ etag: string; contentLength: number } | null> {
      const key = normalizeS3Key(keyOrUri, params.bucket);
      const res = await signedFetch('HEAD', `/${params.bucket}/${key}`);
      if (!res.ok) return null;
      const etag = (res.headers.get('etag') ?? '').trim().replace(/^"+|"+$/g, '');
      const contentLength = Number(res.headers.get('content-length') ?? '0');
      return { etag, contentLength };
    },
    async objectExists(keyOrUri: string): Promise<boolean> {
      const key = normalizeS3Key(keyOrUri, params.bucket);
      const res = await signedFetch('HEAD', `/${params.bucket}/${key}`);
      return res.ok;
    },
    listKeys,
    async listMultipartUploads(prefix = defaultPrefix): Promise<string[]> {
      return (await listUploadRecords(prefix)).map(item => item.uploadId);
    },
    close: params.close ?? cleanupPrefix,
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
  signal,
}: StartGarageBackendOptions = {}): Promise<S3Backend> {
  signal?.throwIfAborted();
  if (s3Endpoint) {
    if (!accessKey || !secretKey) {
      throw new SetupError('External --s3-endpoint requires --s3-access-key and --s3-secret-key');
    }
    return createS3ClientBackend({
      mode: 'external',
      endpoint: s3Endpoint,
      ports: [],
      bucket,
      region,
      accessKey,
      secretKey,
    });
  }

  const runtime = detectContainerRuntime(
    preferredRuntime,
    undefined,
    'or pass `--s3-endpoint http://127.0.0.1:<port> --s3-access-key <key> --s3-secret-key <secret>` to target an existing Garage/S3 endpoint.',
  );
  const [s3Port, rpcPort, adminPort] = await allocateFreePorts(3);
  const rpcSecret = randomBytes(32).toString('hex');
  const adminToken = randomBytes(24).toString('hex');
  const configDir = await mkdtemp(join(tmpdir(), 'celeborn-garage-'));
  const configPath = join(configDir, 'garage.toml');
  await writeFile(configPath, buildGarageConfigToml({ s3Port, rpcPort, adminPort, rpcSecret, adminToken, region }), 'utf8');

  const containerName = `celeborn-garage-oracle-${process.pid}-${randomBytes(4).toString('hex')}`;
  const spec = buildGarageContainerSpec({ runtime, image, containerName, configPath, s3Port, rpcPort, adminPort });

  const cleanup = async (): Promise<void> => {
    removeContainer(runtime, containerName);
    releasePorts([s3Port, rpcPort, adminPort]);
    await rm(configDir, { recursive: true, force: true });
  };

  try {
    startDetachedContainer(runtime, spec, 'Garage', 120000);
  } catch (error) {
    await cleanup();
    throw error;
  }

  const garageExec = (args: readonly string[]) => runRuntime(runtime, ['exec', containerName, '/garage', ...args], { timeout: 20000 });

  try {
    const nodeId = await waitForContainerCondition({
      runtime,
      containerName,
      label: 'Garage',
      timeoutMs,
      intervalMs: 300,
      description: 'a reported node ID',
      signal,
      probe: () => {
        const status = garageExec(['status']);
        return status.status === 0 ? parseGarageNodeId(status.stdout) : null;
      },
    });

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
      ports: [s3Port],
      bucket,
      region,
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
      close: cleanup,
    });
    const readyDeadline = Date.now() + 10000;
    let lastReadyError = '';
    while (Date.now() < readyDeadline) {
      signal?.throwIfAborted();
      try {
        await backend.listKeys();
        return backend;
      } catch (error) {
        lastReadyError = error instanceof Error ? error.message : String(error);
        signal?.throwIfAborted();
        await delay(200);
      }
    }
    throw new SetupError(`Garage S3 API at ${spec.endpoint} did not become ready for bucket ${bucket}: ${lastReadyError}`);
  } catch (error) {
    await cleanup();
    throw error;
  }
}
