#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type Server as NetServer } from 'node:net';
import { dirname, join } from 'node:path';
import { connect as tlsConnect, createServer as tlsCreateServer, type SecureVersion, type Server as TlsServer } from 'node:tls';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { signAwsV4Headers } from '../harness/aws-sigv4.ts';
import {
  buildBatch,
  computeDigestMd5Hashes,
  encodeRoaringBitmap,
  parseBatches,
  parseDigestAttributes,
} from '../wire/batch.ts';
import {
  FRAME_TYPE,
  PARTITION_TYPE,
  RPC_ENDPOINT,
  SPLIT_MODE,
  STATUS_CODE,
  STORAGE_MASK,
  STORAGE_TYPE,
  type TransportSocket,
  attachFrameReader,
  decodeChunkFetchRequestFrame,
  decodeFrame,
  decodePushDataFrame,
  decodePushMergedDataFrame,
  decodeRpcRequestFrame,
  decodeRpcResponseFrame,
  encodeBacklogAnnouncementFrame,
  encodeChunkFetchFailureFrame,
  encodeChunkFetchSuccessFrame,
  encodePushDataFrame,
  encodePushMergedDataFrame,
  encodeReadDataFrame,
  encodeRpcFailureFrame,
  encodeRpcRequestFrame,
  encodeRpcResponseFrame,
  encodeSubPartitionReadDataFrame,
} from '../wire/frame.ts';
import {
  type RpcContent,
  decodeNettyRpcRequest,
  decodeRpcContent,
  encodeJavaBoolean,
  encodeJavaTransportMessage,
  encodeNettyRpcRequest,
  encodeTransportMessage,
} from '../wire/rpc-envelope.ts';
import {
  MessageType,
  PbApplicationMetaRequestSchema,
  PbApplicationMetaSchema,
  PbBufferStreamEndSchema,
  PbChunkFetchRequestSchema,
  PbCommitFilesResponseSchema,
  PbCommitFilesSchema,
  PbDestroyWorkerSlotsResponseSchema,
  PbDestroyWorkerSlotsSchema,
  PbDiskInfoSchema,
  PbHeartbeatFromWorkerResponseSchema,
  PbHeartbeatFromWorkerSchema,
  PbNotifyRequiredSegmentSchema,
  PbOpenStreamListResponseSchema,
  PbOpenStreamListSchema,
  PbOpenStreamSchema,
  PbPushDataHandShakeSchema,
  PbPushMergedDataSplitPartitionInfoSchema,
  PbReadAddCreditSchema,
  PbRegionFinishSchema,
  PbRegionStartSchema,
  PbRegisterWorkerSchema,
  PbReportWorkerDecommissionSchema,
  PbReportWorkerUnavailableSchema,
  PbReserveSlotsResponseSchema,
  PbSaslRequestSchema,
  PbSegmentStartSchema,
  PbStorageInfoSchema,
  PbStreamChunkSliceSchema,
  PbStreamHandlerOptSchema,
  PbStreamHandlerSchema,
  PbWorkerLostSchema,
  PbWorkerStatus_State,
  StreamType,
  WorkerEventType,
  type PbPartitionLocation,
  decodeProto,
  decodeReserveSlots,
  encodeProto,
} from '../wire/transport.ts';

type Properties = Record<string, string>;
type RoleName = 'rpc' | 'push' | 'fetch' | 'replicate' | 'http' | 'internal';
type WorkerStateName =
  | 'Normal'
  | 'Idle'
  | 'Exit'
  | 'InDecommissionThenIdle'
  | 'InDecommission'
  | 'InGraceFul'
  | 'InExit';
type FrameHandler = (socket: TransportSocket, frame: Buffer, saslState: SaslState) => Promise<void>;

interface StorageDir {
  path: string;
  diskType: string;
}

interface RemoteObjectTarget {
  bucket: string;
  key: string;
}

interface MapRecordEntry {
  subpartitionId: number;
  segmentId: number;
  isBroadcast: boolean;
  base64: string;
}

interface CommittedFileEntry {
  shuffleKey: string;
  appId: string;
  uniqueId: string;
  fileName: string;
  partitionType: number;
  isSegmentGranularityVisible: boolean;
  storageType: number;
  diskPath: string | null;
  s3Object: RemoteObjectTarget | null;
  remoteEndpointUrl: string | null;
  memoryBase64: string | null;
  mapRecords: MapRecordEntry[];
  size: number;
}

interface ActiveSlot {
  shuffleKey: string;
  appId: string;
  uniqueId: string;
  fileName: string;
  mode: number;
  peer: PbPartitionLocation | undefined;
  partitionType: number;
  rangeReadFilter: boolean;
  isSegmentGranularityVisible: boolean;
  splitThreshold: number;
  splitMode: number;
  partitionSplitEnabled: boolean;
  chunks: Buffer[];
  mapIds: Set<number>;
  mapRecords: Array<{ subpartitionId: number; segmentId: number; isBroadcast: boolean; raw: Buffer }>;
  currentRegion: { index: number; isBroadcast: boolean } | null;
  currentSegments: Map<number, number>;
  bytesWritten: number;
  useS3: boolean;
  useOss: boolean;
  requestedMountPoint?: string;
  requestedStorageType?: number;
  numSubpartitions?: number;
  uploadId?: string;
  uploadTarget?: RemoteObjectTarget;
  uploadEndpoint?: string;
}

interface UnavailablePeer {
  host: string;
  rpcPort: number;
  pushPort: number;
  fetchPort: number;
  replicatePort: number;
  timestamp: number;
}

interface SaslState {
  authenticated: boolean;
  nonce: string | null;
  clientId: string | null;
}

type StreamEntry =
  | {
      kind: 'segment';
      streamId: bigint;
      chunks: Array<{ subPartitionId: number; segmentId: number; data: Buffer }>;
      cursor: number;
      credit: number;
      requiredSegments: Map<number, number>;
      ended: boolean;
    }
  | {
      kind: 'credit';
      streamId: bigint;
      chunks: Buffer[];
      cursor: number;
      credit: number;
      ended: boolean;
    }
  | {
      kind: 'chunk';
      streamId: bigint;
      chunks: Buffer[];
      data: Buffer;
    };

const mutation = process.env.CELEBORN_ORACLE_MUTATION ?? '';

const KNOWN_WORKER_PROPS = new Set([
  'celeborn.worker.rpc.port',
  'celeborn.worker.push.port',
  'celeborn.worker.fetch.port',
  'celeborn.worker.replicate.port',
  'celeborn.worker.http.port',
  'celeborn.worker.http.host',
  'celeborn.worker.internal.port',
  'celeborn.worker.storage.dirs',
  'celeborn.worker.monitor.disk.enabled',
  'celeborn.worker.monitor.disk.check.interval',
  'celeborn.worker.monitor.disk.checklist',
  'celeborn.worker.register.timeout',
  'celeborn.worker.heartbeat.timeout',
  'celeborn.worker.flusher.buffer.size',
  'celeborn.worker.shuffle.partitionSplit.min',
  'celeborn.worker.flusher.s3.buffer.size',
  'celeborn.worker.flusher.oss.buffer.size',
  'celeborn.worker.directMemoryRatioForReadBuffer',
  'celeborn.worker.directMemoryRatioForMemoryFileStorage',
  'celeborn.worker.directMemoryRatioToResume',
  'celeborn.worker.directMemoryRatioToPauseReceive',
  'celeborn.worker.directMemoryRatioToPauseReplicate',
  'celeborn.worker.memoryFileStorage.maxFileSize',
  'celeborn.worker.storage.createFilePolicy',
  'celeborn.worker.storage.evictFilePolicy',
  'celeborn.worker.graceful.shutdown.enabled',
  'celeborn.worker.graceful.shutdown.recoverPath',
  'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval',
  'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync',
  'celeborn.worker.graceful.shutdown.checkSlotsFinished.interval',
  'celeborn.worker.graceful.shutdown.checkSlotsFinished.timeout',
  'celeborn.worker.graceful.shutdown.timeout',
  'celeborn.worker.decommission.checkInterval',
  'celeborn.worker.decommission.forceExitTimeout',
  'celeborn.worker.congestionControl.enabled',
  'celeborn.worker.congestionControl.sample.time.window',
  'celeborn.worker.congestionControl.check.interval',
  'celeborn.worker.congestionControl.userProduceSpeed.high.watermark',
  'celeborn.worker.congestionControl.userProduceSpeed.low.watermark',
  'celeborn.worker.congestionControl.workerProduceSpeed.high.watermark',
  'celeborn.worker.congestionControl.workerProduceSpeed.low.watermark',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toBuffer(chunk: Buffer | string): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

function toSecureVersion(protocol: string): SecureVersion {
  if (protocol === 'TLSv1.3' || protocol === 'TLSv1.2' || protocol === 'TLSv1.1' || protocol === 'TLSv1') {
    return protocol;
  }
  throw new Error(`Unsupported TLS protocol version: ${protocol}`);
}

function parseCliArgs(argv: string[]): {
  host: string;
  port: number | null;
  internalPort: number | null;
  propsFile: string | null;
} {
  let host = '127.0.0.1';
  let port: number | null = null;
  let internalPort: number | null = null;
  let propsFile: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host' || argv[i] === '-h') host = argv[++i] ?? host;
    else if (argv[i] === '--port' || argv[i] === '-p') port = Number(argv[++i]);
    else if (argv[i] === '--internal-port') internalPort = Number(argv[++i]);
    else if (argv[i] === '--properties-file') propsFile = argv[++i] ?? null;
  }
  return { host, port, internalPort, propsFile };
}

function loadProperties(filePath: string): Properties {
  const props: Properties = {};
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq >= 0) props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return props;
}

function parseByteSize(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const match = /^(\d+)\s*([kmg]?)(?:b)?$/i.exec(raw.trim());
  if (!match) return fallback;
  const n = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'k') return n * 1024;
  if (unit === 'm') return n * 1024 * 1024;
  if (unit === 'g') return n * 1024 * 1024 * 1024;
  return n;
}

function parseStorageDirs(spec: string | undefined): StorageDir[] {
  return String(spec ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => {
      const [dirPath, ...rest] = item.split(':');
      let diskType = 'HDD';
      for (const token of rest) {
        if (token.toLowerCase().startsWith('disktype=')) diskType = token.slice(9).toUpperCase();
      }
      return { path: dirPath, diskType };
    });
}

function parseDurationMs(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const match = /^(\d+)\s*(ms|s|m)?$/i.exec(raw.trim());
  if (!match) return fallback;
  const n = Number(match[1]);
  const unit = (match[2] ?? 'ms').toLowerCase();
  if (unit === 's') return n * 1000;
  if (unit === 'm') return n * 60000;
  return n;
}

function toDiskInfo(d: StorageDir, monitorEnabled: boolean): MessageInitShape<typeof PbDiskInfoSchema> {
  let status = 0;
  if (monitorEnabled) {
    try {
      accessSync(d.path, constants.W_OK);
    } catch {
      status = 2;
    }
  }
  return {
    mountPoint: d.path,
    usableSpace: BigInt(1024 * 1024 * 1024),
    totalSpace: BigInt(2 * 1024 * 1024 * 1024),
    status,
    storageType: d.diskType === 'SSD' ? 2 : 1,
  };
}

