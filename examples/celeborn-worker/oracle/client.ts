import { type IncomingHttpHeaders, request as nodeHttpRequest } from 'node:http';
import { type Socket, connect as netConnect } from 'node:net';
import { type SecureVersion, connect as tlsConnect } from 'node:tls';
import type {
  PbApplicationLostResponse,
  PbCommitFilesResponse,
  PbDestroyWorkerSlotsResponse,
  PbPartitionLocation_Mode,
  PbReserveSlotsResponse,
  PbStreamHandler,
  PbStreamHandlerOpt,
  PbUnregisterShuffleResponse,
  StreamType,
} from './generated/transport-messages.mjs';
import {
  FRAME_TYPE,
  MESSAGE_TYPE,
  PbApplicationLostResponseSchema,
  PbApplicationLostSchema,
  PbAuthenticationInitiationRequestSchema,
  PbAuthenticationInitiationResponseSchema,
  PbBufferStreamEndSchema,
  PbChunkFetchRequestSchema,
  PbCommitFilesResponseSchema,
  PbCommitFilesSchema,
  PbDestroyWorkerSlotsResponseSchema,
  PbDestroyWorkerSlotsSchema,
  PbNotifyRequiredSegmentSchema,
  PbOpenStreamListResponseSchema,
  PbOpenStreamListSchema,
  PbOpenStreamSchema,
  PbPushDataHandShakeSchema,
  PbPushMergedDataSplitPartitionInfoSchema,
  PbReadAddCreditSchema,
  PbRegionFinishSchema,
  PbRegionStartSchema,
  PbRegisterApplicationRequestSchema,
  PbRegisterApplicationResponseSchema,
  PbRequestSlotsSchema,
  PbReserveSlotsResponseSchema,
  PbSaslRequestSchema,
  PbSegmentStartSchema,
  PbStreamHandlerSchema,
  PbUnregisterShuffleResponseSchema,
  PbUnregisterShuffleSchema,
  RPC_ENDPOINT,
  STATUS_CODE,
  STATUS_CODE_NAME,
  computeDigestMd5Response,
  decodeChunkFetchFailureFrame,
  decodeChunkFetchSuccessFrame,
  decodeFrame,
  decodePbRequestSlotsResponse,
  decodeProto,
  decodeRpcContent,
  decodeRpcFailureFrame,
  decodeRpcResponseFrame,
  encodeChunkFetchRequestFrame,
  encodeJavaCheckExistence,
  encodeJavaTransportMessage,
  encodeNettyRpcRequest,
  encodeOneWayFrame,
  encodePbReserveSlots,
  encodeProto,
  encodePushDataFrame,
  encodePushMergedDataFrame,
  encodeRpcRequestFrame,
  encodeTransportMessage,
  encodeV2TransportMessage,
  summarizeFrame,
} from './protocol.ts';

export interface MismatchErrorDetail {
  caseId?: string | undefined;
}

export class MismatchError extends Error {
  exitCode: number;
  caseId: string | undefined;

  constructor(message: string, detail: MismatchErrorDetail = {}) {
    super(message);
    this.name = 'MismatchError';
    this.exitCode = 1;
    this.caseId = detail.caseId;
  }
}

export class SetupError extends Error {
  exitCode: number;

  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
    this.exitCode = 2;
  }
}

let globalRequestId = 1000n;
export function nextRequestId(): bigint {
  globalRequestId += 1n;
  return globalRequestId;
}

export class FrameClient {
  socket: Socket;
  pending: Buffer;
  waiter: (() => void) | null;
  ended: Error | null;

