#!/usr/bin/env node
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  frameOf, parseRpcRequest, rebuildRpcRequest, parseRpcBody, rebuildRpcBodyFrame,
  isDirectTransportBody, rewriteContentForCandidate, rewriteStreamIdContent,
  rewriteResponseForComparison, streamHandlerFromFrame, javaTransportType,
  rewriteStreamIdPayload, rebuildTransportMessage, sha256, parseProto,
  frameOf as inspectFrame,
  canonicalRestBody, metricIdentity, selectPrometheusSamples,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));

class Mismatch extends Error { exitCode = 1; }
class SetupError extends Error { exitCode = 2; }

const flags = {
  bundle: { type: 'string' },
  baseline: { type: 'string' },
  target: { type: 'string' },
  config: { type: 'string' },
  unit: { type: 'string' },
  slice: { type: 'string' },
  package: { type: 'string' },
  'unit-path': { type: 'string' },
  timeout: { type: 'string', default: '30000' },
  case: { type: 'string' },
  binary: { type: 'string' },
  assets: { type: 'string' },
  help: { type: 'boolean' },
};

function usage() {
  return [
    'oracle.mjs <capture|differential|unit|slice|policy|source-policy> [options]',
    '  capture --bundle <tar> --baseline <dir>',
    '  differential --target <dir> --baseline <dir> [--case <id>]',
    '  unit --unit <id> --package <name> --unit-path <path> --target <dir> --baseline <dir>',
    '  slice --slice <id> --target <dir> --baseline <dir>',
    '  policy --target <dir> [--config <migration.config.json>]',
    '  source-policy  (JSON request on stdin)',
  ].join('\n');
}

function optionString(input, name) {
  if (!input) throw new SetupError(`Missing required option: ${name}`);
  return input;
}

function readInput(args) {
  return parseArgs({ args, options: flags, allowPositionals: true });
}

async function fileExists(path) {
  try { await access(path, constants.F_OK); return true; } catch { return false; }
}

async function loadManifest(baseline) {
  const manifestPath = join(baseline, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new SetupError(`Cannot read oracle manifest: ${error.message}`);
  }
  validateManifestShape(manifest);
  for (const [name, expected] of Object.entries(manifest.files ?? {})) {
    if (typeof name !== 'string' || name.startsWith('/') || name.split('/').includes('..')) {
      throw new SetupError(`Invalid oracle baseline file path: ${name}`);
    }
    let data;
    try { data = await readFile(join(baseline, name)); }
    catch (error) { throw new SetupError(`Cannot read oracle baseline file ${name}: ${error.message}`); }
    if (sha256(data) !== expected) throw new SetupError(`Oracle baseline file changed: ${name}`);
  }
  for (const item of manifest.cases) {
    for (const key of ['transcript', 'input', 'output']) {
      if (typeof item[key] === 'string' && !Object.hasOwn(manifest.files ?? {}, item[key])) {
        throw new SetupError(`Oracle case ${item.id} references an unhashed file: ${item[key]}`);
      }
    }
  }
  if (manifest.templates && !Object.hasOwn(manifest.files ?? {}, manifest.templates)) {
    throw new SetupError('Oracle templates file is not hashed in the manifest');
  }
  return manifest;
}

function validateManifestShape(manifest) {
  if (!manifest || manifest.version !== 2 || manifest.kind !== 'celeborn-worker-jvm-control') {
    throw new SetupError('Invalid oracle manifest');
  }
  if (!manifest.reference || manifest.reference.commit !== '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23' ||
      manifest.reference.version !== '0.7.0' || manifest.reference.project !== 'Apache Celeborn') {
    throw new SetupError('Oracle manifest does not pin Apache Celeborn v0.7.0 at the required commit');
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) throw new SetupError('Invalid oracle manifest cases');
  const ids = new Set();
  for (const item of manifest.cases) {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id)) {
      throw new SetupError('Invalid or duplicate oracle case id');
    }
    if (!['listener-handoff', 'transcript', 'rest', 'metrics'].includes(item.kind)) {
      throw new SetupError(`Unsupported oracle case kind: ${item.kind}`);
    }
    if (item.kind === 'listener-handoff' || item.kind === 'transcript') {
      if (!Array.isArray(item.listeners) || item.listeners.length === 0 ||
          item.listeners.some(name => typeof name !== 'string' || !name)) {
        throw new SetupError(`Invalid oracle case listeners: ${item.id}`);
      }
    } else if (typeof item.base !== 'string' || !item.base) {
      throw new SetupError(`Oracle ${item.kind} case ${item.id} has no base transcript case`);
    }
    if (item.kind === 'rest') validateExchanges(item.id, item.exchanges);
    if (item.kind === 'metrics') validateMetrics(item.id, item.metrics);
    if (item.kind === 'transcript') {
      if (item.exchanges !== undefined) validateExchanges(item.id, item.exchanges);
      if (item.metrics !== undefined) validateMetrics(item.id, item.metrics);
    }
    ids.add(item.id);
  }
  for (const item of manifest.cases) {
    if (item.kind !== 'rest' && item.kind !== 'metrics') continue;
    const base = manifest.cases.find(candidate => candidate.id === item.base);
    if (!base || base.kind !== 'transcript') {
      throw new SetupError(`Oracle ${item.kind} case ${item.id} has no transcript base: ${item.base}`);
    }
  }
  if (!Array.isArray(manifest.coverage) || manifest.coverage.length === 0) {
    throw new SetupError('Oracle manifest has no category coverage declaration');
  }
  for (const item of manifest.coverage) {
    if (!item || typeof item.category !== 'string' || typeof item.implemented !== 'boolean') {
      throw new SetupError('Invalid oracle coverage entry');
    }
    if (item.implemented) {
      if (!Array.isArray(item.cases) || item.cases.length === 0 ||
          item.cases.some(id => !ids.has(id))) {
        throw new SetupError(`Oracle coverage ${item.category} references a missing case`);
      }
    } else if (typeof item.reason !== 'string' || !item.reason || typeof item.unit !== 'string' || !item.unit) {
      throw new SetupError(`Unimplemented oracle coverage ${item.category} must name its unit and reason`);
    }
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Object.keys(manifest.files).length === 0) {
    throw new SetupError('Oracle manifest has no baseline file hashes');
  }
}

