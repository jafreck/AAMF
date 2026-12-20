#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  frameOf, parseRpcRequest, rebuildRpcRequest, parseRpcBody, rebuildRpcBodyFrame,
  isDirectTransportBody, rewriteContentForCandidate, rewriteStreamIdContent,
  rewriteResponseForComparison, streamHandlerFromFrame, writeVarint, frame,
  rebuildTransportMessage, sha256, canonicalRestBody, metricIdentity, selectPrometheusSamples,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER_ROLES = ['rpc', 'push', 'fetch', 'replicate', 'http'];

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

async function readBaselineJson(baseline, name, label) {
  let raw;
  try { raw = await readFile(join(baseline, name), 'utf8'); }
  catch (error) { throw new SetupError(`Cannot read oracle ${label} file ${name}: ${error.message}`); }
  try { return JSON.parse(raw); }
  catch (error) { throw new SetupError(`Invalid oracle ${label} file ${name}: ${error.message}`); }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function validateTopology(caseItem, fail) {
  const topology = caseItem.topology;
  if (!isPlainObject(topology)) fail(`Oracle case ${caseItem.id} has no topology`);
  if (!Array.isArray(topology.masters) || topology.masters.length === 0) {
    fail(`Oracle case ${caseItem.id} topology has no masters`);
  }
  if (!Array.isArray(topology.workers) || topology.workers.length === 0) {
    fail(`Oracle case ${caseItem.id} topology has no workers`);
  }
  const listenerNames = new Set();
  const registerListener = name => {
    if (!isNonEmptyString(name)) fail(`Oracle case ${caseItem.id} topology has an invalid listener name`);
    if (listenerNames.has(name)) fail(`Oracle case ${caseItem.id} duplicate topology listener ${name}`);
    listenerNames.add(name);
  };
  const masterIds = new Set();
  for (const master of topology.masters) {
    if (!isPlainObject(master) || !isNonEmptyString(master.id) || masterIds.has(master.id)) {
      fail(`Oracle case ${caseItem.id} has an invalid master topology entry`);
    }
    if (!Array.isArray(master.listeners) || master.listeners.length === 0) {
      fail(`Oracle case ${caseItem.id} master ${master.id} has no listeners`);
    }
    for (const name of master.listeners) registerListener(name);
    masterIds.add(master.id);
  }
  const workerIds = new Set();
  const storageKeys = new Set();
  for (const worker of topology.workers) {
    if (!isPlainObject(worker) || !isNonEmptyString(worker.id) || workerIds.has(worker.id)) {
      fail(`Oracle case ${caseItem.id} has an invalid worker topology entry`);
    }
    if (!isPlainObject(worker.listeners)) fail(`Oracle case ${caseItem.id} worker ${worker.id} has no listeners`);
    for (const role of WORKER_ROLES) {
      if (!isNonEmptyString(worker.listeners[role])) {
        fail(`Oracle case ${caseItem.id} worker ${worker.id} has no ${role} listener`);
      }
      registerListener(worker.listeners[role]);
    }
    if (worker.listeners.internal !== undefined) registerListener(worker.listeners.internal);
    for (const key of Object.keys(worker.listeners)) {
      if (![...WORKER_ROLES, 'internal'].includes(key)) {
        fail(`Oracle case ${caseItem.id} worker ${worker.id} has an unsupported listener role ${key}`);
      }
    }
    if (!isNonEmptyString(worker.storage) || storageKeys.has(worker.storage)) {
      fail(`Oracle case ${caseItem.id} worker ${worker.id} has an invalid storage key`);
    }
    storageKeys.add(worker.storage);
    if (worker.properties !== undefined) {
      if (!isPlainObject(worker.properties)) fail(`Oracle case ${caseItem.id} worker ${worker.id} has invalid properties`);
      for (const [key, value] of Object.entries(worker.properties)) {
        if (!isNonEmptyString(key) || typeof value !== 'string') {
          fail(`Oracle case ${caseItem.id} worker ${worker.id} has an invalid property ${key}`);
        }
      }
    }
    workerIds.add(worker.id);
  }
  return { listenerNames, masterIds, workerIds };
}

function validateExchanges(id, exchanges, fail) {
  if (!Array.isArray(exchanges) || exchanges.length === 0) {
    fail(`Oracle case ${id} has no HTTP exchanges`);
  }
  const seen = new Set();
  for (const exchange of exchanges) {
    validateExchange(id, exchange, seen, fail);
  }
}

function validateExchange(id, exchange, seen, fail) {
  if (!isPlainObject(exchange) || !isNonEmptyString(exchange.id) || seen.has(exchange.id) ||
      !['GET', 'POST'].includes(exchange.method) || typeof exchange.path !== 'string' || !exchange.path.startsWith('/') ||
      !Number.isInteger(exchange.status) || typeof exchange.body !== 'string') {
    fail(`Invalid HTTP exchange in oracle case ${id}`);
  }
  if (exchange.requestBody !== undefined) {
    if (exchange.method !== 'POST' || typeof exchange.requestBody !== 'string') {
      fail(`Invalid HTTP request body in oracle case ${id} exchange ${exchange.id}`);
    }
  }
  if (exchange.contentType !== undefined && typeof exchange.contentType !== 'string') {
    fail(`Invalid HTTP response content type in oracle case ${id} exchange ${exchange.id}`);
  }
  seen.add(exchange.id);
}

function validateMetrics(id, metrics, workerIds, fail) {
  if (!isPlainObject(metrics) || typeof metrics.path !== 'string' || !metrics.path.startsWith('/') ||
      !isNonEmptyString(metrics.worker) || !workerIds.has(metrics.worker) ||
      !Array.isArray(metrics.selected) || metrics.selected.length === 0) {
    fail(`Invalid metrics observation in oracle case ${id}`);
  }
  if (metrics.status !== undefined && !Number.isInteger(metrics.status)) {
    fail(`Invalid metrics status in oracle case ${id}`);
  }
  for (const sample of metrics.selected) {
    if (!isPlainObject(sample) || typeof sample.name !== 'string' || typeof sample.labels !== 'string' ||
        typeof sample.value !== 'number' || !Number.isFinite(sample.value)) {
      fail(`Invalid selected metric in oracle case ${id}`);
    }
  }
}

function validateStoragePhase(id, phase, workerIds, fail) {
  if (!isNonEmptyString(phase.worker) || !workerIds.has(phase.worker)) {
    fail(`Oracle case ${id} storage phase ${phase.id} has no valid worker`);
  }
  if (!Array.isArray(phase.files)) fail(`Oracle case ${id} storage phase ${phase.id} has no files`);
  for (const entry of phase.files) {
    if (!isPlainObject(entry) || typeof entry.path !== 'string' || entry.path.startsWith('/') ||
        entry.path.split('/').includes('..') || !Number.isInteger(entry.size) || entry.size < 0 ||
        typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256) ||
        (entry.file !== undefined && (typeof entry.file !== 'string' || entry.file.startsWith('/') ||
          entry.file.split('/').includes('..')))) {
      fail(`Invalid storage file entry in oracle case ${id} phase ${phase.id}`);
    }
  }
}

