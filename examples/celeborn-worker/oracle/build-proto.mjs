import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import protobuf from 'protobufjs';

const oracleDir = dirname(fileURLToPath(import.meta.url));
const protoPath = join(oracleDir, 'TransportMessages.proto');
const outDir = join(oracleDir, 'generated');
const entryPath = join(outDir, '.transport-messages.entry.mjs');
const outPath = join(outDir, 'transport-messages.mjs');

const protoText = await readFile(protoPath, 'utf8');
const descriptor = protobuf.parse(protoText, { keepCase: true }).root.toJSON();

await mkdir(outDir, { recursive: true });
await writeFile(
  entryPath,
  [
    "import protobuf from 'protobufjs/light';",
    `const descriptor = ${JSON.stringify(descriptor)};`,
    'export const root = protobuf.Root.fromJSON(descriptor);',
    'const typeCache = new Map();',
    'function lookupType(name) {',
    '  let resolved = typeCache.get(name);',
    '  if (!resolved) {',
    '    resolved = root.lookupType(name);',
    '    typeCache.set(name, resolved);',
    '  }',
    '  return resolved;',
    '}',
    'function normalize(value) {',
    '  if (typeof value === "bigint") return value.toString();',
    '  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value;',
    '  if (Array.isArray(value)) return value.map(normalize);',
    '  if (value && typeof value === "object") {',
    '    const out = {};',
    '    for (const [k, v] of Object.entries(value)) {',
    '      if (v !== undefined && v !== null) out[k] = normalize(v);',
    '    }',
    '    return out;',
    '  }',
    '  return value;',
    '}',
    'export function encodeProto(typeName, payload = {}) {',
    '  const type = lookupType(typeName);',
    '  const message = type.fromObject(normalize(payload));',
    '  return Buffer.from(type.encode(message).finish());',
    '}',
    'export function decodeProtoMessage(typeName, bytes) {',
    '  const type = lookupType(typeName);',
    '  const message = type.decode(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));',
    '  return type.toObject(message, { longs: String, bytes: Buffer, defaults: true, arrays: true, objects: true, enums: Number });',
    '}',
  ].join('\n') + '\n',
  'utf8',
);

try {
  await build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    legalComments: 'none',
    logLevel: 'silent',
  });
} finally {
  await rm(entryPath, { force: true });
}