function validateExchanges(id, exchanges) {
  if (!Array.isArray(exchanges) || exchanges.length === 0) {
    throw new SetupError(`Oracle case ${id} has no HTTP exchanges`);
  }
  const seen = new Set();
  for (const exchange of exchanges) {
    if (!exchange || typeof exchange.id !== 'string' || !exchange.id || seen.has(exchange.id) ||
        exchange.method !== 'GET' || typeof exchange.path !== 'string' || !exchange.path.startsWith('/') ||
        !Number.isInteger(exchange.status) || typeof exchange.body !== 'string') {
      throw new SetupError(`Invalid HTTP exchange in oracle case ${id}`);
    }
    seen.add(exchange.id);
  }
}

function validateMetrics(id, metrics) {
  if (!metrics || typeof metrics.path !== 'string' || !metrics.path.startsWith('/') ||
      !Array.isArray(metrics.selected) || metrics.selected.length === 0) {
    throw new SetupError(`Invalid metrics observation in oracle case ${id}`);
  }
  for (const sample of metrics.selected) {
    if (!sample || typeof sample.name !== 'string' || typeof sample.labels !== 'string' ||
        typeof sample.value !== 'number' || !Number.isFinite(sample.value)) {
      throw new SetupError(`Invalid selected metric in oracle case ${id}`);
    }
  }
}

function listenerInfo() {
  const count = Number(process.env.LISTEN_FDS ?? 0);
  const names = (process.env.LISTEN_FDNAMES ?? '').split(':').filter(Boolean);
  if (!Number.isInteger(count) || count < 1 || names.length !== count) {
    throw new SetupError('Oracle was not started with named listeners');
  }
  let ports;
  try { ports = JSON.parse(process.env.CADRE_LOOPBACK_PORTS ?? ''); }
  catch { throw new SetupError('Missing CADRE_LOOPBACK_PORTS'); }
  if (!ports || typeof ports !== 'object' || Array.isArray(ports)) throw new SetupError('Invalid CADRE_LOOPBACK_PORTS');
  for (const name of names) {
    const port = ports[name];
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SetupError(`Missing port for listener ${name}`);
  }
  return { count, names, ports };
}

async function candidateBinary(target, override) {
  const candidates = [];
  if (override) candidates.push(resolve(override));
  candidates.push(join(target, 'target', 'debug', 'celeborn-worker'));
  candidates.push(join(target, 'debug', 'celeborn-worker'));
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { void candidate; }
  }
  throw new SetupError(
    `Missing Celeborn Worker executable; expected ${join(target, 'target', 'debug', 'celeborn-worker')}`);
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitForFile(path, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    if (child && child.exitCode !== null) throw new SetupError(`Candidate exited during startup with code ${child.exitCode}`);
    await delay(50);
  }
  return false;
}

function probeRejectsInvalidFrame(port, timeoutMs) {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    let settled = false;
    let connected = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => {
      connected = true;
      socket.write(Buffer.from([0, 0, 0, 0, 127, 0, 0, 0, 0]));
    });
    socket.once('close', () => finish(true));
    socket.once('error', () => finish(connected));
  });
}

function createSocketReader(socket) {
  let pending = Buffer.alloc(0);
  let waiter = null;
  let ended = null;
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    if (waiter) waiter();
  });
  socket.on('close', () => { ended = new Error('Connection closed'); if (waiter) waiter(); });
  socket.on('error', error => { ended = error; if (waiter) waiter(); });
  return {
    async readFrame(timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        if (pending.length >= 9) {
          const messageSize = pending.readInt32BE(0);
          const bodySize = pending.readInt32BE(5);
          const total = 9 + messageSize + bodySize;
          if (total < 9 || messageSize < 0 || bodySize < 0) throw new Mismatch('Candidate sent an invalid frame header');
          if (pending.length >= total) {
            const result = pending.subarray(0, total);
            pending = pending.subarray(total);
            return result;
          }
        }
        if (ended) {
          if (pending.length > 0) throw new Mismatch(`Connection closed after a partial frame: ${pending.length} bytes`);
          throw new Mismatch(`Connection closed while waiting for a response: ${ended.message}`);
        }
        if (Date.now() >= deadline) throw new Mismatch('Timed out waiting for candidate response');
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { if (waiter === check) waiter = null; reject(new Mismatch('Timed out waiting for candidate response')); }, Math.max(1, deadline - Date.now()));
          const check = () => { clearTimeout(timer); waiter = null; resolve(); };
          waiter = check;
        });
      }
    },
  };
}

async function stopProcessGroup(child) {
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, 'SIGTERM'); }
  catch { try { child.kill('SIGTERM'); } catch { void 0; } }
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(1200)]);
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch { try { child.kill('SIGKILL'); } catch { void 0; } }
}

