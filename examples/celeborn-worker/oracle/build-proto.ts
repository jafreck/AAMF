import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const oracleDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(oracleDir, '..', '..', '..');
const outDir = join(oracleDir, 'generated');
const rawDir = join(outDir, '.raw');
const require = createRequire(import.meta.url);
const bufBin = require.resolve('@bufbuild/buf/bin/buf');
const roaringWasmPath = require.resolve('roaring-wasm/index.wasm');
const binDir = join(repoRoot, 'node_modules', '.bin');
const pathKey = process.platform === 'win32' && 'Path' in process.env ? 'Path' : 'PATH';
const separator = process.platform === 'win32' ? ';' : ':';

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

execFileSync(
  process.execPath,
  [
    bufBin,
    'generate',
    oracleDir,
    '--template',
    join(oracleDir, 'buf.gen.yaml'),
    '--path',
    join(oracleDir, 'TransportMessages.proto'),
    '-o',
    oracleDir,
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      [pathKey]: [binDir, process.env[pathKey] ?? ''].join(separator),
    },
  },
);

const protoEntry = [
  "export { create, fromBinary, toBinary } from '@bufbuild/protobuf';",
  "export * from './TransportMessages_pb.js';",
  '',
].join('\n');

const vendorEntry = [
  "import lz4js from 'lz4js';",
  "import xxhashInit from 'xxhash-wasm';",
  "import parsePrometheusTextFormat from 'parse-prometheus-text-format';",
  "import { RoaringBitmap32, roaringLibraryInitialize } from 'roaring-wasm';",
  "export { SaxesParser } from 'saxes';",
  "export { parse as parseYaml } from 'yaml';",
  "export { z } from 'zod';",
  'const [, xxhash] = await Promise.all([roaringLibraryInitialize(), xxhashInit()]);',
  'export function lz4CompressBlock(src, dst) {',
  '  const hashTable = new Uint32Array(1 << 16);',
  '  return lz4js.compressBlock(src, dst, 0, src.length, hashTable);',
  '}',
  'export function lz4DecompressBlock(src, dst) {',
  '  return lz4js.decompressBlock(src, dst, 0, src.length, 0);',
  '}',
  'export function lz4CompressBound(length) {',
  '  return lz4js.compressBound(length);',
  '}',
  'export function xxhash32(data, seed = 0x9747b28c) {',
  '  return xxhash.h32Raw(data, seed) >>> 0;',
  '}',
  'export function encodeRoaringBitmap(values) {',
  '  const bm = new RoaringBitmap32();',
  '  try {',
  '    for (const v of values) bm.add(v >>> 0);',
  '    return Buffer.from(bm.serialize("portable"));',
  '  } finally {',
  '    bm.dispose();',
  '  }',
  '}',
  'export function decodeRoaringBitmap(bytes) {',
  '  const bm = RoaringBitmap32.deserialize("portable", bytes);',
  '  try {',
  '    return new Set(bm.toArray());',
  '  } finally {',
  '    bm.dispose();',
  '  }',
  '}',
  'export { parsePrometheusTextFormat };',
  '',
].join('\n');

const vendorDts = [
  "export { SaxesParser, type SaxesTagPlain } from 'saxes';",
  'export declare function parseYaml(text: string): unknown;',
  "export { z } from 'zod';",
  'export interface PrometheusMetricEntry {',
  '  value: string;',
  '  labels?: Record<string, string>;',
  '}',
  'export interface PrometheusMetricFamily {',
  '  name: string;',
  '  help: string;',
  '  type: string;',
  '  metrics: PrometheusMetricEntry[];',
  '}',
  'export declare function lz4CompressBlock(src: Uint8Array, dst: Uint8Array): number;',
  'export declare function lz4DecompressBlock(src: Uint8Array, dst: Uint8Array): number;',
  'export declare function lz4CompressBound(length: number): number;',
  'export declare function xxhash32(data: Uint8Array, seed?: number): number;',
  'export declare function encodeRoaringBitmap(values: Iterable<number>): Buffer;',
  'export declare function decodeRoaringBitmap(bytes: Uint8Array): Set<number>;',
  'export declare function parsePrometheusTextFormat(text: string): PrometheusMetricFamily[];',
  '',
].join('\n');

await copyFile(join(rawDir, 'TransportMessages_pb.d.ts'), join(outDir, 'TransportMessages_pb.d.ts'));
await copyFile(roaringWasmPath, join(outDir, 'index.wasm'));
await writeFile(join(outDir, 'transport-messages.d.mts'), protoEntry, 'utf8');
await writeFile(join(outDir, 'vendor.d.mts'), vendorDts, 'utf8');

try {
  await build({
    stdin: {
      contents: protoEntry,
      resolveDir: rawDir,
      sourcefile: 'transport-messages-entry.js',
    },
    outfile: join(outDir, 'transport-messages.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    legalComments: 'none',
    logLevel: 'silent',
  });
  await build({
    stdin: {
      contents: vendorEntry,
      resolveDir: repoRoot,
      sourcefile: 'vendor-entry.js',
    },
    outfile: join(outDir, 'vendor.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    legalComments: 'none',
    logLevel: 'silent',
    banner: {
      js: [
        "import { createRequire as __oracleCreateRequire } from 'node:module';",
        "import { dirname as __oracleDirname } from 'node:path';",
        "import { fileURLToPath as __oracleFileURLToPath } from 'node:url';",
        'const require = __oracleCreateRequire(import.meta.url);',
        'const __filename = __oracleFileURLToPath(import.meta.url);',
        'const __dirname = __oracleDirname(__filename);',
      ].join(' '),
    },
  });
} finally {
  await rm(rawDir, { recursive: true, force: true });
}
