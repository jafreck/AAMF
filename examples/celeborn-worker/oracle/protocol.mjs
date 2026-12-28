import { createHash } from 'node:crypto';
import { endianness } from 'node:os';
import { crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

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

export function writeVarint(value) {
  let current = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (current > 0n);
  return Buffer.from(bytes);
}

export function readVarint(buffer, offset) {
  let value = 0n;
  let shift = 0n;
  let cursor = offset;
  while (cursor < buffer.length) {
    const byte = buffer[cursor];
    cursor += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: cursor };
    shift += 7n;
    if (shift > 63n) throw new Error('Protobuf varint overflow');
  }
  throw new Error('Truncated protobuf varint');
}

export function pbVarint(field, value) {
  return Buffer.concat([writeVarint((field << 3) | 0), writeVarint(value)]);
}

export function pbBool(field, value) {
  return pbVarint(field, value ? 1 : 0);
}

export function pbBytes(field, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([writeVarint((field << 3) | 2), writeVarint(buf.length), buf]);
}

export function pbString(field, text) {
  return pbBytes(field, Buffer.from(text, 'utf8'));
}

export function pbMessage(field, parts) {
  return pbBytes(field, Buffer.concat(parts));
}

export function pbMapEntry(field, keyPart, valuePart) {
  return pbBytes(field, Buffer.concat([keyPart, valuePart]));
}

export function decodeProto(buffer) {
  const fields = [];
  let offset = 0;
  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    offset = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (field === 0) throw new Error('Protobuf field number zero');
    if (wire === 0) {
      const value = readVarint(buffer, offset);
      offset = value.next;
      fields.push({ field, wire, value: value.value });
    } else if (wire === 2) {
      const length = readVarint(buffer, offset);
      offset = length.next;
      const end = offset + Number(length.value);
      if (end > buffer.length) throw new Error(`Truncated protobuf field ${field}`);
      fields.push({ field, wire, bytes: buffer.subarray(offset, end) });
      offset = end;
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) throw new Error(`Truncated fixed64 field ${field}`);
      fields.push({ field, wire, bytes: buffer.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) throw new Error(`Truncated fixed32 field ${field}`);
      fields.push({ field, wire, bytes: buffer.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

export function pbInt32(value) {
  return Number(BigInt.asIntN(32, value));
}

export function pbInt64(value) {
  return BigInt.asIntN(64, value);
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
  const parts = [];
  if (info.type !== undefined) parts.push(pbVarint(1, info.type));
  if (info.mountPoint) parts.push(pbString(2, info.mountPoint));
  if (info.finalResult) parts.push(pbBool(3, true));
  if (info.filePath) parts.push(pbString(4, info.filePath));
  if (info.availableStorageTypes !== undefined) parts.push(pbVarint(5, info.availableStorageTypes));
  if (info.fileSize) parts.push(pbVarint(6, info.fileSize));
  for (const offset of info.chunkOffsets ?? []) parts.push(pbVarint(7, offset));
  return Buffer.concat(parts);
}

export function decodePbStorageInfo(bytes) {
  const result = {
    type: 0,
    mountPoint: '',
    finalResult: false,
    filePath: '',
    availableStorageTypes: 0,
    fileSize: 0n,
    chunkOffsets: [],
  };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.type = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.mountPoint = item.bytes.toString('utf8');
    else if (item.field === 3 && item.wire === 0) result.finalResult = item.value !== 0n;
    else if (item.field === 4 && item.wire === 2) result.filePath = item.bytes.toString('utf8');
    else if (item.field === 5 && item.wire === 0) result.availableStorageTypes = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 0) result.fileSize = pbInt64(item.value);
    else if (item.field === 7 && item.wire === 0) result.chunkOffsets.push(pbInt64(item.value));
    else if (item.field === 7 && item.wire === 2) {
      let off = 0;
      while (off < item.bytes.length) {
        const next = readVarint(item.bytes, off);
        result.chunkOffsets.push(pbInt64(next.value));
        off = next.next;
      }
    }
  }
  return result;
}

export function encodePbPartitionLocation(loc) {
  const parts = [];
  if (loc.mode) parts.push(pbVarint(1, loc.mode));
  if (loc.id !== undefined) parts.push(pbVarint(2, loc.id));
  if (loc.epoch !== undefined) parts.push(pbVarint(3, loc.epoch));
  if (loc.host) parts.push(pbString(4, loc.host));
  if (loc.rpcPort !== undefined) parts.push(pbVarint(5, loc.rpcPort));
  if (loc.pushPort !== undefined) parts.push(pbVarint(6, loc.pushPort));
  if (loc.fetchPort !== undefined) parts.push(pbVarint(7, loc.fetchPort));
  if (loc.replicatePort !== undefined) parts.push(pbVarint(8, loc.replicatePort));
  if (loc.peer) parts.push(pbBytes(9, encodePbPartitionLocation(loc.peer)));
  if (loc.storageInfo) parts.push(pbBytes(10, encodePbStorageInfo(loc.storageInfo)));
  if (loc.mapIdBitmap) parts.push(pbBytes(11, loc.mapIdBitmap));
  return Buffer.concat(parts);
}

export function decodePbPartitionLocation(bytes) {
  const result = {
    mode: 0,
    id: 0,
    epoch: 0,
    host: '',
    rpcPort: 0,
    pushPort: 0,
    fetchPort: 0,
    replicatePort: 0,
    peer: null,
    storageInfo: null,
  };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.mode = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 0) result.id = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 0) result.epoch = pbInt32(item.value);
    else if (item.field === 4 && item.wire === 2) result.host = item.bytes.toString('utf8');
    else if (item.field === 5 && item.wire === 0) result.rpcPort = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 0) result.pushPort = pbInt32(item.value);
    else if (item.field === 7 && item.wire === 0) result.fetchPort = pbInt32(item.value);
    else if (item.field === 8 && item.wire === 0) result.replicatePort = pbInt32(item.value);
    else if (item.field === 9 && item.wire === 2) result.peer = decodePbPartitionLocation(item.bytes);
    else if (item.field === 10 && item.wire === 2) result.storageInfo = decodePbStorageInfo(item.bytes);
  }
  return result;
}

