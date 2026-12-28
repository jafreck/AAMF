import { createServer, type Server, type Socket } from 'node:net';
import {
  FRAME_TYPE,
  MESSAGE_TYPE,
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
  RPC_ENDPOINT,
  WorkerEventType,
  decodeFrame,
  decodeNettyRpcRequest,
  decodeProto,
  decodeRpcRequestFrame,
  encodeJavaBoolean,
  encodeJavaTransportMessage,
  encodeProto,
  encodeRpcFailureFrame,
  encodeRpcResponseFrame,
  encodeTransportMessage,
  type PbHeartbeatFromWorker,
  type PbRegisterWorker,
  type PbWorkerInfo,
  type PbWorkerLost,
} from './protocol.ts';

export interface MockMasterSpec {
  name: string;
  masterId: string;
  fd?: number;
  port?: number;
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

interface ServerEntry {
  server: Server;
  masterId: string;
  port: number;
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

function wrapReply(serdeVersion: string, messageType: number, payload: Uint8Array): Buffer {
  if (serdeVersion === 'V2') {
    return Buffer.concat([Buffer.from([0xff]), encodeTransportMessage(messageType, payload)]);
  }
  return encodeJavaTransportMessage(messageType, payload);
}

function attachFrameParser(socket: Socket, onFrame: (frame: Buffer) => void): void {
  let pending: Buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 9) {
      const messageSize = pending.readInt32BE(0);
      const bodySize = pending.readInt32BE(5);
      const total = 9 + messageSize + bodySize;
      if (messageSize < 0 || bodySize < 0 || total > 64 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      if (pending.length < total) break;
      const frame = pending.subarray(0, total);
      pending = pending.subarray(total);
      onFrame(frame);
    }
  });
}

function createEmptyState(): MockMasterState {
  return {
    disabledMasters: new Set<string>(),
    registered: new Map<string, Map<string, RegisteredWorker>>(),
    heartbeats: new Map<string, WorkerHeartbeat[]>(),
    validationErrors: [],
    expiredShuffleKeys: new Set<string>(),
    deliveredExpired: new Map<string, Set<string>>(),
    applicationMetas: new Map<string, string>(),
    workerEventType: WorkerEventType.None,
    decommissionReports: [],
    unavailableReports: [],
    workerLostReports: [],
    waiters: [],
  };
}

function workerKeyFromReg(reg: PbRegisterWorker): string {
  return `${reg.host}:${reg.rpcPort}`;
}