function encodeJavaTransportReply(messageType: number, payload: Uint8Array): Buffer {
  const encoded = encodeJavaTransportMessage(messageType, payload);
  if (mutation === 'bad-suid') {
    const classNameBytes = Buffer.from('org.apache.celeborn.common.network.protocol.TransportMessage', 'utf8');
    const idx = encoded.indexOf(classNameBytes);
    if (idx >= 0) encoded[idx + classNameBytes.length] ^= 0x01;
  }
  return encoded;
}

interface RpcClientTlsConfig {
  pfx: Buffer;
  passphrase: string;
  ca: string | undefined;
  protocol: SecureVersion;
}

function sendOneShotRpc(
  host: string,
  port: number,
  endpoint: string,
  messageType: number,
  payload: Uint8Array,
  timeoutMs = 4000,
  tlsConfig?: RpcClientTlsConfig,
): Promise<RpcContent> {
  return new Promise<RpcContent>((resolveRpc, rejectRpc) => {
    const socket: TransportSocket = tlsConfig
      ? tlsConnect({
          host,
          port,
          servername: 'localhost',
          pfx: tlsConfig.pfx,
          passphrase: tlsConfig.passphrase,
          ca: tlsConfig.ca,
          minVersion: tlsConfig.protocol,
          maxVersion: tlsConfig.protocol,
          rejectUnauthorized: true,
        })
      : netConnect({ host, port });
    let done = false;
    const finish = (val: RpcContent | null, err?: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) rejectRpc(err);
      else if (val !== null) resolveRpc(val);
    };
    const timer = setTimeout(() => finish(null, new Error('RPC timeout')), timeoutMs);
    socket.on('error', err => finish(null, err));
    socket.on('close', () => finish(null, new Error('RPC closed')));
    socket.on(tlsConfig ? 'secureConnect' : 'connect', () => {
      const body = encodeNettyRpcRequest({
        senderHost: '127.0.0.1',
        senderPort: 0,
        receiverHost: host,
        receiverPort: port,
        endpoint,
        content: encodeJavaTransportReply(messageType, payload),
      });
      socket.write(encodeRpcRequestFrame(1n, body));
    });
    attachFrameReader(socket, frame => {
      const dec = decodeFrame(frame);
      if (dec.frameType !== FRAME_TYPE.RPC_RESPONSE) {
        finish(null, new Error(`Master returned frameType=${dec.frameType}`));
        return;
      }
      finish(decodeRpcContent(decodeRpcResponseFrame(frame).body));
    });
  });
}

function s3Http(
  endpointUrl: string,
  method: string,
  path: string,
  body: Buffer | null,
  headers: OutgoingHttpHeaders = {},
): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolveHttp, rejectHttp) => {
    const url = new URL(path, endpointUrl);
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        method,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer | string) => chunks.push(toBuffer(c)));
        res.on('end', () => resolveHttp({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', rejectHttp);
    if (body) req.write(body);
    req.end();
  });
}

