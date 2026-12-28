#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { connect as tlsConnect, createServer as tlsCreateServer, type SecureVersion, type Server as TlsServer, type TLSSocket } from 'node:tls';
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  FRAME_TYPE,
  MESSAGE_TYPE,
  PARTITION_TYPE,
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
  RPC_ENDPOINT,
  SPLIT_MODE,
  STATUS_CODE,
  STORAGE_MASK,
  STORAGE_TYPE,
  STREAM_TYPE,
  WORKER_EVENT_TYPE,
  WORKER_STATE,
  buildBatch,
  decodeChunkFetchRequestFrame,
  decodeFrame,
  decodeNettyRpcRequest,
  decodePbReserveSlots,
  decodeProto,
  decodePushDataFrame,
  decodePushMergedDataFrame,
  decodeRpcContent,
  decodeRpcRequestFrame,
  decodeRpcResponseFrame,
  encodeBacklogAnnouncementFrame,
  encodeChunkFetchFailureFrame,
  encodeChunkFetchSuccessFrame,
  encodeJavaBoolean,
  encodeJavaTransportMessage,
  encodeNettyRpcRequest,
  encodeProto,
  encodePushDataFrame,
  encodePushMergedDataFrame,
  encodeReadDataFrame,
  encodeRoaringBitmap,
  encodeRpcFailureFrame,
  encodeRpcRequestFrame,
  encodeRpcResponseFrame,
  encodeSubPartitionReadDataFrame,
  encodeTransportMessage,
  parseBatches,
  type DecodedPartitionLocation,
  type RpcContent,
} from '../protocol.ts';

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
type TransportSocket = Socket | TLSSocket;
type FrameHandler = (socket: TransportSocket, frame: Buffer, saslState: SaslState) => Promise<void>;

interface CliArgs {
  host: string;
  propsFile: string | null;
}

interface StorageDir {
  path: string;
  diskType: string;
  mountPoint?: string;
  usableSpace?: number;
  storageType?: number;
}

interface HttpResponse {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface MasterEndpoint {
  host: string;
  port: number;
}

interface RemoteObjectTarget {
  bucket: string;
  key: string;
}

interface MapRecord {
  subpartitionId: number;
  segmentId: number;
  isBroadcast: boolean;
  raw: Buffer;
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

interface RegionState {
  index: number;
  isBroadcast: boolean;
}

interface ActiveSlot {
  shuffleKey: string;
  appId: string;
  uniqueId: string;
  fileName: string;
  mode: number;
  peer: DecodedPartitionLocation | null;
  partitionType: number;
  rangeReadFilter: boolean;
  isSegmentGranularityVisible: boolean;
  splitThreshold: number;
  splitMode: number;
  partitionSplitEnabled: boolean;
  availableStorageTypes: number;
  chunks: Buffer[];
  mapIds: Set<number>;
  mapRecords: MapRecord[];
  currentRegion: RegionState | null;
  currentSegments: Map<number, number>;
  bytesWritten: number;
  useS3: boolean;
  useOss: boolean;
  evicted: boolean;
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

interface SegmentChunk {
  subPartitionId: number;
  segmentId: number;
  data: Buffer;
}

type SegmentStreamEntry = {
  kind: 'segment';
  streamId: bigint;
  chunks: SegmentChunk[];
  cursor: number;
  credit: number;
  requiredSegments: Map<number, number>;
  ended: boolean;
};

type CreditStreamEntry = {
  kind: 'credit';
  streamId: bigint;
  chunks: Buffer[];
  cursor: number;
  credit: number;
  ended: boolean;
};

type ChunkStreamEntry = {
  kind: 'chunk';
  streamId: bigint;
  chunks: Buffer[];
  data: Buffer;
};

type StreamEntry = SegmentStreamEntry | CreditStreamEntry | ChunkStreamEntry;

const ROLE_NAMES: readonly RoleName[] = ['rpc', 'push', 'fetch', 'replicate', 'http', 'internal'];

const mutation = process.env.CELEBORN_ORACLE_MUTATION ?? '';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toBuffer(chunk: Buffer | string): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

function toSecureVersion(protocol: string): SecureVersion {
  if (
    protocol === 'TLSv1.3' ||
    protocol === 'TLSv1.2' ||
    protocol === 'TLSv1.1' ||
    protocol === 'TLSv1'
  ) {
    return protocol;
  }
  throw new Error(`Unsupported TLS protocol version: ${protocol}`);
}

function parseRemoteObjectTarget(value: unknown): RemoteObjectTarget | null {
  if (!isRecord(value)) return null;
  if (typeof value.bucket !== 'string' || typeof value.key !== 'string') return null;
  return { bucket: value.bucket, key: value.key };
}

function parseMapRecordEntry(value: unknown): MapRecordEntry | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.subpartitionId !== 'number' ||
    typeof value.segmentId !== 'number' ||
    typeof value.isBroadcast !== 'boolean' ||
    typeof value.base64 !== 'string'
  ) {
    return null;
  }
  return {
    subpartitionId: value.subpartitionId,
    segmentId: value.segmentId,
    isBroadcast: value.isBroadcast,
    base64: value.base64,
  };
}

function parseCommittedFileEntry(value: unknown): CommittedFileEntry | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.shuffleKey !== 'string' ||
    typeof value.appId !== 'string' ||
    typeof value.uniqueId !== 'string' ||
    typeof value.fileName !== 'string' ||
    typeof value.partitionType !== 'number' ||
    typeof value.isSegmentGranularityVisible !== 'boolean' ||
    typeof value.storageType !== 'number' ||
    typeof value.size !== 'number'
  ) {
    return null;
  }
  const diskPath = typeof value.diskPath === 'string' ? value.diskPath : null;
  const s3Object = parseRemoteObjectTarget(value.s3Object);
  const remoteEndpointUrl = typeof value.remoteEndpointUrl === 'string' ? value.remoteEndpointUrl : null;
  const memoryBase64 = typeof value.memoryBase64 === 'string' ? value.memoryBase64 : null;
  const mapRecords: MapRecordEntry[] = [];
  if (Array.isArray(value.mapRecords)) {
    for (const item of value.mapRecords) {
      const parsed = parseMapRecordEntry(item);
      if (parsed) mapRecords.push(parsed);
    }
  }
  return {
    shuffleKey: value.shuffleKey,
    appId: value.appId,
    uniqueId: value.uniqueId,
    fileName: value.fileName,
    partitionType: value.partitionType,
    isSegmentGranularityVisible: value.isSegmentGranularityVisible,
    storageType: value.storageType,
    diskPath,
    s3Object,
    remoteEndpointUrl,
    memoryBase64,
    mapRecords,
    size: value.size,
  };
}

function parseCliArgs(argv: string[]): CliArgs {
  let host = '127.0.0.1';
  let propsFile: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host' || argv[i] === '-h') {
      const next = argv[++i];
      if (next !== undefined) host = next;
    } else if (argv[i] === '--port' || argv[i] === '-p') {
      i += 1;
    } else if (argv[i] === '--internal-port') {
      i += 1;
    } else if (argv[i] === '--properties-file') {
      const next = argv[++i];
      propsFile = next ?? null;
    }
  }
  return { host, propsFile };
}

function loadProperties(filePath: string): Properties {
  const props: Properties = {};
  const text = readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return props;
}

