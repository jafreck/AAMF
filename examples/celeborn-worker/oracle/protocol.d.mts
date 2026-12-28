import type { Message, MessageInitShape, MessageShape } from '@bufbuild/protobuf';
import type { GenMessage } from '@bufbuild/protobuf/codegenv2';

export * from './generated/transport-messages.mjs';

export const STATUS_CODE: Readonly<Record<string, number>>;
export const STORAGE_MASK: Readonly<Record<string, number>>;
export const STORAGE_TYPE: Readonly<Record<string, number>>;
export const MESSAGE_TYPE: Readonly<Record<string, number>>;
export const STREAM_TYPE: Readonly<Record<string, number>>;
export const WORKER_EVENT_TYPE: Readonly<Record<string, number>>;
export const WORKER_STATE: Readonly<Record<string, number>>;

export function buildBatch(mapId: number, attemptId: number, batchId: number, payload: Buffer): Buffer;
export function parseBatches(buffer: Buffer): Array<{ mapId: number; attemptId: number; batchId: number; payload: Buffer }>;
export function deterministicPayload(tag: string, length: number): Buffer;
export function lz4DecompressRawBlock(input: Buffer, expectedLen: number): Buffer;
export function encodeRoaringBitmap(values: readonly number[]): Buffer;
export function decodeRoaringBitmap(bytes: Uint8Array): Set<number>;
export function encodeProto<T extends Message>(
  schema: GenMessage<T>,
  init?: MessageInitShape<GenMessage<T>>,
): Buffer;
export function decodeProto<T extends Message>(schema: GenMessage<T>, bytes: Uint8Array): MessageShape<GenMessage<T>>;
export function encodePbPackedPartitionLocationsPair(inputLocations: ReadonlyArray<Record<string, unknown>>): Buffer;
export function decodePbPackedPartitionLocationsPair(bytes: Uint8Array): {
  primaryLocations: Array<Record<string, unknown>>;
  replicaLocations: Array<Record<string, unknown>>;
};
export function decodePbRequestSlotsResponse(bytes: Uint8Array): {
  status: number;
  workerResource: Record<
    string,
    {
      primaryPartitions: Array<Record<string, unknown>>;
      replicaPartitions: Array<Record<string, unknown>>;
      networkLocation: string;
    }
  >;
};
