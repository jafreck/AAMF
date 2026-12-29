import { z } from '../generated/vendor.mjs';
import { type HttpResult, MismatchError } from './session.ts';

export const WorkerInfoResponseSchema = z.object({
  host: z.string().min(1),
  rpcPort: z.number().int(),
  pushPort: z.number().int(),
  fetchPort: z.number().int(),
  replicatePort: z.number().int(),
  internalPort: z.number().int(),
  isRegistered: z.boolean(),
  isShutdown: z.boolean(),
  isDecommissioning: z.boolean(),
  workerState: z.string().min(1),
  diskInfos: z.record(z.string(), z.string().min(1)),
});

export const HandleResponseSchema = z.object({
  success: z.boolean(),
  message: z.string().optional(),
});

export const PartitionLocationDataSchema = z.object({
  idEpoch: z.string().min(1),
  hostAndPorts: z.string().min(1),
  mode: z.enum(['PRIMARY', 'REPLICA']),
  storage: z.enum(['MEMORY', 'HDD', 'SSD', 'HDFS', 'OSS', 'S3']),
});

export const PartitionLocationsResponseSchema = z.object({
  primaryPartitions: z.record(z.string(), z.record(z.string(), PartitionLocationDataSchema)),
  replicaPartitions: z.record(z.string(), z.record(z.string(), PartitionLocationDataSchema)),
});

export const WorkerDataSchema = z.object({
  host: z.string().min(1),
  rpcPort: z.number().int(),
  pushPort: z.number().int(),
  fetchPort: z.number().int(),
  replicatePort: z.number().int(),
  diskInfos: z.record(z.string(), z.unknown()).optional(),
  workerState: z.string().optional(),
  lastHeartbeatTimestamp: z.number().optional(),
});

export const UnavailablePeersResponseSchema = z.object({
  peers: z.array(
    z.object({
      worker: WorkerDataSchema,
      timestamp: z.number().positive(),
    }),
  ),
});

export const ConfigDataSchema = z.object({
  name: z.string(),
  value: z.string(),
});

export const ConfResponseSchema = z.object({
  configs: z.array(ConfigDataSchema).min(1),
});

export const DynamicConfigResponseSchema = z.object({
  configs: z.array(
    z.object({
      level: z.enum(['SYSTEM', 'TENANT', 'TENANT_USER']).nullish(),
      desc: z.string().nullish(),
      configs: z.array(ConfigDataSchema).nullish(),
    }),
  ),
});

export const ContainerInfoSchema = z.object({
  containerName: z.string().nullish(),
  containerAddress: z.string().nullish(),
  containerHostName: z.string().nullish(),
  containerDataCenter: z.string().nullish(),
  containerAvailabilityZone: z.string().nullish(),
  containerUser: z.string().nullish(),
  containerCluster: z.string().nullish(),
  containerTags: z.array(z.string()).nullish(),
});

export const LoggerInfoSchema = z.object({
  name: z.string(),
  level: z.string().min(1),
});

export const LoggersResponseSchema = z.object({
  loggers: z.array(LoggerInfoSchema),
});

export const ShufflesResponseSchema = z.object({
  shuffleIds: z.array(z.string()),
});

export const ApplicationsResponseSchema = z.object({
  applications: z.array(z.string()),
});

export const ThreadStackSchema = z.object({
  threadId: z.number().int(),
  threadName: z.string().min(1),
  threadState: z.string().min(1),
  stackTrace: z.array(z.string()),
});

export const ThreadStackResponseSchema = z.object({
  threadStacks: z.array(ThreadStackSchema),
});

export const MasterWorkersResponseSchema = z.object({
  workers: z.array(WorkerDataSchema),
  lostWorkers: z.array(z.object({ worker: WorkerDataSchema })).optional(),
  excludedWorkers: z.array(WorkerDataSchema).optional(),
  shutdownWorkers: z.array(WorkerDataSchema).optional(),
  decommissioningWorkers: z.array(WorkerDataSchema).optional(),
});

export const MasterInfoResponseSchema = z.object({
  groupId: z.string().optional(),
  leader: z
    .object({
      id: z.string(),
      address: z.string(),
    })
    .nullable()
    .optional(),
});

export type WorkerInfoResponse = z.infer<typeof WorkerInfoResponseSchema>;
export type MasterWorkersResponse = z.infer<typeof MasterWorkersResponseSchema>;
export type MasterInfoResponse = z.infer<typeof MasterInfoResponseSchema>;
export type WorkerData = z.infer<typeof WorkerDataSchema>;

export function parseApiJson<T>(res: HttpResult, schema: z.ZodType<T>, label: string): T {
  if (res.status !== 200) {
    throw new MismatchError(`${label} expected HTTP 200, got ${res.status}: ${res.body}`);
  }
  if (res.contentType !== 'application/json') {
    throw new MismatchError(`${label} expected application/json, got ${res.contentType}: ${res.body}`);
  }
  const parsed = schema.safeParse(res.json);
  if (!parsed.success) {
    throw new MismatchError(`${label} OpenAPI schema mismatch: ${parsed.error.message}\nBody: ${res.body}`);
  }
  return parsed.data;
}