  constructor(socket: Socket) {
    this.socket = socket;
    this.pending = Buffer.alloc(0);
    this.waiter = null;
    this.ended = null;
    this.socket.on('data', chunk => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      this.pending = Buffer.concat([this.pending, data]);
      if (this.waiter) this.waiter();
    });
    this.socket.on('close', () => {
      this.ended = new Error('Connection closed');
      if (this.waiter) this.waiter();
    });
    this.socket.on('error', error => {
      this.ended = error;
      if (this.waiter) this.waiter();
    });
  }

  write(buffer: Buffer): void {
    this.socket.write(buffer);
  }

  async readFrame(timeoutMs: number): Promise<Buffer> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.pending.length >= 9) {
        const messageSize = this.pending.readInt32BE(0);
        const bodySize = this.pending.readInt32BE(5);
        if (messageSize < 0 || bodySize < 0) {
          throw new MismatchError(`Invalid frame header from worker: messageSize=${messageSize} bodySize=${bodySize}`);
        }
        const total = 9 + messageSize + bodySize;
        if (this.pending.length >= total) {
          const frame = Buffer.from(this.pending.subarray(0, total));
          this.pending = this.pending.subarray(total);
          return frame;
        }
      }
      if (this.ended) {
        if (this.pending.length > 0) {
          throw new MismatchError(`Connection closed after partial frame (${this.pending.length}B): ${this.ended.message}`);
        }
        throw new MismatchError(`Connection closed while waiting for frame: ${this.ended.message}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new MismatchError(`Timed out after ${timeoutMs}ms waiting for frame`);
      await new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          if (this.waiter === wake) this.waiter = null;
          rejectWait(new MismatchError(`Timed out after ${timeoutMs}ms waiting for frame`));
        }, remaining);
        const wake = (): void => {
          clearTimeout(timer);
          this.waiter = null;
          resolveWait();
        };
        this.waiter = wake;
      });
    }
  }

  close(): void {
    try {
      this.socket.destroy();
    } catch {
      return;
    }
  }
}

export interface TlsConnectionOptions {
  servername?: string | undefined;
  ca?: string | Buffer | Array<string | Buffer> | undefined;
  cert?: string | Buffer | Array<string | Buffer> | undefined;
  key?: string | Buffer | Array<string | Buffer> | undefined;
  minVersion?: SecureVersion | undefined;
  maxVersion?: SecureVersion | undefined;
  rejectUnauthorized?: boolean | undefined;
  expectedFingerprintSha256?: string | undefined;
}

export interface ConnectTlsResult {
  client: FrameClient;
  protocol: string | null;
}

export interface SaslOptions {
  appId: string;
  secret: string;
}

export interface OpenConnectionOptions {
  timeoutMs?: number | undefined;
  tls?: TlsConnectionOptions | undefined;
  sasl?: SaslOptions | undefined;
}

export type SaslAuthResult =
  | { ok: true }
  | { ok: false; reason: string };

export type RpcSerdeVersion = 'V1' | 'V2';

export interface WorkerRpcOptions extends OpenConnectionOptions {
  endpoint?: string | undefined;
  senderPort?: number | undefined;
  serdeVersion?: RpcSerdeVersion | undefined;
  client?: FrameClient | undefined;
}

export interface TransportReply {
  kind: 'transport';
  serdeVersion: string;
  messageType: number;
  messageTypeName: string;
  payload: Buffer;
}

export interface StorageInfoLike {
  type?: number | undefined;
  mountPoint?: string | undefined;
  finalResult?: boolean | undefined;
  filePath?: string | undefined;
  availableStorageTypes?: number | undefined;
  fileSize?: bigint | number | undefined;
  chunkOffsets?: readonly (bigint | number)[] | undefined;
}

export interface PartitionLocationLike {
  id?: number | undefined;
  epoch?: number | undefined;
  mode?: number | undefined;
  host?: string | undefined;
  rpcPort?: number | undefined;
  pushPort?: number | undefined;
  fetchPort?: number | undefined;
  replicatePort?: number | undefined;
  peer?: PartitionLocationLike | null | undefined;
  storageInfo?: StorageInfoLike | null | undefined;
  mapIdBitmap?: Uint8Array | null | undefined;
}

export interface DecodedStorageInfo {
  type: number;
  mountPoint: string;
  finalResult?: boolean | undefined;
  filePath?: string | undefined;
  availableStorageTypes: number;
  fileSize?: bigint | number | undefined;
  chunkOffsets?: readonly bigint[] | undefined;
}

export interface DecodedPartitionLocation {
  id: number;
  epoch: number;
  mode: number;
  host: string;
  rpcPort: number;
  pushPort: number;
  fetchPort: number;
  replicatePort: number;
  peer: DecodedPartitionLocation | null;
  storageInfo: DecodedStorageInfo | null;
  mapIdBitmap?: Uint8Array | undefined;
}

export interface WorkerResourceEntry {
  primaryPartitions: DecodedPartitionLocation[];
  replicaPartitions: DecodedPartitionLocation[];
  networkLocation: string;
}

export interface RequestSlotsParams {
  applicationId: string;
  shuffleId: number;
  partitionIdList?: number[] | undefined;
  hostname?: string | undefined;
  shouldReplicate?: boolean | undefined;
  requestId?: string | undefined;
  storageType?: number | undefined;
  shouldRackAware?: boolean | undefined;
  maxWorkers?: number | undefined;
  availableStorageTypes?: number | undefined;
  packed?: boolean | undefined;
  tagsExpr?: string | undefined;
}

export interface RequestSlotsResult {
  status: number;
  workerResource: Record<string, WorkerResourceEntry>;
}

export interface UnregisterShuffleParams {
  appId: string;
  shuffleId: number;
  requestId?: string | undefined;
}

export interface ApplicationLostParams {
  appId: string;
  requestId?: string | undefined;
}

export interface RegisterApplicationParams {
  appId: string;
  secret: string;
}

export interface ReserveSlotsParams {
  applicationId: string;
  shuffleId: number;
  primaryLocations?: PartitionLocationLike[] | undefined;
  replicaLocations?: PartitionLocationLike[] | undefined;
  packedLocations?: PartitionLocationLike[] | null | undefined;
  splitThreshold?: number | bigint | undefined;
  splitMode?: number | undefined;
  partitionType?: number | undefined;
  rangeReadFilter?: boolean | undefined;
  pushDataTimeout?: number | bigint | undefined;
  partitionSplitEnabled?: boolean | undefined;
  availableStorageTypes?: number | undefined;
  isSegmentGranularityVisible?: boolean | undefined;
}

export interface CommitFilesParams {
  applicationId?: string | undefined;
  shuffleId?: number | undefined;
  primaryIds?: string[] | undefined;
  replicaIds?: string[] | undefined;
  mapAttempts?: number[] | undefined;
  epoch?: number | bigint | undefined;
  mockFailure?: boolean | undefined;
}

export interface DestroyWorkerSlotsParams {
  shuffleKey: string;
  primaryLocations?: string[] | undefined;
  replicaLocations?: string[] | undefined;
}

export interface PushDataParams {
  mode?: number | undefined;
  shuffleKey: string;
  partitionUniqueId: string;
  body: Buffer;
}

export interface PushMergedDataParams {
  mode?: number | undefined;
  shuffleKey: string;
  partitionUniqueIds: string[];
  batchOffsets: number[];
  body: Buffer;
}

export interface PushFailureResult {
  status: number;
  error: string;
}

export interface PushSuccessResult {
  status: number;
  statusName: string;
  splitPartitionIndexes: number[];
  statusCodes: number[];
  rawBody?: Buffer | undefined;
}

export type PushResult = PushFailureResult | PushSuccessResult;

export type DirectTransportRpcResult =
  | { ok: false; error: string; frame: Buffer }
  | { ok: true; body: Buffer; frame: Buffer };

export interface OpenStreamParams {
  shuffleKey: string;
  fileName: string;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  initialCredit?: number | undefined;
  readLocalShuffle?: boolean | undefined;
}

export type OpenStreamResult =
  | { ok: false; error: string }
  | { ok: true; handler: PbStreamHandler };

export interface BatchOpenStreamItem {
  fileName: string;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  initialCredit?: number | undefined;
  readLocalShuffle?: boolean | undefined;
}

export interface BatchOpenStreamParams {
  shuffleKey: string;
  items: BatchOpenStreamItem[];
}

export type BatchOpenStreamEntry = Omit<PbStreamHandlerOpt, 'streamHandler'> & {
  streamHandler: PbStreamHandler | null;
};

export interface FetchChunkParams {
  streamId: bigint | number;
  chunkIndex: number;
  offset?: number | undefined;
  len?: number | undefined;
  usePb?: boolean | undefined;
}

export interface DecodedChunkFetchSuccess {
  streamId: bigint;
  chunkIndex: number;
  offset: number;
  len: number;
  body: Buffer;
}

export type FetchChunkResult =
  | { ok: false; error: string }
  | { ok: true; chunk: DecodedChunkFetchSuccess };

export interface BufferStreamEndParams {
  streamType: StreamType;
  streamId: bigint | number;
}

export interface ReadAddCreditParams {
  streamId: bigint | number;
  credit: number;
}

export interface MapPartitionHandshakeParams {
  mode?: PbPartitionLocation_Mode | undefined;
  shuffleKey: string;
  partitionUniqueId: string;
  attemptId: number;
  numPartitions: number;
  bufferSize?: number | undefined;
}

export interface MapPartitionRegionStartParams {
  mode?: PbPartitionLocation_Mode | undefined;
  shuffleKey: string;
  partitionUniqueId: string;
  attemptId: number;
  currentRegionIndex: number;
  isBroadcast?: boolean | undefined;
}

export interface MapPartitionRegionFinishParams {
  mode?: PbPartitionLocation_Mode | undefined;
  shuffleKey: string;
  partitionUniqueId: string;
  attemptId: number;
}

export interface MapPartitionSegmentStartParams {
  mode?: PbPartitionLocation_Mode | undefined;
  shuffleKey: string;
  partitionUniqueId: string;
  attemptId: number;
  subPartitionId: number;
  segmentId: number;
}

export interface NotifyRequiredSegmentParams {
  streamId: bigint | number;
  requiredSegmentId: number;
  subPartitionId: number;
}

export interface HttpRequestOptions {
  method?: string | undefined;
  path?: string | undefined;
  body?: string | Buffer | undefined;
  contentType?: string | undefined;
}

export interface HttpResult {
  status: number;
  contentType: string;
  headers: IncomingHttpHeaders;
  body: string;
  json: unknown;
}

export function connectTcp(port: number, timeoutMs: number): Promise<FrameClient> {
  return new Promise((resolveSocket, rejectSocket) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    socket.setNoDelay(true);
    const timer = setTimeout(() => {
      socket.destroy();
      rejectSocket(new MismatchError(`Timed out connecting TCP to 127.0.0.1:${port}`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolveSocket(new FrameClient(socket));
    });
    socket.once('error', error => {
      clearTimeout(timer);
      rejectSocket(new MismatchError(`TCP connect failed to 127.0.0.1:${port}: ${error.message}`));
    });
  });
}

export function connectTls(
  port: number,
  tlsOptions: TlsConnectionOptions,
  timeoutMs: number,
): Promise<ConnectTlsResult> {
  return new Promise((resolveSocket, rejectSocket) => {
    let settled = false;
    const socket = tlsConnect({
      host: '127.0.0.1',
      port,
      servername: tlsOptions.servername ?? 'localhost',
      ca: tlsOptions.ca,
      cert: tlsOptions.cert,
      key: tlsOptions.key,
      minVersion: tlsOptions.minVersion ?? 'TLSv1.2',
      maxVersion: tlsOptions.maxVersion,
      rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
    });
    socket.setNoDelay(true);
    const finish = (value: ConnectTlsResult | null, error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.destroy();
        rejectSocket(error);
      } else if (value) {
        resolveSocket(value);
      }
    };
    const timer = setTimeout(
      () => finish(null, new MismatchError(`TLS handshake timed out on port ${port}`)),
      timeoutMs,
    );
    socket.once('secureConnect', () => {
      if (tlsOptions.expectedFingerprintSha256) {
        const peer = socket.getPeerCertificate();
        const fp = String(peer.fingerprint256 ?? '').replaceAll(':', '').toLowerCase();
        if (fp !== tlsOptions.expectedFingerprintSha256) {
          finish(
            null,
            new MismatchError(
              `TLS server certificate SHA-256 mismatch: expected ${tlsOptions.expectedFingerprintSha256}, got ${fp}`,
            ),
          );
          return;
        }
      }
      finish({ client: new FrameClient(socket), protocol: socket.getProtocol() }, null);
    });
    socket.once('error', error => finish(null, new MismatchError(`TLS connect failed on port ${port}: ${error.message}`)));
  });
}

export async function openConnection(port: number, options: OpenConnectionOptions = {}): Promise<FrameClient> {
  const timeoutMs = options.timeoutMs ?? 15000;
  let client: FrameClient;
  if (options.tls) {
    const connected = await connectTls(port, options.tls, timeoutMs);
    client = connected.client;
  } else {
    client = await connectTcp(port, timeoutMs);
  }
  if (options.sasl) {
    const auth = await performSaslDigestMd5(client, options.sasl.appId, options.sasl.secret, timeoutMs);
    if (!auth.ok) {
      client.close();
      throw new MismatchError(`SASL authentication failed on port ${port}: ${auth.reason}`);
    }
  }
  return client;
}

async function readSaslResponseText(client: FrameClient, timeoutMs: number): Promise<
  | { ok: true; text: string }
  | { ok: false; reason: string }
> {
  let frame: Buffer;
  try {
    frame = await client.readFrame(timeoutMs);
  } catch (error) {
    if (error instanceof MismatchError && error.message.startsWith('Connection closed')) {
      return { ok: false, reason: 'rejected-closed' };
    }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { ok: false, reason: `rejected:${decodeRpcFailureFrame(frame).errorString}` };
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    return { ok: false, reason: `unexpected-${decoded.frameName}` };
  }
  const resp = decodeRpcResponseFrame(frame);
  return { ok: true, text: resp.body.toString('utf8') };
}

export async function performSaslDigestMd5(
  client: FrameClient,
  appId: string,
  secret: string,
  timeoutMs: number,
): Promise<SaslAuthResult> {
  const initPb = encodeProto(PbSaslRequestSchema, { method: 'DIGEST-MD5', authType: 2, payload: Buffer.alloc(0) });
  client.write(encodeRpcRequestFrame(nextRequestId(), encodeTransportMessage(MESSAGE_TYPE.SASL_REQUEST, initPb)));
  const challenge = await readSaslResponseText(client, timeoutMs);
  if (!challenge.ok) return challenge;

  const digest = computeDigestMd5Response(challenge.text, appId, secret);
  const respPb = encodeProto(PbSaslRequestSchema, {
    method: '',
    authType: 2,
    payload: Buffer.from(digest.response, 'utf8'),
  });
  client.write(encodeRpcRequestFrame(nextRequestId(), encodeTransportMessage(MESSAGE_TYPE.SASL_REQUEST, respPb)));
  const finalResp = await readSaslResponseText(client, timeoutMs);
  if (!finalResp.ok) return finalResp;

  const match = /(?:^|,)\s*rspauth=([0-9a-fA-F]+)/.exec(finalResp.text);
  if (!match) return { ok: false, reason: `missing-rspauth:${finalResp.text}` };
  if (match[1].toLowerCase() !== digest.expectedRspauth) {
    return { ok: false, reason: `bad-rspauth:${match[1]}!=${digest.expectedRspauth}` };
  }
  return { ok: true };
}

async function sendEndpointRpcOnClient(
  client: FrameClient,
  port: number,
  messageType: number,
  payload: Buffer,
  options: WorkerRpcOptions = {},
): Promise<TransportReply> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const endpoint = options.endpoint ?? RPC_ENDPOINT.WORKER;
  const reqId = nextRequestId();
  const content =
    options.serdeVersion === 'V2'
      ? encodeV2TransportMessage(messageType, payload)
      : encodeJavaTransportMessage(messageType, payload);
  const body = encodeNettyRpcRequest({
    senderHost: '127.0.0.1',
    senderPort: options.senderPort ?? 0,
    receiverHost: '127.0.0.1',
    receiverPort: port,
    endpoint,
    content,
  });
  client.write(encodeRpcRequestFrame(reqId, body));
  const frame = await client.readFrame(timeoutMs);
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    const failure = decodeRpcFailureFrame(frame);
    throw new MismatchError(`Worker RPC ${endpoint} failed: ${failure.errorString}`);
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`Worker RPC ${endpoint} expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  const resp = decodeRpcResponseFrame(frame);
  const inner = decodeRpcContent(resp.body);
  if (inner.kind === 'rpc-failure') {
    throw new MismatchError(`Worker RPC ${endpoint} returned Java RpcFailure`);
  }
  if (inner.kind !== 'transport') {
    throw new MismatchError(`Worker RPC ${endpoint} expected TransportMessage response, got ${inner.kind}`);
  }
  return inner;
}

export async function sendWorkerEndpointRpc(
  port: number,
  messageType: number,
  payload: Buffer,
  options: WorkerRpcOptions = {},
): Promise<TransportReply> {
  if (options.client) {
    return sendEndpointRpcOnClient(options.client, port, messageType, payload, options);
  }
  const client = await openConnection(port, options);
  try {
    return await sendEndpointRpcOnClient(client, port, messageType, payload, options);
  } finally {
    client.close();
  }
}

export async function requestSlots(
  port: number,
  params: RequestSlotsParams,
  options: WorkerRpcOptions = {},
): Promise<RequestSlotsResult> {
  const payload = encodeProto(PbRequestSlotsSchema, {
    applicationId: params.applicationId,
    shuffleId: params.shuffleId,
    partitionIdList: params.partitionIdList ?? [0],
    hostname: params.hostname ?? '127.0.0.1',
    shouldReplicate: Boolean(params.shouldReplicate),
    requestId: params.requestId ?? `req-${Date.now()}`,
    storageType: params.storageType ?? 1,
    userIdentifier: { tenantId: 'default', name: 'oracle' },
    shouldRackAware: Boolean(params.shouldRackAware),
    maxWorkers: params.maxWorkers ?? 0,
    availableStorageTypes: params.availableStorageTypes ?? 2,
    packed: Boolean(params.packed),
    tagsExpr: params.tagsExpr ?? '',
  });
  const reply = await sendWorkerEndpointRpc(port, MESSAGE_TYPE.REQUEST_SLOTS, payload, {
    ...options,
    endpoint: RPC_ENDPOINT.MASTER,
  });
  if (reply.messageType !== MESSAGE_TYPE.REQUEST_SLOTS_RESPONSE) {
    throw new MismatchError(`Expected REQUEST_SLOTS_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodePbRequestSlotsResponse(reply.payload);
}

export async function unregisterShuffle(
  port: number,
  { appId, shuffleId, requestId = `unreg-${Date.now()}` }: UnregisterShuffleParams,
  options: WorkerRpcOptions = {},
): Promise<PbUnregisterShuffleResponse> {
  const reply = await sendWorkerEndpointRpc(
    port,
    MESSAGE_TYPE.UNREGISTER_SHUFFLE,
    encodeProto(PbUnregisterShuffleSchema, { appId, shuffleId, requestId }),
    { ...options, endpoint: RPC_ENDPOINT.MASTER },
  );
  if (reply.messageType !== MESSAGE_TYPE.UNREGISTER_SHUFFLE_RESPONSE) {
    throw new MismatchError(`Expected UNREGISTER_SHUFFLE_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbUnregisterShuffleResponseSchema, reply.payload);
}

export async function applicationLost(
  port: number,
  { appId, requestId = `lost-${Date.now()}` }: ApplicationLostParams,
  options: WorkerRpcOptions = {},
): Promise<PbApplicationLostResponse> {
  const reply = await sendWorkerEndpointRpc(
    port,
    MESSAGE_TYPE.APPLICATION_LOST,
    encodeProto(PbApplicationLostSchema, { appId, requestId }),
    { ...options, endpoint: RPC_ENDPOINT.MASTER },
  );
  if (reply.messageType !== MESSAGE_TYPE.APPLICATION_LOST_RESPONSE) {
    throw new MismatchError(`Expected APPLICATION_LOST_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbApplicationLostResponseSchema, reply.payload);
}

export async function registerApplication(
  port: number,
  { appId, secret }: RegisterApplicationParams,
  timeoutMs = 15000,
): Promise<FrameClient> {
  const client = await openConnection(port, { timeoutMs });
  try {
    const initRes = await sendDirectTransportRpc(
      client,
      MESSAGE_TYPE.AUTHENTICATION_INITIATION_REQUEST,
      encodeProto(PbAuthenticationInitiationRequestSchema, {
        version: '1.0',
        authEnabled: true,
        saslMechanisms: [
          { mechanism: 'ANONYMOUS', authTypes: [1] },
          { mechanism: 'DIGEST-MD5', authTypes: [2] },
        ],
      }),
      timeoutMs,
    );
    if (!initRes.ok) throw new MismatchError(`AuthenticationInitiation failed: ${initRes.error}`);
    const initMsg = decodeRpcContent(initRes.body);
    if (initMsg.kind !== 'transport' || initMsg.messageType !== MESSAGE_TYPE.AUTHENTICATION_INITIATION_RESPONSE) {
      throw new MismatchError(`Expected AUTHENTICATION_INITIATION_RESPONSE, got ${initMsg.kind}`);
    }
    const initResp = decodeProto(PbAuthenticationInitiationResponseSchema, initMsg.payload);
    if (!initResp.authEnabled) {
      throw new MismatchError('Master reported authEnabled=false during application registration');
    }

    const anonRes = await sendDirectTransportRpc(
      client,
      MESSAGE_TYPE.SASL_REQUEST,
      encodeProto(PbSaslRequestSchema, { method: 'ANONYMOUS', authType: 1, payload: Buffer.from('celeborn', 'utf8') }),
      timeoutMs,
    );
    if (!anonRes.ok) throw new MismatchError(`ANONYMOUS client SASL failed: ${anonRes.error}`);

    const regRes = await sendDirectTransportRpc(
      client,
      MESSAGE_TYPE.REGISTER_APPLICATION_REQUEST,
      encodeProto(PbRegisterApplicationRequestSchema, { id: appId, secret }),
      timeoutMs,
    );
    if (!regRes.ok) throw new MismatchError(`RegisterApplication failed: ${regRes.error}`);
    const regMsg = decodeRpcContent(regRes.body);
    if (regMsg.kind !== 'transport' || regMsg.messageType !== MESSAGE_TYPE.REGISTER_APPLICATION_RESPONSE) {
      throw new MismatchError(`Expected REGISTER_APPLICATION_RESPONSE, got ${regMsg.kind}`);
    }
    const regResp = decodeProto(PbRegisterApplicationResponseSchema, regMsg.payload);
    if (!regResp.status) {
      throw new MismatchError(`RegisterApplication returned status=false for ${appId}`);
    }
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function sendWorkerOneWayRpc(
  port: number,
  messageType: number,
  payload: Buffer,
  options: WorkerRpcOptions = {},
): Promise<void> {
  const endpoint = options.endpoint ?? RPC_ENDPOINT.WORKER_INTERNAL;
  const client = await openConnection(port, options);
  try {
    const content =
      options.serdeVersion === 'V2'
        ? encodeV2TransportMessage(messageType, payload)
        : encodeJavaTransportMessage(messageType, payload);
    const body = encodeNettyRpcRequest({
      senderHost: '127.0.0.1',
      senderPort: options.senderPort ?? 0,
      receiverHost: '127.0.0.1',
      receiverPort: port,
      endpoint,
      content,
    });
    await new Promise<void>((resolveWrite, rejectWrite) => {
      client.socket.write(encodeOneWayFrame(body), error => {
        if (error) rejectWrite(error);
        else resolveWrite();
      });
    });
    await new Promise<void>(resolveEnd => {
      const timer = setTimeout(resolveEnd, 200);
      client.socket.end(() => {
        clearTimeout(timer);
        resolveEnd();
      });
    });
  } finally {
    client.close();
  }
}

export async function verifyWorkerEndpointExists(
  port: number,
  endpointName: string,
  options: OpenConnectionOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const client = await openConnection(port, options);
  try {
    const reqId = nextRequestId();
    const body = encodeNettyRpcRequest({
      senderHost: '127.0.0.1',
      senderPort: 0,
      receiverHost: '127.0.0.1',
      receiverPort: port,
      endpoint: RPC_ENDPOINT.VERIFIER,
      content: encodeJavaCheckExistence(endpointName),
    });
    client.write(encodeRpcRequestFrame(reqId, body));
    const frame = await client.readFrame(timeoutMs);
    const decoded = decodeFrame(frame);
    if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
      throw new MismatchError(`endpoint-verifier expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
    }
    const resp = decodeRpcResponseFrame(frame);
    const inner = decodeRpcContent(resp.body);
    if (inner.kind !== 'boolean') {
      throw new MismatchError(`endpoint-verifier expected Java Boolean, got ${inner.kind}`);
    }
    return inner.value;
  } finally {
    client.close();
  }
}

export async function reserveSlots(
  port: number,
  params: ReserveSlotsParams,
  options: WorkerRpcOptions = {},
): Promise<PbReserveSlotsResponse> {
  const reply = await sendWorkerEndpointRpc(port, MESSAGE_TYPE.RESERVE_SLOTS, encodePbReserveSlots(params), options);
  if (reply.messageType !== MESSAGE_TYPE.RESERVE_SLOTS_RESPONSE) {
    throw new MismatchError(`Expected RESERVE_SLOTS_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbReserveSlotsResponseSchema, reply.payload);
}

export async function commitFiles(
  port: number,
  { epoch = 1, ...rest }: CommitFilesParams,
  options: WorkerRpcOptions = {},
): Promise<PbCommitFilesResponse> {
  const reply = await sendWorkerEndpointRpc(
    port,
    MESSAGE_TYPE.COMMIT_FILES,
    encodeProto(PbCommitFilesSchema, { ...rest, epoch: BigInt(epoch) }),
    options,
  );
  if (reply.messageType !== MESSAGE_TYPE.COMMIT_FILES_RESPONSE) {
    throw new MismatchError(`Expected COMMIT_FILES_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbCommitFilesResponseSchema, reply.payload);
}

export async function destroyWorkerSlots(
  port: number,
  { shuffleKey, primaryLocations = [], replicaLocations = [] }: DestroyWorkerSlotsParams,
  options: WorkerRpcOptions = {},
): Promise<PbDestroyWorkerSlotsResponse> {
  const reply = await sendWorkerEndpointRpc(
    port,
    MESSAGE_TYPE.DESTROY,
    encodeProto(PbDestroyWorkerSlotsSchema, { shuffleKey, primaryLocations, replicaLocation: replicaLocations }),
    options,
  );
  if (reply.messageType !== MESSAGE_TYPE.DESTROY_RESPONSE) {
    throw new MismatchError(`Expected DESTROY_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbDestroyWorkerSlotsResponseSchema, reply.payload);
}

export async function pushData(
  client: FrameClient,
  { mode = 0, shuffleKey, partitionUniqueId, body }: PushDataParams,
  timeoutMs = 15000,
): Promise<PushResult> {
  const requestId = nextRequestId();
  client.write(encodePushDataFrame({ requestId, mode, shuffleKey, partitionUniqueId, body }));
  const frame = await client.readFrame(timeoutMs);
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { status: STATUS_CODE.REQUEST_FAILED, error: decodeRpcFailureFrame(frame).errorString };
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`PushData expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  const resp = decodeRpcResponseFrame(frame);
  if (resp.body.length === 0) return { status: STATUS_CODE.SUCCESS, statusName: 'SUCCESS', splitPartitionIndexes: [], statusCodes: [] };
  const code = resp.body[0];
  let splitPartitionIndexes: number[] = [];
  let statusCodes: number[] = [];
  if (resp.body.length > 1) {
    const extra = decodeRpcContent(resp.body.subarray(1));
    if (extra.kind === 'transport' && extra.messageType === MESSAGE_TYPE.PUSH_MERGED_DATA_SPLIT_PARTITION_INFO) {
      const info = decodeProto(PbPushMergedDataSplitPartitionInfoSchema, extra.payload);
      splitPartitionIndexes = info.splitPartitionIndexes;
      statusCodes = info.statusCodes;
    }
  }
  return {
    status: code,
    statusName: STATUS_CODE_NAME[code] ?? String(code),
    splitPartitionIndexes,
    statusCodes,
    rawBody: resp.body,
  };
}

export async function pushMergedData(
  client: FrameClient,
  { mode = 0, shuffleKey, partitionUniqueIds, batchOffsets, body }: PushMergedDataParams,
  timeoutMs = 15000,
): Promise<PushResult> {
  const requestId = nextRequestId();
  client.write(encodePushMergedDataFrame({ requestId, mode, shuffleKey, partitionUniqueIds, batchOffsets, body }));
  const frame = await client.readFrame(timeoutMs);
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { status: STATUS_CODE.REQUEST_FAILED, error: decodeRpcFailureFrame(frame).errorString };
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`PushMergedData expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  const resp = decodeRpcResponseFrame(frame);
  if (resp.body.length === 0) return { status: STATUS_CODE.SUCCESS, statusName: 'SUCCESS', splitPartitionIndexes: [], statusCodes: [] };
  const code = resp.body[0];
  let splitPartitionIndexes: number[] = [];
  let statusCodes: number[] = [];
  if (resp.body.length > 1) {
    const extra = decodeRpcContent(resp.body.subarray(1));
    if (extra.kind === 'transport' && extra.messageType === MESSAGE_TYPE.PUSH_MERGED_DATA_SPLIT_PARTITION_INFO) {
      const info = decodeProto(PbPushMergedDataSplitPartitionInfoSchema, extra.payload);
      splitPartitionIndexes = info.splitPartitionIndexes;
      statusCodes = info.statusCodes;
    }
  }
  return {
    status: code,
    statusName: STATUS_CODE_NAME[code] ?? String(code),
    splitPartitionIndexes,
    statusCodes,
    rawBody: resp.body,
  };
}

export async function sendDirectTransportRpc(
  client: FrameClient,
  messageType: number,
  payload: Buffer,
  timeoutMs = 15000,
): Promise<DirectTransportRpcResult> {
  const requestId = nextRequestId();
  client.write(encodeRpcRequestFrame(requestId, encodeTransportMessage(messageType, payload)));
  const frame = await client.readFrame(timeoutMs);
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { ok: false, error: decodeRpcFailureFrame(frame).errorString, frame };
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`Direct RPC expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  const resp = decodeRpcResponseFrame(frame);
  return { ok: true, body: resp.body, frame };
}

export async function openStream(
  client: FrameClient,
  { endIndex = 0x7fffffff, ...rest }: OpenStreamParams,
  timeoutMs = 15000,
): Promise<OpenStreamResult> {
  const result = await sendDirectTransportRpc(
    client,
    MESSAGE_TYPE.OPEN_STREAM,
    encodeProto(PbOpenStreamSchema, { endIndex, ...rest }),
    timeoutMs,
  );
  if (!result.ok) return { ok: false, error: result.error };
  const inner = decodeRpcContent(result.body);
  if (inner.kind !== 'transport' || inner.messageType !== MESSAGE_TYPE.STREAM_HANDLER) {
    throw new MismatchError(`OpenStream expected STREAM_HANDLER, got ${summarizeFrame(result.frame)}`);
  }
  return { ok: true, handler: decodeProto(PbStreamHandlerSchema, inner.payload) };
}

export async function batchOpenStream(
  client: FrameClient,
  { shuffleKey, items }: BatchOpenStreamParams,
  timeoutMs = 15000,
): Promise<BatchOpenStreamEntry[]> {
  const result = await sendDirectTransportRpc(
    client,
    MESSAGE_TYPE.BATCH_OPEN_STREAM,
    encodeProto(PbOpenStreamListSchema, {
      shuffleKey,
      fileName: items.map(entry => entry.fileName),
      startIndex: items.map(entry => entry.startIndex ?? 0),
      endIndex: items.map(entry => entry.endIndex ?? 0x7fffffff),
      initialCredit: items.map(entry => entry.initialCredit ?? 0),
      readLocalShuffle: items.map(entry => Boolean(entry.readLocalShuffle)),
    }),
    timeoutMs,
  );
  if (!result.ok) throw new MismatchError(`BatchOpenStream failed: ${result.error}`);
  const inner = decodeRpcContent(result.body);
  if (inner.kind !== 'transport' || inner.messageType !== MESSAGE_TYPE.BATCH_OPEN_STREAM_RESPONSE) {
    throw new MismatchError(`BatchOpenStream expected BATCH_OPEN_STREAM_RESPONSE, got ${summarizeFrame(result.frame)}`);
  }
  return decodeProto(PbOpenStreamListResponseSchema, inner.payload).streamHandlerOpt.map(opt => ({
    ...opt,
    streamHandler: opt.streamHandler ?? null,
  }));
}

export async function fetchChunk(
  client: FrameClient,
  { streamId, chunkIndex, offset = 0, len = 0x7fffffff, usePb = false }: FetchChunkParams,
  timeoutMs = 15000,
): Promise<FetchChunkResult> {
  if (usePb) {
    const requestId = nextRequestId();
    client.write(
      encodeRpcRequestFrame(
        requestId,
        encodeTransportMessage(
          MESSAGE_TYPE.CHUNK_FETCH_REQUEST,
          encodeProto(PbChunkFetchRequestSchema, { streamChunkSlice: { streamId: BigInt(streamId), chunkIndex, offset, len } }),
        ),
      ),
    );
  } else {
    client.write(encodeChunkFetchRequestFrame({ streamId, chunkIndex, offset, len }));
  }
  const frame = await client.readFrame(timeoutMs);
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.CHUNK_FETCH_FAILURE) {
    return { ok: false, error: decodeChunkFetchFailureFrame(frame).errorString };
  }
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { ok: false, error: decodeRpcFailureFrame(frame).errorString };
  }
  if (decoded.frameType !== FRAME_TYPE.CHUNK_FETCH_SUCCESS) {
    throw new MismatchError(`ChunkFetch expected CHUNK_FETCH_SUCCESS, got ${summarizeFrame(frame)}`);
  }
  return { ok: true, chunk: decodeChunkFetchSuccessFrame(frame) };
}

export async function sendBufferStreamEnd(
  client: FrameClient,
  { streamType, streamId }: BufferStreamEndParams,
): Promise<void> {
  const requestId = nextRequestId();
  client.write(
    encodeRpcRequestFrame(
      requestId,
      encodeTransportMessage(
        MESSAGE_TYPE.BUFFER_STREAM_END,
        encodeProto(PbBufferStreamEndSchema, { streamType, streamId: BigInt(streamId) }),
      ),
    ),
  );
}

export async function sendReadAddCredit(
  client: FrameClient,
  { streamId, credit }: ReadAddCreditParams,
): Promise<void> {
  const requestId = nextRequestId();
  client.write(
    encodeRpcRequestFrame(
      requestId,
      encodeTransportMessage(MESSAGE_TYPE.READ_ADD_CREDIT, encodeProto(PbReadAddCreditSchema, { streamId: BigInt(streamId), credit })),
    ),
  );
}

export async function mapPartitionHandshake(
  client: FrameClient,
  params: MapPartitionHandshakeParams,
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    client,
    MESSAGE_TYPE.PUSH_DATA_HAND_SHAKE,
    encodeProto(PbPushDataHandShakeSchema, { bufferSize: 65536, ...params }),
    timeoutMs,
  );
  if (!res.ok) throw new MismatchError(`PushDataHandShake failed: ${res.error}`);
}

export async function mapPartitionRegionStart(
  client: FrameClient,
  params: MapPartitionRegionStartParams,
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    client,
    MESSAGE_TYPE.REGION_START,
    encodeProto(PbRegionStartSchema, params),
    timeoutMs,
  );
  if (!res.ok) throw new MismatchError(`RegionStart failed: ${res.error}`);
}

export async function mapPartitionRegionFinish(
  client: FrameClient,
  params: MapPartitionRegionFinishParams,
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    client,
    MESSAGE_TYPE.REGION_FINISH,
    encodeProto(PbRegionFinishSchema, params),
    timeoutMs,
  );
  if (!res.ok) throw new MismatchError(`RegionFinish failed: ${res.error}`);
}

