import {
  FRAME_TYPE,
  RPC_ENDPOINT,
  STATUS_CODE,
  STATUS_CODE_NAME,
  type DecodedChunkFetchSuccessFrame,
  decodeBacklogAnnouncementFrame,
  decodeChunkFetchFailureFrame,
  decodeChunkFetchSuccessFrame,
  decodeFrame,
  decodeReadDataFrame,
  decodeRpcFailureFrame,
  decodeRpcRequestFrame,
  decodeRpcResponseFrame,
  decodeSubPartitionReadDataFrame,
  decodeTransportableErrorFrame,
  encodeChunkFetchRequestFrame,
  encodeOneWayFrame,
  encodePushDataFrame,
  encodePushMergedDataFrame,
  encodeRpcRequestFrame,
} from '../wire/frame.ts';
import {
  type RpcSerdeVersion,
  decodeRpcContent,
  encodeJavaCheckExistence,
  encodeJavaTransportMessage,
  encodeNettyRpcRequest,
  encodeTransportMessage,
  encodeV2TransportMessage,
} from '../wire/rpc-envelope.ts';
import {
  MessageType,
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
  PbReserveSlotsResponseSchema,
  PbSegmentStartSchema,
  PbStreamHandlerSchema,
  StreamType,
  type PbCommitFilesResponse,
  type PbDestroyWorkerSlotsResponse,
  type PbPartitionLocation_Mode,
  type PbReserveSlotsResponse,
  type PbStreamHandler,
  type PbStreamHandlerOpt,
  type ReserveSlotsInput,
  decodeProto,
  encodeProto,
  encodeReserveSlots,
  summarizeFrame,
} from '../wire/transport.ts';
import {
  MismatchError,
  type OpenSessionOptions,
  RpcFailureError,
  type TransportSession,
  TransportTimeoutError,
  nextRequestId,
  openSession,
} from './session.ts';

export interface EndpointRpcOptions extends OpenSessionOptions {
  endpoint?: string;
  senderPort?: number;
  serdeVersion?: RpcSerdeVersion;
  session?: TransportSession;
}

export interface TransportReply {
  kind: 'transport';
  serdeVersion: string;
  messageType: number;
  messageTypeName: string;
  payload: Buffer;
}

export interface CommitFilesInput {
  applicationId?: string;
  shuffleId?: number;
  primaryIds?: string[];
  replicaIds?: string[];
  mapAttempts?: number[];
  epoch?: number | bigint;
  mockFailure?: boolean;
}

export interface DestroyWorkerSlotsInput {
  shuffleKey: string;
  primaryLocations?: string[];
  replicaLocations?: string[];
}

export interface PushDataInput {
  mode?: number;
  shuffleKey: string;
  partitionUniqueId: string;
  body: Buffer;
}

export interface PushMergedDataInput {
  mode?: number;
  shuffleKey: string;
  partitionUniqueIds: string[];
  batchOffsets: number[];
  body: Buffer;
}

export type PushResult =
  | { status: number; error: string }
  | {
      status: number;
      statusName: string;
      splitPartitionIndexes: number[];
      statusCodes: number[];
      rawBody?: Buffer;
    };

export type DirectTransportRpcResult =
  | { ok: false; error: string; frame: Buffer }
  | { ok: true; body: Buffer; frame: Buffer };

export interface OpenStreamInput {
  shuffleKey: string;
  fileName: string;
  startIndex?: number;
  endIndex?: number;
  initialCredit?: number;
  readLocalShuffle?: boolean;
}

export type OpenStreamResult = { ok: false; error: string } | { ok: true; handler: PbStreamHandler };

export interface BatchOpenStreamItem {
  fileName: string;
  startIndex?: number;
  endIndex?: number;
  initialCredit?: number;
  readLocalShuffle?: boolean;
}

export type BatchOpenStreamEntry = Omit<PbStreamHandlerOpt, 'streamHandler'> & {
  streamHandler: PbStreamHandler | null;
};

