import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';

export const FRAME_TYPE = Object.freeze({
  CHUNK_FETCH_REQUEST: 0,
  CHUNK_FETCH_SUCCESS: 1,
  CHUNK_FETCH_FAILURE: 2,
  RPC_REQUEST: 3,
  RPC_RESPONSE: 4,
  RPC_FAILURE: 5,
  OPEN_STREAM: 6,
  STREAM_HANDLE: 7,
  ONE_WAY_MESSAGE: 9,
  PUSH_DATA: 11,
  PUSH_MERGED_DATA: 12,
  REGION_START: 13,
  REGION_FINISH: 14,
  PUSH_DATA_HAND_SHAKE: 15,
  READ_ADD_CREDIT: 16,
  READ_DATA: 17,
  OPEN_STREAM_WITH_CREDIT: 18,
  BACKLOG_ANNOUNCEMENT: 19,
  TRANSPORTABLE_ERROR: 20,
  BUFFER_STREAM_END: 21,
  HEARTBEAT: 22,
  SEGMENT_START: 23,
  NOTIFY_REQUIRED_SEGMENT: 24,
  SUBPARTITION_READ_DATA: 25,
} as const);

export const FRAME_TYPE_NAME: Readonly<Record<number, string>> = Object.freeze(
  Object.fromEntries(Object.entries(FRAME_TYPE).map(([name, value]) => [value, name])),
);

export const STATUS_CODE = Object.freeze({
  SUCCESS: 0,
  PARTIAL_SUCCESS: 1,
  REQUEST_FAILED: 2,
  SHUFFLE_UNREGISTERED: 4,
  RESERVE_SLOTS_FAILED: 5,
  SLOT_NOT_AVAILABLE: 6,
  PARTITION_NOT_FOUND: 8,
  REPLICA_PARTITION_NOT_FOUND: 9,
  DELETE_FILES_FAILED: 10,
  MAP_ENDED: 15,
  PUSH_DATA_FAIL_NON_CRITICAL_CAUSE_PRIMARY: 17,
  PUSH_DATA_WRITE_FAIL_REPLICA: 18,
  PUSH_DATA_WRITE_FAIL_PRIMARY: 19,
  PUSH_DATA_FAIL_PARTITION_NOT_FOUND: 20,
  HARD_SPLIT: 21,
  SOFT_SPLIT: 22,
  WORKER_SHUTDOWN: 25,
  NO_AVAILABLE_WORKING_DIR: 26,
  COMMIT_FILE_EXCEPTION: 29,
  PUSH_DATA_SUCCESS_PRIMARY_CONGESTED: 30,
  PUSH_DATA_SUCCESS_REPLICA_CONGESTED: 31,
  PUSH_DATA_CREATE_CONNECTION_FAIL_REPLICA: 39,
  PUSH_DATA_CONNECTION_EXCEPTION_REPLICA: 41,
  PUSH_DATA_TIMEOUT_REPLICA: 43,
  COMMIT_FILES_MOCK_FAILURE: 49,
  OPEN_STREAM_FAILED: 51,
  NO_SPLIT: 54,
} as const);

export const STATUS_CODE_NAME: Readonly<Record<number, string>> = Object.freeze(
  Object.fromEntries(Object.entries(STATUS_CODE).map(([name, value]) => [value, name])),
);

export const STORAGE_TYPE = Object.freeze({
  MEMORY: 0,
  HDD: 1,
  SSD: 2,
  HDFS: 3,
  OSS: 4,
  S3: 5,
} as const);

export const STORAGE_MASK = Object.freeze({
  ALL: 0,
  MEMORY: 1,
  LOCAL_DISK: 2,
  HDFS: 4,
  OSS: 8,
  S3: 16,
} as const);

export const PARTITION_TYPE = Object.freeze({
  REDUCE: 0,
  MAP: 1,
  MAPGROUP: 2,
} as const);

export const SPLIT_MODE = Object.freeze({
  SOFT: 0,
  HARD: 1,
} as const);