function validatePhase(id, phase, context, phaseIds, fail) {
  if (!isPlainObject(phase) || !isNonEmptyString(phase.id) || phaseIds.has(phase.id)) {
    fail(`Oracle case ${id} has an invalid or duplicate phase id`);
  }
  if (!['start', 'gate', 'transcript', 'http', 'metrics', 'storage', 'signal', 'restart',
    'wait-exit', 'drain', 'semantic', 'failover'].includes(phase.kind)) {
    fail(`Unsupported oracle phase kind in case ${id}: ${phase.kind}`);
  }
  const { workerIds, listenerNames, masterIds } = context;
  const requireWorker = () => {
    if (!isNonEmptyString(phase.worker) || !workerIds.has(phase.worker)) {
      fail(`Oracle case ${id} phase ${phase.id} has no valid worker`);
    }
  };
  if (phase.kind === 'start') {
    if (phase.workers !== undefined) {
      if (!Array.isArray(phase.workers) || phase.workers.length === 0 ||
          phase.workers.some(worker => !workerIds.has(worker))) {
        fail(`Oracle case ${id} start phase ${phase.id} has invalid workers`);
      }
    }
  } else if (phase.kind === 'gate') {
    if (!Array.isArray(phase.listeners) || phase.listeners.length === 0 ||
        phase.listeners.some(name => !listenerNames.has(name))) {
      fail(`Oracle case ${id} gate phase ${phase.id} has invalid listeners`);
    }
  } else if (phase.kind === 'transcript') {
    if (!isNonEmptyString(phase.transcript)) {
      fail(`Oracle case ${id} transcript phase ${phase.id} has no transcript file`);
    }
    if (phase.events !== undefined && (!Number.isInteger(phase.events) || phase.events < 0)) {
      fail(`Oracle case ${id} transcript phase ${phase.id} has invalid event count`);
    }
    if (phase.templates !== undefined && !isNonEmptyString(phase.templates)) {
      fail(`Oracle case ${id} transcript phase ${phase.id} has invalid templates`);
    }
  } else if (phase.kind === 'http') {
    requireWorker();
    validateExchanges(id, phase.exchanges, fail);
  } else if (phase.kind === 'metrics') {
    validateMetrics(id, phase, workerIds, fail);
  } else if (phase.kind === 'storage') {
    validateStoragePhase(id, phase, workerIds, fail);
  } else if (phase.kind === 'signal') {
    requireWorker();
    if (!['SIGKILL', 'SIGTERM'].includes(phase.signal)) {
      fail(`Oracle case ${id} signal phase ${phase.id} has an unsupported signal`);
    }
  } else if (phase.kind === 'restart') {
    requireWorker();
  } else if (phase.kind === 'wait-exit') {
    requireWorker();
    if (!Object.hasOwn(phase, 'exitCode') && !Object.hasOwn(phase, 'signal')) {
      fail(`Oracle case ${id} wait-exit phase ${phase.id} expects no exit dimension`);
    }
    if (Object.hasOwn(phase, 'exitCode') && phase.exitCode !== null && !Number.isInteger(phase.exitCode)) {
      fail(`Oracle case ${id} wait-exit phase ${phase.id} has invalid exit code`);
    }
    if (Object.hasOwn(phase, 'signal') && phase.signal !== null && !isNonEmptyString(phase.signal)) {
      fail(`Oracle case ${id} wait-exit phase ${phase.id} has invalid exit signal`);
    }
  } else if (phase.kind === 'drain') {
    requireWorker();
    validateExchange(id, phase.request, new Set(), fail);
    validateExchange(id, phase.status, new Set(), fail);
    if (!isPlainObject(phase.exit) || (!Number.isInteger(phase.exit.exitCode) && phase.exit.exitCode !== null)) {
      fail(`Oracle case ${id} drain phase ${phase.id} has no exit expectation`);
    }
  } else if (phase.kind === 'failover') {
    requireWorker();
    if (phase.master !== undefined && (!isNonEmptyString(phase.master) || !masterIds.has(phase.master))) {
      fail(`Oracle case ${id} failover phase ${phase.id} has an invalid master`);
    }
    if (phase.expectRegistration !== undefined &&
        (!isNonEmptyString(phase.expectRegistration) || !masterIds.has(phase.expectRegistration))) {
      fail(`Oracle case ${id} failover phase ${phase.id} has an invalid expectRegistration`);
    }
  } else if (phase.kind === 'semantic') {
    if (!isNonEmptyString(phase.driver) || !isNonEmptyString(phase.evidence)) {
      fail(`Oracle case ${id} semantic phase ${phase.id} has no driver or evidence`);
    }
  }
  phaseIds.add(phase.id);
}

function validateManifestShape(manifest) {
  const fail = message => { throw new SetupError(message); };
  if (!manifest || manifest.version !== 3 || manifest.kind !== 'celeborn-worker-jvm-control') {
    fail('Invalid oracle manifest');
  }
  if (!manifest.reference || manifest.reference.commit !== '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23' ||
      manifest.reference.version !== '0.7.0' || manifest.reference.project !== 'Apache Celeborn') {
    fail('Oracle manifest does not pin Apache Celeborn v0.7.0 at the required commit');
  }
  if (!isNonEmptyString(manifest.templates) || !isNonEmptyString(manifest.handshake)) {
    fail('Oracle manifest has no templates or handshake file');
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) fail('Invalid oracle manifest cases');
  const ids = new Set();
  const caseContexts = new Map();
  for (const item of manifest.cases) {
    if (!item || !isNonEmptyString(item.id) || ids.has(item.id)) {
      fail('Invalid or duplicate oracle case id');
    }
    if (!['listener-handoff', 'phased', 'semantic'].includes(item.kind)) {
      fail(`Unsupported oracle case kind: ${item.kind}`);
    }
    const topology = validateTopology(item, fail);
    if (!Array.isArray(item.phases) || item.phases.length === 0) {
      fail(`Oracle case ${item.id} has no phases`);
    }
    const phaseIds = new Set();
    for (const phase of item.phases) validatePhase(item.id, phase, topology, phaseIds, fail);
    if (item.kind === 'listener-handoff') {
      if (!isPlainObject(item.stimulus) || !Number.isInteger(item.stimulus.invalidMessageType) ||
          !isNonEmptyString(item.expect)) {
        fail(`Oracle listener-handoff case ${item.id} has no invalid-frame stimulus`);
      }
      if (!item.phases.some(phase => phase.kind === 'gate')) {
        fail(`Oracle listener-handoff case ${item.id} has no gate phase`);
      }
    }
    caseContexts.set(item.id, { topology, phaseIds });
    ids.add(item.id);
  }
  if (!Array.isArray(manifest.coverage) || manifest.coverage.length === 0) {
    fail('Oracle manifest has no category coverage declaration');
  }
  const coverage = new Set();
  for (const item of manifest.coverage) {
    if (!item || !isNonEmptyString(item.category) || typeof item.implemented !== 'boolean' ||
        coverage.has(item.category)) {
      fail('Invalid or duplicate oracle coverage entry');
    }
    coverage.add(item.category);
    if (item.implemented) {
      if (!Array.isArray(item.cases) || item.cases.length === 0 ||
          item.cases.some(id => !ids.has(id))) {
        fail(`Oracle coverage ${item.category} references a missing case`);
      }
      if (!Array.isArray(item.units) || item.units.length === 0 ||
          item.units.some(id => !isPlainObject(manifest.units) || !Object.hasOwn(manifest.units, id))) {
        fail(`Oracle coverage ${item.category} references a missing unit`);
      }
    } else if (!isNonEmptyString(item.reason) || !isNonEmptyString(item.unit)) {
      fail(`Unimplemented oracle coverage ${item.category} must name its unit and reason`);
    }
  }
  if (!manifest.units || !isPlainObject(manifest.units) || Object.keys(manifest.units).length === 0) {
    fail('Oracle manifest has no units');
  }
  for (const [unitId, unit] of Object.entries(manifest.units)) {
    if (!isPlainObject(unit) || !isNonEmptyString(unit.case) || !ids.has(unit.case)) {
      fail(`Oracle unit ${unitId} references a missing case`);
    }
    for (const key of Object.keys(unit)) {
      if (!['case', 'events', 'through'].includes(key)) {
        fail(`Oracle unit ${unitId} has an unsupported field ${key}`);
      }
    }
    if (unit.events !== undefined && (!Number.isInteger(unit.events) || unit.events < 0)) {
      fail(`Oracle unit ${unitId} has an invalid event count`);
    }
    if (unit.through !== undefined) {
      const context = caseContexts.get(unit.case);
      if (!isNonEmptyString(unit.through) || !context.phaseIds.has(unit.through)) {
        fail(`Oracle unit ${unitId} has an invalid through phase`);
      }
    }
    const unavailable = manifest.coverage.find(item => !item.implemented && item.unit === unitId);
    if (unavailable) fail(`Oracle unit ${unitId} is declared unimplemented and cannot also be a unit`);
  }
  if (!manifest.files || !isPlainObject(manifest.files) || Object.keys(manifest.files).length === 0) {
    fail('Oracle manifest has no baseline file hashes');
  }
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
  for (const name of [manifest.templates, manifest.handshake]) {
    if (!Object.hasOwn(manifest.files ?? {}, name)) {
      throw new SetupError(`Oracle manifest file is not hashed: ${name}`);
    }
  }
  for (const item of manifest.cases) {
    for (const phase of item.phases) {
      if (phase.kind === 'transcript' && !Object.hasOwn(manifest.files ?? {}, phase.transcript)) {
        throw new SetupError(`Oracle case ${item.id} references an unhashed transcript: ${phase.transcript}`);
      }
      if (phase.kind === 'semantic') {
        if (!Object.hasOwn(manifest.files ?? {}, phase.evidence)) {
          throw new SetupError(`Oracle case ${item.id} references unhashed semantic evidence: ${phase.evidence}`);
        }
        if (phase.transcript !== undefined && !Object.hasOwn(manifest.files ?? {}, phase.transcript)) {
          throw new SetupError(`Oracle case ${item.id} references an unhashed semantic transcript: ${phase.transcript}`);
        }
      }
      if (phase.kind === 'storage') {
        for (const entry of phase.files) {
          if (entry.file !== undefined && !Object.hasOwn(manifest.files ?? {}, entry.file)) {
            throw new SetupError(`Oracle case ${item.id} references unhashed storage file: ${entry.file}`);
          }
        }
      }
    }
  }
  const templates = await readBaselineJson(baseline, manifest.templates, 'templates');
  if (!isPlainObject(templates) || templates.version !== 3 || !isPlainObject(templates.sets) ||
      Object.keys(templates.sets).length === 0) {
    throw new SetupError('Invalid oracle templates file');
  }
  for (const [setId, set] of Object.entries(templates.sets)) {
    if (!isNonEmptyString(setId) || !isPlainObject(set)) throw new SetupError('Invalid oracle template set');
    for (const [masterId, entries] of Object.entries(set)) {
      if (!isNonEmptyString(masterId) || !isPlainObject(entries)) {
        throw new SetupError(`Invalid oracle templates for master ${masterId}`);
      }
      for (const [key, entry] of Object.entries(entries)) {
        if (!isNonEmptyString(key)) throw new SetupError(`Invalid oracle template key for master ${masterId}`);
        let frames;
        if (typeof entry === 'string') frames = [entry];
        else if (isPlainObject(entry)) {
          for (const state of Object.keys(entry)) {
            if (!['registered', 'unregistered'].includes(state)) {
              throw new SetupError(`Invalid oracle template state ${state} for ${key}`);
            }
          }
          frames = Object.values(entry);
        } else throw new SetupError(`Invalid oracle template ${key} for master ${masterId}`);
        if (frames.length === 0 || frames.some(frame => typeof frame !== 'string' || frame.length === 0)) {
          throw new SetupError(`Invalid oracle template ${key} for master ${masterId}`);
        }
        for (const frame of frames) {
          let bytes;
          try { bytes = Buffer.from(frame, 'base64'); } catch { throw new SetupError(`Invalid oracle template bytes ${key}`); }
          if (bytes.length < 9) throw new SetupError(`Oracle template ${key} is shorter than a frame`);
        }
      }
    }
  }
  for (const item of manifest.cases) {
    for (const phase of item.phases) {
      if (phase.kind !== 'transcript') continue;
      const setId = phase.templates ?? 'default';
      if (!Object.hasOwn(templates.sets, setId)) {
        throw new SetupError(`Oracle case ${item.id} references missing template set ${setId}`);
      }
      for (const master of item.topology.masters) {
        if (!Object.hasOwn(templates.sets[setId], master.id)) {
          throw new SetupError(`Oracle template set ${setId} has no templates for master ${master.id}`);
        }
      }
    }
  }
  const handshake = await readBaselineJson(baseline, manifest.handshake, 'handshake');
  if (!isPlainObject(handshake) || handshake.version !== 3 || !isPlainObject(handshake.cases)) {
    throw new SetupError('Invalid oracle handshake file');
  }
  for (const item of manifest.cases) {
    if (item.kind === 'listener-handoff') continue;
    const sessions = handshake.cases[item.id];
    if (!isPlainObject(sessions)) throw new SetupError(`Oracle handshake has no session for case ${item.id}`);
    for (const worker of item.topology.workers) {
      if (sessions[worker.id] !== undefined) continue;
      const starts = item.phases.some(phase => phase.kind === 'start' &&
        (phase.workers === undefined || phase.workers.includes(worker.id)));
      if (starts) throw new SetupError(`Oracle handshake has no session for case ${item.id} worker ${worker.id}`);
    }
  }
  return manifest;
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
    try { await access(candidate, constants.X_OK); return candidate; } catch { continue; }
  }
  throw new SetupError(`Missing Celeborn Worker executable; tried ${candidates.join(', ')}`);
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