export interface FetchChunkInput {
  streamId: bigint | number;
  chunkIndex: number;
  offset?: number;
  len?: number;
  usePb?: boolean;
}

export type FetchChunkResult =
  | { ok: false; error: string }
  | { ok: true; chunk: DecodedChunkFetchSuccessFrame };

async function sendEndpointRpcOnSession(
  session: TransportSession,
  port: number,
  messageType: number,
  payload: Buffer,
  options: EndpointRpcOptions = {},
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
  const frame = await session.sendRpc(reqId, encodeRpcRequestFrame(reqId, body), timeoutMs);
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    const remoteError = decodeRpcFailureFrame(frame).errorString;
    throw new RpcFailureError(`Worker RPC ${endpoint} failed: ${remoteError}`, remoteError);
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`Worker RPC ${endpoint} expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  const inner = decodeRpcContent(decodeRpcResponseFrame(frame).body);
  if (inner.kind === 'rpc-failure') {
    throw new RpcFailureError(`Worker RPC ${endpoint} returned Java RpcFailure`, 'Java RpcFailure');
  }
  if (inner.kind !== 'transport') {
    throw new MismatchError(`Worker RPC ${endpoint} expected TransportMessage response, got ${inner.kind}`);
  }
  return inner;
}

export async function sendEndpointRpc(
  port: number,
  messageType: number,
  payload: Buffer,
  options: EndpointRpcOptions = {},
): Promise<TransportReply> {
  if (options.session) return sendEndpointRpcOnSession(options.session, port, messageType, payload, options);
  using session = await openSession(port, options);
  return await sendEndpointRpcOnSession(session, port, messageType, payload, options);
}

export async function sendOneWayRpc(
  port: number,
  messageType: number,
  payload: Buffer,
  options: EndpointRpcOptions = {},
): Promise<void> {
  const endpoint = options.endpoint ?? RPC_ENDPOINT.WORKER_INTERNAL;
  using session = await openSession(port, options);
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
    session.socket.write(encodeOneWayFrame(body), error => {
      if (error) rejectWrite(error);
      else resolveWrite();
    });
  });
  await new Promise<void>(resolveEnd => {
    const timer = setTimeout(resolveEnd, 200);
    session.socket.end(() => {
      clearTimeout(timer);
      resolveEnd();
    });
  });
}

export async function verifyEndpointExists(
  port: number,
  endpointName: string,
  options: OpenSessionOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 15000;
  using session = await openSession(port, options);
  const reqId = nextRequestId();
  const body = encodeNettyRpcRequest({
    senderHost: '127.0.0.1',
    senderPort: 0,
    receiverHost: '127.0.0.1',
    receiverPort: port,
    endpoint: RPC_ENDPOINT.VERIFIER,
    content: encodeJavaCheckExistence(endpointName),
  });
  const frame = await session.sendRpc(reqId, encodeRpcRequestFrame(reqId, body), timeoutMs);
  const decoded = decodeFrame(frame);
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`endpoint-verifier expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  const inner = decodeRpcContent(decodeRpcResponseFrame(frame).body);
  if (inner.kind !== 'boolean') {
    throw new MismatchError(`endpoint-verifier expected Java Boolean, got ${inner.kind}`);
  }
  return inner.value;
}