export function encodePbUserIdentifier(tenantId = 'default', name = 'oracle') {
  return Buffer.concat([pbString(1, tenantId), pbString(2, name)]);
}

export function decodePbDiskInfo(bytes) {
  const result = {
    mountPoint: '',
    usableSpace: 0n,
    avgFlushTime: 0n,
    usedSlots: 0n,
    status: 0,
    avgFetchTime: 0n,
    storageType: 0,
    totalSpace: 0n,
  };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.mountPoint = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.usableSpace = pbInt64(item.value);
    else if (item.field === 3 && item.wire === 0) result.avgFlushTime = pbInt64(item.value);
    else if (item.field === 4 && item.wire === 0) result.usedSlots = pbInt64(item.value);
    else if (item.field === 5 && item.wire === 0) result.status = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 0) result.avgFetchTime = pbInt64(item.value);
    else if (item.field === 7 && item.wire === 0) result.storageType = pbInt32(item.value);
    else if (item.field === 8 && item.wire === 0) result.totalSpace = pbInt64(item.value);
  }
  return result;
}

export function decodePbRegisterWorker(bytes) {
  const result = {
    host: '',
    rpcPort: 0,
    pushPort: 0,
    fetchPort: 0,
    replicatePort: 0,
    disks: [],
    requestId: '',
    internalPort: 0,
    networkLocation: '',
  };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.host = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.rpcPort = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 0) result.pushPort = pbInt32(item.value);
    else if (item.field === 4 && item.wire === 0) result.fetchPort = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.replicatePort = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 2) result.disks.push(decodePbDiskInfo(item.bytes));
    else if (item.field === 9 && item.wire === 2) result.requestId = item.bytes.toString('utf8');
    else if (item.field === 10 && item.wire === 0) result.internalPort = pbInt32(item.value);
    else if (item.field === 11 && item.wire === 2) result.networkLocation = item.bytes.toString('utf8');
  }
  return result;
}

export function encodePbRegisterWorkerResponse(success, message = '') {
  const parts = [];
  if (success) parts.push(pbBool(1, true));
  if (message) parts.push(pbString(2, message));
  return Buffer.concat(parts);
}

export function decodePbHeartbeatFromWorker(bytes) {
  const result = {
    host: '',
    rpcPort: 0,
    pushPort: 0,
    fetchPort: 0,
    replicatePort: 0,
    disks: [],
    activeShuffleKeys: [],
    requestId: '',
    highWorkload: false,
    workerStatus: null,
  };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.host = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.rpcPort = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 0) result.pushPort = pbInt32(item.value);
    else if (item.field === 4 && item.wire === 0) result.fetchPort = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.replicatePort = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 2) result.disks.push(decodePbDiskInfo(item.bytes));
    else if (item.field === 7 && item.wire === 2) result.activeShuffleKeys.push(item.bytes.toString('utf8'));
    else if (item.field === 8 && item.wire === 2) result.requestId = item.bytes.toString('utf8');
    else if (item.field === 11 && item.wire === 0) result.highWorkload = item.value !== 0n;
    else if (item.field === 12 && item.wire === 2) {
      const ws = { state: 0, stateStartTime: 0n };
      for (const inner of decodeProto(item.bytes)) {
        if (inner.field === 1 && inner.wire === 0) ws.state = pbInt32(inner.value);
        else if (inner.field === 2 && inner.wire === 0) ws.stateStartTime = pbInt64(inner.value);
      }
      result.workerStatus = ws;
    }
  }
  return result;
}

export function encodePbHeartbeatFromWorkerResponse({ expiredShuffleKeys = [], registered = true, workerEventType = 0 }) {
  const parts = [];
  for (const key of expiredShuffleKeys) parts.push(pbString(1, key));
  if (registered) parts.push(pbBool(2, true));
  if (workerEventType) parts.push(pbVarint(3, workerEventType));
  return Buffer.concat(parts);
}

export function decodePbWorkerInfo(bytes) {
  const result = {
    host: '',
    rpcPort: 0,
    pushPort: 0,
    fetchPort: 0,
    replicatePort: 0,
    disks: [],
    internalPort: 0,
    networkLocation: '',
  };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.host = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.rpcPort = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 0) result.pushPort = pbInt32(item.value);
    else if (item.field === 4 && item.wire === 0) result.fetchPort = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.replicatePort = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 2) result.disks.push(decodePbDiskInfo(item.bytes));
    else if (item.field === 8 && item.wire === 0) result.internalPort = pbInt32(item.value);
    else if (item.field === 9 && item.wire === 2) result.networkLocation = item.bytes.toString('utf8');
  }
  return result;
}

