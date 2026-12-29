import { create, fromBinary, toBinary, type Message, type MessageInitShape } from '@bufbuild/protobuf';
import type { GenMessage } from '@bufbuild/protobuf/codegenv2';
import {
  PbPackedPartitionLocationsPairSchema,
  PbPartitionLocationSchema,
  PbRequestSlotsResponseSchema,
  PbReserveSlotsSchema,
  type PbPackedPartitionLocationsPair,
  type PbPartitionLocation,
  type PbReserveSlots,
} from '../generated/TransportMessages_pb.js';
import {
  FRAME_TYPE,
  PARTITION_TYPE,
  SPLIT_MODE,
  STATUS_CODE_NAME,
  STORAGE_MASK,
  STORAGE_TYPE,
  decodeChunkFetchFailureFrame,
  decodeFrame,
  decodeRpcFailureFrame,
  decodeRpcResponseFrame,
} from './frame.ts';
import { decodeRpcContent } from './rpc-envelope.ts';

export { create, fromBinary, toBinary } from '@bufbuild/protobuf';
export * from '../generated/TransportMessages_pb.js';

export type PartitionLocationInit = MessageInitShape<typeof PbPartitionLocationSchema>;

export interface ReserveSlotsInput {
  applicationId: string;
  shuffleId: number;
  primaryLocations?: PartitionLocationInit[];
  replicaLocations?: PartitionLocationInit[];
  packedLocations?: PartitionLocationInit[];
  splitThreshold?: bigint | number;
  splitMode?: number;
  partitionType?: number;
  rangeReadFilter?: boolean;
  pushDataTimeout?: bigint | number;
  partitionSplitEnabled?: boolean;
  availableStorageTypes?: number;
  isSegmentGranularityVisible?: boolean;
}

export interface UnpackedLocationsPair {
  primaryLocations: PbPartitionLocation[];
  replicaLocations: PbPartitionLocation[];
}

export interface DecodedWorkerResource {
  primaryPartitions: PbPartitionLocation[];
  replicaPartitions: PbPartitionLocation[];
  networkLocation: string;
}

export interface DecodedRequestSlotsResponse {
  status: number;
  workerResource: Record<string, DecodedWorkerResource>;
}

export function encodeProto<T extends Message>(
  schema: GenMessage<T>,
  init?: NoInfer<MessageInitShape<GenMessage<T>>>,
): Buffer {
  return Buffer.from(toBinary(schema, create(schema, init)));
}

export { fromBinary as decodeProto };

export function buildPackedLocationsPair(
  inputLocations: PartitionLocationInit[],
): MessageInitShape<typeof PbPackedPartitionLocationsPairSchema> {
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
    const wid = `${loc.host ?? ''}:${loc.rpcPort ?? 0}:${loc.pushPort ?? 0}:${loc.fetchPort ?? 0}:${loc.replicatePort ?? 0}`;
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
  const peerIndexes = all.map(loc => {
    const idx = loc.peer ? all.indexOf(loc.peer) : -1;
    return idx >= 0 ? idx : 0x7fffffff;
  });
  return {
    locations: {
      ids: all.map(loc => loc.id ?? 0),
      epoches: all.map(loc => loc.epoch ?? 0),
      workerIds: all.map(
        loc =>
          workerIdIndex.get(
            `${loc.host ?? ''}:${loc.rpcPort ?? 0}:${loc.pushPort ?? 0}:${loc.fetchPort ?? 0}:${loc.replicatePort ?? 0}`,
          ) ?? 0,
      ),
      workerIdsSet,
      mapIdBitMap: all.map(loc => (loc.mapIdBitmap ? Buffer.from(loc.mapIdBitmap) : Buffer.alloc(0))),
      types: all.map(loc => loc.storageInfo?.type ?? STORAGE_TYPE.HDD),
      mountPoints: all.map(loc => mountPointIndex.get(loc.storageInfo?.mountPoint ?? '') ?? 0),
      mountPointsSet,
      finalResult: all.map(loc => Boolean(loc.storageInfo?.finalResult)),
      filePaths: all.map(loc => loc.storageInfo?.filePath ?? ''),
      availableStorageTypes: all.map(loc => loc.storageInfo?.availableStorageTypes ?? STORAGE_MASK.LOCAL_DISK),
      modes: all.map(loc => loc.mode ?? 0),
      fileSizes: all.map(loc => BigInt(loc.storageInfo?.fileSize ?? 0)),
      chunksOffsets: all.map(loc => ({
        chunkOffset: (loc.storageInfo?.chunkOffsets ?? []).map(o => BigInt(o)),
      })),
    },
    peerIndexes,
    inputLocationSize: inputLocations.length,
  };
}

