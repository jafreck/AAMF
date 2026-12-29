import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parse as parseYaml } from 'yaml';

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

interface OpenApiDocument {
  paths?: Record<
    string,
    Record<
      string,
      {
        responses?: Record<
          string,
          {
            content?: Record<string, { schema?: Record<string, unknown> }>;
          }
        >;
      }
    >
  >;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function convertOpenApiToJsonSchema(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(convertOpenApiToJsonSchema);
  const record = node as Record<string, unknown>;
  const required = new Set(
    Array.isArray(record.required) ? record.required.filter((item): item is string => typeof item === 'string') : [],
  );
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === '$ref' && typeof value === 'string') {
      out.$ref = value.replace('#/components/schemas/', '#/$defs/');
    } else if (key === 'nullable' || key === 'format' || key === 'example' || key === 'description' || key === 'default') {
      continue;
    } else if (key === 'properties' && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        const converted = convertOpenApiToJsonSchema(propSchema);
        properties[propName] = required.has(propName) ? converted : { anyOf: [converted, { type: 'null' }] };
      }
      out.properties = properties;
    } else {
      out[key] = convertOpenApiToJsonSchema(value);
    }
  }
  if (record.nullable === true) return { anyOf: [out, { type: 'null' }] };
  return out;
}

function emitTsType(node: unknown, schemasInterface: string, indent = '  '): string {
  if (!isRecord(node)) return 'unknown';
  let result: string;
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/schemas/')) {
    const name = node.$ref.slice('#/components/schemas/'.length);
    result = `${schemasInterface}[${JSON.stringify(name)}]`;
  } else if (Array.isArray(node.enum) && node.enum.length > 0) {
    result = node.enum.map(item => JSON.stringify(item)).join(' | ');
  } else if (node.type === 'string') {
    result = 'string';
  } else if (node.type === 'integer' || node.type === 'number') {
    result = 'number';
  } else if (node.type === 'boolean') {
    result = 'boolean';
  } else if (node.type === 'array') {
    result = `Array<${emitTsType(node.items, schemasInterface, indent)}>`;
  } else if (node.type === 'object' || isRecord(node.properties) || isRecord(node.additionalProperties)) {
    if (isRecord(node.properties)) {
      const required = new Set(
        Array.isArray(node.required) ? node.required.filter((item): item is string => typeof item === 'string') : [],
      );
      const nextIndent = `${indent}  `;
      const lines = Object.entries(node.properties).map(([propName, propSchema]) => {
        const propType = emitTsType(propSchema, schemasInterface, nextIndent);
        const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(propName) ? propName : JSON.stringify(propName);
        return required.has(propName)
          ? `${nextIndent}${key}: ${propType};`
          : `${nextIndent}${key}?: ${propType} | null;`;
      });
      result = lines.length > 0 ? `{\n${lines.join('\n')}\n${indent}}` : 'Record<string, unknown>';
    } else if (isRecord(node.additionalProperties)) {
      result = `Record<string, ${emitTsType(node.additionalProperties, schemasInterface, indent)}>`;
    } else {
      result = 'Record<string, unknown>';
    }
  } else {
    result = 'unknown';
  }
  return node.nullable === true ? `(${result}) | null` : result;
}

function compileOpenApiSpec(doc: OpenApiDocument, schemasInterface: string) {
  const defs: Record<string, unknown> = {};
  const schemaLines: string[] = [];
  for (const [name, schema] of Object.entries(doc.components?.schemas ?? {})) {
    defs[name] = convertOpenApiToJsonSchema(schema);
    schemaLines.push(`  ${JSON.stringify(name)}: ${emitTsType(schema, schemasInterface, '  ')};`);
  }
  const operations: Record<string, unknown> = {};
  const responseLines: string[] = [];
  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    for (const [method, op] of Object.entries(methods ?? {})) {
      const schema = op?.responses?.['200']?.content?.['application/json']?.schema;
      if (!schema) continue;
      const endpoint = `${method.toUpperCase()} ${path}`;
      operations[endpoint] = convertOpenApiToJsonSchema(schema);
      responseLines.push(`  ${JSON.stringify(endpoint)}: ${emitTsType(schema, schemasInterface, '  ')};`);
    }
  }
  return { defs, operations, schemaLines, responseLines };
}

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

