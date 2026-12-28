import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import {
  MismatchError,
  SetupError,
  applicationLost,
  commitFiles,
  fetchChunk,
  httpRequest,
  openConnection,
  openStream,
  performSaslDigestMd5,
  pushData,
  pushMergedData,
  registerApplication,
  requestSlots,
  reserveSlots,
  sendBufferStreamEnd,
  unregisterShuffle,
} from './client.mjs';
import {
  STATUS_CODE,
  STATUS_CODE_NAME,
  STORAGE_MASK,
  STREAM_TYPE,
  buildBatch,
  decodeRoaringBitmap,
  deterministicPayload,
  formatByteDiff,
  parseBatches,
} from './protocol.mjs';

const MAX_CAPTURED_LOG_BYTES = 16384;

function assert(condition, message) {
  if (!condition) throw new MismatchError(message);
}

function assertStatus(actual, expected, context) {
  if (actual !== expected) {
    throw new MismatchError(
      `${context}: expected status ${STATUS_CODE_NAME[expected] ?? expected} (${expected}), got ${STATUS_CODE_NAME[actual] ?? actual} (${actual})`,
    );
  }
}

function assertBytesEqual(expected, actual, label) {
  if (!Buffer.from(expected).equals(Buffer.from(actual))) {
    throw new MismatchError(formatByteDiff(expected, actual, label));
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function allocateFreePort() {
  const srv = createServer();
  await new Promise((resolveListen, rejectListen) => {
    srv.once('error', rejectListen);
    srv.listen(0, '127.0.0.1', resolveListen);
  });
  const port = srv.address().port;
  await new Promise(resolveClose => srv.close(resolveClose));
  return port;
}

async function listFilesRecursive(root) {
  const result = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) result.push(relative(root, full).split(sep).join('/'));
    }
  }
  await walk(root);
  return result;
}

function spawnTrackedProcess(label, command, args, options) {
  const child = spawn(command, args, options);
  const tracked = {
    label,
    child,
    output: '',
    exited: false,
    exitCode: null,
    signalCode: null,
    spawnError: null,
  };
  const collect = chunk => {
    tracked.output = `${tracked.output}${chunk.toString('utf8')}`.slice(-MAX_CAPTURED_LOG_BYTES);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  child.once('error', error => {
    tracked.spawnError = error;
    tracked.exited = true;
  });
  tracked.exitPromise = new Promise(resolveExit => {
    child.once('exit', (code, signal) => {
      tracked.exited = true;
      tracked.exitCode = code;
      tracked.signalCode = signal;
      resolveExit();
    });
  });
  return tracked;
}

async function stopTrackedProcess(tracked, signal = 'SIGKILL') {
  const { child } = tracked;
  if (!tracked.exited && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      void 0;
    }
  }
  await Promise.race([tracked.exitPromise, delay(5000)]);
}

function assertProcessAlive(proc) {
  if (proc.spawnError) {
    throw new SetupError(`${proc.label} failed to spawn: ${proc.spawnError.message}`);
  }
  if (proc.exited) {
    throw new MismatchError(
      `${proc.label} exited prematurely (code=${proc.exitCode}, signal=${proc.signalCode})\n${proc.output}`,
    );
  }
}

async function waitForCondition(predicate, timeoutMs, description, processes = []) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    for (const proc of processes) assertProcessAlive(proc);
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      if (error instanceof SetupError) throw error;
      lastError = error;
    }
    await delay(150);
  }
  const logs = processes
    .map(proc => `--- ${proc.label} ---\n${proc.output}`)
    .join('\n');
  const suffix = lastError ? `\nLast error: ${lastError.message}` : '';
  throw new MismatchError(`Timed out after ${timeoutMs}ms waiting for ${description}${suffix}\n${logs}`);
}

function writePropsText(props) {
  return (
    Object.entries(props)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n'
  );
}

function workerIdOf(worker) {
  return {
    host: '127.0.0.1',
    rpcPort: worker.ports.rpc,
    pushPort: worker.ports.push,
    fetchPort: worker.ports.fetch,
    replicatePort: worker.ports.replicate,
  };
}

function matchWorker(entry, worker) {
  return entry && entry.rpcPort === worker.ports.rpc && entry.pushPort === worker.ports.push;
}