export const RPC_ENDPOINT = Object.freeze({
  VERIFIER: 'endpoint-verifier',
  MASTER: 'MasterEndpoint',
  MASTER_INTERNAL: 'MasterInternalEndpoint',
  WORKER: 'WorkerEndpoint',
  WORKER_INTERNAL: 'WorkerInternalEndpoint',
} as const);

export type TransportSocket = Socket | TLSSocket;

export interface DecodedFrame {
  frameType: number;
  frameName: string;
  message: Buffer;
  body: Buffer;
}

export interface DecodedRpcFrame {
  requestId: bigint;
  bodyLen: number;
  body: Buffer;
}

export interface DecodedRpcFailureFrame {
  requestId: bigint;
  errorString: string;
}

export interface PushDataFrameParams {
  requestId: bigint | number;
  mode?: number;
  shuffleKey: string;
  partitionUniqueId: string;
  body: Buffer;
}

export interface DecodedPushDataFrame {
  requestId: bigint;
  mode: number;
  shuffleKey: string;
  partitionUniqueId: string;
  body: Buffer;
}

export interface PushMergedDataFrameParams {
  requestId: bigint | number;
  mode?: number;
  shuffleKey: string;
  partitionUniqueIds: string[];
  batchOffsets: number[];
  body: Buffer;
}

export interface DecodedPushMergedDataFrame {
  requestId: bigint;
  mode: number;
  shuffleKey: string;
  partitionUniqueIds: string[];
  batchOffsets: number[];
  body: Buffer;
}

export interface ChunkFetchFrameParams {
  streamId: bigint | number;
  chunkIndex: number;
  offset?: number;
  len?: number;
}

export interface DecodedChunkFetchRequestFrame {
  streamId: bigint;
  chunkIndex: number;
  offset: number;
  len: number;
}

export interface DecodedChunkFetchSuccessFrame extends DecodedChunkFetchRequestFrame {
  body: Buffer;
}

export interface DecodedChunkFetchFailureFrame extends DecodedChunkFetchRequestFrame {
  errorString: string;
}

export interface DecodedReadDataFrame {
  streamId: bigint;
  body: Buffer;
}

export interface DecodedSubPartitionReadDataFrame {
  streamId: bigint;
  subPartitionId: number;
  body: Buffer;
}

export interface DecodedBacklogAnnouncementFrame {
  streamId: bigint;
  backlog: number;
}

export interface DecodedTransportableErrorFrame {
  streamId: bigint;
  errorMessage: string;
}

export interface FrameReaderOptions {
  maxFrameBytes?: number;
  rejectInvalidFrameTypes?: boolean;
  onInvalidFrame?: (reason: string) => void;
}

const DEFAULT_MAX_FRAME_BYTES = 64 * 1024 * 1024;

export function attachFrameReader(
  socket: TransportSocket,
  onFrame: (frame: Buffer) => void,
  options: FrameReaderOptions = {},
): void {
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const rejectInvalidFrameTypes = options.rejectInvalidFrameTypes ?? false;
  let pending: Buffer = Buffer.alloc(0);

  socket.on('data', (chunk: Buffer | string) => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    pending = pending.length === 0 ? data : Buffer.concat([pending, data]);
    while (pending.length >= 9) {
      const messageSize = pending.readInt32BE(0);
      const frameType = pending[4];
      const bodySize = pending.readInt32BE(5);
      const total = 9 + messageSize + bodySize;
      if (
        messageSize < 0 ||
        bodySize < 0 ||
        total > maxFrameBytes ||
        (rejectInvalidFrameTypes && FRAME_TYPE_NAME[frameType] === undefined)
      ) {
        options.onInvalidFrame?.(
          `Invalid frame header: messageSize=${messageSize} frameType=${frameType} bodySize=${bodySize}`,
        );
        socket.destroy();
        return;
      }
      if (pending.length < total) break;
      const frame = Buffer.from(pending.subarray(0, total));
      pending = pending.subarray(total);
      onFrame(frame);
    }
  });
}