const workerSpec = compileOpenApiSpec(
  parseYaml(await readFile(join(oracleDir, 'worker_rest_v1.yaml'), 'utf8')) as OpenApiDocument,
  'WorkerSchemas',
);
const masterSpec = compileOpenApiSpec(
  parseYaml(await readFile(join(oracleDir, 'master_rest_v1.yaml'), 'utf8')) as OpenApiDocument,
  'MasterSchemas',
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

const openapiEntry = [
  "import { z } from './vendor.mjs';",
  `const WORKER_SPEC = ${JSON.stringify({ defs: workerSpec.defs, operations: workerSpec.operations })};`,
  `const MASTER_SPEC = ${JSON.stringify({ defs: masterSpec.defs, operations: masterSpec.operations })};`,
  'function createValidator(spec, specName) {',
  '  const cache = new Map();',
  '  return (endpoint, value) => {',
  '    let schema = cache.get(endpoint);',
  '    if (!schema) {',
  '      const op = spec.operations[endpoint];',
  '      if (!op) return { ok: false, error: `Unknown OpenAPI endpoint in ${specName}: ${endpoint}` };',
  '      schema = z.fromJSONSchema({ ...op, $defs: spec.defs });',
  '      cache.set(endpoint, schema);',
  '    }',
  '    const parsed = schema.safeParse(value);',
  '    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, error: parsed.error.message };',
  '  };',
  '}',
  "export const validateWorkerApi = createValidator(WORKER_SPEC, 'worker_rest_v1.yaml');",
  "export const validateMasterApi = createValidator(MASTER_SPEC, 'master_rest_v1.yaml');",
  '',
].join('\n');

const openapiDts = [
  'export interface WorkerSchemas {',
  ...workerSpec.schemaLines,
  '}',
  'export interface WorkerApiResponses {',
  ...workerSpec.responseLines,
  '}',
  'export interface MasterSchemas {',
  ...masterSpec.schemaLines,
  '}',
  'export interface MasterApiResponses {',
  ...masterSpec.responseLines,
  '}',
  'export type OpenApiValidationResult<T> = { ok: true; data: T } | { ok: false; error: string };',
  'export declare function validateWorkerApi<K extends keyof WorkerApiResponses>(',
  '  endpoint: K,',
  '  value: unknown,',
  '): OpenApiValidationResult<WorkerApiResponses[K]>;',
  'export declare function validateMasterApi<K extends keyof MasterApiResponses>(',
  '  endpoint: K,',
  '  value: unknown,',
  '): OpenApiValidationResult<MasterApiResponses[K]>;',
  '',
].join('\n');

await copyFile(join(rawDir, 'TransportMessages_pb.d.ts'), join(outDir, 'TransportMessages_pb.d.ts'));
await copyFile(roaringWasmPath, join(outDir, 'index.wasm'));
await writeFile(join(outDir, 'transport-messages.d.mts'), protoEntry, 'utf8');
await writeFile(join(outDir, 'vendor.d.mts'), vendorDts, 'utf8');
await writeFile(join(outDir, 'openapi.d.mts'), openapiDts, 'utf8');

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
  await build({
    stdin: {
      contents: openapiEntry,
      resolveDir: outDir,
      sourcefile: 'openapi-entry.js',
    },
    outfile: join(outDir, 'openapi.mjs'),
    bundle: true,
    external: ['./vendor.mjs'],
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    legalComments: 'none',
    logLevel: 'silent',
  });
} finally {
  await rm(rawDir, { recursive: true, force: true });
}