export function decodePbReportWorkerDecommission(bytes) {
  const result = { workers: [], requestId: '' };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.workers.push(decodePbWorkerInfo(item.bytes));
    else if (item.field === 2 && item.wire === 2) result.requestId = item.bytes.toString('utf8');
  }
  return result;
}

export function decodePbReportWorkerUnavailable(bytes) {
  const result = { unavailable: [], requestId: '' };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.unavailable.push(decodePbWorkerInfo(item.bytes));
    else if (item.field === 2 && item.wire === 2) result.requestId = item.bytes.toString('utf8');
  }
  return result;
}

export function decodePbWorkerLost(bytes) {
  const result = { host: '', rpcPort: 0, pushPort: 0, fetchPort: 0, replicatePort: 0, requestId: '' };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.host = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.rpcPort = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 0) result.pushPort = pbInt32(item.value);
    else if (item.field === 4 && item.wire === 0) result.fetchPort = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.replicatePort = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 2) result.requestId = item.bytes.toString('utf8');
  }
  return result;
}

export function encodePbWorkerLostResponse(success = true) {
  return success ? pbBool(1, true) : Buffer.alloc(0);
}

export function encodePbPackedPartitionLocationsPair(inputLocations) {
  const peers = inputLocations.map(loc => loc.peer).filter(Boolean);
  const all = [...inputLocations, ...peers];
  const workerIdSet = [];
  const workerIdIndex = new Map();
  const mountPointsSet = [];
  const mountPointIndex = new Map();
  for (const loc of all) {
    const wid = `${loc.host}:${loc.rpcPort}:${loc.pushPort}:${loc.fetchPort}:${loc.replicatePort}`;
    if (!workerIdIndex.has(wid)) {
      workerIdIndex.set(wid, workerIdSet.length);
      workerIdSet.push(wid);
    }
    const mp = loc.storageInfo?.mountPoint ?? '';
    if (!mountPointIndex.has(mp)) {
      mountPointIndex.set(mp, mountPointsSet.length);
      mountPointsSet.push(mp);
    }
  }
  const locParts = [];
  for (const wid of workerIdSet) locParts.push(pbString(4, wid));
  for (const mp of mountPointsSet) locParts.push(pbString(8, mp));
  const peerIndexes = [];
  for (const loc of all) {
    const wid = `${loc.host}:${loc.rpcPort}:${loc.pushPort}:${loc.fetchPort}:${loc.replicatePort}`;
    const mp = loc.storageInfo?.mountPoint ?? '';
    const si = loc.storageInfo ?? {};
    locParts.push(
      pbVarint(1, loc.id ?? 0),
      pbVarint(2, loc.epoch ?? 0),
      pbVarint(3, workerIdIndex.get(wid)),
      pbBytes(5, loc.mapIdBitmap ?? Buffer.alloc(0)),
      pbVarint(6, si.type ?? STORAGE_TYPE.HDD),
      pbVarint(7, mountPointIndex.get(mp)),
      pbBool(9, Boolean(si.finalResult)),
      pbString(10, si.filePath ?? ''),
      pbVarint(11, si.availableStorageTypes ?? STORAGE_MASK.LOCAL_DISK),
      pbVarint(12, loc.mode ?? 0),
      pbVarint(13, si.fileSize ?? 0),
      pbBytes(14, Buffer.concat((si.chunkOffsets ?? []).map(off => pbVarint(1, off)))),
    );
    const peerIdx = loc.peer ? all.indexOf(loc.peer) : 0x7fffffff;
    peerIndexes.push(peerIdx >= 0 ? peerIdx : 0x7fffffff);
  }
  const pairParts = [
    pbBytes(1, Buffer.concat(locParts)),
    ...peerIndexes.map(idx => pbVarint(2, idx)),
    pbVarint(3, inputLocations.length),
  ];
  return Buffer.concat(pairParts);
}

export function decodePbPackedPartitionLocationsPair(bytes) {
  let locBytes = Buffer.alloc(0);
  const peerIndexes = [];
  let inputLocationSize = 0;
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) locBytes = item.bytes;
    else if (item.field === 2 && item.wire === 0) peerIndexes.push(pbInt32(item.value));
    else if (item.field === 2 && item.wire === 2) {
      let off = 0;
      while (off < item.bytes.length) {
        const next = readVarint(item.bytes, off);
        peerIndexes.push(pbInt32(next.value));
        off = next.next;
      }
    } else if (item.field === 3 && item.wire === 0) inputLocationSize = pbInt32(item.value);
  }
  const readPackedInts = (target, item) => {
    if (item.wire === 0) target.push(pbInt32(item.value));
    else if (item.wire === 2) {
      let off = 0;
      while (off < item.bytes.length) {
        const next = readVarint(item.bytes, off);
        target.push(pbInt32(next.value));
        off = next.next;
      }
    }
  };
  const ids = [];
  const epoches = [];
  const workerIds = [];
  const workerIdsSet = [];
  const types = [];
  const mountPoints = [];
  const mountPointsSet = [];
  const availableStorageTypes = [];
  const modes = [];
  for (const item of decodeProto(locBytes)) {
    if (item.field === 1) readPackedInts(ids, item);
    else if (item.field === 2) readPackedInts(epoches, item);
    else if (item.field === 3) readPackedInts(workerIds, item);
    else if (item.field === 4 && item.wire === 2) workerIdsSet.push(item.bytes.toString('utf8'));
    else if (item.field === 6) readPackedInts(types, item);
    else if (item.field === 7) readPackedInts(mountPoints, item);
    else if (item.field === 8 && item.wire === 2) mountPointsSet.push(item.bytes.toString('utf8'));
    else if (item.field === 11) readPackedInts(availableStorageTypes, item);
    else if (item.field === 12) readPackedInts(modes, item);
  }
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
  const parts = [
    pbString(1, applicationId),
    pbVarint(2, shuffleId),
    ...primaryLocations.map(loc => pbBytes(3, encodePbPartitionLocation(loc))),
    ...replicaLocations.map(loc => pbBytes(4, encodePbPartitionLocation(loc))),
    pbVarint(5, splitThreshold),
    pbVarint(6, splitMode),
    pbVarint(7, partitionType),
    pbBool(8, rangeReadFilter),
    pbBytes(9, encodePbUserIdentifier()),
    pbVarint(10, pushDataTimeout),
    pbBool(11, partitionSplitEnabled),
    pbVarint(12, availableStorageTypes),
  ];
  if (packedLocations) {
    parts.push(pbBytes(13, encodePbPackedPartitionLocationsPair(packedLocations)));
  }
  if (isSegmentGranularityVisible) {
    parts.push(pbBool(14, true));
  }
  return Buffer.concat(parts);
}