export async function reserveSlots(
  port: number,
  params: ReserveSlotsInput,
  options: EndpointRpcOptions = {},
): Promise<PbReserveSlotsResponse> {
  const reply = await sendEndpointRpc(port, MessageType.RESERVE_SLOTS, encodeReserveSlots(params), options);
  if (reply.messageType !== MessageType.RESERVE_SLOTS_RESPONSE) {
    throw new MismatchError(`Expected RESERVE_SLOTS_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbReserveSlotsResponseSchema, reply.payload);
}

export async function commitFiles(
  port: number,
  { epoch = 1, ...rest }: CommitFilesInput,
  options: EndpointRpcOptions = {},
): Promise<PbCommitFilesResponse> {
  const reply = await sendEndpointRpc(
    port,
    MessageType.COMMIT_FILES,
    encodeProto(PbCommitFilesSchema, { ...rest, epoch: BigInt(epoch) }),
    options,
  );
  if (reply.messageType !== MessageType.COMMIT_FILES_RESPONSE) {
    throw new MismatchError(`Expected COMMIT_FILES_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbCommitFilesResponseSchema, reply.payload);
}

export async function destroyWorkerSlots(
  port: number,
  { shuffleKey, primaryLocations = [], replicaLocations = [] }: DestroyWorkerSlotsInput,
  options: EndpointRpcOptions = {},
): Promise<PbDestroyWorkerSlotsResponse> {
  const reply = await sendEndpointRpc(
    port,
    MessageType.DESTROY,
    encodeProto(PbDestroyWorkerSlotsSchema, { shuffleKey, primaryLocations, replicaLocation: replicaLocations }),
    options,
  );
  if (reply.messageType !== MessageType.DESTROY_RESPONSE) {
    throw new MismatchError(`Expected DESTROY_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbDestroyWorkerSlotsResponseSchema, reply.payload);
}

function parsePushReply(frame: Buffer, label: string): PushResult {
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { status: STATUS_CODE.REQUEST_FAILED, error: decodeRpcFailureFrame(frame).errorString };
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`${label} expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  const resp = decodeRpcResponseFrame(frame);
  if (resp.body.length === 0) {
    return { status: STATUS_CODE.SUCCESS, statusName: 'SUCCESS', splitPartitionIndexes: [], statusCodes: [] };
  }
  const code = resp.body[0];
  let splitPartitionIndexes: number[] = [];
  let statusCodes: number[] = [];
  if (resp.body.length > 1) {
    const extra = decodeRpcContent(resp.body.subarray(1));
    if (extra.kind === 'transport' && extra.messageType === MessageType.PUSH_MERGED_DATA_SPLIT_PARTITION_INFO) {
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

export async function pushData(
  session: TransportSession,
  params: PushDataInput,
  timeoutMs = 15000,
): Promise<PushResult> {
  const requestId = nextRequestId();
  const frame = await session.sendRpc(requestId, encodePushDataFrame({ requestId, ...params }), timeoutMs);
  return parsePushReply(frame, 'PushData');
}

export async function pushMergedData(
  session: TransportSession,
  params: PushMergedDataInput,
  timeoutMs = 15000,
): Promise<PushResult> {
  const requestId = nextRequestId();
  const frame = await session.sendRpc(requestId, encodePushMergedDataFrame({ requestId, ...params }), timeoutMs);
  return parsePushReply(frame, 'PushMergedData');
}

export async function sendDirectTransportRpc(
  session: TransportSession,
  messageType: number,
  payload: Buffer,
  timeoutMs = 15000,
): Promise<DirectTransportRpcResult> {
  const requestId = nextRequestId();
  const frame = await session.sendRpc(
    requestId,
    encodeRpcRequestFrame(requestId, encodeTransportMessage(messageType, payload)),
    timeoutMs,
  );
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { ok: false, error: decodeRpcFailureFrame(frame).errorString, frame };
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new MismatchError(`Direct RPC expected RPC_RESPONSE, got ${summarizeFrame(frame)}`);
  }
  return { ok: true, body: decodeRpcResponseFrame(frame).body, frame };
}

export async function openStream(
  session: TransportSession,
  { endIndex = 0x7fffffff, ...rest }: OpenStreamInput,
  timeoutMs = 15000,
): Promise<OpenStreamResult> {
  const result = await sendDirectTransportRpc(
    session,
    MessageType.OPEN_STREAM,
    encodeProto(PbOpenStreamSchema, { endIndex, ...rest }),
    timeoutMs,
  );
  if (!result.ok) return { ok: false, error: result.error };
  const inner = decodeRpcContent(result.body);
  if (inner.kind !== 'transport' || inner.messageType !== MessageType.STREAM_HANDLER) {
    throw new MismatchError(`OpenStream expected STREAM_HANDLER, got ${summarizeFrame(result.frame)}`);
  }
  return { ok: true, handler: decodeProto(PbStreamHandlerSchema, inner.payload) };
}

export async function batchOpenStream(
  session: TransportSession,
  params: { shuffleKey: string; items: BatchOpenStreamItem[] },
  timeoutMs = 15000,
): Promise<BatchOpenStreamEntry[]> {
  const result = await sendDirectTransportRpc(
    session,
    MessageType.BATCH_OPEN_STREAM,
    encodeProto(PbOpenStreamListSchema, {
      shuffleKey: params.shuffleKey,
      fileName: params.items.map(entry => entry.fileName),
      startIndex: params.items.map(entry => entry.startIndex ?? 0),
      endIndex: params.items.map(entry => entry.endIndex ?? 0x7fffffff),
      initialCredit: params.items.map(entry => entry.initialCredit ?? 0),
      readLocalShuffle: params.items.map(entry => Boolean(entry.readLocalShuffle)),
    }),
    timeoutMs,
  );
  if (!result.ok) throw new RpcFailureError(`BatchOpenStream failed: ${result.error}`, result.error);
  const inner = decodeRpcContent(result.body);
  if (inner.kind !== 'transport' || inner.messageType !== MessageType.BATCH_OPEN_STREAM_RESPONSE) {
    throw new MismatchError(`BatchOpenStream expected BATCH_OPEN_STREAM_RESPONSE, got ${summarizeFrame(result.frame)}`);
  }
  return decodeProto(PbOpenStreamListResponseSchema, inner.payload).streamHandlerOpt.map(opt => ({
    ...opt,
    streamHandler: opt.streamHandler ?? null,
  }));
}

export async function fetchChunk(
  session: TransportSession,
  { streamId, chunkIndex, offset = 0, len = 0x7fffffff, usePb = false }: FetchChunkInput,
  timeoutMs = 15000,
): Promise<FetchChunkResult> {
  const sid = BigInt(streamId);
  const reqId = usePb ? nextRequestId() : undefined;
  const wireFrame = reqId !== undefined
    ? encodeRpcRequestFrame(
        reqId,
        encodeTransportMessage(
          MessageType.CHUNK_FETCH_REQUEST,
          encodeProto(PbChunkFetchRequestSchema, { streamChunkSlice: { streamId: sid, chunkIndex, offset, len } }),
        ),
      )
    : encodeChunkFetchRequestFrame({ streamId: sid, chunkIndex, offset, len });
  const frame = await session.sendChunkFetch(sid, chunkIndex, wireFrame, timeoutMs, reqId);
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

export async function readAllChunks(
  session: TransportSession,
  handler: PbStreamHandler,
  timeoutMs: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (let i = 0; i < handler.numChunks; i += 1) {
    const res = await fetchChunk(session, { streamId: handler.streamId, chunkIndex: i }, timeoutMs);
    if (!res.ok) throw new MismatchError(`ChunkFetch(${i}) failed: ${res.error}`);
    chunks.push(res.chunk.body);
  }
  sendBufferStreamEnd(session, { streamType: StreamType.ChunkStream, streamId: handler.streamId });
  return Buffer.concat(chunks);
}

export function sendBufferStreamEnd(
  session: TransportSession,
  { streamType, streamId }: { streamType: StreamType; streamId: bigint | number },
): void {
  session.write(
    encodeRpcRequestFrame(
      nextRequestId(),
      encodeTransportMessage(
        MessageType.BUFFER_STREAM_END,
        encodeProto(PbBufferStreamEndSchema, { streamType, streamId: BigInt(streamId) }),
      ),
    ),
  );
}

export function sendReadAddCredit(
  session: TransportSession,
  { streamId, credit }: { streamId: bigint | number; credit: number },
): void {
  session.write(
    encodeRpcRequestFrame(
      nextRequestId(),
      encodeTransportMessage(
        MessageType.READ_ADD_CREDIT,
        encodeProto(PbReadAddCreditSchema, { streamId: BigInt(streamId), credit }),
      ),
    ),
  );
}

export function sendNotifyRequiredSegment(
  session: TransportSession,
  params: { streamId: bigint | number; requiredSegmentId: number; subPartitionId: number },
): void {
  session.write(
    encodeRpcRequestFrame(
      nextRequestId(),
      encodeTransportMessage(
        MessageType.NOTIFY_REQUIRED_SEGMENT,
        encodeProto(PbNotifyRequiredSegmentSchema, { ...params, streamId: BigInt(params.streamId) }),
      ),
    ),
  );
}

export async function mapPartitionHandshake(
  session: TransportSession,
  params: {
    mode?: PbPartitionLocation_Mode;
    shuffleKey: string;
    partitionUniqueId: string;
    attemptId: number;
    numPartitions: number;
    bufferSize?: number;
  },
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    session,
    MessageType.PUSH_DATA_HAND_SHAKE,
    encodeProto(PbPushDataHandShakeSchema, { bufferSize: 65536, ...params }),
    timeoutMs,
  );
  if (!res.ok) throw new RpcFailureError(`PushDataHandShake failed: ${res.error}`, res.error);
}

export async function mapPartitionRegionStart(
  session: TransportSession,
  params: {
    mode?: PbPartitionLocation_Mode;
    shuffleKey: string;
    partitionUniqueId: string;
    attemptId: number;
    currentRegionIndex: number;
    isBroadcast?: boolean;
  },
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    session,
    MessageType.REGION_START,
    encodeProto(PbRegionStartSchema, params),
    timeoutMs,
  );
  if (!res.ok) throw new RpcFailureError(`RegionStart failed: ${res.error}`, res.error);
}

export async function mapPartitionRegionFinish(
  session: TransportSession,
  params: {
    mode?: PbPartitionLocation_Mode;
    shuffleKey: string;
    partitionUniqueId: string;
    attemptId: number;
  },
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    session,
    MessageType.REGION_FINISH,
    encodeProto(PbRegionFinishSchema, params),
    timeoutMs,
  );
  if (!res.ok) throw new RpcFailureError(`RegionFinish failed: ${res.error}`, res.error);
}

export async function mapPartitionSegmentStart(
  session: TransportSession,
  params: {
    mode?: PbPartitionLocation_Mode;
    shuffleKey: string;
    partitionUniqueId: string;
    attemptId: number;
    subPartitionId: number;
    segmentId: number;
  },
  timeoutMs = 15000,
): Promise<void> {
  const res = await sendDirectTransportRpc(
    session,
    MessageType.SEGMENT_START,
    encodeProto(PbSegmentStartSchema, params),
    timeoutMs,
  );
  if (!res.ok) throw new RpcFailureError(`SegmentStart failed: ${res.error}`, res.error);
}

export async function assertNoDataWhileBlocked(
  session: TransportSession,
  durationMs: number,
  reason: string,
): Promise<{ backlogSeen: number }> {
  const deadline = Date.now() + durationMs;
  let backlogSeen = 0;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    let frame: Buffer;
    try {
      frame = await session.readFrame(remaining);
    } catch (error) {
      if (error instanceof TransportTimeoutError) break;
      throw error;
    }
    const decoded = decodeFrame(frame);
    if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
      backlogSeen += decodeBacklogAnnouncementFrame(frame).backlog;
    } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
      continue;
    } else if (decoded.frameType === FRAME_TYPE.READ_DATA || decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
      throw new MismatchError(reason);
    } else {
      throw new MismatchError(`Unexpected frame while stream blocked: ${summarizeFrame(frame)}`);
    }
  }
  return { backlogSeen };
}

