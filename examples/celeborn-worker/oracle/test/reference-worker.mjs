#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { dirname, join } from 'node:path';
import { createServer as tlsCreateServer } from 'node:tls';
import { createFdBridge } from '../fd-bridge.mjs';
import {
  FRAME_TYPE,
  MESSAGE_TYPE,
  PARTITION_TYPE,
  RPC_ENDPOINT,
  SPLIT_MODE,
  STATUS_CODE,
  STORAGE_MASK,
  STORAGE_TYPE,
  STREAM_TYPE,
  buildBatch,
  decodeChunkFetchRequestFrame,
  decodeFrame,
  decodeNettyRpcRequest,
  decodePbBufferStreamEnd,
  decodePbChunkFetchRequest,
  decodePbCommitFiles,
  decodePbDestroyWorkerSlots,
  decodePbOpenStream,
  decodePbOpenStreamList,
  decodePbPushDataHandShake,
  decodePbRegionFinish,
  decodePbRegionStart,
  decodePbReserveSlots,
  decodePbSaslRequest,
  decodeProto,
  decodePushDataFrame,
  decodePushMergedDataFrame,
  decodeRpcContent,
  decodeRpcRequestFrame,
  decodeRpcResponseFrame,
  encodeBacklogAnnouncementFrame,
  encodeChunkFetchFailureFrame,
  encodeChunkFetchSuccessFrame,
  encodeJavaBoolean,
  encodeJavaTransportMessage,
  encodeNettyRpcRequest,
  encodePbBufferStreamEnd,
  encodePbCommitFilesResponse,
  encodePbReserveSlotsResponse,
  encodePbStreamHandler,
  encodePushDataFrame,
  encodePushMergedDataFrame,
  encodeReadDataFrame,
  encodeRpcFailureFrame,
  encodeRpcRequestFrame,
  encodeRpcResponseFrame,
  encodeTransportMessage,
  parseBatches,
  pbBytes,
  pbInt32,
  pbMessage,
  pbString,
  pbVarint,
} from '../protocol.mjs';

const mutation = process.env.CELEBORN_ORACLE_MUTATION ?? '';

function parseCliArgs(argv) {
  let host = '127.0.0.1';
  let propsFile = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host') host = argv[++i];
    else if (argv[i] === '--properties-file') propsFile = argv[++i];
  }
  return { host, propsFile };
}

function loadProperties(filePath) {
  const props = {};
  const text = readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return props;
}

const KNOWN_WORKER_PROPS = new Set([
  'celeborn.worker.rpc.port',
  'celeborn.worker.push.port',
  'celeborn.worker.fetch.port',
  'celeborn.worker.replicate.port',
  'celeborn.worker.http.port',
  'celeborn.worker.http.host',
  'celeborn.worker.internal.port',
  'celeborn.worker.storage.dirs',
  'celeborn.worker.disk.monitor.enabled',
  'celeborn.worker.register.timeout',
  'celeborn.worker.heartbeat.timeout',
  'celeborn.worker.flusher.buffer.size',
  'celeborn.worker.directMemoryRatioForReadBuffer',
  'celeborn.worker.directMemoryRatioForMemoryFileStorage',
  'celeborn.worker.directMemoryRatioToResume',
  'celeborn.worker.directMemoryRatioToPauseReceive',
  'celeborn.worker.directMemoryRatioToPauseReplicate',
  'celeborn.worker.memoryFileStorage.maxFileSize',
  'celeborn.worker.storage.createFilePolicy',
  'celeborn.worker.storage.evictFilePolicy',
  'celeborn.worker.graceful.shutdown.enabled',
  'celeborn.worker.graceful.shutdown.recoverPath',
  'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval',
  'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync',
  'celeborn.worker.graceful.shutdown.checkSlotsFinished.interval',
  'celeborn.worker.graceful.shutdown.checkSlotsFinished.timeout',
  'celeborn.worker.graceful.shutdown.timeout',
]);

function validateProperties(props) {
  if (mutation === 'accept-unknown-conf') return;
  for (const key of Object.keys(props)) {
    if (key.startsWith('celeborn.worker.') && !KNOWN_WORKER_PROPS.has(key)) {
      throw new Error(`Unknown worker configuration property: ${key}`);
    }
  }
}

function parseByteSize(raw, fallback) {
  if (!raw) return fallback;
  const match = /^(\d+)\s*([kmg]?)(?:b)?$/i.exec(raw.trim());
  if (!match) return fallback;
  const n = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'k') return n * 1024;
  if (unit === 'm') return n * 1024 * 1024;
  if (unit === 'g') return n * 1024 * 1024 * 1024;
  return n;
}

function parseStorageDirs(spec) {
  return String(spec ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => {
      const [dirPath, ...rest] = item.split(':');
      let diskType = 'HDD';
      for (const token of rest) {
        if (token.toLowerCase().startsWith('disktype=')) diskType = token.slice(9).toUpperCase();
      }
      return { path: dirPath, diskType };
    });
}

function attachFrameReader(socket, onFrame) {
  let pending = Buffer.alloc(0);
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 9) {
      const msgSize = pending.readInt32BE(0);
      const frameType = pending[4];
      const bodySize = pending.readInt32BE(5);
      if (msgSize < 0 || bodySize < 0 || frameType === 127 || msgSize + bodySize > 64 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      const total = 9 + msgSize + bodySize;
      if (pending.length < total) break;
      const frame = Buffer.from(pending.subarray(0, total));
      pending = pending.subarray(total);
      onFrame(frame);
    }
  });
}

function encodePbRegisterWorker({ host, rpcPort, pushPort, fetchPort, replicatePort, internalPort, disks }) {
  return Buffer.concat([
    pbString(1, host),
    pbVarint(2, rpcPort),
    pbVarint(3, pushPort),
    pbVarint(4, fetchPort),
    pbVarint(5, replicatePort),
    ...disks.map(d =>
      pbMessage(6, [pbString(1, d.path), pbVarint(2, 1024 * 1024 * 1024), pbVarint(7, d.diskType === 'SSD' ? 2 : 1)]),
    ),
    pbString(9, `reg-${Date.now()}`),
    ...(internalPort ? [pbVarint(10, internalPort)] : []),
  ]);
}