export async function mapPartitionSegmentStart(
  client: FrameClient,
  params: MapPartitionSegmentStartParams,
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    client,
    MESSAGE_TYPE.SEGMENT_START,
    encodeProto(PbSegmentStartSchema, params),
    timeoutMs,
  );
  if (!res.ok) throw new MismatchError(`SegmentStart failed: ${res.error}`);
}

export async function sendNotifyRequiredSegment(
  client: FrameClient,
  params: NotifyRequiredSegmentParams,
): Promise<void> {
  const requestId = nextRequestId();
  client.write(
    encodeRpcRequestFrame(
      requestId,
      encodeTransportMessage(
        MESSAGE_TYPE.NOTIFY_REQUIRED_SEGMENT,
        encodeProto(PbNotifyRequiredSegmentSchema, { ...params, streamId: BigInt(params.streamId) }),
      ),
    ),
  );
}

export function httpRequest(
  port: number,
  options: HttpRequestOptions = {},
  timeoutMs = 15000,
): Promise<HttpResult> {
  const { method = 'GET', path = '/', body, contentType } = options;
  return new Promise((resolveHttp, rejectHttp) => {
    const headers: Record<string, string> = { connection: 'close' };
    let payload: Buffer | null = null;
    if (body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      headers['content-type'] = contentType ?? 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const req = nodeHttpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolveHttp({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(),
          headers: res.headers,
          body: text,
          json,
        });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP ${method} ${path} timed out after ${timeoutMs}ms`)));
    req.on('error', error => rejectHttp(new MismatchError(`HTTP ${method} ${path} failed: ${error.message}`)));
    req.end(payload ?? undefined);
  });
}