export function isBufferStreamEndFrame(frame: Buffer, expectedStreamId: bigint): boolean {
  const decoded = decodeFrame(frame);
  if (decoded.frameType === FRAME_TYPE.BUFFER_STREAM_END) return true;
  if (decoded.frameType === FRAME_TYPE.RPC_REQUEST) {
    const inner = decodeRpcContent(decodeRpcRequestFrame(frame).body);
    if (inner.kind === 'transport' && inner.messageType === MessageType.BUFFER_STREAM_END) {
      const endMsg = decodeProto(PbBufferStreamEndSchema, inner.payload);
      if (endMsg.streamId !== expectedStreamId) {
        throw new MismatchError(`BUFFER_STREAM_END streamId mismatch: ${endMsg.streamId} != ${expectedStreamId}`);
      }
      return true;
    }
  }
  return false;
}

export async function readSingleCreditFrame(
  session: TransportSession,
  streamId: bigint,
  timeoutMs: number,
): Promise<Buffer> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const frame = await session.readFrame(remaining);
    const decoded = decodeFrame(frame);
    if (decoded.frameType === FRAME_TYPE.READ_DATA) {
      const rd = decodeReadDataFrame(frame);
      if (rd.streamId !== streamId) {
        throw new MismatchError(`READ_DATA streamId ${rd.streamId} != ${streamId}`);
      }
      return rd.body;
    }
    if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT || decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
      continue;
    }
    if (decoded.frameType === FRAME_TYPE.TRANSPORTABLE_ERROR) {
      const err = decodeTransportableErrorFrame(frame);
      throw new MismatchError(`Credit stream received TRANSPORTABLE_ERROR (streamId=${err.streamId}): ${err.errorMessage}`);
    }
    throw new MismatchError(`Unexpected credit-stream frame while awaiting single READ_DATA: ${summarizeFrame(frame)}`);
  }
  throw new MismatchError(`Timed out after ${timeoutMs}ms waiting for single READ_DATA frame`);
}