function probeRejectsInvalidFrame(port, timeoutMs, messageType) {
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
      const frame = Buffer.alloc(9);
      frame[4] = messageType;
      socket.write(frame);
    });
    socket.once('close', () => finish(true));
    socket.once('error', () => finish(connected));
  });
}

function connectTcp(port, timeoutMs) {
  return new Promise((resolveConnect, rejectConnect) => {
    const socket = connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      rejectConnect(new Mismatch(`Timed out connecting to candidate listener on port ${port}`));
    }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); resolveConnect(socket); });
    socket.once('error', error => { clearTimeout(timer); rejectConnect(error); });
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

function waitForExitOrTimeout(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    let timer = null;
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

async function stopProcessGroup(child) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); }
  catch { try { child.kill('SIGTERM'); } catch { void 0; } }
  if (await waitForExitOrTimeout(child, 1200)) return;
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch { try { child.kill('SIGKILL'); } catch { void 0; } }
  await waitForExitOrTimeout(child, 1200);
}

function workerListenerNames(worker) {
  const roles = [...WORKER_ROLES];
  if (worker.listeners.internal !== undefined) roles.push('internal');
  return roles.map(role => worker.listeners[role]);
}

function topologyListenerNames(topology) {
  const names = [];
  for (const master of topology.masters) for (const name of master.listeners) names.push(name);
  for (const worker of topology.workers) for (const name of workerListenerNames(worker)) names.push(name);
  return names;
}

function candidateConfigText(worker, topology, listeners, storage, recovery, fixturesDir) {
  const ports = listeners.ports;
  const properties = {};
  for (const [key, raw] of Object.entries(worker.properties ?? {})) {
    properties[key] = String(raw)
      .replace(/\{\{storage\}\}/g, storage)
      .replace(/\{\{recovery\}\}/g, recovery)
      .replace(/\{\{tls:([^}]+)\}\}/g, (match, name) => join(fixturesDir, name))
      .replace(/\{\{([a-z0-9-]+)\}\}/g, (match, name) => Number.isInteger(ports[name]) ? String(ports[name]) : match);
  }
  const masterListeners = topology.masters.flatMap(master => master.listeners);
  const masterEndpoints = masterListeners.map(name => `127.0.0.1:${ports[name]}`).join(',');
  const firstMasterPort = ports[masterListeners[0]];
  if (!Number.isInteger(firstMasterPort)) throw new SetupError('Oracle topology has no usable master listener port');
  properties['celeborn.master.endpoints'] = masterEndpoints;
  properties['celeborn.master.internal.endpoints'] = masterEndpoints;
  properties['celeborn.master.host'] = '127.0.0.1';
  properties['celeborn.master.port'] = String(firstMasterPort);
  properties['celeborn.worker.rpc.port'] = String(ports[worker.listeners.rpc]);
  properties['celeborn.worker.push.port'] = String(ports[worker.listeners.push]);
  properties['celeborn.worker.fetch.port'] = String(ports[worker.listeners.fetch]);
  properties['celeborn.worker.replicate.port'] = String(ports[worker.listeners.replicate]);
  properties['celeborn.worker.http.port'] = String(ports[worker.listeners.http]);
  properties['celeborn.worker.http.host'] = '127.0.0.1';
  properties['celeborn.worker.storage.dirs'] = storage;
  for (const [key, value] of Object.entries({
    'celeborn.worker.disk.monitor.enabled': 'false',
    'celeborn.metrics.enabled': 'false',
    'celeborn.port.maxRetry': '0',
    'celeborn.worker.register.timeout': '180s',
    'celeborn.worker.heartbeat.timeout': '3600000',
    'celeborn.internal.port.enabled': 'false',
  })) {
    if (!Object.hasOwn(properties, key)) properties[key] = value;
  }
  return Object.entries(properties).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
}