function candidateConfig(listeners, work, storage, templatesFile) {
  const { ports } = listeners;
  return [
    `celeborn.master.endpoints=127.0.0.1:${ports['master-rpc']}`,
    `celeborn.master.internal.endpoints=127.0.0.1:${ports['master-rpc']}`,
    `celeborn.master.host=127.0.0.1`,
    `celeborn.master.port=${ports['master-rpc']}`,
    `celeborn.worker.rpc.port=${ports['worker-rpc']}`,
    `celeborn.worker.push.port=${ports['worker-push']}`,
    `celeborn.worker.fetch.port=${ports['worker-fetch']}`,
    `celeborn.worker.replicate.port=${ports['worker-replicate']}`,
    `celeborn.worker.http.port=${ports['worker-http']}`,
    `celeborn.worker.http.host=127.0.0.1`,
    `celeborn.worker.storage.dirs=${storage}`,
    'celeborn.worker.disk.monitor.enabled=false',
    'celeborn.metrics.enabled=false',
    'celeborn.port.maxRetry=0',
    'celeborn.worker.register.timeout=180s',
    'celeborn.worker.heartbeat.timeout=3600000',
    'celeborn.internal.port.enabled=false',
  ].join('\n') + '\n';
}

async function runCandidateSession(target, baseline, manifest, caseSelection, options) {
  const listeners = listenerInfo();
  for (const name of caseSelection.listeners) {
    if (!listeners.names.includes(name)) throw new SetupError(`Oracle baseline requires listener ${name}`);
  }
  const binary = await candidateBinary(target, options.binary);
  const work = await mkdtemp(join(tmpdir(), 'celeborn-oracle-'));
  const storage = join(work, 'storage');
  await mkdir(storage, { recursive: true });
  const config = join(work, 'celeborn.conf');
  await writeFile(config, candidateConfig(listeners, work, storage));
  const templates = JSON.parse(await readFile(join(baseline, manifest.templates), 'utf8'));
  const templatesFile = join(work, 'templates.json');
  await writeFile(templatesFile, JSON.stringify(templates));
  const readyPath = join(work, 'registered');
  const startedPath = readyPath + '.started';
  let helper;
  let child;
  let output = '';
  const collect = chunk => { output = `${output}${chunk}`.slice(-65536); };
  try {
    let helperError = null;
    helper = spawn(process.env.CELEBORN_ORACLE_PYTHON ?? 'python3',
      [join(here, 'master_stub.py'), '3', templatesFile, readyPath], {
        cwd: work, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 3],
      });
    helper.on('error', error => { helperError = error; });
    helper.stdout.on('data', collect);
    helper.stderr.on('data', collect);
    if (!await waitForFile(startedPath, 5000, helper)) {
      throw new SetupError(`Oracle master stub did not start${helperError ? `: ${helperError.message}` : ''}\n${output}`);
    }
    const stdio = ['ignore', 'pipe', 'pipe'];
    for (let index = 0; index < listeners.count; index += 1) stdio.push(3 + index);
    let childError = null;
    child = spawn(binary, ['--host', '127.0.0.1', '--properties-file', config], {
      cwd: target, env: process.env, detached: true, stdio,
    });
    child.on('error', error => { childError = error; });
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const registerDeadline = Date.now() + Number(options.timeout);
    let registered = false;
    while (Date.now() < registerDeadline) {
      if (existsSync(readyPath)) { registered = true; break; }
      if (childError) throw new SetupError(`Candidate could not start: ${childError.message}`);
      if (child.exitCode !== null) throw new Mismatch(`Candidate exited during startup with code ${child.exitCode}\n${output}`);
      await delay(100);
    }
    if (!registered) throw new SetupError(`Candidate did not register with the oracle master${childError ? `: ${childError.message}` : ''}\n${output}`);

    const gateListeners = caseSelection.gateListeners;
    const gateDeadline = Date.now() + Number(options.timeout);
    let gateReady = false;
    while (Date.now() < gateDeadline) {
      if (child.exitCode !== null) throw new Mismatch(`Candidate exited before accepting listeners with code ${child.exitCode}\n${output}`);
      const probes = await Promise.all(gateListeners.map(name => probeRejectsInvalidFrame(listeners.ports[name], 1000)));
      if (probes.every(Boolean)) { gateReady = true; break; }
      await delay(100);
    }
    if (!gateReady) {
      const missing = [];
      for (const name of gateListeners) {
        if (!await probeRejectsInvalidFrame(listeners.ports[name], 1000)) missing.push(name);
      }
      throw new Mismatch(`Worker did not reject an invalid frame on inherited listeners: ${missing.join(', ')}\n${output}`);
    }
    let replayMessage = '';
    if (caseSelection.transcript) {
      replayMessage = await replayTranscript(child, work, storage, baseline, manifest, caseSelection, listeners, output, options);
    }
    const observations = [];
    const observationContext = {
      timeout: Number(options.timeout),
      ports: candidatePortRoles(listeners),
      storage,
    };
    if (caseSelection.exchanges) {
      if (!Number.isInteger(listeners.ports['worker-http'])) {
        throw new SetupError('Oracle case requires a worker-http listener');
      }
      observations.push(await compareHttpExchanges(
        caseSelection.id, listeners.ports['worker-http'], caseSelection.exchanges, observationContext));
    }
    if (caseSelection.metrics) {
      if (!Number.isInteger(listeners.ports['worker-http'])) {
        throw new SetupError('Oracle case requires a worker-http listener');
      }
      observations.push(await compareMetrics(
        caseSelection.id, listeners.ports['worker-http'], caseSelection.metrics, observationContext));
    }
    if (caseSelection.storage) {
      await compareStorage(storage, caseSelection.storage);
    }
    if (child.exitCode !== null) throw new Mismatch(`Candidate exited during replay with code ${child.exitCode}\n${output}`);
    return `${caseSelection.id}: listener gate passed; ${replayMessage}${observations.length > 0 ? `; ${observations.join('; ')}` : ''}`;
  } finally {
    await stopProcessGroup(child);
    await stopProcessGroup(helper);
    await rm(work, { recursive: true, force: true });
  }
}