function createLiveClusterHarness(ctx) {
  const processes = [];
  let workDir = null;

  async function ensureWorkDir() {
    if (!workDir) workDir = await mkdtemp(join(tmpdir(), 'celeborn-live-'));
    return workDir;
  }

  async function startMaster({ extraProps = {}, internalPort = false } = {}) {
    const dir = await ensureWorkDir();
    const rpc = await allocateFreePort();
    const http = await allocateFreePort();
    const internal = internalPort ? await allocateFreePort() : 0;
    const confPath = join(dir, `master-${rpc}.conf`);
    const props = {
      'celeborn.master.host': '127.0.0.1',
      'celeborn.master.port': String(rpc),
      'celeborn.master.endpoints': `127.0.0.1:${rpc}`,
      'celeborn.master.http.host': '127.0.0.1',
      'celeborn.master.http.port': String(http),
      'celeborn.metrics.enabled': 'false',
      'celeborn.master.heartbeat.worker.timeout': '6000',
      'celeborn.master.heartbeat.application.timeout': '60000',
      'celeborn.port.maxRetry': '0',
      ...(internalPort
        ? {
            'celeborn.internal.port.enabled': 'true',
            'celeborn.master.internal.port': String(internal),
            'celeborn.master.internal.endpoints': `127.0.0.1:${internal}`,
          }
        : {}),
      ...extraProps,
    };
    await writeFile(confPath, writePropsText(props), 'utf8');
    const proc = spawnTrackedProcess(
      'JVM Master',
      'java',
      [...ctx.jvmFlags, '-cp', ctx.classpath, 'org.apache.celeborn.service.deploy.master.Master', '--host', '127.0.0.1', '--properties-file', confPath],
      { cwd: ctx.source, env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    processes.push(proc);

    await waitForCondition(
      async () => {
        const res = await httpRequest(http, { path: '/api/v1/workers' }, 2000);
        return res.status === 200 && Array.isArray(res.json?.workers);
      },
      ctx.timeoutMs,
      'JVM Master HTTP /api/v1/workers readiness',
      [proc],
    );

    const master = {
      ports: { rpc, http, ...(internalPort ? { internal } : {}) },
      proc,
      async getWorkers() {
        const res = await httpRequest(http, { path: '/api/v1/workers' }, Math.min(ctx.timeoutMs, 5000));
        assert(res.status === 200 && res.json, `Master GET /api/v1/workers failed: ${res.status} ${res.body}`);
        return res.json;
      },
      async getShuffles() {
        const res = await httpRequest(http, { path: '/api/v1/shuffles' }, Math.min(ctx.timeoutMs, 5000));
        assert(res.status === 200 && Array.isArray(res.json?.shuffleIds), `Master GET /api/v1/shuffles failed: ${res.status} ${res.body}`);
        return res.json.shuffleIds;
      },
      async sendWorkerEvent(eventType, workers) {
        const res = await httpRequest(
          http,
          {
            method: 'POST',
            path: '/api/v1/workers/events',
            body: JSON.stringify({ eventType, workers: workers.map(workerIdOf) }),
            contentType: 'application/json',
          },
          Math.min(ctx.timeoutMs, 5000),
        );
        assert(
          res.status === 200 && res.json?.success === true,
          `Master POST /api/v1/workers/events (${eventType}) failed: ${res.status} ${res.body}`,
        );
        return res.json;
      },
    };
    return master;
  }

  async function startWorker({
    kind,
    label,
    master,
    storageDir,
    recoveryDir,
    ports: fixedPorts,
    includeInternal = false,
    extraProps = {},
    waitForRegister = true,
  }) {
    const dir = await ensureWorkDir();
    const storage = storageDir ?? join(dir, `storage-${label}-${Date.now()}`);
    const recovery = recoveryDir ?? join(dir, `recovery-${label}-${Date.now()}`);
    await mkdir(storage, { recursive: true });
    await mkdir(recovery, { recursive: true });

    const ports = fixedPorts ?? {
      rpc: await allocateFreePort(),
      push: await allocateFreePort(),
      fetch: await allocateFreePort(),
      replicate: await allocateFreePort(),
      http: await allocateFreePort(),
      ...(includeInternal ? { internal: await allocateFreePort() } : {}),
    };
    const confPath = join(dir, `worker-${label}-${Date.now()}.conf`);
    const props = {
      'celeborn.master.endpoints': `127.0.0.1:${master.ports.rpc}`,
      'celeborn.worker.rpc.port': String(ports.rpc),
      'celeborn.worker.push.port': String(ports.push),
      'celeborn.worker.fetch.port': String(ports.fetch),
      'celeborn.worker.replicate.port': String(ports.replicate),
      'celeborn.worker.http.host': '127.0.0.1',
      'celeborn.worker.http.port': String(ports.http),
      'celeborn.worker.storage.dirs': storage,
      'celeborn.worker.disk.monitor.enabled': 'false',
      'celeborn.metrics.enabled': 'false',
      'celeborn.port.maxRetry': '0',
      'celeborn.worker.heartbeat.timeout': '2000',
      'celeborn.worker.register.timeout': '60s',
      ...(includeInternal
        ? {
            'celeborn.internal.port.enabled': 'true',
            'celeborn.master.internal.endpoints': `127.0.0.1:${master.ports.internal}`,
            'celeborn.worker.internal.port': String(ports.internal),
          }
        : {}),
      ...extraProps,
    };
    await writeFile(confPath, writePropsText(props), 'utf8');

    const workerArgs = ['--host', '127.0.0.1', '--properties-file', confPath];
    const proc =
      kind === 'jvm'
        ? spawnTrackedProcess(
            label,
            'java',
            [...ctx.jvmFlags, '-cp', ctx.classpath, 'org.apache.celeborn.service.deploy.worker.Worker', ...workerArgs],
            { cwd: ctx.source, env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] },
          )
        : spawnTrackedProcess(label, ctx.rustBinary, workerArgs, {
            cwd: ctx.target,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
    processes.push(proc);

    const worker = { kind, label, ports, storage, recovery, proc };
    if (waitForRegister) {
      await waitForCondition(
        async () => {
          const res = await httpRequest(ports.http, { path: '/isRegistered' }, 2000);
          if (!res.ok && res.status !== 200) return false;
          return res.body.toLowerCase().includes('true');
        },
        ctx.timeoutMs,
        `${label} /isRegistered=true`,
        [master.proc, proc],
      );
      await waitForCondition(
        async () => {
          const info = await master.getWorkers();
          return info.workers.some(entry => matchWorker(entry, worker));
        },
        ctx.timeoutMs,
        `${label} appearing in Master /api/v1/workers`,
        [master.proc, proc],
      );
    }
    return worker;
  }

  async function cleanup() {
    await Promise.all(processes.map(proc => stopTrackedProcess(proc)));
    processes.length = 0;
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
      workDir = null;
    }
  }

  return { ensureWorkDir, startMaster, startWorker, cleanup };
}

function findMasterAllocatedLocations(requestResp, worker) {
  const primaries = [];
  const replicas = [];
  for (const resource of Object.values(requestResp.workerResource)) {
    for (const loc of resource.primaryPartitions) {
      if (loc.rpcPort === worker.ports.rpc) primaries.push(loc);
    }
    for (const loc of resource.replicaPartitions) {
      if (loc.rpcPort === worker.ports.rpc) replicas.push(loc);
    }
  }
  return { primaries, replicas };
}

async function readChunkBytes(fetchClient, handler, timeoutMs) {
  const chunks = [];
  for (let i = 0; i < handler.numChunks; i += 1) {
    const res = await fetchChunk(fetchClient, { streamId: handler.streamId, chunkIndex: i }, timeoutMs);
    assert(res.ok, `ChunkFetch(${i}) failed: ${res.error}`);
    chunks.push(res.chunk.body);
  }
  await sendBufferStreamEnd(fetchClient, { streamType: STREAM_TYPE.CHUNK_STREAM, streamId: handler.streamId });
  return Buffer.concat(chunks);
}

async function runReplicationPair(label, primary, replica, shuffleId, timeoutMs) {
  const appId = 'qualify-mixed-cluster';
  const shuffleKey = `${appId}-${shuffleId}`;
  const makePair = id => {
    const replicaLoc = {
      mode: 1,
      id,
      epoch: 0,
      host: '127.0.0.1',
      rpcPort: replica.ports.rpc,
      pushPort: replica.ports.push,
      fetchPort: replica.ports.fetch,
      replicatePort: replica.ports.replicate,
    };
    const primaryLoc = {
      mode: 0,
      id,
      epoch: 0,
      host: '127.0.0.1',
      rpcPort: primary.ports.rpc,
      pushPort: primary.ports.push,
      fetchPort: primary.ports.fetch,
      replicatePort: primary.ports.replicate,
      peer: replicaLoc,
    };
    return { primaryLoc, replicaLoc };
  };
  const pair0 = makePair(0);
  const pair1 = makePair(1);
  assertStatus(
    (await reserveSlots(primary.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [pair0.primaryLoc, pair1.primaryLoc] })).status,
    STATUS_CODE.SUCCESS,
    `${label}: ReserveSlots(primary)`,
  );
  assertStatus(
    (await reserveSlots(replica.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [pair0.replicaLoc, pair1.replicaLoc] })).status,
    STATUS_CODE.SUCCESS,
    `${label}: ReserveSlots(replica)`,
  );

  const p0m2Payload = deterministicPayload(`${label}-p0-m2`, 32768);
  const p0m0Payload = deterministicPayload(`${label}-p0-m0`, 16384);
  const p0m1Payload = deterministicPayload(`${label}-p0-m1`, 16384);
  const p1m0Payload = deterministicPayload(`${label}-p1-m0`, 12288);
  const batchA = buildBatch(2, 0, 0, p0m2Payload);
  const batchB = buildBatch(0, 0, 0, p0m0Payload);
  const batchC = buildBatch(1, 0, 0, p0m1Payload);
  const batchP1 = buildBatch(0, 0, 0, p1m0Payload);

  const pc = await openConnection(primary.ports.push, { timeoutMs });
  try {
    assertStatus(
      (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batchA }, timeoutMs)).status,
      STATUS_CODE.SUCCESS,
      `${label}: PushData(0-0)`,
    );
    assertStatus(
      (
        await pushMergedData(
          pc,
          { shuffleKey, partitionUniqueIds: ['0-0', '1-0'], batchOffsets: [0, batchB.length], body: Buffer.concat([batchB, batchP1]) },
          timeoutMs,
        )
      ).status,
      STATUS_CODE.SUCCESS,
      `${label}: PushMergedData(0-0, 1-0)`,
    );
    assertStatus(
      (await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batchC }, timeoutMs)).status,
      STATUS_CODE.SUCCESS,
      `${label}: PushData(0-0, m1)`,
    );
  } finally {
    pc.close();
  }

  const c1 = await commitFiles(primary.ports.rpc, {
    applicationId: appId,
    shuffleId,
    primaryIds: ['0-0', '1-0'],
    mapAttempts: [0, 0, 0],
    epoch: 1,
  });
  const c2 = await commitFiles(replica.ports.rpc, {
    applicationId: appId,
    shuffleId,
    replicaIds: ['0-0', '1-0'],
    mapAttempts: [0, 0, 0],
    epoch: 1,
  });
  assertStatus(c1.status, STATUS_CODE.SUCCESS, `${label}: CommitFiles(primary)`);
  assertStatus(c2.status, STATUS_CODE.SUCCESS, `${label}: CommitFiles(replica)`);
  assert(
    c1.committedPrimaryIds.includes('0-0') && c1.committedPrimaryIds.includes('1-0'),
    `${label}: CommitFiles(primary) missing committedPrimaryIds`,
  );
  assert(
    c2.committedReplicaIds.includes('0-0') && c2.committedReplicaIds.includes('1-0'),
    `${label}: CommitFiles(replica) missing committedReplicaIds`,
  );

  const expected0 = Buffer.concat([batchA, batchB, batchC]);
  for (const [side, worker, mode] of [
    ['primary', primary, 0],
    ['replica', replica, 1],
  ]) {
    const fc = await openConnection(worker.ports.fetch, { timeoutMs });
    try {
      const opened0 = await openStream(fc, { shuffleKey, fileName: `0-0-${mode}` }, timeoutMs);
      assert(opened0.ok, `${label}: ${side} OpenStream(0-0-${mode}) failed: ${opened0.error}`);
      assertBytesEqual(expected0, await readChunkBytes(fc, opened0.handler, timeoutMs), `${label}: ${side} 0-0-${mode}`);

      const opened1 = await openStream(fc, { shuffleKey, fileName: `1-0-${mode}` }, timeoutMs);
      assert(opened1.ok, `${label}: ${side} OpenStream(1-0-${mode}) failed: ${opened1.error}`);
      assertBytesEqual(batchP1, await readChunkBytes(fc, opened1.handler, timeoutMs), `${label}: ${side} 1-0-${mode}`);

      const subOpen = await openStream(fc, { shuffleKey, fileName: `0-0-${mode}`, startIndex: 1, endIndex: 2 }, timeoutMs);
      assert(subOpen.ok, `${label}: ${side} sub-range OpenStream failed: ${subOpen.error}`);
      const subBatches = parseBatches(await readChunkBytes(fc, subOpen.handler, timeoutMs));
      assert(
        subBatches.length === 1 && subBatches[0].mapId === 1 && subBatches[0].payload.equals(p0m1Payload),
        `${label}: ${side} sub-range [1,2) sort/payload verification failed`,
      );
    } finally {
      fc.close();
    }
  }
}

