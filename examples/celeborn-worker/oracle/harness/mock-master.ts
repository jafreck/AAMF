import { createServer, type Server } from 'node:net';
import { createServer as createTlsServer, type SecureVersion, type Server as TlsServer } from 'node:tls';
import {
  FRAME_TYPE,
  RPC_ENDPOINT,
  STORAGE_TYPE,
  type TransportSocket,
  attachFrameReader,
  decodeFrame,
  decodeRpcRequestFrame,
  encodeRpcFailureFrame,
  encodeRpcResponseFrame,
} from '../wire/frame.ts';
import { decodeNettyRpcRequest, encodeJavaBoolean, wrapRpcReply } from '../wire/rpc-envelope.ts';
import {
  MessageType,
  PbApplicationMetaRequestSchema,
  PbApplicationMetaSchema,
  PbHeartbeatFromWorkerResponseSchema,
  PbHeartbeatFromWorkerSchema,
  PbRegisterWorkerResponseSchema,
  PbRegisterWorkerSchema,
  PbReportWorkerDecommissionSchema,
  PbReportWorkerUnavailableSchema,
  PbWorkerLostResponseSchema,
  PbWorkerLostSchema,
  WorkerEventType,
  type PbHeartbeatFromWorker,
  type PbRegisterWorker,
  type PbWorkerInfo,
  type PbWorkerLost,
  decodeProto,
  encodeProto,
} from '../wire/transport.ts';

export interface MockMasterTlsOptions {
  pfx: Buffer;
  passphrase: string;
  ca?: string;
  minVersion?: SecureVersion;
  maxVersion?: SecureVersion;
}

export interface MockMasterSpec {
  name: string;
  masterId: string;
  port?: number;
  tls?: MockMasterTlsOptions;
}

export type RegisteredWorker = PbRegisterWorker & { masterId: string; at: number };
export type WorkerHeartbeat = PbHeartbeatFromWorker & { masterId: string; at: number };
export type WorkerLostReport = PbWorkerLost & { masterId: string; at: number };

export interface DecommissionReport {
  masterId: string;
  workers: PbWorkerInfo[];
  requestId: string;
  at: number;
}

export interface UnavailableReport {
  masterId: string;
  unavailable: PbWorkerInfo[];
  requestId: string;
  at: number;
}

interface Waiter {
  check: () => boolean;
  resolve: () => void;
}

interface MockMasterState {
  disabledMasters: Set<string>;
  registered: Map<string, Map<string, RegisteredWorker>>;
  heartbeats: Map<string, WorkerHeartbeat[]>;
  validationErrors: string[];
  expiredShuffleKeys: Set<string>;
  deliveredExpired: Map<string, Set<string>>;
  applicationMetas: Map<string, string>;
  workerEventType: WorkerEventType;
  decommissionReports: DecommissionReport[];
  unavailableReports: UnavailableReport[];
  workerLostReports: WorkerLostReport[];
  waiters: Waiter[];
}

export interface MockMastersHandle {
  reset(): void;
  clearRegistrations(masterId?: string): void;
  disableMaster(masterId: string): void;
  setApplicationMeta(appId: string, secret: string): void;
  addExpiredShuffle(shuffleKey: string): void;
  setWorkerEvent(workerEventType: WorkerEventType): void;
  decommissionReports(): DecommissionReport[];
  unavailableReports(): UnavailableReport[];
  workerLostReports(): WorkerLostReport[];
  registrationsFor(masterId: string): RegisteredWorker[];
  allRegistrations(): RegisteredWorker[];
  heartbeatsFor(masterId: string): WorkerHeartbeat[];
  validationErrors(): string[];
  deliveredExpiredFor(workerKey: string): string[];
  waitFor(predicate: () => boolean, timeoutMs: number, description: string): Promise<void>;
  portFor(name: string): number | undefined;
  close(): Promise<void>;
}

function createEmptyState(): MockMasterState {
  return {
    disabledMasters: new Set(),
    registered: new Map(),
    heartbeats: new Map(),
    validationErrors: [],
    expiredShuffleKeys: new Set(),
    deliveredExpired: new Map(),
    applicationMetas: new Map(),
    workerEventType: WorkerEventType.None,
    decommissionReports: [],
    unavailableReports: [],
    workerLostReports: [],
    waiters: [],
  };
}