async function replayTranscript(child, work, storage, baseline, manifest, unitCase, listeners, output, options) {
  const transcript = JSON.parse(await readFile(join(baseline, unitCase.transcriptFile), 'utf8'));
  let events = transcript.events;
  if (unitCase.events !== undefined && unitCase.events !== null) events = events.slice(0, unitCase.events);
  const baselineStreamId = transcript.streamId;
  const context = { baselineStreamId, candidateStreamId: null };
  const sockets = new Map();
  const readers = new Map();
  const timeoutMs = Number(options.timeout);
  const basePorts = unitCase.ports ?? manifest.ports;
  const candidatePorts = listeners.ports;
  try {
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      let socket = sockets.get(event.connection);
      if (!socket) {
        socket = connect({ host: '127.0.0.1', port: candidatePorts[event.endpoint] });
        await new Promise((resolveSocket, rejectSocket) => {
          socket.once('connect', resolveSocket);
          socket.once('error', rejectSocket);
        });
        sockets.set(event.connection, socket);
        readers.set(event.connection, createSocketReader(socket));
      }
      const expected = Buffer.from(event.bytes, 'base64');
      if (event.direction === 'c2s') {
        let next = expected;
        const parsedFrame = frameOf(expected);
        if (parsedFrame.type === 3) {
          const raw = parseRpcBody(expected);
          if (isDirectTransportBody(raw.body)) {
            if (context.baselineStreamId !== null && context.candidateStreamId !== null) {
              const body = rewriteStreamIdContent(raw.body, context.baselineStreamId, context.candidateStreamId);
              next = rebuildRpcBodyFrame(expected, body);
            }
          } else {
            const parsed = parseRpcRequest(expected);
            const content = rewriteContentForCandidate(parsed.content, {
              appId: unitCase.appId ?? manifest.config.appId,
              baselinePorts: basePorts,
              candidatePorts,
              baselineStreamId: context.baselineStreamId,
              candidateStreamId: context.candidateStreamId,
            });
            next = rebuildRpcRequest(expected, { receiverPort: candidatePorts[event.endpoint], content });
          }
        }
        socket.write(next);
      } else {
        const actual = await readers.get(event.connection).readFrame(timeoutMs);
        if (actual[4] === 4) {
          const handler = streamHandlerFromFrame(actual);
          if (handler) context.candidateStreamId = handler.streamId;
        }
        let expectedComparable = rewriteResponseForComparison(expected, context);
        if (expectedComparable[4] === 3) {
          expectedComparable = Buffer.from(expectedComparable);
          actual.copy(expectedComparable, 9, 9, 17);
        }
        if (!expectedComparable.equals(actual)) {
          throw new Mismatch(`${unitCase.id}: response mismatch at event ${index} (${event.endpoint} ${event.direction})\n` +
            `expected ${expectedComparable.length} bytes sha256=${sha256(expectedComparable)}\n` +
            `actual   ${actual.length} bytes sha256=${sha256(actual)}`);
        }
      }
    }
  } finally {
    for (const socket of sockets.values()) { try { socket.destroy(); } catch { void 0; } }
  }
  return `${events.length} transcript events matched`;
}

async function listFiles(root) {
  const result = [];
  async function visit(directory) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const data = await readFile(path);
        result.push({ path: relative(root, path).split(sep).join('/'), size: data.length, sha256: sha256(data) });
      }
    }
  }
  await visit(root);
  return result;
}

async function compareStorage(storage, expected) {
  const actual = await listFiles(storage);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Mismatch('On-disk storage side effects differ from the JVM control\n' +
      `expected ${JSON.stringify(expected)}\nactual ${JSON.stringify(actual)}`);
  }
}

function candidatePortRoles(listeners) {
  const roles = {};
  for (const name of ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate', 'worker-http']) {
    if (Number.isInteger(listeners.ports[name])) roles[name] = listeners.ports[name];
  }
  return roles;
}

function requestExchange(port, exchange, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1', port, method: exchange.method, path: exchange.path,
      headers: { connection: 'close' },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        contentType: String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(),
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`timed out after ${timeoutMs}ms`));
    });
    request.on('error', reject);
    request.end();
  });
}

async function compareHttpExchanges(caseId, port, exchanges, context) {
  for (const exchange of exchanges) {
    let actual;
    try {
      actual = await requestExchange(port, exchange, context.timeout);
    } catch (error) {
      throw new Mismatch(`${caseId}: HTTP exchange ${exchange.id} failed: ${error.message}`);
    }
    if (actual.status !== exchange.status) {
      throw new Mismatch(`${caseId}: HTTP ${exchange.method} ${exchange.path} returned status ${actual.status}, expected ${exchange.status}`);
    }
    if (exchange.contentType !== undefined && actual.contentType !== exchange.contentType) {
      throw new Mismatch(`${caseId}: HTTP ${exchange.method} ${exchange.path} returned content type ${actual.contentType}, expected ${exchange.contentType}`);
    }
    const body = canonicalRestBody(actual.body, { ports: context.ports, storage: context.storage });
    if (body !== exchange.body) {
      throw new Mismatch(`${caseId}: HTTP ${exchange.method} ${exchange.path} body differs from the JVM control\n` +
        `expected sha256=${sha256(Buffer.from(exchange.body))} length=${Buffer.byteLength(exchange.body)}\n` +
        `actual   sha256=${sha256(Buffer.from(body))} length=${Buffer.byteLength(body)}`);
    }
  }
  return `${exchanges.length} HTTP exchanges matched`;
}