export const LIVE_SCENARIOS = [
  {
    id: 'live-register-heartbeat-and-request-slots',
    async run(ctx) {
      const harness = createLiveClusterHarness(ctx);
      try {
        const master = await harness.startMaster();
        const worker = await harness.startWorker({ kind: ctx.subjectKind, label: `${ctx.subjectKind}-worker`, master });

        const info0 = await master.getWorkers();
        const entry0 = info0.workers.find(item => matchWorker(item, worker));
        assert(entry0, 'Master /api/v1/workers missing registered worker');
        assert(entry0.host === '127.0.0.1', `Expected worker host 127.0.0.1, got ${entry0.host}`);
        assert(entry0.rpcPort === worker.ports.rpc, `rpcPort mismatch: ${entry0.rpcPort}`);
        assert(entry0.pushPort === worker.ports.push, `pushPort mismatch: ${entry0.pushPort}`);
        assert(entry0.fetchPort === worker.ports.fetch, `fetchPort mismatch: ${entry0.fetchPort}`);
        assert(entry0.replicatePort === worker.ports.replicate, `replicatePort mismatch: ${entry0.replicatePort}`);
        assert(
          typeof entry0.diskInfos === 'object' && entry0.diskInfos !== null && Object.keys(entry0.diskInfos).length >= 1,
          `Expected non-empty diskInfos on Master /api/v1/workers, got ${JSON.stringify(entry0.diskInfos)}`,
        );
        assert(
          String(entry0.workerState ?? '').toLowerCase() === 'normal',
          `Expected workerState=Normal on Master, got ${entry0.workerState}`,
        );
        const firstHb = Number(entry0.lastHeartbeatTimestamp ?? 0);
        assert(firstHb > 0, `Expected positive lastHeartbeatTimestamp, got ${entry0.lastHeartbeatTimestamp}`);

        await waitForCondition(
          async () => {
            const info = await master.getWorkers();
            const entry = info.workers.find(item => matchWorker(item, worker));
            return entry && Number(entry.lastHeartbeatTimestamp ?? 0) > firstHb;
          },
          Math.min(ctx.timeoutMs, 15000),
          'advancing lastHeartbeatTimestamp on live JVM Master',
          [master.proc, worker.proc],
        );

        const appId = 'live-req-slots';
        const shuffleId = 1;
        const shuffleKey = `${appId}-${shuffleId}`;
        const slotResp = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId, partitionIdList: [0, 1], shouldReplicate: false, availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { timeoutMs: ctx.timeoutMs },
        );
        assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots');
        const { primaries } = findMasterAllocatedLocations(slotResp, worker);
        assert(primaries.length === 2, `Expected Master to allocate 2 primary slots on worker, got ${primaries.length}`);

        assertStatus(
          (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: primaries, rangeReadFilter: true })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(Master-allocated)',
        );

        const m2 = deterministicPayload('live-m2', 8192);
        const m0 = deterministicPayload('live-m0', 8192);
        const m1 = deterministicPayload('live-m1', 8192);
        const bA = buildBatch(2, 0, 0, m2);
        const bB = buildBatch(0, 0, 0, m0);
        const bC = buildBatch(1, 0, 0, m1);
        const p0Id = `${primaries[0].id}-${primaries[0].epoch}`;
        const p1Id = `${primaries[1].id}-${primaries[1].epoch}`;
        const p1Batch = buildBatch(0, 0, 0, deterministicPayload('live-p1', 4096));

        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: p0Id, body: bA }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(m2)');
          assertStatus(
            (await pushMergedData(pc, { shuffleKey, partitionUniqueIds: [p0Id, p1Id], batchOffsets: [0, bB.length], body: Buffer.concat([bB, p1Batch]) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushMergedData',
          );
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: p0Id, body: bC }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(m1)');
        } finally {
          pc.close();
        }

        const commit = await commitFiles(worker.ports.rpc, {
          applicationId: appId,
          shuffleId,
          primaryIds: [p0Id, p1Id],
          mapAttempts: [0, 0, 0],
          epoch: 1,
        });
        assertStatus(commit.status, STATUS_CODE.SUCCESS, 'CommitFiles');
        assert(commit.committedPrimaryIds.includes(p0Id) && commit.committedPrimaryIds.includes(p1Id), 'CommitFiles missing primary IDs');
        const bitmap = commit.mapIdBitmap[p0Id];
        assert(bitmap && bitmap.length > 0, `CommitFiles missing mapIdBitmap[${p0Id}]`);
        const mapIds = decodeRoaringBitmap(bitmap);
        assert(mapIds.has(0) && mapIds.has(1) && mapIds.has(2), `Unexpected mapIdBitmap: [${[...mapIds].join(',')}]`);

        const shuffles = await master.getShuffles();
        assert(shuffles.includes(shuffleKey), `Master /api/v1/shuffles missing ${shuffleKey}: ${JSON.stringify(shuffles)}`);

        const fc = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const opened = await openStream(fc, { shuffleKey, fileName: `${p0Id}-0` }, ctx.timeoutMs);
          assert(opened.ok, `OpenStream failed: ${opened.error}`);
          assertBytesEqual(Buffer.concat([bA, bB, bC]), await readChunkBytes(fc, opened.handler, ctx.timeoutMs), 'Master-allocated partition');
          const subOpen = await openStream(fc, { shuffleKey, fileName: `${p0Id}-0`, startIndex: 1, endIndex: 2 }, ctx.timeoutMs);
          assert(subOpen.ok, `Sub-range OpenStream failed: ${subOpen.error}`);
          const subBatches = parseBatches(await readChunkBytes(fc, subOpen.handler, ctx.timeoutMs));
          assert(subBatches.length === 1 && subBatches[0].mapId === 1 && subBatches[0].payload.equals(m1), 'Sub-range [1,2) mismatch');
        } finally {
          fc.close();
        }

        assertStatus((await unregisterShuffle(master.ports.rpc, { appId, shuffleId }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'UnregisterShuffle');
        await waitForCondition(
          async () => !(await master.getShuffles()).includes(shuffleKey),
          Math.min(ctx.timeoutMs, 10000),
          `Master removing ${shuffleKey} after UnregisterShuffle`,
          [master.proc, worker.proc],
        );

        return 'Master registration metadata, advancing heartbeat, RequestSlots allocation, mapIdBitmap, and UnregisterShuffle verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'live-shuffle-expiry-and-application-lost',
    async run(ctx) {
      const harness = createLiveClusterHarness(ctx);
      try {
        const master = await harness.startMaster();
        const worker = await harness.startWorker({ kind: ctx.subjectKind, label: `${ctx.subjectKind}-worker`, master });

        const appId = 'live-expiry-app';
        const shuffleId = 2;
        const shuffleKey = `${appId}-${shuffleId}`;
        const slotResp = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { timeoutMs: ctx.timeoutMs },
        );
        assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots(expiry)');
        const { primaries } = findMasterAllocatedLocations(slotResp, worker);
        assert(primaries.length === 1, 'Expected 1 allocated slot');
        const pId = `${primaries[0].id}-${primaries[0].epoch}`;

        assertStatus(
          (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: primaries })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(expiry)',
        );
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: buildBatch(0, 0, 0, deterministicPayload('expire', 4096)) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(expiry)',
          );
        } finally {
          pc.close();
        }
        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: [pId], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(expiry)',
        );
        assert((await master.getShuffles()).includes(shuffleKey), `Master missing active shuffle ${shuffleKey}`);

        assertStatus(
          (await applicationLost(master.ports.rpc, { appId }, { timeoutMs: ctx.timeoutMs })).status,
          STATUS_CODE.SUCCESS,
          'Master ApplicationLost',
        );

        await waitForCondition(
          async () => !(await master.getShuffles()).includes(shuffleKey),
          Math.min(ctx.timeoutMs, 10000),
          `Master dropping ${shuffleKey} after ApplicationLost`,
          [master.proc, worker.proc],
        );

        await waitForCondition(
          async () => {
            const fc = await openConnection(worker.ports.fetch, { timeoutMs: 3000 });
            try {
              const res = await openStream(fc, { shuffleKey, fileName: `${pId}-0` }, 3000);
              return !res.ok;
            } finally {
              fc.close();
            }
          },
          Math.min(ctx.timeoutMs, 15000),
          `Worker rejecting OpenStream for expired shuffle ${shuffleKey}`,
          [master.proc, worker.proc],
        );

        await waitForCondition(
          async () => !(await listFilesRecursive(worker.storage)).some(file => file.includes(shuffleKey)),
          Math.min(ctx.timeoutMs, 10000),
          `Worker deleting on-disk files for expired shuffle ${shuffleKey}`,
          [master.proc, worker.proc],
        );

        return 'Master ApplicationLost -> HeartbeatFromWorkerResponse.expiredShuffleKeys -> worker disk & stream cleanup verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'live-worker-events-decommission-recommission-and-exit',
    async run(ctx) {
      const harness = createLiveClusterHarness(ctx);
      try {
        const master = await harness.startMaster();
        const worker = await harness.startWorker({ kind: ctx.subjectKind, label: `${ctx.subjectKind}-worker`, master });

        const appId = 'live-events-app';
        const shuffleId = 3;
        const shuffleKey = `${appId}-${shuffleId}`;
        const slotResp = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { timeoutMs: ctx.timeoutMs },
        );
        assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots(events)');
        const { primaries } = findMasterAllocatedLocations(slotResp, worker);
        const pId = `${primaries[0].id}-${primaries[0].epoch}`;
        assertStatus(
          (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: primaries })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(events)',
        );
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: buildBatch(0, 0, 0, deterministicPayload('events', 1024)) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(events)',
          );
        } finally {
          pc.close();
        }
        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: [pId], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(events)',
        );

        await master.sendWorkerEvent('DECOMMISSIONTHENIDLE', [worker]);
        await waitForCondition(
          async () => {
            const mInfo = await master.getWorkers();
            const wInfo = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000);
            return (
              Array.isArray(mInfo.decommissioningWorkers) &&
              mInfo.decommissioningWorkers.some(item => matchWorker(item, worker)) &&
              wInfo.status === 200 &&
              wInfo.json?.isDecommissioning === true &&
              wInfo.json?.isShutdown === true
            );
          },
          Math.min(ctx.timeoutMs, 15000),
          'Master DECOMMISSIONTHENIDLE -> REPORT_WORKER_DECOMMISSION',
          [master.proc, worker.proc],
        );

        assertStatus(
          (await applicationLost(master.ports.rpc, { appId }, { timeoutMs: ctx.timeoutMs })).status,
          STATUS_CODE.SUCCESS,
          'ApplicationLost(events)',
        );
        await waitForCondition(
          async () => {
            const wInfo = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000);
            return wInfo.status === 200 && String(wInfo.json?.workerState ?? '').toLowerCase() === 'idle';
          },
          Math.min(ctx.timeoutMs, 15000),
          'Worker transitioning to Idle after shuffle expiry',
          [master.proc, worker.proc],
        );

        await master.sendWorkerEvent('RECOMMISSION', [worker]);
        await waitForCondition(
          async () => {
            const wInfo = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000);
            const mInfo = await master.getWorkers();
            const mEntry = mInfo.workers.find(item => matchWorker(item, worker));
            return (
              wInfo.status === 200 &&
              wInfo.json?.isShutdown === false &&
              wInfo.json?.isDecommissioning === false &&
              mEntry &&
              String(mEntry.workerState ?? '').toLowerCase() === 'normal'
            );
          },
          Math.min(ctx.timeoutMs, 15000),
          'Master RECOMMISSION -> worker Normal',
          [master.proc, worker.proc],
        );

        const postSlotResp = await requestSlots(
          master.ports.rpc,
          { applicationId: 'live-after-recomm', shuffleId: 4, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { timeoutMs: ctx.timeoutMs },
        );
        assertStatus(postSlotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots after RECOMMISSION');

        const exitResp = await httpRequest(
          worker.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'IMMEDIATELY' }), contentType: 'application/json' },
          ctx.timeoutMs,
        );
        assert(exitResp.status === 200 && exitResp.json?.success === true, `POST /api/v1/workers/exit IMMEDIATELY failed: ${exitResp.status} ${exitResp.body}`);
        await Promise.race([worker.proc.exitPromise, delay(Math.min(ctx.timeoutMs, 15000))]);
        assert(worker.proc.exited && worker.proc.exitCode === 0, `IMMEDIATELY exit expected code 0, got code=${worker.proc.exitCode} signal=${worker.proc.signalCode}`);

        await waitForCondition(
          async () => {
            const mInfo = await master.getWorkers();
            return (
              Array.isArray(mInfo.lostWorkers) &&
              mInfo.lostWorkers.some(item => matchWorker(item.worker, worker)) &&
              !mInfo.workers.some(item => matchWorker(item, worker))
            );
          },
          Math.min(ctx.timeoutMs, 10000),
          'Master recording WORKER_LOST in lostWorkers',
          [master.proc],
        );

        return 'Master DECOMMISSIONTHENIDLE -> REPORT_WORKER_DECOMMISSION -> Idle -> RECOMMISSION -> Normal -> IMMEDIATELY WORKER_LOST verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'live-graceful-drain-and-unavailable-report',
    async run(ctx) {
      const harness = createLiveClusterHarness(ctx);
      try {
        const master = await harness.startMaster();
        const dir = await harness.ensureWorkDir();
        const recoveryDir = join(dir, 'graceful-recovery');
        const worker = await harness.startWorker({
          kind: ctx.subjectKind,
          label: `${ctx.subjectKind}-graceful`,
          master,
          recoveryDir,
          extraProps: {
            'celeborn.worker.graceful.shutdown.enabled': 'true',
            'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
            'celeborn.worker.graceful.shutdown.checkSlotsFinished.interval': '100ms',
            'celeborn.worker.graceful.shutdown.checkSlotsFinished.timeout': '15s',
            'celeborn.worker.graceful.shutdown.timeout': '20s',
          },
        });

        const appId = 'live-graceful-app';
        const shuffleId = 5;
        const shuffleKey = `${appId}-${shuffleId}`;
        const slotResp = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { timeoutMs: ctx.timeoutMs },
        );
        assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master RequestSlots(graceful)');
        const { primaries } = findMasterAllocatedLocations(slotResp, worker);
        const pId = `${primaries[0].id}-${primaries[0].epoch}`;

        assertStatus(
          (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: primaries })).status,
          STATUS_CODE.SUCCESS,
          'ReserveSlots(graceful)',
        );
        const pc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus(
            (await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: buildBatch(0, 0, 0, deterministicPayload('graceful', 2048)) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(pre-drain)',
          );
        } finally {
          pc.close();
        }

        const exitResp = await httpRequest(
          worker.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'GRACEFUL' }), contentType: 'application/json' },
          ctx.timeoutMs,
        );
        assert(exitResp.status === 200 && exitResp.json?.success === true, `POST /api/v1/workers/exit GRACEFUL failed: ${exitResp.status} ${exitResp.body}`);

        await waitForCondition(
          async () => {
            const wInfo = await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, 3000);
            const mInfo = await master.getWorkers();
            const reportedOnMaster =
              (mInfo.shutdownWorkers ?? []).some(item => matchWorker(item, worker)) ||
              (mInfo.excludedWorkers ?? []).some(item => matchWorker(item, worker));
            return wInfo.status === 200 && wInfo.json?.isShutdown === true && reportedOnMaster;
          },
          Math.min(ctx.timeoutMs, 15000),
          'Master recording draining worker in shutdownWorkers/excludedWorkers',
          [master.proc, worker.proc],
        );

        const rejected = await reserveSlots(worker.ports.rpc, {
          applicationId: appId,
          shuffleId: 6,
          primaryLocations: primaries,
        });
        assertStatus(rejected.status, STATUS_CODE.WORKER_SHUTDOWN, 'ReserveSlots during GRACEFUL drain');

        const drainPc = await openConnection(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          const drainPush = await pushData(
            drainPc,
            { shuffleKey, partitionUniqueId: pId, body: buildBatch(0, 0, 1, deterministicPayload('during-drain', 512)) },
            ctx.timeoutMs,
          );
          assertStatus(drainPush.status, STATUS_CODE.HARD_SPLIT, 'PushData during GRACEFUL drain');
        } finally {
          drainPc.close();
        }

        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: [pId], mapAttempts: [0], epoch: 1 })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(in-flight drain)',
        );
        await Promise.race([worker.proc.exitPromise, delay(Math.min(ctx.timeoutMs, 20000))]);
        assert(worker.proc.exited && worker.proc.exitCode === 0, `GRACEFUL exit expected code 0, got code=${worker.proc.exitCode} signal=${worker.proc.signalCode}`);

        return 'Master GRACEFUL drain -> shutdownWorkers/excludedWorkers -> WORKER_SHUTDOWN/HARD_SPLIT -> exit 0 verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'live-crash-recovery-and-master-reregister',
    async run(ctx) {
      const harness = createLiveClusterHarness(ctx);
      try {
        const master = await harness.startMaster();
        const dir = await harness.ensureWorkDir();
        const storageDir = join(dir, 'crash-storage');
        const recoveryDir = join(dir, 'crash-recovery');
        const recoveryProps = {
          'celeborn.worker.graceful.shutdown.enabled': 'true',
          'celeborn.worker.graceful.shutdown.recoverPath': recoveryDir,
          'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.interval': '50ms',
          'celeborn.worker.graceful.shutdown.saveCommittedFileInfo.sync': 'true',
        };
        const fixedPorts = {
          rpc: await allocateFreePort(),
          push: await allocateFreePort(),
          fetch: await allocateFreePort(),
          replicate: await allocateFreePort(),
          http: await allocateFreePort(),
        };

        const w1 = await harness.startWorker({
          kind: ctx.subjectKind,
          label: `${ctx.subjectKind}-before-crash`,
          master,
          storageDir,
          recoveryDir,
          ports: fixedPorts,
          extraProps: recoveryProps,
        });

        const appId = 'live-crash-app';
        const committedKey = `${appId}-10`;
        const uncommittedKey = `${appId}-11`;
        const sCommitted = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId: 10, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { timeoutMs: ctx.timeoutMs },
        );
        const sUncommitted = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId: 11, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { timeoutMs: ctx.timeoutMs },
        );
        assertStatus(sCommitted.status, STATUS_CODE.SUCCESS, 'Master RequestSlots(committed)');
        assertStatus(sUncommitted.status, STATUS_CODE.SUCCESS, 'Master RequestSlots(uncommitted)');
        const cLocs = findMasterAllocatedLocations(sCommitted, w1).primaries;
        const uLocs = findMasterAllocatedLocations(sUncommitted, w1).primaries;
        const cId = `${cLocs[0].id}-${cLocs[0].epoch}`;
        const uId = `${uLocs[0].id}-${uLocs[0].epoch}`;

        assertStatus((await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 10, primaryLocations: cLocs })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(committed)');
        assertStatus((await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId: 11, primaryLocations: uLocs })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(uncommitted)');

        const committedBatch = buildBatch(0, 0, 0, deterministicPayload('live-durable', 6144));
        const pc = await openConnection(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        try {
          assertStatus((await pushData(pc, { shuffleKey: committedKey, partitionUniqueId: cId, body: committedBatch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(committed)');
          assertStatus(
            (await pushData(pc, { shuffleKey: uncommittedKey, partitionUniqueId: uId, body: buildBatch(0, 0, 0, deterministicPayload('live-ephemeral', 2048)) }, ctx.timeoutMs)).status,
            STATUS_CODE.SUCCESS,
            'PushData(uncommitted)',
          );
        } finally {
          pc.close();
        }
        assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId: 10, primaryIds: [cId], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(before SIGKILL)');
        if (ctx.subjectKind === 'jvm') await delay(250);

        await stopTrackedProcess(w1.proc, 'SIGKILL');
        assert(w1.proc.exited && w1.proc.signalCode === 'SIGKILL', 'Expected SIGKILL termination');

        const w2 = await harness.startWorker({
          kind: ctx.subjectKind,
          label: `${ctx.subjectKind}-after-crash`,
          master,
          storageDir,
          recoveryDir,
          ports: fixedPorts,
          extraProps: recoveryProps,
        });
        const fc = await openConnection(w2.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const okOpen = await openStream(fc, { shuffleKey: committedKey, fileName: `${cId}-0` }, ctx.timeoutMs);
          assert(okOpen.ok, `Committed partition lost after SIGKILL + restart: ${okOpen.error}`);
          assertBytesEqual(committedBatch, await readChunkBytes(fc, okOpen.handler, ctx.timeoutMs), 'recovered committed partition');
          const badOpen = await openStream(fc, { shuffleKey: uncommittedKey, fileName: `${uId}-0` }, ctx.timeoutMs);
          assert(!badOpen.ok, 'Uncommitted partition must be rejected after crash recovery');
        } finally {
          fc.close();
        }

        return 'SIGKILL crash recovery and re-registration with live JVM Master verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'live-sasl-auth-and-internal-endpoint',
    async run(ctx) {
      const harness = createLiveClusterHarness(ctx);
      try {
        const master = await harness.startMaster({
          internalPort: true,
          extraProps: { 'celeborn.auth.enabled': 'true' },
        });
        const worker = await harness.startWorker({
          kind: ctx.subjectKind,
          label: `${ctx.subjectKind}-sasl`,
          master,
          includeInternal: true,
          extraProps: { 'celeborn.auth.enabled': 'true' },
        });

        const appId = 'live-sasl-app';
        const secret = 'live-sasl-secret-key';
        const authClient = await registerApplication(master.ports.rpc, { appId, secret }, ctx.timeoutMs);
        let primaries;
        try {
          const slotResp = await requestSlots(
            master.ports.rpc,
            { applicationId: appId, shuffleId: 20, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
            { client: authClient, timeoutMs: ctx.timeoutMs },
          );
          assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master authenticated RequestSlots');
          primaries = findMasterAllocatedLocations(slotResp, worker).primaries;
          assert(primaries.length === 1, 'Expected Master to allocate 1 slot on SASL worker');
        } finally {
          authClient.close();
        }

        const sasl = { appId, secret };
        const shuffleKey = `${appId}-20`;
        const pId = `${primaries[0].id}-${primaries[0].epoch}`;

        let reserved = false;
        let lastErr = null;
        const reserveDeadline = Date.now() + Math.min(ctx.timeoutMs, 10000);
        while (Date.now() < reserveDeadline) {
          try {
            const res = await reserveSlots(
              worker.ports.rpc,
              { applicationId: appId, shuffleId: 20, primaryLocations: primaries },
              { sasl, timeoutMs: ctx.timeoutMs },
            );
            assertStatus(res.status, STATUS_CODE.SUCCESS, 'ReserveSlots(SASL)');
            reserved = true;
            break;
          } catch (error) {
            lastErr = error;
            await delay(100);
          }
        }
        assert(reserved, `Worker did not authenticate ${appId} after Master pushed ApplicationMeta: ${lastErr?.message ?? lastErr}`);

        const batch = buildBatch(0, 0, 0, deterministicPayload('live-sasl', 4096));
        const pc = await openConnection(worker.ports.push, { sasl, timeoutMs: ctx.timeoutMs });
        try {
          assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: pId, body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(SASL)');
        } finally {
          pc.close();
        }
        assertStatus(
          (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId: 20, primaryIds: [pId], mapAttempts: [0], epoch: 1 }, { sasl, timeoutMs: ctx.timeoutMs })).status,
          STATUS_CODE.SUCCESS,
          'CommitFiles(SASL)',
        );

        const fc = await openConnection(worker.ports.fetch, { sasl, timeoutMs: ctx.timeoutMs });
        try {
          const opened = await openStream(fc, { shuffleKey, fileName: `${pId}-0` }, ctx.timeoutMs);
          assert(opened.ok, `OpenStream(SASL) failed: ${opened.error}`);
          assertBytesEqual(batch, await readChunkBytes(fc, opened.handler, ctx.timeoutMs), 'SASL fetched bytes');
        } finally {
          fc.close();
        }

        const badSasl = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        try {
          const auth = await performSaslDigestMd5(badSasl, appId, `${secret}-wrong`, 5000);
          assert(!auth.ok, 'SASL worker accepted wrong secret');
        } finally {
          badSasl.close();
        }

        const unauth = await openConnection(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        let unauthRejected = false;
        try {
          const opened = await openStream(unauth, { shuffleKey, fileName: `${pId}-0` }, 5000);
          if (!opened.ok) unauthRejected = true;
        } catch (error) {
          const msg = String(error?.message ?? error);
          if (!/timed out/i.test(msg) && /Connection closed|Authentication|SASL|ECONNRESET|EPIPE/i.test(msg)) {
            unauthRejected = true;
          } else {
            throw error;
          }
        } finally {
          unauth.close();
        }
        assert(unauthRejected, 'Unauthenticated OpenStream was not rejected');

        return 'Master auth registration -> MasterInternalEndpoint/WorkerInternalEndpoint ApplicationMeta push -> DIGEST-MD5 enforcement verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
  {
    id: 'live-bidirectional-mixed-replication',
    mixedOnly: true,
    async run(ctx) {
      const harness = createLiveClusterHarness(ctx);
      try {
        const master = await harness.startMaster();
        const jvmWorker = await harness.startWorker({ kind: 'jvm', label: 'JVM Worker', master });
        const rustWorker = await harness.startWorker({ kind: 'rust', label: 'Rust Worker', master });
        await runReplicationPair('jvm-primary-to-rust-replica', jvmWorker, rustWorker, 100, ctx.timeoutMs);
        await runReplicationPair('rust-primary-to-jvm-replica', rustWorker, jvmWorker, 101, ctx.timeoutMs);
        return 'Bidirectional live replication (JVM<->Rust) with CommitFiles IDs and sub-range [1,2) sort verified';
      } finally {
        await harness.cleanup();
      }
    },
  },
];

export const LIVE_SCENARIO_IDS = LIVE_SCENARIOS.map(scenario => scenario.id);
