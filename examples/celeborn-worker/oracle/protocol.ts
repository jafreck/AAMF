import { createHash } from 'node:crypto';
import { endianness } from 'node:os';
import { crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type { Message, MessageInitShape } from '@bufbuild/protobuf';
import type { GenMessage } from '@bufbuild/protobuf/codegenv2';
import {
  MessageType,
  PbPackedPartitionLocationsPairSchema,
  PbRequestSlotsResponseSchema,
  PbReserveSlotsSchema,
  PbWorkerStatus_State,
  StreamType,
  WorkerEventType,
  create,
  fromBinary,
  toBinary,
  type PbPackedPartitionLocationsPair,
  type PbPartitionLocation,
  type PbReserveSlots,
  type PbStorageInfo,
  type PbWorkerResource,
} from './generated/transport-messages.mjs';

export * from './generated/transport-messages.mjs';

export function encodeProto<T extends Message>(
  schema: GenMessage<T>,
  init?: NoInfer<MessageInitShape<GenMessage<T>>>,
): Buffer {
  return Buffer.from(toBinary(schema, create(schema, init)));
}

export { fromBinary as decodeProto };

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

export const FRAME_TYPE_NAME: Record<number, string> = Object.freeze(
  Object.fromEntries(Object.entries(FRAME_TYPE).map(([name, value]) => [value, name])),
);

function numericEnum(enumObj: Record<string, string | number>): Readonly<Record<string, number>> {
  const entries: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(enumObj)) {
    if (typeof value === 'number') {
      entries.push([key, value]);
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

function upperSnakeEnum(enumObj: Record<string, string | number>): Readonly<Record<string, number>> {
  const entries: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(enumObj)) {
    if (typeof value === 'number') {
      entries.push([
        key
          .replaceAll('GraceFul', 'Graceful')
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .toUpperCase(),
        value,
      ]);
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

export const MESSAGE_TYPE: Readonly<Record<string, number>> = numericEnum(MessageType);

export const MESSAGE_TYPE_NAME: Record<number, string> = Object.freeze(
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
} as const);

export const STATUS_CODE_NAME: Record<number, string> = Object.freeze(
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

export const STREAM_TYPE: Readonly<Record<string, number>> = upperSnakeEnum(StreamType);

export const WORKER_EVENT_TYPE: Readonly<Record<string, number>> = upperSnakeEnum(WorkerEventType);

export const WORKER_STATE: Readonly<Record<string, number>> = upperSnakeEnum(PbWorkerStatus_State);

export const RPC_ENDPOINT = Object.freeze({
  VERIFIER: 'endpoint-verifier',
  MASTER: 'MasterEndpoint',
  MASTER_INTERNAL: 'MasterInternalEndpoint',
  WORKER: 'WorkerEndpoint',
  WORKER_INTERNAL: 'WorkerInternalEndpoint',
} as const);

export interface StorageInfoInit {
  type?: number;
  mountPoint?: string;
  finalResult?: boolean;
  filePath?: string;
  availableStorageTypes?: number;
  fileSize?: bigint | number;
  chunkOffsets?: ReadonlyArray<bigint | number>;
}

export interface PartitionLocationInit {
  mode?: number;
  id?: number;
  epoch?: number;
  host?: string;
  rpcPort?: number;
  pushPort?: number;
  fetchPort?: number;
  replicatePort?: number;
  peer?: PartitionLocationInit | null;
  storageInfo?: StorageInfoInit | null;
  mapIdBitmap?: Uint8Array | null;
}

export interface UnpackedStorageInfo {
  type: number;
  mountPoint: string;
  availableStorageTypes: number;
}

export interface UnpackedPartitionLocation {
  id: number;
  epoch: number;
  mode: number;
  host: string;
  rpcPort: number;
  pushPort: number;
  fetchPort: number;
  replicatePort: number;
  peer: UnpackedPartitionLocation | null;
  storageInfo: UnpackedStorageInfo;
}

export interface NullablePartitionLocation extends Omit<PbPartitionLocation, 'peer' | 'storageInfo'> {
  peer: NullablePartitionLocation | null;
  storageInfo: PbStorageInfo | null;
}

export type DecodedPartitionLocation = NullablePartitionLocation | UnpackedPartitionLocation;

export interface UnpackedPartitionLocationsPair {
  primaryLocations: UnpackedPartitionLocation[];
  replicaLocations: UnpackedPartitionLocation[];
}

export interface ReserveSlotsInit {
  applicationId: string;
  shuffleId: number;
  primaryLocations?: PartitionLocationInit[];
  replicaLocations?: PartitionLocationInit[];
  packedLocations?: PartitionLocationInit[] | null;
  splitThreshold?: bigint | number;
  splitMode?: number;
  partitionType?: number;
  rangeReadFilter?: boolean;
  pushDataTimeout?: bigint | number;
  partitionSplitEnabled?: boolean;
  availableStorageTypes?: number;
  isSegmentGranularityVisible?: boolean;
}

export interface DecodedReserveSlots extends Omit<PbReserveSlots, 'primaryLocations' | 'replicaLocations'> {
  primaryLocations: DecodedPartitionLocation[];
  replicaLocations: DecodedPartitionLocation[];
}

export interface DecodedWorkerResource {
  primaryPartitions: DecodedPartitionLocation[];
  replicaPartitions: DecodedPartitionLocation[];
  networkLocation: string;
  $typeName?: 'PbWorkerResource';
  $unknown?: PbWorkerResource['$unknown'];
}

export interface DecodedRequestSlotsResponse {
  status: number;
  workerResource: Record<string, DecodedWorkerResource>;
}

export interface DecodedFrame {
  frameType: number;
  frameName: string;
  message: Buffer;
  body: Buffer;
}

export interface DecodedLengthPrefixedString {
  value: string;
  next: number;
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

export interface DecodedTransportMessage {
  messageType: number;
  messageTypeName: string;
  payload: Buffer;
}

export interface JavaFieldDesc {
  typeCode: string;
  fieldName: string;
  className: JavaValue;
}

export interface JavaClassDesc {
  name: string;
  suid: bigint;
  flags: number;
  fields: JavaFieldDesc[];
  superDesc: JavaClassDesc | null;
}

export interface JavaEnumValue {
  kind: 'enum';
  className: string;
  value: JavaValue;
}

export interface JavaObjectValue {
  kind: 'object';
  className: string;
  fields: Record<string, JavaValue>;
}

export type JavaValue =
  | null
  | undefined
  | string
  | number
  | bigint
  | boolean
  | Uint8Array
  | JavaValue[]
  | JavaEnumValue
  | JavaObjectValue
  | JavaClassDesc;

export type RpcContent =
  | { kind: 'empty' }
  | ({ kind: 'transport'; serdeVersion: string } & DecodedTransportMessage)
  | { kind: 'check-existence'; name: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'rpc-failure'; cause: JavaValue }
  | { kind: 'java-object'; object: JavaValue };

export interface NettyRpcRequestParams {
  senderHost?: string;
  senderPort?: number | null;
  receiverHost?: string;
  receiverPort?: number | null;
  endpoint: string;
  content: Buffer;
}

export interface DecodedNettyRpcRequest {
  senderHost: string | null;
  senderPort: number | null;
  receiverHost: string | null;
  receiverPort: number | null;
  endpoint: string;
  contentBytes: Buffer;
  content: RpcContent;
}

export interface CelebornBatch {
  mapId: number;
  attemptId: number;
  batchId: number;
  payload: Buffer;
}

export interface DigestMd5Response {
  response: string;
  expectedRspauth: string;
}

export interface PrometheusSample {
  name: string;
  labels: string;
  value: number | string;
}

export function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function withNullableLoc(loc: PbPartitionLocation): NullablePartitionLocation {
  return {
    ...loc,
    peer: loc.peer ? withNullableLoc(loc.peer) : null,
    storageInfo: loc.storageInfo ?? null,
  };
}

function unpackPartitionLocationsPair(
  pair: PbPackedPartitionLocationsPair | undefined,
): UnpackedPartitionLocationsPair {
  const loc = pair?.locations;
  if (!loc) return { primaryLocations: [], replicaLocations: [] };
  const ids = loc.ids;
  const epoches = loc.epoches;
  const workerIds = loc.workerIds;
  const workerIdsSet = loc.workerIdsSet;
  const types = loc.types;
  const mountPoints = loc.mountPoints;
  const mountPointsSet = loc.mountPointsSet;
  const availableStorageTypes = loc.availableStorageTypes;
  const modes = loc.modes;
  const peerIndexes = pair.peerIndexes;
  const inputLocationSize = pair.inputLocationSize;

  const all: UnpackedPartitionLocation[] = ids.map((id, idx) => {
    const workerSpec = workerIdsSet[workerIds[idx]] ?? '127.0.0.1:0:0:0:0';
    const [host = '127.0.0.1', rpc = '0', push = '0', fetch = '0', replicate = '0'] = workerSpec.split(':');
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
  const primaryLocations: UnpackedPartitionLocation[] = [];
  const replicaLocations: UnpackedPartitionLocation[] = [];
  for (let i = 0; i < inputLocationSize && i < all.length; i += 1) {
    if (all[i].mode === 1) replicaLocations.push(all[i]);
    else primaryLocations.push(all[i]);
  }
  return { primaryLocations, replicaLocations };
}

function encodeStorageInfoObj(info: StorageInfoInit = {}): MessageInitShape<GenMessage<PbStorageInfo>> {
  return {
    type: info.type ?? 0,
    mountPoint: info.mountPoint ?? '',
    finalResult: Boolean(info.finalResult),
    filePath: info.filePath ?? '',
    availableStorageTypes: info.availableStorageTypes ?? 0,
    fileSize: BigInt(info.fileSize ?? 0),
    chunkOffsets: (info.chunkOffsets ?? []).map((offset) => BigInt(offset)),
  };
}

function encodePartitionLocationObj(loc: PartitionLocationInit): MessageInitShape<GenMessage<PbPartitionLocation>> {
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

export function decodeLengthPrefixedString(buffer: Buffer, offset: number): DecodedLengthPrefixedString {
  const length = buffer.readInt32BE(offset);
  const start = offset + 4;
  return { value: buffer.toString('utf8', start, start + length), next: start + length };
}

export function encodeRpcRequestFrame(requestId: bigint | number, body: Buffer): Buffer {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(requestId), 0);
  msg.writeInt32BE(body.length, 8);
  return encodeFrame(FRAME_TYPE.RPC_REQUEST, msg, body);
}

export function decodeRpcRequestFrame(frameBytes: Buffer): DecodedRpcFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_REQUEST) {
    throw new Error(`Expected RPC_REQUEST, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const bodyLen = decoded.message.readInt32BE(8);
  return { requestId, bodyLen, body: decoded.body };
}

export function encodeRpcResponseFrame(requestId: bigint | number, body: Buffer): Buffer {
  const msg = Buffer.alloc(12);
  msg.writeBigInt64BE(BigInt(requestId), 0);
  msg.writeInt32BE(body.length, 8);
  return encodeFrame(FRAME_TYPE.RPC_RESPONSE, msg, body);
}

export function decodeRpcResponseFrame(frameBytes: Buffer): DecodedRpcFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    throw new Error(`Expected RPC_RESPONSE, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const bodyLen = decoded.message.readInt32BE(8);
  return { requestId, bodyLen, body: decoded.body };
}

export function encodeRpcFailureFrame(requestId: bigint | number, errorString: string): Buffer {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigInt64BE(BigInt(requestId), 0);
  const msg = Buffer.concat([idBuf, encodeLengthPrefixedString(errorString)]);
  return encodeFrame(FRAME_TYPE.RPC_FAILURE, msg);
}

export function decodeRpcFailureFrame(frameBytes: Buffer): DecodedRpcFailureFrame {
  const decoded = decodeFrame(frameBytes);
  if (decoded.frameType !== FRAME_TYPE.RPC_FAILURE) {
    throw new Error(`Expected RPC_FAILURE, got ${decoded.frameName}`);
  }
  const requestId = decoded.message.readBigInt64BE(0);
  const { value: errorString } = decodeLengthPrefixedString(decoded.message, 8);
  return { requestId, errorString };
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
  const msg = Buffer.concat([
    head,
    encodeLengthPrefixedString(shuffleKey),
    encodeLengthPrefixedString(partitionUniqueId),
  ]);
  return encodeFrame(FRAME_TYPE.PUSH_DATA, msg, body);
}

export function decodePushDataFrame(frameBytes: Buffer): DecodedPushDataFrame {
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

export function decodePushMergedDataFrame(frameBytes: Buffer): DecodedPushMergedDataFrame {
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
  return { requestId, mode, shuffleKey: shuffle.value, partitionUniqueIds, batchOffsets, body: decoded.body };
}

export function encodeChunkFetchRequestFrame({
  streamId,
  chunkIndex,
  offset = 0,
  len = 0x7fffffff,
}: ChunkFetchFrameParams): Buffer {
  const msg = Buffer.alloc(20);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(chunkIndex, 8);
  msg.writeInt32BE(offset, 12);
  msg.writeInt32BE(len, 16);
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_REQUEST, msg);
}

export function decodeChunkFetchRequestFrame(frameBytes: Buffer): DecodedChunkFetchRequestFrame {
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

export function encodeChunkFetchSuccessFrame(
  { streamId, chunkIndex, offset = 0, len = 0x7fffffff }: ChunkFetchFrameParams,
  body: Buffer,
): Buffer {
  const msg = Buffer.alloc(20);
  msg.writeBigInt64BE(BigInt(streamId), 0);
  msg.writeInt32BE(chunkIndex, 8);
  msg.writeInt32BE(offset, 12);
  msg.writeInt32BE(len, 16);
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_SUCCESS, msg, body);
}

export function encodeChunkFetchFailureFrame(
  { streamId, chunkIndex, offset = 0, len = 0x7fffffff }: ChunkFetchFrameParams,
  errorString: string,
): Buffer {
  const head = Buffer.alloc(20);
  head.writeBigInt64BE(BigInt(streamId), 0);
  head.writeInt32BE(chunkIndex, 8);
  head.writeInt32BE(offset, 12);
  head.writeInt32BE(len, 16);
  return encodeFrame(FRAME_TYPE.CHUNK_FETCH_FAILURE, Buffer.concat([head, encodeLengthPrefixedString(errorString)]));
}

export function decodeChunkFetchSuccessFrame(frameBytes: Buffer): DecodedChunkFetchSuccessFrame {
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

export function decodeChunkFetchFailureFrame(frameBytes: Buffer): DecodedChunkFetchFailureFrame {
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
  const errorMessage = decoded.message.subarray(12, 12 + Math.max(0, msgLen)).toString('utf8');
  return { streamId, errorMessage };
}

export function encodeTransportMessage(messageType: number, payload: Uint8Array): Buffer {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(8);
  header.writeInt32BE(messageType, 0);
  header.writeInt32BE(buf.length, 4);
  return Buffer.concat([header, buf]);
}

export function encodeV2TransportMessage(messageType: number, payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([0xff]), encodeTransportMessage(messageType, payload)]);
}

export function decodeTransportMessage(buffer: Buffer): DecodedTransportMessage {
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

function writeJavaUtf(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const out = Buffer.alloc(2 + bytes.length);
  out.writeUInt16BE(bytes.length, 0);
  bytes.copy(out, 2);
  return out;
}

function readJavaUtf(buffer: Buffer, offset: number): DecodedLengthPrefixedString {
  const length = buffer.readUInt16BE(offset);
  const start = offset + 2;
  return { value: buffer.toString('utf8', start, start + length), next: start + length };
}

function writeJavaInt64(value: bigint | number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigInt64BE(BigInt(value), 0);
  return out;
}

function writeJavaInt32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value, 0);
  return out;
}

function writeJavaInt16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value, 0);
  return out;
}

function writeJavaString(text: string): Buffer {
  return Buffer.concat([Buffer.from([0x74]), writeJavaUtf(text)]);
}

const JAVA_STREAM_HEADER = Buffer.from([0xac, 0xed, 0x00, 0x05]);
const TRANSPORT_MESSAGE_SUID = -3259000920699629773n;
const BYTE_ARRAY_SUID = -5984413125824719648n;
const CHECK_EXISTENCE_SUID = 492543523453n;
const JAVA_BOOLEAN_SUID = -3665804199014368530n;

export function encodeJavaTransportMessage(messageType: number, payload: Uint8Array): Buffer {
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

export function encodeJavaCheckExistence(endpointName: string): Buffer {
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

export function encodeJavaBoolean(value: boolean): Buffer {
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

function isJavaClassDesc(value: JavaValue): value is JavaClassDesc {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Buffer.isBuffer(value) &&
    !Array.isArray(value) &&
    !('kind' in value)
  );
}

function isJavaObjectValue(value: JavaValue): value is JavaObjectValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Buffer.isBuffer(value) &&
    !Array.isArray(value) &&
    'kind' in value &&
    value.kind === 'object'
  );
}

function isJavaEnumValue(value: JavaValue): value is JavaEnumValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Buffer.isBuffer(value) &&
    !Array.isArray(value) &&
    'kind' in value &&
    value.kind === 'enum'
  );
}

class JavaReader {
  private readonly buffer: Buffer;
  offset: number;
  private readonly handles: JavaValue[];

  constructor(buffer: Buffer) {
    this.buffer = buffer;
    this.offset = 0;
    this.handles = [];
  }

  private readU8(): number {
    if (this.offset >= this.buffer.length) throw new Error('Unexpected EOF in Java stream');
    const value = this.buffer[this.offset];
    this.offset += 1;
    return value;
  }

  private readU16(): number {
    if (this.offset + 2 > this.buffer.length) throw new Error('Unexpected EOF reading u16');
    const value = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  private readI32(): number {
    if (this.offset + 4 > this.buffer.length) throw new Error('Unexpected EOF reading i32');
    const value = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  private readI64(): bigint {
    if (this.offset + 8 > this.buffer.length) throw new Error('Unexpected EOF reading i64');
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  private readBytes(length: number): Buffer {
    if (this.offset + length > this.buffer.length) throw new Error('Unexpected EOF reading bytes');
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  private readUtf(): string {
    const length = this.readU16();
    return this.readBytes(length).toString('utf8');
  }

  private addHandle<T extends JavaValue>(value: T): T {
    this.handles.push(value);
    return value;
  }

  private readClassDesc(): JavaClassDesc | null {
    const tc = this.readU8();
    if (tc === 0x70) return null;
    if (tc === 0x71) {
      const handle = this.readI32() - 0x7e0000;
      const resolved = this.handles[handle];
      if (!isJavaClassDesc(resolved)) {
        throw new Error(`Java classDesc handle 0x${(handle + 0x7e0000).toString(16)} did not reference a class descriptor`);
      }
      return resolved;
    }
    if (tc !== 0x72) throw new Error(`Unsupported Java classDesc tc=0x${tc.toString(16)}`);
    const name = this.readUtf();
    const suid = this.readI64();
    const flags = this.readU8();
    const fieldCount = this.readU16();
    const desc: JavaClassDesc = { name, suid, flags, fields: [], superDesc: null };
    this.addHandle(desc);
    for (let i = 0; i < fieldCount; i += 1) {
      const typeCode = String.fromCharCode(this.readU8());
      const fieldName = this.readUtf();
      let className: JavaValue = null;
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

  private readFieldValue(field: JavaFieldDesc): JavaValue {
    switch (field.typeCode) {
      case 'B':
        return this.readU8();
      case 'Z':
        return this.readU8() !== 0;
      case 'C':
      case 'S':
        return this.readU16();
      case 'I':
      case 'F':
        return this.readI32();
      case 'J':
      case 'D':
        return this.readI64();
      case 'L':
      case '[':
        return this.readObject();
      default:
        throw new Error(`Unsupported Java field type ${field.typeCode}`);
    }
  }

  readObject(): JavaValue {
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
      if (!desc) throw new Error('Java enum missing class descriptor');
      const entry: JavaEnumValue = { kind: 'enum', className: desc.name, value: null };
      this.addHandle(entry);
      entry.value = this.readObject();
      return entry;
    }
    if (tc === 0x75) {
      const desc = this.readClassDesc();
      if (!desc) throw new Error('Java array missing class descriptor');
      const length = this.readI32();
      if (desc.name === '[B') return this.addHandle(Buffer.from(this.readBytes(length)));
      const items: JavaValue[] = [];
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
      if (!desc) throw new Error('Java object missing class descriptor');
      const hierarchy: JavaClassDesc[] = [];
      for (let current: JavaClassDesc | null = desc; current; current = current.superDesc) hierarchy.unshift(current);
      const instance: JavaObjectValue = { kind: 'object', className: desc.name, fields: {} };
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

export function decodeJavaObject(buffer: Buffer): JavaValue {
  if (buffer.length < 4 || buffer.readUInt32BE(0) !== 0xaced0005) {
    throw new Error('Missing Java ObjectOutputStream magic header 0xaced0005');
  }
  const reader = new JavaReader(buffer);
  reader.offset = 4;
  return reader.readObject();
}

export function decodeRpcContent(buffer: Buffer): RpcContent {
  if (buffer.length === 0) return { kind: 'empty' };
  if (buffer[0] === 0xff) {
    const tm = decodeTransportMessage(buffer.subarray(1));
    return { kind: 'transport', serdeVersion: 'V2', ...tm };
  }
  if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0xaced0005) {
    const obj = decodeJavaObject(buffer);
    if (isJavaObjectValue(obj) && obj.className === 'org.apache.celeborn.common.network.protocol.TransportMessage') {
      const messageType = typeof obj.fields.messageTypeValue === 'number' ? obj.fields.messageTypeValue : 0;
      const payload = Buffer.isBuffer(obj.fields.payload) ? obj.fields.payload : Buffer.alloc(0);
      const serdeField = obj.fields.serdeVersion;
      const serdeVersion = isJavaEnumValue(serdeField) && typeof serdeField.value === 'string' ? serdeField.value : 'V1';
      return {
        kind: 'transport',
        serdeVersion,
        messageType,
        messageTypeName: MESSAGE_TYPE_NAME[messageType] ?? `UNKNOWN(${messageType})`,
        payload,
      };
    }
    if (isJavaObjectValue(obj) && obj.className.endsWith('RpcEndpointVerifier$CheckExistence')) {
      return { kind: 'check-existence', name: typeof obj.fields.name === 'string' ? obj.fields.name : '' };
    }
    if (isJavaObjectValue(obj) && obj.className === 'java.lang.Boolean') {
      return { kind: 'boolean', value: Boolean(obj.fields.value) };
    }
    if (isJavaObjectValue(obj) && obj.className.endsWith('RpcFailure')) {
      return { kind: 'rpc-failure', cause: obj.fields.e };
    }
    return { kind: 'java-object', object: obj };
  }
  const tm = decodeTransportMessage(buffer);
  return { kind: 'transport', serdeVersion: 'RAW', ...tm };
}

export function encodeNettyRpcRequest({
  senderHost = '127.0.0.1',
  senderPort = null,
  receiverHost = '127.0.0.1',
  receiverPort,
  endpoint,
  content,
}: NettyRpcRequestParams): Buffer {
  const parts: Buffer[] = [];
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

export function decodeNettyRpcRequest(body: Buffer): DecodedNettyRpcRequest {
  let offset = 0;
  let senderHost: string | null = null;
  let senderPort: number | null = null;
  if (body[offset] === 1) {
    offset += 1;
    const host = readJavaUtf(body, offset);
    senderHost = host.value;
    senderPort = body.readInt32BE(host.next);
    offset = host.next + 4;
  } else {
    offset += 1;
  }
  let receiverHost: string | null = null;
  let receiverPort: number | null = null;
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

function buildPackedPartitionLocationsPairObj(
  inputLocations: PartitionLocationInit[],
): MessageInitShape<GenMessage<PbPackedPartitionLocationsPair>> {
  const peers: PartitionLocationInit[] = [];
  for (const loc of inputLocations) {
    if (loc.peer) peers.push(loc.peer);
  }
  const all = [...inputLocations, ...peers];
  const workerIdsSet: string[] = [];
  const workerIdIndex = new Map<string, number>();
  const mountPointsSet: string[] = [];
  const mountPointIndex = new Map<string, number>();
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
  const ids: number[] = [];
  const epoches: number[] = [];
  const workerIds: number[] = [];
  const mapIdBitMap: Uint8Array[] = [];
  const types: number[] = [];
  const mountPoints: number[] = [];
  const finalResult: boolean[] = [];
  const filePaths: string[] = [];
  const availableStorageTypes: number[] = [];
  const modes: number[] = [];
  const fileSizes: bigint[] = [];
  const chunksOffsets: Array<{ chunkOffset: bigint[] }> = [];
  const peerIndexes: number[] = [];
  for (const loc of all) {
    const wid = `${loc.host}:${loc.rpcPort}:${loc.pushPort}:${loc.fetchPort}:${loc.replicatePort}`;
    const mp = loc.storageInfo?.mountPoint ?? '';
    const si = loc.storageInfo ?? {};
    ids.push(loc.id ?? 0);
    epoches.push(loc.epoch ?? 0);
    workerIds.push(workerIdIndex.get(wid) ?? 0);
    mapIdBitMap.push(loc.mapIdBitmap ? Buffer.from(loc.mapIdBitmap) : Buffer.alloc(0));
    types.push(si.type ?? STORAGE_TYPE.HDD);
    mountPoints.push(mountPointIndex.get(mp) ?? 0);
    finalResult.push(Boolean(si.finalResult));
    filePaths.push(si.filePath ?? '');
    availableStorageTypes.push(si.availableStorageTypes ?? STORAGE_MASK.LOCAL_DISK);
    modes.push(loc.mode ?? 0);
    fileSizes.push(BigInt(si.fileSize ?? 0));
    chunksOffsets.push({ chunkOffset: (si.chunkOffsets ?? []).map((offset) => BigInt(offset)) });
    const peerIdx = loc.peer ? all.indexOf(loc.peer) : 0x7fffffff;
    peerIndexes.push(peerIdx >= 0 ? peerIdx : 0x7fffffff);
  }
  return {
    locations: {
      ids,
      epoches,
      workerIds,
      workerIdsSet,
      mapIdBitMap,
      types,
      mountPoints,
      mountPointsSet,
      finalResult,
      filePaths,
      availableStorageTypes,
      modes,
      fileSizes,
      chunksOffsets,
    },
    peerIndexes,
    inputLocationSize: inputLocations.length,
  };
}

export const encodePbPackedPartitionLocationsPair = (inputLocations: PartitionLocationInit[]): Buffer =>
  encodeProto(PbPackedPartitionLocationsPairSchema, buildPackedPartitionLocationsPairObj(inputLocations));

export const decodePbPackedPartitionLocationsPair = (bytes: Uint8Array): UnpackedPartitionLocationsPair =>
  unpackPartitionLocationsPair(fromBinary(PbPackedPartitionLocationsPairSchema, bytes));

export const encodePbReserveSlots = ({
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
}: ReserveSlotsInit): Buffer =>
  encodeProto(PbReserveSlotsSchema, {
    applicationId,
    shuffleId,
    primaryLocations: primaryLocations.map(encodePartitionLocationObj),
    replicaLocations: replicaLocations.map(encodePartitionLocationObj),
    splitThreshold: BigInt(splitThreshold),
    splitMode,
    partitionType,
    rangeReadFilter: Boolean(rangeReadFilter),
    userIdentifier: { tenantId: 'default', name: 'oracle' },
    pushDataTimeout: BigInt(pushDataTimeout),
    partitionSplitEnabled: Boolean(partitionSplitEnabled),
    availableStorageTypes,
    ...(packedLocations ? { partitionLocationsPair: buildPackedPartitionLocationsPairObj(packedLocations) } : {}),
    isSegmentGranularityVisible: Boolean(isSegmentGranularityVisible),
  });

export function decodePbReserveSlots(bytes: Uint8Array): DecodedReserveSlots {
  const msg = fromBinary(PbReserveSlotsSchema, bytes);
  let primaryLocations: DecodedPartitionLocation[] = msg.primaryLocations.map(withNullableLoc);
  let replicaLocations: DecodedPartitionLocation[] = msg.replicaLocations.map(withNullableLoc);
  if (msg.partitionLocationsPair && primaryLocations.length === 0 && replicaLocations.length === 0) {
    const unpacked = unpackPartitionLocationsPair(msg.partitionLocationsPair);
    primaryLocations = unpacked.primaryLocations;
    replicaLocations = unpacked.replicaLocations;
  }
  return { ...msg, primaryLocations, replicaLocations };
}

export function encodeRoaringBitmap(values: Iterable<number>): Buffer {
  const unique = new Set<number>();
  for (const v of values) unique.add(v >>> 0);
  const sorted = [...unique].sort((a, b) => a - b);
  if (sorted.length === 0) {
    const empty = Buffer.alloc(8);
    empty.writeUInt32LE(12346, 0);
    empty.writeUInt32LE(0, 4);
    return empty;
  }
  const byHigh = new Map<number, number[]>();
  for (const val of sorted) {
    const high = val >>> 16;
    const low = val & 0xffff;
    let bucket = byHigh.get(high);
    if (!bucket) {
      bucket = [];
      byHigh.set(high, bucket);
    }
    bucket.push(low);
  }
  const keys = [...byHigh.keys()].sort((a, b) => a - b);
  const size = keys.length;
  const header = Buffer.alloc(8 + size * 8);
  header.writeUInt32LE(12346, 0);
  header.writeUInt32LE(size, 4);
  const containers: Buffer[] = [];
  let offset = 8 + size * 8;
  for (let i = 0; i < size; i += 1) {
    const key = keys[i];
    const lows = byHigh.get(key) ?? [];
    header.writeUInt16LE(key, 8 + i * 4);
    header.writeUInt16LE(lows.length - 1, 8 + i * 4 + 2);
    header.writeUInt32LE(offset, 8 + size * 4 + i * 4);
    const cBuf = Buffer.alloc(lows.length * 2);
    for (let j = 0; j < lows.length; j += 1) cBuf.writeUInt16LE(lows[j], j * 2);
    containers.push(cBuf);
    offset += cBuf.length;
  }
  return Buffer.concat([header, ...containers]);
}

export function decodeRoaringBitmap(bytes: Uint8Array): Set<number> {
  const buf = Buffer.from(bytes);
  const out = new Set<number>();
  if (buf.length < 4) throw new Error(`RoaringBitmap too short: ${buf.length}`);
  const cookieRaw = buf.readUInt32LE(0);
  const hasRuns = (cookieRaw & 0xffff) === 12347;
  if (!hasRuns && cookieRaw !== 12346) {
    throw new Error(`Invalid RoaringBitmap cookie: 0x${cookieRaw.toString(16)}`);
  }
  let size = 0;
  let pos = 4;
  let runBitset: Uint8Array | null = null;
  if (hasRuns) {
    size = (cookieRaw >>> 16) + 1;
    const bitsetBytes = Math.ceil(size / 8);
    runBitset = buf.subarray(pos, pos + bitsetBytes);
    pos += bitsetBytes;
  } else {
    size = buf.readUInt32LE(pos);
    pos += 4;
  }
  const descriptors: Array<{ key: number; card: number; isRun: boolean }> = [];
  for (let i = 0; i < size; i += 1) {
    const key = buf.readUInt16LE(pos);
    const card = buf.readUInt16LE(pos + 2) + 1;
    descriptors.push({ key, card, isRun: Boolean(runBitset && (runBitset[i >> 3] & (1 << (i & 7)))) });
    pos += 4;
  }
  const offsets: number[] = [];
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

export function decodePbRequestSlotsResponse(bytes: Uint8Array): DecodedRequestSlotsResponse {
  const msg = fromBinary(PbRequestSlotsResponseSchema, bytes);
  const workerResource: Record<string, DecodedWorkerResource> = {};
  for (const [key, res] of Object.entries(msg.workerResource)) {
    workerResource[key] = {
      ...res,
      primaryPartitions: res.primaryPartitions.map(withNullableLoc),
      replicaPartitions: res.replicaPartitions.map(withNullableLoc),
    };
  }
  for (const [key, packed] of Object.entries(msg.packedWorkerResource)) {
    const unpacked = unpackPartitionLocationsPair(packed.locationPairs);
    workerResource[key] = {
      primaryPartitions: unpacked.primaryLocations,
      replicaPartitions: unpacked.replicaLocations,
      networkLocation: packed.networkLocation,
    };
  }
  return { status: msg.status, workerResource };
}

const HOST_IS_BE = endianness() === 'BE';

export function buildBatch(mapId: number, attemptId: number, batchId: number, payload: Buffer): Buffer {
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

export function parseBatches(buffer: Buffer): CelebornBatch[] {
  const batches: CelebornBatch[] = [];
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

export function buildMapRecord(partitionId: number, attemptId: number, batchId: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(16);
  header.writeInt32BE(partitionId, 0);
  header.writeInt32BE(attemptId, 4);
  header.writeInt32BE(batchId, 8);
  header.writeInt32BE(payload.length, 12);
  return Buffer.concat([header, payload]);
}

export function deterministicPayload(tag: string, length: number): Buffer {
  const seed = Buffer.from(`celeborn-oracle:${tag}:`, 'utf8');
  const chunks: Buffer[] = [seed];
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

export function xxhash32(buffer: Buffer, seed = 0x9747b28c): number {
  const P1 = 2654435761;
  const P2 = 2246822519;
  const P3 = 3266489917;
  const P4 = 668265263;
  const P5 = 374761393;
  const rotl = (v: number, r: number): number => ((v << r) | (v >>> (32 - r))) >>> 0;
  const mul = (a: number, b: number): number => Math.imul(a, b) >>> 0;
  let h32: number;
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

export function lz4CompressRawBlock(input: Buffer): Uint8Array | null {
  if (input.length < 13) return null;
  const table = new Int32Array(1 << 14).fill(-1);
  const out: number[] = [];
  let anchor = 0;
  let pos = 0;
  const limit = input.length - 5;
  const matchLimit = input.length - 12;
  const emitLength = (value: number): void => {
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

export function lz4DecompressRawBlock(input: Buffer, expectedLen: number): Buffer {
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
      let add: number;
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
      let add: number;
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

export function encodeCelebornLz4Block(plain: Buffer): Buffer {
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

export function decodeCelebornLz4Block(block: Buffer): Buffer {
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

export function encodeCelebornZstdBlock(plain: Buffer): Buffer {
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

export function decodeCelebornZstdBlock(block: Buffer): Buffer {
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

export function computeDigestMd5Response(challenge: string, appId: string, secret: string): DigestMd5Response {
  const attributes: Record<string, string> = {};
  const pattern = /([a-zA-Z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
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

export function parsePrometheusMetrics(text: string): PrometheusSample[] {
  const samples: PrometheusSample[] = [];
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

export function formatByteDiff(expected: Uint8Array, actual: Uint8Array, label = 'bytes'): string {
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

export function summarizeFrame(frameBytes: Buffer): string {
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
    const message = error instanceof Error ? error.message : String(error);
    return `UNPARSABLE_FRAME(${frameBytes.length}B: ${message})`;
  }
}
