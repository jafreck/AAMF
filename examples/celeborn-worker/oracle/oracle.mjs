#!/usr/bin/env node
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { MismatchError, SetupError, commitFiles, openConnection, openStream, pushData, pushMergedData, reserveSlots, fetchChunk, sendBufferStreamEnd } from './client.mjs';
import { startMockMasters } from './mock-master.mjs';
import { startMockS3 } from './mock-s3.mjs';
import { STATUS_CODE, STREAM_TYPE, buildBatch, deterministicPayload, parseBatches } from './protocol.mjs';
import { startHdfsBackend } from './hdfs-container.mjs';
import { HDFS_SCENARIOS, HDFS_SCENARIO_IDS } from './hdfs-scenarios.mjs';
import { SCENARIOS, SCENARIO_IDS } from './scenarios.mjs';

const PINNED_COMMIT = '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23';

const FLAGS = {
  target: { type: 'string' },
  source: { type: 'string' },
  binary: { type: 'string' },
  profile: { type: 'string', default: 'debug' },
  case: { type: 'string' },
  timeout: { type: 'string', default: '30000' },
  'skip-build': { type: 'boolean', default: false },
  'certify-jvm': { type: 'boolean', default: false },
  'hdfs-uri': { type: 'string' },
  'webhdfs-uri': { type: 'string' },
  'hdfs-image': { type: 'string' },
  'container-runtime': { type: 'string' },
  hdfs: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
};

function usage() {
  return [
    'oracle.mjs <verify|certify-jvm|qualify-live|qualify-hdfs|list> [options]',
    '  verify --target <dir> [--case <id>] [--binary <path>] [--profile <debug|release>] [--timeout <ms>]',
    '  certify-jvm --source <celeborn-0.7.0-dir> [--case <id>] [--skip-build] [--timeout <ms>]',
    '  qualify-live --source <celeborn-0.7.0-dir> --target <rust-dir> [--binary <path>] [--timeout <ms>]',
    '  qualify-hdfs [--certify-jvm --source <celeborn-0.7.0-dir>] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--skip-build] [--timeout <ms>]',
    '  list [--hdfs]',
  ].join('\n');
}

function requireOption(value, name) {
  if (!value) throw new SetupError(`Missing required option: --${name}`);
  return value;
}

function readInheritedListeners() {
  const count = Number(process.env.LISTEN_FDS ?? 0);
  const names = (process.env.LISTEN_FDNAMES ?? '').split(':').filter(Boolean);
  if (!Number.isInteger(count) || count < 1 || names.length !== count) {
    throw new SetupError('Oracle requires inherited loopback listeners via LISTEN_FDS and LISTEN_FDNAMES');
  }
  let ports;
  try {
    ports = JSON.parse(process.env.CADRE_LOOPBACK_PORTS ?? '');
  } catch {
    throw new SetupError('Missing or invalid CADRE_LOOPBACK_PORTS');
  }
  if (!ports || typeof ports !== 'object' || Array.isArray(ports)) {
    throw new SetupError('Invalid CADRE_LOOPBACK_PORTS object');
  }
  for (const name of names) {
    const port = ports[name];
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SetupError(`Missing valid loopback port for listener ${name}`);
    }
  }
  return { count, names, ports };
}

async function resolveCandidateBinary(target, override, profile = 'debug') {
  const candidates = [];
  if (override) candidates.push(resolve(override));
  for (const envName of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
    const dir = process.env[envName];
    if (!dir) continue;
    candidates.push(resolve(dir, profile, 'celeborn-worker'));
    candidates.push(resolve(target, dir, profile, 'celeborn-worker'));
  }
  candidates.push(join(target, 'target', profile, 'celeborn-worker'));
  candidates.push(join(target, profile, 'celeborn-worker'));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new SetupError(`Missing Celeborn Worker executable (${profile}); tried: ${candidates.join(', ')}`);
}