export function encodeFrame(frameType: number, messageBuf: Buffer, bodyBuf: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(9);
  header.writeInt32BE(messageBuf.length, 0);
  header[4] = frameType & 0xff;
  header.writeInt32BE(bodyBuf.length, 5);
  return Buffer.concat([header, messageBuf, bodyBuf]);
}

export function decodeFrame(frameBytes: Buffer): DecodedFrame {
  if (frameBytes.length < 9) throw new Error(`Frame shorter than 9-byte header: ${frameBytes.length}`);
  const messageSize = frameBytes.readInt32BE(0);
  const frameType = frameBytes[4];
  const bodySize = frameBytes.readInt32BE(5);
  if (messageSize < 0 || bodySize < 0 || frameBytes.length !== 9 + messageSize + bodySize) {
    throw new Error(
      `Frame size mismatch: header=(${messageSize}, type=${frameType}, ${bodySize}) actual=${frameBytes.length}`,
    );
  }
  return {
    frameType,
    frameName: FRAME_TYPE_NAME[frameType] ?? `UNKNOWN(${frameType})`,
    message: frameBytes.subarray(9, 9 + messageSize),
    body: frameBytes.subarray(9 + messageSize),
  };
}

export function encodeLengthPrefixedString(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const out = Buffer.alloc(4 + bytes.length);
  out.writeInt32BE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
}

export function decodeLengthPrefixedString(buffer: Buffer, offset: number): { value: string; next: number } {
  const length = buffer.readInt32BE(offset);
  const start = offset + 4;
  return { value: buffer.toString('utf8', start, start + length), next: start + length };
}

function encodeRpcHeader(requestId: bigint | number, bodyLength: number): Buffer {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(requestId), 0);
  msg.writeInt32BE(bodyLength, 8);
  return msg;
}

function encodeChunkHeader({ streamId, chunkIndex, offset = 0, len = 0x7fffffff }: ChunkFetchFrameParams): Buffer {
  const msg = Buffer.alloc(20);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(chunkIndex, 8);
  msg.writeInt32BE(offset, 12);
  msg.writeInt32BE(len, 16);
  return msg;
}

function decodeChunkHeader(message: Buffer): DecodedChunkFetchRequestFrame {
  return {
    streamId: message.readBigInt64BE(0),
    chunkIndex: message.readInt32BE(8),
    offset: message.readInt32BE(12),
    len: message.readInt32BE(16),
  };
}

export function encodeRpcRequestFrame(requestId: bigint | number, body: Buffer): Buffer {
  return encodeFrame(FRAME_TYPE.RPC_REQUEST, encodeRpcHeader(requestId, body.length), body);
}

export function decodeRpcRequestFrame(frameBytes: Buffer): DecodedRpcFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_REQUEST) {
    throw new Error(`Expected RPC_REQUEST, got ${decoded.frameName}`);
  }
  return {
    requestId: decoded.message.readBigInt64BE(0),
    bodyLen: decoded.message.readInt32BE(8),
    body: decoded.body,
  };
}

export function encodeRpcResponseFrame(requestId: bigint | number, body: Buffer): Buffer {
  return encodeFrame(FRAME_TYPE.RPC_RESPONSE, encodeRpcHeader(requestId, body.length), body);
}

export function decodeRpcResponseFrame(frameBytes: Buffer): DecodedRpcFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new Error(`Expected RPC_RESPONSE, got ${decoded.frameName}`);
  }
  return {
    requestId: decoded.message.readBigInt64BE(0),
    bodyLen: decoded.message.readInt32BE(8),
    body: decoded.body,
  };
}

export function encodeRpcFailureFrame(requestId: bigint | number, errorString: string): Buffer {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigInt64BE(BigInt(requestId), 0);
  return encodeFrame(FRAME_TYPE.RPC_FAILURE, Buffer.concat([idBuf, encodeLengthPrefixedString(errorString)]));
}

export function decodeRpcFailureFrame(frameBytes: Buffer): DecodedRpcFailureFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_FAILURE) {
    throw new Error(`Expected RPC_FAILURE, got ${decoded.frameName}`);
  }
  return {
    requestId: decoded.message.readBigInt64BE(0),
    errorString: decodeLengthPrefixedString(decoded.message, 8).value,
  };
}