function encodePbHeartbeatFromWorker({ host, rpcPort, pushPort, fetchPort, replicatePort, activeShuffleKeys }) {
  return Buffer.concat([
    pbString(1, host),
    pbVarint(2, rpcPort),
    pbVarint(3, pushPort),
    pbVarint(4, fetchPort),
    pbVarint(5, replicatePort),
    ...activeShuffleKeys.map(k => pbString(7, k)),
    pbString(8, `hb-${Date.now()}`),
  ]);
}

function decodePbHeartbeatResponse(bytes) {
  const result = { expiredShuffleKeys: [], registered: false, workerEventType: 0 };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.expiredShuffleKeys.push(item.bytes.toString('utf8'));
    else if (item.field === 2 && item.wire === 0) result.registered = item.value !== 0n;
    else if (item.field === 3 && item.wire === 0) result.workerEventType = pbInt32(item.value);
  }
  return result;
}

function decodePbApplicationMeta(bytes) {
  const result = { appId: '', secret: '' };
  for (const item of decodeProto(bytes)) {
    if (item.field === 1 && item.wire === 2) result.appId = item.bytes.toString('utf8');
    else if (item.field === 2 && item.wire === 2) result.secret = item.bytes.toString('utf8');
  }
  return result;
}

function sendOneShotRpc(host, port, endpoint, messageType, payload, timeoutMs = 4000) {
  return new Promise((resolveRpc, rejectRpc) => {
    const socket = netConnect({ host, port });
    let pending = Buffer.alloc(0);
    let done = false;
    const finish = (val, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) rejectRpc(err);
      else resolveRpc(val);
    };
    const timer = setTimeout(() => finish(null, new Error('RPC timeout')), timeoutMs);
    socket.on('error', err => finish(null, err));
    socket.on('close', () => finish(null, new Error('RPC closed')));
    socket.on('connect', () => {
      const content = encodeJavaTransportMessage(messageType, payload);
      const body = encodeNettyRpcRequest({ senderHost: '127.0.0.1', senderPort: 0, receiverHost: host, receiverPort: port, endpoint, content });
      socket.write(encodeRpcRequestFrame(1n, body));
    });
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length < 9) return;
      const total = 9 + pending.readInt32BE(0) + pending.readInt32BE(5);
      if (pending.length < total) return;
      const frame = pending.subarray(0, total);
      const dec = decodeFrame(frame);
      if (dec.frameType !== FRAME_TYPE.RPC_RESPONSE) {
        finish(null, new Error(`Master returned frameType=${dec.frameType}`));
        return;
      }
      const resp = decodeRpcResponseFrame(frame);
      finish(decodeRpcContent(resp.body));
    });
  });
}

function s3Http(endpointUrl, method, path, body, headers = {}) {
  return new Promise((resolveHttp, rejectHttp) => {
    const url = new URL(path, endpointUrl);
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        method,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) },
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolveHttp({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', rejectHttp);
    if (body) req.write(body);
    req.end();
  });
}