export async function drainCreditStream(
  session: TransportSession,
  streamId: bigint,
  timeoutMs: number,
  initialGrant?: number,
): Promise<{ data: Buffer; creditsAdded: number }> {
  const received: Buffer[] = [];
  let creditsAdded = 0;
  if (initialGrant !== undefined && initialGrant > 0) {
    sendReadAddCredit(session, { streamId, credit: initialGrant });
    creditsAdded += 1;
  }
  while (true) {
    const frame = await session.readFrame(timeoutMs);
    const decoded = decodeFrame(frame);
    if (decoded.frameType === FRAME_TYPE.READ_DATA) {
      const rd = decodeReadDataFrame(frame);
      if (rd.streamId !== streamId) {
        throw new MismatchError(`READ_DATA streamId ${rd.streamId} != ${streamId}`);
      }
      received.push(rd.body);
      sendReadAddCredit(session, { streamId, credit: 1 });
      creditsAdded += 1;
    } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
      const ann = decodeBacklogAnnouncementFrame(frame);
      if (ann.backlog > 0) {
        sendReadAddCredit(session, { streamId, credit: ann.backlog });
        creditsAdded += 1;
      }
    } else if (isBufferStreamEndFrame(frame, streamId)) {
      break;
    } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
      continue;
    } else if (decoded.frameType === FRAME_TYPE.TRANSPORTABLE_ERROR) {
      const err = decodeTransportableErrorFrame(frame);
      throw new MismatchError(`Credit stream received TRANSPORTABLE_ERROR (streamId=${err.streamId}): ${err.errorMessage}`);
    } else {
      throw new MismatchError(`Unexpected credit-stream frame: ${summarizeFrame(frame)}`);
    }
  }
  sendBufferStreamEnd(session, { streamType: StreamType.CreditStream, streamId });
  return { data: Buffer.concat(received), creditsAdded };
}