export function decodePbReserveSlots(bytes) {
  const result = {
    applicationId: '',
    shuffleId: 0,
    primaryLocations: [],
    replicaLocations: [],
    splitThreshold: 0n,
    splitMode: 0,
    partitionType: 0,
    rangeReadFilter: false,
    partitionSplitEnabled: false,
    availableStorageTypes: 0,
    isSegmentGranularityVisible: false,
  };
  let packed = null;
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.applicationId = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.shuffleId = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 2) result.primaryLocations.push(decodePbPartitionLocation(item.bytes));
    else if (item.field === 4 && item.wire === 2) result.replicaLocations.push(decodePbPartitionLocation(item.bytes));
    else if (item.field === 5 && item.wire === 0) result.splitThreshold = pbInt64(item.value);
    else if (item.field === 6 && item.wire === 0) result.splitMode = pbInt32(item.value);
    else if (item.field === 7 && item.wire === 0) result.partitionType = pbInt32(item.value);
    else if (item.field === 8 && item.wire === 0) result.rangeReadFilter = item.value !== 0n;
    else if (item.field === 11 && item.wire === 0) result.partitionSplitEnabled = item.value !== 0n;
    else if (item.field === 12 && item.wire === 0) result.availableStorageTypes = pbInt32(item.value);
    else if (item.field === 13 && item.wire === 2) packed = decodePbPackedPartitionLocationsPair(item.bytes);
    else if (item.field === 14 && item.wire === 0) result.isSegmentGranularityVisible = item.value !== 0n;
  }
  if (packed && result.primaryLocations.length === 0 && result.replicaLocations.length === 0) {
    result.primaryLocations = packed.primaryLocations;
    result.replicaLocations = packed.replicaLocations;
  }
  return result;
}

export function encodePbReserveSlotsResponse(status, reason = '') {
  const parts = [];
  if (status) parts.push(pbVarint(1, status));
  if (reason) parts.push(pbString(2, reason));
  return Buffer.concat(parts);
}

export function decodePbReserveSlotsResponse(bytes) {
  const result = { status: 0, reason: '' };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.status = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.reason = item.bytes.toString('utf8');
  }
  return result;
}

export function encodePbCommitFiles({ applicationId, shuffleId, primaryIds = [], replicaIds = [], mapAttempts = [], epoch = 1 }) {
  const parts = [
    pbString(1, applicationId),
    pbVarint(2, shuffleId),
    ...primaryIds.map(id => pbString(3, id)),
    ...replicaIds.map(id => pbString(4, id)),
    ...mapAttempts.map(attempt => pbVarint(5, attempt)),
    pbVarint(6, epoch),
  ];
  return Buffer.concat(parts);
}

export function decodePbCommitFiles(bytes) {
  const result = { applicationId: '', shuffleId: 0, primaryIds: [], replicaIds: [], mapAttempts: [], epoch: 0n };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.applicationId = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.shuffleId = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 2) result.primaryIds.push(item.bytes.toString('utf8'));
    else if (item.field === 4 && item.wire === 2) result.replicaIds.push(item.bytes.toString('utf8'));
    else if (item.field === 5 && item.wire === 0) result.mapAttempts.push(pbInt32(item.value));
    else if (item.field === 5 && item.wire === 2) {
      let off = 0;
      while (off < item.bytes.length) {
        const next = readVarint(item.bytes, off);
        result.mapAttempts.push(pbInt32(next.value));
        off = next.next;
      }
    } else if (item.field === 6 && item.wire === 0) result.epoch = pbInt64(item.value);
  }
  return result;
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
  const parts = [];
  if (status) parts.push(pbVarint(1, status));
  for (const id of committedPrimaryIds) parts.push(pbString(2, id));
  for (const id of committedReplicaIds) parts.push(pbString(3, id));
  for (const id of failedPrimaryIds) parts.push(pbString(4, id));
  for (const id of failedReplicaIds) parts.push(pbString(5, id));
  for (const [id, info] of Object.entries(committedPrimaryStorageInfos)) {
    parts.push(pbMapEntry(6, pbString(1, id), pbBytes(2, encodePbStorageInfo(info))));
  }
  for (const [id, info] of Object.entries(committedReplicaStorageInfos)) {
    parts.push(pbMapEntry(7, pbString(1, id), pbBytes(2, encodePbStorageInfo(info))));
  }
  if (totalWritten) parts.push(pbVarint(8, totalWritten));
  if (fileCount) parts.push(pbVarint(9, fileCount));
  for (const [id, bitmap] of Object.entries(mapIdBitmap)) {
    parts.push(pbMapEntry(10, pbString(1, id), pbBytes(2, bitmap)));
  }
  return Buffer.concat(parts);
}