async function compareMetrics(caseId, port, metrics, context) {
  let actual;
  try {
    actual = await requestExchange(port, { method: 'GET', path: metrics.path }, context.timeout);
  } catch (error) {
    throw new Mismatch(`${caseId}: metrics scrape failed: ${error.message}`);
  }
  if (metrics.status !== undefined && actual.status !== metrics.status) {
    throw new Mismatch(`${caseId}: metrics scrape returned status ${actual.status}, expected ${metrics.status}`);
  }
  const names = [...new Set(metrics.selected.map(sample => sample.name))];
  const actualSamples = selectPrometheusSamples(actual.body, names).map(sample => ({
    name: sample.name,
    labels: canonicalRestBody(sample.labels, { ports: context.ports, storage: context.storage }),
    value: sample.value,
  }));
  const actualByIdentity = new Map(actualSamples.map(sample => [metricIdentity(sample), sample.value]));
  for (const sample of metrics.selected) {
    const identity = metricIdentity(sample);
    if (!actualByIdentity.has(identity)) {
      throw new Mismatch(`${caseId}: metrics scrape is missing ${identity}`);
    }
    const value = actualByIdentity.get(identity);
    if (typeof value !== 'number' || value !== sample.value) {
      throw new Mismatch(`${caseId}: metric ${identity} is ${value}, expected ${sample.value}`);
    }
    actualByIdentity.delete(identity);
  }
  if (actualByIdentity.size > 0) {
    throw new Mismatch(`${caseId}: metrics scrape has unexpected selected samples: ${[...actualByIdentity.keys()].join(', ')}`);
  }
  return `${metrics.selected.length} metric samples matched`;
}

function implementCase(manifest, id) {
  if (!id) return manifest.cases;
  const unavailable = manifest.coverage.find(item => !item.implemented && item.unit === id);
  if (unavailable) {
    throw new SetupError(`Oracle category ${unavailable.category} is explicitly unimplemented: ${unavailable.reason}`);
  }
  const item = manifest.cases.find(candidate => candidate.id === id);
  if (!item) throw new SetupError(`Unknown oracle case: ${id}`);
  return [item];
}

async function selectedCase(manifest, baseline, caseItem, options) {
  if (caseItem.kind === 'listener-handoff') {
    return runCandidateSession(resolve(optionString(options.target, 'target')), baseline, manifest, {
      id: caseItem.id, gateListeners: caseItem.listeners, listeners: caseItem.listeners, transcript: null,
    }, options);
  }
  const sessionCase = caseItem.kind === 'rest' || caseItem.kind === 'metrics'
    ? manifest.cases.find(candidate => candidate.id === caseItem.base)
    : caseItem;
  if (!sessionCase || sessionCase.kind !== 'transcript') {
    throw new SetupError(`Case ${caseItem.id} has no transcript base`);
  }
  if (!Object.hasOwn(manifest.files ?? {}, sessionCase.transcript)) {
    throw new SetupError(`Case ${caseItem.id} has no transcript`);
  }
  return runCandidateSession(resolve(options.target), baseline, manifest, {
    id: caseItem.id,
    gateListeners: manifest.gate?.listeners ?? ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate'],
    listeners: sessionCase.listeners,
    transcript: sessionCase.transcript,
    transcriptFile: sessionCase.transcript,
    storage: caseItem.storage,
    ports: sessionCase.ports,
    appId: sessionCase.appId,
    exchanges: caseItem.kind === 'metrics' ? undefined : caseItem.exchanges,
    metrics: caseItem.kind === 'rest' ? undefined : caseItem.metrics,
  }, options);
}

async function differential(options) {
  const target = resolve(optionString(options.target, 'target'));
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const manifest = await loadManifest(baseline);
  const cases = implementCase(manifest, options.case);
  const messages = [];
  for (const item of cases) {
    messages.push(await selectedCase(manifest, baseline, item, options));
  }
  console.log(messages.join('\n'));
}

function unitSelection(manifest, id) {
  const unavailable = (manifest.coverage ?? []).find(item => !item.implemented && item.unit === id);
  if (unavailable) {
    throw new SetupError(`Oracle category ${unavailable.category} is explicitly unimplemented: ${unavailable.reason}`);
  }
  const units = manifest.units ?? {};
  if (!Object.hasOwn(units, id)) {
    throw new SetupError(`Unknown oracle unit: ${id}; defined units: ${Object.keys(units).join(', ')}`);
  }
  const unit = units[id];
  const caseItem = manifest.cases.find(item => item.id === unit.case);
  if (!caseItem) throw new SetupError(`Oracle unit ${id} references a missing case: ${unit.case}`);
  return { id, unit, caseItem };
}

