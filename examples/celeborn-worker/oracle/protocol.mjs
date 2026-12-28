import { createHash } from 'node:crypto';
import { endianness } from 'node:os';
import { crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { decodeProtoMessage, encodeProto } from './generated/transport-messages.mjs';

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
});

export const FRAME_TYPE_NAME = Object.freeze(
  Object.fromEntries(Object.entries(FRAME_TYPE).map(([name, value]) => [value, name])),
);

export const MESSAGE_TYPE = Object.freeze({
  UNKNOWN_MESSAGE: 0,
  REGISTER_WORKER: 1,
  HEARTBEAT_FROM_WORKER: 2,
  HEARTBEAT_FROM_WORKER_RESPONSE: 3,
  REQUEST_SLOTS: 6,
  REQUEST_SLOTS_RESPONSE: 9,
  UNREGISTER_SHUFFLE: 16,
  UNREGISTER_SHUFFLE_RESPONSE: 17,
  APPLICATION_LOST: 18,
  APPLICATION_LOST_RESPONSE: 19,
  REPORT_WORKER_FAILURE: 25,
  REGISTER_WORKER_RESPONSE: 26,
  RESERVE_SLOTS: 28,
  RESERVE_SLOTS_RESPONSE: 29,
  COMMIT_FILES: 30,
  COMMIT_FILES_RESPONSE: 31,
  DESTROY: 32,
  DESTROY_RESPONSE: 33,
  REMOVE_EXPIRED_SHUFFLE: 39,
  ONE_WAY_MESSAGE_RESPONSE: 40,
  WORKER_LOST: 43,
  WORKER_LOST_RESPONSE: 44,
  OPEN_STREAM: 51,
  STREAM_HANDLER: 52,
  PUSH_DATA_HAND_SHAKE: 56,
  REGION_START: 57,
  REGION_FINISH: 58,
  BACKLOG_ANNOUNCEMENT: 59,
  BUFFER_STREAM_END: 60,
  READ_ADD_CREDIT: 61,
  STREAM_CHUNK_SLICE: 62,
  CHUNK_FETCH_REQUEST: 63,
  TRANSPORTABLE_ERROR: 64,
  SASL_REQUEST: 71,
  AUTHENTICATION_INITIATION_REQUEST: 72,
  AUTHENTICATION_INITIATION_RESPONSE: 73,
  REGISTER_APPLICATION_REQUEST: 74,
  REGISTER_APPLICATION_RESPONSE: 75,
  WORKER_EVENT_REQUEST: 76,
  WORKER_EVENT_RESPONSE: 77,
  APPLICATION_META: 78,
  APPLICATION_META_REQUEST: 79,
  BATCH_OPEN_STREAM: 80,
  BATCH_OPEN_STREAM_RESPONSE: 81,
  REPORT_WORKER_DECOMMISSION: 82,
  SEGMENT_START: 85,
  NOTIFY_REQUIRED_SEGMENT: 86,
  PUSH_MERGED_DATA_SPLIT_PARTITION_INFO: 91,
});

export const MESSAGE_TYPE_NAME = Object.freeze(
  Object.fromEntries(Object.entries(MESSAGE_TYPE).map(([name, value]) => [value, name])),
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
});

export const STATUS_CODE_NAME = Object.freeze(
  Object.fromEntries(Object.entries(STATUS_CODE).map(([name, value]) => [value, name])),
);

export const STORAGE_TYPE = Object.freeze({
  MEMORY: 0,
  HDD: 1,
  SSD: 2,
  HDFS: 3,
  OSS: 4,
  S3: 5,
});

export const STORAGE_MASK = Object.freeze({
  ALL: 0,
  MEMORY: 1,
  LOCAL_DISK: 2,
  HDFS: 4,
  OSS: 8,
  S3: 16,
});

export const PARTITION_TYPE = Object.freeze({
  REDUCE: 0,
  MAP: 1,
  MAPGROUP: 2,
});

export const SPLIT_MODE = Object.freeze({
  SOFT: 0,
  HARD: 1,
});

export const STREAM_TYPE = Object.freeze({
  CHUNK_STREAM: 0,
  CREDIT_STREAM: 1,
});

export const WORKER_EVENT_TYPE = Object.freeze({
  NONE: 0,
  IMMEDIATELY: 1,
  DECOMMISSION: 2,
  DECOMMISSION_THEN_IDLE: 3,
  GRACEFUL: 4,
  RECOMMISSION: 5,
});

export const WORKER_STATE = Object.freeze({
  NORMAL: 0,
  IDLE: 1,
  EXIT: 2,
  IN_DECOMMISSION_THEN_IDLE: 3,
  IN_DECOMMISSION: 4,
  IN_GRACEFUL: 5,
  IN_EXIT: 6,
});

export const RPC_ENDPOINT = Object.freeze({
  VERIFIER: 'endpoint-verifier',
  MASTER: 'MasterEndpoint',
  MASTER_INTERNAL: 'MasterInternalEndpoint',
  WORKER: 'WorkerEndpoint',
  WORKER_INTERNAL: 'WorkerInternalEndpoint',
});

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function toBigInt64(value) {
  if (typeof value === 'bigint') return BigInt.asIntN(64, value);
  if (value === undefined || value === null || value === '') return 0n;
  return BigInt.asIntN(64, BigInt(value));
}

function normalizeStorageInfoOut(info) {
  return {
    type: info?.type ?? 0,
    mountPoint: info?.mountPoint ?? '',
    finalResult: Boolean(info?.finalResult),
    filePath: info?.filePath ?? '',
    availableStorageTypes: info?.availableStorageTypes ?? 0,
    fileSize: toBigInt64(info?.fileSize),
    chunkOffsets: (info?.chunkOffsets ?? []).map(toBigInt64),
  };
}

function normalizePartitionLocationOut(loc) {
  return {
    mode: loc?.mode ?? 0,
    id: loc?.id ?? 0,
    epoch: loc?.epoch ?? 0,
    host: loc?.host ?? '',
    rpcPort: loc?.rpcPort ?? 0,
    pushPort: loc?.pushPort ?? 0,
    fetchPort: loc?.fetchPort ?? 0,
    replicatePort: loc?.replicatePort ?? 0,
    peer: loc?.peer ? normalizePartitionLocationOut(loc.peer) : null,
    storageInfo: loc?.storageInfo ? normalizeStorageInfoOut(loc.storageInfo) : null,
  };
}

function normalizeDiskInfoOut(disk) {
  return {
    mountPoint: disk?.mountPoint ?? '',
    usableSpace: toBigInt64(disk?.usableSpace),
    avgFlushTime: toBigInt64(disk?.avgFlushTime),
    usedSlots: toBigInt64(disk?.usedSlots),
    status: disk?.status ?? 0,
    avgFetchTime: toBigInt64(disk?.avgFetchTime),
    storageType: disk?.storageType ?? 0,
    totalSpace: toBigInt64(disk?.totalSpace),
  };
}

function normalizeWorkerInfoOut(info) {
  return {
    host: info?.host ?? '',
    rpcPort: info?.rpcPort ?? 0,
    pushPort: info?.pushPort ?? 0,
    fetchPort: info?.fetchPort ?? 0,
    replicatePort: info?.replicatePort ?? 0,
    disks: (info?.disks ?? []).map(normalizeDiskInfoOut),
    internalPort: info?.internalPort ?? 0,
    networkLocation: info?.networkLocation ?? '',
  };
}

function normalizeStreamHandlerOut(handler) {
  return {
    streamId: toBigInt64(handler?.streamId),
    numChunks: handler?.numChunks ?? 0,
    chunkOffsets: (handler?.chunkOffsets ?? []).map(toBigInt64),
    fullPath: handler?.fullPath ?? '',
  };
}

function unpackPartitionLocationsPair(pair) {
  const loc = pair?.locations;
  if (!loc) return { primaryLocations: [], replicaLocations: [] };
  const ids = loc.ids ?? [];
  const epoches = loc.epoches ?? [];
  const workerIds = loc.workerIds ?? [];
  const workerIdsSet = loc.workerIdsSet ?? [];
  const types = loc.types ?? [];
  const mountPoints = loc.mountPoints ?? [];
  const mountPointsSet = loc.mountPointsSet ?? [];
  const availableStorageTypes = loc.availableStorageTypes ?? [];
  const modes = loc.modes ?? [];
  const peerIndexes = pair.peerIndexes ?? [];
  const inputLocationSize = pair.inputLocationSize ?? 0;

  const all = ids.map((id, idx) => {
    const [host, rpc, push, fetch, replicate] = (workerIdsSet[workerIds[idx]] ?? '127.0.0.1:0:0:0:0').split(':');
    return {
      id,
      epoch: epoches[idx] ?? 0,
      mode: modes[idx] ?? 0,
      host,
      rpcPort: Number(rpc),
      pushPort: Number(push),
      fetchPort: Number(fetch),
      replicatePort: Number(replicate),
      peer: null,
      storageInfo: {
        type: types[idx] ?? STORAGE_TYPE.HDD,
        mountPoint: mountPointsSet[mountPoints[idx]] ?? '',
        availableStorageTypes: availableStorageTypes[idx] ?? STORAGE_MASK.LOCAL_DISK,
      },
    };
  });
  for (let i = 0; i < inputLocationSize && i < all.length; i += 1) {
    const pIdx = peerIndexes[i];
    if (pIdx !== undefined && pIdx !== 0x7fffffff && all[pIdx]) {
      all[i].peer = all[pIdx];
    }
  }
  const primaryLocations = [];
  const replicaLocations = [];
  for (let i = 0; i < inputLocationSize && i < all.length; i += 1) {
    if (all[i].mode === 1) replicaLocations.push(all[i]);
    else primaryLocations.push(all[i]);
  }
  return { primaryLocations, replicaLocations };
}

function encodeStorageInfoObj(info = {}) {
  return {
    type: info.type ?? 0,
    mountPoint: info.mountPoint ?? '',
    finalResult: Boolean(info.finalResult),
    filePath: info.filePath ?? '',
    availableStorageTypes: info.availableStorageTypes ?? 0,
    fileSize: info.fileSize ?? 0,
    chunkOffsets: info.chunkOffsets ?? [],
  };
}

function encodePartitionLocationObj(loc) {
  return {
    mode: loc.mode ?? 0,
    id: loc.id ?? 0,
    epoch: loc.epoch ?? 0,
    host: loc.host ?? '',
    rpcPort: loc.rpcPort ?? 0,
    pushPort: loc.pushPort ?? 0,
    fetchPort: loc.fetchPort ?? 0,
    replicatePort: loc.replicatePort ?? 0,
    ...(loc.peer ? { peer: encodePartitionLocationObj(loc.peer) } : {}),
    ...(loc.storageInfo ? { storageInfo: encodeStorageInfoObj(loc.storageInfo) } : {}),
    ...(loc.mapIdBitmap ? { mapIdBitmap: Buffer.from(loc.mapIdBitmap) } : {}),
  };
}

