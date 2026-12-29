export const PROTOCOL_VERSION: string;
export const GEOS_PINNED_VERSION: string;
export const GEOS_PINNED_COMMIT: string;

export interface ParsedGeometry {
  type: string;
  dimMod?: string;
  empty: boolean;
  coords?: number[] | number[][] | null;
  rings?: number[][][];
  geometries?: ParsedGeometry[];
}

export interface GeometryStats {
  type: string;
  dimMod: string;
  topoDim: number;
  coordDim: number;
  empty: boolean;
  area: number;
  length: number;
  coordCount: number;
  hasCurved: boolean;
  finite: boolean;
  ringsClosed: boolean;
  invalidHoleArea: boolean;
  bbox: [number, number, number, number] | null;
}

export interface CompareResult {
  ok: boolean;
  reason?: string;
}

export interface CompareGeometryOptions {
  tol?: number;
  distance?: number;
  elementMode?: string;
  expectedMeta?: { area?: number | string; length?: number | string; bbox?: (number | string)[] | null };
  allowMultiWrapperDiff?: boolean;
  allowEmptyTypeDiff?: boolean;
  allowLengthDiff?: boolean;
}

export function sha256(data: string | Uint8Array): string;
export function readTarArchive(buffer: Uint8Array): Map<string, Buffer>;
export function parseWkt(input: string): ParsedGeometry;
export function geometryStats(geom: ParsedGeometry): GeometryStats;
export function canonicalizeGeometry(geom: ParsedGeometry): ParsedGeometry;
export function compareGeometries(
  actualWkt: string,
  expectedWkt: string,
  mode?: string,
  options?: CompareGeometryOptions,
): CompareResult;
export function compareNumbers(
  actual: number | string,
  expected: number | string,
  relTol?: number,
  absTol?: number,
): boolean;
export function compareResponse(
  req: Record<string, unknown>,
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): CompareResult;
