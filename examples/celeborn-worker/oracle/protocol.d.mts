export function lz4DecompressRawBlock(input: Buffer, expectedLen: number): Buffer;
export function encodeRoaringBitmap(values: readonly number[]): Buffer;
export function decodeRoaringBitmap(bytes: Buffer): Set<number>;
export function encodeProto(typeName: string, payload?: Record<string, unknown>): Buffer;
export function decodeProtoMessage(typeName: string, bytes: Buffer): Record<string, unknown>;
export function encodePbPackedPartitionLocationsPair(inputLocations: ReadonlyArray<Record<string, unknown>>): Buffer;
export function decodePbPackedPartitionLocationsPair(bytes: Buffer): {
  primaryLocations: Array<Record<string, unknown>>;
  replicaLocations: Array<Record<string, unknown>>;
};
export function decodePbRequestSlotsResponse(bytes: Buffer): {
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
