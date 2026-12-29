import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml, z } from '../generated/vendor.mjs';
import { type HttpResult, MismatchError, SetupError } from './session.ts';

export interface WorkerData {
  host: string;
  rpcPort: number;
  pushPort: number;
  fetchPort: number;
  replicatePort: number;
  internalPort?: number | null;
  diskInfos?: Record<string, string> | null;
  workerState?: string | null;
  lastHeartbeatTimestamp?: number | null;
}

export interface WorkerInfoResponse extends WorkerData {
  internalPort: number;
  isRegistered: boolean;
  isShutdown: boolean;
  isDecommissioning: boolean;
}

export interface HandleResponse {
  success?: boolean | null;
  message?: string | null;
}

export interface PartitionLocationData {
  idEpoch?: string | null;
  hostAndPorts?: string | null;
  mode?: 'PRIMARY' | 'REPLICA' | null;
  peer?: string | null;
  storage?: 'MEMORY' | 'HDD' | 'SSD' | 'HDFS' | 'OSS' | 'S3' | null;
  mapIdBitMap?: string | null;
}

export interface PartitionLocationsResponse {
  primaryPartitions?: Record<string, Record<string, PartitionLocationData>> | null;
  replicaPartitions?: Record<string, Record<string, PartitionLocationData>> | null;
}

export interface UnavailablePeersResponse {
  peers?: Array<{ worker: WorkerData; timestamp: number }> | null;
}

export interface ConfResponse {
  configs?: Array<{ name?: string | null; value?: string | null }> | null;
}

export interface ShufflesResponse {
  shuffleIds?: string[] | null;
}

export interface ApplicationsResponse {
  applications?: string[] | null;
}

export interface MasterWorkersResponse {
  workers: WorkerData[];
  lostWorkers?: Array<{ worker: WorkerData; timestamp: number }> | null;
  excludedWorkers?: WorkerData[] | null;
  manualExcludedWorkers?: WorkerData[] | null;
  shutdownWorkers?: WorkerData[] | null;
  decommissioningWorkers?: WorkerData[] | null;
}

export interface MasterInfoResponse {
  groupId: string;
  leader?: { id?: string | null; address?: string | null } | null;
}

export interface WorkerApiResponseMap {
  'GET /api/v1/workers': WorkerInfoResponse;
  'POST /api/v1/workers/exit': HandleResponse;
  'GET /api/v1/workers/unavailable_peers': UnavailablePeersResponse;
  'GET /api/v1/conf': ConfResponse;
  'GET /api/v1/conf/dynamic': Record<string, unknown>;
  'GET /api/v1/container_info': Record<string, unknown>;
  'GET /api/v1/loggers': Record<string, unknown>;
  'GET /api/v1/shuffles': ShufflesResponse;
  'GET /api/v1/shuffles/partitions': PartitionLocationsResponse;
  'GET /api/v1/applications': ApplicationsResponse;
  'GET /api/v1/thread_dump': Record<string, unknown>;
}

export interface MasterApiResponseMap {
  'GET /api/v1/workers': MasterWorkersResponse;
  'GET /api/v1/shuffles': ShufflesResponse;
  'GET /api/v1/masters': MasterInfoResponse;
  'POST /api/v1/workers/events': HandleResponse;
}

interface JsonSchemaObject {
  [key: string]: unknown;
}

interface OpenApiDocument {
  paths?: Record<
    string,
    Record<
      string,
      {
        responses?: Record<
          string,
          {
            content?: Record<string, { schema?: JsonSchemaObject }>;
          }
        >;
      }
    >
  >;
  components?: {
    schemas?: Record<string, JsonSchemaObject>;
  };
}

export interface OpenApiValidator {
  safeValidate(json: unknown, method: string, path: string, status?: number): boolean;
  parseResponse(res: HttpResult, method: string, path: string, label?: string): unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function convertOpenApiNode(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(convertOpenApiNode);
  const record = node as Record<string, unknown>;
  const required = new Set(Array.isArray(record.required) ? record.required.filter((item): item is string => typeof item === 'string') : []);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === '$ref' && typeof value === 'string') {
      out.$ref = value.replace('#/components/schemas/', '#/$defs/');
    } else if (key === 'nullable' || key === 'format' || key === 'example' || key === 'description' || key === 'default') {
      continue;
    } else if (key === 'properties' && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        const converted = convertOpenApiNode(propSchema);
        properties[propName] = required.has(propName) ? converted : { anyOf: [converted, { type: 'null' }] };
      }
      out.properties = properties;
    } else {
      out[key] = convertOpenApiNode(value);
    }
  }
  if (record.nullable === true) {
    return { anyOf: [out, { type: 'null' }] };
  }
  return out;
}