export async function readSegmentBatch(
  session: TransportSession,
  streamId: bigint,
  expectedSubPartitionId: number,
  stopWhen: (combined: Buffer) => boolean,
  timeoutMs: number,
): Promise<{ data: Buffer; sawSubPartitionFrame: boolean }> {
  const received: Buffer[] = [];
  let sawSubPartitionFrame = false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let frame: Buffer;
    try {
      frame = await session.readFrame(300);
    } catch (error) {
      if (error instanceof TransportTimeoutError) {
        if (stopWhen(Buffer.concat(received))) break;
        continue;
      }
      throw error;
    }
    const decoded = decodeFrame(frame);
    if (decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
      const srd = decodeSubPartitionReadDataFrame(frame);
      if (srd.streamId !== streamId) throw new MismatchError('SUBPARTITION_READ_DATA streamId mismatch');
      if (srd.subPartitionId !== expectedSubPartitionId) {
        throw new MismatchError(`Expected subPartitionId=${expectedSubPartitionId}, got ${srd.subPartitionId}`);
      }
      sawSubPartitionFrame = true;
      received.push(srd.body);
      sendReadAddCredit(session, { streamId, credit: 1 });
    } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
      const ann = decodeBacklogAnnouncementFrame(frame);
      if (ann.backlog > 0) sendReadAddCredit(session, { streamId, credit: ann.backlog });
    } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
      continue;
    } else {
      throw new MismatchError(`Unexpected segment frame: ${summarizeFrame(frame)}`);
    }
  }
  return { data: Buffer.concat(received), sawSubPartitionFrame };
}