function selectScenarios(caseId) {
  if (!caseId) return SCENARIOS;
  const found = SCENARIOS.find(item => item.id === caseId);
  if (!found) throw new SetupError(`Unknown oracle case: ${caseId}. Valid cases: ${SCENARIO_IDS.join(', ')}`);
  return [found];
}

function masterSpecsFromListeners(listeners) {
  const mapping = [
    ['master-rpc', 'master'],
    ['master-internal-rpc', 'master'],
    ['master1-rpc', 'master1'],
    ['master2-rpc', 'master2'],
  ];
  const specs = [];
  for (const [name, masterId] of mapping) {
    const index = listeners.names.indexOf(name);
    if (index < 0) continue;
    specs.push({ name, masterId, fd: 3 + index, port: listeners.ports[name] });
  }
  if (specs.length === 0) throw new SetupError('Oracle requires at least one master loopback listener');
  return specs;
}

async function runSuite(scenarios, ctx) {
  const passed = [];
  const failed = [];
  for (const scenario of scenarios) {
    ctx.masters.reset();
    ctx.mockS3?.reset();
    const start = Date.now();
    try {
      const detail = await scenario.run(ctx);
      const elapsed = Date.now() - start;
      passed.push({ id: scenario.id, detail, elapsed });
      console.log(`PASS [${scenario.id}] (${elapsed}ms): ${detail}`);
    } catch (error) {
      const elapsed = Date.now() - start;
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ id: scenario.id, message, elapsed, setup: error instanceof SetupError });
      console.error(`FAIL [${scenario.id}] (${elapsed}ms): ${message}`);
      if (scenario.gate && scenarios.length > 1) {
        console.error(`Gate scenario [${scenario.id}] failed; skipping remaining ${scenarios.length - 1} scenarios until inherited listener handoff succeeds.`);
        break;
      }
    }
  }
  console.log(`\nOracle summary: ${passed.length} passed, ${failed.length} failed (of ${scenarios.length} selected)`);
  if (failed.length > 0) {
    const anySetup = failed.some(item => item.setup);
    const summary = failed.map(item => `[${item.id}] ${item.message}`).join('\n\n');
    if (anySetup) throw new SetupError(summary);
    throw new MismatchError(summary);
  }
}