export function decodePbCommitFilesResponse(bytes) {
  const result = {
    status: 0,
    committedPrimaryIds: [],
    committedReplicaIds: [],
    failedPrimaryIds: [],
    failedReplicaIds: [],
    committedPrimaryStorageInfos: {},
    committedReplicaStorageInfos: {},
    mapIdBitmap: {},
    totalWritten: 0n,
    fileCount: 0,
  };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.status = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.committedPrimaryIds.push(item.bytes.toString('utf8'));
    else if (item.field === 3 && item.wire === 2) result.committedReplicaIds.push(item.bytes.toString('utf8'));
    else if (item.field === 4 && item.wire === 2) result.failedPrimaryIds.push(item.bytes.toString('utf8'));
    else if (item.field === 5 && item.wire === 2) result.failedReplicaIds.push(item.bytes.toString('utf8'));
    else if ((item.field === 6 || item.field === 7) && item.wire === 2) {
      let key = '';
      let info = null;
      for (const entry of decodeProto(item.bytes)) {
        if (entry.field === 1 && entry.wire === 2) key = entry.bytes.toString('utf8');
        else if (entry.field === 2 && entry.wire === 2) info = decodePbStorageInfo(entry.bytes);
      }
      if (item.field === 6) result.committedPrimaryStorageInfos[key] = info;
      else result.committedReplicaStorageInfos[key] = info;
    } else if (item.field === 8 && item.wire === 0) result.totalWritten = pbInt64(item.value);
    else if (item.field === 9 && item.wire === 0) result.fileCount = pbInt32(item.value);
    else if (item.field === 10 && item.wire === 2) {
      let key = '';
      let value = Buffer.alloc(0);
      for (const entry of decodeProto(item.bytes)) {
        if (entry.field === 1 && entry.wire === 2) key = entry.bytes.toString('utf8');
        else if (entry.field === 2 && entry.wire === 2) value = Buffer.from(entry.bytes);
      }
      if (key) result.mapIdBitmap[key] = value;
    }
  }
  return result;
}

export function encodePbDestroyWorkerSlots({ shuffleKey, primaryLocations = [], replicaLocations = [] }) {
  return Buffer.concat([
    pbString(1, shuffleKey),
    ...primaryLocations.map(id => pbString(2, id)),
    ...replicaLocations.map(id => pbString(3, id)),
  ]);
}

export function decodePbDestroyWorkerSlots(bytes) {
  const result = { shuffleKey: '', primaryLocations: [], replicaLocations: [] };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.shuffleKey = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 2) result.primaryLocations.push(item.bytes.toString('utf8'));
    else if (item.field === 3 && item.wire === 2) result.replicaLocations.push(item.bytes.toString('utf8'));
  }
  return result;
}

export function decodePbDestroyWorkerSlotsResponse(bytes) {
  const result = { status: 0, failedPrimaries: [], failedReplicas: [] };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.status = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.failedPrimaries.push(item.bytes.toString('utf8'));
    else if (item.field === 3 && item.wire === 2) result.failedReplicas.push(item.bytes.toString('utf8'));
  }
  return result;
}

export function encodePbOpenStream({ shuffleKey, fileName, startIndex = 0, endIndex = 0x7fffffff, initialCredit = 0, readLocalShuffle = false }) {
  const parts = [pbString(1, shuffleKey), pbString(2, fileName)];
  if (startIndex) parts.push(pbVarint(3, startIndex));
  if (endIndex) parts.push(pbVarint(4, endIndex));
  if (initialCredit) parts.push(pbVarint(5, initialCredit));
  if (readLocalShuffle) parts.push(pbBool(6, true));
  return Buffer.concat(parts);
}

export function decodePbOpenStream(bytes) {
  const result = { shuffleKey: '', fileName: '', startIndex: 0, endIndex: 0, initialCredit: 0, readLocalShuffle: false };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.shuffleKey = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 2) result.fileName = item.bytes.toString('utf8');
    else if (item.field === 3 && item.wire === 0) result.startIndex = pbInt32(item.value);
    else if (item.field === 4 && item.wire === 0) result.endIndex = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.initialCredit = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 0) result.readLocalShuffle = item.value !== 0n;
  }
  return result;
}

export function encodePbOpenStreamList({ shuffleKey, items }) {
  const parts = [pbString(1, shuffleKey)];
  for (const entry of items) {
    parts.push(pbString(2, entry.fileName));
    parts.push(pbVarint(3, entry.startIndex ?? 0));
    parts.push(pbVarint(4, entry.endIndex ?? 0x7fffffff));
    parts.push(pbVarint(5, entry.initialCredit ?? 0));
    parts.push(pbBool(6, Boolean(entry.readLocalShuffle)));
  }
  return Buffer.concat(parts);
}