export function encodeOneWayFrame(body: Buffer): Buffer {
  const msg = Buffer.alloc(4);
  msg.writeInt32BE(body.length, 0);
  return encodeFrame(FRAME_TYPE.ONE_WAY_MESSAGE, msg, body);
}

export function encodePushDataFrame({
  requestId,
  mode = 0,
  shuffleKey,
  partitionUniqueId,
  body,
}: PushDataFrameParams): Buffer {
  const head = Buffer.alloc(9);
  head.writeBigInt64BE(BigInt(requestId), 0);
  head[8] = mode & 0xff;
  return encodeFrame(
    FRAME_TYPE.PUSH_DATA,
    Buffer.concat([head, encodeLengthPrefixedString(shuffleKey), encodeLengthPrefixedString(partitionUniqueId)]),
    body,
  );
}

export function decodePushDataFrame(frameBytes: Buffer): DecodedPushDataFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.PUSH_DATA) {
    throw new Error(`Expected PUSH_DATA, got ${decoded.frameName}`);
  }
  const shuffle = decodeLengthPrefixedString(decoded.message, 9);
  const partition = decodeLengthPrefixedString(decoded.message, shuffle.next);
  return {
    requestId: decoded.message.readBigInt64BE(0),
    mode: decoded.message[8],
    shuffleKey: shuffle.value,
    partitionUniqueId: partition.value,
    body: decoded.body,
  };
}

export function encodePushMergedDataFrame({
  requestId,
  mode = 0,
  shuffleKey,
  partitionUniqueIds,
  batchOffsets,
  body,
}: PushMergedDataFrameParams): Buffer {
  const head = Buffer.alloc(9);
  head.writeBigInt64BE(BigInt(requestId), 0);
  head[8] = mode & 0xff;
  const countIds = Buffer.alloc(4);
  countIds.writeInt32BE(partitionUniqueIds.length, 0);
  const countOffsets = Buffer.alloc(4);
  countOffsets.writeInt32BE(batchOffsets.length, 0);
  const offsetBuf = Buffer.alloc(batchOffsets.length * 4);
  for (let i = 0; i < batchOffsets.length; i += 1) offsetBuf.writeInt32BE(batchOffsets[i], i * 4);
  return encodeFrame(
    FRAME_TYPE.PUSH_MERGED_DATA,
    Buffer.concat([
      head,
      encodeLengthPrefixedString(shuffleKey),
      countIds,
      ...partitionUniqueIds.map(encodeLengthPrefixedString),
      countOffsets,
      offsetBuf,
    ]),
    body,
  );
}

export function decodePushMergedDataFrame(frameBytes: Buffer): DecodedPushMergedDataFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.PUSH_MERGED_DATA) {
    throw new Error(`Expected PUSH_MERGED_DATA, got ${decoded.frameName}`);
  }
  const shuffle = decodeLengthPrefixedString(decoded.message, 9);
  let cursor = shuffle.next;
  const idCount = decoded.message.readInt32BE(cursor);
  cursor += 4;
  const partitionUniqueIds: string[] = [];
  for (let i = 0; i < idCount; i += 1) {
    const part = decodeLengthPrefixedString(decoded.message, cursor);
    partitionUniqueIds.push(part.value);
    cursor = part.next;
  }
  const offsetCount = decoded.message.readInt32BE(cursor);
  cursor += 4;
  const batchOffsets: number[] = [];
  for (let i = 0; i < offsetCount; i += 1) {
    batchOffsets.push(decoded.message.readInt32BE(cursor));
    cursor += 4;
  }
  return {
    requestId: decoded.message.readBigInt64BE(0),
    mode: decoded.message[8],
    shuffleKey: shuffle.value,
    partitionUniqueIds,
    batchOffsets,
    body: decoded.body,
  };
}

export function encodeChunkFetchRequestFrame(params: ChunkFetchFrameParams): Buffer {
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_REQUEST, encodeChunkHeader(params));
}

