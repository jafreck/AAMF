export function lz4DecompressRawBlock(input: Buffer, expectedLen: number): Buffer;
export function encodeRoaringBitmap(values: readonly number[]): Buffer;
export function decodeRoaringBitmap(bytes: Buffer): Set<number>;
export function encodePbRequestSlots(params: {
  applicationId: string;
  shuffleId: number;
  partitionIdList?: readonly number[];
  hostname?: string;
  shouldReplicate?: boolean;
  requestId?: string;
  storageType?: number;
  shouldRackAware?: boolean;
  maxWorkers?: number;
  availableStorageTypes?: number;
  packed?: boolean;
  tagsExpr?: string;
}): Buffer;
export function encodePbPackedPartitionLocationsPair(inputLocations: ReadonlyArray<Record<string, unknown>>): Buffer;
export function decodePbPackedPartitionLocationsPair(bytes: Buffer): {
  primaryLocations: Array<Record<string, unknown>>;
  replicaLocations: Array<Record<string, unknown>>;
};
export function encodePbRequestSlotsResponse(params: {
  status?: number;
  workerResource?: Record<string, unknown>;
  packedWorkerResource?: Record<string, unknown>;
}): Buffer;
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
export function encodePbUnregisterShuffle(params: { appId: string; shuffleId: number; requestId?: string }): Buffer;
export function decodePbUnregisterShuffleResponse(bytes: Buffer): { status: number };
export function encodePbApplicationLost(params: { appId: string; requestId?: string }): Buffer;
export function decodePbApplicationLostResponse(bytes: Buffer): { status: number };
export function encodePbAuthenticationInitiationRequest(params?: {
  version?: string;
  authEnabled?: boolean;
  saslMechanisms?: ReadonlyArray<{ mechanism: string; authTypes: readonly number[] }>;
}): Buffer;
export function decodePbAuthenticationInitiationResponse(bytes: Buffer): {
  version: string;
  authEnabled: boolean;
  saslMechanisms: Array<{ mechanism: string; authTypes: number[] }>;
};
export function encodePbRegisterApplicationRequest(params: { id: string; secret: string }): Buffer;
export function decodePbRegisterApplicationResponse(bytes: Buffer): { status: boolean };
export function encodePbStreamHandler(params: {
  streamId: bigint | number;
  numChunks?: number;
  chunkOffsets?: ReadonlyArray<bigint | number>;
  fullPath?: string;
}): Buffer;
export function decodePbStreamHandler(bytes: Buffer): {
  streamId: bigint;
  numChunks: number;
  chunkOffsets: bigint[];
  fullPath: string;
};