export function decodePbOpenStreamList(bytes) {
  const result = { shuffleKey: '', fileName: [], startIndex: [], endIndex: [], initialCredit: [], readLocalShuffle: [] };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.shuffleKey = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 2) result.fileName.push(item.bytes.toString('utf8'));
    else if (item.field === 3 && item.wire === 0) result.startIndex.push(pbInt32(item.value));
    else if (item.field === 4 && item.wire === 0) result.endIndex.push(pbInt32(item.value));
    else if (item.field === 5 && item.wire === 0) result.initialCredit.push(pbInt32(item.value));
    else if (item.field === 6 && item.wire === 0) result.readLocalShuffle.push(item.value !== 0n);
  }
  return result;
}

export function encodePbStreamHandler({ streamId, numChunks = 0, chunkOffsets = [], fullPath = '' }) {
  const parts = [];
  if (streamId) parts.push(pbVarint(1, streamId));
  if (numChunks) parts.push(pbVarint(2, numChunks));
  for (const offset of chunkOffsets) parts.push(pbVarint(3, offset));
  if (fullPath) parts.push(pbString(4, fullPath));
  return Buffer.concat(parts);
}

export function decodePbStreamHandler(bytes) {
  const result = { streamId: 0n, numChunks: 0, chunkOffsets: [], fullPath: '' };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.streamId = pbInt64(item.value);
    else if (item.field === 2 && item.wire === 0) result.numChunks = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 0) result.chunkOffsets.push(pbInt64(item.value));
    else if (item.field === 3 && item.wire === 2) {
      let off = 0;
      while (off < item.bytes.length) {
        const next = readVarint(item.bytes, off);
        result.chunkOffsets.push(pbInt64(next.value));
        off = next.next;
      }
    } else if (item.field === 4 && item.wire === 2) result.fullPath = item.bytes.toString('utf8');
  }
  return result;
}

export function decodePbOpenStreamListResponse(bytes) {
  const opts = [];
  for (const item of decodeProto(bytes)) {
    if (item.field === 2 && item.wire === 2) {
      const opt = { status: 0, streamHandler: null, errorMsg: '' };
      for (const inner of decodeProto(item.bytes)) {
        if (inner.field === 1 && inner.wire === 0) opt.status = pbInt32(inner.value);
        else if (inner.field === 2 && inner.wire === 2) opt.streamHandler = decodePbStreamHandler(inner.bytes);
        else if (inner.field === 3 && inner.wire === 2) opt.errorMsg = inner.bytes.toString('utf8');
      }
      opts.push(opt);
    }
  }
  return opts;
}

export function encodePbChunkFetchRequest({ streamId, chunkIndex, offset = 0, len = 0x7fffffff }) {
  const slice = Buffer.concat([
    pbVarint(1, streamId),
    ...(chunkIndex ? [pbVarint(2, chunkIndex)] : []),
    ...(offset ? [pbVarint(3, offset)] : []),
    pbVarint(4, len),
  ]);
  return pbBytes(1, slice);
}

export function decodePbChunkFetchRequest(bytes) {
  const result = { streamId: 0n, chunkIndex: 0, offset: 0, len: 0x7fffffff };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) {
      for (const inner of decodeProto(item.bytes)) {
        if (inner.field === 1 && inner.wire === 0) result.streamId = pbInt64(inner.value);
        else if (inner.field === 2 && inner.wire === 0) result.chunkIndex = pbInt32(inner.value);
        else if (inner.field === 3 && inner.wire === 0) result.offset = pbInt32(inner.value);
        else if (inner.field === 4 && inner.wire === 0) result.len = pbInt32(inner.value);
      }
    }
  }
  return result;
}

export function encodePbPushDataHandShake({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0, numPartitions, bufferSize = 65536 }) {
  return Buffer.concat([
    ...(mode ? [pbVarint(1, mode)] : []),
    pbString(2, shuffleKey),
    pbString(3, partitionUniqueId),
    ...(attemptId ? [pbVarint(4, attemptId)] : []),
    pbVarint(5, numPartitions),
    pbVarint(6, bufferSize),
  ]);
}

export function decodePbPushDataHandShake(bytes) {
  const result = { mode: 0, shuffleKey: '', partitionUniqueId: '', attemptId: 0, numPartitions: 0, bufferSize: 0 };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.mode = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.shuffleKey = item.bytes.toString('utf8');
    else if (item.field === 3 && item.wire === 2) result.partitionUniqueId = item.bytes.toString('utf8');
    else if (item.field === 4 && item.wire === 0) result.attemptId = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.numPartitions = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 0) result.bufferSize = pbInt32(item.value);
  }
  return result;
}

export function encodePbRegionStart({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0, currentRegionIndex = 0, isBroadcast = false }) {
  return Buffer.concat([
    ...(mode ? [pbVarint(1, mode)] : []),
    pbString(2, shuffleKey),
    pbString(3, partitionUniqueId),
    ...(attemptId ? [pbVarint(4, attemptId)] : []),
    ...(currentRegionIndex ? [pbVarint(5, currentRegionIndex)] : []),
    ...(isBroadcast ? [pbBool(6, true)] : []),
  ]);
}

export function decodePbRegionStart(bytes) {
  const result = { mode: 0, shuffleKey: '', partitionUniqueId: '', attemptId: 0, currentRegionIndex: 0, isBroadcast: false };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.mode = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.shuffleKey = item.bytes.toString('utf8');
    else if (item.field === 3 && item.wire === 2) result.partitionUniqueId = item.bytes.toString('utf8');
    else if (item.field === 4 && item.wire === 0) result.attemptId = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.currentRegionIndex = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 0) result.isBroadcast = item.value !== 0n;
  }
  return result;
}

