import { readFileSync } from 'node:fs';
import { type IncomingHttpHeaders, request as nodeHttpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { type SecureVersion, connect as tlsConnect } from 'node:tls';
import { z } from 'zod';
import type { MasterApiResponses, WorkerApiResponses } from '../generated/openapi.d.mts';
import {
  FRAME_TYPE,
  type TransportSocket,
  attachFrameReader,
  decodeChunkFetchFailureFrame,
  decodeChunkFetchSuccessFrame,
  decodeFrame,
  decodeRpcFailureFrame,
  decodeRpcResponseFrame,
  encodeRpcRequestFrame,
} from '../wire/frame.ts';
import { encodeTransportMessage } from '../wire/rpc-envelope.ts';
import { MessageType, PbSaslRequestSchema, encodeProto } from '../wire/transport.ts';
import { computeDigestMd5Response } from '../wire/batch.ts';

export class MismatchError extends Error {
  exitCode = 1;
  caseId: string | undefined;

  constructor(message: string, caseId?: string) {
    super(message);
    this.name = 'MismatchError';
    this.caseId = caseId;
  }
}

export class TransportTimeoutError extends MismatchError {
  constructor(message: string) {
    super(message);
    this.name = 'TransportTimeoutError';
  }
}

export class ConnectionClosedError extends MismatchError {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionClosedError';
  }
}

export class TlsConnectError extends MismatchError {
  constructor(message: string) {
    super(message);
    this.name = 'TlsConnectError';
  }
}

export class RpcFailureError extends MismatchError {
  readonly remoteError: string;

  constructor(message: string, remoteError: string) {
    super(message);
    this.name = 'RpcFailureError';
    this.remoteError = remoteError;
  }
}

export class SetupError extends Error {
  exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

let globalRequestId = 1000n;
export function nextRequestId(): bigint {
  globalRequestId += 1n;
  return globalRequestId;
}

interface PendingWaiter {
  resolve: (frame: Buffer) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class TransportSession implements Disposable {
  readonly socket: TransportSocket;
  private readonly queue: Buffer[] = [];
  private readonly rpcWaiters = new Map<bigint, PendingWaiter>();
  private readonly chunkWaiters = new Map<string, PendingWaiter>();
  private nextWaiter: PendingWaiter | null = null;
  private ended: Error | null = null;

  constructor(socket: TransportSocket) {
    this.socket = socket;
    attachFrameReader(
      socket,
      frame => this.onFrame(frame),
      {
        onInvalidFrame: reason => {
          this.failAll(new MismatchError(`Invalid frame header from peer: ${reason}`));
        },
      },
    );
    socket.on('close', () => {
      this.failAll(new ConnectionClosedError('Connection closed while waiting for frame'));
    });
    socket.on('error', error => {
      this.failAll(new ConnectionClosedError(`Connection closed while waiting for frame: ${error.message}`));
    });
  }

  private onFrame(frame: Buffer): void {
    const frameType = frame[4];
    if (
      (frameType === FRAME_TYPE.RPC_RESPONSE || frameType === FRAME_TYPE.RPC_FAILURE) &&
      frame.length >= 17
    ) {
      const requestId = frame.readBigInt64BE(9);
      const waiter = this.rpcWaiters.get(requestId);
      if (waiter) {
        this.rpcWaiters.delete(requestId);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
        return;
      }
    }
    if (
      (frameType === FRAME_TYPE.CHUNK_FETCH_SUCCESS || frameType === FRAME_TYPE.CHUNK_FETCH_FAILURE) &&
      frame.length >= 29
    ) {
      const key = `${frame.readBigInt64BE(9)}:${frame.readInt32BE(17)}`;
      const waiter = this.chunkWaiters.get(key);
      if (waiter) {
        this.chunkWaiters.delete(key);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
        return;
      }
    }
    if (this.nextWaiter) {
      const waiter = this.nextWaiter;
      this.nextWaiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      return;
    }
    this.queue.push(frame);
  }

  private failAll(error: Error): void {
    if (this.ended) return;
    this.ended = error;
    for (const waiter of this.rpcWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.rpcWaiters.clear();
    for (const waiter of this.chunkWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.chunkWaiters.clear();
    if (this.nextWaiter) {
      const waiter = this.nextWaiter;
      this.nextWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  write(buffer: Buffer): void {
    this.socket.write(buffer);
  }

  expectRpc(requestId: bigint, timeoutMs: number): Promise<Buffer> {
    if (this.ended) return Promise.reject(this.ended);
    return new Promise<Buffer>((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        this.rpcWaiters.delete(requestId);
        rejectFrame(new TransportTimeoutError(`Timed out after ${timeoutMs}ms waiting for RPC reply ${requestId}`));
      }, timeoutMs);
      this.rpcWaiters.set(requestId, { resolve: resolveFrame, reject: rejectFrame, timer });
    });
  }

  sendRpc(requestId: bigint, frame: Buffer, timeoutMs: number): Promise<Buffer> {
    const reply = this.expectRpc(requestId, timeoutMs);
    if (!this.ended) this.socket.write(frame);
    return reply;
  }

  sendChunkFetch(
    streamId: bigint,
    chunkIndex: number,
    frame: Buffer,
    timeoutMs: number,
    requestId?: bigint,
  ): Promise<Buffer> {
    if (this.ended) return Promise.reject(this.ended);
    const key = `${streamId}:${chunkIndex}`;
    return new Promise<Buffer>((resolveFrame, rejectFrame) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        this.chunkWaiters.delete(key);
        if (requestId !== undefined) this.rpcWaiters.delete(requestId);
      };
      const settleResolve = (reply: Buffer): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveFrame(reply);
      };
      const settleReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFrame(error);
      };
      const timer = setTimeout(() => {
        settleReject(new TransportTimeoutError(`Timed out after ${timeoutMs}ms waiting for chunk ${key}`));
      }, timeoutMs);
      const waiter: PendingWaiter = { resolve: settleResolve, reject: settleReject, timer };
      this.chunkWaiters.set(key, waiter);
      if (requestId !== undefined) this.rpcWaiters.set(requestId, waiter);
      this.socket.write(frame);
    });
  }