const KNOWN_WORKER_PROPS = new Set([
  'celeborn.worker.rpc.port',
  'celeborn.worker.push.port',
  'celeborn.worker.fetch.port',
  'celeborn.worker.replicate.port',
  'celeborn.worker.http.port',
  'celeborn.worker.http.host',
  'celeborn.worker.internal.port',
  'celeborn.worker.storage.dirs',
  'celeborn.worker.disk.monitor.enabled',
  'celeborn.worker.register.timeout',
  'celeborn.worker.heartbeat.timeout',
  'celeborn.worker.flusher.buffer.size',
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

function validateProperties(props: Properties): void {
  if (mutation === 'accept-unknown-conf') return;
  for (const key of Object.keys(props)) {
    if (key.startsWith('celeborn.worker.') && !KNOWN_WORKER_PROPS.has(key)) {
      throw new Error(`Unknown worker configuration property: ${key}`);
    }
  }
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

function attachFrameReader(socket: TransportSocket, onFrame: (frame: Buffer) => void): void {
  let pending: Buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer | string) => {
    pending = Buffer.concat([pending, toBuffer(chunk)]);
    while (pending.length >= 9) {
      const msgSize = pending.readInt32BE(0);
      const frameType = pending[4];
      const bodySize = pending.readInt32BE(5);
      if (msgSize < 0 || bodySize < 0 || frameType === 127 || msgSize + bodySize > 64 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      const total = 9 + msgSize + bodySize;
      if (pending.length < total) break;
      const frame = Buffer.from(pending.subarray(0, total));
      pending = pending.subarray(total);
      onFrame(frame);
    }
  });
}

function toDiskInfo(d: StorageDir): MessageInitShape<typeof PbDiskInfoSchema> {
  return {
    mountPoint: d.mountPoint ?? d.path ?? '',
    usableSpace: BigInt(d.usableSpace ?? 1024 * 1024 * 1024),
    storageType: d.storageType ?? (d.diskType === 'SSD' ? 2 : 1),
  };
}

function sendOneShotRpc(
  host: string,
  port: number,
  endpoint: string,
  messageType: number,
  payload: Uint8Array,
  timeoutMs = 4000,
): Promise<RpcContent> {
  return new Promise<RpcContent>((resolveRpc, rejectRpc) => {
    const socket = netConnect({ host, port });
    let pending: Buffer = Buffer.alloc(0);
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
    socket.on('connect', () => {
      const content = encodeJavaTransportMessage(messageType, payload);
      const body = encodeNettyRpcRequest({
        senderHost: '127.0.0.1',
        senderPort: 0,
        receiverHost: host,
        receiverPort: port,
        endpoint,
        content,
      });
      socket.write(encodeRpcRequestFrame(1n, body));
    });
    socket.on('data', (chunk: Buffer | string) => {
      pending = Buffer.concat([pending, toBuffer(chunk)]);
      if (pending.length < 9) return;
      const total = 9 + pending.readInt32BE(0) + pending.readInt32BE(5);
      if (pending.length < total) return;
      const frame = pending.subarray(0, total);
      const dec = decodeFrame(frame);
      if (dec.frameType !== FRAME_TYPE.RPC_RESPONSE) {
        finish(null, new Error(`Master returned frameType=${dec.frameType}`));
        return;
      }
      const resp = decodeRpcResponseFrame(frame);
      finish(decodeRpcContent(resp.body));
    });
  });
}

function s3Http(
  endpointUrl: string,
  method: string,
  path: string,
  body: Buffer | null,
  headers: OutgoingHttpHeaders = {},
): Promise<HttpResponse> {
  return new Promise<HttpResponse>((resolveHttp, rejectHttp) => {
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
  const { host, propsFile } = parseCliArgs(process.argv.slice(2));
  if (!propsFile) throw new Error('Missing --properties-file');
  const props = loadProperties(propsFile);
  validateProperties(props);

  if (process.platform !== 'win32' && process.env.LISTEN_PID !== String(process.pid)) {
    throw new Error(`LISTEN_PID ${process.env.LISTEN_PID} != pid ${process.pid}`);
  }
  const fdNames = (process.env.LISTEN_FDNAMES ?? '').split(':').filter(Boolean);
  const rawPortMap: unknown = JSON.parse(process.env.CADRE_LOOPBACK_PORTS ?? '{}');
  const portMap: Record<string, number> = {};
  if (isRecord(rawPortMap)) {
    for (const [k, v] of Object.entries(rawPortMap)) {
      if (typeof v === 'number') portMap[k] = v;
    }
  }

  const roleForName = (name: string): RoleName | null => {
    for (const role of ROLE_NAMES) {
      if (name.endsWith(`-${role}`)) return role;
    }
    return null;
  };
  const roleFds: Partial<Record<RoleName, number>> = {};
  const rolePorts: Partial<Record<RoleName, number>> = {};
  fdNames.forEach((name, idx) => {
    const role = roleForName(name);
    if (role) {
      roleFds[role] = 3 + idx;
      rolePorts[role] = portMap[name];
    }
  });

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
  const s3Dir = props['celeborn.storage.s3.dir'] ?? '';
  const s3Endpoint = props['celeborn.hadoop.fs.s3a.endpoint'] ?? '';
  const ossDir = props['celeborn.storage.oss.dir'] ?? '';
  const ossEndpoint = props['celeborn.storage.oss.endpoint'] ?? '';
  const congestionEnabled = props['celeborn.worker.congestionControl.enabled'] === 'true' && mutation !== 'skip-congestion';
  const userHighWatermark = parseByteSize(props['celeborn.worker.congestionControl.userProduceSpeed.high.watermark'], Number.MAX_SAFE_INTEGER);
  const workerHighWatermark = parseByteSize(props['celeborn.worker.congestionControl.workerProduceSpeed.high.watermark'], Number.MAX_SAFE_INTEGER);
  let producedBytesTotal = 0;
  let highWorkload = false;
  let decommissionExitRequested = false;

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
        const parsed = parseCommittedFileEntry(entry);
        if (parsed) committedFiles.set(key, parsed);
      }
    }
  }

  function persistRecovery(): void {
    if (!recoveryFile || mutation === 'drop-recovery') return;
    const obj: Record<string, CommittedFileEntry> = {};
    for (const [k, v] of committedFiles) obj[k] = v;
    writeFileSync(recoveryFile, JSON.stringify(obj), 'utf8');
  }

  function slotKey(shuffleKey: string, uniqueId: string): string {
    return `${shuffleKey}/${uniqueId}`;
  }

  function fileKey(shuffleKey: string, fileName: string): string {
    return `${shuffleKey}/${fileName}`;
  }

  function parseRemoteTarget(dirUri: string, shuffleKey: string, fileName: string): RemoteObjectTarget | null {
    const match = /^(?:s3a?|oss):\/\/([^/]+)\/?(.*)$/.exec(dirUri);
    if (!match) return null;
    const bucket = match[1];
    const prefix = match[2].replace(/^\/+|\/+$/g, '');
    const key = prefix ? `${prefix}/${shuffleKey}/${fileName}` : `${shuffleKey}/${fileName}`;
    return { bucket, key };
  }

  function extractPkcs12Ca(trustStorePath: string | undefined, trustStorePass: string | undefined): string | undefined {
    if (!trustStorePath) return undefined;
    const extracted = spawnSync('openssl', ['pkcs12', '-in', trustStorePath, '-passin', 'env:CELEBORN_P12_PASS', '-nokeys'], {
      encoding: 'utf8',
      env: { ...process.env, CELEBORN_P12_PASS: trustStorePass ?? '' },
    });
    if (extracted.status !== 0) {
      throw new Error(`Failed to load PKCS#12 trustStore ${trustStorePath}: ${extracted.stderr}`);
    }
    return extracted.stdout;
  }

  const replicateTlsEnabled = props['celeborn.ssl.replicate.enabled'] === 'true';
  const replicateTlsProto = toSecureVersion(props['celeborn.ssl.replicate.protocol'] ?? 'TLSv1.3');
  const replicateTlsCa = replicateTlsEnabled
    ? extractPkcs12Ca(props['celeborn.ssl.replicate.trustStore'], props['celeborn.ssl.replicate.trustStorePassword'])
    : undefined;

  async function replicateToPeer(peer: DecodedPartitionLocation, frameBuf: Buffer): Promise<number> {
    if (mutation === 'drop-replica') return STATUS_CODE.SUCCESS;
    const recordFailure = (): void => {
      metrics.replicateFail += 1;
      if (mutation !== 'skip-unavailable-peers') {
        const pKey = `${peer.host}:${peer.rpcPort}:${peer.replicatePort}`;
        unavailablePeers.set(pKey, {
          host: peer.host,
          rpcPort: peer.rpcPort,
          pushPort: peer.pushPort,
          fetchPort: peer.fetchPort,
          replicatePort: peer.replicatePort,
          timestamp: Date.now(),
        });
      }
    };
    return new Promise<number>(resolveRep => {
      const sock: TransportSocket = replicateTlsEnabled
        ? (() => {
            const keyStorePath = props['celeborn.ssl.replicate.keyStore'];
            if (!keyStorePath) throw new Error('Missing celeborn.ssl.replicate.keyStore');
            return tlsConnect({
              host: peer.host,
              port: peer.replicatePort,
              servername: 'localhost',
              pfx: readFileSync(keyStorePath),
              passphrase: props['celeborn.ssl.replicate.keyStorePassword'] ?? '',
              ca: replicateTlsCa,
              minVersion: replicateTlsProto,
              maxVersion: replicateTlsProto,
              rejectUnauthorized: true,
            });
          })()
        : netConnect({ host: peer.host, port: peer.replicatePort });
      let pending: Buffer = Buffer.alloc(0);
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
          recordFailure();
        }
        resolveRep(code);
      };
      const timer = setTimeout(() => finish(STATUS_CODE.PUSH_DATA_TIMEOUT_REPLICA), 3000);
      sock.on('error', () => finish(STATUS_CODE.PUSH_DATA_CONNECTION_EXCEPTION_REPLICA));
      sock.on(replicateTlsEnabled ? 'secureConnect' : 'connect', () => sock.write(frameBuf));
      sock.on('data', (chunk: Buffer | string) => {
        pending = Buffer.concat([pending, toBuffer(chunk)]);
        if (pending.length < 9) return;
        const total = 9 + pending.readInt32BE(0) + pending.readInt32BE(5);
        if (pending.length < total) return;
        const resp = decodeRpcResponseFrame(pending.subarray(0, total));
        finish(resp.body.length === 0 ? STATUS_CODE.SUCCESS : resp.body[0]);
      });
    });
  }

  function maybeExitAfterDrain(): void {
    if (gracefulExitRequested && activeSlots.size === 0) {
      persistRecovery();
      setTimeout(() => process.exit(0), 50);
    }
  }

  const masterEndpoints: MasterEndpoint[] = (props['celeborn.master.endpoints'] ?? '')
    .split(',')
    .map(ep => ep.trim())
    .filter(Boolean)
    .map(ep => {
      const [h, p] = ep.split(':');
      return { host: h, port: Number(p) };
    });
  const internalMasterEndpoints: MasterEndpoint[] = (
    props['celeborn.master.internal.endpoints'] ??
    props['celeborn.master.endpoints'] ??
    ''
  )
    .split(',')
    .map(ep => ep.trim())
    .filter(Boolean)
    .map(ep => {
      const [h, p] = ep.split(':');
      return { host: h, port: Number(p) };
    });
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
          disks: storageDirs.map(toDiskInfo),
          requestId: `reg-${Date.now()}`,
          ...(rolePorts.internal ? { internalPort: rolePorts.internal } : {}),
        });
        await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MESSAGE_TYPE.REGISTER_WORKER, regPayload);
        currentMasterIndex = idx;
        isRegistered = true;
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  function workerStateCode(): number {
    switch (workerState) {
      case 'Idle':
        return WORKER_STATE.IDLE;
      case 'Exit':
        return WORKER_STATE.EXIT;
      case 'InDecommissionThenIdle':
        return WORKER_STATE.IN_DECOMMISSION_THEN_IDLE;
      case 'InDecommission':
        return WORKER_STATE.IN_DECOMMISSION;
      case 'InGraceFul':
        return WORKER_STATE.IN_GRACEFUL;
      case 'InExit':
        return WORKER_STATE.IN_EXIT;
      default:
        return WORKER_STATE.NORMAL;
    }
  }

  async function reportWorkerLost(): Promise<void> {
    const target = masterEndpoints[currentMasterIndex];
    if (!target) return;
    const payload = encodeProto(PbWorkerLostSchema, {
      host,
      rpcPort: rolePorts.rpc ?? 0,
      pushPort: rolePorts.push ?? 0,
      fetchPort: rolePorts.fetch ?? 0,
      replicatePort: rolePorts.replicate ?? 0,
      requestId: `lost-${Date.now()}`,
    });
    try {
      await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MESSAGE_TYPE.WORKER_LOST, payload, 1500);
    } catch {
      void 0;
    }
  }

  async function reportWorkerUnavailable(): Promise<void> {
    const target = masterEndpoints[currentMasterIndex];
    if (!target) return;
    const payload = encodeProto(PbReportWorkerUnavailableSchema, {
      unavailable: [
        {
          host,
          rpcPort: rolePorts.rpc ?? 0,
          pushPort: rolePorts.push ?? 0,
          fetchPort: rolePorts.fetch ?? 0,
          replicatePort: rolePorts.replicate ?? 0,
          internalPort: rolePorts.internal ?? 0,
        },
      ],
      requestId: `unavail-${Date.now()}`,
    });
    try {
      await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MESSAGE_TYPE.REPORT_WORKER_FAILURE, payload, 1500);
    } catch {
      void 0;
    }
  }

  async function sendHeartbeat(): Promise<void> {
    const activeShuffles = [...new Set([...activeSlots.values(), ...committedFiles.values()].map(s => s.shuffleKey))];
    const target = masterEndpoints[currentMasterIndex];
    if (!target) return;
    try {
      const hbPayload = encodeProto(PbHeartbeatFromWorkerSchema, {
        host,
        rpcPort: rolePorts.rpc ?? 0,
        pushPort: rolePorts.push ?? 0,
        fetchPort: rolePorts.fetch ?? 0,
        replicatePort: rolePorts.replicate ?? 0,
        disks: storageDirs.map(toDiskInfo),
        activeShuffleKeys: activeShuffles,
        requestId: `hb-${Date.now()}`,
        highWorkload: Boolean(highWorkload),
        workerStatus: { state: workerStateCode(), stateStartTime: BigInt(Date.now()) },
      });
      const reply = await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MESSAGE_TYPE.HEARTBEAT_FROM_WORKER, hbPayload, 1500);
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
            if (v.shuffleKey === expired) {
              if (mutation !== 'resurrect-expired-recovery' && v.diskPath && existsSync(v.diskPath)) {
                rmSync(v.diskPath, { force: true });
              }
              if (v.s3Object && v.remoteEndpointUrl && mutation !== 'skip-s3-expiry-delete') {
                try {
                  await s3Http(v.remoteEndpointUrl, 'DELETE', `/${v.s3Object.bucket}/${v.s3Object.key}`, null);
                } catch {
                  void 0;
                }
              }
              committedFiles.delete(k);
              removedAny = true;
            }
          }
          for (const [k, v] of activeSlots) {
            if (v.shuffleKey === expired) activeSlots.delete(k);
          }
          registeredShuffles.delete(expired);
          shuffleMapperAttempts.delete(expired);
        }
        if (removedAny && mutation !== 'resurrect-expired-recovery') {
          persistRecovery();
        }
      }
      if (
        (decoded.workerEventType === WORKER_EVENT_TYPE.DECOMMISSION_THEN_IDLE ||
          decoded.workerEventType === WORKER_EVENT_TYPE.DECOMMISSION) &&
        workerState === 'Normal' &&
        mutation !== 'skip-decommission'
      ) {
        isShutdown = true;
        isDecommissioning = true;
        workerState =
          decoded.workerEventType === WORKER_EVENT_TYPE.DECOMMISSION ? 'InDecommission' : 'InDecommissionThenIdle';
        if (decoded.workerEventType === WORKER_EVENT_TYPE.DECOMMISSION) decommissionExitRequested = true;
        const decommPayload =
          mutation === 'empty-decommission-report'
            ? Buffer.alloc(0)
            : encodeProto(PbReportWorkerDecommissionSchema, {
                workers: [
                  {
                    host,
                    rpcPort: rolePorts.rpc ?? 0,
                    pushPort: rolePorts.push ?? 0,
                    fetchPort: rolePorts.fetch ?? 0,
                    replicatePort: rolePorts.replicate ?? 0,
                    internalPort: rolePorts.internal ?? 0,
                  },
                ],
                requestId: `decomm-${Date.now()}`,
              });
        try {
          await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MESSAGE_TYPE.REPORT_WORKER_DECOMMISSION, decommPayload, 1500);
        } catch {
          void 0;
        }
      }
      if (decommissionExitRequested && activeSlots.size === 0 && committedFiles.size === 0) {
        setTimeout(() => process.exit(0), 50);
        return;
      }
      if (workerState === 'InDecommissionThenIdle' && activeSlots.size === 0 && committedFiles.size === 0) {
        workerState = 'Idle';
        isDecommissioning = false;
      }
      if (
        decoded.workerEventType === WORKER_EVENT_TYPE.RECOMMISSION &&
        (workerState === 'InDecommissionThenIdle' || workerState === 'Idle')
      ) {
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
          MESSAGE_TYPE.APPLICATION_META_REQUEST,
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

  function parseDigestAttrs(text: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const re = /([a-zA-Z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
    return attrs;
  }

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
    if (inner.kind !== 'transport' || inner.messageType !== MESSAGE_TYPE.SASL_REQUEST) return false;
    const req = decodeProto(PbSaslRequestSchema, inner.payload);
    if (!state.nonce) {
      state.nonce = 'refworkernonce01';
      const challenge = `realm="default",nonce="${state.nonce}",qop="auth",charset=utf-8,algorithm=md5-sess`;
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.from(challenge, 'utf8')));
      return true;
    }
    const attrs = parseDigestAttrs(Buffer.from(req.payload).toString('utf8'));
    const appId = Buffer.from(attrs.username ?? '', 'base64').toString('utf8');
    const secret = await fetchAppSecret(appId);
    if (!secret) {
      socket.write(encodeRpcFailureFrame(rpc.requestId, `Unknown appId ${appId}`));
      return true;
    }
    const username = attrs.username;
    const password = Buffer.from(secret, 'utf8').toString('base64');
    const realm = attrs.realm ?? 'default';
    const innerHash = createHash('md5').update(`${username}:${realm}:${password}`).digest();
    const ha1 = createHash('md5').update(Buffer.concat([innerHash, Buffer.from(`:${attrs.nonce}:${attrs.cnonce}`)])).digest();
    const ha2 = createHash('md5').update(`AUTHENTICATE:${attrs['digest-uri']}`).digest();
    const expected = createHash('md5')
      .update(`${ha1.toString('hex')}:${attrs.nonce}:${attrs.nc}:${attrs.cnonce}:${attrs.qop}:${ha2.toString('hex')}`)
      .digest('hex');
    if (expected !== (attrs.response ?? '').toLowerCase()) {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'SASL authentication failed'));
      return true;
    }
    const rspHa2 = createHash('md5').update(`:${attrs['digest-uri']}`).digest('hex');
    const rspauth = createHash('md5')
      .update(`${ha1.toString('hex')}:${attrs.nonce}:${attrs.nc}:${attrs.cnonce}:${attrs.qop}:${rspHa2}`)
      .digest('hex');
    state.authenticated = true;
    state.clientId = appId;
    socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.from(`rspauth=${rspauth}`, 'utf8')));
    return true;
  }

  async function handleRpcSocketFrame(socket: TransportSocket, frame: Buffer, saslState: SaslState): Promise<void> {
    const dec = decodeFrame(frame);
    if (dec.frameType === FRAME_TYPE.ONE_WAY_MESSAGE) {
      const req = decodeNettyRpcRequest(dec.body);
      if (req.endpoint === RPC_ENDPOINT.WORKER_INTERNAL && req.content.kind === 'transport' && req.content.messageType === MESSAGE_TYPE.APPLICATION_META) {
        const meta = decodeProto(PbApplicationMetaSchema, req.content.payload);
        if (meta.appId && meta.secret) secretCache.set(meta.appId, meta.secret);
      }
      return;
    }
    if (dec.frameType !== FRAME_TYPE.RPC_REQUEST) return;
    const rpc = decodeRpcRequestFrame(frame);
    const req = decodeNettyRpcRequest(rpc.body);
    if (req.endpoint === RPC_ENDPOINT.VERIFIER) {
      const exists = req.content.kind === 'check-existence' && req.content.name === RPC_ENDPOINT.WORKER;
      socket.write(encodeRpcResponseFrame(rpc.requestId, encodeJavaBoolean(exists)));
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
    if (messageType === MESSAGE_TYPE.RESERVE_SLOTS) {
      const rs = decodePbReserveSlots(payload);
      if (authEnabled && saslState.clientId && rs.applicationId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
        socket.write(encodeRpcFailureFrame(rpc.requestId, `Access denied: ${saslState.clientId} != ${rs.applicationId}`));
        return;
      }
      if (isShutdown) {
        socket.write(
          encodeRpcResponseFrame(
            rpc.requestId,
            encodeJavaTransportMessage(
              MESSAGE_TYPE.RESERVE_SLOTS_RESPONSE,
              encodeProto(PbReserveSlotsResponseSchema, { status: STATUS_CODE.WORKER_SHUTDOWN, reason: 'shutting down' }),
            ),
          ),
        );
        return;
      }
      const sk = `${rs.applicationId}-${rs.shuffleId}`;
      registeredShuffles.add(sk);
      const locationGroups: ReadonlyArray<readonly [number, DecodedPartitionLocation[]]> = [
        [0, rs.primaryLocations],
        [1, rs.replicaLocations],
      ];
      for (const [mode, locs] of locationGroups) {
        for (const loc of locs) {
          const uniqueId = `${loc.id}-${loc.epoch}`;
          activeSlots.set(slotKey(sk, uniqueId), {
            shuffleKey: sk,
            appId: rs.applicationId,
            uniqueId,
            fileName: `${loc.id}-${loc.epoch}-${loc.mode ?? mode}`,
            mode: loc.mode ?? mode,
            peer: loc.peer,
            partitionType: rs.partitionType,
            rangeReadFilter: rs.rangeReadFilter,
            isSegmentGranularityVisible: rs.isSegmentGranularityVisible,
            splitThreshold: Number(rs.splitThreshold),
            splitMode: rs.splitMode,
            partitionSplitEnabled: rs.partitionSplitEnabled,
            availableStorageTypes: rs.availableStorageTypes,
            chunks: [],
            mapIds: new Set(),
            mapRecords: [],
            currentRegion: null,
            currentSegments: new Map(),
            bytesWritten: 0,
            useS3: (rs.availableStorageTypes & STORAGE_MASK.S3) > 0 || (availableTypes.length === 1 && availableTypes[0] === 'S3'),
            useOss: (rs.availableStorageTypes & STORAGE_MASK.OSS) > 0 || (availableTypes.length === 1 && availableTypes[0] === 'OSS'),
            evicted: false,
          });
          metrics.slotsAllocated += 1;
        }
      }
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeJavaTransportMessage(
            MESSAGE_TYPE.RESERVE_SLOTS_RESPONSE,
            encodeProto(PbReserveSlotsResponseSchema, { status: STATUS_CODE.SUCCESS }),
          ),
        ),
      );
      return;
    }
    if (messageType === MESSAGE_TYPE.COMMIT_FILES) {
      const cf = decodeProto(PbCommitFilesSchema, payload);
      if (authEnabled && saslState.clientId && cf.applicationId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
        socket.write(encodeRpcFailureFrame(rpc.requestId, `Access denied: ${saslState.clientId} != ${String(cf.applicationId)}`));
        return;
      }
      const sk = `${String(cf.applicationId)}-${String(cf.shuffleId)}`;
      const cacheKey = `${sk}:${String(cf.epoch)}`;
      const cachedResp = commitCache.get(cacheKey);
      if (cachedResp) {
        socket.write(encodeRpcResponseFrame(rpc.requestId, cachedResp));
        return;
      }
      if (!registeredShuffles.has(sk)) {
        const respBuf = encodeJavaTransportMessage(
          MESSAGE_TYPE.COMMIT_FILES_RESPONSE,
          encodeProto(PbCommitFilesResponseSchema, {
            status: STATUS_CODE.SHUFFLE_UNREGISTERED,
            failedPrimaryIds: cf.primaryIds,
            failedReplicaIds: cf.replicaIds,
          }),
        );
        socket.write(encodeRpcResponseFrame(rpc.requestId, respBuf));
        return;
      }
      if (cf.mapAttempts.length > 0) {
        const existing = shuffleMapperAttempts.get(sk);
        if (!existing) {
          shuffleMapperAttempts.set(sk, [...cf.mapAttempts]);
        } else {
          for (let i = 0; i < cf.mapAttempts.length; i += 1) {
            if (cf.mapAttempts[i] !== -1 && (existing[i] === undefined || existing[i] === -1)) {
              existing[i] = cf.mapAttempts[i];
            }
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
        extraHeaders: OutgoingHttpHeaders,
        forceSinglePut: boolean,
        existingUploadId: string | null = null,
      ): Promise<void> => {
        if (forceSinglePut) {
          await s3Http(endpoint, 'PUT', `/${target.bucket}/${target.key}`, combined, extraHeaders);
          return;
        }
        let uploadId = existingUploadId;
        if (!uploadId) {
          const init = await s3Http(endpoint, 'POST', `/${target.bucket}/${target.key}?uploads`, null, extraHeaders);
          uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.body.toString('utf8'))?.[1] ?? null;
        }
        const mid = Math.max(1, Math.floor(combined.length / 2));
        const parts = combined.length > 1 ? [combined.subarray(0, mid), combined.subarray(mid)] : [combined];
        const etags: Array<{ num: number; etag: string | undefined }> = [];
        for (let p = 0; p < parts.length; p += 1) {
          const up = await s3Http(
            endpoint,
            'PUT',
            `/${target.bucket}/${target.key}?partNumber=${p + 1}&uploadId=${uploadId}`,
            parts[p],
            extraHeaders,
          );
          etags.push({ num: p + 1, etag: up.headers.etag });
        }
        const completeXml = `<CompleteMultipartUpload>${etags.map(e => `<Part><PartNumber>${e.num}</PartNumber><ETag>${e.etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
        await s3Http(endpoint, 'POST', `/${target.bucket}/${target.key}?uploadId=${uploadId}`, Buffer.from(completeXml, 'utf8'), extraHeaders);
      };

      const commitList = async (
        ids: string[],
        outIds: string[],
        failIds: string[],
        outInfos: Record<string, MessageInitShape<typeof PbStorageInfoSchema>>,
      ): Promise<void> => {
        for (const uid of ids) {
          const key = slotKey(sk, uid);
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
          if (slot.useS3 && s3Endpoint && mutation !== 'skip-s3') {
            const target = parseRemoteTarget(s3Dir, sk, slot.fileName);
            if (!target) throw new Error(`Invalid S3 target URI: ${s3Dir}`);
            await uploadMultipart(s3Endpoint, target, combined, {}, mutation === 'single-put-s3', slot.uploadId ?? null);
            storageType = STORAGE_TYPE.S3;
            remoteObject = target;
            remoteEndpointUrl = s3Endpoint;
          } else if (slot.useOss && ossEndpoint && mutation !== 'skip-oss') {
            const target = parseRemoteTarget(ossDir, sk, slot.fileName);
            if (!target) throw new Error(`Invalid OSS target URI: ${ossDir}`);
            await uploadMultipart(ossEndpoint, target, combined, { authorization: 'OSS oracle:sig' }, false, slot.uploadId ?? null);
            storageType = STORAGE_TYPE.OSS;
            remoteObject = target;
            remoteEndpointUrl = ossEndpoint;
          } else if (
            directMemoryRatio > 0 &&
            memoryMaxFileSize > 0 &&
            combined.length <= memoryMaxFileSize &&
            availableTypes.includes('MEMORY')
          ) {
            storageType = STORAGE_TYPE.MEMORY;
          } else {
            if (
              directMemoryRatio > 0 &&
              memoryMaxFileSize > 0 &&
              combined.length > memoryMaxFileSize &&
              availableTypes.includes('MEMORY')
            ) {
              metrics.evictedFiles += 1;
            }
            const targetDir = storageDirs[0];
            diskPath = join(targetDir.path, 'celeborn-worker', 'shuffle_data', sk, slot.fileName);
            mkdirSync(dirname(diskPath), { recursive: true });
            writeFileSync(diskPath, combined);
            storageType = targetDir.diskType === 'SSD' ? STORAGE_TYPE.SSD : STORAGE_TYPE.HDD;
          }
          if (slot.rangeReadFilter && mutation !== 'drop-map-bitmap') {
            mapIdBitmap[uid] = encodeRoaringBitmap([...slot.mapIds]);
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
            mapRecords: slot.mapRecords.map(r => ({
              subpartitionId: r.subpartitionId,
              segmentId: r.segmentId ?? 0,
              isBroadcast: r.isBroadcast,
              base64: r.raw.toString('base64'),
            })),
            size: combined.length,
          });
          activeSlots.delete(key);
          outIds.push(uid);
          const scheme = storageType === STORAGE_TYPE.OSS ? 'oss' : 's3a';
          outInfos[uid] = {
            type: storageType,
            finalResult: true,
            filePath: remoteObject ? `${scheme}://${remoteObject.bucket}/${remoteObject.key}` : (diskPath ?? ''),
            fileSize: BigInt(combined.length),
          };
        }
      };

      await commitList(cf.primaryIds, committedPrimaryIds, failedPrimaryIds, primaryInfos);
      await commitList(cf.replicaIds, committedReplicaIds, failedReplicaIds, replicaInfos);
      persistRecovery();

      const respStatus = failedPrimaryIds.length === 0 && failedReplicaIds.length === 0 ? STATUS_CODE.SUCCESS : STATUS_CODE.PARTIAL_SUCCESS;
      const respBuf = encodeJavaTransportMessage(
        MESSAGE_TYPE.COMMIT_FILES_RESPONSE,
        encodeProto(PbCommitFilesResponseSchema, {
          status: respStatus,
          committedPrimaryIds,
          committedReplicaIds,
          failedPrimaryIds,
          failedReplicaIds,
          committedPrimaryStorageInfos: primaryInfos,
          committedReplicaStorageInfos: replicaInfos,
          mapIdBitmap,
          totalWritten: BigInt(totalWritten),
          fileCount: committedPrimaryIds.length + committedReplicaIds.length,
        }),
      );
      commitCache.set(cacheKey, respBuf);
      socket.write(encodeRpcResponseFrame(rpc.requestId, respBuf));
      maybeExitAfterDrain();
      return;
    }
    if (messageType === MESSAGE_TYPE.DESTROY) {
      const ds = decodeProto(PbDestroyWorkerSlotsSchema, payload);
      const appId = ds.shuffleKey.slice(0, ds.shuffleKey.lastIndexOf('-'));
      if (authEnabled && saslState.clientId && appId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
        socket.write(encodeRpcFailureFrame(rpc.requestId, `Access denied: ${saslState.clientId} != ${appId}`));
        return;
      }
      for (const group of [
        { mode: 0, targets: ds.primaryLocations },
        { mode: 1, targets: ds.replicaLocation },
      ]) {
        for (const uid of group.targets) {
          const idText = String(uid);
          const sKey = slotKey(ds.shuffleKey, idText);
          const active = activeSlots.get(sKey);
          if (active?.uploadId && active.uploadTarget && active.uploadEndpoint && mutation !== 'skip-s3-abort') {
            try {
              await s3Http(
                active.uploadEndpoint,
                'DELETE',
                `/${active.uploadTarget.bucket}/${active.uploadTarget.key}?uploadId=${active.uploadId}`,
                null,
              );
            } catch {
              void 0;
            }
          }
          activeSlots.delete(sKey);
          const fk = fileKey(ds.shuffleKey, `${idText}-${group.mode}`);
          const file = committedFiles.get(fk);
          if (file?.diskPath && existsSync(file.diskPath)) rmSync(file.diskPath, { force: true });
          committedFiles.delete(fk);
        }
      }
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeJavaTransportMessage(
            MESSAGE_TYPE.DESTROY_RESPONSE,
            encodeProto(PbDestroyWorkerSlotsResponseSchema, { status: STATUS_CODE.SUCCESS }),
          ),
        ),
      );
    }
  }

  async function handlePushFrame(socket: TransportSocket, frame: Buffer, saslState: SaslState): Promise<void> {
    const dec = decodeFrame(frame);
    if (dec.frameType === FRAME_TYPE.RPC_REQUEST) {
      const rpc = decodeRpcRequestFrame(frame);
      const inner = decodeRpcContent(rpc.body);
      if (inner.kind === 'transport') {
        if (inner.messageType === MESSAGE_TYPE.PUSH_DATA_HAND_SHAKE) {
          const hs = decodeProto(PbPushDataHandShakeSchema, inner.payload);
          const slot = activeSlots.get(slotKey(hs.shuffleKey, hs.partitionUniqueId));
          if (slot) slot.numSubpartitions = hs.numPartitions;
        } else if (inner.messageType === MESSAGE_TYPE.REGION_START) {
          const rs = decodeProto(PbRegionStartSchema, inner.payload);
          const slot = activeSlots.get(slotKey(rs.shuffleKey, rs.partitionUniqueId));
          if (slot) slot.currentRegion = { index: rs.currentRegionIndex, isBroadcast: rs.isBroadcast };
        } else if (inner.messageType === MESSAGE_TYPE.REGION_FINISH) {
          const rf = decodeProto(PbRegionFinishSchema, inner.payload);
          const slot = activeSlots.get(slotKey(rf.shuffleKey, rf.partitionUniqueId));
          if (slot) slot.currentRegion = null;
        } else if (inner.messageType === MESSAGE_TYPE.SEGMENT_START) {
          const ss = decodeProto(PbSegmentStartSchema, inner.payload);
          const slot = activeSlots.get(slotKey(ss.shuffleKey, ss.partitionUniqueId));
          if (slot) slot.currentSegments.set(ss.subPartitionId, ss.segmentId);
        }
      }
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
      return;
    }
    if (dec.frameType === FRAME_TYPE.PUSH_DATA) {
      const pd = decodePushDataFrame(frame);
      const pdAppId = pd.shuffleKey.slice(0, pd.shuffleKey.lastIndexOf('-'));
      if (authEnabled && saslState.clientId && pdAppId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
        socket.write(encodeRpcFailureFrame(pd.requestId, `Access denied: ${saslState.clientId} != ${pdAppId}`));
        return;
      }
      if (isShutdown) {
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.HARD_SPLIT])));
        return;
      }
      const slot = activeSlots.get(slotKey(pd.shuffleKey, pd.partitionUniqueId));
      if (!slot) {
        const attempts = shuffleMapperAttempts.get(pd.shuffleKey);
        if (attempts && pd.body.length >= 16) {
          const batches = parseBatches(pd.body);
          if (batches.length > 0 && attempts[batches[0].mapId] !== undefined) {
            if (attempts[batches[0].mapId] === -1 && mutation !== 'wrong-hard-split-late-push') {
              socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.HARD_SPLIT])));
              return;
            }
            socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.MAP_ENDED])));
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
      producedBytesTotal += copy.length;
      if (congestionEnabled && producedBytesTotal > workerHighWatermark) {
        highWorkload = true;
      }
      if (slot.useS3 && s3Endpoint && !slot.uploadId && mutation !== 'skip-s3' && mutation !== 'single-put-s3') {
        const target = parseRemoteTarget(s3Dir, slot.shuffleKey, slot.fileName);
        if (target) {
          const init = await s3Http(s3Endpoint, 'POST', `/${target.bucket}/${target.key}?uploads`, null);
          const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.body.toString('utf8'))?.[1];
          if (uploadId) {
            slot.uploadId = uploadId;
            slot.uploadTarget = target;
            slot.uploadEndpoint = s3Endpoint;
          }
        }
      }
      metrics.writeSuccess += 1;
      let replicaCongested = false;
      if (pd.mode === 0 && slot.peer) {
        const repFrame = encodePushDataFrame({
          requestId: pd.requestId,
          mode: 1,
          shuffleKey: pd.shuffleKey,
          partitionUniqueId: pd.partitionUniqueId,
          body: pd.body,
        });
        const repStatus = await replicateToPeer(slot.peer, repFrame);
        if (repStatus === STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED) {
          replicaCongested = true;
        } else if (repStatus !== STATUS_CODE.SUCCESS) {
          socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([repStatus])));
          return;
        }
      }
      if (congestionEnabled && producedBytesTotal > userHighWatermark) {
        const code =
          pd.mode === 0
            ? STATUS_CODE.PUSH_DATA_SUCCESS_PRIMARY_CONGESTED
            : STATUS_CODE.PUSH_DATA_SUCCESS_REPLICA_CONGESTED;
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
      if (authEnabled && saslState.clientId && pmAppId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
        socket.write(encodeRpcFailureFrame(pm.requestId, `Access denied: ${saslState.clientId} != ${pmAppId}`));
        return;
      }
      const splitPartitionIndexes: number[] = [];
      const statusCodes: number[] = [];
      for (let i = 0; i < pm.partitionUniqueIds.length; i += 1) {
        const uid = pm.partitionUniqueIds[i];
        const start = pm.batchOffsets[i];
        const end = i + 1 < pm.batchOffsets.length ? pm.batchOffsets[i + 1] : pm.body.length;
        const slice = Buffer.from(pm.body.subarray(start, end));
        const slot = activeSlots.get(slotKey(pm.shuffleKey, uid));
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
        metrics.writeSuccess += 1;
      }
      const firstSlot = activeSlots.get(slotKey(pm.shuffleKey, pm.partitionUniqueIds[0]));
      if (pm.mode === 0 && firstSlot?.peer) {
        const repFrame = encodePushMergedDataFrame({
          requestId: pm.requestId,
          mode: 1,
          shuffleKey: pm.shuffleKey,
          partitionUniqueIds: pm.partitionUniqueIds,
          batchOffsets: pm.batchOffsets,
          body: pm.body,
        });
        const repStatus = await replicateToPeer(firstSlot.peer, repFrame);
        if (repStatus !== STATUS_CODE.SUCCESS) {
          socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.from([repStatus])));
          return;
        }
      }
      if (splitPartitionIndexes.length > 0) {
        const topCode = statusCodes.includes(STATUS_CODE.HARD_SPLIT) ? STATUS_CODE.HARD_SPLIT : STATUS_CODE.SOFT_SPLIT;
        const infoBuf = encodeTransportMessage(
          MESSAGE_TYPE.PUSH_MERGED_DATA_SPLIT_PARTITION_INFO,
          encodeProto(PbPushMergedDataSplitPartitionInfoSchema, { splitPartitionIndexes, statusCodes }),
        );
        socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.concat([Buffer.from([topCode]), infoBuf])));
        return;
      }
      socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.alloc(0)));
    }
  }

  async function loadCommittedBytes(meta: CommittedFileEntry): Promise<Buffer | null> {
    if (meta.memoryBase64 !== null && meta.memoryBase64 !== undefined) {
      return Buffer.from(meta.memoryBase64, 'base64');
    }
    const remoteEp = meta.remoteEndpointUrl ?? s3Endpoint ?? ossEndpoint;
    if (meta.s3Object && remoteEp) {
      const res = await s3Http(remoteEp, 'GET', `/${meta.s3Object.bucket}/${meta.s3Object.key}`, null);
      return res.body;
    }
    if (meta.diskPath && existsSync(meta.diskPath)) {
      return readFileSync(meta.diskPath);
    }
    return null;
  }

  function applySortAndRange(raw: Buffer, startIndex: number, endIndex: number): Buffer {
    if (endIndex === 0x7fffffff || endIndex <= 0) return raw;
    const batches = parseBatches(raw);
    const filtered = mutation === 'bad-sort'
      ? batches
      : batches
          .filter(b => b.mapId >= startIndex && b.mapId < endIndex)
          .sort((a, b) => a.mapId - b.mapId || a.batchId - b.batchId);
    const parts: Buffer[] = [];
    for (const b of filtered) {
      parts.push(buildBatch(b.mapId, b.attemptId, b.batchId, b.payload));
    }
    return Buffer.concat(parts);
  }

  function splitIntoChunks(data: Buffer): { chunks: Buffer[]; offsets: number[] } {
    if (data.length === 0) return { chunks: [], offsets: [0] };
    const chunks: Buffer[] = [];
    const offsets: number[] = [0];
    let off = 0;
    while (off < data.length) {
      const end = Math.min(data.length, off + shuffleChunkSize);
      chunks.push(data.subarray(off, end));
      offsets.push(end);
      off = end;
    }
    return { chunks, offsets };
  }

  function deliverCreditStream(socket: TransportSocket, stream: SegmentStreamEntry | CreditStreamEntry): void {
    if (stream.kind === 'segment') {
      while (stream.cursor < stream.chunks.length) {
        const chunk = stream.chunks[stream.cursor];
        const reqSeg = stream.requiredSegments.get(chunk.subPartitionId);
        if (mutation !== 'ignore-segment-gate' && reqSeg !== chunk.segmentId) break;
        if (stream.credit <= 0 && mutation !== 'ignore-credit') break;
        stream.cursor += 1;
        if (stream.credit > 0) stream.credit -= 1;
        socket.write(encodeSubPartitionReadDataFrame(stream.streamId, chunk.subPartitionId, chunk.data));
      }
      if (stream.cursor >= stream.chunks.length && !stream.ended) {
        stream.ended = true;
        socket.write(
          encodeRpcRequestFrame(
            9999n,
            encodeTransportMessage(
              MESSAGE_TYPE.BUFFER_STREAM_END,
              encodeProto(PbBufferStreamEndSchema, { streamType: STREAM_TYPE.CREDIT_STREAM, streamId: stream.streamId }),
            ),
          ),
        );
      }
      return;
    }
    while ((stream.credit > 0 || mutation === 'ignore-credit') && stream.cursor < stream.chunks.length) {
      const chunk = stream.chunks[stream.cursor++];
      if (stream.credit > 0) stream.credit -= 1;
      socket.write(encodeReadDataFrame(stream.streamId, chunk));
    }
    if (stream.cursor >= stream.chunks.length && !stream.ended) {
      stream.ended = true;
      socket.write(
        encodeRpcRequestFrame(
          9999n,
          encodeTransportMessage(
            MESSAGE_TYPE.BUFFER_STREAM_END,
            encodeProto(PbBufferStreamEndSchema, { streamType: STREAM_TYPE.CREDIT_STREAM, streamId: stream.streamId }),
          ),
        ),
      );
    } else if (stream.cursor < stream.chunks.length && stream.credit === 0) {
      socket.write(encodeBacklogAnnouncementFrame(stream.streamId, stream.chunks.length - stream.cursor));
    }
  }

  function serveChunkFetch(socket: TransportSocket, req: MessageInitShape<typeof PbStreamChunkSliceSchema>): void {
    const streamId = req.streamId ?? 0n;
    const chunkIndex = req.chunkIndex ?? -1;
    const offset = req.offset ?? 0;
    const len = req.len ?? 0x7fffffff;
    const sliceSpec = { streamId, chunkIndex, offset, len };
    const stream = streams.get(streamId);
    if (!stream || stream.kind === 'segment' || chunkIndex < 0 || chunkIndex >= stream.chunks.length) {
      socket.write(encodeChunkFetchFailureFrame(sliceSpec, 'Stream or chunk not found'));
      return;
    }
    const chunkBuf = stream.chunks[chunkIndex];
    const end = len === 0x7fffffff ? chunkBuf.length : Math.min(chunkBuf.length, offset + len);
    const slice = Buffer.from(chunkBuf.subarray(offset, end));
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
    if (inner.messageType === MESSAGE_TYPE.OPEN_STREAM) {
      const req = decodeProto(PbOpenStreamSchema, inner.payload);
      const reqAppId = req.shuffleKey.slice(0, req.shuffleKey.lastIndexOf('-'));
      if (authEnabled && saslState.clientId && reqAppId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
        socket.write(encodeRpcFailureFrame(rpc.requestId, `Access denied: ${saslState.clientId} != ${reqAppId}`));
        return;
      }
      const meta = committedFiles.get(fileKey(req.shuffleKey, req.fileName));
      if (!meta) {
        metrics.openFail += 1;
        socket.write(encodeRpcFailureFrame(rpc.requestId, `File not found: ${String(req.shuffleKey)}/${String(req.fileName)}`));
        return;
      }
      const raw = await loadCommittedBytes(meta);
      if (!raw) {
        metrics.openFail += 1;
        socket.write(encodeRpcFailureFrame(rpc.requestId, `Backing file missing: ${String(req.fileName)}`));
        return;
      }
      const streamId = nextStreamId++;
      metrics.openSuccess += 1;
      if (meta.partitionType === PARTITION_TYPE.MAP) {
        const records = Array.isArray(meta.mapRecords) && meta.mapRecords.length > 0 ? meta.mapRecords : null;
        if (meta.isSegmentGranularityVisible && records) {
          const selected: SegmentChunk[] = records
            .filter(
              rec =>
                rec.isBroadcast ||
                (rec.subpartitionId >= req.startIndex && rec.subpartitionId <= req.endIndex),
            )
            .map(rec => ({
              subPartitionId: rec.subpartitionId,
              segmentId: rec.segmentId ?? 0,
              data: Buffer.from(rec.base64, 'base64'),
            }));
          const stream: SegmentStreamEntry = {
            kind: 'segment',
            streamId,
            chunks: selected,
            cursor: 0,
            credit: Math.max(0, req.initialCredit),
            requiredSegments: new Map(),
            ended: false,
          };
          streams.set(streamId, stream);
          socket.write(
            encodeRpcResponseFrame(
              rpc.requestId,
              encodeTransportMessage(
                MESSAGE_TYPE.STREAM_HANDLER,
                encodeProto(PbStreamHandlerSchema, { streamId, numChunks: 0 }),
              ),
            ),
          );
          deliverCreditStream(socket, stream);
          return;
        }
        const selectedBytes =
          records && mutation !== 'bad-map-filter'
            ? Buffer.concat(
                records
                  .filter(
                    rec =>
                      rec.isBroadcast ||
                      (rec.subpartitionId >= req.startIndex && rec.subpartitionId <= req.endIndex),
                  )
                  .map(rec => Buffer.from(rec.base64, 'base64')),
              )
            : raw;
        const pieceSize = 2048;
        const chunks: Buffer[] = [];
        for (let off = 0; off < selectedBytes.length; off += pieceSize) {
          chunks.push(selectedBytes.subarray(off, Math.min(selectedBytes.length, off + pieceSize)));
        }
        const stream: CreditStreamEntry = {
          kind: 'credit',
          streamId,
          chunks,
          cursor: 0,
          credit: Math.max(0, req.initialCredit),
          ended: false,
        };
        streams.set(streamId, stream);
        socket.write(
          encodeRpcResponseFrame(
            rpc.requestId,
            encodeTransportMessage(
              MESSAGE_TYPE.STREAM_HANDLER,
              encodeProto(PbStreamHandlerSchema, { streamId, numChunks: 0 }),
            ),
          ),
        );
        deliverCreditStream(socket, stream);
        return;
      }
      const data = applySortAndRange(raw, req.startIndex, req.endIndex);
      const { chunks, offsets } = splitIntoChunks(data);
      let fullPath = '';
      if (req.readLocalShuffle && meta.diskPath) {
        if (req.endIndex !== 0x7fffffff && req.endIndex > 0) {
          const sortedPath = `${meta.diskPath}.sorted.${String(req.startIndex)}.${String(req.endIndex)}`;
          writeFileSync(sortedPath, data);
          fullPath = sortedPath;
        } else {
          fullPath = meta.diskPath;
        }
      }
      streams.set(streamId, { kind: 'chunk', streamId, chunks, data });
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeTransportMessage(
            MESSAGE_TYPE.STREAM_HANDLER,
            encodeProto(PbStreamHandlerSchema, {
              streamId,
              numChunks: chunks.length,
              chunkOffsets: offsets.map(BigInt),
              fullPath,
            }),
          ),
        ),
      );
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.BATCH_OPEN_STREAM) {
      const req = decodeProto(PbOpenStreamListSchema, inner.payload);
      const reqAppId = req.shuffleKey.slice(0, req.shuffleKey.lastIndexOf('-'));
      if (authEnabled && saslState.clientId && reqAppId !== saslState.clientId && mutation !== 'skip-cross-app-auth') {
        socket.write(encodeRpcFailureFrame(rpc.requestId, `Access denied: ${saslState.clientId} != ${reqAppId}`));
        return;
      }
      const opts: MessageInitShape<typeof PbStreamHandlerOptSchema>[] = [];
      for (let i = 0; i < req.fileName.length; i += 1) {
        const meta = committedFiles.get(fileKey(req.shuffleKey, req.fileName[i]));
        if (!meta) {
          opts.push({ status: STATUS_CODE.OPEN_STREAM_FAILED, errorMsg: 'not found' });
          continue;
        }
        const raw = await loadCommittedBytes(meta);
        if (!raw) throw new Error(`Backing file missing: ${req.fileName[i]}`);
        const data = applySortAndRange(raw, req.startIndex[i] ?? 0, req.endIndex[i] ?? 0x7fffffff);
        const { chunks, offsets } = splitIntoChunks(data);
        const streamId = nextStreamId++;
        streams.set(streamId, { kind: 'chunk', streamId, chunks, data });
        metrics.openSuccess += 1;
        opts.push({
          status: STATUS_CODE.SUCCESS,
          streamHandler: { streamId, numChunks: chunks.length, chunkOffsets: offsets.map(BigInt) },
        });
      }
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeTransportMessage(
            MESSAGE_TYPE.BATCH_OPEN_STREAM_RESPONSE,
            encodeProto(PbOpenStreamListResponseSchema, { streamHandlerOpt: opts }),
          ),
        ),
      );
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.CHUNK_FETCH_REQUEST) {
      const slice = decodeProto(PbChunkFetchRequestSchema, inner.payload).streamChunkSlice;
      if (slice) serveChunkFetch(socket, slice);
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.NOTIFY_REQUIRED_SEGMENT) {
      const msg = decodeProto(PbNotifyRequiredSegmentSchema, inner.payload);
      const stream = streams.get(msg.streamId);
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
      if (stream && stream.kind === 'segment') {
        stream.requiredSegments.set(msg.subPartitionId, msg.requiredSegmentId);
        deliverCreditStream(socket, stream);
      }
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.READ_ADD_CREDIT) {
      const { streamId: sid, credit } = decodeProto(PbReadAddCreditSchema, inner.payload);
      const stream = streams.get(sid);
      if (stream && stream.kind !== 'chunk') {
        stream.credit += credit;
        socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
        deliverCreditStream(socket, stream);
      }
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.BUFFER_STREAM_END) {
      const end = decodeProto(PbBufferStreamEndSchema, inner.payload);
      streams.delete(end.streamId);
    }
  }

  async function createTransportServer(role: RoleName, handler: FrameHandler): Promise<NetServer | TlsServer> {
    const sslEnabled = props[`celeborn.ssl.${role}.enabled`] === 'true';
    const sslProtocol = toSecureVersion(props[`celeborn.ssl.${role}.protocol`] ?? 'TLSv1.3');
    const onSocket = (socket: TransportSocket): void => {
      socket.setNoDelay(true);
      socket.on('error', () => {
        socket.destroy();
      });
      const saslState: SaslState = {
        authenticated: !authEnabled || role === 'replicate' || role === 'internal',
        nonce: null,
        clientId: null,
      };
      attachFrameReader(socket, async frame => {
        try {
          if (!saslState.authenticated) {
            const handled = await handleSaslFrame(socket, saslState, frame);
            if (handled) return;
            if (mutation !== 'accept-unauth-sasl') {
              const dec = decodeFrame(frame);
              if (dec.frameType === FRAME_TYPE.RPC_REQUEST || dec.frameType === FRAME_TYPE.PUSH_DATA || dec.frameType === FRAME_TYPE.PUSH_MERGED_DATA) {
                const reqId = dec.message.readBigInt64BE(0);
                socket.write(encodeRpcFailureFrame(reqId, 'Authentication required'));
              }
              socket.destroy();
              return;
            }
          }
          await handler(socket, frame, saslState);
        } catch {
          socket.destroy();
        }
      });
    };
    let server: NetServer | TlsServer;
    if (sslEnabled) {
      const keyStorePath = props[`celeborn.ssl.${role}.keyStore`];
      if (!keyStorePath) throw new Error(`Missing celeborn.ssl.${role}.keyStore`);
      const caPem = extractPkcs12Ca(
        props[`celeborn.ssl.${role}.trustStore`],
        props[`celeborn.ssl.${role}.trustStorePassword`],
      );
      server = tlsCreateServer(
        {
          pfx: readFileSync(keyStorePath),
          passphrase: props[`celeborn.ssl.${role}.keyStorePassword`] ?? '',
          ...(caPem
            ? {
                ca: caPem,
                requestCert: true,
                rejectUnauthorized: mutation !== 'skip-mtls',
              }
            : {}),
          minVersion: sslProtocol,
          maxVersion: sslProtocol,
        },
        onSocket,
      );
    } else {
      server = createNetServer(onSocket);
    }
    const fd = roleFds[role];
    if (fd === undefined) throw new Error(`Missing listening fd for role ${role}`);
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen({ fd }, resolveListen);
    });
    return server;
  }

  await createTransportServer('rpc', handleRpcSocketFrame);
  await createTransportServer('push', handlePushFrame);
  await createTransportServer('replicate', handlePushFrame);
  await createTransportServer('fetch', handleFetchFrame);
  if (roleFds.internal !== undefined) await createTransportServer('internal', handleRpcSocketFrame);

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
          if (
            isRecord(parsed) &&
            (typeof parsed.type === 'string' || typeof parsed.type === 'number' || typeof parsed.type === 'boolean')
          ) {
            exitType = String(parsed.type).toUpperCase();
          }
        } catch {
          exitType = 'GRACEFUL';
        }
        isShutdown = true;
        if (exitType === 'IMMEDIATELY') {
          workerState = 'InExit';
          sendJson(200, { success: true, message: 'Exiting immediately' });
          void reportWorkerLost().finally(() => {
            setTimeout(() => process.exit(0), 20);
          });
          return;
        }
        gracefulExitRequested = true;
        workerState = 'InGraceFul';
        void reportWorkerUnavailable();
        sendJson(200, { success: true, message: 'Exiting gracefully' });
        maybeExitAfterDrain();
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/conf') {
        sendJson(200, { configs: Object.entries(props).map(([name, value]) => ({ name, value })) });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/conf/dynamic') {
        sendJson(503, { message: 'Dynamic config service is not enabled' });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/container_info') {
        sendJson(200, { containerAddress: host });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/loggers') {
        sendJson(200, { loggers: [] });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/shuffles') {
        sendJson(200, { shuffleIds: allShuffles });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/applications') {
        sendJson(200, { applications: allApps });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/shuffles/partitions') {
        interface PartitionInfoView {
          idEpoch: string;
          hostAndPorts: string;
          mode: 'PRIMARY' | 'REPLICA';
          storage: string;
        }
        const primaryPartitions: Record<string, Record<string, PartitionInfoView>> = {};
        const replicaPartitions: Record<string, Record<string, PartitionInfoView>> = {};
        for (const slot of activeSlots.values()) {
          const target = slot.mode === 1 ? replicaPartitions : primaryPartitions;
          if (!target[slot.shuffleKey]) target[slot.shuffleKey] = {};
          target[slot.shuffleKey][slot.uniqueId] = {
            idEpoch: slot.uniqueId,
            hostAndPorts: `${host}-${rolePorts.rpc}-${rolePorts.push}-${rolePorts.fetch}-${rolePorts.replicate}`,
            mode: slot.mode === 1 ? 'REPLICA' : 'PRIMARY',
            storage: slot.useS3 ? 'S3' : slot.useOss ? 'OSS' : (storageDirs[0]?.diskType ?? 'HDD'),
          };
        }
        sendJson(200, { primaryPartitions, replicaPartitions });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/workers/unavailable_peers') {
        sendJson(200, {
          peers: [...unavailablePeers.values()].map(p => ({ worker: p, timestamp: p.timestamp })),
        });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/thread_dump') {
        sendJson(200, { threadStacks: [] });
        return;
      }
      if (req.method === 'GET' && path === '/ping') {
        sendText(200, 'pong\n');
        return;
      }
      if (req.method === 'GET' && path === '/isRegistered') {
        sendText(200, `${isRegistered}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/isShutdown') {
        sendText(200, `${isShutdown}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/isDecommissioning') {
        sendText(200, `${isDecommissioning}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/unavailablePeers') {
        sendText(200, `${[...unavailablePeers.keys()].join('\n')}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/shuffle') {
        sendText(200, `${allShuffles.join('\n')}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/applications') {
        sendText(200, `${allApps.join('\n')}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/listPartitionLocationInfo') {
        sendText(200, 'Primary:\nReplica:\n');
        return;
      }
      if (req.method === 'POST' && path === '/exit') {
        isShutdown = true;
        gracefulExitRequested = true;
        sendText(200, `Exit triggered: ${bodyText}\n`);
        maybeExitAfterDrain();
        return;
      }
      if (req.method === 'GET' && path === '/metrics/prometheus') {
        const lines = [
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
        ];
        sendText(200, `${lines.join('\n')}\n`);
        return;
      }
      sendText(404, 'Not Found\n');
    });
  });
  const httpFd = roleFds.http;
  if (httpFd === undefined) throw new Error('Missing listening fd for role http');
  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen({ fd: httpFd }, resolveListen);
  });

  await registerWithMaster();
  const hbMs = Math.max(200, Math.min(1000, Math.floor(Number(props['celeborn.worker.heartbeat.timeout'] ?? 4000) / 4)));
  const hbTimer = setInterval(() => {
    void sendHeartbeat();
  }, hbMs);
  hbTimer.unref();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
