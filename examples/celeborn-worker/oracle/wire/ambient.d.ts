declare module 'lz4js' {
  export function compressBlock(
    src: Uint8Array,
    dst: Uint8Array,
    sIndex: number,
    sLength: number,
    hashTable: Uint32Array,
  ): number;
  export function decompressBlock(
    src: Uint8Array,
    dst: Uint8Array,
    sIndex: number,
    sLength: number,
    dIndex: number,
  ): number;
  export function compressBound(length: number): number;
}

declare module 'parse-prometheus-text-format' {
  export interface PrometheusMetricEntry {
    value: string;
    labels?: Record<string, string>;
  }
  export interface PrometheusMetricFamily {
    name: string;
    help: string;
    type: string;
    metrics: PrometheusMetricEntry[];
  }
  export default function parsePrometheusTextFormat(text: string): PrometheusMetricFamily[];
}