async function main() {
  const { host, propsFile } = parseCliArgs(process.argv.slice(2));
  if (!propsFile) throw new Error('Missing --properties-file');
  const props = loadProperties(propsFile);
  validateProperties(props);

  if (process.platform !== 'win32' && process.env.LISTEN_PID !== String(process.pid)) {
    throw new Error(`LISTEN_PID ${process.env.LISTEN_PID} != pid ${process.pid}`);
  }
  const fdNames = (process.env.LISTEN_FDNAMES ?? '').split(':').filter(Boolean);
  const portMap = JSON.parse(process.env.CADRE_LOOPBACK_PORTS ?? '{}');

  const roleForName = name => {
    for (const role of ['rpc', 'push', 'fetch', 'replicate', 'http', 'internal']) {
      if (name.endsWith(`-${role}`)) return role;
    }
    return null;
  };
  const roleFds = {};
  const rolePorts = {};
  fdNames.forEach((name, idx) => {
    const role = roleForName(name);
    if (role) {
      roleFds[role] = 3 + idx;
      rolePorts[role] = portMap[name];
    }
  });

  const storageDirs = parseStorageDirs(props['celeborn.worker.storage.dirs']);
  for (const dir of storageDirs) mkdirSync(dir.path, { recursive: true });
  const recoveryEnabled = props['celeborn.worker.graceful.shutdown.enabled'] === 'true';
  const recoveryDir = props['celeborn.worker.graceful.shutdown.recoverPath'];
  const recoveryFile = recoveryEnabled && recoveryDir ? join(recoveryDir, 'committed.json') : null;
  if (recoveryDir) mkdirSync(recoveryDir, { recursive: true });

  const directMemoryRatio = Number(props['celeborn.worker.directMemoryRatioForMemoryFileStorage'] ?? 0);
  const memoryMaxFileSize = parseByteSize(props['celeborn.worker.memoryFileStorage.maxFileSize'], 0);
  const availableTypes = (props['celeborn.storage.availableTypes'] ?? 'HDD').split(',').map(s => s.trim().toUpperCase());
  const s3Dir = props['celeborn.storage.s3.dir'] ?? '';
  const s3Endpoint = props['celeborn.hadoop.fs.s3a.endpoint'] ?? '';

  const activeSlots = new Map();
  const committedFiles = new Map();
  const streams = new Map();
  let nextStreamId = 100n;
  let isRegistered = false;
  let isShutdown = false;
  const metrics = {
    slotsAllocated: 0,
    writeSuccess: 0,
    writeFail: 0,
    commitFail: 0,
    openSuccess: 0,
    openFail: 0,
    fetchLocalSuccess: 0,
    evictedFiles: 0,
  };

  if (recoveryFile && existsSync(recoveryFile)) {
    const saved = JSON.parse(readFileSync(recoveryFile, 'utf8'));
    for (const [key, entry] of Object.entries(saved)) {
      committedFiles.set(key, entry);
    }
  }

  function persistRecovery() {
    if (!recoveryFile || mutation === 'drop-recovery') return;
    const obj = {};
    for (const [k, v] of committedFiles) obj[k] = v;
    writeFileSync(recoveryFile, JSON.stringify(obj), 'utf8');
  }

  function slotKey(shuffleKey, uniqueId) {
    return `${shuffleKey}/${uniqueId}`;
  }

  function fileKey(shuffleKey, fileName) {
    return `${shuffleKey}/${fileName}`;
  }

  function parseS3Target(shuffleKey, fileName) {
    const match = /^s3a?:\/\/([^/]+)\/?(.*)$/.exec(s3Dir);
    if (!match) return null;
    const bucket = match[1];
    const prefix = match[2].replace(/^\/+|\/+$/g, '');
    const key = prefix ? `${prefix}/${shuffleKey}/${fileName}` : `${shuffleKey}/${fileName}`;
    return { bucket, key };
  }

  async function replicateToPeer(peer, frameBuf) {
    if (mutation === 'drop-replica') return STATUS_CODE.SUCCESS;
    return new Promise(resolveRep => {
      const sock = netConnect({ host: peer.host, port: peer.replicatePort });
      let pending = Buffer.alloc(0);
      let done = false;
      const finish = code => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.destroy();
        resolveRep(code);
      };
      const timer = setTimeout(() => finish(STATUS_CODE.PUSH_DATA_TIMEOUT_REPLICA), 3000);
      sock.on('error', () => finish(STATUS_CODE.PUSH_DATA_CONNECTION_EXCEPTION_REPLICA));
      sock.on('connect', () => sock.write(frameBuf));
      sock.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length < 9) return;
        const total = 9 + pending.readInt32BE(0) + pending.readInt32BE(5);
        if (pending.length < total) return;
        const resp = decodeRpcResponseFrame(pending.subarray(0, total));
        finish(resp.body.length === 0 ? STATUS_CODE.SUCCESS : resp.body[0]);
      });
    });
  }

  function maybeExitAfterDrain() {
    if (isShutdown && activeSlots.size === 0) {
      setTimeout(() => process.exit(0), 50);
    }
  }

  const masterEndpoints = (props['celeborn.master.endpoints'] ?? '')
    .split(',')
    .map(ep => ep.trim())
    .filter(Boolean)
    .map(ep => {
      const [h, p] = ep.split(':');
      return { host: h, port: Number(p) };
    });
  const internalMasterEndpoints = (props['celeborn.master.internal.endpoints'] ?? props['celeborn.master.endpoints'] ?? '')
    .split(',')
    .map(ep => ep.trim())
    .filter(Boolean)
    .map(ep => {
      const [h, p] = ep.split(':');
      return { host: h, port: Number(p) };
    });
  let currentMasterIndex = 0;

  async function registerWithMaster() {
    for (let i = 0; i < masterEndpoints.length; i += 1) {
      const idx = (currentMasterIndex + i) % masterEndpoints.length;
      const target = masterEndpoints[idx];
      try {
        const regPayload = encodePbRegisterWorker({
          host,
          rpcPort: mutation === 'bad-register-port' ? 0 : rolePorts.rpc,
          pushPort: rolePorts.push,
          fetchPort: rolePorts.fetch,
          replicatePort: rolePorts.replicate,
          internalPort: rolePorts.internal ?? 0,
          disks: storageDirs,
        });
        await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MESSAGE_TYPE.REGISTER_WORKER, regPayload);
        currentMasterIndex = idx;
        isRegistered = true;
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async function sendHeartbeat() {
    const activeShuffles = [...new Set([...activeSlots.values(), ...committedFiles.values()].map(s => s.shuffleKey))];
    const target = masterEndpoints[currentMasterIndex];
    if (!target) return;
    try {
      const hbPayload = encodePbHeartbeatFromWorker({
        host,
        rpcPort: rolePorts.rpc,
        pushPort: rolePorts.push,
        fetchPort: rolePorts.fetch,
        replicatePort: rolePorts.replicate,
        activeShuffleKeys: activeShuffles,
      });
      const reply = await sendOneShotRpc(target.host, target.port, RPC_ENDPOINT.MASTER, MESSAGE_TYPE.HEARTBEAT_FROM_WORKER, hbPayload, 1500);
      const decoded = decodePbHeartbeatResponse(reply.payload);
      if (!decoded.registered) {
        await registerWithMaster();
        return;
      }
      if (mutation !== 'skip-expired-cleanup') {
        for (const expired of decoded.expiredShuffleKeys) {
          for (const [k, v] of committedFiles) {
            if (v.shuffleKey === expired) {
              if (v.diskPath && existsSync(v.diskPath)) rmSync(v.diskPath, { force: true });
              committedFiles.delete(k);
            }
          }
          for (const [k, v] of activeSlots) {
            if (v.shuffleKey === expired) activeSlots.delete(k);
          }
        }
      }
    } catch {
      currentMasterIndex = (currentMasterIndex + 1) % masterEndpoints.length;
      await registerWithMaster();
    }
  }

  const secretCache = new Map();
  async function fetchAppSecret(appId) {
    if (secretCache.has(appId)) return secretCache.get(appId);
    for (const target of internalMasterEndpoints) {
      try {
        const reply = await sendOneShotRpc(
          target.host,
          target.port,
          RPC_ENDPOINT.MASTER_INTERNAL,
          MESSAGE_TYPE.APPLICATION_META_REQUEST,
          pbString(1, appId),
        );
        const meta = decodePbApplicationMeta(reply.payload);
        secretCache.set(appId, meta.secret);
        return meta.secret;
      } catch {
        continue;
      }
    }
    return null;
  }

  const authEnabled = props['celeborn.auth.enabled'] === 'true';

  function parseDigestAttrs(text) {
    const attrs = {};
    const re = /([a-zA-Z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
    let m;
    while ((m = re.exec(text)) !== null) attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
    return attrs;
  }

  async function handleSaslFrame(socket, state, frame) {
    const dec = decodeFrame(frame);
    if (dec.frameType !== FRAME_TYPE.RPC_REQUEST) return false;
    const rpc = decodeRpcRequestFrame(frame);
    let inner;
    try {
      inner = decodeRpcContent(rpc.body);
    } catch {
      return false;
    }
    if (inner.kind !== 'transport' || inner.messageType !== MESSAGE_TYPE.SASL_REQUEST) return false;
    const req = decodePbSaslRequest(inner.payload);
    if (!state.nonce) {
      state.nonce = 'refworkernonce01';
      const challenge = `realm="default",nonce="${state.nonce}",qop="auth",charset=utf-8,algorithm=md5-sess`;
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.from(challenge, 'utf8')));
      return true;
    }
    const attrs = parseDigestAttrs(req.payload.toString('utf8'));
    const appId = Buffer.from(attrs.username ?? '', 'base64').toString('utf8');
    const secret = await fetchAppSecret(appId);
    if (!secret) {
      socket.write(encodeRpcFailureFrame(rpc.requestId, `Unknown appId ${appId}`));
      return true;
    }
    const username = attrs.username;
    const password = Buffer.from(secret, 'utf8').toString('base64');
    const realm = attrs.realm ?? 'default';
    const innerHash = createHash('md5').update(`${username}:${realm}:${password}`).digest();
    const ha1 = createHash('md5').update(Buffer.concat([innerHash, Buffer.from(`:${attrs.nonce}:${attrs.cnonce}`)])).digest();
    const ha2 = createHash('md5').update(`AUTHENTICATE:${attrs['digest-uri']}`).digest();
    const expected = createHash('md5')
      .update(`${ha1.toString('hex')}:${attrs.nonce}:${attrs.nc}:${attrs.cnonce}:${attrs.qop}:${ha2.toString('hex')}`)
      .digest('hex');
    if (expected !== (attrs.response ?? '').toLowerCase()) {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'SASL authentication failed'));
      return true;
    }
    const rspHa2 = createHash('md5').update(`:${attrs['digest-uri']}`).digest('hex');
    const rspauth = createHash('md5')
      .update(`${ha1.toString('hex')}:${attrs.nonce}:${attrs.nc}:${attrs.cnonce}:${attrs.qop}:${rspHa2}`)
      .digest('hex');
    state.authenticated = true;
    socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.from(`rspauth=${rspauth}`, 'utf8')));
    return true;
  }

  async function handleRpcSocketFrame(socket, frame) {
    const dec = decodeFrame(frame);
    if (dec.frameType !== FRAME_TYPE.RPC_REQUEST) return;
    const rpc = decodeRpcRequestFrame(frame);
    const req = decodeNettyRpcRequest(rpc.body);
    if (req.endpoint === RPC_ENDPOINT.VERIFIER) {
      socket.write(encodeRpcResponseFrame(rpc.requestId, encodeJavaBoolean(req.content.name === RPC_ENDPOINT.WORKER)));
      return;
    }
    if (req.content.kind !== 'transport') {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'Unsupported RPC content'));
      return;
    }
    const { messageType, payload } = req.content;
    if (messageType === MESSAGE_TYPE.RESERVE_SLOTS) {
      if (isShutdown) {
        socket.write(
          encodeRpcResponseFrame(
            rpc.requestId,
            encodeJavaTransportMessage(MESSAGE_TYPE.RESERVE_SLOTS_RESPONSE, encodePbReserveSlotsResponse(STATUS_CODE.WORKER_SHUTDOWN, 'shutting down')),
          ),
        );
        return;
      }
      const rs = decodePbReserveSlots(payload);
      const sk = `${rs.applicationId}-${rs.shuffleId}`;
      for (const [mode, locs] of [[0, rs.primaryLocations], [1, rs.replicaLocations]]) {
        for (const loc of locs) {
          const uniqueId = `${loc.id}-${loc.epoch}`;
          activeSlots.set(slotKey(sk, uniqueId), {
            shuffleKey: sk,
            appId: rs.applicationId,
            uniqueId,
            fileName: `${loc.id}-${loc.epoch}-${loc.mode ?? mode}`,
            mode: loc.mode ?? mode,
            peer: loc.peer,
            partitionType: rs.partitionType,
            splitThreshold: Number(rs.splitThreshold),
            splitMode: rs.splitMode,
            partitionSplitEnabled: rs.partitionSplitEnabled,
            availableStorageTypes: rs.availableStorageTypes,
            chunks: [],
            mapRecords: [],
            currentRegion: null,
            bytesWritten: 0,
            useS3: (rs.availableStorageTypes & STORAGE_MASK.S3) > 0 || (availableTypes.length === 1 && availableTypes[0] === 'S3'),
            evicted: false,
          });
          metrics.slotsAllocated += 1;
        }
      }
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeJavaTransportMessage(MESSAGE_TYPE.RESERVE_SLOTS_RESPONSE, encodePbReserveSlotsResponse(STATUS_CODE.SUCCESS)),
        ),
      );
      return;
    }
    if (messageType === MESSAGE_TYPE.COMMIT_FILES) {
      const cf = decodePbCommitFiles(payload);
      const sk = `${cf.applicationId}-${cf.shuffleId}`;
      const committedPrimaryIds = [];
      const committedReplicaIds = [];
      const failedPrimaryIds = [];
      const failedReplicaIds = [];
      const primaryInfos = {};
      const replicaInfos = {};
      let totalWritten = 0;

      const commitList = async (ids, outIds, failIds, outInfos) => {
        for (const uid of ids) {
          const key = slotKey(sk, uid);
          const slot = activeSlots.get(key);
          if (!slot) {
            failIds.push(uid);
            continue;
          }
          const combined = Buffer.concat(slot.chunks);
          totalWritten += combined.length;
          let storageType = STORAGE_TYPE.HDD;
          let diskPath = null;
          let s3Object = null;
          if (slot.useS3 && s3Endpoint && mutation !== 'skip-s3') {
            const target = parseS3Target(sk, slot.fileName);
            const init = await s3Http(s3Endpoint, 'POST', `/${target.bucket}/${target.key}?uploads`, null);
            const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.body.toString('utf8'))?.[1];
            const mid = Math.max(1, Math.floor(combined.length / 2));
            const parts = combined.length > 1 ? [combined.subarray(0, mid), combined.subarray(mid)] : [combined];
            const etags = [];
            for (let p = 0; p < parts.length; p += 1) {
              const up = await s3Http(s3Endpoint, 'PUT', `/${target.bucket}/${target.key}?partNumber=${p + 1}&uploadId=${uploadId}`, parts[p]);
              etags.push({ num: p + 1, etag: up.headers.etag });
            }
            const completeXml = `<CompleteMultipartUpload>${etags.map(e => `<Part><PartNumber>${e.num}</PartNumber><ETag>${e.etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
            await s3Http(s3Endpoint, 'POST', `/${target.bucket}/${target.key}?uploadId=${uploadId}`, Buffer.from(completeXml, 'utf8'));
            storageType = STORAGE_TYPE.S3;
            s3Object = target;
          } else if (
            directMemoryRatio > 0 &&
            memoryMaxFileSize > 0 &&
            combined.length <= memoryMaxFileSize &&
            availableTypes.includes('MEMORY')
          ) {
            storageType = STORAGE_TYPE.MEMORY;
          } else {
            if (
              directMemoryRatio > 0 &&
              memoryMaxFileSize > 0 &&
              combined.length > memoryMaxFileSize &&
              availableTypes.includes('MEMORY')
            ) {
              metrics.evictedFiles += 1;
            }
            const targetDir = storageDirs[0];
            diskPath = join(targetDir.path, 'celeborn-worker', 'shuffle_data', sk, slot.fileName);
            mkdirSync(dirname(diskPath), { recursive: true });
            writeFileSync(diskPath, combined);
            storageType = targetDir.diskType === 'SSD' ? STORAGE_TYPE.SSD : STORAGE_TYPE.HDD;
          }
          committedFiles.set(fileKey(sk, slot.fileName), {
            shuffleKey: sk,
            appId: slot.appId,
            uniqueId: uid,
            fileName: slot.fileName,
            partitionType: slot.partitionType,
            storageType,
            diskPath,
            s3Object,
            memoryBase64: storageType === STORAGE_TYPE.MEMORY ? combined.toString('base64') : null,
            mapRecords: slot.mapRecords.map(r => ({
              subpartitionId: r.subpartitionId,
              isBroadcast: r.isBroadcast,
              base64: r.raw.toString('base64'),
            })),
            size: combined.length,
          });
          activeSlots.delete(key);
          outIds.push(uid);
          outInfos[uid] = {
            type: storageType,
            finalResult: true,
            filePath: s3Object ? `s3a://${s3Object.bucket}/${s3Object.key}` : (diskPath ?? ''),
            fileSize: combined.length,
          };
        }
      };

      await commitList(cf.primaryIds, committedPrimaryIds, failedPrimaryIds, primaryInfos);
      await commitList(cf.replicaIds, committedReplicaIds, failedReplicaIds, replicaInfos);
      persistRecovery();

      const respStatus = failedPrimaryIds.length === 0 && failedReplicaIds.length === 0 ? STATUS_CODE.SUCCESS : STATUS_CODE.PARTIAL_SUCCESS;
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeJavaTransportMessage(
            MESSAGE_TYPE.COMMIT_FILES_RESPONSE,
            encodePbCommitFilesResponse({
              status: respStatus,
              committedPrimaryIds,
              committedReplicaIds,
              failedPrimaryIds,
              failedReplicaIds,
              committedPrimaryStorageInfos: primaryInfos,
              committedReplicaStorageInfos: replicaInfos,
              totalWritten,
              fileCount: committedPrimaryIds.length + committedReplicaIds.length,
            }),
          ),
        ),
      );
      maybeExitAfterDrain();
      return;
    }
    if (messageType === MESSAGE_TYPE.DESTROY) {
      const ds = decodePbDestroyWorkerSlots(payload);
      for (const group of [
        { mode: 0, targets: ds.primaryLocations },
        { mode: 1, targets: ds.replicaLocations },
      ]) {
        for (const uid of group.targets) {
          const idText = String(uid);
          activeSlots.delete(slotKey(ds.shuffleKey, idText));
          const fk = fileKey(ds.shuffleKey, `${idText}-${group.mode}`);
          const file = committedFiles.get(fk);
          if (file?.diskPath && existsSync(file.diskPath)) rmSync(file.diskPath, { force: true });
          committedFiles.delete(fk);
        }
      }
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeJavaTransportMessage(MESSAGE_TYPE.DESTROY_RESPONSE, pbVarint(1, STATUS_CODE.SUCCESS)),
        ),
      );
    }
  }

  async function handlePushFrame(socket, frame) {
    const dec = decodeFrame(frame);
    if (dec.frameType === FRAME_TYPE.RPC_REQUEST) {
      const rpc = decodeRpcRequestFrame(frame);
      const inner = decodeRpcContent(rpc.body);
      if (inner.kind === 'transport') {
        if (inner.messageType === MESSAGE_TYPE.PUSH_DATA_HAND_SHAKE) {
          const hs = decodePbPushDataHandShake(inner.payload);
          const slot = activeSlots.get(slotKey(hs.shuffleKey, hs.partitionUniqueId));
          if (slot) slot.numSubpartitions = hs.numPartitions;
        } else if (inner.messageType === MESSAGE_TYPE.REGION_START) {
          const rs = decodePbRegionStart(inner.payload);
          const slot = activeSlots.get(slotKey(rs.shuffleKey, rs.partitionUniqueId));
          if (slot) slot.currentRegion = { index: rs.currentRegionIndex, isBroadcast: rs.isBroadcast };
        } else if (inner.messageType === MESSAGE_TYPE.REGION_FINISH) {
          const rf = decodePbRegionFinish(inner.payload);
          const slot = activeSlots.get(slotKey(rf.shuffleKey, rf.partitionUniqueId));
          if (slot) slot.currentRegion = null;
        }
      }
      socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
      return;
    }
    if (dec.frameType === FRAME_TYPE.PUSH_DATA) {
      const pd = decodePushDataFrame(frame);
      const slot = activeSlots.get(slotKey(pd.shuffleKey, pd.partitionUniqueId));
      if (!slot) {
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.PUSH_DATA_FAIL_PARTITION_NOT_FOUND])));
        return;
      }
      if (slot.partitionSplitEnabled && slot.splitThreshold > 0 && slot.bytesWritten >= slot.splitThreshold) {
        if (slot.splitMode === SPLIT_MODE.SOFT) {
          slot.chunks.push(Buffer.from(pd.body));
          slot.bytesWritten += pd.body.length;
          metrics.writeSuccess += 1;
          socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.SOFT_SPLIT])));
          return;
        }
        socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([STATUS_CODE.HARD_SPLIT])));
        return;
      }
      const copy = Buffer.from(pd.body);
      slot.chunks.push(copy);
      if (slot.partitionType === PARTITION_TYPE.MAP && copy.length >= 16) {
        slot.mapRecords.push({
          subpartitionId: copy.readInt32BE(0),
          isBroadcast: Boolean(slot.currentRegion?.isBroadcast),
          raw: copy,
        });
      }
      slot.bytesWritten += copy.length;
      metrics.writeSuccess += 1;
      if (pd.mode === 0 && slot.peer) {
        const repFrame = encodePushDataFrame({
          requestId: pd.requestId,
          mode: 1,
          shuffleKey: pd.shuffleKey,
          partitionUniqueId: pd.partitionUniqueId,
          body: pd.body,
        });
        const repStatus = await replicateToPeer(slot.peer, repFrame);
        if (repStatus !== STATUS_CODE.SUCCESS) {
          socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.from([repStatus])));
          return;
        }
      }
      socket.write(encodeRpcResponseFrame(pd.requestId, Buffer.alloc(0)));
      return;
    }
    if (dec.frameType === FRAME_TYPE.PUSH_MERGED_DATA) {
      const pm = decodePushMergedDataFrame(frame);
      for (let i = 0; i < pm.partitionUniqueIds.length; i += 1) {
        const uid = pm.partitionUniqueIds[i];
        const start = pm.batchOffsets[i];
        const end = i + 1 < pm.batchOffsets.length ? pm.batchOffsets[i + 1] : pm.body.length;
        const slice = Buffer.from(pm.body.subarray(start, end));
        const slot = activeSlots.get(slotKey(pm.shuffleKey, uid));
        if (!slot) {
          socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.from([STATUS_CODE.PUSH_DATA_FAIL_PARTITION_NOT_FOUND])));
          return;
        }
        slot.chunks.push(slice);
        slot.bytesWritten += slice.length;
        metrics.writeSuccess += 1;
      }
      const firstSlot = activeSlots.get(slotKey(pm.shuffleKey, pm.partitionUniqueIds[0]));
      if (pm.mode === 0 && firstSlot?.peer) {
        const repFrame = encodePushMergedDataFrame({
          requestId: pm.requestId,
          mode: 1,
          shuffleKey: pm.shuffleKey,
          partitionUniqueIds: pm.partitionUniqueIds,
          batchOffsets: pm.batchOffsets,
          body: pm.body,
        });
        const repStatus = await replicateToPeer(firstSlot.peer, repFrame);
        if (repStatus !== STATUS_CODE.SUCCESS) {
          socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.from([repStatus])));
          return;
        }
      }
      socket.write(encodeRpcResponseFrame(pm.requestId, Buffer.alloc(0)));
    }
  }

  async function loadCommittedBytes(meta) {
    if (meta.memoryBase64 !== null && meta.memoryBase64 !== undefined) {
      return Buffer.from(meta.memoryBase64, 'base64');
    }
    if (meta.s3Object && s3Endpoint) {
      const res = await s3Http(s3Endpoint, 'GET', `/${meta.s3Object.bucket}/${meta.s3Object.key}`, null);
      return res.body;
    }
    if (meta.diskPath && existsSync(meta.diskPath)) {
      return readFileSync(meta.diskPath);
    }
    return null;
  }

  function applySortAndRange(raw, startIndex, endIndex) {
    if (endIndex === 0x7fffffff || endIndex <= 0) return raw;
    const batches = parseBatches(raw);
    const filtered = mutation === 'bad-sort'
      ? batches
      : batches
          .filter(b => b.mapId >= startIndex && b.mapId < endIndex)
          .sort((a, b) => a.mapId - b.mapId || a.batchId - b.batchId);
    const parts = [];
    for (const b of filtered) {
      parts.push(buildBatch(b.mapId, b.attemptId, b.batchId, b.payload));
    }
    return Buffer.concat(parts);
  }

  function deliverCreditStream(socket, stream) {
    while (stream.credit > 0 && stream.cursor < stream.chunks.length) {
      const chunk = stream.chunks[stream.cursor++];
      stream.credit -= 1;
      socket.write(encodeReadDataFrame(stream.streamId, chunk));
    }
    if (stream.cursor >= stream.chunks.length && !stream.ended) {
      stream.ended = true;
      socket.write(
        encodeRpcRequestFrame(
          9999n,
          encodeTransportMessage(
            MESSAGE_TYPE.BUFFER_STREAM_END,
            encodePbBufferStreamEnd({ streamType: STREAM_TYPE.CREDIT_STREAM, streamId: stream.streamId }),
          ),
        ),
      );
    } else if (stream.cursor < stream.chunks.length && stream.credit === 0) {
      socket.write(encodeBacklogAnnouncementFrame(stream.streamId, stream.chunks.length - stream.cursor));
    }
  }

  function serveChunkFetch(socket, req) {
    const stream = streams.get(req.streamId);
    if (!stream || req.chunkIndex !== 0) {
      socket.write(encodeChunkFetchFailureFrame(req, 'Stream or chunk not found'));
      return;
    }
    const end = req.len === 0x7fffffff ? stream.data.length : Math.min(stream.data.length, req.offset + req.len);
    const slice = Buffer.from(stream.data.subarray(req.offset, end));
    if (mutation === 'corrupt-fetch' && slice.length > 0) slice[0] ^= 0xff;
    metrics.fetchLocalSuccess += 1;
    socket.write(encodeChunkFetchSuccessFrame(req, slice));
  }

  async function handleFetchFrame(socket, frame) {
    const dec = decodeFrame(frame);
    if (dec.frameType === FRAME_TYPE.CHUNK_FETCH_REQUEST) {
      serveChunkFetch(socket, decodeChunkFetchRequestFrame(frame));
      return;
    }
    if (dec.frameType !== FRAME_TYPE.RPC_REQUEST) return;
    const rpc = decodeRpcRequestFrame(frame);
    const inner = decodeRpcContent(rpc.body);
    if (inner.kind !== 'transport') {
      socket.write(encodeRpcFailureFrame(rpc.requestId, 'Unsupported fetch frame'));
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.OPEN_STREAM) {
      const req = decodePbOpenStream(inner.payload);
      const meta = committedFiles.get(fileKey(req.shuffleKey, req.fileName));
      if (!meta) {
        metrics.openFail += 1;
        socket.write(encodeRpcFailureFrame(rpc.requestId, `File not found: ${req.shuffleKey}/${req.fileName}`));
        return;
      }
      const raw = await loadCommittedBytes(meta);
      if (!raw) {
        metrics.openFail += 1;
        socket.write(encodeRpcFailureFrame(rpc.requestId, `Backing file missing: ${req.fileName}`));
        return;
      }
      const streamId = nextStreamId++;
      metrics.openSuccess += 1;
      if (meta.partitionType === PARTITION_TYPE.MAP) {
        const records = Array.isArray(meta.mapRecords) && meta.mapRecords.length > 0 ? meta.mapRecords : null;
        const selectedBytes =
          records && mutation !== 'bad-map-filter'
            ? Buffer.concat(
                records
                  .filter(
                    rec =>
                      rec.isBroadcast ||
                      (rec.subpartitionId >= req.startIndex && rec.subpartitionId <= req.endIndex),
                  )
                  .map(rec => Buffer.from(rec.base64, 'base64')),
              )
            : raw;
        const pieceSize = 2048;
        const chunks = [];
        for (let off = 0; off < selectedBytes.length; off += pieceSize) {
          chunks.push(selectedBytes.subarray(off, Math.min(selectedBytes.length, off + pieceSize)));
        }
        const stream = { streamId, chunks, cursor: 0, credit: Math.max(0, req.initialCredit), ended: false };
        streams.set(streamId, stream);
        socket.write(
          encodeRpcResponseFrame(
            rpc.requestId,
            encodeTransportMessage(MESSAGE_TYPE.STREAM_HANDLER, encodePbStreamHandler({ streamId, numChunks: 0 })),
          ),
        );
        deliverCreditStream(socket, stream);
        return;
      }
      const data = applySortAndRange(raw, req.startIndex, req.endIndex);
      streams.set(streamId, { streamId, data });
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeTransportMessage(
            MESSAGE_TYPE.STREAM_HANDLER,
            encodePbStreamHandler({ streamId, numChunks: 1, chunkOffsets: [0, data.length] }),
          ),
        ),
      );
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.BATCH_OPEN_STREAM) {
      const req = decodePbOpenStreamList(inner.payload);
      const optParts = [];
      for (let i = 0; i < req.fileName.length; i += 1) {
        const meta = committedFiles.get(fileKey(req.shuffleKey, req.fileName[i]));
        if (!meta) {
          optParts.push(pbMessage(2, [pbVarint(1, STATUS_CODE.OPEN_STREAM_FAILED), pbString(3, 'not found')]));
          continue;
        }
        const raw = await loadCommittedBytes(meta);
        const data = applySortAndRange(raw, req.startIndex[i] ?? 0, req.endIndex[i] ?? 0x7fffffff);
        const streamId = nextStreamId++;
        streams.set(streamId, { streamId, data });
        metrics.openSuccess += 1;
        optParts.push(
          pbMessage(2, [
            pbVarint(1, STATUS_CODE.SUCCESS),
            pbBytes(2, encodePbStreamHandler({ streamId, numChunks: 1, chunkOffsets: [0, data.length] })),
          ]),
        );
      }
      socket.write(
        encodeRpcResponseFrame(
          rpc.requestId,
          encodeTransportMessage(MESSAGE_TYPE.BATCH_OPEN_STREAM_RESPONSE, Buffer.concat(optParts)),
        ),
      );
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.CHUNK_FETCH_REQUEST) {
      serveChunkFetch(socket, decodePbChunkFetchRequest(inner.payload));
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.READ_ADD_CREDIT) {
      let sid = 0n;
      let credit = 0;
      for (const item of decodeProto(inner.payload)) {
        if (item.field === 1 && item.wire === 0) sid = item.value;
        else if (item.field === 2 && item.wire === 0) credit = pbInt32(item.value);
      }
      const stream = streams.get(sid);
      if (stream) {
        stream.credit += credit;
        socket.write(encodeRpcResponseFrame(rpc.requestId, Buffer.alloc(0)));
        deliverCreditStream(socket, stream);
      }
      return;
    }
    if (inner.messageType === MESSAGE_TYPE.BUFFER_STREAM_END) {
      const end = decodePbBufferStreamEnd(inner.payload);
      streams.delete(end.streamId);
    }
  }

  const bridgeEntries = Object.entries(roleFds);
  const bridge = await createFdBridge(bridgeEntries.map(([, fd]) => fd));
  const roleBridgeIndex = Object.fromEntries(bridgeEntries.map(([role], idx) => [role, idx]));

  function createTransportServer(role, handler) {
    const sslEnabled = props[`celeborn.ssl.${role}.enabled`] === 'true';
    const onSocket = socket => {
      socket.setNoDelay(true);
      const saslState = { authenticated: !authEnabled || role === 'replicate' || role === 'internal', nonce: null };
      attachFrameReader(socket, async frame => {
        try {
          if (!saslState.authenticated) {
            const handled = await handleSaslFrame(socket, saslState, frame);
            if (handled) return;
            if (mutation !== 'accept-unauth-sasl') {
              const dec = decodeFrame(frame);
              if (dec.frameType === FRAME_TYPE.RPC_REQUEST || dec.frameType === FRAME_TYPE.PUSH_DATA || dec.frameType === FRAME_TYPE.PUSH_MERGED_DATA) {
                const reqId = dec.message.readBigInt64BE(0);
                socket.write(encodeRpcFailureFrame(reqId, 'Authentication required'));
              }
              socket.destroy();
              return;
            }
          }
          await handler(socket, frame);
        } catch {
          socket.destroy();
        }
      });
    };
    if (sslEnabled) {
      const trustStorePath = props[`celeborn.ssl.${role}.trustStore`];
      const trustStorePass = props[`celeborn.ssl.${role}.trustStorePassword`] ?? '';
      let caPem;
      if (trustStorePath) {
        const extracted = spawnSync('openssl', ['pkcs12', '-in', trustStorePath, '-passin', 'env:CELEBORN_P12_PASS', '-nokeys'], {
          encoding: 'utf8',
          env: { ...process.env, CELEBORN_P12_PASS: trustStorePass },
        });
        if (extracted.status !== 0) {
          throw new Error(`Failed to load PKCS#12 trustStore ${trustStorePath}: ${extracted.stderr}`);
        }
        caPem = extracted.stdout;
      }
      const tlsServer = tlsCreateServer(
        {
          pfx: readFileSync(props[`celeborn.ssl.${role}.keyStore`]),
          passphrase: props[`celeborn.ssl.${role}.keyStorePassword`] ?? '',
          ...(caPem
            ? {
                ca: caPem,
                requestCert: true,
                rejectUnauthorized: mutation !== 'skip-mtls',
              }
            : {}),
          minVersion: 'TLSv1.2',
          maxVersion: 'TLSv1.2',
        },
        onSocket,
      );
      bridge.onConnection(roleBridgeIndex[role], socket => tlsServer.emit('connection', socket));
      return tlsServer;
    }
    bridge.onConnection(roleBridgeIndex[role], onSocket);
    return null;
  }

  createTransportServer('rpc', handleRpcSocketFrame);
  createTransportServer('push', handlePushFrame);
  createTransportServer('replicate', handlePushFrame);
  createTransportServer('fetch', handleFetchFrame);
  if (roleFds.internal !== undefined) createTransportServer('internal', handleRpcSocketFrame);

  const httpServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const sendJson = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const sendText = (status, text) => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(text);
      };
      const allShuffles = [...new Set([...activeSlots.values(), ...committedFiles.values()].map(s => s.shuffleKey))];
      const allApps = [...new Set([...activeSlots.values(), ...committedFiles.values()].map(s => s.appId))];

      if (req.method === 'GET' && path === '/api/v1/workers') {
        sendJson(200, {
          host,
          rpcPort: mutation === 'bad-rest' ? 1 : rolePorts.rpc,
          pushPort: rolePorts.push,
          fetchPort: rolePorts.fetch,
          replicatePort: rolePorts.replicate,
          internalPort: rolePorts.internal ?? 0,
          isRegistered,
          isShutdown,
          isDecommissioning: false,
        });
        return;
      }
      if (req.method === 'POST' && path === '/api/v1/workers/exit') {
        isShutdown = true;
        sendJson(200, { success: true, message: 'Exiting gracefully' });
        maybeExitAfterDrain();
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/conf') {
        sendJson(200, { configs: Object.entries(props).map(([name, value]) => ({ name, value })) });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/shuffles') {
        sendJson(200, { shuffleIds: allShuffles });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/applications') {
        sendJson(200, { applications: allApps });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/shuffles/partitions') {
        sendJson(200, { primaryPartitions: {}, replicaPartitions: {} });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/workers/unavailable_peers') {
        sendJson(200, { peers: [] });
        return;
      }
      if (req.method === 'GET' && path === '/api/v1/thread_dump') {
        sendJson(200, { threadStacks: [] });
        return;
      }
      if (req.method === 'GET' && path === '/ping') {
        sendText(200, 'pong\n');
        return;
      }
      if (req.method === 'GET' && path === '/isRegistered') {
        sendText(200, `${isRegistered}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/isShutdown') {
        sendText(200, `${isShutdown}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/shuffle') {
        sendText(200, `${allShuffles.join('\n')}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/applications') {
        sendText(200, `${allApps.join('\n')}\n`);
        return;
      }
      if (req.method === 'GET' && path === '/listPartitionLocationInfo') {
        sendText(200, 'Primary:\nReplica:\n');
        return;
      }
      if (req.method === 'POST' && path === '/exit') {
        isShutdown = true;
        sendText(200, `Exit triggered: ${bodyText}\n`);
        maybeExitAfterDrain();
        return;
      }
      if (req.method === 'GET' && path === '/metrics/prometheus') {
        const lines = [
          `metrics_SlotsAllocated_Count{role="Worker"} ${metrics.slotsAllocated}`,
          `metrics_WriteDataSuccessCount_Count{role="Worker"} ${mutation === 'bad-metrics' ? 0 : metrics.writeSuccess}`,
          `metrics_WriteDataFailCount_Count{role="Worker"} ${metrics.writeFail}`,
          `metrics_CommitFilesFailCount_Count{role="Worker"} ${metrics.commitFail}`,
          `metrics_OpenStreamSuccessCount_Count{role="Worker"} ${metrics.openSuccess}`,
          `metrics_OpenStreamFailCount_Count{role="Worker"} ${metrics.openFail}`,
          `metrics_FetchLocalChunkSuccessCount_Count{role="Worker"} ${metrics.fetchLocalSuccess}`,
          `metrics_EvictedFileCount_Value{role="Worker"} ${metrics.evictedFiles}`,
          `metrics_EvictedLocalFileCount_Value{role="Worker"} ${metrics.evictedFiles}`,
        ];
        sendText(200, `${lines.join('\n')}\n`);
        return;
      }
      sendText(404, 'Not Found\n');
    });
  });
  bridge.onConnection(roleBridgeIndex.http, socket => httpServer.emit('connection', socket));

  await registerWithMaster();
  const hbMs = Math.max(200, Math.min(1000, Math.floor(Number(props['celeborn.worker.heartbeat.timeout'] ?? 4000) / 4)));
  const hbTimer = setInterval(() => {
    void sendHeartbeat();
  }, hbMs);
  hbTimer.unref();
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