export function encodePbRegionFinish({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0 }) {
  return Buffer.concat([
    ...(mode ? [pbVarint(1, mode)] : []),
    pbString(2, shuffleKey),
    pbString(3, partitionUniqueId),
    ...(attemptId ? [pbVarint(4, attemptId)] : []),
  ]);
}

export function decodePbRegionFinish(bytes) {
  const result = { mode: 0, shuffleKey: '', partitionUniqueId: '', attemptId: 0 };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.mode = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.shuffleKey = item.bytes.toString('utf8');
    else if (item.field === 3 && item.wire === 2) result.partitionUniqueId = item.bytes.toString('utf8');
    else if (item.field === 4 && item.wire === 0) result.attemptId = pbInt32(item.value);
  }
  return result;
}

export function encodePbSegmentStart({ mode = 0, shuffleKey, partitionUniqueId, attemptId = 0, subPartitionId = 0, segmentId = 0 }) {
  return Buffer.concat([
    ...(mode ? [pbVarint(1, mode)] : []),
    pbString(2, shuffleKey),
    pbString(3, partitionUniqueId),
    ...(attemptId ? [pbVarint(4, attemptId)] : []),
    ...(subPartitionId ? [pbVarint(5, subPartitionId)] : []),
    ...(segmentId ? [pbVarint(6, segmentId)] : []),
  ]);
}

export function decodePbSegmentStart(bytes) {
  const result = { mode: 0, shuffleKey: '', partitionUniqueId: '', attemptId: 0, subPartitionId: 0, segmentId: 0 };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.mode = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) result.shuffleKey = item.bytes.toString('utf8');
    else if (item.field === 3 && item.wire === 2) result.partitionUniqueId = item.bytes.toString('utf8');
    else if (item.field === 4 && item.wire === 0) result.attemptId = pbInt32(item.value);
    else if (item.field === 5 && item.wire === 0) result.subPartitionId = pbInt32(item.value);
    else if (item.field === 6 && item.wire === 0) result.segmentId = pbInt32(item.value);
  }
  return result;
}

export function encodePbNotifyRequiredSegment({ streamId, requiredSegmentId = 0, subPartitionId = 0 }) {
  return Buffer.concat([
    pbVarint(1, streamId),
    ...(requiredSegmentId ? [pbVarint(2, requiredSegmentId)] : []),
    ...(subPartitionId ? [pbVarint(3, subPartitionId)] : []),
  ]);
}

export function decodePbNotifyRequiredSegment(bytes) {
  const result = { streamId: 0n, requiredSegmentId: 0, subPartitionId: 0 };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.streamId = pbInt64(item.value);
    else if (item.field === 2 && item.wire === 0) result.requiredSegmentId = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 0) result.subPartitionId = pbInt32(item.value);
  }
  return result;
}

export function encodePbPushMergedDataSplitPartitionInfo({ splitPartitionIndexes = [], statusCodes = [] }) {
  return Buffer.concat([
    ...splitPartitionIndexes.map(idx => pbVarint(1, idx)),
    ...statusCodes.map(code => pbVarint(2, code)),
  ]);
}

export function decodePbPushMergedDataSplitPartitionInfo(bytes) {
  const splitPartitionIndexes = [];
  const statusCodes = [];
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) splitPartitionIndexes.push(pbInt32(item.value));
    else if (item.field === 1 && item.wire === 2) {
      let off = 0;
      while (off < item.bytes.length) {
        const next = readVarint(item.bytes, off);
        splitPartitionIndexes.push(pbInt32(next.value));
        off = next.next;
      }
    } else if (item.field === 2 && item.wire === 0) statusCodes.push(pbInt32(item.value));
    else if (item.field === 2 && item.wire === 2) {
      let off = 0;
      while (off < item.bytes.length) {
        const next = readVarint(item.bytes, off);
        statusCodes.push(pbInt32(next.value));
        off = next.next;
      }
    }
  }
  return { splitPartitionIndexes, statusCodes };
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
  return Buffer.concat([pbVarint(1, streamId), pbVarint(2, credit)]);
}

export function encodePbBufferStreamEnd({ streamType, streamId }) {
  return Buffer.concat([
    ...(streamType ? [pbVarint(1, streamType)] : []),
    pbVarint(2, streamId),
  ]);
}

export function decodePbBufferStreamEnd(bytes) {
  const result = { streamType: 0, streamId: 0n };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.streamType = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 0) result.streamId = pbInt64(item.value);
  }
  return result;
}

export function encodePbSaslRequest({ method = '', authType = 2, payload = Buffer.alloc(0) }) {
  const parts = [];
  if (method) parts.push(pbString(1, method));
  if (authType) parts.push(pbVarint(2, authType));
  parts.push(pbBytes(3, payload));
  return Buffer.concat(parts);
}

export function decodePbSaslRequest(bytes) {
  const result = { method: '', authType: 0, payload: Buffer.alloc(0) };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.method = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.authType = pbInt32(item.value);
    else if (item.field === 3 && item.wire === 2) result.payload = Buffer.from(item.bytes);
  }
  return result;
}

export function decodePbApplicationMetaRequest(bytes) {
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) return { appId: item.bytes.toString('utf8') };
  }
  return { appId: '' };
}