function workerPortPairs(caseItem, listeners) {
  return caseItem.topology.workers.map(worker => ({
    workerId: worker.id,
    baseline: {
      rpc: caseItem.ports[worker.listeners.rpc],
      push: caseItem.ports[worker.listeners.push],
      fetch: caseItem.ports[worker.listeners.fetch],
      replicate: caseItem.ports[worker.listeners.replicate],
    },
    candidate: {
      rpc: listeners.ports[worker.listeners.rpc],
      push: listeners.ports[worker.listeners.push],
      fetch: listeners.ports[worker.listeners.fetch],
      replicate: listeners.ports[worker.listeners.replicate],
    },
  }));
}

function portMappingFor(caseItem, listeners) {
  const mapping = new Map();
  for (const name of topologyListenerNames(caseItem.topology)) {
    const candidate = listeners.ports[name];
    for (const key of [name, `${name}-actual`]) {
      const baseline = caseItem.ports[key];
      if (Number.isInteger(baseline) && Number.isInteger(candidate)) mapping.set(baseline, candidate);
    }
  }
  return mapping;
}

function exchangeContext(runtime) {
  const ports = {};
  for (const name of topologyListenerNames(runtime.caseItem.topology)) ports[name] = runtime.listeners.ports[name];
  const storages = {};
  for (const worker of runtime.caseItem.topology.workers) storages[worker.id] = runtime.storageRoots.get(worker.id);
  return { ports, storages, timeout: Number(runtime.options.timeout), storage: null };
}

async function writeControl(runtime, phase) {
  const workers = {};
  for (const worker of runtime.caseItem.topology.workers) {
    workers[worker.id] = { rpc: runtime.listeners.ports[worker.listeners.rpc] };
    if (worker.listeners.internal !== undefined) {
      workers[worker.id].internal = runtime.listeners.ports[worker.listeners.internal];
    }
  }
  const masterIds = {};
  for (const master of runtime.caseItem.topology.masters) masterIds[master.id] = master.listeners;
  const temporary = `${runtime.controlFile}.tmp`;
  await writeFile(temporary, JSON.stringify({
    phase: phase ? phase.id : '',
    templateSet: phase?.templates ?? 'default',
    workers,
    masters: masterIds,
    disabledMasters: [...(runtime.disabledMasters ?? [])],
  }));
  await rename(temporary, runtime.controlFile);
}

function spawnWorker(runtime, worker, phaseId, transcriptStart = 0) {
  const names = workerListenerNames(worker);
  const ports = {};
  for (const name of names) {
    if (!runtime.listeners.names.includes(name)) {
      throw new SetupError(`Oracle baseline requires listener ${name}`);
    }
    if (!Number.isInteger(runtime.listeners.ports[name])) {
      throw new SetupError(`Oracle has no port for listener ${name}`);
    }
    ports[name] = runtime.listeners.ports[name];
  }
  const env = {
    ...process.env,
    LISTEN_FDS: String(names.length),
    LISTEN_FDNAMES: names.join(':'),
    CADRE_LOOPBACK_PORTS: JSON.stringify(ports),
    CELEBORN_ORACLE_WORKER_ID: worker.id,
    CELEBORN_ORACLE_TRANSCRIPT_START: String(transcriptStart),
    CELEBORN_ORACLE_CONTROL_PATH: runtime.controlFile,
  };
  const stdio = ['ignore', 'pipe', 'pipe', ...names.map(name => 3 + runtime.listeners.names.indexOf(name))];
  const entry = {
    child: null, phaseId, output: '', exited: false, exit: null, error: null,
  };
  const child = spawn(runtime.binary, ['--host', '127.0.0.1', '--properties-file',
    join(runtime.work, `${worker.id}.conf`)], {
    cwd: runtime.target, env, detached: true, stdio,
  });
  entry.child = child;
  entry.exitPromise = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      entry.exited = true;
      entry.exit = { code, signal };
      resolve(entry.exit);
    });
  });
  child.once('error', error => { entry.error = error; });
  const collect = chunk => {
    entry.output = `${entry.output}${chunk}`.slice(-32768);
    runtime.output = `${runtime.output}${chunk}`.slice(-131072);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  runtime.workers.set(worker.id, entry);
  return entry;
}

async function waitForRegistration(runtime, worker, phaseId) {
  const marker = join(runtime.readyDir, `registered.${phaseId}.${worker.id}`);
  const deadline = Date.now() + Number(runtime.options.timeout);
  while (Date.now() < deadline) {
    if (existsSync(marker)) {
      try {
        const info = JSON.parse(await readFile(marker, 'utf8'));
        if (typeof info.master === 'string') {
          runtime.workerMaster.set(worker.id, info.master);
          return;
        }
      } catch { void 0; }
    }
    const entry = runtime.workers.get(worker.id);
    if (entry?.error) throw new SetupError(`Candidate ${worker.id} could not start: ${entry.error.message}`);
    if (entry?.exited) {
      throw new Mismatch(`Candidate ${worker.id} exited during startup with code ${entry.exit.code}\n${runtime.output}`);
    }
    await delay(50);
  }
  throw new SetupError(`Candidate ${worker.id} did not register with the oracle master\n${runtime.output}`);
}

async function waitForExit(runtime, worker, timeoutMs) {
  const entry = runtime.workers.get(worker.id);
  if (!entry?.child) throw new SetupError(`Oracle worker ${worker.id} is not running`);
  if (entry.exited) return entry.exit;
  let timer = null;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const result = await Promise.race([entry.exitPromise, timeout]);
  clearTimeout(timer);
  if (result === null) throw new Mismatch(`Candidate ${worker.id} did not exit within ${timeoutMs}ms\n${runtime.output}`);
  return result;
}

function exitMatches(expected, actual) {
  if (Object.hasOwn(expected, 'exitCode') && expected.exitCode !== null && expected.exitCode !== actual.code) return false;
  if (Object.hasOwn(expected, 'signal') && expected.signal !== null && expected.signal !== actual.signal) return false;
  if (Object.hasOwn(expected, 'exitCode') && expected.exitCode === null && actual.code !== null) return false;
  if (Object.hasOwn(expected, 'signal') && expected.signal === null && actual.signal !== null) return false;
  return true;
}

function sendSignal(runtime, worker, signal) {
  const entry = runtime.workers.get(worker.id);
  if (!entry?.child?.pid) throw new SetupError(`Oracle worker ${worker.id} is not running`);
  try { process.kill(-entry.child.pid, signal); }
  catch { try { entry.child.kill(signal); } catch { void 0; } }
}

async function listFiles(root) {
  const result = [];
  async function visit(directory) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { throw new SetupError(`Cannot read storage directory ${directory}: ${error.message}`); }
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

async function compareStorage(runtime, phase, worker) {
  const actual = await listFiles(runtime.storageRoots.get(worker.id));
  const expected = phase.files.map(entry => ({ path: entry.path, size: entry.size, sha256: entry.sha256 }));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Mismatch(`On-disk storage for ${worker.id} differs from the JVM control\n` +
      `expected ${JSON.stringify(expected)}\nactual ${JSON.stringify(actual)}`);
  }
  return `${worker.id} storage matched (${actual.length} files)`;
}

