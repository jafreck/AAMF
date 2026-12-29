import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const oracleDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(oracleDir, '..', '..', '..');
const outDir = join(oracleDir, 'generated');
const require = createRequire(import.meta.url);
const bufBin = require.resolve('@bufbuild/buf/bin/buf');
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
    } else if (key === 'type' && value === 'integer' && record.format === 'int64') {
      out.type = 'number';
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
  '',
].join('\n');

await writeFile(
  join(outDir, 'openapi-specs.json'),
  JSON.stringify({
    worker: { defs: workerSpec.defs, operations: workerSpec.operations },
    master: { defs: masterSpec.defs, operations: masterSpec.operations },
  }),
  'utf8',
);
await writeFile(join(outDir, 'openapi.d.mts'), openapiDts, 'utf8');