export function encodePbApplicationMeta(appId, secret) {
  return Buffer.concat([pbString(1, appId), pbString(2, secret)]);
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
  const parts = [
    pbString(1, applicationId),
    pbVarint(2, shuffleId),
    ...partitionIdList.map(id => pbVarint(3, id)),
    pbString(4, hostname),
    ...(shouldReplicate ? [pbBool(5, true)] : []),
    pbString(6, requestId),
    ...(storageType ? [pbVarint(7, storageType)] : []),
    pbBytes(8, encodePbUserIdentifier()),
    ...(shouldRackAware ? [pbBool(9, true)] : []),
    ...(maxWorkers ? [pbVarint(10, maxWorkers)] : []),
    pbVarint(11, availableStorageTypes),
    ...(packed ? [pbBool(13, true)] : []),
    ...(tagsExpr ? [pbString(14, tagsExpr)] : []),
  ];
  return Buffer.concat(parts);
}

export function decodePbWorkerResource(bytes) {
  const result = { primaryPartitions: [], replicaPartitions: [], networkLocation: '' };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.primaryPartitions.push(decodePbPartitionLocation(item.bytes));
    else if (item.field === 2 && item.wire === 2) result.replicaPartitions.push(decodePbPartitionLocation(item.bytes));
    else if (item.field === 3 && item.wire === 2) result.networkLocation = item.bytes.toString('utf8');
  }
  return result;
}

export function decodePbRequestSlotsResponse(bytes) {
  const result = { status: 0, workerResource: {} };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) result.status = pbInt32(item.value);
    else if (item.field === 2 && item.wire === 2) {
      let key = '';
      let resource = null;
      for (const entry of decodeProto(item.bytes)) {
        if (entry.field === 1 && entry.wire === 2) key = entry.bytes.toString('utf8');
        else if (entry.field === 2 && entry.wire === 2) resource = decodePbWorkerResource(entry.bytes);
      }
      if (key && resource) result.workerResource[key] = resource;
    } else if (item.field === 3 && item.wire === 2) {
      let key = '';
      let packed = null;
      let networkLocation = '';
      for (const entry of decodeProto(item.bytes)) {
        if (entry.field === 1 && entry.wire === 2) key = entry.bytes.toString('utf8');
        else if (entry.field === 2 && entry.wire === 2) {
          for (const inner of decodeProto(entry.bytes)) {
            if (inner.field === 1 && inner.wire === 2) packed = decodePbPackedPartitionLocationsPair(inner.bytes);
            else if (inner.field === 2 && inner.wire === 2) networkLocation = inner.bytes.toString('utf8');
          }
        }
      }
      if (key && packed) {
        result.workerResource[key] = {
          primaryPartitions: packed.primaryLocations,
          replicaPartitions: packed.replicaLocations,
          networkLocation,
        };
      }
    }
  }
  return result;
}

export function encodePbUnregisterShuffle({ appId, shuffleId, requestId = `unreg-${Date.now()}` }) {
  return Buffer.concat([pbString(1, appId), pbVarint(2, shuffleId), pbString(3, requestId)]);
}

export function decodePbUnregisterShuffleResponse(bytes) {
  let status = 0;
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) status = pbInt32(item.value);
  }
  return { status };
}

export function encodePbApplicationLost({ appId, requestId = `lost-${Date.now()}` }) {
  return Buffer.concat([pbString(1, appId), pbString(2, requestId)]);
}

export function decodePbApplicationLostResponse(bytes) {
  let status = 0;
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) status = pbInt32(item.value);
  }
  return { status };
}

export function encodePbAuthenticationInitiationRequest({
  version = '1.0',
  authEnabled = true,
  saslMechanisms = [
    { mechanism: 'ANONYMOUS', authTypes: [1] },
    { mechanism: 'DIGEST-MD5', authTypes: [2] },
  ],
} = {}) {
  const parts = [pbString(1, version)];
  if (authEnabled) parts.push(pbBool(2, true));
  for (const item of saslMechanisms) {
    parts.push(
      pbBytes(
        3,
        Buffer.concat([pbString(1, item.mechanism), ...item.authTypes.map(authType => pbVarint(2, authType))]),
      ),
    );
  }
  return Buffer.concat(parts);
}

export function decodePbAuthenticationInitiationResponse(bytes) {
  const result = { version: '', authEnabled: false, saslMechanisms: [] };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.version = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 0) result.authEnabled = item.value !== 0n;
    else if (item.field === 3 && item.wire === 2) {
      const mech = { mechanism: '', authTypes: [] };
      for (const inner of decodeProto(item.bytes)) {
        if (inner.field === 1 && inner.wire === 2) mech.mechanism = inner.bytes.toString('utf8');
        else if (inner.field === 2 && inner.wire === 0) mech.authTypes.push(pbInt32(inner.value));
        else if (inner.field === 2 && inner.wire === 2) {
          let off = 0;
          while (off < inner.bytes.length) {
            const next = readVarint(inner.bytes, off);
            mech.authTypes.push(pbInt32(next.value));
            off = next.next;
          }
        }
      }
      result.saslMechanisms.push(mech);
    }
  }
  return result;
}

export function encodePbRegisterApplicationRequest({ id, secret }) {
  return Buffer.concat([pbString(1, id), pbString(2, secret)]);
}

export function decodePbRegisterApplicationResponse(bytes) {
  let status = false;
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 0) status = item.value !== 0n;
  }
  return { status };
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
