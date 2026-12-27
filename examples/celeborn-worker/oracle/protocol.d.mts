export function lz4DecompressRawBlock(input: Buffer, expectedLen: number): Buffer;
export function encodeRoaringBitmap(values: readonly number[]): Buffer;
export function decodeRoaringBitmap(bytes: Buffer): Set<number>;