export function encodeFrame(frameType, messageBuf, bodyBuf = Buffer.alloc(0)) {
  const header = Buffer.alloc(9);
  header.writeInt32BE(messageBuf.length, 0);
  header[4] = frameType & 0xff;
  header.writeInt32BE(bodyBuf.length, 5);
  return Buffer.concat([header, messageBuf, bodyBuf]);
}

export function decodeFrame(frameBytes) {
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

export function encodeLengthPrefixedString(text) {
  const bytes = Buffer.from(text, 'utf8');
  const out = Buffer.alloc(4 + bytes.length);
  out.writeInt32BE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
}

export function decodeLengthPrefixedString(buffer, offset) {
  const length = buffer.readInt32BE(offset);
  const start = offset + 4;
  return { value: buffer.toString('utf8', start, start + length), next: start + length };
}

export function encodeRpcRequestFrame(requestId, body) {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(requestId), 0);
  msg.writeInt32BE(body.length, 8);
  return encodeFrame(FRAME_TYPE.RPC_REQUEST, msg, body);
}

export function decodeRpcRequestFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_REQUEST) {
    throw new Error(`Expected RPC_REQUEST, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const bodyLen = decoded.message.readInt32BE(8);
  return { requestId, bodyLen, body: decoded.body };
}

export function encodeRpcResponseFrame(requestId, body) {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(requestId), 0);
  msg.writeInt32BE(body.length, 8);
  return encodeFrame(FRAME_TYPE.RPC_RESPONSE, msg, body);
}

export function decodeRpcResponseFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new Error(`Expected RPC_RESPONSE, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const bodyLen = decoded.message.readInt32BE(8);
  return { requestId, bodyLen, body: decoded.body };
}

export function encodeRpcFailureFrame(requestId, errorString) {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigInt64BE(BigInt(requestId), 0);
  const msg = Buffer.concat([idBuf, encodeLengthPrefixedString(errorString)]);
  return encodeFrame(FRAME_TYPE.RPC_FAILURE, msg);
}

export function decodeRpcFailureFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_FAILURE) {
    throw new Error(`Expected RPC_FAILURE, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const { value: errorString } = decodeLengthPrefixedString(decoded.message, 8);
  return { requestId, errorString };
}

export function encodeOneWayFrame(body) {
  const msg = Buffer.alloc(4);
  msg.writeInt32BE(body.length, 0);
  return encodeFrame(FRAME_TYPE.ONE_WAY_MESSAGE, msg, body);
}

export function encodePushDataFrame({ requestId, mode = 0, shuffleKey, partitionUniqueId, body }) {
  const head = Buffer.alloc(9);
  head.writeBigInt64BE(BigInt(requestId), 0);
  head[8] = mode & 0xff;
  const msg = Buffer.concat([
    head,
    encodeLengthPrefixedString(shuffleKey),
    encodeLengthPrefixedString(partitionUniqueId),
  ]);
  return encodeFrame(FRAME_TYPE.PUSH_DATA, msg, body);
}

export function decodePushDataFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.PUSH_DATA) {
    throw new Error(`Expected PUSH_DATA, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const mode = decoded.message[8];
  const shuffle = decodeLengthPrefixedString(decoded.message, 9);
  const partition = decodeLengthPrefixedString(decoded.message, shuffle.next);
  return { requestId, mode, shuffleKey: shuffle.value, partitionUniqueId: partition.value, body: decoded.body };
}

export function encodePushMergedDataFrame({ requestId, mode = 0, shuffleKey, partitionUniqueIds, batchOffsets, body }) {
  const head = Buffer.alloc(9);
  head.writeBigInt64BE(BigInt(requestId), 0);
  head[8] = mode & 0xff;
  const countIds = Buffer.alloc(4);
  countIds.writeInt32BE(partitionUniqueIds.length, 0);
  const countOffsets = Buffer.alloc(4);
  countOffsets.writeInt32BE(batchOffsets.length, 0);
  const offsetBuf = Buffer.alloc(batchOffsets.length * 4);
  for (let i = 0; i < batchOffsets.length; i += 1) offsetBuf.writeInt32BE(batchOffsets[i], i * 4);
  const msg = Buffer.concat([
    head,
    encodeLengthPrefixedString(shuffleKey),
    countIds,
    ...partitionUniqueIds.map(encodeLengthPrefixedString),
    countOffsets,
    offsetBuf,
  ]);
  return encodeFrame(FRAME_TYPE.PUSH_MERGED_DATA, msg, body);
}

export function decodePushMergedDataFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.PUSH_MERGED_DATA) {
    throw new Error(`Expected PUSH_MERGED_DATA, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const mode = decoded.message[8];
  const shuffle = decodeLengthPrefixedString(decoded.message, 9);
  let cursor = shuffle.next;
  const idCount = decoded.message.readInt32BE(cursor);
  cursor += 4;
  const partitionUniqueIds = [];
  for (let i = 0; i < idCount; i += 1) {
    const part = decodeLengthPrefixedString(decoded.message, cursor);
    partitionUniqueIds.push(part.value);
    cursor = part.next;
  }
  const offsetCount = decoded.message.readInt32BE(cursor);
  cursor += 4;
  const batchOffsets = [];
  for (let i = 0; i < offsetCount; i += 1) {
    batchOffsets.push(decoded.message.readInt32BE(cursor));
    cursor += 4;
  }
  return { requestId, mode, shuffleKey: shuffle.value, partitionUniqueIds, batchOffsets, body: decoded.body };
}

export function encodeChunkFetchRequestFrame({ streamId, chunkIndex, offset = 0, len = 0x7fffffff }) {
  const msg = Buffer.alloc(20);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(chunkIndex, 8);
  msg.writeInt32BE(offset, 12);
  msg.writeInt32BE(len, 16);
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_REQUEST, msg);
}

export function decodeChunkFetchRequestFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.CHUNK_FETCH_REQUEST) {
    throw new Error(`Expected CHUNK_FETCH_REQUEST, got ${decoded.frameName}`);
  }
  return {
    streamId: decoded.message.readBigInt64BE(0),
    chunkIndex: decoded.message.readInt32BE(8),
    offset: decoded.message.readInt32BE(12),
    len: decoded.message.readInt32BE(16),
  };
}

export function encodeChunkFetchSuccessFrame({ streamId, chunkIndex, offset = 0, len = 0x7fffffff }, body) {
  const msg = Buffer.alloc(20);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(chunkIndex, 8);
  msg.writeInt32BE(offset, 12);
  msg.writeInt32BE(len, 16);
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_SUCCESS, msg, body);
}

export function encodeChunkFetchFailureFrame({ streamId, chunkIndex, offset = 0, len = 0x7fffffff }, errorString) {
  const head = Buffer.alloc(20);
  head.writeBigInt64BE(BigInt(streamId), 0);
  head.writeInt32BE(chunkIndex, 8);
  head.writeInt32BE(offset, 12);
  head.writeInt32BE(len, 16);
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_FAILURE, Buffer.concat([head, encodeLengthPrefixedString(errorString)]));
}

export function decodeChunkFetchSuccessFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.CHUNK_FETCH_SUCCESS) {
    throw new Error(`Expected CHUNK_FETCH_SUCCESS, got ${decoded.frameName}`);
  }
  return {
    streamId: decoded.message.readBigInt64BE(0),
    chunkIndex: decoded.message.readInt32BE(8),
    offset: decoded.message.readInt32BE(12),
    len: decoded.message.readInt32BE(16),
    body: decoded.body,
  };
}

export function decodeChunkFetchFailureFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.CHUNK_FETCH_FAILURE) {
    throw new Error(`Expected CHUNK_FETCH_FAILURE, got ${decoded.frameName}`);
  }
  const { value: errorString } = decodeLengthPrefixedString(decoded.message, 20);
  return {
    streamId: decoded.message.readBigInt64BE(0),
    chunkIndex: decoded.message.readInt32BE(8),
    offset: decoded.message.readInt32BE(12),
    len: decoded.message.readInt32BE(16),
    errorString,
  };
}

export function encodeReadDataFrame(streamId, body) {
  const msg = Buffer.alloc(8);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  return encodeFrame(FRAME_TYPE.READ_DATA, msg, body);
}

export function decodeReadDataFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.READ_DATA) {
    throw new Error(`Expected READ_DATA, got ${decoded.frameName}`);
  }
  return { streamId: decoded.message.readBigInt64BE(0), body: decoded.body };
}

export function encodeSubPartitionReadDataFrame(streamId, subPartitionId, body) {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(subPartitionId, 8);
  return encodeFrame(FRAME_TYPE.SUBPARTITION_READ_DATA, msg, body);
}

export function decodeSubPartitionReadDataFrame(frameBytes) {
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

export function encodeBacklogAnnouncementFrame(streamId, backlog) {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(backlog, 8);
  return encodeFrame(FRAME_TYPE.BACKLOG_ANNOUNCEMENT, msg);
}

export function decodeBacklogAnnouncementFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.BACKLOG_ANNOUNCEMENT) {
    throw new Error(`Expected BACKLOG_ANNOUNCEMENT, got ${decoded.frameName}`);
  }
  return { streamId: decoded.message.readBigInt64BE(0), backlog: decoded.message.readInt32BE(8) };
}

export function decodeTransportableErrorFrame(frameBytes) {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.TRANSPORTABLE_ERROR) {
    throw new Error(`Expected TRANSPORTABLE_ERROR, got ${decoded.frameName}`);
  }
  const streamId = decoded.message.readBigInt64BE(0);
  const msgLen = decoded.message.readInt32BE(8);
  const errorMessage = decoded.message.subarray(12, 12 + Math.max(0, msgLen)).toString('utf8');
  return { streamId, errorMessage };
}

export function encodeTransportMessage(messageType, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(8);
  header.writeInt32BE(messageType, 0);
  header.writeInt32BE(buf.length, 4);
  return Buffer.concat([header, buf]);
}

export function encodeV2TransportMessage(messageType, payload) {
  return Buffer.concat([Buffer.from([0xff]), encodeTransportMessage(messageType, payload)]);
}

export function decodeTransportMessage(buffer) {
  if (buffer.length < 8) throw new Error(`TransportMessage too short: ${buffer.length}`);
  const messageType = buffer.readInt32BE(0);
  const length = buffer.readInt32BE(4);
  if (length < 0 || buffer.length !== 8 + length) {
    throw new Error(`TransportMessage length mismatch: header=${length} actual=${buffer.length - 8}`);
  }
  return {
    messageType,
    messageTypeName: MESSAGE_TYPE_NAME[messageType] ?? `UNKNOWN(${messageType})`,
    payload: buffer.subarray(8),
  };
}

function writeJavaUtf(text) {
  const bytes = Buffer.from(text, 'utf8');
  const out = Buffer.alloc(2 + bytes.length);
  out.writeUInt16BE(bytes.length, 0);
  bytes.copy(out, 2);
  return out;
}

function readJavaUtf(buffer, offset) {
  const length = buffer.readUInt16BE(offset);
  const start = offset + 2;
  return { value: buffer.toString('utf8', start, start + length), next: start + length };
}

function writeJavaInt64(value) {
  const out = Buffer.alloc(8);
  out.writeBigInt64BE(BigInt(value), 0);
  return out;
}

function writeJavaInt32(value) {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value, 0);
  return out;
}

function writeJavaInt16(value) {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value, 0);
  return out;
}

function writeJavaString(text) {
  return Buffer.concat([Buffer.from([0x74]), writeJavaUtf(text)]);
}

const JAVA_STREAM_HEADER = Buffer.from([0xac, 0xed, 0x00, 0x05]);
const TRANSPORT_MESSAGE_SUID = -3259000920699629773n;
const BYTE_ARRAY_SUID = -5984413125824719648n;
const CHECK_EXISTENCE_SUID = 492543523453n;
const JAVA_BOOLEAN_SUID = -3665804199014368530n;

export function encodeJavaTransportMessage(messageType, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([
    JAVA_STREAM_HEADER,
    Buffer.from([0x73, 0x72]),
    writeJavaUtf('org.apache.celeborn.common.network.protocol.TransportMessage'),
    writeJavaInt64(TRANSPORT_MESSAGE_SUID),
    Buffer.from([0x02]),
    writeJavaInt16(3),
    Buffer.from([0x49]),
    writeJavaUtf('messageTypeValue'),
    Buffer.from([0x5b]),
    writeJavaUtf('payload'),
    writeJavaString('[B'),
    Buffer.from([0x4c]),
    writeJavaUtf('serdeVersion'),
    writeJavaString('Lorg/apache/celeborn/common/network/protocol/SerdeVersion;'),
    Buffer.from([0x78, 0x70]),
    writeJavaInt32(messageType),
    Buffer.from([0x75, 0x72]),
    writeJavaUtf('[B'),
    writeJavaInt64(BYTE_ARRAY_SUID),
    Buffer.from([0x02]),
    writeJavaInt16(0),
    Buffer.from([0x78, 0x70]),
    writeJavaInt32(data.length),
    data,
    Buffer.from([0x7e, 0x72]),
    writeJavaUtf('org.apache.celeborn.common.network.protocol.SerdeVersion'),
    writeJavaInt64(0n),
    Buffer.from([0x12]),
    writeJavaInt16(0),
    Buffer.from([0x78, 0x72]),
    writeJavaUtf('java.lang.Enum'),
    writeJavaInt64(0n),
    Buffer.from([0x12]),
    writeJavaInt16(0),
    Buffer.from([0x78, 0x70]),
    writeJavaString('V1'),
  ]);
}

export function encodeJavaCheckExistence(endpointName) {
  return Buffer.concat([
    JAVA_STREAM_HEADER,
    Buffer.from([0x73, 0x72]),
    writeJavaUtf('org.apache.celeborn.common.rpc.netty.RpcEndpointVerifier$CheckExistence'),
    writeJavaInt64(CHECK_EXISTENCE_SUID),
    Buffer.from([0x02]),
    writeJavaInt16(1),
    Buffer.from([0x4c]),
    writeJavaUtf('name'),
    writeJavaString('Ljava/lang/String;'),
    Buffer.from([0x78, 0x70]),
    writeJavaString(endpointName),
  ]);
}

export function encodeJavaBoolean(value) {
  return Buffer.concat([
    JAVA_STREAM_HEADER,
    Buffer.from([0x73, 0x72]),
    writeJavaUtf('java.lang.Boolean'),
    writeJavaInt64(JAVA_BOOLEAN_SUID),
    Buffer.from([0x02]),
    writeJavaInt16(1),
    Buffer.from([0x5a]),
    writeJavaUtf('value'),
    Buffer.from([0x78, 0x70]),
    Buffer.from([value ? 1 : 0]),
  ]);
}

class JavaReader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
    this.handles = [];
  }

  readU8() {
    if (this.offset >= this.buffer.length) throw new Error('Unexpected EOF in Java stream');
    const value = this.buffer[this.offset];
    this.offset += 1;
    return value;
  }

  readU16() {
    if (this.offset + 2 > this.buffer.length) throw new Error('Unexpected EOF reading u16');
    const value = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  readI32() {
    if (this.offset + 4 > this.buffer.length) throw new Error('Unexpected EOF reading i32');
    const value = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  readI64() {
    if (this.offset + 8 > this.buffer.length) throw new Error('Unexpected EOF reading i64');
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  readBytes(length) {
    if (this.offset + length > this.buffer.length) throw new Error('Unexpected EOF reading bytes');
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readUtf() {
    const length = this.readU16();
    return this.readBytes(length).toString('utf8');
  }

  addHandle(value) {
    this.handles.push(value);
    return value;
  }

  readClassDesc() {
    const tc = this.readU8();
    if (tc === 0x70) return null;
    if (tc === 0x71) {
      const handle = this.readI32() - 0x7e0000;
      return this.handles[handle];
    }
    if (tc !== 0x72) throw new Error(`Unsupported Java classDesc tc=0x${tc.toString(16)}`);
    const name = this.readUtf();
    const suid = this.readI64();
    const flags = this.readU8();
    const fieldCount = this.readU16();
    const desc = { name, suid, flags, fields: [], superDesc: null };
    this.addHandle(desc);
    for (let i = 0; i < fieldCount; i += 1) {
      const typeCode = String.fromCharCode(this.readU8());
      const fieldName = this.readUtf();
      let className = null;
      if (typeCode === 'L' || typeCode === '[') className = this.readObject();
      desc.fields.push({ typeCode, fieldName, className });
    }
    while (true) {
      const annotation = this.readU8();
      if (annotation === 0x78) break;
      if (annotation === 0x77) this.readBytes(this.readU8());
      else if (annotation === 0x7a) this.readBytes(this.readI32());
      else {
        this.offset -= 1;
        this.readObject();
      }
    }
    desc.superDesc = this.readClassDesc();
    return desc;
  }

  readFieldValue(field) {
    switch (field.typeCode) {
      case 'B': return this.readU8();
      case 'Z': return this.readU8() !== 0;
      case 'C':
      case 'S': return this.readU16();
      case 'I':
      case 'F': return this.readI32();
      case 'J':
      case 'D': return this.readI64();
      case 'L':
      case '[': return this.readObject();
      default: throw new Error(`Unsupported Java field type ${field.typeCode}`);
    }
  }

  readObject() {
    const tc = this.readU8();
    if (tc === 0x70) return null;
    if (tc === 0x71) {
      const handle = this.readI32() - 0x7e0000;
      return this.handles[handle];
    }
    if (tc === 0x74) return this.addHandle(this.readUtf());
    if (tc === 0x7c) {
      const length = Number(this.readI64());
      return this.addHandle(this.readBytes(length).toString('utf8'));
    }
    if (tc === 0x7e) {
      const desc = this.readClassDesc();
      const entry = { kind: 'enum', className: desc.name, value: null };
      this.addHandle(entry);
      entry.value = this.readObject();
      return entry;
    }
    if (tc === 0x75) {
      const desc = this.readClassDesc();
      const length = this.readI32();
      if (desc.name === '[B') return this.addHandle(Buffer.from(this.readBytes(length)));
      const items = [];
      this.addHandle(items);
      for (let i = 0; i < length; i += 1) {
        if (desc.name === '[I') items.push(this.readI32());
        else if (desc.name === '[J') items.push(this.readI64());
        else items.push(this.readObject());
      }
      return items;
    }
    if (tc === 0x73) {
      const desc = this.readClassDesc();
      const hierarchy = [];
      for (let current = desc; current; current = current.superDesc) hierarchy.unshift(current);
      const instance = { kind: 'object', className: desc.name, fields: {} };
      this.addHandle(instance);
      for (const layer of hierarchy) {
        for (const field of layer.fields) {
          instance.fields[field.fieldName] = this.readFieldValue(field);
        }
        if ((layer.flags & 0x01) !== 0) {
          while (true) {
            const next = this.readU8();
            if (next === 0x78) break;
            if (next === 0x77) this.readBytes(this.readU8());
            else if (next === 0x7a) this.readBytes(this.readI32());
            else {
              this.offset -= 1;
              this.readObject();
            }
          }
        }
      }
      return instance;
    }
    throw new Error(`Unsupported Java serialization token 0x${tc.toString(16)} at offset ${this.offset - 1}`);
  }
}

export function decodeJavaObject(buffer) {
  if (buffer.length < 4 || buffer.readUInt32BE(0) !== 0xaced0005) {
    throw new Error('Missing Java ObjectOutputStream magic header 0xaced0005');
  }
  const reader = new JavaReader(buffer);
  reader.offset = 4;
  return reader.readObject();
}

export function decodeRpcContent(buffer) {
  if (buffer.length === 0) return { kind: 'empty' };
  if (buffer[0] === 0xff) {
    const tm = decodeTransportMessage(buffer.subarray(1));
    return { kind: 'transport', serdeVersion: 'V2', ...tm };
  }
  if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0xaced0005) {
    const obj = decodeJavaObject(buffer);
    if (obj?.kind === 'object' && obj.className === 'org.apache.celeborn.common.network.protocol.TransportMessage') {
      const messageType = obj.fields.messageTypeValue;
      const payload = Buffer.isBuffer(obj.fields.payload) ? obj.fields.payload : Buffer.alloc(0);
      return {
        kind: 'transport',
        serdeVersion: obj.fields.serdeVersion?.value ?? 'V1',
        messageType,
        messageTypeName: MESSAGE_TYPE_NAME[messageType] ?? `UNKNOWN(${messageType})`,
        payload,
      };
    }
    if (obj?.kind === 'object' && obj.className.endsWith('RpcEndpointVerifier$CheckExistence')) {
      return { kind: 'check-existence', name: obj.fields.name };
    }
    if (obj?.kind === 'object' && obj.className === 'java.lang.Boolean') {
      return { kind: 'boolean', value: Boolean(obj.fields.value) };
    }
    if (obj?.kind === 'object' && obj.className.endsWith('RpcFailure')) {
      return { kind: 'rpc-failure', cause: obj.fields.e };
    }
    return { kind: 'java-object', object: obj };
  }
  const tm = decodeTransportMessage(buffer);
  return { kind: 'transport', serdeVersion: 'RAW', ...tm };
}

export function encodeNettyRpcRequest({ senderHost = '127.0.0.1', senderPort = null, receiverHost = '127.0.0.1', receiverPort, endpoint, content }) {
  const parts = [];
  if (senderPort === null || senderPort === undefined) {
    parts.push(Buffer.from([0]));
  } else {
    parts.push(Buffer.from([1]), writeJavaUtf(senderHost), writeJavaInt32(senderPort));
  }
  if (receiverPort === null || receiverPort === undefined) {
    parts.push(Buffer.from([0]));
  } else {
    parts.push(Buffer.from([1]), writeJavaUtf(receiverHost), writeJavaInt32(receiverPort));
  }
  parts.push(writeJavaUtf(endpoint), content);
  return Buffer.concat(parts);
}

export function decodeNettyRpcRequest(body) {
  let offset = 0;
  let senderHost = null;
  let senderPort = null;
  if (body[offset] === 1) {
    offset += 1;
    const host = readJavaUtf(body, offset);
    senderHost = host.value;
    senderPort = body.readInt32BE(host.next);
    offset = host.next + 4;
  } else {
    offset += 1;
  }
  let receiverHost = null;
  let receiverPort = null;
  if (body[offset] === 1) {
    offset += 1;
    const host = readJavaUtf(body, offset);
    receiverHost = host.value;
    receiverPort = body.readInt32BE(host.next);
    offset = host.next + 4;
  } else {
    offset += 1;
  }
  const endpoint = readJavaUtf(body, offset);
  const contentBytes = body.subarray(endpoint.next);
  return {
    senderHost,
    senderPort,
    receiverHost,
    receiverPort,
    endpoint: endpoint.value,
    contentBytes,
    content: decodeRpcContent(contentBytes),
  };
}

export function encodePbStorageInfo(info = {}) {
  return encodeProto('PbStorageInfo', encodeStorageInfoObj(info));
}

export function decodePbStorageInfo(bytes) {
  return normalizeStorageInfoOut(decodeProtoMessage('PbStorageInfo', bytes));
}

export function encodePbPartitionLocation(loc) {
  return encodeProto('PbPartitionLocation', encodePartitionLocationObj(loc));
}

export function decodePbPartitionLocation(bytes) {
  return normalizePartitionLocationOut(decodeProtoMessage('PbPartitionLocation', bytes));
}

export function encodePbUserIdentifier(tenantId = 'default', name = 'oracle') {
  return encodeProto('PbUserIdentifier', { tenantId, name });
}

export function decodePbDiskInfo(bytes) {
  return normalizeDiskInfoOut(decodeProtoMessage('PbDiskInfo', bytes));
}

export function encodePbRegisterWorker({ host, rpcPort, pushPort, fetchPort, replicatePort, internalPort = 0, disks = [], requestId = '' }) {
  return encodeProto('PbRegisterWorker', {
    host,
    rpcPort,
    pushPort,
    fetchPort,
    replicatePort,
    disks: disks.map(d => ({
      mountPoint: d.mountPoint ?? d.path ?? '',
      usableSpace: d.usableSpace ?? 1024 * 1024 * 1024,
      storageType: d.storageType ?? (d.diskType === 'SSD' ? 2 : 1),
    })),
    requestId: requestId || `reg-${Date.now()}`,
    ...(internalPort ? { internalPort } : {}),
  });
}

export function decodePbRegisterWorker(bytes) {
  const msg = decodeProtoMessage('PbRegisterWorker', bytes);
  return {
    host: msg.host ?? '',
    rpcPort: msg.rpcPort ?? 0,
    pushPort: msg.pushPort ?? 0,
    fetchPort: msg.fetchPort ?? 0,
    replicatePort: msg.replicatePort ?? 0,
    disks: (msg.disks ?? []).map(normalizeDiskInfoOut),
    requestId: msg.requestId ?? '',
    internalPort: msg.internalPort ?? 0,
    networkLocation: msg.networkLocation ?? '',
  };
}

export function encodePbRegisterWorkerResponse(success, message = '') {
  return encodeProto('PbRegisterWorkerResponse', { success: Boolean(success), message });
}

export function encodePbHeartbeatFromWorker({
  host,
  rpcPort,
  pushPort,
  fetchPort,
  replicatePort,
  disks = [],
  activeShuffleKeys = [],
  requestId = '',
  highWorkload = false,
  workerStateCode = WORKER_STATE.NORMAL,
}) {
  return encodeProto('PbHeartbeatFromWorker', {
    host,
    rpcPort,
    pushPort,
    fetchPort,
    replicatePort,
    disks: disks.map(d => ({
      mountPoint: d.mountPoint ?? d.path ?? '',
      usableSpace: d.usableSpace ?? 1024 * 1024 * 1024,
      storageType: d.storageType ?? (d.diskType === 'SSD' ? 2 : 1),
    })),
    activeShuffleKeys,
    requestId: requestId || `hb-${Date.now()}`,
    highWorkload: Boolean(highWorkload),
    workerStatus: { state: workerStateCode, stateStartTime: Date.now() },
  });
}

export function decodePbHeartbeatFromWorker(bytes) {
  const msg = decodeProtoMessage('PbHeartbeatFromWorker', bytes);
  return {
    host: msg.host ?? '',
    rpcPort: msg.rpcPort ?? 0,
    pushPort: msg.pushPort ?? 0,
    fetchPort: msg.fetchPort ?? 0,
    replicatePort: msg.replicatePort ?? 0,
    disks: (msg.disks ?? []).map(normalizeDiskInfoOut),
    activeShuffleKeys: msg.activeShuffleKeys ?? [],
    requestId: msg.requestId ?? '',
    highWorkload: Boolean(msg.highWorkload),
    workerStatus: msg.workerStatus
      ? { state: msg.workerStatus.state ?? 0, stateStartTime: toBigInt64(msg.workerStatus.stateStartTime) }
      : null,
  };
}

export function encodePbHeartbeatFromWorkerResponse({ expiredShuffleKeys = [], registered = true, workerEventType = 0 }) {
  return encodeProto('PbHeartbeatFromWorkerResponse', {
    expiredShuffleKeys,
    registered: Boolean(registered),
    workerEventType,
  });
}

export function decodePbHeartbeatFromWorkerResponse(bytes) {
  const msg = decodeProtoMessage('PbHeartbeatFromWorkerResponse', bytes);
  return {
    expiredShuffleKeys: msg.expiredShuffleKeys ?? [],
    registered: Boolean(msg.registered),
    workerEventType: msg.workerEventType ?? 0,
  };
}

export function decodePbWorkerInfo(bytes) {
  return normalizeWorkerInfoOut(decodeProtoMessage('PbWorkerInfo', bytes));
}

export function encodePbReportWorkerDecommission({ workers = [], requestId = '' }) {
  return encodeProto('PbReportWorkerDecommission', {
    workers: workers.map(w => ({
      host: w.host,
      rpcPort: w.rpcPort,
      pushPort: w.pushPort,
      fetchPort: w.fetchPort,
      replicatePort: w.replicatePort,
      internalPort: w.internalPort ?? 0,
    })),
    requestId: requestId || `decomm-${Date.now()}`,
  });
}

export function decodePbReportWorkerDecommission(bytes) {
  const msg = decodeProtoMessage('PbReportWorkerDecommission', bytes);
  return {
    workers: (msg.workers ?? []).map(normalizeWorkerInfoOut),
    requestId: msg.requestId ?? '',
  };
}

export function encodePbReportWorkerUnavailable({ unavailable = [], requestId = '' }) {
  return encodeProto('PbReportWorkerUnavailable', {
    unavailable: unavailable.map(w => ({
      host: w.host,
      rpcPort: w.rpcPort,
      pushPort: w.pushPort,
      fetchPort: w.fetchPort,
      replicatePort: w.replicatePort,
      internalPort: w.internalPort ?? 0,
    })),
    requestId: requestId || `unavail-${Date.now()}`,
  });
}

export function decodePbReportWorkerUnavailable(bytes) {
  const msg = decodeProtoMessage('PbReportWorkerUnavailable', bytes);
  return {
    unavailable: (msg.unavailable ?? []).map(normalizeWorkerInfoOut),
    requestId: msg.requestId ?? '',
  };
}

export function encodePbWorkerLost({ host, rpcPort, pushPort, fetchPort, replicatePort, requestId = '' }) {
  return encodeProto('PbWorkerLost', {
    host,
    rpcPort,
    pushPort,
    fetchPort,
    replicatePort,
    requestId: requestId || `lost-${Date.now()}`,
  });
}

export function decodePbWorkerLost(bytes) {
  const msg = decodeProtoMessage('PbWorkerLost', bytes);
  return {
    host: msg.host ?? '',
    rpcPort: msg.rpcPort ?? 0,
    pushPort: msg.pushPort ?? 0,
    fetchPort: msg.fetchPort ?? 0,
    replicatePort: msg.replicatePort ?? 0,
    requestId: msg.requestId ?? '',
  };
}

export function encodePbWorkerLostResponse(success = true) {
  return encodeProto('PbWorkerLostResponse', { success: Boolean(success) });
}

function buildPackedPartitionLocationsPairObj(inputLocations) {
  const peers = inputLocations.map(loc => loc.peer).filter(Boolean);
  const all = [...inputLocations, ...peers];
  const workerIdsSet = [];
  const workerIdIndex = new Map();
  const mountPointsSet = [];
  const mountPointIndex = new Map();
  for (const loc of all) {
    const wid = `${loc.host}:${loc.rpcPort}:${loc.pushPort}:${loc.fetchPort}:${loc.replicatePort}`;
    if (!workerIdIndex.has(wid)) {
      workerIdIndex.set(wid, workerIdsSet.length);
      workerIdsSet.push(wid);
    }
    const mp = loc.storageInfo?.mountPoint ?? '';
    if (!mountPointIndex.has(mp)) {
      mountPointIndex.set(mp, mountPointsSet.length);
      mountPointsSet.push(mp);
    }
  }
  const locations = {
    ids: [],
    epoches: [],
    workerIds: [],
    workerIdsSet,
    mapIdBitMap: [],
    types: [],
    mountPoints: [],
    mountPointsSet,
    finalResult: [],
    filePaths: [],
    availableStorageTypes: [],
    modes: [],
    fileSizes: [],
    chunksOffsets: [],
  };
  const peerIndexes = [];
  for (const loc of all) {
    const wid = `${loc.host}:${loc.rpcPort}:${loc.pushPort}:${loc.fetchPort}:${loc.replicatePort}`;
    const mp = loc.storageInfo?.mountPoint ?? '';
    const si = loc.storageInfo ?? {};
    locations.ids.push(loc.id ?? 0);
    locations.epoches.push(loc.epoch ?? 0);
    locations.workerIds.push(workerIdIndex.get(wid));
    locations.mapIdBitMap.push(loc.mapIdBitmap ? Buffer.from(loc.mapIdBitmap) : Buffer.alloc(0));
    locations.types.push(si.type ?? STORAGE_TYPE.HDD);
    locations.mountPoints.push(mountPointIndex.get(mp));
    locations.finalResult.push(Boolean(si.finalResult));
    locations.filePaths.push(si.filePath ?? '');
    locations.availableStorageTypes.push(si.availableStorageTypes ?? STORAGE_MASK.LOCAL_DISK);
    locations.modes.push(loc.mode ?? 0);
    locations.fileSizes.push(si.fileSize ?? 0);
    locations.chunksOffsets.push({ chunkOffset: si.chunkOffsets ?? [] });
    const peerIdx = loc.peer ? all.indexOf(loc.peer) : 0x7fffffff;
    peerIndexes.push(peerIdx >= 0 ? peerIdx : 0x7fffffff);
  }
  return { locations, peerIndexes, inputLocationSize: inputLocations.length };
}

export function encodePbPackedPartitionLocationsPair(inputLocations) {
  return encodeProto('PbPackedPartitionLocationsPair', buildPackedPartitionLocationsPairObj(inputLocations));
}

export function decodePbPackedPartitionLocationsPair(bytes) {
  return unpackPartitionLocationsPair(decodeProtoMessage('PbPackedPartitionLocationsPair', bytes));
}

export function encodePbReserveSlots({
  applicationId,
  shuffleId,
  primaryLocations = [],
  replicaLocations = [],
  packedLocations = null,
  splitThreshold = 1024 * 1024 * 1024,
  splitMode = SPLIT_MODE.HARD,
  partitionType = PARTITION_TYPE.REDUCE,
  rangeReadFilter = false,
  pushDataTimeout = 30000,
  partitionSplitEnabled = true,
  availableStorageTypes = STORAGE_MASK.LOCAL_DISK,
  isSegmentGranularityVisible = false,
}) {
  return encodeProto('PbReserveSlots', {
    applicationId,
    shuffleId,
    primaryLocations: primaryLocations.map(encodePartitionLocationObj),
    replicaLocations: replicaLocations.map(encodePartitionLocationObj),
    splitThreshold,
    splitMode,
    partitionType,
    rangeReadFilter: Boolean(rangeReadFilter),
    userIdentifier: { tenantId: 'default', name: 'oracle' },
    pushDataTimeout,
    partitionSplitEnabled: Boolean(partitionSplitEnabled),
    availableStorageTypes,
    ...(packedLocations ? { partitionLocationsPair: buildPackedPartitionLocationsPairObj(packedLocations) } : {}),
    isSegmentGranularityVisible: Boolean(isSegmentGranularityVisible),
  });
}

export function decodePbReserveSlots(bytes) {
  const msg = decodeProtoMessage('PbReserveSlots', bytes);
  let primaryLocations = (msg.primaryLocations ?? []).map(normalizePartitionLocationOut);
  let replicaLocations = (msg.replicaLocations ?? []).map(normalizePartitionLocationOut);
  if (msg.partitionLocationsPair && primaryLocations.length === 0 && replicaLocations.length === 0) {
    const unpacked = unpackPartitionLocationsPair(msg.partitionLocationsPair);
    primaryLocations = unpacked.primaryLocations;
    replicaLocations = unpacked.replicaLocations;
  }
  return {
    applicationId: msg.applicationId ?? '',
    shuffleId: msg.shuffleId ?? 0,
    primaryLocations,
    replicaLocations,
    splitThreshold: toBigInt64(msg.splitThreshold),
    splitMode: msg.splitMode ?? 0,
    partitionType: msg.partitionType ?? 0,
    rangeReadFilter: Boolean(msg.rangeReadFilter),
    partitionSplitEnabled: Boolean(msg.partitionSplitEnabled),
    availableStorageTypes: msg.availableStorageTypes ?? 0,
    isSegmentGranularityVisible: Boolean(msg.isSegmentGranularityVisible),
  };
}

export function encodePbReserveSlotsResponse(status, reason = '') {
  return encodeProto('PbReserveSlotsResponse', { status, reason });
}

export function decodePbReserveSlotsResponse(bytes) {
  const msg = decodeProtoMessage('PbReserveSlotsResponse', bytes);
  return { status: msg.status ?? 0, reason: msg.reason ?? '' };
}

export function encodePbCommitFiles({ applicationId, shuffleId, primaryIds = [], replicaIds = [], mapAttempts = [], epoch = 1 }) {
  return encodeProto('PbCommitFiles', {
    applicationId,
    shuffleId,
    primaryIds,
    replicaIds,
    mapAttempts,
    epoch,
  });
}

export function decodePbCommitFiles(bytes) {
  const msg = decodeProtoMessage('PbCommitFiles', bytes);
  return {
    applicationId: msg.applicationId ?? '',
    shuffleId: msg.shuffleId ?? 0,
    primaryIds: msg.primaryIds ?? [],
    replicaIds: msg.replicaIds ?? [],
    mapAttempts: msg.mapAttempts ?? [],
    epoch: toBigInt64(msg.epoch),
  };
}

export function encodePbCommitFilesResponse({
  status = 0,
  committedPrimaryIds = [],
  committedReplicaIds = [],
  failedPrimaryIds = [],
  failedReplicaIds = [],
  committedPrimaryStorageInfos = {},
  committedReplicaStorageInfos = {},
  mapIdBitmap = {},
  totalWritten = 0,
  fileCount = 0,
}) {
  return encodeProto('PbCommitFilesResponse', {
    status,
    committedPrimaryIds,
    committedReplicaIds,
    failedPrimaryIds,
    failedReplicaIds,
    committedPrimaryStorageInfos: Object.fromEntries(
      Object.entries(committedPrimaryStorageInfos).map(([k, v]) => [k, encodeStorageInfoObj(v)]),
    ),
    committedReplicaStorageInfos: Object.fromEntries(
      Object.entries(committedReplicaStorageInfos).map(([k, v]) => [k, encodeStorageInfoObj(v)]),
    ),
    mapIdBitmap: Object.fromEntries(Object.entries(mapIdBitmap).map(([k, v]) => [k, Buffer.from(v)])),
    totalWritten,
    fileCount,
  });
}

export function decodePbCommitFilesResponse(bytes) {
  const msg = decodeProtoMessage('PbCommitFilesResponse', bytes);
  return {
    status: msg.status ?? 0,
    committedPrimaryIds: msg.committedPrimaryIds ?? [],
    committedReplicaIds: msg.committedReplicaIds ?? [],
    failedPrimaryIds: msg.failedPrimaryIds ?? [],
    failedReplicaIds: msg.failedReplicaIds ?? [],
    committedPrimaryStorageInfos: Object.fromEntries(
      Object.entries(msg.committedPrimaryStorageInfos ?? {}).map(([k, v]) => [k, normalizeStorageInfoOut(v)]),
    ),
    committedReplicaStorageInfos: Object.fromEntries(
      Object.entries(msg.committedReplicaStorageInfos ?? {}).map(([k, v]) => [k, normalizeStorageInfoOut(v)]),
    ),
    mapIdBitmap: Object.fromEntries(Object.entries(msg.mapIdBitmap ?? {}).map(([k, v]) => [k, Buffer.from(v)])),
    totalWritten: toBigInt64(msg.totalWritten),
    fileCount: msg.fileCount ?? 0,
  };
}

export function encodePbDestroyWorkerSlots({ shuffleKey, primaryLocations = [], replicaLocations = [] }) {
  return encodeProto('PbDestroyWorkerSlots', {
    shuffleKey,
    primaryLocations,
    replicaLocation: replicaLocations,
  });
}

export function decodePbDestroyWorkerSlots(bytes) {
  const msg = decodeProtoMessage('PbDestroyWorkerSlots', bytes);
  return {
    shuffleKey: msg.shuffleKey ?? '',
    primaryLocations: msg.primaryLocations ?? [],
    replicaLocations: msg.replicaLocation ?? [],
  };
}

export function encodePbDestroyWorkerSlotsResponse({ status = 0, failedPrimaries = [], failedReplicas = [] }) {
  return encodeProto('PbDestroyWorkerSlotsResponse', { status, failedPrimaries, failedReplicas });
}

export function decodePbDestroyWorkerSlotsResponse(bytes) {
  const msg = decodeProtoMessage('PbDestroyWorkerSlotsResponse', bytes);
  return {
    status: msg.status ?? 0,
    failedPrimaries: msg.failedPrimaries ?? [],
    failedReplicas: msg.failedReplicas ?? [],
  };
}

export function encodePbOpenStream({ shuffleKey, fileName, startIndex = 0, endIndex = 0x7fffffff, initialCredit = 0, readLocalShuffle = false }) {
  return encodeProto('PbOpenStream', {
    shuffleKey,
    fileName,
    startIndex,
    endIndex,
    initialCredit,
    readLocalShuffle: Boolean(readLocalShuffle),
  });
}

export function decodePbOpenStream(bytes) {
  const msg = decodeProtoMessage('PbOpenStream', bytes);
  return {
    shuffleKey: msg.shuffleKey ?? '',
    fileName: msg.fileName ?? '',
    startIndex: msg.startIndex ?? 0,
    endIndex: msg.endIndex ?? 0,
    initialCredit: msg.initialCredit ?? 0,
    readLocalShuffle: Boolean(msg.readLocalShuffle),
  };
}

export function encodePbOpenStreamList({ shuffleKey, items }) {
  return encodeProto('PbOpenStreamList', {
    shuffleKey,
    fileName: items.map(entry => entry.fileName),
    startIndex: items.map(entry => entry.startIndex ?? 0),
    endIndex: items.map(entry => entry.endIndex ?? 0x7fffffff),
    initialCredit: items.map(entry => entry.initialCredit ?? 0),
    readLocalShuffle: items.map(entry => Boolean(entry.readLocalShuffle)),
  });
}

export function decodePbOpenStreamList(bytes) {
  const msg = decodeProtoMessage('PbOpenStreamList', bytes);
  return {
    shuffleKey: msg.shuffleKey ?? '',
    fileName: msg.fileName ?? [],
    startIndex: msg.startIndex ?? [],
    endIndex: msg.endIndex ?? [],
    initialCredit: msg.initialCredit ?? [],
    readLocalShuffle: (msg.readLocalShuffle ?? []).map(Boolean),
  };
}

export function encodePbStreamHandler({ streamId, numChunks = 0, chunkOffsets = [], fullPath = '' }) {
  return encodeProto('PbStreamHandler', { streamId, numChunks, chunkOffsets, fullPath });
}

export function decodePbStreamHandler(bytes) {
  return normalizeStreamHandlerOut(decodeProtoMessage('PbStreamHandler', bytes));
}

export function encodePbOpenStreamListResponse(streamHandlerOpt) {
  return encodeProto('PbOpenStreamListResponse', { streamHandlerOpt });
}

export function decodePbOpenStreamListResponse(bytes) {
  const msg = decodeProtoMessage('PbOpenStreamListResponse', bytes);
  return (msg.streamHandlerOpt ?? []).map(opt => ({
    status: opt.status ?? 0,
    streamHandler: opt.streamHandler ? normalizeStreamHandlerOut(opt.streamHandler) : null,
    errorMsg: opt.errorMsg ?? '',
  }));
}

export function encodePbChunkFetchRequest({ streamId, chunkIndex, offset = 0, len = 0x7fffffff }) {
  return encodeProto('PbChunkFetchRequest', { streamChunkSlice: { streamId, chunkIndex, offset, len } });
}

export function decodePbChunkFetchRequest(bytes) {
  const msg = decodeProtoMessage('PbChunkFetchRequest', bytes);
  const slice = msg.streamChunkSlice ?? {};
  return {
    streamId: toBigInt64(slice.streamId),
    chunkIndex: slice.chunkIndex ?? 0,
    offset: slice.offset ?? 0,
    len: slice.len ?? 0x7fffffff,
  };
}

export function encodePbPushDataHandShake({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0, numPartitions, bufferSize = 65536 }) {
  return encodeProto('PbPushDataHandShake', {
    mode,
    shuffleKey,
    partitionUniqueId,
    attemptId,
    numPartitions,
    bufferSize,
  });
}

export function decodePbPushDataHandShake(bytes) {
  const msg = decodeProtoMessage('PbPushDataHandShake', bytes);
  return {
    mode: msg.mode ?? 0,
    shuffleKey: msg.shuffleKey ?? '',
    partitionUniqueId: msg.partitionUniqueId ?? '',
    attemptId: msg.attemptId ?? 0,
    numPartitions: msg.numPartitions ?? 0,
    bufferSize: msg.bufferSize ?? 0,
  };
}

export function encodePbRegionStart({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0, currentRegionIndex = 0, isBroadcast = false }) {
  return encodeProto('PbRegionStart', {
    mode,
    shuffleKey,
    partitionUniqueId,
    attemptId,
    currentRegionIndex,
    isBroadcast: Boolean(isBroadcast),
  });
}

export function decodePbRegionStart(bytes) {
  const msg = decodeProtoMessage('PbRegionStart', bytes);
  return {
    mode: msg.mode ?? 0,
    shuffleKey: msg.shuffleKey ?? '',
    partitionUniqueId: msg.partitionUniqueId ?? '',
    attemptId: msg.attemptId ?? 0,
    currentRegionIndex: msg.currentRegionIndex ?? 0,
    isBroadcast: Boolean(msg.isBroadcast),
  };
}

export function encodePbRegionFinish({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0 }) {
  return encodeProto('PbRegionFinish', { mode, shuffleKey, partitionUniqueId, attemptId });
}

export function decodePbRegionFinish(bytes) {
  const msg = decodeProtoMessage('PbRegionFinish', bytes);
  return {
    mode: msg.mode ?? 0,
    shuffleKey: msg.shuffleKey ?? '',
    partitionUniqueId: msg.partitionUniqueId ?? '',
    attemptId: msg.attemptId ?? 0,
  };
}

export function encodePbSegmentStart({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0, subPartitionId = 0, segmentId = 0 }) {
  return encodeProto('PbSegmentStart', {
    mode,
    shuffleKey,
    partitionUniqueId,
    attemptId,
    subPartitionId,
    segmentId,
  });
}

export function decodePbSegmentStart(bytes) {
  const msg = decodeProtoMessage('PbSegmentStart', bytes);
  return {
    mode: msg.mode ?? 0,
    shuffleKey: msg.shuffleKey ?? '',
    partitionUniqueId: msg.partitionUniqueId ?? '',
    attemptId: msg.attemptId ?? 0,
    subPartitionId: msg.subPartitionId ?? 0,
    segmentId: msg.segmentId ?? 0,
  };
}

export function encodePbNotifyRequiredSegment({ streamId, requiredSegmentId = 0, subPartitionId = 0 }) {
  return encodeProto('PbNotifyRequiredSegment', { streamId, requiredSegmentId, subPartitionId });
}

export function decodePbNotifyRequiredSegment(bytes) {
  const msg = decodeProtoMessage('PbNotifyRequiredSegment', bytes);
  return {
    streamId: toBigInt64(msg.streamId),
    requiredSegmentId: msg.requiredSegmentId ?? 0,
    subPartitionId: msg.subPartitionId ?? 0,
  };
}

export function encodePbPushMergedDataSplitPartitionInfo({ splitPartitionIndexes = [], statusCodes = [] }) {
  return encodeProto('PbPushMergedDataSplitPartitionInfo', { splitPartitionIndexes, statusCodes });
}

export function decodePbPushMergedDataSplitPartitionInfo(bytes) {
  const msg = decodeProtoMessage('PbPushMergedDataSplitPartitionInfo', bytes);
  return {
    splitPartitionIndexes: msg.splitPartitionIndexes ?? [],
    statusCodes: msg.statusCodes ?? [],
  };
}

export function encodeRoaringBitmap(values) {
  const sorted = [...new Set(values.map(v => v >>> 0))].sort((a, b) => a - b);
  if (sorted.length === 0) {
    const empty = Buffer.alloc(8);
    empty.writeUInt32LE(12346, 0);
    empty.writeUInt32LE(0, 4);
    return empty;
  }
  const byHigh = new Map();
  for (const val of sorted) {
    const high = val >>> 16;
    const low = val & 0xffff;
    if (!byHigh.has(high)) byHigh.set(high, []);
    byHigh.get(high).push(low);
  }
  const keys = [...byHigh.keys()].sort((a, b) => a - b);
  const size = keys.length;
  const header = Buffer.alloc(8 + size * 8);
  header.writeUInt32LE(12346, 0);
  header.writeUInt32LE(size, 4);
  const containers = [];
  let offset = 8 + size * 8;
  for (let i = 0; i < size; i += 1) {
    const lows = byHigh.get(keys[i]);
    header.writeUInt16LE(keys[i], 8 + i * 4);
    header.writeUInt16LE(lows.length - 1, 8 + i * 4 + 2);
    header.writeUInt32LE(offset, 8 + size * 4 + i * 4);
    const cBuf = Buffer.alloc(lows.length * 2);
    for (let j = 0; j < lows.length; j += 1) cBuf.writeUInt16LE(lows[j], j * 2);
    containers.push(cBuf);
    offset += cBuf.length;
  }
  return Buffer.concat([header, ...containers]);
}

export function decodeRoaringBitmap(bytes) {
  const buf = Buffer.from(bytes);
  const out = new Set();
  if (buf.length < 4) throw new Error(`RoaringBitmap too short: ${buf.length}`);
  const cookieRaw = buf.readUInt32LE(0);
  const hasRuns = (cookieRaw & 0xffff) === 12347;
  if (!hasRuns && cookieRaw !== 12346) {
    throw new Error(`Invalid RoaringBitmap cookie: 0x${cookieRaw.toString(16)}`);
  }
  let size = 0;
  let pos = 4;
  let runBitset = null;
  if (hasRuns) {
    size = (cookieRaw >>> 16) + 1;
    const bitsetBytes = Math.ceil(size / 8);
    runBitset = buf.subarray(pos, pos + bitsetBytes);
    pos += bitsetBytes;
  } else {
    size = buf.readUInt32LE(pos);
    pos += 4;
  }
  const descriptors = [];
  for (let i = 0; i < size; i += 1) {
    const key = buf.readUInt16LE(pos);
    const card = buf.readUInt16LE(pos + 2) + 1;
    descriptors.push({ key, card, isRun: Boolean(runBitset && (runBitset[i >> 3] & (1 << (i & 7)))) });
    pos += 4;
  }
  const offsets = [];
  if (!hasRuns || size >= 4) {
    for (let i = 0; i < size; i += 1) {
      offsets.push(buf.readUInt32LE(pos));
      pos += 4;
    }
  }
  for (let i = 0; i < size; i += 1) {
    const desc = descriptors[i];
    const start = offsets.length ? offsets[i] : pos;
    let cursor = start;
    const high = desc.key * 65536;
    if (desc.isRun) {
      const nRuns = buf.readUInt16LE(cursor);
      cursor += 2;
      for (let r = 0; r < nRuns; r += 1) {
        const val = buf.readUInt16LE(cursor);
        const len = buf.readUInt16LE(cursor + 2);
        cursor += 4;
        for (let k = 0; k <= len; k += 1) out.add(high + val + k);
      }
    } else if (desc.card > 4096) {
      for (let wordIdx = 0; wordIdx < 1024; wordIdx += 1) {
        const lo = buf.readUInt32LE(cursor);
        const hi = buf.readUInt32LE(cursor + 4);
        cursor += 8;
        for (let bit = 0; bit < 32; bit += 1) {
          if (lo & (1 << bit)) out.add(high + wordIdx * 64 + bit);
          if (hi & (1 << bit)) out.add(high + wordIdx * 64 + 32 + bit);
        }
      }
    } else {
      for (let j = 0; j < desc.card; j += 1) {
        out.add(high + buf.readUInt16LE(cursor));
        cursor += 2;
      }
    }
    pos = cursor;
  }
  return out;
}

export function encodePbReadAddCredit({ streamId, credit }) {
  return encodeProto('PbReadAddCredit', { streamId, credit });
}

export function decodePbReadAddCredit(bytes) {
  const msg = decodeProtoMessage('PbReadAddCredit', bytes);
  return { streamId: toBigInt64(msg.streamId), credit: msg.credit ?? 0 };
}

export function encodePbBufferStreamEnd({ streamType, streamId }) {
  return encodeProto('PbBufferStreamEnd', { streamType, streamId });
}

export function decodePbBufferStreamEnd(bytes) {
  const msg = decodeProtoMessage('PbBufferStreamEnd', bytes);
  return { streamType: msg.streamType ?? 0, streamId: toBigInt64(msg.streamId) };
}

export function encodePbSaslRequest({ method = '', authType = 2, payload = Buffer.alloc(0) }) {
  return encodeProto('PbSaslRequest', { method, authType, payload: Buffer.from(payload) });
}

export function decodePbSaslRequest(bytes) {
  const msg = decodeProtoMessage('PbSaslRequest', bytes);
  return {
    method: msg.method ?? '',
    authType: msg.authType ?? 0,
    payload: Buffer.from(msg.payload ?? []),
  };
}

export function encodePbApplicationMetaRequest(appId) {
  return encodeProto('PbApplicationMetaRequest', { appId });
}

export function decodePbApplicationMetaRequest(bytes) {
  const msg = decodeProtoMessage('PbApplicationMetaRequest', bytes);
  return { appId: msg.appId ?? '' };
}

export function encodePbApplicationMeta(appId, secret) {
  return encodeProto('PbApplicationMeta', { appId, secret });
}

export function decodePbApplicationMeta(bytes) {
  const msg = decodeProtoMessage('PbApplicationMeta', bytes);
  return { appId: msg.appId ?? '', secret: msg.secret ?? '' };
}

export function encodePbRequestSlots({
  applicationId,
  shuffleId,
  partitionIdList = [0],
  hostname = '127.0.0.1',
  shouldReplicate = false,
  requestId = `req-${Date.now()}`,
  storageType = STORAGE_TYPE.HDD,
  shouldRackAware = false,
  maxWorkers = 0,
  availableStorageTypes = STORAGE_MASK.LOCAL_DISK,
  packed = false,
  tagsExpr = '',
}) {
  return encodeProto('PbRequestSlots', {
    applicationId,
    shuffleId,
    partitionIdList,
    hostname,
    shouldReplicate: Boolean(shouldReplicate),
    requestId,
    storageType,
    userIdentifier: { tenantId: 'default', name: 'oracle' },
    shouldRackAware: Boolean(shouldRackAware),
    maxWorkers,
    availableStorageTypes,
    packed: Boolean(packed),
    tagsExpr,
  });
}

export function encodePbRequestSlotsResponse({ status = 0, workerResource = {}, packedWorkerResource = {} }) {
  return encodeProto('PbRequestSlotsResponse', { status, workerResource, packedWorkerResource });
}

export function decodePbWorkerResource(bytes) {
  const msg = decodeProtoMessage('PbWorkerResource', bytes);
  return {
    primaryPartitions: (msg.primaryPartitions ?? []).map(normalizePartitionLocationOut),
    replicaPartitions: (msg.replicaPartitions ?? []).map(normalizePartitionLocationOut),
    networkLocation: msg.networkLocation ?? '',
  };
}

export function decodePbRequestSlotsResponse(bytes) {
  const msg = decodeProtoMessage('PbRequestSlotsResponse', bytes);
  const workerResource = {};
  for (const [key, res] of Object.entries(msg.workerResource ?? {})) {
    workerResource[key] = {
      primaryPartitions: (res.primaryPartitions ?? []).map(normalizePartitionLocationOut),
      replicaPartitions: (res.replicaPartitions ?? []).map(normalizePartitionLocationOut),
      networkLocation: res.networkLocation ?? '',
    };
  }
  for (const [key, packed] of Object.entries(msg.packedWorkerResource ?? {})) {
    const unpacked = unpackPartitionLocationsPair(packed.locationPairs);
    workerResource[key] = {
      primaryPartitions: unpacked.primaryLocations,
      replicaPartitions: unpacked.replicaLocations,
      networkLocation: packed.networkLocation ?? '',
    };
  }
  return { status: msg.status ?? 0, workerResource };
}

export function encodePbUnregisterShuffle({ appId, shuffleId, requestId = `unreg-${Date.now()}` }) {
  return encodeProto('PbUnregisterShuffle', { appId, shuffleId, requestId });
}

export function decodePbUnregisterShuffleResponse(bytes) {
  const msg = decodeProtoMessage('PbUnregisterShuffleResponse', bytes);
  return { status: msg.status ?? 0 };
}

export function encodePbApplicationLost({ appId, requestId = `lost-${Date.now()}` }) {
  return encodeProto('PbApplicationLost', { appId, requestId });
}

export function decodePbApplicationLostResponse(bytes) {
  const msg = decodeProtoMessage('PbApplicationLostResponse', bytes);
  return { status: msg.status ?? 0 };
}

export function encodePbAuthenticationInitiationRequest({
  version = '1.0',
  authEnabled = true,
  saslMechanisms = [
    { mechanism: 'ANONYMOUS', authTypes: [1] },
    { mechanism: 'DIGEST-MD5', authTypes: [2] },
  ],
} = {}) {
  return encodeProto('PbAuthenticationInitiationRequest', {
    version,
    authEnabled: Boolean(authEnabled),
    saslMechanisms,
  });
}

export function decodePbAuthenticationInitiationResponse(bytes) {
  const msg = decodeProtoMessage('PbAuthenticationInitiationResponse', bytes);
  return {
    version: msg.version ?? '',
    authEnabled: Boolean(msg.authEnabled),
    saslMechanisms: (msg.saslMechanisms ?? []).map(item => ({
      mechanism: item.mechanism ?? '',
      authTypes: item.authTypes ?? [],
    })),
  };
}

export function encodePbRegisterApplicationRequest({ id, secret }) {
  return encodeProto('PbRegisterApplicationRequest', { id, secret });
}

export function decodePbRegisterApplicationResponse(bytes) {
  const msg = decodeProtoMessage('PbRegisterApplicationResponse', bytes);
  return { status: Boolean(msg.status) };
}

const HOST_IS_BE = endianness() === 'BE';

export function buildBatch(mapId, attemptId, batchId, payload) {
  const header = Buffer.alloc(16);
  if (HOST_IS_BE) {
    header.writeInt32BE(mapId, 0);
    header.writeInt32BE(attemptId, 4);
    header.writeInt32BE(batchId, 8);
    header.writeInt32BE(payload.length, 12);
  } else {
    header.writeInt32LE(mapId, 0);
    header.writeInt32LE(attemptId, 4);
    header.writeInt32LE(batchId, 8);
    header.writeInt32LE(payload.length, 12);
  }
  return Buffer.concat([header, payload]);
}

export function parseBatches(buffer) {
  const batches = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (offset + 16 > buffer.length) {
      throw new Error(`Truncated Celeborn batch header at offset ${offset}/${buffer.length}`);
    }
    const mapId = HOST_IS_BE ? buffer.readInt32BE(offset) : buffer.readInt32LE(offset);
    const attemptId = HOST_IS_BE ? buffer.readInt32BE(offset + 4) : buffer.readInt32LE(offset + 4);
    const batchId = HOST_IS_BE ? buffer.readInt32BE(offset + 8) : buffer.readInt32LE(offset + 8);
    const length = HOST_IS_BE ? buffer.readInt32BE(offset + 12) : buffer.readInt32LE(offset + 12);
    offset += 16;
    if (length < 0 || offset + length > buffer.length) {
      throw new Error(`Invalid Celeborn batch length ${length} at offset ${offset}/${buffer.length}`);
    }
    batches.push({ mapId, attemptId, batchId, payload: Buffer.from(buffer.subarray(offset, offset + length)) });
    offset += length;
  }
  return batches;
}

export function buildMapRecord(partitionId, attemptId, batchId, payload) {
  const header = Buffer.alloc(16);
  header.writeInt32BE(partitionId, 0);
  header.writeInt32BE(attemptId, 4);
  header.writeInt32BE(batchId, 8);
  header.writeInt32BE(payload.length, 12);
  return Buffer.concat([header, payload]);
}

export function deterministicPayload(tag, length) {
  const seed = Buffer.from(`celeborn-oracle:${tag}:`, 'utf8');
  const chunks = [seed];
  let total = seed.length;
  let counter = 0;
  while (total < length) {
    const block = createHash('sha256').update(`${tag}:${counter}`).digest();
    const take = Math.min(block.length, length - total);
    chunks.push(block.subarray(0, take));
    total += take;
    counter += 1;
  }
  return Buffer.concat(chunks, length);
}

export function xxhash32(buffer, seed = 0x9747b28c) {
  const P1 = 2654435761;
  const P2 = 2246822519;
  const P3 = 3266489917;
  const P4 = 668265263;
  const P5 = 374761393;
  const rotl = (v, r) => ((v << r) | (v >>> (32 - r))) >>> 0;
  const mul = (a, b) => Math.imul(a, b) >>> 0;
  let h32;
  let offset = 0;
  if (buffer.length >= 16) {
    let v1 = (seed + P1 + P2) >>> 0;
    let v2 = (seed + P2) >>> 0;
    let v3 = seed >>> 0;
    let v4 = (seed - P1) >>> 0;
    const limit = buffer.length - 16;
    while (offset <= limit) {
      v1 = mul(rotl((v1 + mul(buffer.readUInt32LE(offset), P2)) >>> 0, 13), P1);
      v2 = mul(rotl((v2 + mul(buffer.readUInt32LE(offset + 4), P2)) >>> 0, 13), P1);
      v3 = mul(rotl((v3 + mul(buffer.readUInt32LE(offset + 8), P2)) >>> 0, 13), P1);
      v4 = mul(rotl((v4 + mul(buffer.readUInt32LE(offset + 12), P2)) >>> 0, 13), P1);
      offset += 16;
    }
    h32 = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) >>> 0;
  } else {
    h32 = (seed + P5) >>> 0;
  }
  h32 = (h32 + buffer.length) >>> 0;
  while (offset + 4 <= buffer.length) {
    h32 = mul(rotl((h32 + mul(buffer.readUInt32LE(offset), P3)) >>> 0, 17), P4);
    offset += 4;
  }
  while (offset < buffer.length) {
    h32 = mul(rotl((h32 + mul(buffer[offset], P5)) >>> 0, 11), P1);
    offset += 1;
  }
  h32 = mul(h32 ^ (h32 >>> 15), P2);
  h32 = mul(h32 ^ (h32 >>> 13), P3);
  h32 = (h32 ^ (h32 >>> 16)) >>> 0;
  return h32;
}

const LZ4_MAGIC = Buffer.from('LZ4Block', 'ascii');
const ZSTD_MAGIC = Buffer.from('ZSTDBlock', 'ascii');

export function lz4CompressRawBlock(input) {
  if (input.length < 13) return null;
  const table = new Int32Array(1 << 14).fill(-1);
  const out = [];
  let anchor = 0;
  let pos = 0;
  const limit = input.length - 5;
  const matchLimit = input.length - 12;
  const emitLength = value => {
    let rem = value;
    while (rem >= 255) {
      out.push(255);
      rem -= 255;
    }
    out.push(rem);
  };
  while (pos < matchLimit) {
    const seq = input.readUInt32LE(pos);
    const hash = (Math.imul(seq, 2654435761) >>> 18) & 0x3fff;
    const ref = table[hash];
    table[hash] = pos;
    if (ref < 0 || pos - ref > 65535 || input.readUInt32LE(ref) !== seq) {
      pos += 1;
      continue;
    }
    let matchLen = 4;
    while (pos + matchLen < limit && input[ref + matchLen] === input[pos + matchLen]) matchLen += 1;
    const literalLen = pos - anchor;
    const token = (Math.min(literalLen, 15) << 4) | Math.min(matchLen - 4, 15);
    out.push(token);
    if (literalLen >= 15) emitLength(literalLen - 15);
    for (let i = anchor; i < pos; i += 1) out.push(input[i]);
    const dist = pos - ref;
    out.push(dist & 0xff, (dist >>> 8) & 0xff);
    if (matchLen - 4 >= 15) emitLength(matchLen - 4 - 15);
    pos += matchLen;
    anchor = pos;
  }
  const lastLiterals = input.length - anchor;
  out.push(Math.min(lastLiterals, 15) << 4);
  if (lastLiterals >= 15) emitLength(lastLiterals - 15);
  for (let i = anchor; i < input.length; i += 1) out.push(input[i]);
  return Buffer.from(out);
}

export function lz4DecompressRawBlock(input, expectedLen) {
  if (!Number.isInteger(expectedLen) || expectedLen < 0) {
    throw new Error(`Invalid LZ4 expected length: ${expectedLen}`);
  }
  const out = Buffer.alloc(expectedLen);
  let ip = 0;
  let op = 0;
  while (ip < input.length) {
    const token = input[ip];
    ip += 1;
    let literalLen = token >>> 4;
    if (literalLen === 15) {
      let add;
      do {
        if (ip >= input.length) throw new Error('Truncated LZ4 literal length');
        add = input[ip];
        ip += 1;
        literalLen += add;
      } while (add === 255);
    }
    if (ip + literalLen > input.length) {
      throw new Error(`LZ4 literal extends past input (${ip + literalLen} > ${input.length})`);
    }
    if (op + literalLen > expectedLen) {
      throw new Error(`LZ4 literal overflows output (${op + literalLen} > ${expectedLen})`);
    }
    input.copy(out, op, ip, ip + literalLen);
    ip += literalLen;
    op += literalLen;
    if (ip >= input.length) break;
    if (ip + 2 > input.length) throw new Error('Truncated LZ4 match offset');
    const offset = input[ip] | (input[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) {
      throw new Error(`Invalid LZ4 match offset ${offset} at output position ${op}`);
    }
    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let add;
      do {
        if (ip >= input.length) throw new Error('Truncated LZ4 match length');
        add = input[ip];
        ip += 1;
        matchLen += add;
      } while (add === 255);
    }
    if (op + matchLen > expectedLen) {
      throw new Error(`LZ4 match overflows output (${op + matchLen} > ${expectedLen})`);
    }
    for (let i = 0; i < matchLen; i += 1) {
      out[op] = out[op - offset];
      op += 1;
    }
  }
  if (op !== expectedLen) throw new Error(`LZ4 decompressed length ${op} != expected ${expectedLen}`);
  return out;
}

export function encodeCelebornLz4Block(plain) {
  const compressed = lz4CompressRawBlock(plain);
  const useLz4 = compressed !== null && compressed.length < plain.length;
  const body = useLz4 ? compressed : plain;
  const header = Buffer.alloc(21);
  LZ4_MAGIC.copy(header, 0);
  header[8] = useLz4 ? 0x20 : 0x10;
  header.writeInt32LE(body.length, 9);
  header.writeInt32LE(plain.length, 13);
  header.writeUInt32LE(xxhash32(plain, 0x9747b28c), 17);
  return Buffer.concat([header, body]);
}

export function decodeCelebornLz4Block(block) {
  if (block.length < 21 || !block.subarray(0, 8).equals(LZ4_MAGIC)) {
    throw new Error('Invalid Celeborn LZ4Block header');
  }
  const method = block[8];
  const compLen = block.readInt32LE(9);
  const plainLen = block.readInt32LE(13);
  const expectedCheck = block.readUInt32LE(17);
  const payload = block.subarray(21, 21 + compLen);
  const plain = method === 0x10 ? Buffer.from(payload) : method === 0x20 ? lz4DecompressRawBlock(payload, plainLen) : null;
  if (!plain) throw new Error(`Unsupported LZ4Block compression method 0x${method.toString(16)}`);
  const actualCheck = xxhash32(plain, 0x9747b28c);
  if (actualCheck !== expectedCheck) {
    throw new Error(`LZ4Block checksum mismatch: expected 0x${expectedCheck.toString(16)}, got 0x${actualCheck.toString(16)}`);
  }
  return plain;
}

export function encodeCelebornZstdBlock(plain) {
  const compressed = zstdCompressSync(plain);
  const useZstd = compressed.length < plain.length;
  const body = useZstd ? compressed : plain;
  const header = Buffer.alloc(22);
  ZSTD_MAGIC.copy(header, 0);
  header[9] = useZstd ? 0x30 : 0x10;
  header.writeInt32LE(body.length, 10);
  header.writeInt32LE(plain.length, 14);
  header.writeUInt32LE(crc32(plain) >>> 0, 18);
  return Buffer.concat([header, body]);
}

export function decodeCelebornZstdBlock(block) {
  if (block.length < 22 || !block.subarray(0, 9).equals(ZSTD_MAGIC)) {
    throw new Error('Invalid Celeborn ZSTDBlock header');
  }
  const method = block[9];
  const compLen = block.readInt32LE(10);
  const plainLen = block.readInt32LE(14);
  const expectedCheck = block.readUInt32LE(18);
  const payload = block.subarray(22, 22 + compLen);
  const plain = method === 0x10 ? Buffer.from(payload) : method === 0x30 ? zstdDecompressSync(payload) : null;
  if (!plain) throw new Error(`Unsupported ZSTDBlock compression method 0x${method.toString(16)}`);
  if (plain.length !== plainLen) throw new Error(`ZSTDBlock length ${plain.length} != expected ${plainLen}`);
  const actualCheck = crc32(plain) >>> 0;
  if (actualCheck !== expectedCheck) {
    throw new Error(`ZSTDBlock CRC32 mismatch: expected 0x${expectedCheck.toString(16)}, got 0x${actualCheck.toString(16)}`);
  }
  return plain;
}

export function computeDigestMd5Response(challenge, appId, secret) {
  const attributes = {};
  const pattern = /([a-zA-Z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
  let match;
  while ((match = pattern.exec(challenge)) !== null) {
    attributes[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
  }
  const realm = attributes.realm ?? 'default';
  const nonce = attributes.nonce;
  if (!nonce) throw new Error(`DIGEST-MD5 challenge missing nonce: ${challenge}`);
  const qop = (attributes.qop ?? 'auth').split(',')[0];
  const cnonce = 'celebornoraclecnonce01';
  const nc = '00000001';
  const digestUri = 'null/default';
  const username = Buffer.from(appId, 'utf8').toString('base64');
  const password = Buffer.from(secret, 'utf8').toString('base64');
  const inner = createHash('md5').update(`${username}:${realm}:${password}`).digest();
  const ha1 = createHash('md5').update(Buffer.concat([inner, Buffer.from(`:${nonce}:${cnonce}`)])).digest();
  const ha2 = createHash('md5').update(`AUTHENTICATE:${digestUri}`).digest();
  const response = createHash('md5')
    .update(`${ha1.toString('hex')}:${nonce}:${nc}:${cnonce}:${qop}:${ha2.toString('hex')}`)
    .digest('hex');
  const expectedRspauth = createHash('md5')
    .update(
      `${ha1.toString('hex')}:${nonce}:${nc}:${cnonce}:${qop}:${createHash('md5').update(`:${digestUri}`).digest('hex')}`,
    )
    .digest('hex');
  return {
    response: `username="${username}",realm="${realm}",nonce="${nonce}",cnonce="${cnonce}",nc=${nc},qop=${qop},digest-uri="${digestUri}",response=${response},charset=utf-8`,
    expectedRspauth,
  };
}

export function parsePrometheusMetrics(text) {
  const samples = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{.*?\})?\s+(\S+)(?:\s+\S+)?$/.exec(line);
    if (!match) continue;
    const value = Number(match[3]);
    samples.push({ name: match[1], labels: match[2] ?? '', value: Number.isFinite(value) ? value : match[3] });
  }
  return samples;
}

export function formatByteDiff(expected, actual, label = 'bytes') {
  const exp = Buffer.from(expected);
  const act = Buffer.from(actual);
  const minLen = Math.min(exp.length, act.length);
  let diffAt = minLen;
  for (let i = 0; i < minLen; i += 1) {
    if (exp[i] !== act[i]) {
      diffAt = i;
      break;
    }
  }
  const start = Math.max(0, diffAt - 8);
  const end = Math.min(Math.max(exp.length, act.length), diffAt + 24);
  return [
    `${label} mismatch: expected ${exp.length}B (sha256=${sha256(exp).slice(0, 16)}) vs actual ${act.length}B (sha256=${sha256(act).slice(0, 16)}); first diff at byte ${diffAt}`,
    `  expected[${start}..${Math.min(end, exp.length)}]: ${exp.subarray(start, Math.min(end, exp.length)).toString('hex')}`,
    `  actual  [${start}..${Math.min(end, act.length)}]: ${act.subarray(start, Math.min(end, act.length)).toString('hex')}`,
  ].join('\n');
}

export function summarizeFrame(frameBytes) {
  try {
    const frame = decodeFrame(frameBytes);
    if (frame.frameType === FRAME_TYPE.RPC_FAILURE) {
      const failure = decodeRpcFailureFrame(frameBytes);
      return `RPC_FAILURE(req=${failure.requestId}, error=${JSON.stringify(failure.errorString.slice(0, 200))})`;
    }
    if (frame.frameType === FRAME_TYPE.CHUNK_FETCH_FAILURE) {
      const failure = decodeChunkFetchFailureFrame(frameBytes);
      return `CHUNK_FETCH_FAILURE(stream=${failure.streamId}, chunk=${failure.chunkIndex}, error=${JSON.stringify(failure.errorString.slice(0, 200))})`;
    }
    if (frame.frameType === FRAME_TYPE.RPC_RESPONSE) {
      const rpc = decodeRpcResponseFrame(frameBytes);
      if (rpc.body.length === 0) return `RPC_RESPONSE(req=${rpc.requestId}, empty=SUCCESS)`;
      if (rpc.body.length === 1) {
        const code = rpc.body[0];
        return `RPC_RESPONSE(req=${rpc.requestId}, status=${STATUS_CODE_NAME[code] ?? code})`;
      }
      try {
        const decoded = decodeRpcContent(rpc.body);
        if (decoded.kind === 'transport') {
          return `RPC_RESPONSE(req=${rpc.requestId}, ${decoded.serdeVersion} ${decoded.messageTypeName}, ${decoded.payload.length}B)`;
        }
        return `RPC_RESPONSE(req=${rpc.requestId}, ${decoded.kind})`;
      } catch {
        return `RPC_RESPONSE(req=${rpc.requestId}, ${rpc.body.length}B hex=${rpc.body.subarray(0, 24).toString('hex')})`;
      }
    }
    return `${frame.frameName}(msg=${frame.message.length}B, body=${frame.body.length}B)`;
  } catch (error) {
    return `UNPARSABLE_FRAME(${frameBytes.length}B: ${error.message})`;
  }
}