  readFrame(timeoutMs: number): Promise<Buffer> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.ended) return Promise.reject(this.ended);
    return new Promise<Buffer>((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        if (this.nextWaiter?.resolve === resolveFrame) this.nextWaiter = null;
        rejectFrame(new TransportTimeoutError(`Timed out after ${timeoutMs}ms waiting for frame`));
      }, timeoutMs);
      this.nextWaiter = { resolve: resolveFrame, reject: rejectFrame, timer };
    });
  }

  close(): void {
    try {
      this.socket.destroy();
    } catch {
      return;
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

export interface TlsConnectionOptions {
  servername?: string;
  ca?: string | Buffer | Array<string | Buffer>;
  cert?: string | Buffer | Array<string | Buffer>;
  key?: string | Buffer | Array<string | Buffer>;
  minVersion?: SecureVersion;
  maxVersion?: SecureVersion;
  rejectUnauthorized?: boolean;
  expectedFingerprintSha256?: string;
}

export interface SaslOptions {
  appId: string;
  secret: string;
}

export interface OpenSessionOptions {
  timeoutMs?: number;
  tls?: TlsConnectionOptions;
  sasl?: SaslOptions;
}

export type SaslAuthResult = { ok: true } | { ok: false; reason: string };

export interface HttpRequestOptions {
  method?: string;
  path?: string;
  body?: string | Buffer;
  contentType?: string;
}

export interface HttpResult {
  status: number;
  contentType: string;
  headers: IncomingHttpHeaders;
  body: string;
  json: unknown;
}

export function connectTcp(port: number, timeoutMs: number): Promise<TransportSession> {
  return new Promise((resolveSession, rejectSession) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    socket.setNoDelay(true);
    const timer = setTimeout(() => {
      socket.destroy();
      rejectSession(new TransportTimeoutError(`Timed out connecting TCP to 127.0.0.1:${port}`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolveSession(new TransportSession(socket));
    });
    socket.once('error', error => {
      clearTimeout(timer);
      rejectSession(new ConnectionClosedError(`TCP connect failed to 127.0.0.1:${port}: ${error.message}`));
    });
  });
}

export function connectTls(
  port: number,
  tlsOptions: TlsConnectionOptions,
  timeoutMs: number,
): Promise<{ session: TransportSession; protocol: string | null }> {
  return new Promise((resolveSession, rejectSession) => {
    let settled = false;
    const socket = tlsConnect({
      host: '127.0.0.1',
      port,
      servername: tlsOptions.servername ?? 'localhost',
      ca: tlsOptions.ca,
      cert: tlsOptions.cert,
      key: tlsOptions.key,
      minVersion: tlsOptions.minVersion ?? 'TLSv1.2',
      maxVersion: tlsOptions.maxVersion,
      rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
    });
    socket.setNoDelay(true);
    const finish = (
      value: { session: TransportSession; protocol: string | null } | null,
      error: Error | null,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.destroy();
        rejectSession(error);
      } else if (value) {
        resolveSession(value);
      }
    };
    const timer = setTimeout(
      () => finish(null, new TransportTimeoutError(`TLS handshake timed out on port ${port}`)),
      timeoutMs,
    );
    socket.once('secureConnect', () => {
      if (tlsOptions.expectedFingerprintSha256) {
        const peer = socket.getPeerCertificate();
        const fp = String(peer.fingerprint256 ?? '').replaceAll(':', '').toLowerCase();
        if (fp !== tlsOptions.expectedFingerprintSha256) {
          finish(
            null,
            new MismatchError(
              `TLS server certificate SHA-256 mismatch: expected ${tlsOptions.expectedFingerprintSha256}, got ${fp}`,
            ),
          );
          return;
        }
      }
      finish({ session: new TransportSession(socket), protocol: socket.getProtocol() }, null);
    });
    socket.once('error', error =>
      finish(null, new TlsConnectError(`TLS connect failed on port ${port}: ${error.message}`)),
    );
  });
}

async function readSaslResponseText(
  session: TransportSession,
  requestId: bigint,
  frame: Buffer,
  timeoutMs: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  let reply: Buffer;
  try {
    reply = await session.sendRpc(requestId, frame, timeoutMs);
  } catch (error) {
    if (error instanceof ConnectionClosedError) {
      return { ok: false, reason: 'rejected-closed' };
    }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const decoded = decodeFrame(reply);
  if (decoded.frameType === FRAME_TYPE.RPC_FAILURE) {
    return { ok: false, reason: `rejected:${decodeRpcFailureFrame(reply).errorString}` };
  }
  if (decoded.frameType !== FRAME_TYPE.RPC_RESPONSE) {
    return { ok: false, reason: `unexpected-${decoded.frameName}` };
  }
  return { ok: true, text: decodeRpcResponseFrame(reply).body.toString('utf8') };
}

export async function performSaslDigestMd5(
  session: TransportSession,
  appId: string,
  secret: string,
  timeoutMs: number,
): Promise<SaslAuthResult> {
  const req1 = nextRequestId();
  const initPb = encodeProto(PbSaslRequestSchema, { method: 'DIGEST-MD5', authType: 2, payload: Buffer.alloc(0) });
  const challenge = await readSaslResponseText(
    session,
    req1,
    encodeRpcRequestFrame(req1, encodeTransportMessage(MessageType.SASL_REQUEST, initPb)),
    timeoutMs,
  );
  if (!challenge.ok) return challenge;

  const digest = computeDigestMd5Response(challenge.text, appId, secret);
  const req2 = nextRequestId();
  const respPb = encodeProto(PbSaslRequestSchema, {
    method: '',
    authType: 2,
    payload: Buffer.from(digest.response, 'utf8'),
  });
  const finalResp = await readSaslResponseText(
    session,
    req2,
    encodeRpcRequestFrame(req2, encodeTransportMessage(MessageType.SASL_REQUEST, respPb)),
    timeoutMs,
  );
  if (!finalResp.ok) return finalResp;

  const match = /(?:^|,)\s*rspauth=([0-9a-fA-F]+)/.exec(finalResp.text);
  if (!match) return { ok: false, reason: `missing-rspauth:${finalResp.text}` };
  if (match[1].toLowerCase() !== digest.expectedRspauth) {
    return { ok: false, reason: `bad-rspauth:${match[1]}!=${digest.expectedRspauth}` };
  }
  return { ok: true };
}

export async function openSession(port: number, options: OpenSessionOptions = {}): Promise<TransportSession> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const session = options.tls
    ? (await connectTls(port, options.tls, timeoutMs)).session
    : await connectTcp(port, timeoutMs);
  if (options.sasl) {
    const auth = await performSaslDigestMd5(session, options.sasl.appId, options.sasl.secret, timeoutMs);
    if (!auth.ok) {
      session.close();
      throw new MismatchError(`SASL authentication failed on port ${port}: ${auth.reason}`);
    }
  }
  return session;
}

export function probeRawFrameRejection(port: number, payload: Uint8Array, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>(resolveProbe => {
    const socket = netConnect({ host: '127.0.0.1', port });
    let settled = false;
    let connected = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.resume();
    socket.once('connect', () => {
      connected = true;
      socket.write(payload);
    });
    socket.once('end', () => finish(connected));
    socket.once('close', () => finish(connected));
    socket.once('error', () => finish(connected));
  });
}

export function httpRequest(port: number, options: HttpRequestOptions = {}, timeoutMs = 15000): Promise<HttpResult> {
  const { method = 'GET', path = '/', body, contentType } = options;
  return new Promise((resolveHttp, rejectHttp) => {
    const headers: Record<string, string> = { connection: 'close' };
    let payload: Buffer | null = null;
    if (body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      headers['content-type'] = contentType ?? 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const req = nodeHttpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolveHttp({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(),
          headers: res.headers,
          body: text,
          json,
        });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP ${method} ${path} timed out after ${timeoutMs}ms`)));
    req.on('error', error => rejectHttp(new MismatchError(`HTTP ${method} ${path} failed: ${error.message}`)));
    req.end(payload ?? undefined);
  });
}

interface CompiledOpenApiSpec {
  readonly defs: Record<string, unknown>;
  readonly operations: Record<string, Record<string, unknown>>;
}

interface CompiledOpenApiBundle {
  readonly worker: CompiledOpenApiSpec;
  readonly master: CompiledOpenApiSpec;
}

type OpenApiValidationResult<T> = { ok: true; data: T } | { ok: false; error: string };

let cachedOpenApiBundle: CompiledOpenApiBundle | null = null;
const workerSchemaCache = new Map<string, ReturnType<typeof z.fromJSONSchema>>();
const masterSchemaCache = new Map<string, ReturnType<typeof z.fromJSONSchema>>();

function loadOpenApiBundle(): CompiledOpenApiBundle {
  if (!cachedOpenApiBundle) {
    cachedOpenApiBundle = JSON.parse(
      readFileSync(new URL('../generated/openapi-specs.json', import.meta.url), 'utf8'),
    ) as CompiledOpenApiBundle;
  }
  return cachedOpenApiBundle;
}

function validateAgainstOpenApi<T>(
  spec: CompiledOpenApiSpec,
  cache: Map<string, ReturnType<typeof z.fromJSONSchema>>,
  specName: string,
  endpoint: string,
  value: unknown,
): OpenApiValidationResult<T> {
  let schema = cache.get(endpoint);
  if (!schema) {
    const op = spec.operations[endpoint];
    if (!op) return { ok: false, error: `Unknown OpenAPI endpoint in ${specName}: ${endpoint}` };
    schema = z.fromJSONSchema({ ...op, $defs: spec.defs } as Parameters<typeof z.fromJSONSchema>[0]);
    cache.set(endpoint, schema);
  }
  const parsed = schema.safeParse(value);
  return parsed.success
    ? { ok: true, data: parsed.data as T }
    : { ok: false, error: parsed.error.message };
}

export function validateWorkerApi<K extends keyof WorkerApiResponses>(
  endpoint: K,
  value: unknown,
): OpenApiValidationResult<WorkerApiResponses[K]> {
  return validateAgainstOpenApi(
    loadOpenApiBundle().worker,
    workerSchemaCache,
    'worker_rest_v1.yaml',
    endpoint,
    value,
  );
}

export function validateMasterApi<K extends keyof MasterApiResponses>(
  endpoint: K,
  value: unknown,
): OpenApiValidationResult<MasterApiResponses[K]> {
  return validateAgainstOpenApi(
    loadOpenApiBundle().master,
    masterSchemaCache,
    'master_rest_v1.yaml',
    endpoint,
    value,
  );
}

export function parseWorkerApi<K extends keyof WorkerApiResponses>(
  res: HttpResult,
  endpoint: K,
  label: string = endpoint,
): WorkerApiResponses[K] {
  if (res.status !== 200) throw new MismatchError(`${label} expected HTTP 200, got ${res.status}: ${res.body}`);
  if (res.contentType !== 'application/json') {
    throw new MismatchError(`${label} expected application/json, got ${res.contentType}: ${res.body}`);
  }
  const checked = validateWorkerApi(endpoint, res.json);
  if (!checked.ok) {
    throw new MismatchError(`${label} OpenAPI (worker_rest_v1.yaml) schema mismatch: ${checked.error}\nBody: ${res.body}`);
  }
  return checked.data;
}

export function parseMasterApi<K extends keyof MasterApiResponses>(
  res: HttpResult,
  endpoint: K,
  label: string = endpoint,
): MasterApiResponses[K] {
  if (res.status !== 200) throw new MismatchError(`${label} expected HTTP 200, got ${res.status}: ${res.body}`);
  if (res.contentType !== 'application/json') {
    throw new MismatchError(`${label} expected application/json, got ${res.contentType}: ${res.body}`);
  }
  const checked = validateMasterApi(endpoint, res.json);
  if (!checked.ok) {
    throw new MismatchError(`${label} OpenAPI (master_rest_v1.yaml) schema mismatch: ${checked.error}\nBody: ${res.body}`);
  }
  return checked.data;
}

export { decodeChunkFetchFailureFrame, decodeChunkFetchSuccessFrame };