export function decodeChunkFetchRequestFrame(frameBytes: Buffer): DecodedChunkFetchRequestFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.CHUNK_FETCH_REQUEST) {
    throw new Error(`Expected CHUNK_FETCH_REQUEST, got ${decoded.frameName}`);
  }
  return decodeChunkHeader(decoded.message);
}

export function encodeChunkFetchSuccessFrame(params: ChunkFetchFrameParams, body: Buffer): Buffer {
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_SUCCESS, encodeChunkHeader(params), body);
}

export function decodeChunkFetchSuccessFrame(frameBytes: Buffer): DecodedChunkFetchSuccessFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.CHUNK_FETCH_SUCCESS) {
    throw new Error(`Expected CHUNK_FETCH_SUCCESS, got ${decoded.frameName}`);
  }
  return { ...decodeChunkHeader(decoded.message), body: decoded.body };
}

export function encodeChunkFetchFailureFrame(params: ChunkFetchFrameParams, errorString: string): Buffer {
  return encodeFrame(
    FRAME_TYPE.CHUNK_FETCH_FAILURE,
    Buffer.concat([encodeChunkHeader(params), encodeLengthPrefixedString(errorString)]),
  );
}

export function decodeChunkFetchFailureFrame(frameBytes: Buffer): DecodedChunkFetchFailureFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.CHUNK_FETCH_FAILURE) {
    throw new Error(`Expected CHUNK_FETCH_FAILURE, got ${decoded.frameName}`);
  }
  return {
    ...decodeChunkHeader(decoded.message),
    errorString: decodeLengthPrefixedString(decoded.message, 20).value,
  };
}

export function encodeReadDataFrame(streamId: bigint | number, body: Buffer): Buffer {
  const msg = Buffer.alloc(8);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  return encodeFrame(FRAME_TYPE.READ_DATA, msg, body);
}

export function decodeReadDataFrame(frameBytes: Buffer): DecodedReadDataFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.READ_DATA) {
    throw new Error(`Expected READ_DATA, got ${decoded.frameName}`);
  }
  return { streamId: decoded.message.readBigInt64BE(0), body: decoded.body };
}

export function encodeSubPartitionReadDataFrame(
  streamId: bigint | number,
  subPartitionId: number,
  body: Buffer,
): Buffer {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(subPartitionId, 8);
  return encodeFrame(FRAME_TYPE.SUBPARTITION_READ_DATA, msg, body);
}

export function decodeSubPartitionReadDataFrame(frameBytes: Buffer): DecodedSubPartitionReadDataFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.SUBPARTITION_READ_DATA) {
    throw new Error(`Expected SUBPARTITION_READ_DATA, got ${decoded.frameName}`);
  }
  return {
    streamId: decoded.message.readBigInt64BE(0),
    subPartitionId: decoded.message.readInt32BE(8),
    body: decoded.body,
  };
}

export function encodeBacklogAnnouncementFrame(streamId: bigint | number, backlog: number): Buffer {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(backlog, 8);
  return encodeFrame(FRAME_TYPE.BACKLOG_ANNOUNCEMENT, msg);
}

export function decodeBacklogAnnouncementFrame(frameBytes: Buffer): DecodedBacklogAnnouncementFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
    throw new Error(`Expected BACKLOG_ANNOUNCEMENT, got ${decoded.frameName}`);
  }
  return { streamId: decoded.message.readBigInt64BE(0), backlog: decoded.message.readInt32BE(8) };
}

export function decodeTransportableErrorFrame(frameBytes: Buffer): DecodedTransportableErrorFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.TRANSPORTABLE_ERROR) {
    throw new Error(`Expected TRANSPORTABLE_ERROR, got ${decoded.frameName}`);
  }
  const streamId = decoded.message.readBigInt64BE(0);
  const msgLen = decoded.message.readInt32BE(8);
  return {
    streamId,
    errorMessage: decoded.message.subarray(12, 12 + Math.max(0, msgLen)).toString('utf8'),
  };
}
