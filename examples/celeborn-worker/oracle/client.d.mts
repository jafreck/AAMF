import type {
  PbCommitFilesResponse,
  PbReserveSlotsResponse,
  PbStreamHandler,
} from './generated/transport-messages.mjs';

export interface FrameClient {
  write(buffer: Buffer): void;
  readFrame(timeoutMs?: number): Promise<Buffer>;
  close(): void;
}

export interface HttpResult {
  ok: boolean;
  status: number;
  body: string;
  json: Record<string, unknown> | null;
}

export interface WorkerResourceEntry {
  primaryPartitions: Array<Record<string, unknown>>;
  replicaPartitions: Array<Record<string, unknown>>;
  networkLocation: string;
}

export interface RequestSlotsResult {
  status: number;
  workerResource: Record<string, WorkerResourceEntry>;
}

export interface PushResult {
  status: number;
  statusName?: string;
  error?: string;
}

export type OpenStreamResult =
  | { ok: true; handler: PbStreamHandler }
  | { ok: false; error: string };

export class MismatchError extends Error {
  exitCode: number;
  caseId?: string;
  constructor(message: string, detail?: { caseId?: string });
}

export class SetupError extends Error {
  exitCode: number;
  constructor(message: string);
}

export function openConnection(
  port: number,
  options?: { timeoutMs?: number; sasl?: { appId: string; secret: string } },
): Promise<FrameClient>;

export function performSaslDigestMd5(
  client: FrameClient,
  appId: string,
  secret: string,
  timeoutMs?: number,
): Promise<{ ok: boolean }>;

export function requestSlots(
  port: number,
  params: {
    applicationId: string;
    shuffleId: number;
    partitionIdList?: number[];
    hostname?: string;
    shouldReplicate?: boolean;
    availableStorageTypes?: number;
  },
  options?: { client?: FrameClient; timeoutMs?: number },
): Promise<RequestSlotsResult>;

export function unregisterShuffle(
  port: number,
  params: { appId: string; shuffleId: number; requestId?: string },
  options?: { timeoutMs?: number },
): Promise<{ status: number }>;

export function applicationLost(
  port: number,
  params: { appId: string; requestId?: string },
  options?: { timeoutMs?: number },
): Promise<{ status: number }>;

export function registerApplication(
  port: number,
  params: { appId: string; secret: string },
  timeoutMs?: number,
): Promise<FrameClient>;

export function reserveSlots(
  port: number,
  params: {
    applicationId: string;
    shuffleId: number;
    primaryLocations?: Array<Record<string, unknown>>;
    replicaLocations?: Array<Record<string, unknown>>;
    rangeReadFilter?: boolean;
  },
  options?: { sasl?: { appId: string; secret: string }; timeoutMs?: number },
): Promise<PbReserveSlotsResponse>;

export function commitFiles(
  port: number,
  params: {
    applicationId: string;
    shuffleId: number;
    primaryIds?: string[];
    replicaIds?: string[];
    mapAttempts?: number[];
    epoch?: number;
  },
  options?: { sasl?: { appId: string; secret: string }; timeoutMs?: number },
): Promise<PbCommitFilesResponse>;

export function pushData(
  client: FrameClient,
  params: { mode?: number; shuffleKey: string; partitionUniqueId: string; body: Buffer },
  timeoutMs?: number,
): Promise<PushResult>;

export function pushMergedData(
  client: FrameClient,
  params: {
    mode?: number;
    shuffleKey: string;
    partitionUniqueIds: string[];
    batchOffsets: number[];
    body: Buffer;
  },
  timeoutMs?: number,
): Promise<PushResult>;

export function openStream(
  client: FrameClient,
  params: {
    shuffleKey: string;
    fileName: string;
    startIndex?: number;
    endIndex?: number;
    initialCredit?: number;
    readLocalShuffle?: boolean;
  },
  timeoutMs?: number,
): Promise<OpenStreamResult>;

export function httpRequest(
  port: number,
  params?: { method?: string; path?: string; body?: string; contentType?: string },
  timeoutMs?: number,
): Promise<HttpResult>;