function hasInvalidPorts(w: { rpcPort: number; pushPort: number; fetchPort: number; replicatePort: number }): boolean {
  return w.rpcPort <= 0 || w.pushPort <= 0 || w.fetchPort <= 0 || w.replicatePort <= 0;
}

export async function startMockMasters(
  specs: readonly MockMasterSpec[] = [
    { name: 'master-rpc', masterId: 'master' },
    { name: 'master-internal-rpc', masterId: 'master' },
    { name: 'master1-rpc', masterId: 'master1' },
    { name: 'master2-rpc', masterId: 'master2' },
  ],
): Promise<MockMastersHandle> {
  const servers = new Map<string, { server: Server | TlsServer; masterId: string; port: number }>();
  const socketsByMaster = new Map<string, Set<TransportSocket>>();
  let state = createEmptyState();

  function notifyWaiters(): void {
    const remaining: Waiter[] = [];
    for (const waiter of state.waiters) {
      if (waiter.check()) waiter.resolve();
      else remaining.push(waiter);
    }
    state.waiters = remaining;
  }

  function recordError(message: string): void {
    state.validationErrors.push(message);
  }

  function handleRpc(masterId: string, socket: TransportSocket, frameBytes: Buffer): void {
    const decoded = decodeFrame(frameBytes);
    if (decoded.frameType !== FRAME_TYPE.RPC_REQUEST) return;

    const { requestId, body } = decodeRpcRequestFrame(frameBytes);
    let rpc: ReturnType<typeof decodeNettyRpcRequest>;
    try {
      rpc = decodeNettyRpcRequest(body);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      recordError(`${masterId}: invalid NettyRpcEnv RequestMessage: ${message}`);
      socket.write(encodeRpcFailureFrame(requestId, `Invalid RPC request: ${message}`));
      return;
    }

    if (rpc.endpoint === RPC_ENDPOINT.VERIFIER) {
      if (rpc.content.kind !== 'check-existence') {
        recordError(`${masterId}: endpoint-verifier received unexpected payload kind ${rpc.content.kind}`);
        socket.write(encodeRpcFailureFrame(requestId, 'Unexpected endpoint-verifier payload'));
        return;
      }
      const known = rpc.content.name === RPC_ENDPOINT.MASTER || rpc.content.name === RPC_ENDPOINT.MASTER_INTERNAL;
      socket.write(encodeRpcResponseFrame(requestId, encodeJavaBoolean(known)));
      return;
    }

    if (rpc.endpoint !== RPC_ENDPOINT.MASTER && rpc.endpoint !== RPC_ENDPOINT.MASTER_INTERNAL) {
      recordError(`${masterId}: unknown master endpoint ${rpc.endpoint}`);
      socket.write(encodeRpcFailureFrame(requestId, `RpcEndpointNotFoundException: ${rpc.endpoint}`));
      return;
    }

    if (rpc.content.kind !== 'transport') {
      recordError(`${masterId}: expected TransportMessage on ${rpc.endpoint}, got ${rpc.content.kind}`);
      socket.write(encodeRpcFailureFrame(requestId, `Unexpected content kind: ${rpc.content.kind}`));
      return;
    }

    const { messageType, payload, serdeVersion } = rpc.content;
    const replyTransport = (replyType: MessageType, replyPayload: Uint8Array): void => {
      socket.write(encodeRpcResponseFrame(requestId, wrapRpcReply(serdeVersion, replyType, replyPayload)));
    };

    if (messageType === MessageType.REGISTER_WORKER) {
      const reg = decodeProto(PbRegisterWorkerSchema, payload);
      if (!reg.host) recordError(`${masterId}: PbRegisterWorker missing host`);
      if (hasInvalidPorts(reg)) {
        recordError(
          `${masterId}: PbRegisterWorker has invalid ports rpc=${reg.rpcPort} push=${reg.pushPort} fetch=${reg.fetchPort} replicate=${reg.replicatePort}`,
        );
      }
      for (const disk of reg.disks) {
        if (!disk.mountPoint) recordError(`${masterId}: PbRegisterWorker disk missing mountPoint`);
        if (disk.usableSpace <= 0n) {
          recordError(
            `${masterId}: PbRegisterWorker disk ${disk.mountPoint || '<empty>'} has non-positive usableSpace=${disk.usableSpace}`,
          );
        }
      }
      let registeredForMaster = state.registered.get(masterId);
      if (!registeredForMaster) {
        registeredForMaster = new Map();
        state.registered.set(masterId, registeredForMaster);
      }
      registeredForMaster.set(`${reg.host}:${reg.rpcPort}`, { ...reg, masterId, at: Date.now() });
      replyTransport(MessageType.REGISTER_WORKER_RESPONSE, encodeProto(PbRegisterWorkerResponseSchema, { success: true }));
      notifyWaiters();
      return;
    }

    if (messageType === MessageType.HEARTBEAT_FROM_WORKER) {
      const hb = decodeProto(PbHeartbeatFromWorkerSchema, payload);
      for (const disk of hb.disks) {
        if (
          (disk.storageType === STORAGE_TYPE.HDD || disk.storageType === STORAGE_TYPE.SSD)
          && disk.totalSpace <= 0n
        ) {
          recordError(
            `${masterId}: PbHeartbeatFromWorker disk ${disk.mountPoint || '<empty>'} has non-positive totalSpace=${disk.totalSpace}`,
          );
        }
      }
      const key = `${hb.host}:${hb.rpcPort}`;
      let list = state.heartbeats.get(masterId);
      if (!list) {
        list = [];
        state.heartbeats.set(masterId, list);
      }
      list.push({ ...hb, masterId, at: Date.now() });
      const isRegistered = Boolean(state.registered.get(masterId)?.has(key));
      const expired = [...state.expiredShuffleKeys];
      if (expired.length > 0) {
        let delivered = state.deliveredExpired.get(key);
        if (!delivered) {
          delivered = new Set();
          state.deliveredExpired.set(key, delivered);
        }
        for (const shuffleKey of expired) delivered.add(shuffleKey);
      }
      replyTransport(
        MessageType.HEARTBEAT_FROM_WORKER_RESPONSE,
        encodeProto(PbHeartbeatFromWorkerResponseSchema, {
          expiredShuffleKeys: expired,
          registered: isRegistered,
          workerEventType: state.workerEventType,
        }),
      );
      notifyWaiters();
      return;
    }

    if (messageType === MessageType.APPLICATION_META_REQUEST) {
      const req = decodeProto(PbApplicationMetaRequestSchema, payload);
      const secret = state.applicationMetas.get(req.appId);
      if (!secret) {
        socket.write(encodeRpcFailureFrame(requestId, `ApplicationMeta not found for ${req.appId}`));
        return;
      }
      replyTransport(MessageType.APPLICATION_META, encodeProto(PbApplicationMetaSchema, { appId: req.appId, secret }));
      notifyWaiters();
      return;
    }

    if (messageType === MessageType.REPORT_WORKER_DECOMMISSION) {
      const report = decodeProto(PbReportWorkerDecommissionSchema, payload);
      if (report.workers.length === 0) recordError(`${masterId}: PbReportWorkerDecommission missing workers`);
      for (const w of report.workers) {
        if (!w.host || hasInvalidPorts(w)) {
          recordError(`${masterId}: PbReportWorkerDecommission contains invalid worker ${w.host}:${w.rpcPort}`);
        }
      }
      state.decommissionReports.push({ masterId, workers: report.workers, requestId: report.requestId, at: Date.now() });
      replyTransport(MessageType.ONE_WAY_MESSAGE_RESPONSE, Buffer.alloc(0));
      notifyWaiters();
      return;
    }

    if (messageType === MessageType.REPORT_WORKER_FAILURE) {
      const report = decodeProto(PbReportWorkerUnavailableSchema, payload);
      if (report.unavailable.length === 0) {
        recordError(`${masterId}: PbReportWorkerUnavailable missing unavailable workers`);
      }
      for (const w of report.unavailable) {
        if (!w.host || hasInvalidPorts(w)) {
          recordError(`${masterId}: PbReportWorkerUnavailable contains invalid worker ${w.host}:${w.rpcPort}`);
        }
      }
      state.unavailableReports.push({
        masterId,
        unavailable: report.unavailable,
        requestId: report.requestId,
        at: Date.now(),
      });
      replyTransport(MessageType.ONE_WAY_MESSAGE_RESPONSE, Buffer.alloc(0));
      notifyWaiters();
      return;
    }

    if (messageType === MessageType.WORKER_LOST) {
      const lost = decodeProto(PbWorkerLostSchema, payload);
      if (!lost.host || hasInvalidPorts(lost)) {
        recordError(`${masterId}: PbWorkerLost contains invalid worker ${lost.host}:${lost.rpcPort}`);
      }
      state.workerLostReports.push({ ...lost, masterId, at: Date.now() });
      replyTransport(MessageType.WORKER_LOST_RESPONSE, encodeProto(PbWorkerLostResponseSchema, { success: true }));
      notifyWaiters();
      return;
    }

    socket.write(encodeRpcFailureFrame(requestId, `Unsupported master message type ${messageType}`));
  }

  for (const spec of specs) {
    const { masterId } = spec;
    if (!socketsByMaster.has(masterId)) socketsByMaster.set(masterId, new Set());
    const onSocket = (socket: TransportSocket): void => {
      if (state.disabledMasters.has(masterId)) {
        if ('resetAndDestroy' in socket && typeof socket.resetAndDestroy === 'function') {
          socket.resetAndDestroy();
        } else {
          socket.destroy();
        }
        return;
      }
      const active = socketsByMaster.get(masterId)!;
      active.add(socket);
      socket.setNoDelay(true);
      socket.on('close', () => active.delete(socket));
      socket.on('error', () => active.delete(socket));
      attachFrameReader(socket, frame => handleRpc(masterId, socket, frame));
    };
    const server: Server | TlsServer = spec.tls
      ? createTlsServer(
          {
            pfx: spec.tls.pfx,
            passphrase: spec.tls.passphrase,
            ...(spec.tls.ca ? { ca: spec.tls.ca, requestCert: true, rejectUnauthorized: true } : {}),
            minVersion: spec.tls.minVersion ?? 'TLSv1.3',
            maxVersion: spec.tls.maxVersion ?? spec.tls.minVersion ?? 'TLSv1.3',
          },
          onSocket,
        )
      : createServer(onSocket);
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(spec.port ?? 0, '127.0.0.1', resolveListen);
    });
    const addr = server.address();
    const port = spec.port ?? (addr && typeof addr !== 'string' ? addr.port : 0);
    if (!port) throw new Error(`Expected TCP address for mock master ${spec.name}`);
    servers.set(spec.name, { server, masterId, port });
  }

  return {
    reset() {
      for (const sockets of socketsByMaster.values()) {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      }
      state = createEmptyState();
    },
    clearRegistrations(masterId?: string) {
      if (masterId) state.registered.delete(masterId);
      else state.registered.clear();
    },
    disableMaster(masterId) {
      state.disabledMasters.add(masterId);
      const sockets = socketsByMaster.get(masterId);
      if (sockets) {
        for (const socket of sockets) {
          if ('resetAndDestroy' in socket && typeof socket.resetAndDestroy === 'function') {
            socket.resetAndDestroy();
          } else {
            socket.destroy();
          }
        }
        sockets.clear();
      }
    },
    setApplicationMeta(appId, secret) {
      state.applicationMetas.set(appId, secret);
    },
    addExpiredShuffle(shuffleKey) {
      state.expiredShuffleKeys.add(shuffleKey);
    },
    setWorkerEvent(workerEventType) {
      state.workerEventType = workerEventType;
    },
    decommissionReports: () => [...state.decommissionReports],
    unavailableReports: () => [...state.unavailableReports],
    workerLostReports: () => [...state.workerLostReports],
    registrationsFor: masterId => [...(state.registered.get(masterId)?.values() ?? [])],
    allRegistrations: () => [...state.registered.values()].flatMap(map => [...map.values()]),
    heartbeatsFor: masterId => [...(state.heartbeats.get(masterId) ?? [])],
    validationErrors: () => [...state.validationErrors],
    deliveredExpiredFor: workerKey => [...(state.deliveredExpired.get(workerKey) ?? [])],
    waitFor(predicate, timeoutMs, description) {
      if (predicate()) return Promise.resolve();
      return new Promise<void>((resolveWait, rejectWait) => {
        const waiter: Waiter = {
          check: predicate,
          resolve() {
            clearTimeout(timer);
            resolveWait();
          },
        };
        const timer = setTimeout(() => {
          state.waiters = state.waiters.filter(item => item !== waiter);
          rejectWait(new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`));
        }, timeoutMs);
        state.waiters.push(waiter);
      });
    },
    portFor: name => servers.get(name)?.port,
    async close() {
      for (const sockets of socketsByMaster.values()) {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      }
      await Promise.all(
        [...servers.values()].map(
          ({ server }) => new Promise<void>(resolveClose => server.close(() => resolveClose())),
        ),
      );
    },
  };
}