async function runUnit(options) {
  const target = resolve(optionString(options.target, 'target'));
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const manifest = await loadManifest(baseline);
  const id = options.unit ?? options.slice;
  if (!id) throw new SetupError('Missing required option: unit');
  const { unit, caseItem } = unitSelection(manifest, id);
  if (caseItem.kind === 'listener-handoff') {
    const message = await runCandidateSession(target, baseline, manifest, {
      id, gateListeners: caseItem.listeners, listeners: caseItem.listeners, transcript: null,
    }, options);
    console.log(message);
    return;
  }
  const baseCase = caseItem.kind === 'rest' || caseItem.kind === 'metrics'
    ? manifest.cases.find(candidate => candidate.id === caseItem.base)
    : caseItem;
  if (!baseCase || baseCase.kind !== 'transcript') {
    throw new SetupError(`Oracle unit ${id} has no transcript base`);
  }
  const transcript = JSON.parse(await readFile(join(baseline, baseCase.transcript), 'utf8'));
  const selection = {
    id,
    gateListeners: manifest.gate?.listeners ?? ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate'],
    listeners: baseCase.listeners,
    transcript: baseCase.transcript,
    transcriptFile: baseCase.transcript,
    events: unit.events ?? transcript.events.length,
    storage: unit.storage ? baseCase.storage : undefined,
    ports: baseCase.ports,
    appId: baseCase.appId,
    exchanges: caseItem.kind === 'metrics' ? undefined : caseItem.exchanges,
    metrics: caseItem.kind === 'rest' ? undefined : caseItem.metrics,
  };
  console.log(await runCandidateSession(target, baseline, manifest, selection, options));
}

async function walkFiles(root, matcher) {
  const result = [];
  const stack = [root];
  while (stack.length) {
    const directory = stack.pop();
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'target' || entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile() && matcher(path)) result.push(path);
    }
  }
  return result.sort();
}

function stripCommentsAndStrings(text) {
  const masked = [];
  let index = 0;
  let mode = 'code';
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (mode === 'code') {
      if (char === '/' && next === '/') { masked.push('  '); index += 2; mode = 'line'; continue; }
      if (char === '/' && next === '*') { masked.push('  '); index += 2; mode = 'block'; continue; }
      if (char === '"') { masked.push(' '); index += 1; mode = 'string'; continue; }
      if (char === "'" && text[index + 2] === "'") { masked.push('   '); index += 3; continue; }
      masked.push(char);
      index += 1;
    } else if (mode === 'line') {
      if (char === '\n') { masked.push('\n'); mode = 'code'; } else masked.push(' ');
      index += 1;
    } else if (mode === 'block') {
      if (char === '*' && next === '/') { masked.push('  '); index += 2; mode = 'code'; }
      else { masked.push(char === '\n' ? '\n' : ' '); index += 1; }
    } else if (mode === 'string') {
      if (char === '\\') { masked.push('  '); index += 2; }
      else if (char === '"') { masked.push(' '); index += 1; mode = 'code'; }
      else { masked.push(char === '\n' ? '\n' : ' '); index += 1; }
    }
  }
  return masked.join('');
}

function lineOf(text, offset) {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) if (text[index] === '\n') line += 1;
  return line;
}

function stableFindingId(rule, path, line, message, seen) {
  let id = `${rule}-${sha256(`${rule}\0${path}\0${line}\0${message}`).slice(0, 16)}`;
  let suffix = 2;
  const base = id;
  while (seen.has(id)) { id = `${base}-${suffix}`; suffix += 1; }
  seen.add(id);
  return id;
}

function scanRustSource(path, text) {
  const masked = stripCommentsAndStrings(text);
  const findings = [];
  const push = (rule, offset, message) => findings.push({ rule, line: lineOf(text, offset), message });
  for (const match of masked.matchAll(/\b(?:todo|unimplemented)\s*!/g)) {
    push('stub', match.index, 'Placeholder implementation');
  }
  for (const match of text.matchAll(/panic\s*!\s*\(\s*"(?:[^"\\]|\\.)*(?:not implemented|unimplemented|todo|stub|placeholder)/gi)) {
    if (masked[match.index] === text[match.index]) push('stub', match.index, 'Placeholder implementation');
  }
  for (const match of masked.matchAll(/\bunsafe\b|\bextern\s+"(?:C|C\+\+|system|cdecl|stdcall)"|\b(?:global_)?asm\s*!|\bmmap\b|\bsendfile\b|\bio_uring\b|#\s*!?\s*\[\s*link\b/g)) {
    push('ffi', match.index, 'Forbidden Rust unsafe or native linkage');
  }
  for (const match of masked.matchAll(/#\s*!?\s*\[\s*(?:cfg_attr\s*\([^\]]*?)?(?:allow|expect)\s*\(/g)) {
    push('lint-suppression', match.index, 'Lint or dead-code suppression');
  }
  return findings;
}

async function sourcePolicy(args) {
  let raw = '';
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    raw = Buffer.concat(chunks).toString('utf8');
  } catch (error) { throw new SetupError(`Cannot read source-policy request: ${error.message}`); }
  let request;
  try { request = JSON.parse(raw); }
  catch (error) { throw new SetupError(`Invalid source-policy request: ${error.message}`); }
  if (request.version !== 1 || typeof request.language !== 'string' ||
      !Array.isArray(request.paths) || !Array.isArray(request.profiles) || !Array.isArray(request.rules) ||
      typeof request.requestId !== 'string' || typeof request.treeOid !== 'string' || typeof request.profileId !== 'string') {
    throw new SetupError('Unsupported source-policy request');
  }
  const allowedRules = new Set(['stub', 'ffi', 'lint-suppression']);
  for (const rule of request.rules) if (!allowedRules.has(rule)) throw new SetupError(`Unsupported source-policy rule: ${rule}`);
  for (const profile of request.profiles) {
    if (!profile || typeof profile.id !== 'string' || !profile.id || !Array.isArray(profile.defines)) {
      throw new SetupError('Invalid source-policy profile');
    }
  }
  const checks = [];
  let analyzer = 'celeborn-rust-policy/1';
  if (request.language !== 'rust') {
    for (const profile of request.profiles) {
      for (const rule of request.rules) {
        checks.push({ profile: profile.id, rule, status: 'unavailable', reason: `Unsupported source language: ${request.language}`, coveredPaths: request.paths });
      }
    }
  } else {
    const scanned = [];
    for (const path of request.paths) {
      if (typeof path !== 'string' || path.startsWith('/') || path.split('/').includes('..')) {
        throw new SetupError(`Invalid source-policy path: ${path}`);
      }
      let text;
      try { text = await readFile(path, 'utf8'); }
      catch (error) { throw new SetupError(`Cannot read source-policy path ${path}: ${error.message}`); }
      scanned.push({ path, text, findings: scanRustSource(path, text) });
    }
    for (const profile of request.profiles) {
      for (const rule of request.rules) {
        const seen = new Set();
        const findings = [];
        for (const file of scanned) {
          for (const finding of file.findings) {
            if (finding.rule !== rule) continue;
            findings.push({
              id: stableFindingId(rule, file.path, finding.line, finding.message, seen),
              path: file.path,
              line: finding.line,
              message: finding.message,
            });
          }
        }
        checks.push({ profile: profile.id, rule, status: 'complete', coveredPaths: [...request.paths], findings });
      }
    }
  }
  process.stdout.write(JSON.stringify({
    version: 1,
    requestId: request.requestId,
    treeOid: request.treeOid,
    profileId: request.profileId,
    analyzer,
    checks,
  }) + '\n');
}