function requestExchange(port, exchange, timeoutMs) {
  return new Promise((resolve, reject) => {
    const headers = { connection: 'close' };
    let payload = null;
    if (exchange.requestBody !== undefined) {
      payload = Buffer.from(exchange.requestBody, 'utf8');
      headers['content-type'] = 'application/x-www-form-urlencoded';
      headers['content-length'] = String(payload.length);
    }
    const request = httpRequest({
      host: '127.0.0.1', port, method: exchange.method, path: exchange.path, headers,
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
    request.end(payload ?? undefined);
  });
}

function exchangeResponseMatches(expected, actual, context) {
  return actual.status === expected.status &&
    (expected.contentType === undefined || actual.contentType === expected.contentType) &&
    canonicalRestBody(actual.body, context) === expected.body;
}

function compareExchange(caseId, exchange, port, context, timeoutMs) {
  return requestExchange(port, exchange, timeoutMs).then(actual => {
    if (actual.status !== exchange.status) {
      throw new Mismatch(`${caseId}: HTTP ${exchange.method} ${exchange.path} returned status ${actual.status}, expected ${exchange.status}`);
    }
    if (exchange.contentType !== undefined && actual.contentType !== exchange.contentType) {
      throw new Mismatch(`${caseId}: HTTP ${exchange.method} ${exchange.path} returned content type ${actual.contentType}, expected ${exchange.contentType}`);
    }
    const body = canonicalRestBody(actual.body, context);
    if (body !== exchange.body) {
      throw new Mismatch(`${caseId}: HTTP ${exchange.method} ${exchange.path} body differs from the JVM control\n` +
        `expected sha256=${sha256(Buffer.from(exchange.body))} length=${Buffer.byteLength(exchange.body)}\n` +
        `actual   sha256=${sha256(Buffer.from(body))} length=${Buffer.byteLength(body)}`);
    }
  });
}

async function compareHttpExchanges(caseId, worker, exchanges, context, runtime) {
  const port = runtime.listeners.ports[worker.listeners.http];
  if (!Number.isInteger(port)) throw new SetupError('Oracle case requires a worker-http listener');
  for (const exchange of exchanges) {
    try {
      await compareExchange(caseId, exchange, port, context, context.timeout);
    } catch (error) {
      if (error instanceof Mismatch) throw error;
      throw new Mismatch(`${caseId}: HTTP exchange ${exchange.id} failed: ${error.message}`);
    }
  }
  return `${exchanges.length} HTTP exchanges matched`;
}

async function compareMetrics(caseId, worker, metrics, context, runtime) {
  const port = runtime.listeners.ports[worker.listeners.http];
  if (!Number.isInteger(port)) throw new SetupError('Oracle case requires a worker-http listener');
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
    labels: canonicalRestBody(sample.labels, context),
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

function openTlsSocket(port, tlsOptions, timeoutMs) {
  return new Promise((resolveSocket, rejectSocket) => {
    let settled = false;
    let timer = null;
    let socket = null;
    const settle = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.destroy();
        rejectSocket(error);
      } else resolveSocket(value);
    };
    socket = tlsConnect({
      host: '127.0.0.1', port, servername: 'MyServer',
      ca: tlsOptions.ca, cert: tlsOptions.cert, key: tlsOptions.key,
      minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', rejectUnauthorized: false,
    });
    timer = setTimeout(() => settle(null, new Mismatch(`TLS handshake with candidate timed out on port ${port}`)), timeoutMs);
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate();
      const fingerprint = String(peer.fingerprint256 ?? '').replace(/:/g, '').toLowerCase();
      if (fingerprint !== tlsOptions.serverCertificateSha256) {
        settle(null, new Mismatch(`TLS server certificate identity differs: ${fingerprint}`));
        return;
      }
      const protocol = socket.getProtocol();
      if (protocol !== tlsOptions.protocol) {
        settle(null, new Mismatch(`TLS protocol ${protocol} differed from ${tlsOptions.protocol}`));
        return;
      }
      settle(socket);
    });
    socket.once('error', error => settle(null, error));
  });
}