async function main(): Promise<void> {
  const { host, port: cliPort, internalPort: cliInternalPort, propsFile } = parseCliArgs(process.argv.slice(2));
  if (!propsFile) throw new Error('Missing --properties-file');
  const props = loadProperties(propsFile);
  if (mutation !== 'accept-unknown-conf') {
    for (const key of Object.keys(props)) {
      if (key.startsWith('celeborn.worker.') && !KNOWN_WORKER_PROPS.has(key)) {
        throw new Error(`Unknown worker configuration property: ${key}`);
      }
    }
  }

  const readPort = (key: string, override?: number | null): number | undefined => {
    if (override !== undefined && override !== null && Number.isInteger(override) && override > 0) return override;
    const raw = props[key];
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  };
  const rolePorts: Partial<Record<RoleName, number>> = {
    rpc: readPort('celeborn.worker.rpc.port', cliPort),
    push: readPort('celeborn.worker.push.port'),
    fetch: readPort('celeborn.worker.fetch.port'),
    replicate: readPort('celeborn.worker.replicate.port'),
    http: readPort('celeborn.worker.http.port'),
    ...(props['celeborn.internal.port.enabled'] === 'true'
      ? { internal: readPort('celeborn.worker.internal.port', cliInternalPort) }
      : {}),
  };

  const storageDirs = parseStorageDirs(props['celeborn.worker.storage.dirs']);
  for (const dir of storageDirs) mkdirSync(dir.path, { recursive: true });
  const recoveryEnabled = props['celeborn.worker.graceful.shutdown.enabled'] === 'true';
  const recoveryDir = props['celeborn.worker.graceful.shutdown.recoverPath'];
  const recoveryFile = recoveryEnabled && recoveryDir ? join(recoveryDir, 'committed.json') : null;
  if (recoveryDir) mkdirSync(recoveryDir, { recursive: true });

  const directMemoryRatio = Number(props['celeborn.worker.directMemoryRatioForMemoryFileStorage'] ?? 0);
  const memoryMaxFileSize = parseByteSize(props['celeborn.worker.memoryFileStorage.maxFileSize'], 0);
  const shuffleChunkSize = parseByteSize(props['celeborn.shuffle.chunk.size'], 8 * 1024 * 1024);
  const availableTypes = (props['celeborn.storage.availableTypes'] ?? 'HDD').split(',').map(s => s.trim().toUpperCase());
  const evictFilePolicy = (props['celeborn.worker.storage.evictFilePolicy'] ?? '')
    .split(',')
    .map(s => s.trim().toUpperCase())
    .filter(Boolean);
  const s3Dir = props['celeborn.storage.s3.dir'] ?? '';
  const s3Endpoint = props['celeborn.hadoop.fs.s3a.endpoint'] ?? '';
  const s3Region = props['celeborn.storage.s3.endpoint.region'] ?? 'us-east-1';
  const s3AccessKey = props['celeborn.hadoop.fs.s3a.access.key'] ?? '';
  const s3SecretKey = props['celeborn.hadoop.fs.s3a.secret.key'] ?? '';
  const ossDir = props['celeborn.storage.oss.dir'] ?? '';
  const ossEndpoint = props['celeborn.storage.oss.endpoint'] ?? '';

  const s3SignedHttp = (
    endpointUrl: string,
    method: string,
    path: string,
    body: Buffer | null,
    useOss: boolean,
  ) => {
    if (useOss) {
      return s3Http(endpointUrl, method, path, body, { authorization: 'OSS oracle:sig' });
    }
    const url = new URL(path, endpointUrl);
    const signed = signAwsV4Headers({
      method,
      url,
      region: s3Region,
      accessKey: s3AccessKey,
      secretKey: mutation === 'bad-s3-sigv4' ? `${s3SecretKey}-wrong` : s3SecretKey,
      payload: body ?? undefined,
    });
    return s3Http(endpointUrl, method, path, body, signed);
  };
  const congestionEnabled = props['celeborn.worker.congestionControl.enabled'] === 'true' && mutation !== 'skip-congestion';
  const diskMonitorEnabled = props['celeborn.worker.monitor.disk.enabled'] === 'true';
  const congestionWindowMs = parseDurationMs(props['celeborn.worker.congestionControl.sample.time.window'], 2000);
  const userHighWatermark = parseByteSize(props['celeborn.worker.congestionControl.userProduceSpeed.high.watermark'], Number.MAX_SAFE_INTEGER);
  const userLowWatermark = parseByteSize(props['celeborn.worker.congestionControl.userProduceSpeed.low.watermark'], Math.floor(userHighWatermark / 2));
  const workerHighWatermark = parseByteSize(props['celeborn.worker.congestionControl.workerProduceSpeed.high.watermark'], Number.MAX_SAFE_INTEGER);
  const workerLowWatermark = parseByteSize(props['celeborn.worker.congestionControl.workerProduceSpeed.low.watermark'], Math.floor(workerHighWatermark / 2));
  const producedSamples: Array<{ ts: number; bytes: number }> = [];
  let userCongested = false;
  let highWorkload = false;
  let decommissionExitRequested = false;

  const refreshCongestion = (addedBytes = 0): void => {
    if (!congestionEnabled) return;
    const now = Date.now();
    if (addedBytes > 0) producedSamples.push({ ts: now, bytes: addedBytes });
    const cutoff = now - congestionWindowMs;
    while (producedSamples.length > 0 && producedSamples[0].ts < cutoff) producedSamples.shift();
    const sum = producedSamples.reduce((acc, s) => acc + s.bytes, 0);
    const rate = sum / Math.max(0.1, congestionWindowMs / 1000);
    if (rate > userHighWatermark) userCongested = true;
    else if (rate < userLowWatermark) userCongested = false;
    if (rate > workerHighWatermark) highWorkload = true;
    else if (rate < workerLowWatermark) highWorkload = false;
  };

  const activeSlots = new Map<string, ActiveSlot>();
  const committedFiles = new Map<string, CommittedFileEntry>();
  const commitCache = new Map<string, Buffer>();
  const registeredShuffles = new Set<string>();
  const shuffleMapperAttempts = new Map<string, number[]>();
  const unavailablePeers = new Map<string, UnavailablePeer>();
  const streams = new Map<bigint, StreamEntry>();
  let nextStreamId = 100n;
  let isRegistered = false;
  let isShutdown = false;
  let isDecommissioning = false;
  let gracefulExitRequested = false;
  let workerState: WorkerStateName = 'Normal';
  const metrics = {
    slotsAllocated: 0,
    writeSuccess: 0,
    writeFail: 0,
    replicateFail: 0,
    commitFail: 0,
    openSuccess: 0,
    openFail: 0,
    fetchLocalSuccess: 0,
    evictedFiles: 0,
  };

  if (recoveryFile && existsSync(recoveryFile)) {
    const saved: unknown = JSON.parse(readFileSync(recoveryFile, 'utf8'));
    if (isRecord(saved)) {
      for (const [key, entry] of Object.entries(saved)) {
        if (isRecord(entry) && typeof entry.shuffleKey === 'string' && typeof entry.fileName === 'string') {
          committedFiles.set(key, entry as unknown as CommittedFileEntry);
        }
      }
    }
  }

  const persistRecovery = (): void => {
    if (!recoveryFile || mutation === 'drop-recovery') return;
    writeFileSync(recoveryFile, JSON.stringify(Object.fromEntries(committedFiles)), 'utf8');
  };
  const slotKey = (shuffleKey: string, uniqueId: string, mode: number): string => `${shuffleKey}/${uniqueId}/${mode}`;
  const fileKey = (shuffleKey: string, fileName: string): string => `${shuffleKey}/${fileName}`;
  const parseRemoteTarget = (dirUri: string, shuffleKey: string, fileName: string): RemoteObjectTarget | null => {
    const match = /^(?:s3a?|oss):\/\/([^/]+)\/?(.*)$/.exec(dirUri);
    if (!match) return null;
    const prefix = match[2].replace(/^\/+|\/+$/g, '');
    return { bucket: match[1], key: prefix ? `${prefix}/${shuffleKey}/${fileName}` : `${shuffleKey}/${fileName}` };
  };

  const extractPkcs12Ca = (trustStorePath: string | undefined, pass: string | undefined): string | undefined => {
    if (!trustStorePath) return undefined;
    const res = spawnSync('openssl', ['pkcs12', '-in', trustStorePath, '-passin', 'env:CELEBORN_P12_PASS', '-nokeys'], {
      encoding: 'utf8',
      env: { ...process.env, CELEBORN_P12_PASS: pass ?? '' },
    });
    if (res.status !== 0) throw new Error(`Failed to load PKCS#12 trustStore ${trustStorePath}: ${res.stderr}`);
    return res.stdout;
  };

  const resolveSslProp = (role: RoleName, key: string): string | undefined => {
    if (role === 'rpc') {
      return props[`celeborn.ssl.rpc_service.${key}`] ?? props[`celeborn.ssl.rpc.${key}`];
    }
    return props[`celeborn.ssl.${role}.${key}`];
  };

  const rpcTlsEnabled = resolveSslProp('rpc', 'enabled') === 'true';
  const rpcClientTls: RpcClientTlsConfig | undefined = rpcTlsEnabled
    ? {
        pfx: readFileSync(resolveSslProp('rpc', 'keyStore')!),
        passphrase: resolveSslProp('rpc', 'keyStorePassword') ?? '',
        ca: extractPkcs12Ca(resolveSslProp('rpc', 'trustStore'), resolveSslProp('rpc', 'trustStorePassword')),
        protocol: toSecureVersion(resolveSslProp('rpc', 'protocol') ?? 'TLSv1.3'),
      }
    : undefined;

  const replicateTlsEnabled = props['celeborn.ssl.replicate.enabled'] === 'true';
  const replicateTlsProto = toSecureVersion(props['celeborn.ssl.replicate.protocol'] ?? 'TLSv1.3');
  const replicateTlsCa = replicateTlsEnabled
    ? extractPkcs12Ca(props['celeborn.ssl.replicate.trustStore'], props['celeborn.ssl.replicate.trustStorePassword'])
    : undefined;

  async function replicateToPeer(peer: PbPartitionLocation, frameBuf: Buffer): Promise<number> {
    if (mutation === 'drop-replica') return STATUS_CODE.SUCCESS;
    return new Promise<number>(resolveRep => {
      const sock: TransportSocket = replicateTlsEnabled
        ? tlsConnect({
            host: peer.host,
            port: peer.replicatePort,
            servername: 'localhost',
            pfx: readFileSync(props['celeborn.ssl.replicate.keyStore']!),
            passphrase: props['celeborn.ssl.replicate.keyStorePassword'] ?? '',
            ca: replicateTlsCa,
            minVersion: replicateTlsProto,
            maxVersion: replicateTlsProto,
            rejectUnauthorized: true,
          })
        : netConnect({ host: peer.host, port: peer.replicatePort });
      let done = false;
      const finish = (code: number): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.destroy();
        if (
          code !== STATUS_CODE.SUCCESS &&
          code !== STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED &&
          code !== STATUS_CODE.PUSH_DATA_SUCCESS_PRIMARY_CONGESTED
        ) {
          metrics.replicateFail += 1;
          if (mutation !== 'skip-unavailable-peers') {
            unavailablePeers.set(`${peer.host}:${peer.rpcPort}:${peer.replicatePort}`, {
              host: peer.host,
              rpcPort: peer.rpcPort,
              pushPort: peer.pushPort,
              fetchPort: peer.fetchPort,
              replicatePort: peer.replicatePort,
              timestamp: Date.now(),
            });
          }
        }
        resolveRep(code);
      };
      const timer = setTimeout(() => finish(STATUS_CODE.PUSH_DATA_TIMEOUT_REPLICA), 3000);
      sock.on('error', () => finish(STATUS_CODE.PUSH_DATA_CONNECTION_EXCEPTION_REPLICA));
      sock.on(replicateTlsEnabled ? 'secureConnect' : 'connect', () => sock.write(frameBuf));
      attachFrameReader(sock, frame => {
        const resp = decodeRpcResponseFrame(frame);
        finish(resp.body.length === 0 ? STATUS_CODE.SUCCESS : resp.body[0]);
      });
    });
  }

  const maybeExitAfterDrain = (): void => {
    if (gracefulExitRequested && activeSlots.size === 0) {
      persistRecovery();
      setTimeout(() => process.exit(0), 50);
    }
  };

  const parseEndpoints = (raw: string | undefined) =>
    (raw ?? '')
      .split(',')
      .map(ep => ep.trim())
      .filter(Boolean)
      .map(ep => {
        const [h, p] = ep.split(':');
        return { host: h, port: Number(p) };
      });
  const masterEndpoints = parseEndpoints(props['celeborn.master.endpoints']);
  const internalMasterEndpoints = parseEndpoints(props['celeborn.master.internal.endpoints'] ?? props['celeborn.master.endpoints']);
  let currentMasterIndex = 0;

  async function registerWithMaster(): Promise<boolean> {
    for (let i = 0; i < masterEndpoints.length; i += 1) {
      const idx = (currentMasterIndex + i) % masterEndpoints.length;
      const target = masterEndpoints[idx];
      try {
        const regPayload = encodeProto(PbRegisterWorkerSchema, {
          host,
          rpcPort: mutation === 'bad-register-port' ? 0 : (rolePorts.rpc ?? 0),
          pushPort: rolePorts.push ?? 0,
          fetchPort: rolePorts.fetch ?? 0,
          replicatePort: rolePorts.replicate ?? 0,
          disks: storageDirs.map(d => toDiskInfo(d, diskMonitorEnabled)),
          requestId: `reg-${Date.now()}`,
          ...(rolePorts.internal ? { internalPort: rolePorts.internal } : {}),
        });
        await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MessageType.REGISTER_WORKER, regPayload, 4000, rpcClientTls);
        currentMasterIndex = idx;
        isRegistered = true;
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  const stateToProto = (): PbWorkerStatus_State => {
    const map: Record<WorkerStateName, PbWorkerStatus_State> = {
      Normal: PbWorkerStatus_State.Normal,
      Idle: PbWorkerStatus_State.Idle,
      Exit: PbWorkerStatus_State.Exit,
      InDecommissionThenIdle: PbWorkerStatus_State.InDecommissionThenIdle,
      InDecommission: PbWorkerStatus_State.InDecommission,
      InGraceFul: PbWorkerStatus_State.InGraceFul,
      InExit: PbWorkerStatus_State.InExit,
    };
    return map[workerState];
  };

  async function notifyMaster(messageType: MessageType, payload: Uint8Array): Promise<void> {
    const target = masterEndpoints[currentMasterIndex];
    if (!target) return;
    try {
      await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, messageType, payload, 1500, rpcClientTls);
    } catch {
      void 0;
    }
  }

  const selfWorkerInfo = () => ({
    host,
    rpcPort: rolePorts.rpc ?? 0,
    pushPort: rolePorts.push ?? 0,
    fetchPort: rolePorts.fetch ?? 0,
    replicatePort: rolePorts.replicate ?? 0,
    internalPort: rolePorts.internal ?? 0,
  });

  async function sendHeartbeat(): Promise<void> {
    const target = masterEndpoints[currentMasterIndex];
    if (!target) return;
    refreshCongestion();
    const activeShuffles = [...new Set([...activeSlots.values(), ...committedFiles.values()].map(s => s.shuffleKey))];
    try {
      const hbPayload = encodeProto(PbHeartbeatFromWorkerSchema, {
        ...selfWorkerInfo(),
        disks: storageDirs.map(d => toDiskInfo(d, diskMonitorEnabled)),
        activeShuffleKeys: activeShuffles,
        requestId: `hb-${Date.now()}`,
        highWorkload,
        workerStatus: { state: stateToProto(), stateStartTime: BigInt(Date.now()) },
      });
      const reply = await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MessageType.HEARTBEAT_FROM_WORKER, hbPayload, 1500, rpcClientTls);
      if (reply.kind !== 'transport') return;
      const decoded = decodeProto(PbHeartbeatFromWorkerResponseSchema, reply.payload);
      if (!decoded.registered) {
        await registerWithMaster();
        return;
      }
      if (mutation !== 'skip-expired-cleanup') {
        let removedAny = false;
        for (const expired of decoded.expiredShuffleKeys) {
          for (const [k, v] of committedFiles) {
            if (v.shuffleKey !== expired) continue;
            if (mutation !== 'resurrect-expired-recovery' && v.diskPath && existsSync(v.diskPath)) {
              rmSync(v.diskPath, { force: true });
            }
            if (v.s3Object && v.remoteEndpointUrl && mutation !== 'skip-s3-expiry-delete') {
              try {
                await s3SignedHttp(
                  v.remoteEndpointUrl,
                  'DELETE',
                  `/${v.s3Object.bucket}/${v.s3Object.key}`,
                  null,
                  v.storageType === STORAGE_TYPE.OSS,
                );
              } catch {
                void 0;
              }
            }
            committedFiles.delete(k);
            removedAny = true;
          }
          for (const [k, v] of activeSlots) if (v.shuffleKey === expired) activeSlots.delete(k);
          registeredShuffles.delete(expired);
          shuffleMapperAttempts.delete(expired);
        }
        if (removedAny && mutation !== 'resurrect-expired-recovery') persistRecovery();
      }
      if (decoded.workerEventType === WorkerEventType.Graceful && !gracefulExitRequested) {
        isShutdown = true;
        gracefulExitRequested = true;
        workerState = 'InGraceFul';
        await notifyMaster(
          MessageType.REPORT_WORKER_FAILURE,
          encodeProto(PbReportWorkerUnavailableSchema, { unavailable: [selfWorkerInfo()], requestId: `unavail-${Date.now()}` }),
        );
        maybeExitAfterDrain();
        return;
      }
      if (decoded.workerEventType === WorkerEventType.Immediately) {
        isShutdown = true;
        workerState = 'InExit';
        await notifyMaster(MessageType.WORKER_LOST, encodeProto(PbWorkerLostSchema, { ...selfWorkerInfo(), requestId: `lost-${Date.now()}` }));
        setTimeout(() => process.exit(0), 20);
        return;
      }
      if (
        (decoded.workerEventType === WorkerEventType.DecommissionThenIdle ||
          decoded.workerEventType === WorkerEventType.Decommission) &&
        workerState === 'Normal' &&
        mutation !== 'skip-decommission'
      ) {
        isShutdown = true;
        isDecommissioning = true;
        workerState = decoded.workerEventType === WorkerEventType.Decommission ? 'InDecommission' : 'InDecommissionThenIdle';
        if (decoded.workerEventType === WorkerEventType.Decommission) decommissionExitRequested = true;
        const payload =
          mutation === 'empty-decommission-report'
            ? Buffer.alloc(0)
            : encodeProto(PbReportWorkerDecommissionSchema, { workers: [selfWorkerInfo()], requestId: `decomm-${Date.now()}` });
        await notifyMaster(MessageType.REPORT_WORKER_DECOMMISSION, payload);
      }
      if (decommissionExitRequested && activeSlots.size === 0 && committedFiles.size === 0) {
        setTimeout(() => process.exit(0), 50);
        return;
      }
      if (workerState === 'InDecommissionThenIdle' && activeSlots.size === 0 && committedFiles.size === 0) {
        workerState = 'Idle';
        isDecommissioning = false;
      }
      if (decoded.workerEventType === WorkerEventType.Recommission && (workerState === 'InDecommissionThenIdle' || workerState === 'Idle')) {
        isShutdown = false;
        isDecommissioning = false;
        workerState = 'Normal';
      }
    } catch {
      currentMasterIndex = (currentMasterIndex + 1) % masterEndpoints.length;
      await registerWithMaster();
    }
  }

  const secretCache = new Map<string, string>();
  async function fetchAppSecret(appId: string): Promise<string | null> {
    const cached = secretCache.get(appId);
    if (cached !== undefined) return cached;
    for (const target of internalMasterEndpoints) {
      try {
        const reply = await sendOneShotRpc(
          target.host,
          target.port,
          RPC_ENDPOINT.MASTER_INTERNAL,
          MessageType.APPLICATION_META_REQUEST,
          encodeProto(PbApplicationMetaRequestSchema, { appId }),
        );
        if (reply.kind !== 'transport') continue;
        const meta = decodeProto(PbApplicationMetaSchema, reply.payload);
        secretCache.set(appId, meta.secret);
        return meta.secret;
      } catch {
        continue;
      }
    }
    return null;
  }

  const authEnabled = props['celeborn.auth.enabled'] === 'true';

  async function handleSaslFrame(socket: TransportSocket, state: SaslState, frame: Buffer): Promise<boolean> {
    const dec = decodeFrame(frame);
    if (dec.frameType !== FRAME_TYPE.RPC_REQUEST) return false;
    const rpc = decodeRpcRequestFrame(frame);
    let inner: RpcContent;
    try {
      inner = decodeRpcContent(rpc.body);
    } catch {
      return false;
    }
    if (inner.kind !== 'transport' || inner.messageType !== MessageType.SASL_REQUEST) return false;
    const req = decodeProto(PbSaslRequestSchema, inner.payload);
    if (!state.nonce) {
      state.nonce = 'refworkernonce01';
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.from(`realm="default",nonce="${state.nonce}",qop="auth",charset=utf-8,algorithm=md5-sess`, 'utf8')));
      return true;
    }
    const attrs = parseDigestAttributes(Buffer.from(req.payload).toString('utf8'));
    const appId = Buffer.from(attrs.username ?? '', 'base64').toString('utf8');
    const secret = await fetchAppSecret(appId);
    if (!secret) {
      socket.write(encodeRpcFailureFrame(rpc.requestId, `Unknown appId ${appId}`));
      return true;
    }
    const { response, rspauth } = computeDigestMd5Hashes(
      attrs.username ?? '',
      Buffer.from(secret, 'utf8').toString('base64'),
      attrs.realm ?? 'default',
      attrs.nonce ?? '',
      attrs.cnonce ?? '',
      attrs.nc ?? '',
      attrs.qop ?? '',
      attrs['digest-uri'] ?? '',
    );
    if (response !== (attrs.response ?? '').toLowerCase()) {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'SASL authentication failed'));
      return true;
    }
    state.authenticated = true;
    state.clientId = appId;
    socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.from(`rspauth=${rspauth}`, 'utf8')));
    return true;
  }

  const checkAppAuth = (socket: TransportSocket, requestId: bigint, saslState: SaslState, appId: string): boolean => {
    if (authEnabled && saslState.clientId && appId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
      socket.write(encodeRpcFailureFrame(requestId, `Access denied: ${saslState.clientId} != ${appId}`));
      return false;
    }
    return true;
  };

  async function handleRpcSocketFrame(socket: TransportSocket, frame: Buffer, saslState: SaslState): Promise<void> {
    const dec = decodeFrame(frame);
    if (dec.frameType === FRAME_TYPE.ONE_WAY_MESSAGE) {
      const req = decodeNettyRpcRequest(dec.body);
      if (req.endpoint === RPC_ENDPOINT.WORKER_INTERNAL && req.content.kind === 'transport' && req.content.messageType === MessageType.APPLICATION_META) {
        const meta = decodeProto(PbApplicationMetaSchema, req.content.payload);
        if (meta.appId && meta.secret) secretCache.set(meta.appId, meta.secret);
      }
      return;
    }
    if (dec.frameType !== FRAME_TYPE.RPC_REQUEST) return;
    const rpc = decodeRpcRequestFrame(frame);
    const req = decodeNettyRpcRequest(rpc.body);
    if (req.endpoint === RPC_ENDPOINT.VERIFIER) {
      socket.write(encodeRpcResponseFrame(rpc.requestId, encodeJavaBoolean(req.content.kind === 'check-existence' && req.content.name === RPC_ENDPOINT.WORKER)));
      return;
    }
    if (req.content.kind !== 'transport') {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'Unsupported RPC content'));
      return;
    }
    if (mutation === 'skip-v2-serde' && req.content.serdeVersion === 'V2') {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'V2 serde disabled by mutation'));
      return;
    }
    const { messageType, payload } = req.content;
    if (messageType === MessageType.RESERVE_SLOTS) {
      const rs = decodeReserveSlots(payload);
      if (!checkAppAuth(socket, rpc.requestId, saslState, rs.applicationId)) return;
      if (isShutdown) {
        socket.write(encodeRpcResponseFrame(rpc.requestId, encodeJavaTransportMessage(MessageType.RESERVE_SLOTS_RESPONSE, encodeProto(PbReserveSlotsResponseSchema, { status: STATUS_CODE.WORKER_SHUTDOWN, reason: 'shutting down' }))));
        return;
      }
      const sk = `${rs.applicationId}-${rs.shuffleId}`;
      registeredShuffles.add(sk);
      for (const [mode, locs] of [
        [0, rs.primaryLocations],
        [1, rs.replicaLocations],
      ] as const) {
        for (const loc of locs) {
          const uniqueId = `${loc.id}-${loc.epoch}`;
          const locMode = loc.mode ?? mode;
          activeSlots.set(slotKey(sk, uniqueId, locMode), {
            shuffleKey: sk,
            appId: rs.applicationId,
            uniqueId,
            fileName: `${loc.id}-${loc.epoch}-${locMode}`,
            mode: locMode,
            peer: loc.peer,
            partitionType: rs.partitionType,
            rangeReadFilter: rs.rangeReadFilter,
            isSegmentGranularityVisible: rs.isSegmentGranularityVisible,
            splitThreshold: Number(rs.splitThreshold),
            splitMode: rs.splitMode,
            partitionSplitEnabled: rs.partitionSplitEnabled,
            chunks: [],
            mapIds: new Set(),
            mapRecords: [],
            currentRegion: null,
            currentSegments: new Map(),
            bytesWritten: 0,
            useS3: (rs.availableStorageTypes & STORAGE_MASK.S3) > 0 || (availableTypes.length === 1 && availableTypes[0] === 'S3'),
            useOss: (rs.availableStorageTypes & STORAGE_MASK.OSS) > 0 || (availableTypes.length === 1 && availableTypes[0] === 'OSS'),
            requestedMountPoint: loc.storageInfo?.mountPoint || undefined,
            requestedStorageType: loc.storageInfo?.type,
          });
          metrics.slotsAllocated += 1;
        }
      }
      socket.write(encodeRpcResponseFrame(rpc.requestId, encodeJavaTransportMessage(MessageType.RESERVE_SLOTS_RESPONSE, encodeProto(PbReserveSlotsResponseSchema, { status: STATUS_CODE.SUCCESS }))));
      return;
    }
    if (messageType === MessageType.COMMIT_FILES) {
      const cf = decodeProto(PbCommitFilesSchema, payload);
      if (!checkAppAuth(socket, rpc.requestId, saslState, cf.applicationId)) return;
      if (cf.mockFailure) {
        socket.write(
          encodeRpcResponseFrame(
            rpc.requestId,
            encodeJavaTransportMessage(
              MessageType.COMMIT_FILES_RESPONSE,
              encodeProto(PbCommitFilesResponseSchema, {
                status: STATUS_CODE.COMMIT_FILES_MOCK_FAILURE,
                failedPrimaryIds: cf.primaryIds,
                failedReplicaIds: cf.replicaIds,
              }),
            ),
          ),
        );
        return;
      }
      const sk = `${cf.applicationId}-${cf.shuffleId}`;
      const cacheKey = `${sk}:${cf.epoch}`;
      const cached = commitCache.get(cacheKey);
      if (cached) {
        socket.write(encodeRpcResponseFrame(rpc.requestId, cached));
        return;
      }
      if (!registeredShuffles.has(sk)) {
        socket.write(
          encodeRpcResponseFrame(
            rpc.requestId,
            encodeJavaTransportMessage(
              MessageType.COMMIT_FILES_RESPONSE,
              encodeProto(PbCommitFilesResponseSchema, {
                status: STATUS_CODE.SHUFFLE_UNREGISTERED,
                failedPrimaryIds: cf.primaryIds,
                failedReplicaIds: cf.replicaIds,
              }),
            ),
          ),
        );
        return;
      }
      if (cf.mapAttempts.length > 0) {
        const existing = shuffleMapperAttempts.get(sk);
        if (!existing) shuffleMapperAttempts.set(sk, [...cf.mapAttempts]);
        else {
          for (let i = 0; i < cf.mapAttempts.length; i += 1) {
            if (cf.mapAttempts[i] !== -1 && (existing[i] === undefined || existing[i] === -1)) existing[i] = cf.mapAttempts[i];
          }
        }
      }

      const committedPrimaryIds: string[] = [];
      const committedReplicaIds: string[] = [];
      const failedPrimaryIds: string[] = [];
      const failedReplicaIds: string[] = [];
      const primaryInfos: Record<string, MessageInitShape<typeof PbStorageInfoSchema>> = {};
      const replicaInfos: Record<string, MessageInitShape<typeof PbStorageInfoSchema>> = {};
      const mapIdBitmap: Record<string, Uint8Array> = {};
      let totalWritten = 0;

      const uploadMultipart = async (
        endpoint: string,
        target: RemoteObjectTarget,
        combined: Buffer,
        useOss: boolean,
        forceSinglePut: boolean,
        existingUploadId: string | null = null,
      ): Promise<void> => {
        if (forceSinglePut) {
          const putRes = await s3SignedHttp(endpoint, 'PUT', `/${target.bucket}/${target.key}`, combined, useOss);
          if (!putRes.status || putRes.status >= 400) {
            throw new Error(`Remote PUT failed (${putRes.status}): ${putRes.body.toString('utf8')}`);
          }
          return;
        }
        let uploadId = existingUploadId;
        if (!uploadId) {
          const init = await s3SignedHttp(endpoint, 'POST', `/${target.bucket}/${target.key}?uploads`, null, useOss);
          if (!init.status || init.status >= 400) {
            throw new Error(`Remote InitiateMultipartUpload failed (${init.status}): ${init.body.toString('utf8')}`);
          }
          uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.body.toString('utf8'))?.[1] ?? null;
        }
        const mid = Math.max(1, Math.floor(combined.length / 2));
        const parts = combined.length > 1 ? [combined.subarray(0, mid), combined.subarray(mid)] : [combined];
        const etags: Array<{ num: number; etag: string | undefined }> = [];
        for (let p = 0; p < parts.length; p += 1) {
          const up = await s3SignedHttp(
            endpoint,
            'PUT',
            `/${target.bucket}/${target.key}?partNumber=${p + 1}&uploadId=${uploadId}`,
            parts[p],
            useOss,
          );
          if (!up.status || up.status >= 400) {
            throw new Error(`Remote UploadPart failed (${up.status}): ${up.body.toString('utf8')}`);
          }
          etags.push({ num: p + 1, etag: up.headers.etag });
        }
        const completeXml = `<CompleteMultipartUpload>${etags.map(e => `<Part><PartNumber>${e.num}</PartNumber><ETag>${e.etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
        const done = await s3SignedHttp(
          endpoint,
          'POST',
          `/${target.bucket}/${target.key}?uploadId=${uploadId}`,
          Buffer.from(completeXml, 'utf8'),
          useOss,
        );
        if (!done.status || done.status >= 400) {
          throw new Error(`Remote CompleteMultipartUpload failed (${done.status}): ${done.body.toString('utf8')}`);
        }
      };

      const commitList = async (
        ids: string[],
        mode: number,
        outIds: string[],
        failIds: string[],
        outInfos: Record<string, MessageInitShape<typeof PbStorageInfoSchema>>,
      ): Promise<void> => {
        for (const uid of ids) {
          const key = slotKey(sk, uid, mode);
          const slot = activeSlots.get(key);
          if (!slot) {
            failIds.push(uid);
            continue;
          }
          const combined = Buffer.concat(slot.chunks);
          totalWritten += combined.length;
          let storageType: number = STORAGE_TYPE.HDD;
          let diskPath: string | null = null;
          let remoteObject: RemoteObjectTarget | null = null;
          let remoteEndpointUrl: string | null = null;
          const memEligible = directMemoryRatio > 0 && memoryMaxFileSize > 0 && availableTypes.includes('MEMORY');
          if (memEligible && combined.length <= memoryMaxFileSize) {
            storageType = STORAGE_TYPE.MEMORY;
          } else if (slot.useS3 && s3Endpoint && mutation !== 'skip-s3') {
            if (memEligible && combined.length > memoryMaxFileSize) metrics.evictedFiles += 1;
            const target = parseRemoteTarget(s3Dir, sk, slot.fileName)!;
            await uploadMultipart(s3Endpoint, target, combined, false, mutation === 'single-put-s3', slot.uploadId ?? null);
            storageType = STORAGE_TYPE.S3;
            remoteObject = target;
            remoteEndpointUrl = s3Endpoint;
          } else if (slot.useOss && ossEndpoint && mutation !== 'skip-oss') {
            if (memEligible && combined.length > memoryMaxFileSize) metrics.evictedFiles += 1;
            const target = parseRemoteTarget(ossDir, sk, slot.fileName)!;
            await uploadMultipart(ossEndpoint, target, combined, true, false, slot.uploadId ?? null);
            storageType = STORAGE_TYPE.OSS;
            remoteObject = target;
            remoteEndpointUrl = ossEndpoint;
          } else {
            const isEviction = memEligible && combined.length > memoryMaxFileSize;
            if (isEviction) metrics.evictedFiles += 1;
            const evictionPreferredDir = isEviction
              ? evictFilePolicy
                  .filter(t => t === 'SSD' || t === 'HDD')
                  .map(t => storageDirs.find(d => d.diskType === t))
                  .find((d): d is StorageDir => d !== undefined)
              : undefined;
            const targetDir =
              evictionPreferredDir ??
              (slot.requestedMountPoint ? storageDirs.find(d => d.path === slot.requestedMountPoint) : undefined) ??
              (slot.requestedStorageType === STORAGE_TYPE.SSD || slot.requestedStorageType === STORAGE_TYPE.HDD
                ? storageDirs.find(d => (d.diskType === 'SSD' ? STORAGE_TYPE.SSD : STORAGE_TYPE.HDD) === slot.requestedStorageType)
                : undefined) ??
              storageDirs[0];
            diskPath = join(targetDir.path, 'celeborn-worker', 'shuffle_data', sk, slot.fileName);
            mkdirSync(dirname(diskPath), { recursive: true });
            writeFileSync(diskPath, combined);
            storageType = targetDir.diskType === 'SSD' ? STORAGE_TYPE.SSD : STORAGE_TYPE.HDD;
          }
          if (slot.rangeReadFilter && mutation !== 'drop-map-bitmap') {
            mapIdBitmap[uid] = encodeRoaringBitmap(slot.mapIds);
          }
          committedFiles.set(fileKey(sk, slot.fileName), {
            shuffleKey: sk,
            appId: slot.appId,
            uniqueId: uid,
            fileName: slot.fileName,
            partitionType: slot.partitionType,
            isSegmentGranularityVisible: slot.isSegmentGranularityVisible,
            storageType,
            diskPath,
            s3Object: remoteObject,
            remoteEndpointUrl,
            memoryBase64: storageType === STORAGE_TYPE.MEMORY ? combined.toString('base64') : null,
            mapRecords: slot.mapRecords.map(r => ({ subpartitionId: r.subpartitionId, segmentId: r.segmentId, isBroadcast: r.isBroadcast, base64: r.raw.toString('base64') })),
            size: combined.length,
          });
          activeSlots.delete(key);
          outIds.push(uid);
          const scheme = storageType === STORAGE_TYPE.OSS ? 'oss' : 's3a';
          const chunkOffsets =
            slot.partitionType === PARTITION_TYPE.REDUCE && !remoteObject
              ? splitIntoChunks(combined).offsets.map(BigInt)
              : [];
          outInfos[uid] = {
            type: storageType,
            finalResult: true,
            filePath: remoteObject ? `${scheme}://${remoteObject.bucket}/${remoteObject.key}` : (diskPath ?? ''),
            fileSize: BigInt(combined.length),
            chunkOffsets,
          };
        }
      };

      await commitList(cf.primaryIds, 0, committedPrimaryIds, failedPrimaryIds, primaryInfos);
      await commitList(cf.replicaIds, 1, committedReplicaIds, failedReplicaIds, replicaInfos);
      persistRecovery();

      const respBuf = encodeJavaTransportReply(
        MessageType.COMMIT_FILES_RESPONSE,
        encodeProto(PbCommitFilesResponseSchema, {
          status: failedPrimaryIds.length === 0 && failedReplicaIds.length === 0 ? STATUS_CODE.SUCCESS : STATUS_CODE.PARTIAL_SUCCESS,
          committedPrimaryIds,
          committedReplicaIds,
          failedPrimaryIds,
          failedReplicaIds,
          committedPrimaryStorageInfos: primaryInfos,
          committedReplicaStorageInfos: replicaInfos,
          mapIdBitmap,
          totalWritten: mutation === 'bad-commit-accounting' ? 0n : BigInt(totalWritten),
          fileCount: mutation === 'bad-commit-accounting' ? 0 : committedPrimaryIds.length + committedReplicaIds.length,
        }),
      );
      commitCache.set(cacheKey, respBuf);
      socket.write(encodeRpcResponseFrame(rpc.requestId, respBuf));
      maybeExitAfterDrain();
      return;
    }
    if (messageType === MessageType.DESTROY) {
      const ds = decodeProto(PbDestroyWorkerSlotsSchema, payload);
      const appId = ds.shuffleKey.slice(0, ds.shuffleKey.lastIndexOf('-'));
      if (!checkAppAuth(socket, rpc.requestId, saslState, appId)) return;
      let removedCommitted = false;
      for (const [mode, targets] of [
        [0, ds.primaryLocations],
        [1, ds.replicaLocation],
      ] as const) {
        for (const uid of targets) {
          const sKey = slotKey(ds.shuffleKey, uid, mode);
          const active = activeSlots.get(sKey);
          if (
            active?.uploadId &&
            active.uploadTarget &&
            active.uploadEndpoint &&
            mutation !== 'skip-s3-abort' &&
            mutation !== 'skip-oss-abort'
          ) {
            try {
              await s3SignedHttp(
                active.uploadEndpoint,
                'DELETE',
                `/${active.uploadTarget.bucket}/${active.uploadTarget.key}?uploadId=${active.uploadId}`,
                null,
                active.useOss,
              );
            } catch {
              void 0;
            }
          }
          activeSlots.delete(sKey);
          const fk = fileKey(ds.shuffleKey, `${uid}-${mode}`);
          const file = committedFiles.get(fk);
          if (file?.diskPath && existsSync(file.diskPath)) rmSync(file.diskPath, { force: true });
          if (committedFiles.delete(fk)) removedCommitted = true;
        }
      }
      if (removedCommitted) persistRecovery();
      socket.write(encodeRpcResponseFrame(rpc.requestId, encodeJavaTransportMessage(MessageType.DESTROY_RESPONSE, encodeProto(PbDestroyWorkerSlotsResponseSchema, { status: STATUS_CODE.SUCCESS }))));
    }
  }

  async function handlePushFrame(socket: TransportSocket, frame: Buffer, saslState: SaslState): Promise<void> {
    const dec = decodeFrame(frame);
    if (dec.frameType === FRAME_TYPE.RPC_REQUEST) {
      const rpc = decodeRpcRequestFrame(frame);
      const inner = decodeRpcContent(rpc.body);
      if (inner.kind === 'transport') {
        if (inner.messageType === MessageType.PUSH_DATA_HAND_SHAKE) {
          const hs = decodeProto(PbPushDataHandShakeSchema, inner.payload);
          const slot = activeSlots.get(slotKey(hs.shuffleKey, hs.partitionUniqueId, hs.mode));
          if (slot) {
            slot.numSubpartitions = hs.numPartitions;
            if (hs.mode === 0 && slot.peer) {
              const fwd = encodeRpcRequestFrame(
                rpc.requestId,
                encodeTransportMessage(
                  MessageType.PUSH_DATA_HAND_SHAKE,
                  encodeProto(PbPushDataHandShakeSchema, {
                    mode: 1,
                    shuffleKey: hs.shuffleKey,
                    partitionUniqueId: hs.partitionUniqueId,
                    attemptId: hs.attemptId,
                    numPartitions: hs.numPartitions,
                    bufferSize: hs.bufferSize,
                  }),
                ),
              );
              await replicateToPeer(slot.peer, fwd);
            }
          }
        } else if (inner.messageType === MessageType.REGION_START) {
          const rs = decodeProto(PbRegionStartSchema, inner.payload);
          const slot = activeSlots.get(slotKey(rs.shuffleKey, rs.partitionUniqueId, rs.mode));
          if (slot) {
            slot.currentRegion = { index: rs.currentRegionIndex, isBroadcast: rs.isBroadcast };
            if (rs.mode === 0 && slot.peer) {
              const fwd = encodeRpcRequestFrame(
                rpc.requestId,
                encodeTransportMessage(
                  MessageType.REGION_START,
                  encodeProto(PbRegionStartSchema, {
                    mode: 1,
                    shuffleKey: rs.shuffleKey,
                    partitionUniqueId: rs.partitionUniqueId,
                    attemptId: rs.attemptId,
                    currentRegionIndex: rs.currentRegionIndex,
                    isBroadcast: rs.isBroadcast,
                  }),
                ),
              );
              await replicateToPeer(slot.peer, fwd);
            }
          }
        } else if (inner.messageType === MessageType.REGION_FINISH) {
          const rf = decodeProto(PbRegionFinishSchema, inner.payload);
          const slot = activeSlots.get(slotKey(rf.shuffleKey, rf.partitionUniqueId, rf.mode));
          if (slot) {
            slot.currentRegion = null;
            if (rf.mode === 0 && slot.peer) {
              const fwd = encodeRpcRequestFrame(
                rpc.requestId,
                encodeTransportMessage(
                  MessageType.REGION_FINISH,
                  encodeProto(PbRegionFinishSchema, {
                    mode: 1,
                    shuffleKey: rf.shuffleKey,
                    partitionUniqueId: rf.partitionUniqueId,
                    attemptId: rf.attemptId,
                  }),
                ),
              );
              await replicateToPeer(slot.peer, fwd);
            }
          }
        } else if (inner.messageType === MessageType.SEGMENT_START) {
          const ss = decodeProto(PbSegmentStartSchema, inner.payload);
          const slot = activeSlots.get(slotKey(ss.shuffleKey, ss.partitionUniqueId, ss.mode));
          if (slot) {
            slot.currentSegments.set(ss.subPartitionId, ss.segmentId);
            if (ss.mode === 0 && slot.peer) {
              const fwd = encodeRpcRequestFrame(
                rpc.requestId,
                encodeTransportMessage(
                  MessageType.SEGMENT_START,
                  encodeProto(PbSegmentStartSchema, {
                    mode: 1,
                    shuffleKey: ss.shuffleKey,
                    partitionUniqueId: ss.partitionUniqueId,
                    attemptId: ss.attemptId,
                    subPartitionId: ss.subPartitionId,
                    segmentId: ss.segmentId,
                  }),
                ),
              );
              await replicateToPeer(slot.peer, fwd);
            }
          }
        }
      }
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
      return;
    }
    if (dec.frameType === FRAME_TYPE.PUSH_DATA) {
      const pd = decodePushDataFrame(frame);
      const pdAppId = pd.shuffleKey.slice(0, pd.shuffleKey.lastIndexOf('-'));
      if (!checkAppAuth(socket, pd.requestId, saslState, pdAppId)) return;
      if (isShutdown) {
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.HARD_SPLIT])));
        return;
      }
      const slot = activeSlots.get(slotKey(pd.shuffleKey, pd.partitionUniqueId, pd.mode));
      if (!slot) {
        const attempts = shuffleMapperAttempts.get(pd.shuffleKey);
        if (attempts && pd.body.length >= 16) {
          const batches = parseBatches(pd.body);
          if (batches.length > 0 && attempts[batches[0].mapId] !== undefined) {
            const code =
              attempts[batches[0].mapId] === -1 && mutation !== 'wrong-hard-split-late-push'
                ? STATUS_CODE.HARD_SPLIT
                : STATUS_CODE.MAP_ENDED;
            socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([code])));
            return;
          }
        }
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.PUSH_DATA_FAIL_PARTITION_NOT_FOUND])));
        return;
      }
      if (slot.partitionSplitEnabled && slot.splitThreshold > 0 && slot.bytesWritten >= slot.splitThreshold) {
        if (slot.splitMode === SPLIT_MODE.SOFT) {
          slot.chunks.push(Buffer.from(pd.body));
          slot.bytesWritten += pd.body.length;
          metrics.writeSuccess += 1;
          socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.SOFT_SPLIT])));
          return;
        }
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.HARD_SPLIT])));
        return;
      }
      const copy = Buffer.from(pd.body);
      slot.chunks.push(copy);
      if (slot.partitionType === PARTITION_TYPE.REDUCE && slot.rangeReadFilter) {
        for (const b of parseBatches(copy)) slot.mapIds.add(b.mapId);
      }
      if (slot.partitionType === PARTITION_TYPE.MAP && copy.length >= 16) {
        const subId = copy.readInt32BE(0);
        slot.mapRecords.push({
          subpartitionId: subId,
          segmentId: slot.currentSegments.get(subId) ?? 0,
          isBroadcast: Boolean(slot.currentRegion?.isBroadcast),
          raw: copy,
        });
      }
      slot.bytesWritten += copy.length;
      refreshCongestion(copy.length);
      const memTierActive = directMemoryRatio > 0 && memoryMaxFileSize > 0 && availableTypes.includes('MEMORY');
      if (slot.useS3 && s3Endpoint && !slot.uploadId && !memTierActive && mutation !== 'skip-s3' && mutation !== 'single-put-s3') {
        const target = parseRemoteTarget(s3Dir, slot.shuffleKey, slot.fileName);
        if (target) {
          const init = await s3SignedHttp(s3Endpoint, 'POST', `/${target.bucket}/${target.key}?uploads`, null, false);
          if (!init.status || init.status >= 400) {
            socket.write(encodeRpcFailureFrame(pd.requestId, `S3 initiate failed (${init.status}): ${init.body.toString('utf8')}`));
            return;
          }
          const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.body.toString('utf8'))?.[1];
          if (uploadId) {
            slot.uploadId = uploadId;
            slot.uploadTarget = target;
            slot.uploadEndpoint = s3Endpoint;
          }
        }
      }
      if (slot.useOss && ossEndpoint && !slot.uploadId && !memTierActive && mutation !== 'skip-oss') {
        const target = parseRemoteTarget(ossDir, slot.shuffleKey, slot.fileName);
        if (target) {
          const init = await s3SignedHttp(ossEndpoint, 'POST', `/${target.bucket}/${target.key}?uploads`, null, true);
          const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.body.toString('utf8'))?.[1];
          if (uploadId) {
            slot.uploadId = uploadId;
            slot.uploadTarget = target;
            slot.uploadEndpoint = ossEndpoint;
          }
        }
      }
      metrics.writeSuccess += 1;
      let replicaCongested = false;
      if (pd.mode === 0 && slot.peer) {
        const repStatus = await replicateToPeer(
          slot.peer,
          encodePushDataFrame({ requestId: pd.requestId, mode: 1, shuffleKey: pd.shuffleKey, partitionUniqueId: pd.partitionUniqueId, body: pd.body }),
        );
        if (repStatus === STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED) replicaCongested = true;
        else if (repStatus !== STATUS_CODE.SUCCESS) {
          socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([repStatus])));
          return;
        }
      }
      if (userCongested) {
        const code = pd.mode === 0 ? STATUS_CODE.PUSH_DATA_SUCCESS_PRIMARY_CONGESTED : STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED;
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([code])));
        return;
      }
      if (replicaCongested) {
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED])));
        return;
      }
      socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.alloc(0)));
      return;
    }
    if (dec.frameType === FRAME_TYPE.PUSH_MERGED_DATA) {
      const pm = decodePushMergedDataFrame(frame);
      const pmAppId = pm.shuffleKey.slice(0, pm.shuffleKey.lastIndexOf('-'));
      if (!checkAppAuth(socket, pm.requestId, saslState, pmAppId)) return;
      const splitPartitionIndexes: number[] = [];
      const statusCodes: number[] = [];
      for (let i = 0; i < pm.partitionUniqueIds.length; i += 1) {
        const uid = pm.partitionUniqueIds[i];
        const start = pm.batchOffsets[i];
        const end = i + 1 < pm.batchOffsets.length ? pm.batchOffsets[i + 1] : pm.body.length;
        const slice = Buffer.from(pm.body.subarray(start, end));
        const slot = activeSlots.get(slotKey(pm.shuffleKey, uid, pm.mode));
        if (!slot) {
          socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.from([STATUS_CODE.PUSH_DATA_FAIL_PARTITION_NOT_FOUND])));
          return;
        }
        if (slot.partitionSplitEnabled && slot.splitThreshold > 0 && slot.bytesWritten >= slot.splitThreshold) {
          const code = slot.splitMode === SPLIT_MODE.SOFT ? STATUS_CODE.SOFT_SPLIT : STATUS_CODE.HARD_SPLIT;
          splitPartitionIndexes.push(i);
          statusCodes.push(code);
          if (code === STATUS_CODE.HARD_SPLIT) continue;
        }
        slot.chunks.push(slice);
        slot.bytesWritten += slice.length;
        refreshCongestion(slice.length);
        metrics.writeSuccess += 1;
      }
      const firstSlot = activeSlots.get(slotKey(pm.shuffleKey, pm.partitionUniqueIds[0], pm.mode));
      let mergedReplicaCongested = false;
      if (pm.mode === 0 && firstSlot?.peer) {
        const repStatus = await replicateToPeer(
          firstSlot.peer,
          encodePushMergedDataFrame({
            requestId: pm.requestId,
            mode: 1,
            shuffleKey: pm.shuffleKey,
            partitionUniqueIds: pm.partitionUniqueIds,
            batchOffsets: pm.batchOffsets,
            body: pm.body,
          }),
        );
        if (repStatus === STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED) {
          mergedReplicaCongested = true;
        } else if (
          repStatus !== STATUS_CODE.SUCCESS &&
          repStatus !== STATUS_CODE.HARD_SPLIT &&
          repStatus !== STATUS_CODE.SOFT_SPLIT
        ) {
          socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.from([repStatus])));
          return;
        }
      }
      if (splitPartitionIndexes.length > 0) {
        const topCode = statusCodes.includes(STATUS_CODE.HARD_SPLIT) ? STATUS_CODE.HARD_SPLIT : STATUS_CODE.SOFT_SPLIT;
        const infoBuf = encodeTransportMessage(
          MessageType.PUSH_MERGED_DATA_SPLIT_PARTITION_INFO,
          encodeProto(PbPushMergedDataSplitPartitionInfoSchema, { splitPartitionIndexes, statusCodes }),
        );
        socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.concat([Buffer.from([topCode]), infoBuf])));
        return;
      }
      if (userCongested) {
        const code = pm.mode === 0 ? STATUS_CODE.PUSH_DATA_SUCCESS_PRIMARY_CONGESTED : STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED;
        socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.from([code])));
        return;
      }
      if (mergedReplicaCongested) {
        socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.from([STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED])));
        return;
      }
      socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.alloc(0)));
    }
  }

  async function loadCommittedBytes(meta: CommittedFileEntry): Promise<Buffer | null> {
    if (meta.memoryBase64 !== null) return Buffer.from(meta.memoryBase64, 'base64');
    const remoteEp = meta.remoteEndpointUrl ?? s3Endpoint ?? ossEndpoint;
    if (meta.s3Object && remoteEp) {
      return (
        await s3SignedHttp(
          remoteEp,
          'GET',
          `/${meta.s3Object.bucket}/${meta.s3Object.key}`,
          null,
          meta.storageType === STORAGE_TYPE.OSS,
        )
      ).body;
    }
    if (meta.diskPath && existsSync(meta.diskPath)) return readFileSync(meta.diskPath);
    return null;
  }

  function applySortAndRange(raw: Buffer, startIndex: number, endIndex: number): Buffer {
    if (endIndex === 0x7fffffff || endIndex <= 0) return raw;
    const batches = parseBatches(raw);
    const filtered =
      mutation === 'bad-sort'
        ? batches
        : batches.filter(b => b.mapId >= startIndex && b.mapId < endIndex).sort((a, b) => a.mapId - b.mapId || a.batchId - b.batchId);
    return Buffer.concat(filtered.map(b => buildBatch(b.mapId, b.attemptId, b.batchId, b.payload)));
  }

  function splitIntoChunks(data: Buffer): { chunks: Buffer[]; offsets: number[] } {
    if (data.length === 0) return { chunks: [], offsets: [0] };
    const chunks: Buffer[] = [];
    const offsets: number[] = [0];
    for (let off = 0; off < data.length; off += shuffleChunkSize) {
      const end = Math.min(data.length, off + shuffleChunkSize);
      chunks.push(data.subarray(off, end));
      offsets.push(end);
    }
    return { chunks, offsets };
  }

  function deliverCreditStream(socket: TransportSocket, stream: Exclude<StreamEntry, { kind: 'chunk' }>): void {
    const endStream = () => {
      stream.ended = true;
      socket.write(
        encodeRpcRequestFrame(
          9999n,
          encodeTransportMessage(
            MessageType.BUFFER_STREAM_END,
            encodeProto(PbBufferStreamEndSchema, { streamType: StreamType.CreditStream, streamId: stream.streamId }),
          ),
        ),
      );
    };
    if (stream.kind === 'segment') {
      while (stream.cursor < stream.chunks.length) {
        const chunk = stream.chunks[stream.cursor];
        if (mutation !== 'ignore-segment-gate' && stream.requiredSegments.get(chunk.subPartitionId) !== chunk.segmentId) break;
        if (stream.credit <= 0 && mutation !== 'ignore-credit') break;
        stream.cursor += 1;
        if (stream.credit > 0) stream.credit -= 1;
        socket.write(encodeSubPartitionReadDataFrame(stream.streamId, chunk.subPartitionId, chunk.data));
      }
      if (stream.cursor >= stream.chunks.length && !stream.ended) endStream();
      return;
    }
    const ignoreStep = mutation === 'ignore-credit-step' && stream.credit > 0;
    while ((stream.credit > 0 || mutation === 'ignore-credit' || ignoreStep) && stream.cursor < stream.chunks.length) {
      const chunk = stream.chunks[stream.cursor++];
      if (stream.credit > 0 && !ignoreStep) stream.credit -= 1;
      socket.write(encodeReadDataFrame(stream.streamId, chunk));
    }
    if (stream.cursor >= stream.chunks.length && !stream.ended) endStream();
    else if (stream.cursor < stream.chunks.length && stream.credit === 0) {
      socket.write(encodeBacklogAnnouncementFrame(stream.streamId, stream.chunks.length - stream.cursor));
    }
  }

  function serveChunkFetch(socket: TransportSocket, req: MessageInitShape<typeof PbStreamChunkSliceSchema>): void {
    const sliceSpec = {
      streamId: req.streamId ?? 0n,
      chunkIndex: req.chunkIndex ?? -1,
      offset: req.offset ?? 0,
      len: req.len ?? 0x7fffffff,
    };
    const stream = streams.get(sliceSpec.streamId);
    if (!stream || stream.kind === 'segment' || sliceSpec.chunkIndex < 0 || sliceSpec.chunkIndex >= stream.chunks.length) {
      socket.write(encodeChunkFetchFailureFrame(sliceSpec, 'Stream or chunk not found'));
      return;
    }
    const chunkBuf = stream.chunks[sliceSpec.chunkIndex];
    const end = sliceSpec.len === 0x7fffffff ? chunkBuf.length : Math.min(chunkBuf.length, sliceSpec.offset + sliceSpec.len);
    const slice = Buffer.from(chunkBuf.subarray(sliceSpec.offset, end));
    if (mutation === 'corrupt-fetch' && slice.length > 0) slice[0] ^= 0xff;
    metrics.fetchLocalSuccess += 1;
    socket.write(encodeChunkFetchSuccessFrame(sliceSpec, slice));
  }

  async function handleFetchFrame(socket: TransportSocket, frame: Buffer, saslState: SaslState): Promise<void> {
    const dec = decodeFrame(frame);
    if (dec.frameType === FRAME_TYPE.CHUNK_FETCH_REQUEST) {
      serveChunkFetch(socket, decodeChunkFetchRequestFrame(frame));
      return;
    }
    if (dec.frameType !== FRAME_TYPE.RPC_REQUEST) return;
    const rpc = decodeRpcRequestFrame(frame);
    const inner = decodeRpcContent(rpc.body);
    if (inner.kind !== 'transport') {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'Unsupported fetch frame'));
      return;
    }
    if (inner.messageType === MessageType.OPEN_STREAM) {
      const req = decodeProto(PbOpenStreamSchema, inner.payload);
      if (!checkAppAuth(socket, rpc.requestId, saslState, req.shuffleKey.slice(0, req.shuffleKey.lastIndexOf('-')))) return;
      const meta = committedFiles.get(fileKey(req.shuffleKey, req.fileName));
      const raw = meta ? await loadCommittedBytes(meta) : null;
      if (!meta || !raw) {
        metrics.openFail += 1;
        socket.write(encodeRpcFailureFrame(rpc.requestId, `File not found: ${req.shuffleKey}/${req.fileName}`));
        return;
      }
      const streamId = nextStreamId++;
      metrics.openSuccess += 1;
      if (meta.partitionType === PARTITION_TYPE.MAP) {
        const records = meta.mapRecords.length > 0 ? meta.mapRecords : null;
        if (meta.isSegmentGranularityVisible && records) {
          const stream: Extract<StreamEntry, { kind: 'segment' }> = {
            kind: 'segment',
            streamId,
            chunks: records
              .filter(rec => rec.isBroadcast || (rec.subpartitionId >= req.startIndex && rec.subpartitionId <= req.endIndex))
              .map(rec => ({ subPartitionId: rec.subpartitionId, segmentId: rec.segmentId, data: Buffer.from(rec.base64, 'base64') })),
            cursor: 0,
            credit: Math.max(0, req.initialCredit),
            requiredSegments: new Map(),
            ended: false,
          };
          streams.set(streamId, stream);
          socket.write(encodeRpcResponseFrame(rpc.requestId, encodeTransportMessage(MessageType.STREAM_HANDLER, encodeProto(PbStreamHandlerSchema, { streamId, numChunks: 0 }))));
          deliverCreditStream(socket, stream);
          return;
        }
        const selectedBytes =
          records && mutation !== 'bad-map-filter'
            ? Buffer.concat(
                records
                  .filter(rec => rec.isBroadcast || (rec.subpartitionId >= req.startIndex && rec.subpartitionId <= req.endIndex))
                  .map(rec => Buffer.from(rec.base64, 'base64')),
              )
            : raw;
        const chunks: Buffer[] = [];
        for (let off = 0; off < selectedBytes.length; off += 2048) {
          chunks.push(selectedBytes.subarray(off, Math.min(selectedBytes.length, off + 2048)));
        }
        const stream: Extract<StreamEntry, { kind: 'credit' }> = {
          kind: 'credit',
          streamId,
          chunks,
          cursor: 0,
          credit: Math.max(0, req.initialCredit),
          ended: false,
        };
        streams.set(streamId, stream);
        socket.write(encodeRpcResponseFrame(rpc.requestId, encodeTransportMessage(MessageType.STREAM_HANDLER, encodeProto(PbStreamHandlerSchema, { streamId, numChunks: 0 }))));
        deliverCreditStream(socket, stream);
        return;
      }
      const data = applySortAndRange(raw, req.startIndex, req.endIndex);
      const { chunks, offsets } = splitIntoChunks(data);
      let fullPath = '';
      if (req.readLocalShuffle && meta.diskPath) {
        if (req.endIndex !== 0x7fffffff && req.endIndex > 0) {
          fullPath = `${meta.diskPath}.sorted.${req.startIndex}.${req.endIndex}`;
          writeFileSync(fullPath, data);
        } else fullPath = meta.diskPath;
      }
      streams.set(streamId, { kind: 'chunk', streamId, chunks, data });
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeTransportMessage(
            MessageType.STREAM_HANDLER,
            encodeProto(PbStreamHandlerSchema, { streamId, numChunks: chunks.length, chunkOffsets: offsets.map(BigInt), fullPath }),
          ),
        ),
      );
      return;
    }
    if (inner.messageType === MessageType.BATCH_OPEN_STREAM) {
      const req = decodeProto(PbOpenStreamListSchema, inner.payload);
      if (!checkAppAuth(socket, rpc.requestId, saslState, req.shuffleKey.slice(0, req.shuffleKey.lastIndexOf('-')))) return;
      const opts: MessageInitShape<typeof PbStreamHandlerOptSchema>[] = [];
      for (let i = 0; i < req.fileName.length; i += 1) {
        const meta = committedFiles.get(fileKey(req.shuffleKey, req.fileName[i]));
        const raw = meta ? await loadCommittedBytes(meta) : null;
        if (!meta || !raw) {
          opts.push({ status: STATUS_CODE.OPEN_STREAM_FAILED, errorMsg: 'not found' });
          continue;
        }
        const data = applySortAndRange(raw, req.startIndex[i] ?? 0, req.endIndex[i] ?? 0x7fffffff);
        const { chunks, offsets } = splitIntoChunks(data);
        const streamId = nextStreamId++;
        streams.set(streamId, { kind: 'chunk', streamId, chunks, data });
        metrics.openSuccess += 1;
        opts.push({ status: STATUS_CODE.SUCCESS, streamHandler: { streamId, numChunks: chunks.length, chunkOffsets: offsets.map(BigInt) } });
      }
      socket.write(encodeRpcResponseFrame(rpc.requestId, encodeTransportMessage(MessageType.BATCH_OPEN_STREAM_RESPONSE, encodeProto(PbOpenStreamListResponseSchema, { streamHandlerOpt: opts }))));
      return;
    }
    if (inner.messageType === MessageType.CHUNK_FETCH_REQUEST) {
      const slice = decodeProto(PbChunkFetchRequestSchema, inner.payload).streamChunkSlice;
      if (slice) serveChunkFetch(socket, slice);
      return;
    }
    if (inner.messageType === MessageType.NOTIFY_REQUIRED_SEGMENT) {
      const msg = decodeProto(PbNotifyRequiredSegmentSchema, inner.payload);
      const stream = streams.get(msg.streamId);
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
      if (stream?.kind === 'segment') {
        stream.requiredSegments.set(msg.subPartitionId, msg.requiredSegmentId);
        deliverCreditStream(socket, stream);
      }
      return;
    }
    if (inner.messageType === MessageType.READ_ADD_CREDIT) {
      const { streamId: sid, credit } = decodeProto(PbReadAddCreditSchema, inner.payload);
      const stream = streams.get(sid);
      if (stream && stream.kind !== 'chunk') {
        stream.credit += credit;
        socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
        deliverCreditStream(socket, stream);
      }
      return;
    }
    if (inner.messageType === MessageType.BUFFER_STREAM_END) {
      streams.delete(decodeProto(PbBufferStreamEndSchema, inner.payload).streamId);
    }
  }

  async function createTransportServer(role: RoleName, handler: FrameHandler): Promise<NetServer | TlsServer> {
    const sslEnabled = resolveSslProp(role, 'enabled') === 'true';
    const sslProtocol = toSecureVersion(resolveSslProp(role, 'protocol') ?? 'TLSv1.3');
    const onSocket = (socket: TransportSocket): void => {
      socket.setNoDelay(true);
      socket.on('error', () => socket.destroy());
      const saslState: SaslState = { authenticated: !authEnabled || role === 'replicate' || role === 'internal', nonce: null, clientId: null };
      attachFrameReader(
        socket,
        frame => {
          void (async () => {
            try {
              if (!saslState.authenticated) {
                if (await handleSaslFrame(socket, saslState, frame)) return;
                if (mutation !== 'accept-unauth-sasl') {
                  const dec = decodeFrame(frame);
                  if (dec.frameType === FRAME_TYPE.RPC_REQUEST || dec.frameType === FRAME_TYPE.PUSH_DATA || dec.frameType === FRAME_TYPE.PUSH_MERGED_DATA) {
                    socket.write(encodeRpcFailureFrame(dec.message.readBigInt64BE(0), 'Authentication required'));
                  }
                  socket.destroy();
                  return;
                }
              }
              await handler(socket, frame, saslState);
            } catch {
              socket.destroy();
            }
          })();
        },
        { rejectInvalidFrameTypes: true },
      );
    };
    const server: NetServer | TlsServer = sslEnabled
      ? (() => {
          const caPem = extractPkcs12Ca(resolveSslProp(role, 'trustStore'), resolveSslProp(role, 'trustStorePassword'));
          return tlsCreateServer(
            {
              pfx: readFileSync(resolveSslProp(role, 'keyStore')!),
              passphrase: resolveSslProp(role, 'keyStorePassword') ?? '',
              ...(caPem ? { ca: caPem, requestCert: true, rejectUnauthorized: mutation !== 'skip-mtls' } : {}),
              minVersion: mutation === 'bad-tls-downgrade' ? 'TLSv1.2' : sslProtocol,
              maxVersion: sslProtocol,
            },
            onSocket,
          );
        })()
      : createNetServer(onSocket);
    const port = rolePorts[role];
    if (port === undefined) throw new Error(`Missing configured port for role ${role}`);
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(port, host, resolveListen);
    });
    return server;
  }

  await createTransportServer('rpc', handleRpcSocketFrame);
  await createTransportServer('push', handlePushFrame);
  await createTransportServer('replicate', handlePushFrame);
  await createTransportServer('fetch', handleFetchFrame);
  if (rolePorts.internal !== undefined) await createTransportServer('internal', handleRpcSocketFrame);

  const httpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer | string) => chunks.push(toBuffer(c)));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const sendJson = (status: number, obj: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const sendText = (status: number, text: string): void => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(text);
      };
      const allShuffles = [...new Set([...activeSlots.values(), ...committedFiles.values()].map(s => s.shuffleKey))];
      const allApps = [...new Set([...activeSlots.values(), ...committedFiles.values()].map(s => s.appId))];

      if (req.method === 'GET' && path === '/api/v1/workers') {
        sendJson(200, {
          host,
          rpcPort: mutation === 'bad-rest' ? 1 : rolePorts.rpc,
          pushPort: rolePorts.push,
          fetchPort: rolePorts.fetch,
          replicatePort: rolePorts.replicate,
          internalPort: rolePorts.internal ?? 0,
          isRegistered,
          isShutdown,
          isDecommissioning,
          workerState,
          diskInfos: Object.fromEntries(
            storageDirs.map(d => [
              d.path,
              mutation === 'bad-openapi-diskinfos'
                ? { mountPoint: d.path, diskStatus: 'HEALTHY' }
                : `DiskInfo(mountPoint: ${d.path}, status: HEALTHY, storageType: ${d.diskType})`,
            ]),
          ),
        });
        return;
      }
      if (req.method === 'POST' && path === '/api/v1/workers/exit') {
        let exitType = 'GRACEFUL';
        try {
          const parsed: unknown = JSON.parse(bodyText);
          if (isRecord(parsed) && typeof parsed.type === 'string') exitType = parsed.type.toUpperCase();
        } catch {
          exitType = 'GRACEFUL';
        }
        if (exitType !== 'GRACEFUL' && exitType !== 'IMMEDIATELY' && exitType !== 'DECOMMISSION') {
          sendJson(400, { success: false, message: `Invalid exit type: ${exitType}` });
          return;
        }
        isShutdown = true;
        if (exitType === 'IMMEDIATELY') {
          workerState = 'InExit';
          sendJson(200, { success: true, message: 'Exiting immediately' });
          void notifyMaster(MessageType.WORKER_LOST, encodeProto(PbWorkerLostSchema, { ...selfWorkerInfo(), requestId: `lost-${Date.now()}` })).finally(() => {
            setTimeout(() => process.exit(0), 20);
          });
          return;
        }
        if (exitType === 'DECOMMISSION') {
          isDecommissioning = true;
          workerState = 'InDecommission';
          decommissionExitRequested = true;
          void notifyMaster(
            MessageType.REPORT_WORKER_DECOMMISSION,
            encodeProto(PbReportWorkerDecommissionSchema, { workers: [selfWorkerInfo()], requestId: `decomm-${Date.now()}` }),
          );
          sendJson(200, { success: true, message: 'Decommissioning' });
          if (activeSlots.size === 0 && committedFiles.size === 0) setTimeout(() => process.exit(0), 50);
          return;
        }
        gracefulExitRequested = true;
        workerState = 'InGraceFul';
        void notifyMaster(MessageType.REPORT_WORKER_FAILURE, encodeProto(PbReportWorkerUnavailableSchema, { unavailable: [selfWorkerInfo()], requestId: `unavail-${Date.now()}` }));
        sendJson(200, { success: true, message: 'Exiting gracefully' });
        maybeExitAfterDrain();
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/conf') return sendJson(200, { configs: Object.entries(props).map(([name, value]) => ({ name, value })) });
      if (req.method === 'GET' && path === '/api/v1/conf/dynamic') return sendJson(503, { message: 'Dynamic config service is not enabled' });
      if (req.method === 'GET' && path === '/api/v1/container_info') return sendJson(200, { containerAddress: host });
      if (req.method === 'GET' && path === '/api/v1/loggers') return sendJson(200, { loggers: [] });
      if (req.method === 'GET' && path === '/api/v1/shuffles') return sendJson(200, { shuffleIds: allShuffles });
      if (req.method === 'GET' && path === '/api/v1/applications') return sendJson(200, { applications: allApps });
      if (req.method === 'GET' && path === '/api/v1/shuffles/partitions') {
        const primaryPartitions: Record<string, Record<string, unknown>> = {};
        const replicaPartitions: Record<string, Record<string, unknown>> = {};
        for (const slot of activeSlots.values()) {
          const target = slot.mode === 1 ? replicaPartitions : primaryPartitions;
          target[slot.shuffleKey] ??= {};
          target[slot.shuffleKey][slot.uniqueId] = {
            idEpoch: slot.uniqueId,
            hostAndPorts: `${host}-${rolePorts.rpc}-${rolePorts.push}-${rolePorts.fetch}-${rolePorts.replicate}`,
            mode: slot.mode === 1 ? 'REPLICA' : 'PRIMARY',
            storage: slot.useS3 ? 'S3' : slot.useOss ? 'OSS' : (storageDirs[0]?.diskType ?? 'HDD'),
          };
        }
        return sendJson(200, { primaryPartitions, replicaPartitions });
      }
      if (req.method === 'GET' && path === '/api/v1/workers/unavailable_peers') {
        return sendJson(200, { peers: [...unavailablePeers.values()].map(p => ({ worker: p, timestamp: p.timestamp })) });
      }
      if (req.method === 'GET' && path === '/api/v1/thread_dump') return sendJson(200, { threadStacks: [] });
      if (req.method === 'GET' && path === '/ping') return sendText(200, 'pong\n');
      if (req.method === 'GET' && path === '/isRegistered') return sendText(200, `${isRegistered}\n`);
      if (req.method === 'GET' && path === '/isShutdown') return sendText(200, `${isShutdown}\n`);
      if (req.method === 'GET' && path === '/isDecommissioning') return sendText(200, `${isDecommissioning}\n`);
      if (req.method === 'GET' && path === '/unavailablePeers') return sendText(200, `${[...unavailablePeers.keys()].join('\n')}\n`);
      if (req.method === 'GET' && path === '/shuffle') return sendText(200, `${allShuffles.join('\n')}\n`);
      if (req.method === 'GET' && path === '/applications') return sendText(200, `${allApps.join('\n')}\n`);
      if (req.method === 'GET' && path === '/listPartitionLocationInfo') return sendText(200, 'Primary:\nReplica:\n');
      if (req.method === 'POST' && path === '/exit') {
        const formType = new URLSearchParams(bodyText).get('type');
        const queryType = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('type');
        const legacyType = (formType ?? queryType ?? 'GRACEFUL').toUpperCase();
        isShutdown = true;
        if (legacyType === 'IMMEDIATELY') {
          workerState = 'InExit';
          sendText(200, `Exit triggered: ${legacyType}\n`);
          void notifyMaster(MessageType.WORKER_LOST, encodeProto(PbWorkerLostSchema, { ...selfWorkerInfo(), requestId: `lost-${Date.now()}` })).finally(() => {
            setTimeout(() => process.exit(0), 20);
          });
          return;
        }
        gracefulExitRequested = true;
        sendText(200, `Exit triggered: ${bodyText}\n`);
        maybeExitAfterDrain();
        return;
      }
      if (req.method === 'GET' && path === '/metrics/prometheus') {
        const activeShuffleSize =
          [...activeSlots.values()].reduce((acc, s) => acc + s.bytesWritten, 0) +
          [...committedFiles.values()].reduce((acc, f) => acc + f.size, 0);
        return sendText(
          200,
          [
            `metrics_SlotsAllocated_Count{role="Worker"} ${metrics.slotsAllocated}`,
            `metrics_WriteDataSuccessCount_Count{role="Worker"} ${mutation === 'bad-metrics' ? 0 : metrics.writeSuccess}`,
            `metrics_WriteDataFailCount_Count{role="Worker"} ${metrics.writeFail}`,
            `metrics_ReplicateDataCreateConnectionFailCount_Count{role="Worker"} ${metrics.replicateFail}`,
            `metrics_ReplicateDataFailCount_Count{role="Worker"} ${metrics.replicateFail}`,
            `metrics_CommitFilesFailCount_Count{role="Worker"} ${metrics.commitFail}`,
            `metrics_OpenStreamSuccessCount_Count{role="Worker"} ${metrics.openSuccess}`,
            `metrics_OpenStreamFailCount_Count{role="Worker"} ${metrics.openFail}`,
            `metrics_FetchLocalChunkSuccessCount_Count{role="Worker"} ${metrics.fetchLocalSuccess}`,
            `metrics_EvictedFileCount_Value{role="Worker"} ${metrics.evictedFiles}`,
            `metrics_EvictedLocalFileCount_Value{role="Worker"} ${metrics.evictedFiles}`,
            `metrics_RegisteredShuffleCount_Value{role="Worker"} ${registeredShuffles.size}`,
            `metrics_ActiveShuffleFileCount_Value{role="Worker"} ${activeSlots.size}`,
            `metrics_ActiveShuffleSize_Value{role="Worker"} ${activeShuffleSize}`,
          ].join('\n') + '\n',
        );
      }
      sendText(404, 'Not Found\n');
    });
  });
  const httpPort = rolePorts.http;
  if (httpPort === undefined) throw new Error('Missing configured port for role http');
  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(httpPort, host, resolveListen);
  });

  await registerWithMaster();
  const hbMs = Math.max(200, Math.min(1000, Math.floor(Number(props['celeborn.worker.heartbeat.timeout'] ?? 4000) / 4)));
  setInterval(() => {
    void sendHeartbeat();
  }, hbMs).unref();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