function cargoDependencySections(manifestText) {
  const declared = new Map();
  const packages = [];
  let section = '';
  let pendingPackage = null;
  for (const rawLine of manifestText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '');
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      const parts = section.split('.').map(part => part.replace(/^['"]|['"]$/g, ''));
      const isDepSection = parts.includes('dependencies') || parts[parts.length - 1] === 'dependencies' ||
        parts.includes('dev-dependencies') || parts.includes('build-dependencies') || parts.includes('patch');
      if (isDepSection) {
        const last = parts[parts.length - 1];
        if (last !== 'dependencies' && last !== 'dev-dependencies' && last !== 'build-dependencies' && parts[0] !== 'patch') {
          declared.set(last, section);
        }
      }
      if (parts[0] === 'package' && parts.length === 2) pendingPackage = parts[1];
      if (section === 'package') pendingPackage = null;
      continue;
    }
    const assignment = /^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const key = assignment[1] ?? assignment[2];
    const value = assignment[3].trim();
    if (section === 'package' && key === 'name') {
      const nameMatch = /^"([^"]+)"/.exec(value);
      if (nameMatch) packages.push(nameMatch[1]);
      continue;
    }
    const parts = section.split('.').map(part => part.replace(/^['"]|['"]$/g, ''));
    const isDependency = parts.some(part => ['dependencies', 'dev-dependencies', 'build-dependencies'].includes(part)) ||
      parts[0] === 'patch';
    if (!isDependency) continue;
    if (key === 'package') continue;
    if (parts.length >= 2 && ['dependencies', 'dev-dependencies', 'build-dependencies'].includes(parts[parts.length - 2])) {
      continue;
    }
    const renamed = /(?:^|[{,\s])package\s*=\s*"([^"]+)"/.exec(value);
    if (renamed) declared.set(renamed[1], section);
    else declared.set(key, section);
  }
  return { declared, packages };
}

function lockPackages(text) {
  const result = [];
  let inPackage = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '[[package]]') { inPackage = true; continue; }
    if (line.startsWith('[') && line !== '[[package]]') { inPackage = false; continue; }
    if (inPackage) {
      const match = /^name\s*=\s*"([^"]+)"/.exec(line);
      if (match) result.push(match[1]);
    }
  }
  return result;
}

function normalizeDependencyName(name) {
  return name.toLowerCase().replace(/_/g, '-');
}

async function readPolicyConfig(configPath) {
  let parsed;
  try { parsed = JSON.parse(await readFile(configPath, 'utf8')); }
  catch (error) { throw new SetupError(`Cannot read policy config: ${error.message}`); }
  const prohibited = parsed?.policy?.prohibitedDependencies;
  if (!Array.isArray(prohibited) || prohibited.some(item => typeof item !== 'string')) {
    throw new SetupError('Policy config has no prohibitedDependencies');
  }
  return { prohibited: new Set(prohibited.map(normalizeDependencyName)) };
}