async function runVerify(options) {
  const target = resolve(requireOption(options.target, 'target'));
  const timeoutMs = Number(options.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SetupError(`Invalid --timeout: ${options.timeout}`);
  const profile = options.profile ?? 'debug';
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  const listeners = readInheritedListeners();
  const binary = await resolveCandidateBinary(target, options.binary, profile);
  const selected = selectScenarios(options.case);

  let masters = null;
  let mockS3 = null;
  try {
    masters = await startMockMasters(masterSpecsFromListeners(listeners));
    const s3Index = listeners.names.indexOf('remote-storage');
    mockS3 =
      s3Index >= 0 ? await startMockS3({ fd: 3 + s3Index, port: listeners.ports['remote-storage'] }) : null;
    await runSuite(selected, { target, binary, listeners, masters, mockS3, timeoutMs });
  } finally {
    if (mockS3) await mockS3.close();
    if (masters) await masters.close();
  }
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

function verifyPinnedCelebornSource(source) {
  const rev = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (rev.status !== 0 || rev.stdout.trim() !== PINNED_COMMIT) {
    throw new SetupError(`Celeborn source at ${source} must be at pinned commit ${PINNED_COMMIT} (found ${rev.stdout.trim()})`);
  }
  const status = spawnSync('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' });
  if (status.status !== 0 || status.stdout.trim() !== '') {
    throw new SetupError(`Celeborn source at ${source} has tracked modifications`);
  }
}

function buildCelebornJvmClasspath(source, skipBuild) {
  if (!skipBuild) {
    const build = spawnSync('mvn', ['-q', '-DskipTests', '-pl', 'worker,master', '-am', 'package'], {
      cwd: source,
      stdio: 'inherit',
    });
    if (build.status !== 0) throw new SetupError('Maven build of pinned Celeborn 0.7.0 failed');
  }
  return [
    join(source, 'worker/target/classes'),
    join(source, 'master/target/classes'),
    join(source, 'common/target/classes'),
    join(source, 'service/target/classes'),
    join(source, 'spi/target/classes'),
    join(source, 'multipart-uploader/multipart-uploader-s3/target/classes'),
    join(source, 'multipart-uploader/multipart-uploader-oss/target/classes'),
    join(source, 'worker/target/scala-2.12/jars/*'),
  ].join(':');
}

const JVM_FLAGS = [
  '-Xmx2g',
  '--add-opens=java.base/java.nio=ALL-UNNAMED',
  '--add-opens=java.base/java.lang=ALL-UNNAMED',
  '--add-opens=java.base/java.util=ALL-UNNAMED',
  '--add-exports=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-exports=java.base/sun.nio.ch=ALL-UNNAMED',
  '--add-opens=java.base/sun.nio.ch=ALL-UNNAMED',
];

async function runCertifyJvm(options) {
  const source = resolve(requireOption(options.source, 'source'));
  const timeoutMs = Number(options.timeout);
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);

  const allListenerNames = [
    'master-rpc',
    'master-internal-rpc',
    'master1-rpc',
    'master2-rpc',
    'remote-storage',
    'worker-rpc',
    'worker-push',
    'worker-fetch',
    'worker-replicate',
    'worker-http',
    'worker-internal',
    'worker1-rpc',
    'worker1-push',
    'worker1-fetch',
    'worker1-replicate',
    'worker1-http',
    'worker2-rpc',
    'worker2-push',
    'worker2-fetch',
    'worker2-replicate',
    'worker2-http',
  ];
  const ports = {};
  for (const name of allListenerNames) ports[name] = await allocateFreePort();
  const listeners = { count: allListenerNames.length, names: allListenerNames, ports };

  const selected = selectScenarios(options.case).filter(s => s.id !== 'settings-validation');
  const workerLauncher = (workerArgs, env) => ({
    command: 'java',
    args: [...JVM_FLAGS, '-cp', classpath, 'org.apache.celeborn.service.deploy.worker.Worker', ...workerArgs],
    env: { ...env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let masters = null;
  let mockS3 = null;
  try {
    masters = await startMockMasters([
      { name: 'master-rpc', masterId: 'master', port: ports['master-rpc'] },
      { name: 'master-internal-rpc', masterId: 'master', port: ports['master-internal-rpc'] },
      { name: 'master1-rpc', masterId: 'master1', port: ports['master1-rpc'] },
      { name: 'master2-rpc', masterId: 'master2', port: ports['master2-rpc'] },
    ]);
    mockS3 = await startMockS3({ port: ports['remote-storage'] });
    await runSuite(selected, { target: source, binary: 'java', listeners, masters, mockS3, timeoutMs, workerLauncher });
  } finally {
    if (mockS3) await mockS3.close();
    if (masters) await masters.close();
  }
}

const MAX_CAPTURED_LOG_BYTES = 16384;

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

async function stopTrackedProcess(tracked) {
  const { child } = tracked;
  if (!tracked.exited && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      void 0;
    }
  }
  await Promise.race([
    tracked.exitPromise,
    new Promise(resolveTimeout => setTimeout(resolveTimeout, 5000)),
  ]);
}

async function runQualifyLive(options) {
  const source = resolve(requireOption(options.source, 'source'));
  const target = resolve(requireOption(options.target, 'target'));
  const timeoutMs = Number(options.timeout);
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);
  const releaseBin = await resolveCandidateBinary(target, options.binary, 'release');

  const work = await mkdtemp(join(tmpdir(), 'celeborn-qualify-live-'));
  const children = [];
  try {
    const masterPort = await allocateFreePort();
    const masterHttp = await allocateFreePort();
    const jvmPorts = {
      rpc: await allocateFreePort(),
      push: await allocateFreePort(),
      fetch: await allocateFreePort(),
      replicate: await allocateFreePort(),
      http: await allocateFreePort(),
    };
    const rustPorts = {
      rpc: await allocateFreePort(),
      push: await allocateFreePort(),
      fetch: await allocateFreePort(),
      replicate: await allocateFreePort(),
      http: await allocateFreePort(),
    };

    const masterConf = join(work, 'master.conf');
    await writeFile(
      masterConf,
      [
        'celeborn.master.host=127.0.0.1',
        `celeborn.master.port=${masterPort}`,
        `celeborn.master.endpoints=127.0.0.1:${masterPort}`,
        `celeborn.master.http.port=${masterHttp}`,
        'celeborn.metrics.enabled=false',
      ].join('\n') + '\n',
    );
    const masterProc = spawnTrackedProcess(
      'JVM Master',
      'java',
      [...JVM_FLAGS, '-cp', classpath, 'org.apache.celeborn.service.deploy.master.Master', '--host', '127.0.0.1', '--properties-file', masterConf],
      { cwd: source, env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    children.push(masterProc);

    const jvmStorage = join(work, 'jvm-storage');
    const rustStorage = join(work, 'rust-storage');
    await mkdir(jvmStorage, { recursive: true });
    await mkdir(rustStorage, { recursive: true });
    const jvmConf = join(work, 'jvm-worker.conf');
    const rustConf = join(work, 'rust-worker.conf');
    const makeWorkerConf = (ports, storage) =>
      [
        `celeborn.master.endpoints=127.0.0.1:${masterPort}`,
        `celeborn.worker.rpc.port=${ports.rpc}`,
        `celeborn.worker.push.port=${ports.push}`,
        `celeborn.worker.fetch.port=${ports.fetch}`,
        `celeborn.worker.replicate.port=${ports.replicate}`,
        `celeborn.worker.http.port=${ports.http}`,
        'celeborn.worker.http.host=127.0.0.1',
        `celeborn.worker.storage.dirs=${storage}`,
        'celeborn.worker.disk.monitor.enabled=false',
        'celeborn.metrics.enabled=false',
      ].join('\n') + '\n';
    await writeFile(jvmConf, makeWorkerConf(jvmPorts, jvmStorage));
    await writeFile(rustConf, makeWorkerConf(rustPorts, rustStorage));

    const jvmWorker = spawnTrackedProcess(
      'JVM Worker',
      'java',
      [...JVM_FLAGS, '-cp', classpath, 'org.apache.celeborn.service.deploy.worker.Worker', '--host', '127.0.0.1', '--properties-file', jvmConf],
      { cwd: source, env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const rustWorker = spawnTrackedProcess(
      'Rust --release Worker',
      releaseBin,
      ['--host', '127.0.0.1', '--properties-file', rustConf],
      { cwd: target, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    children.push(jvmWorker, rustWorker);

    const checkAlive = proc => {
      if (proc.spawnError) {
        throw new SetupError(`${proc.label} failed to spawn: ${proc.spawnError.message}`);
      }
      if (proc.exited) {
        throw new MismatchError(
          `${proc.label} exited prematurely (code=${proc.exitCode}, signal=${proc.signalCode})\n${proc.output}`,
        );
      }
    };

    const waitReady = async (port, workerProc) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        checkAlive(masterProc);
        checkAlive(workerProc);
        try {
          const res = await fetch(`http://127.0.0.1:${port}/isRegistered`);
          const text = await res.text();
          if (res.ok && text.toLowerCase().includes('true')) return;
        } catch {
          void 0;
        }
        await new Promise(r => setTimeout(r, 200));
      }
      throw new MismatchError(
        `${workerProc.label} did not register with live JVM Master within ${timeoutMs}ms\n--- ${workerProc.label} ---\n${workerProc.output}\n--- JVM Master ---\n${masterProc.output}`,
      );
    };
    await waitReady(jvmPorts.http, jvmWorker);
    await waitReady(rustPorts.http, rustWorker);

    const runMixedReplication = async (label, primary, replica, shuffleId) => {
      const appId = 'qualify-mixed-cluster';
      const shuffleKey = `${appId}-${shuffleId}`;
      const makePair = id => {
        const replicaLoc = {
          mode: 1,
          id,
          epoch: 0,
          host: '127.0.0.1',
          rpcPort: replica.rpc,
          pushPort: replica.push,
          fetchPort: replica.fetch,
          replicatePort: replica.replicate,
        };
        const primaryLoc = {
          mode: 0,
          id,
          epoch: 0,
          host: '127.0.0.1',
          rpcPort: primary.rpc,
          pushPort: primary.push,
          fetchPort: primary.fetch,
          replicatePort: primary.replicate,
          peer: replicaLoc,
        };
        return { primaryLoc, replicaLoc };
      };
      const pair0 = makePair(0);
      const pair1 = makePair(1);
      const r1 = await reserveSlots(primary.rpc, {
        applicationId: appId,
        shuffleId,
        primaryLocations: [pair0.primaryLoc, pair1.primaryLoc],
      });
      const r2 = await reserveSlots(replica.rpc, {
        applicationId: appId,
        shuffleId,
        replicaLocations: [pair0.replicaLoc, pair1.replicaLoc],
      });
      if (r1.status !== STATUS_CODE.SUCCESS || r2.status !== STATUS_CODE.SUCCESS) {
        throw new MismatchError(`${label}: ReserveSlots failed (${r1.status}/${r2.status})`);
      }
      const p0m2Payload = deterministicPayload(`${label}-p0-m2`, 32768);
      const p0m0Payload = deterministicPayload(`${label}-p0-m0`, 16384);
      const p0m1Payload = deterministicPayload(`${label}-p0-m1`, 16384);
      const p1m0Payload = deterministicPayload(`${label}-p1-m0`, 12288);
      const batchA = buildBatch(2, 0, 0, p0m2Payload);
      const batchB = buildBatch(0, 0, 0, p0m0Payload);
      const batchC = buildBatch(1, 0, 0, p0m1Payload);
      const batchP1 = buildBatch(0, 0, 0, p1m0Payload);
      const pc = await openConnection(primary.push, { timeoutMs });
      try {
        const pushRes = await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batchA }, timeoutMs);
        if (pushRes.status !== STATUS_CODE.SUCCESS) {
          throw new MismatchError(`${label}: PushData(0-0) failed with ${pushRes.statusName}`);
        }
        const merged = Buffer.concat([batchB, batchP1]);
        const mergeRes = await pushMergedData(
          pc,
          { shuffleKey, partitionUniqueIds: ['0-0', '1-0'], batchOffsets: [0, batchB.length], body: merged },
          timeoutMs,
        );
        if (mergeRes.status !== STATUS_CODE.SUCCESS) {
          throw new MismatchError(`${label}: PushMergedData(0-0, 1-0) failed with ${mergeRes.statusName}`);
        }
        const pushResC = await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batchC }, timeoutMs);
        if (pushResC.status !== STATUS_CODE.SUCCESS) {
          throw new MismatchError(`${label}: PushData(0-0, m1) failed with ${pushResC.statusName}`);
        }
      } finally {
        pc.close();
      }
      const c1 = await commitFiles(primary.rpc, {
        applicationId: appId,
        shuffleId,
        primaryIds: ['0-0', '1-0'],
        mapAttempts: [0, 0, 0],
        epoch: 1,
      });
      const c2 = await commitFiles(replica.rpc, {
        applicationId: appId,
        shuffleId,
        replicaIds: ['0-0', '1-0'],
        mapAttempts: [0, 0, 0],
        epoch: 1,
      });
      if (c1.status !== STATUS_CODE.SUCCESS || c2.status !== STATUS_CODE.SUCCESS) {
        throw new MismatchError(`${label}: CommitFiles failed (${c1.status}/${c2.status})`);
      }
      const expected0 = Buffer.concat([batchA, batchB, batchC]);
      for (const [side, ports, mode] of [
        ['primary', primary, 0],
        ['replica', replica, 1],
      ]) {
        const fc = await openConnection(ports.fetch, { timeoutMs });
        try {
          const file0 = `0-0-${mode}`;
          const opened0 = await openStream(fc, { shuffleKey, fileName: file0 }, timeoutMs);
          if (!opened0.ok) throw new MismatchError(`${label}: ${side} OpenStream(${file0}) failed: ${opened0.error}`);
          const chunk0 = await fetchChunk(fc, { streamId: opened0.handler.streamId, chunkIndex: 0 }, timeoutMs);
          await sendBufferStreamEnd(fc, { streamType: STREAM_TYPE.CHUNK_STREAM, streamId: opened0.handler.streamId });
          if (!chunk0.ok || !chunk0.chunk.body.equals(expected0)) {
            throw new MismatchError(`${label}: ${side} fetched bytes for ${file0} differed from pushed batches`);
          }
          const file1 = `1-0-${mode}`;
          const opened1 = await openStream(fc, { shuffleKey, fileName: file1 }, timeoutMs);
          if (!opened1.ok) throw new MismatchError(`${label}: ${side} OpenStream(${file1}) failed: ${opened1.error}`);
          const chunk1 = await fetchChunk(fc, { streamId: opened1.handler.streamId, chunkIndex: 0 }, timeoutMs);
          await sendBufferStreamEnd(fc, { streamType: STREAM_TYPE.CHUNK_STREAM, streamId: opened1.handler.streamId });
          if (!chunk1.ok || !chunk1.chunk.body.equals(batchP1)) {
            throw new MismatchError(`${label}: ${side} fetched bytes for ${file1} differed from PushMergedData batch`);
          }
          const subOpen = await openStream(fc, { shuffleKey, fileName: file0, startIndex: 1, endIndex: 2 }, timeoutMs);
          if (!subOpen.ok) throw new MismatchError(`${label}: ${side} sub-range OpenStream failed: ${subOpen.error}`);
          const subChunk = await fetchChunk(fc, { streamId: subOpen.handler.streamId, chunkIndex: 0 }, timeoutMs);
          await sendBufferStreamEnd(fc, { streamType: STREAM_TYPE.CHUNK_STREAM, streamId: subOpen.handler.streamId });
          const subBatches = subChunk.ok ? parseBatches(subChunk.chunk.body) : [];
          if (!subChunk.ok || subBatches.length !== 1 || subBatches[0].mapId !== 1 || !subBatches[0].payload.equals(p0m1Payload)) {
            throw new MismatchError(`${label}: ${side} sub-range [1,2) sort/payload verification failed`);
          }
        } finally {
          fc.close();
        }
      }
      console.log(`PASS [qualify-live:${label}]`);
    };

    await runMixedReplication('jvm-primary-to-rust-replica', jvmPorts, rustPorts, 100);
    await runMixedReplication('rust-primary-to-jvm-replica', rustPorts, jvmPorts, 101);
  } finally {
    await Promise.all(children.map(stopTrackedProcess));
    await rm(work, { recursive: true, force: true });
  }
}

function selectHdfsScenarios(caseId) {
  if (!caseId) return HDFS_SCENARIOS;
  const found = HDFS_SCENARIOS.find(item => item.id === caseId);
  if (!found) throw new SetupError(`Unknown HDFS oracle case: ${caseId}. Valid cases: ${HDFS_SCENARIO_IDS.join(', ')}`);
  return [found];
}

function stripInheritedListenerEnv(env) {
  const cleaned = { ...env };
  delete cleaned.LISTEN_FDS;
  delete cleaned.LISTEN_FDNAMES;
  delete cleaned.LISTEN_PID;
  delete cleaned.CADRE_LOOPBACK_PORTS;
  return cleaned;
}

async function runQualifyHdfs(options) {
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-hdfs requires --certify-jvm --source <celeborn-0.7.0-dir> and/or --target <rust-dir>');
  }
  const timeoutMs = Number(options.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SetupError(`Invalid --timeout: ${options.timeout}`);
  const profile = options.profile ?? 'release';
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  const selected = selectHdfsScenarios(options.case);

  let source = null;
  let classpath = null;
  if (certifyJvm) {
    source = resolve(requireOption(options.source, 'source'));
    verifyPinnedCelebornSource(source);
    classpath = buildCelebornJvmClasspath(source, options['skip-build']);
  }

  let target = null;
  let rustBinary = null;
  if (hasTarget) {
    target = resolve(requireOption(options.target, 'target'));
    rustBinary = await resolveCandidateBinary(target, options.binary, profile);
  }

  const listenerNames = [
    'master-rpc',
    'master-internal-rpc',
    'worker-rpc',
    'worker-push',
    'worker-fetch',
    'worker-replicate',
    'worker-http',
  ];
  const ports = {};
  for (const name of listenerNames) ports[name] = await allocateFreePort();
  const listeners = { count: listenerNames.length, names: listenerNames, ports };

  let masters = null;
  let hdfs = null;
  try {
    masters = await startMockMasters([
      { name: 'master-rpc', masterId: 'master', port: ports['master-rpc'] },
      { name: 'master-internal-rpc', masterId: 'master', port: ports['master-internal-rpc'] },
    ]);
    hdfs = await startHdfsBackend({
      preferredRuntime: options['container-runtime'],
      image: options['hdfs-image'],
      hdfsUri: options['hdfs-uri'],
      webHdfsUri: options['webhdfs-uri'],
      timeoutMs: Math.max(timeoutMs, 90000),
    });

    if (certifyJvm) {
      console.log(`Certifying HDFS oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM Worker (${hdfs.baseDir})...`);
      const jvmLauncher = (workerArgs, env) => ({
        command: 'java',
        args: [...JVM_FLAGS, '-cp', classpath, 'org.apache.celeborn.service.deploy.worker.Worker', ...workerArgs],
        env: { ...stripInheritedListenerEnv(env), CELEBORN_LOCAL_HOSTNAME: '127.0.0.1', HADOOP_USER_NAME: 'celeborn' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await runSuite(selected, {
        target: source,
        binary: 'java',
        listeners,
        masters,
        hdfs,
        timeoutMs,
        workerLauncher: jvmLauncher,
      });
    }

    if (hasTarget) {
      console.log(`Qualifying Rust Worker (${rustBinary}) against HDFS (${hdfs.baseDir})...`);
      const rustLauncher = (workerArgs, env) => ({
        command: rustBinary,
        args: workerArgs,
        env: { ...stripInheritedListenerEnv(env), HADOOP_USER_NAME: 'celeborn' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await runSuite(selected, {
        target,
        binary: rustBinary,
        listeners,
        masters,
        hdfs,
        timeoutMs,
        workerLauncher: rustLauncher,
      });
    }
  } finally {
    if (hdfs) await hdfs.close();
    if (masters) await masters.close();
  }
}

async function main() {
  const raw = process.argv.slice(2);
  const command = raw[0];
  if (!command || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  const { values } = parseArgs({ args: raw.slice(1), options: FLAGS, allowPositionals: true });
  if (values.help) {
    console.log(usage());
    return;
  }
  if (command === 'list') {
    console.log((values.hdfs ? HDFS_SCENARIO_IDS : SCENARIO_IDS).join('\n'));
    return;
  }
  if (command === 'verify') {
    await runVerify(values);
    return;
  }
  if (command === 'certify-jvm') {
    await runCertifyJvm(values);
    return;
  }
  if (command === 'qualify-live') {
    await runQualifyLive(values);
    return;
  }
  if (command === 'qualify-hdfs') {
    await runQualifyHdfs(values);
    return;
  }
  throw new SetupError(`Unknown oracle command: ${command}\n${usage()}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Error && typeof error.exitCode === 'number' ? error.exitCode : 2;
}