export async function startMockMasters(specs: readonly MockMasterSpec[]): Promise<MockMastersHandle> {
  const servers = new Map<string, ServerEntry>();
  const socketsByMaster = new Map<string, Set<Socket>>();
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

  function handleRpc(masterId: string, socket: Socket, frameBytes: Buffer): void {
    const decoded = decodeFrame(frameBytes);
    if (decoded.frameType === FRAME_TYPE.ONE_WAY_MESSAGE) return;
    if (decoded.frameType === FRAME_TYPE.HEARTBEAT) return;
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

    if (messageType === MESSAGE_TYPE.REGISTER_WORKER) {
      const reg = decodeProto(PbRegisterWorkerSchema, payload);
      if (!reg.host) recordError(`${masterId}: PbRegisterWorker missing host`);
      if (reg.rpcPort <= 0 || reg.pushPort <= 0 || reg.fetchPort <= 0 || reg.replicatePort <= 0) {
        recordError(
          `${masterId}: PbRegisterWorker has invalid ports rpc=${reg.rpcPort} push=${reg.pushPort} fetch=${reg.fetchPort} replicate=${reg.replicatePort}`,
        );
      }
      for (const disk of reg.disks) {
        if (!disk.mountPoint) recordError(`${masterId}: PbRegisterWorker disk missing mountPoint`);
        if (disk.usableSpace <= 0n) {
          recordError(`${masterId}: PbRegisterWorker disk ${disk.mountPoint || '<empty>'} has non-positive usableSpace=${disk.usableSpace}`);
        }
      }
      let registeredForMaster = state.registered.get(masterId);
      if (!registeredForMaster) {
        registeredForMaster = new Map<string, RegisteredWorker>();
        state.registered.set(masterId, registeredForMaster);
      }
      const key = workerKeyFromReg(reg);
      registeredForMaster.set(key, { ...reg, masterId, at: Date.now() });
      const reply = encodeProto(PbRegisterWorkerResponseSchema, { success: true, message: '' });
      socket.write(encodeRpcResponseFrame(requestId, wrapReply(serdeVersion, MESSAGE_TYPE.REGISTER_WORKER_RESPONSE, reply)));
      notifyWaiters();
      return;
    }

    if (messageType === MESSAGE_TYPE.HEARTBEAT_FROM_WORKER) {
      const hb = decodeProto(PbHeartbeatFromWorkerSchema, payload);
      const key = `${hb.host}:${hb.rpcPort}`;
      let heartbeatsForMaster = state.heartbeats.get(masterId);
      if (!heartbeatsForMaster) {
        heartbeatsForMaster = [];
        state.heartbeats.set(masterId, heartbeatsForMaster);
      }
      heartbeatsForMaster.push({ ...hb, masterId, at: Date.now() });
      const registeredMap = state.registered.get(masterId);
      const isRegistered = Boolean(registeredMap?.has(key));
      const expired = [...state.expiredShuffleKeys];
      if (expired.length > 0) {
        let delivered = state.deliveredExpired.get(key);
        if (!delivered) {
          delivered = new Set<string>();
          state.deliveredExpired.set(key, delivered);
        }
        for (const shuffleKey of expired) delivered.add(shuffleKey);
      }
      const reply = encodeProto(PbHeartbeatFromWorkerResponseSchema, {
        expiredShuffleKeys: expired,
        registered: isRegistered,
        workerEventType: state.workerEventType,
      });
      socket.write(
        encodeRpcResponseFrame(requestId, wrapReply(serdeVersion, MESSAGE_TYPE.HEARTBEAT_FROM_WORKER_RESPONSE, reply)),
      );
      notifyWaiters();
      return;
    }

    if (messageType === MESSAGE_TYPE.APPLICATION_META_REQUEST) {
      const req = decodeProto(PbApplicationMetaRequestSchema, payload);
      const secret = state.applicationMetas.get(req.appId);
      if (!secret) {
        socket.write(encodeRpcFailureFrame(requestId, `ApplicationMeta not found for ${req.appId}`));
        return;
      }
      const reply = encodeProto(PbApplicationMetaSchema, { appId: req.appId, secret });
      socket.write(encodeRpcResponseFrame(requestId, wrapReply(serdeVersion, MESSAGE_TYPE.APPLICATION_META, reply)));
      notifyWaiters();
      return;
    }

    if (
      messageType === MESSAGE_TYPE.REPORT_WORKER_FAILURE ||
      messageType === MESSAGE_TYPE.REPORT_WORKER_DECOMMISSION
    ) {
      if (messageType === MESSAGE_TYPE.REPORT_WORKER_DECOMMISSION) {
        const report = decodeProto(PbReportWorkerDecommissionSchema, payload);
        if (report.workers.length === 0) {
          recordError(`${masterId}: PbReportWorkerDecommission missing workers`);
        }
        for (const w of report.workers) {
          if (!w.host || w.rpcPort <= 0 || w.pushPort <= 0 || w.fetchPort <= 0 || w.replicatePort <= 0) {
            recordError(`${masterId}: PbReportWorkerDecommission contains invalid worker ${w.host}:${w.rpcPort}`);
          }
        }
        state.decommissionReports.push({ masterId, workers: report.workers, requestId: report.requestId, at: Date.now() });
      } else {
        const report = decodeProto(PbReportWorkerUnavailableSchema, payload);
        if (report.unavailable.length === 0) {
          recordError(`${masterId}: PbReportWorkerUnavailable missing unavailable workers`);
        }
        for (const w of report.unavailable) {
          if (!w.host || w.rpcPort <= 0 || w.pushPort <= 0 || w.fetchPort <= 0 || w.replicatePort <= 0) {
            recordError(`${masterId}: PbReportWorkerUnavailable contains invalid worker ${w.host}:${w.rpcPort}`);
          }
        }
        state.unavailableReports.push({ masterId, unavailable: report.unavailable, requestId: report.requestId, at: Date.now() });
      }
      socket.write(
        encodeRpcResponseFrame(requestId, wrapReply(serdeVersion, MESSAGE_TYPE.ONE_WAY_MESSAGE_RESPONSE, Buffer.alloc(0))),
      );
      notifyWaiters();
      return;
    }

    if (messageType === MESSAGE_TYPE.WORKER_LOST) {
      const lost = decodeProto(PbWorkerLostSchema, payload);
      if (!lost.host || lost.rpcPort <= 0 || lost.pushPort <= 0 || lost.fetchPort <= 0 || lost.replicatePort <= 0) {
        recordError(`${masterId}: PbWorkerLost contains invalid worker ${lost.host}:${lost.rpcPort}`);
      }
      state.workerLostReports.push({ ...lost, masterId, at: Date.now() });
      socket.write(
        encodeRpcResponseFrame(
          requestId,
          wrapReply(serdeVersion, MESSAGE_TYPE.WORKER_LOST_RESPONSE, encodeProto(PbWorkerLostResponseSchema, { success: true })),
        ),
      );
      notifyWaiters();
      return;
    }

    socket.write(encodeRpcFailureFrame(requestId, `Unsupported master message type ${messageType}`));
  }

  const attachSocket = (masterId: string, socket: Socket): void => {
    if (state.disabledMasters.has(masterId)) {
      socket.resetAndDestroy();
      return;
    }
    let active = socketsByMaster.get(masterId);
    if (!active) {
      active = new Set<Socket>();
      socketsByMaster.set(masterId, active);
    }
    active.add(socket);
    socket.setNoDelay(true);
    socket.on('close', () => active.delete(socket));
    socket.on('error', () => active.delete(socket));
    attachFrameParser(socket, frame => handleRpc(masterId, socket, frame));
  };

  for (const spec of specs) {
    const masterId = spec.masterId;
    if (!socketsByMaster.has(masterId)) socketsByMaster.set(masterId, new Set<Socket>());
    const server = createServer(socket => attachSocket(masterId, socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      if (spec.fd !== undefined) {
        server.listen({ fd: spec.fd }, resolveListen);
      } else {
        server.listen(spec.port ?? 0, '127.0.0.1', resolveListen);
      }
    });
    let port: number;
    if (spec.port !== undefined) {
      port = spec.port;
    } else {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error(`Expected TCP address for mock master ${spec.name}`);
      }
      port = address.port;
    }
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
    disableMaster(masterId) {
      state.disabledMasters.add(masterId);
      const sockets = socketsByMaster.get(masterId);
      if (sockets) {
        for (const socket of sockets) socket.resetAndDestroy();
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
    decommissionReports() {
      return [...state.decommissionReports];
    },
    unavailableReports() {
      return [...state.unavailableReports];
    },
    workerLostReports() {
      return [...state.workerLostReports];
    },
    registrationsFor(masterId) {
      return [...(state.registered.get(masterId)?.values() ?? [])];
    },
    allRegistrations() {
      const out: RegisteredWorker[] = [];
      for (const map of state.registered.values()) out.push(...map.values());
      return out;
    },
    heartbeatsFor(masterId) {
      return [...(state.heartbeats.get(masterId) ?? [])];
    },
    validationErrors() {
      return [...state.validationErrors];
    },
    deliveredExpiredFor(workerKey) {
      return [...(state.deliveredExpired.get(workerKey) ?? [])];
    },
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
    portFor(name) {
      return servers.get(name)?.port;
    },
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