export async function drainSubPartitionStream(
  session: TransportSession,
  streamId: bigint,
  allowedSubPartitions: readonly number[],
  timeoutMs: number,
  onIdle?: (bySub: Map<number, Buffer[]>) => boolean,
): Promise<{ bySub: Map<number, Buffer>; sawSubPartitionFrame: boolean }> {
  const buckets = new Map<number, Buffer[]>(allowedSubPartitions.map(id => [id, []]));
  let sawSubPartitionFrame = false;
  while (true) {
    let frame: Buffer;
    try {
      frame = await session.readFrame(onIdle ? 350 : timeoutMs);
    } catch (error) {
      if (onIdle && error instanceof TransportTimeoutError && onIdle(buckets)) {
        continue;
      }
      throw error;
    }
    const decoded = decodeFrame(frame);
    if (decoded.frameType === FRAME_TYPE.SUBPARTITION_READ_DATA) {
      const srd = decodeSubPartitionReadDataFrame(frame);
      if (srd.streamId !== streamId) throw new MismatchError('SUBPARTITION_READ_DATA streamId mismatch');
      const bucket = buckets.get(srd.subPartitionId);
      if (!bucket) throw new MismatchError(`Unexpected subPartitionId=${srd.subPartitionId}`);
      sawSubPartitionFrame = true;
      bucket.push(srd.body);
      sendReadAddCredit(session, { streamId, credit: 1 });
    } else if (decoded.frameType === FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
      const ann = decodeBacklogAnnouncementFrame(frame);
      if (ann.backlog > 0) sendReadAddCredit(session, { streamId, credit: ann.backlog });
    } else if (isBufferStreamEndFrame(frame, streamId)) {
      break;
    } else if (decoded.frameType === FRAME_TYPE.RPC_RESPONSE) {
      continue;
    } else {
      throw new MismatchError(`Unexpected segment stream frame: ${summarizeFrame(frame)}`);
    }
  }
  sendBufferStreamEnd(session, { streamType: StreamType.CreditStream, streamId });
  return {
    bySub: new Map([...buckets.entries()].map(([id, parts]) => [id, Buffer.concat(parts)])),
    sawSubPartitionFrame,
  };
}