export function unpackPartitionLocationsPair(
  pair: PbPackedPartitionLocationsPair | undefined,
): UnpackedLocationsPair {
  const loc = pair?.locations;
  if (!loc) return { primaryLocations: [], replicaLocations: [] };
  const all = loc.ids.map((id, idx) => {
    const spec = loc.workerIdsSet[loc.workerIds[idx]] ?? '127.0.0.1:0:0:0:0';
    const [host = '127.0.0.1', rpc = '0', push = '0', fetch = '0', replicate = '0'] = spec.split(':');
    return create(PbPartitionLocationSchema, {
      id,
      epoch: loc.epoches[idx] ?? 0,
      mode: loc.modes[idx] ?? 0,
      host,
      rpcPort: Number(rpc),
      pushPort: Number(push),
      fetchPort: Number(fetch),
      replicatePort: Number(replicate),
      storageInfo: {
        type: loc.types[idx] ?? STORAGE_TYPE.HDD,
        mountPoint: loc.mountPointsSet[loc.mountPoints[idx]] ?? '',
        finalResult: loc.finalResult[idx] ?? false,
        filePath: loc.filePaths[idx] ?? '',
        availableStorageTypes: loc.availableStorageTypes[idx] ?? STORAGE_MASK.LOCAL_DISK,
        fileSize: loc.fileSizes[idx] ?? 0n,
        chunkOffsets: loc.chunksOffsets[idx]?.chunkOffset ?? [],
      },
      mapIdBitmap: loc.mapIdBitMap[idx] ?? new Uint8Array(0),
    });
  });
  for (let i = 0; i < pair.inputLocationSize && i < all.length; i += 1) {
    const pIdx = pair.peerIndexes[i];
    if (pIdx !== undefined && pIdx !== 0x7fffffff && all[pIdx]) {
      all[i].peer = all[pIdx];
    }
  }
  const primaryLocations: PbPartitionLocation[] = [];
  const replicaLocations: PbPartitionLocation[] = [];
  for (let i = 0; i < pair.inputLocationSize && i < all.length; i += 1) {
    if (all[i].mode === 1) replicaLocations.push(all[i]);
    else primaryLocations.push(all[i]);
  }
  return { primaryLocations, replicaLocations };
}

export function encodePackedLocationsPair(locations: PartitionLocationInit[]): Buffer {
  return encodeProto(PbPackedPartitionLocationsPairSchema, buildPackedLocationsPair(locations));
}

export function decodePackedLocationsPair(bytes: Uint8Array): UnpackedLocationsPair {
  return unpackPartitionLocationsPair(fromBinary(PbPackedPartitionLocationsPairSchema, bytes));
}

export function encodeReserveSlots({
  applicationId,
  shuffleId,
  primaryLocations = [],
  replicaLocations = [],
  packedLocations,
  splitThreshold = 1024 * 1024 * 1024,
  splitMode = SPLIT_MODE.HARD,
  partitionType = PARTITION_TYPE.REDUCE,
  rangeReadFilter = false,
  pushDataTimeout = 30000,
  partitionSplitEnabled = true,
  availableStorageTypes = STORAGE_MASK.LOCAL_DISK,
  isSegmentGranularityVisible = false,
}: ReserveSlotsInput): Buffer {
  return encodeProto(PbReserveSlotsSchema, {
    applicationId,
    shuffleId,
    primaryLocations,
    replicaLocations,
    splitThreshold: BigInt(splitThreshold),
    splitMode,
    partitionType,
    rangeReadFilter,
    userIdentifier: { tenantId: 'default', name: 'oracle' },
    pushDataTimeout: BigInt(pushDataTimeout),
    partitionSplitEnabled,
    availableStorageTypes,
    ...(packedLocations ? { partitionLocationsPair: buildPackedLocationsPair(packedLocations) } : {}),
    isSegmentGranularityVisible,
  });
}

export function decodeReserveSlots(bytes: Uint8Array): PbReserveSlots {
  const msg = fromBinary(PbReserveSlotsSchema, bytes);
  if (msg.partitionLocationsPair && msg.primaryLocations.length === 0 && msg.replicaLocations.length === 0) {
    const unpacked = unpackPartitionLocationsPair(msg.partitionLocationsPair);
    msg.primaryLocations = unpacked.primaryLocations;
    msg.replicaLocations = unpacked.replicaLocations;
  }
  return msg;
}

export function decodeRequestSlotsResponse(bytes: Uint8Array): DecodedRequestSlotsResponse {
  const msg = fromBinary(PbRequestSlotsResponseSchema, bytes);
  const workerResource: Record<string, DecodedWorkerResource> = {};
  for (const [key, res] of Object.entries(msg.workerResource)) {
    workerResource[key] = {
      primaryPartitions: res.primaryPartitions,
      replicaPartitions: res.replicaPartitions,
      networkLocation: res.networkLocation,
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