async function replayTranscript(runtime, phase, eventLimit, tlsOptions = null, capture = null) {
  const transcript = JSON.parse(await readFile(join(runtime.baseline, phase.transcript), 'utf8'));
  let events = transcript.events;
  if (eventLimit !== undefined) events = events.slice(0, eventLimit);
  const portPairs = workerPortPairs(runtime.caseItem, runtime.listeners);
  const portMapping = portMappingFor(runtime.caseItem, runtime.listeners);
  const contexts = new Map();
  const sockets = new Map();
  const readers = new Map();
  const timeoutMs = Number(runtime.options.timeout);
  const appId = runtime.caseItem.appId ?? runtime.manifest.config.appId;
  try {
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      let context = contexts.get(event.connection);
      if (!context) {
        context = { baselineStreamId: null, candidateStreamId: null };
        contexts.set(event.connection, context);
      }
      let socket = sockets.get(event.connection);
      if (!socket) {
        const port = runtime.listeners.ports[event.endpoint];
        if (!Number.isInteger(port)) throw new SetupError(`Oracle transcript references listener ${event.endpoint}`);
        try {
          socket = tlsOptions && (!tlsOptions.listeners || tlsOptions.listeners.has(event.endpoint))
            ? await openTlsSocket(port, tlsOptions, timeoutMs)
            : await connectTcp(port, timeoutMs);
        } catch (error) {
          throw new Mismatch(`${runtime.caseItem.id}: candidate connection failed at event ${index} (${event.endpoint}): ${error.message}`);
        }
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
              appId,
              portPairs,
              baselineStreamId: context.baselineStreamId,
              candidateStreamId: context.candidateStreamId,
            });
            next = rebuildRpcRequest(expected, {
              senderPort: parsed.senderPort === null ? undefined
                : (portMapping.get(parsed.senderPort) ?? parsed.senderPort),
              receiverPort: runtime.listeners.ports[event.endpoint],
              content,
            });
          }
        }
        socket.write(next);
      } else {
        let actual;
        try {
          actual = await readers.get(event.connection).readFrame(timeoutMs);
        } catch (error) {
          if (error instanceof Mismatch) {
            throw new Mismatch(`${runtime.caseItem.id}: ${error.message} at event ${index} (${event.endpoint} ${event.direction})\n${runtime.output}`);
          }
          throw error;
        }
        if (capture) {
          if (actual[4] === 5) capture.failures += 1;
          if (actual[4] === 1) capture.chunks.push(Buffer.from(actual.subarray(29)));
          else if (actual[4] === 17) capture.chunks.push(Buffer.from(actual.subarray(17)));
        }
        if (expected[4] === 4) {
          const handler = streamHandlerFromFrame(expected);
          if (handler) context.baselineStreamId = handler.streamId;
        }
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
          throw new Mismatch(`${runtime.caseItem.id}: response mismatch at event ${index} (${event.endpoint} ${event.direction})\n` +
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

async function drainWorker(runtime, caseItem, phase, context) {
  const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
  const port = runtime.listeners.ports[worker.listeners.http];
  if (!Number.isInteger(port)) throw new SetupError('Oracle drain phase requires a worker-http listener');
  try {
    await compareExchange(caseItem.id, phase.request, port, context, context.timeout);
  } catch (error) {
    if (error instanceof Mismatch) throw error;
    throw new Mismatch(`${caseItem.id}: drain request failed: ${error.message}`);
  }
  const deadline = Date.now() + Number(runtime.options.timeout);
  let observed = false;
  while (Date.now() < deadline) {
    const entry = runtime.workers.get(worker.id);
    let actual;
    try {
      actual = await requestExchange(port, phase.status, Math.min(1000, Math.max(1, deadline - Date.now())));
    } catch {
      if (entry?.exited) break;
      await delay(20);
      continue;
    }
    if (exchangeResponseMatches(phase.status, actual, context)) {
      observed = true;
      break;
    }
    if (entry?.exited) break;
    await delay(20);
  }
  if (!observed) throw new Mismatch(`${caseItem.id}: drain shutdown status was not observed`);
  const exit = await waitForExit(runtime, worker, Number(runtime.options.timeout));
  if (!exitMatches(phase.exit, exit)) {
    throw new Mismatch(`${caseItem.id}: drain exit ${JSON.stringify(exit)} did not match ${JSON.stringify(phase.exit)}`);
  }
  return `drain request, shutdown status and exit matched`;
}

function ongoingMaster(runtime, worker, phase, masterIds) {
  if (phase.master !== undefined) return phase.master;
  const recorded = runtime.workerMaster.get(worker.id);
  if (recorded !== undefined) return recorded;
  return masterIds[0];
}

function probeRejectedTls(port) {
  return new Promise(resolve => {
    let settled = false;
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const socket = tlsConnect({
      host: '127.0.0.1', port, servername: 'MyServer',
      rejectUnauthorized: true, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
    });
    const timer = setTimeout(() => { socket.destroy(); finish('accepted'); }, 5000);
    socket.once('secureConnect', () => { socket.destroy(); finish('accepted'); });
    socket.once('error', () => { socket.destroy(); finish('rejected'); });
  });
}

async function runTlsSemanticPhase(runtime, phase) {
  const semantic = JSON.parse(await readFile(join(runtime.baseline, phase.evidence), 'utf8'));
  if (semantic.driver !== 'tls-transport') {
    throw new SetupError(`Unknown oracle semantic driver: ${semantic.driver}`);
  }
  const fixtures = join(runtime.baseline, 'fixtures', 'tls');
  const workerTopology = runtime.caseItem.topology.workers[0];
  const tlsListeners = new Set(['push', 'fetch']
    .filter(role => workerTopology.properties?.[`celeborn.ssl.${role}.enabled`] === 'true')
    .map(role => workerTopology.listeners[role]));
  const tlsOptions = {
    ca: await readFile(join(fixtures, 'ca.pem'), 'utf8'),
    cert: await readFile(join(fixtures, 'server.pem'), 'utf8'),
    key: await readFile(join(fixtures, 'server.key.pem'), 'utf8'),
    protocol: semantic.tls.protocol,
    serverCertificateSha256: semantic.tls.serverCertificateSha256,
    listeners: tlsListeners,
  };
  const capture = { chunks: [], failures: 0 };
  await replayTranscript(runtime, { transcript: phase.transcript }, undefined, tlsOptions, capture);
  if (capture.failures > 0) {
    throw new Mismatch(`${runtime.caseItem.id}: TLS replay received ${capture.failures} RPC failure frames`);
  }
  const fetched = Buffer.concat(capture.chunks);
  if (fetched.length !== semantic.fetchedFile.length ||
      sha256(fetched) !== semantic.fetchedFile.sha256) {
    throw new Mismatch(`${runtime.caseItem.id}: decoded fetched file differs from the JVM control`);
  }
  const input = JSON.parse(await readFile(join(runtime.baseline, semantic.input), 'utf8'));
  const records = input.records.map(record => Buffer.from(record.base64, 'base64'));
  const order = semantic.recordOrderIndexes;
  if (!Array.isArray(order) || order.some(index => !Number.isInteger(index) || index < 0 || index >= records.length)) {
    throw new SetupError(`${runtime.caseItem.id}: semantic evidence has no valid record order`);
  }
  const decoded = Buffer.concat(order.map(index => records[index]));
  if (sha256(decoded) !== semantic.outputSha256 || decoded.length !== semantic.outputLength) {
    throw new Mismatch(`${runtime.caseItem.id}: decoded records differ from the JVM control output`);
  }
  const worker = runtime.caseItem.topology.workers[0];
  const rejection = await probeRejectedTls(runtime.listeners.ports[worker.listeners.push]);
  if (rejection !== semantic.tls.rejectedIdentity.outcome) {
    throw new Mismatch(`${runtime.caseItem.id}: TLS rejected identity probe returned ${rejection}`);
  }
  return `decoded records matched (${records.length} records); TLS identity matched (${semantic.tls.protocol}); rejected identity matched`;
}

function saslProtoBytes(field, body) {
  return Buffer.concat([Buffer.from([(field << 3) | 2]), writeVarint(body.length), body]);
}

function saslProtoVarint(field, value) {
  return Buffer.concat([Buffer.from([(field << 3) | 0]), writeVarint(value)]);
}

function saslDigestMd5Response(challenge, appId, secret) {
  const attributes = {};
  const pattern = /([a-zA-Z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
  let match;
  while ((match = pattern.exec(challenge)) !== null) {
    attributes[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
  }
  const realm = attributes.realm ?? 'default';
  const nonce = attributes.nonce;
  if (!nonce) throw new Error('DIGEST-MD5 challenge is missing a nonce');
  const qop = (attributes.qop ?? 'auth').split(',')[0];
  const cnonce = 'aamfcelebornoraclecnonce';
  const nc = '00000001';
  const digestUri = 'null/default';
  const username = Buffer.from(appId, 'utf8').toString('base64');
  const password = Buffer.from(secret, 'utf8').toString('base64');
  const hex = value => Buffer.from(value).toString('hex');
  const inner = createHash('md5').update(`${username}:${realm}:${password}`).digest();
  const ha1 = createHash('md5').update(Buffer.concat([inner, Buffer.from(`:${nonce}:${cnonce}`)])).digest();
  const ha2 = createHash('md5').update(`AUTHENTICATE:${digestUri}`).digest();
  const response = createHash('md5')
    .update(`${hex(ha1)}:${nonce}:${nc}:${cnonce}:${qop}:${hex(ha2)}`).digest('hex');
  return {
    response: `username="${username}",realm="${realm}",nonce="${nonce}",cnonce="${cnonce}",nc=${nc},qop=${qop},digest-uri="${digestUri}",response=${response},charset=utf-8`,
    expectedRspauth: createHash('md5')
      .update(`${hex(ha1)}:${nonce}:${nc}:${cnonce}:${qop}:${hex(createHash('md5').update(`:${digestUri}`).digest())}`)
      .digest('hex'),
  };
}

function saslRpcRequestFrame(requestId, transport) {
  const rest = Buffer.alloc(12 + transport.length);
  rest.writeBigUInt64BE(BigInt(requestId), 0);
  rest.writeInt32BE(transport.length, 8);
  transport.copy(rest, 12);
  return frame(3, rest);
}

async function saslConnect(port, appId, secret, timeoutMs) {
  let socket = null;
  let stage = 'initial';
  try {
    socket = await connectTcp(port, timeoutMs);
    const reader = createSocketReader(socket);
    let requestId = 11;
    let response = null;
    while (true) {
      const payload = stage === 'initial'
        ? Buffer.concat([
          saslProtoBytes(1, Buffer.from('DIGEST-MD5', 'utf8')),
          saslProtoVarint(2, 2),
          saslProtoBytes(3, Buffer.alloc(0)),
        ])
        : Buffer.concat([
          saslProtoVarint(2, 2),
          saslProtoBytes(3, Buffer.from(response.response, 'utf8')),
        ]);
      socket.write(saslRpcRequestFrame(requestId, rebuildTransportMessage(71, payload)));
      requestId += 1;
      let frame;
      try {
        frame = await reader.readFrame(timeoutMs);
      } catch (error) {
        if (stage === 'response' && error instanceof Mismatch && error.message.startsWith('Connection closed')) {
          return { ok: false, reason: 'rejected' };
        }
        throw error;
      }
      if (frame[4] === 5) return { ok: false, reason: 'rejected' };
      if (frame[4] !== 4) return { ok: false, reason: `frame-${frame[4]}` };
      const rest = frame.subarray(9);
      const length = rest.readInt32BE(8);
      const body = rest.subarray(12, 12 + length).toString('utf8');
      if (stage === 'initial') {
        response = saslDigestMd5Response(body, appId, secret);
        stage = 'response';
        continue;
      }
      const match = /(?:^|,)\s*rspauth=([0-9a-fA-F]+)/.exec(body);
      if (!match) return { ok: false, reason: 'missing-rspauth' };
      if (match[1].toLowerCase() !== response.expectedRspauth) return { ok: false, reason: 'bad-rspauth' };
      return { ok: true };
    }
  } catch (error) {
    if (error instanceof Mismatch && error.message.startsWith('Timed out')) return { ok: false, reason: 'timeout' };
    return { ok: false, reason: `transport:${error instanceof Error ? error.message : String(error)}` };
  } finally {
    try { socket?.destroy(); } catch { void 0; }
  }
}

async function runSaslSemanticPhase(runtime, phase) {
  const semantic = JSON.parse(await readFile(join(runtime.baseline, phase.evidence), 'utf8'));
  if (semantic.driver !== 'sasl-digest-md5' || !Array.isArray(semantic.accepted) || semantic.accepted.length === 0 ||
      !isPlainObject(semantic.rejected) || !isNonEmptyString(semantic.rejected.listener) ||
      semantic.rejected.outcome !== 'rejected') {
    throw new SetupError(`${runtime.caseItem.id}: SASL semantic evidence is incomplete`);
  }
  const worker = runtime.caseItem.topology.workers[0];
  const timeoutMs = Number(runtime.options.timeout);
  const listenerPort = role => {
    const listener = worker.listeners[role];
    if (!isNonEmptyString(listener)) throw new SetupError(`Oracle SASL evidence references missing listener role ${role}`);
    const port = runtime.listeners.ports[listener];
    if (!Number.isInteger(port)) throw new SetupError(`Oracle has no port for listener ${listener}`);
    return port;
  };
  for (const role of semantic.accepted) {
    const outcome = await saslConnect(listenerPort(role), semantic.appId, semantic.secret, timeoutMs);
    if (!outcome.ok) {
      throw new Mismatch(`${runtime.caseItem.id}: SASL authentication failed for ${role}: ${outcome.reason}`);
    }
  }
  const rejectedRole = semantic.rejected.listener;
  const rejectedOutcome = await saslConnect(
    listenerPort(rejectedRole), semantic.appId, `${semantic.secret}-wrong`, timeoutMs);
  if (rejectedOutcome.ok) {
    throw new Mismatch(`${runtime.caseItem.id}: SASL accepted the wrong secret on ${rejectedRole}`);
  }
  if (rejectedOutcome.reason !== 'rejected') {
    throw new Mismatch(`${runtime.caseItem.id}: SASL rejected-identity probe did not reach an authentication rejection on ${rejectedRole} (${rejectedOutcome.reason})`);
  }
  return `SASL identity matched (${semantic.mechanism} on ${semantic.accepted.join(', ')}); rejected identity matched`;
}

async function runSemanticPhase(runtime, phase) {
  if (phase.driver === 'tls-transport') return runTlsSemanticPhase(runtime, phase);
  if (phase.driver === 'sasl-digest-md5') return runSaslSemanticPhase(runtime, phase);
  throw new SetupError(`Oracle semantic driver is not implemented: ${phase.driver}`);
}

async function runCase(caseItem, baseline, manifest, target, options, selection = {}) {
  const listeners = listenerInfo();
  for (const name of topologyListenerNames(caseItem.topology)) {
    if (!listeners.names.includes(name)) throw new SetupError(`Oracle baseline requires listener ${name}`);
  }
  const binary = await candidateBinary(target, options.binary);
  const work = await mkdtemp(join(tmpdir(), 'celeborn-oracle-'));
  const readyDir = join(work, 'ready');
  await mkdir(readyDir, { recursive: true });
  const storageRoots = new Map();
  for (const worker of caseItem.topology.workers) {
    const root = join(work, 'storage', worker.storage);
    storageRoots.set(worker.id, root);
    await mkdir(root, { recursive: true });
    const recovery = join(work, 'recovery', worker.storage);
    await mkdir(recovery, { recursive: true });
    await writeFile(join(work, `${worker.id}.conf`),
      candidateConfigText(worker, caseItem.topology, listeners, root, recovery, join(baseline, 'fixtures', 'tls')));
  }
  const templates = JSON.parse(await readFile(join(baseline, manifest.templates), 'utf8'));
  const templatesFile = join(work, 'templates.json');
  await writeFile(templatesFile, JSON.stringify(templates));
  const masterListeners = caseItem.topology.masters.flatMap(master => master.listeners);
  const listenerMaster = {};
  for (const master of caseItem.topology.masters) {
    for (const name of master.listeners) listenerMaster[name] = master.id;
  }
  const helperConfig = join(work, 'master-config.json');
  await writeFile(helperConfig, JSON.stringify({
    templates: templatesFile,
    control: join(work, 'control.json'),
    readyDir,
    listeners: masterListeners.map((name, index) => ({
      name, fd: 3 + index, master: listenerMaster[name],
    })),
  }));
  const runtime = {
    listeners, work, readyDir, controlFile: join(work, 'control.json'), storageRoots,
    binary, target, options, manifest, baseline, caseItem, output: '', workers: new Map(),
    disabledMasters: new Set(), workerMaster: new Map(),
  };
  await writeControl(runtime, null);
  let helper = null;
  let helperOutput = '';
  try {
    const helperFds = masterListeners.map(name => 3 + listeners.names.indexOf(name));
    helper = spawn(process.env.CELEBORN_ORACLE_PYTHON ?? 'python3', [join(here, 'master_stub.py'), helperConfig], {
      cwd: work, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe', ...helperFds],
    });
    let helperError = null;
    helper.on('error', error => { helperError = error; });
    const collectHelper = chunk => { helperOutput = `${helperOutput}${chunk}`.slice(-32768); };
    helper.stdout?.on('data', collectHelper);
    helper.stderr?.on('data', collectHelper);
    if (!await waitForFile(join(readyDir, 'started'), 5000, helper)) {
      throw new SetupError(`Oracle master stub did not start${helperError ? `: ${helperError.message}` : ''}\n${helperOutput}`);
    }
    const messages = [];
    let remainingEvents = selection.events;
    for (let phaseIndex = 0; phaseIndex < caseItem.phases.length; phaseIndex += 1) {
      const phase = caseItem.phases[phaseIndex];
      await writeControl(runtime, phase);
      if (phase.kind === 'start') {
        const ids = phase.workers ?? caseItem.topology.workers.map(worker => worker.id);
        for (const workerId of ids) {
          const worker = caseItem.topology.workers.find(candidate => candidate.id === workerId);
          const marker = join(readyDir, `registered.${phase.id}.${worker.id}`);
          await rm(marker, { force: true });
          spawnWorker(runtime, worker, phase.id, 0);
        }
        for (const workerId of ids) {
          const worker = caseItem.topology.workers.find(candidate => candidate.id === workerId);
          await waitForRegistration(runtime, worker, phase.id);
        }
        messages.push(`${ids.length} worker startup registrations observed`);
      } else if (phase.kind === 'gate') {
        const invalidMessageType = caseItem.stimulus?.invalidMessageType ?? 127;
        const deadline = Date.now() + Number(options.timeout);
        let ready = false;
        while (Date.now() < deadline) {
          for (const entry of runtime.workers.values()) {
            if (entry.exited) {
              throw new Mismatch(`Candidate ${entry.child.pid} exited before accepting listeners with code ${entry.exit.code}\n${runtime.output}`);
            }
          }
          const probes = await Promise.all(phase.listeners.map(name => probeRejectsInvalidFrame(listeners.ports[name], 1000, invalidMessageType)));
          if (probes.every(Boolean)) { ready = true; break; }
          await delay(50);
        }
        if (!ready) {
          const missing = [];
          for (const name of phase.listeners) {
            if (!await probeRejectsInvalidFrame(listeners.ports[name], 1000, invalidMessageType)) missing.push(name);
          }
          throw new Mismatch(`Worker did not reject an invalid frame on inherited listeners: ${missing.join(', ')}\n${runtime.output}`);
        }
        messages.push('listener gate passed');
      } else if (phase.kind === 'transcript') {
        const limit = remainingEvents ?? phase.events;
        const message = await replayTranscript(runtime, phase, limit);
        if (remainingEvents !== undefined) {
          const transcript = JSON.parse(await readFile(join(baseline, phase.transcript), 'utf8'));
          remainingEvents = Math.max(0, remainingEvents - Math.min(remainingEvents, transcript.events.length));
        }
        messages.push(message);
      } else if (phase.kind === 'http') {
        const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
        messages.push(await compareHttpExchanges(caseItem.id, worker, phase.exchanges,
          exchangeContext(runtime), runtime));
      } else if (phase.kind === 'metrics') {
        const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
        messages.push(await compareMetrics(caseItem.id, worker, phase, exchangeContext(runtime), runtime));
      } else if (phase.kind === 'storage') {
        const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
        messages.push(await compareStorage(runtime, phase, worker));
      } else if (phase.kind === 'signal') {
        const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
        sendSignal(runtime, worker, phase.signal);
        messages.push(`${phase.signal} sent to ${worker.id}`);
      } else if (phase.kind === 'restart') {
        const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
        const entry = runtime.workers.get(worker.id);
        if (entry && !entry.exited) throw new Mismatch(`${caseItem.id}: worker ${worker.id} is still running before restart`);
        const marker = join(readyDir, `registered.${phase.id}.${worker.id}`);
        await rm(marker, { force: true });
        let transcriptStart = caseItem.phases.length;
        for (let index = phaseIndex + 1; index < caseItem.phases.length; index += 1) {
          if (caseItem.phases[index].kind === 'transcript') { transcriptStart = index; break; }
        }
        spawnWorker(runtime, worker, phase.id, transcriptStart);
        await waitForRegistration(runtime, worker, phase.id);
        messages.push(`${worker.id} restart registration observed`);
      } else if (phase.kind === 'failover') {
        const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
        const masterIds = caseItem.topology.masters.map(master => master.id);
        const current = ongoingMaster(runtime, worker, phase, masterIds);
        const target = phase.expectRegistration ?? masterIds.find(id => id !== current);
        if (!target || target === current) throw new SetupError('Oracle failover requires two distinct masters');
        runtime.disabledMasters.add(current);
        await writeControl(runtime, phase);
        const marker = join(readyDir, `registered.${phase.id}.${worker.id}`);
        await rm(marker, { force: true });
        const failoverDeadline = Date.now() + Number(options.timeout);
        let markerState = null;
        while (Date.now() < failoverDeadline) {
          const entry = runtime.workers.get(worker.id);
          if (entry?.exited) {
            throw new Mismatch(`Candidate ${worker.id} exited during master failover with code ${entry.exit.code}\n${runtime.output}`);
          }
          if (existsSync(marker)) {
            try {
              markerState = JSON.parse(await readFile(marker, 'utf8'));
              if (markerState.master === target) break;
            } catch { markerState = null; }
          }
          await delay(50);
        }
        if (markerState?.master !== target) {
          throw new Mismatch(`Candidate ${worker.id} did not re-register on ${target} after ${current} failover\n${runtime.output}`);
        }
        runtime.workerMaster.set(worker.id, target);
        messages.push(`${worker.id} re-registered on ${target} after ${current} failover`);
      } else if (phase.kind === 'wait-exit') {
        const worker = caseItem.topology.workers.find(candidate => candidate.id === phase.worker);
        const exit = await waitForExit(runtime, worker, Number(options.timeout));
        if (!exitMatches(phase, exit)) {
          throw new Mismatch(`${caseItem.id}: exit ${JSON.stringify(exit)} did not match ${JSON.stringify({
            exitCode: phase.exitCode, signal: phase.signal,
          })}`);
        }
        messages.push(`${worker.id} exit matched`);
      } else if (phase.kind === 'drain') {
        messages.push(await drainWorker(runtime, caseItem, phase, exchangeContext(runtime)));
      } else if (phase.kind === 'semantic') {
        messages.push(await runSemanticPhase(runtime, phase));
      }
      if (selection.through !== undefined && phase.id === selection.through) break;
    }
    return `${selection.id ?? caseItem.id}: ${messages.join('; ')}`;
  } finally {
    for (const entry of runtime.workers.values()) await stopProcessGroup(entry.child);
    await stopProcessGroup(helper);
    await rm(work, { recursive: true, force: true });
  }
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

async function differential(options) {
  const target = resolve(optionString(options.target, 'target'));
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const manifest = await loadManifest(baseline);
  const cases = implementCase(manifest, options.case);
  const messages = [];
  for (const item of cases) messages.push(await runCase(item, baseline, manifest, target, options));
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
  const message = await runCase(caseItem, baseline, manifest, target, options, {
    id, events: unit.events, through: unit.through,
  });
  console.log(message);
}

async function walkFiles(root, matcher) {
  const result = [];
  const stack = [root];
  while (stack.length) {
    const directory = stack.pop();
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { throw new SetupError(`Cannot read directory ${directory}: ${error.message}`); }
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
  let blockDepth = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (mode === 'code') {
      if (char === '/' && next === '/') { masked.push('  '); index += 2; mode = 'line'; continue; }
      if (char === '/' && next === '*') { masked.push('  '); index += 2; mode = 'block'; blockDepth = 1; continue; }
      const raw = /^(?:b|c)?r(#*)"/.exec(text.slice(index));
      if (raw && (index === 0 || !/[A-Za-z0-9_]/.test(text[index - 1]))) {
        const close = text.indexOf(`"${raw[1]}`, index + raw[0].length);
        const finish = close < 0 ? text.length : close + 1 + raw[1].length;
        for (let cursor = index; cursor < finish; cursor += 1) masked.push(text[cursor] === '\n' ? '\n' : ' ');
        index = finish;
        continue;
      }
      if (char === '"') { masked.push(' '); index += 1; mode = 'string'; continue; }
      if (char === "'") {
        const literal = /^'(?:\\.|[^'\\])'/.exec(text.slice(index));
        if (literal) {
          for (let cursor = 0; cursor < literal[0].length; cursor += 1) masked.push(' ');
          index += literal[0].length;
          continue;
        }
      }
      masked.push(char);
      index += 1;
    } else if (mode === 'line') {
      if (char === '\n') { masked.push('\n'); mode = 'code'; } else masked.push(' ');
      index += 1;
    } else if (mode === 'block') {
      if (char === '/' && next === '*') { masked.push('  '); index += 2; blockDepth += 1; }
      else if (char === '*' && next === '/') {
        masked.push('  '); index += 2; blockDepth -= 1;
        if (blockDepth === 0) mode = 'code';
      } else { masked.push(char === '\n' ? '\n' : ' '); index += 1; }
    } else if (mode === 'string') {
      if (char === '\\') { masked.push('  '); index += 2; }
      else if (char === '"') { masked.push(' '); index += 1; mode = 'code'; }
      else { masked.push(char === '\n' ? '\n' : ' '); index += 1; }
    }
  }
  return masked.join('');
}

function hasCrateUnsafeForbid(masked) {
  const pattern = /#!\s*\[\s*forbid\s*\(\s*unsafe_code\s*\)\s*\]/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    let depth = 0;
    for (let index = 0; index < match.index; index += 1) {
      if (masked[index] === '{') depth += 1;
      else if (masked[index] === '}') depth = Math.max(0, depth - 1);
    }
    if (depth === 0) return true;
  }
  return false;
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

function scanRustSource(text, masked = stripCommentsAndStrings(text)) {
  const findings = [];
  const push = (rule, offset, message) => findings.push({ rule, line: lineOf(text, offset), message });
  for (const match of masked.matchAll(/\b(?:todo|unimplemented)\s*!/g)) {
    push('stub', match.index, 'Placeholder implementation');
  }
  for (const match of text.matchAll(/panic\s*!\s*\(\s*"(?:[^"\\]|\\.)*(?:not implemented|unimplemented|todo|stub|placeholder)/gi)) {
    if (masked[match.index] === text[match.index]) push('stub', match.index, 'Placeholder implementation');
  }
  for (const match of masked.matchAll(/\bunsafe\b|\bextern\s+"(?!Rust\b)[^"]*"|\bextern\s+fn\b|\b(?:global_)?asm\s*!|\bmmap\b|\bsendfile\b|\bio_uring\b|#\s*!?\s*\[\s*link\b/g)) {
    push('ffi', match.index, 'Forbidden Rust unsafe or native linkage');
  }
  for (const match of masked.matchAll(/#\s*!?\s*\[\s*(?:cfg_attr\s*\([^\]]*?)?(?:allow|expect)\s*\(/g)) {
    push('lint-suppression', match.index, 'Lint or dead-code suppression');
  }
  return findings;
}

async function sourcePolicy() {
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
      scanned.push({ path, text, findings: scanRustSource(text) });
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
        if (parts[0] === 'patch' && parts.length >= 3) declared.set(last, section);
        else if (last !== 'dependencies' && last !== 'dev-dependencies' && last !== 'build-dependencies' && parts[0] !== 'patch') {
          declared.set(last, section);
        }
      }
      continue;
    }
    const assignment = /^\s*(?:"([^"]+)"|([A-Za-z0-9_.-]+))\s*=\s*(.*)$/.exec(line);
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
    if (parts[0] === 'patch' && parts.length >= 3) continue;
    const dependencyName = key.split('.')[0];
    if (dependencyName === 'package') continue;
    if (parts.length >= 2 && ['dependencies', 'dev-dependencies', 'build-dependencies'].includes(parts[parts.length - 2])) {
      continue;
    }
    const renamed = /(?:^|[{,\s])package\s*=\s*"([^"]+)"/.exec(value);
    if (renamed) declared.set(renamed[1], section);
    else declared.set(dependencyName, section);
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
    const masked = stripCommentsAndStrings(text);
    for (const finding of scanRustSource(text, masked)) {
      if (finding.rule === 'ffi') {
        findings.push({ path: relative(target, file), line: finding.line, message: finding.message });
      }
    }
    for (const name of prohibited) {
      if (!/^[a-z0-9_]+$/.test(name.replace(/-/g, '_'))) continue;
      const identifier = name.replace(/-/g, '_');
      const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])${identifier}\\s*::`);
      const match = pattern.exec(masked);
      if (match) findings.push({ path: relative(target, file), line: lineOf(text, match.index), message: `Prohibited native crate referenced: ${name}` });
      const externPattern = new RegExp(`\\bextern\\s+crate\\s+${identifier}\\b`);
      const externMatch = externPattern.exec(masked);
      if (externMatch) findings.push({ path: relative(target, file), line: lineOf(text, externMatch.index), message: `Prohibited native crate referenced: ${name}` });
    }
  }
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
      if (!hasCrateUnsafeForbid(stripCommentsAndStrings(text))) {
        findings.push({ path: relative(target, root), line: 1, message: 'Crate root must contain #![forbid(unsafe_code)]' });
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
  if (command === 'source-policy') { await sourcePolicy(); return; }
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