export function createOpenApiValidator(yamlText: string, specName = 'openapi.yaml'): OpenApiValidator {
  const parsed = parseYaml(yamlText);
  if (!isRecord(parsed)) {
    throw new SetupError(`Invalid OpenAPI YAML document: ${specName}`);
  }
  const doc = parsed as OpenApiDocument;
  const defs: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(doc.components?.schemas ?? {})) {
    defs[name] = convertOpenApiNode(schema);
  }
  const compiled = new Map<string, ReturnType<typeof z.fromJSONSchema>>();

  function schemaFor(method: string, path: string, status = 200): ReturnType<typeof z.fromJSONSchema> {
    const lowerMethod = method.toLowerCase();
    const statusKey = String(status);
    const cacheKey = `${lowerMethod} ${path} ${statusKey}`;
    const existing = compiled.get(cacheKey);
    if (existing) return existing;

    const rawSchema = doc.paths?.[path]?.[lowerMethod]?.responses?.[statusKey]?.content?.['application/json']?.schema;
    if (!rawSchema) {
      throw new SetupError(`OpenAPI spec ${specName} has no application/json response schema for ${method.toUpperCase()} ${path} (${statusKey})`);
    }
    const rootSchema = { ...(convertOpenApiNode(rawSchema) as Record<string, unknown>), $defs: defs };
    const validator = z.fromJSONSchema(rootSchema as Parameters<typeof z.fromJSONSchema>[0]);
    compiled.set(cacheKey, validator);
    return validator;
  }

  return {
    safeValidate(json: unknown, method: string, path: string, status = 200): boolean {
      return schemaFor(method, path, status).safeParse(json).success;
    },
    parseResponse(res: HttpResult, method: string, path: string, label?: string): unknown {
      const display = label ?? `${method.toUpperCase()} ${path}`;
      if (res.status !== 200) {
        throw new MismatchError(`${display} expected HTTP 200, got ${res.status}: ${res.body}`);
      }
      if (res.contentType !== 'application/json') {
        throw new MismatchError(`${display} expected application/json, got ${res.contentType}: ${res.body}`);
      }
      const checked = schemaFor(method, path, 200).safeParse(res.json);
      if (!checked.success) {
        throw new MismatchError(`${display} OpenAPI (${specName}) schema mismatch: ${checked.error.message}\nBody: ${res.body}`);
      }
      return checked.data;
    },
  };
}

const validatorCache = new Map<string, OpenApiValidator>();

export function loadOpenApiValidator(specPath: string): OpenApiValidator {
  const existing = validatorCache.get(specPath);
  if (existing) return existing;
  const validator = createOpenApiValidator(readFileSync(specPath, 'utf8'), specPath);
  validatorCache.set(specPath, validator);
  return validator;
}

function resolveSpecPath(source: string | undefined, fileName: 'worker_rest_v1.yaml' | 'master_rest_v1.yaml'): string {
  if (!source) {
    throw new SetupError(`Celeborn --source path is required to load OpenAPI spec ${fileName}`);
  }
  return join(source, 'openapi', 'openapi-client', 'src', 'main', 'openapi3', fileName);
}

export function parseWorkerApi<K extends keyof WorkerApiResponseMap>(
  source: string | undefined,
  res: HttpResult,
  endpoint: K,
  label?: string,
): WorkerApiResponseMap[K] {
  const [method, path] = endpoint.split(' ');
  const validator = loadOpenApiValidator(resolveSpecPath(source, 'worker_rest_v1.yaml'));
  return validator.parseResponse(res, method, path, label ?? endpoint) as WorkerApiResponseMap[K];
}

export function parseMasterApi<K extends keyof MasterApiResponseMap>(
  source: string | undefined,
  res: HttpResult,
  endpoint: K,
  label?: string,
): MasterApiResponseMap[K] {
  const [method, path] = endpoint.split(' ');
  const validator = loadOpenApiValidator(resolveSpecPath(source, 'master_rest_v1.yaml'));
  return validator.parseResponse(res, method, path, label ?? endpoint) as MasterApiResponseMap[K];
}

export function validateMasterApiJson(
  source: string | undefined,
  json: unknown,
  endpoint: keyof MasterApiResponseMap,
): boolean {
  const [method, path] = endpoint.split(' ');
  const validator = loadOpenApiValidator(resolveSpecPath(source, 'master_rest_v1.yaml'));
  return validator.safeValidate(json, method, path);
}