async function policy(options) {
  const target = resolve(optionString(options.target, 'target'));
  const configCandidates = [
    options.config,
    process.env.AAMF_ORACLE_POLICY_CONFIG,
    join(here, '..', 'migration.config.json'),
    join(process.env.AAMF_ORACLE_ASSETS ?? here, 'migration.config.json'),
    join(here, 'migration.config.json'),
  ].filter(Boolean);
  let configPath;
  for (const candidate of configCandidates) {
    if (await fileExists(resolve(candidate))) { configPath = resolve(candidate); break; }
  }
  if (!configPath) throw new SetupError('Cannot find migration.config.json for policy verification');
  const { prohibited } = await readPolicyConfig(configPath);
  const manifests = await walkFiles(target, path => path.endsWith('/Cargo.toml') || path === join(target, 'Cargo.toml'));
  if (manifests.length === 0) throw new SetupError('No Cargo manifests found in target for policy verification');
  const findings = [];
  let crateCount = 0;
  const packageDirs = new Set();
  for (const manifestPath of manifests) {
    const text = await readFile(manifestPath, 'utf8');
    const directory = dirname(manifestPath);
    const { declared, packages } = cargoDependencySections(text);
    crateCount += packages.length;
    if (packages.length > 0) packageDirs.add(directory);
    for (const name of [...declared.keys(), ...packages]) {
      const normalized = normalizeDependencyName(name);
      if (prohibited.has(normalized)) {
        findings.push({ path: relative(target, manifestPath), line: 1, message: `Prohibited dependency declared: ${name}` });
      }
    }
  }
  const locks = await walkFiles(target, path => path.endsWith('/Cargo.lock') || path === join(target, 'Cargo.lock'));
  const resolved = new Set();
  for (const lock of locks) {
    for (const name of lockPackages(await readFile(lock, 'utf8'))) {
      resolved.add(normalizeDependencyName(name));
      if (prohibited.has(normalizeDependencyName(name))) {
        findings.push({ path: relative(target, lock), line: 1, message: `Prohibited resolved dependency: ${name}` });
      }
    }
  }
  if (locks.length === 0) {
    findings.push({ path: 'Cargo.lock', line: 1, message: 'Missing Cargo.lock: cannot verify resolved dependency graph' });
  }
  const rustFiles = await walkFiles(target, path => path.endsWith('.rs'));
  for (const file of rustFiles) {
    const text = await readFile(file, 'utf8');
    for (const finding of scanRustSource(file, text)) {
      if (finding.rule === 'ffi') {
        findings.push({ path: relative(target, file), line: finding.line, message: finding.message });
      }
    }
    const masked = stripCommentsAndStrings(text);
    for (const name of prohibited) {
      if (!/^[a-z0-9_]+$/.test(name.replace(/-/g, '_'))) continue;
      const identifier = name.replace(/-/g, '_');
      const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])${identifier}\s*::`);
      const match = pattern.exec(masked);
      if (match) findings.push({ path: relative(target, file), line: lineOf(text, match.index), message: `Prohibited native crate referenced: ${name}` });
      const externPattern = new RegExp(`\bextern\s+crate\s+${identifier}\b`);
      const externMatch = externPattern.exec(masked);
      if (externMatch) findings.push({ path: relative(target, file), line: lineOf(text, externMatch.index), message: `Prohibited native crate referenced: ${name}` });
    }
  }
  let missingRoots = 0;
  for (const directory of packageDirs) {
    const candidates = [join(directory, 'src', 'lib.rs'), join(directory, 'src', 'main.rs'), join(directory, 'build.rs')];
    try {
      for (const entry of await readdir(join(directory, 'src', 'bin'))) {
        if (entry.endsWith('.rs')) candidates.push(join(directory, 'src', 'bin', entry));
      }
    } catch { void 0; }
    for (const root of candidates) {
      if (!await fileExists(root)) continue;
      const text = await readFile(root, 'utf8');
      if (!/#\s*!\s*\[\s*forbid\s*\(\s*unsafe_code\s*\)\s*\]/.test(text)) {
        findings.push({ path: relative(target, root), line: 1, message: 'Crate root must contain #![forbid(unsafe_code)]' });
        missingRoots += 1;
      }
    }
  }
  const dedup = new Map();
  for (const finding of findings) {
    const key = `${finding.path}:${finding.line}:${finding.message}`;
    if (!dedup.has(key)) dedup.set(key, finding);
  }
  const stable = [...dedup.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.message.localeCompare(b.message));
  if (stable.length > 0) {
    console.log(stable.map(item => `${item.path}:${item.line}: ${item.message}`).join('\n'));
    for (const item of stable) {
      if (item.path.startsWith('/') || item.path.split('/').includes('..')) continue;
    }
    throw new Mismatch(`Celeborn Worker policy failed with ${stable.length} findings`);
  }
  console.log(`policy passed: ${manifests.length} Cargo manifests, ${crateCount} packages, ${resolved.size} resolved dependencies, ${rustFiles.length} Rust files`);
}

async function capture(options) {
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const assets = resolve(options.assets ?? process.env.AAMF_ORACLE_ASSETS ?? here);
  const bundle = resolve(options.bundle ?? join(assets, 'baseline.tar'));
  await mkdir(baseline, { recursive: true });
  if (!await fileExists(bundle)) throw new SetupError(`Oracle bundle not found: ${bundle}`);
  const digest = sha256(await readFile(bundle));
  const result = spawnSync('/usr/bin/tar', ['-m', '-xf', bundle, '-C', baseline], { encoding: 'utf8' });
  if (result.status !== 0) throw new SetupError(result.stderr.trim() || 'Cannot extract oracle bundle');
  const manifest = await loadManifest(baseline);
  if (manifest.provenance?.kind !== 'jvm-control' || manifest.provenance?.controlRuns !== 2 ||
      manifest.provenance?.deterministic !== true) {
    throw new SetupError('Oracle bundle does not carry verified two-run JVM control provenance');
  }
  await writeFile(join(baseline, 'bundle.sha256'), `${digest}\n`);
  console.log(`Imported verified JVM control baseline ${digest}`);
}

async function main() {
  const raw = process.argv.slice(2);
  const command = raw[0];
  if (!command || command === '--help') { console.log(usage()); return; }
  if (command === 'source-policy') { await sourcePolicy(raw.slice(1)); return; }
  const parsed = readInput(raw.slice(1));
  const options = parsed.values;
  if (options.help) { console.log(usage()); return; }
  if (command === 'capture') await capture(options);
  else if (command === 'differential') await differential(options);
  else if (command === 'unit') await runUnit(options);
  else if (command === 'slice') await runUnit(options);
  else if (command === 'policy') await policy(options);
  else throw new SetupError(`Unknown command: ${command}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Error && 'exitCode' in error ? error.exitCode : 2;
}
