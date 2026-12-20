#!/usr/bin/env node
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  sha256, normalizeTranscriptEvents, extractMasterTemplates,
  canonicalRestBody, selectPrometheusSamples, metricIdentity, parseRpcRequest, javaTransportType,
} from '../lib.mjs';

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
    if (key === '--skip-build') { result.skipBuild = true; continue; }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    result[key.slice(2)] = value;
    index += 1;
  }
  return result;
}

function requireOption(args, name) {
  if (!args[name]) throw new Error(`Missing --${name}`);
  return args[name];
}

const caseIds = {
  'reduce-none': 'worker-reduce-push-commit-fetch',
  'reduce-lz4': 'worker-reduce-push-commit-fetch-lz4',
  'reduce-zstd': 'worker-reduce-push-commit-fetch-zstd',
  'reduce-sort-fetch': 'worker-reduce-sort-range-fetch',
  'map-credit-fetch': 'worker-map-credit-stream-fetch',
  'reduce-memory-hdd': 'worker-memory-hdd-tiering',
  'replication-two-workers': 'worker-replication',
  'drain-graceful-exit': 'worker-drain',
  'crash-recovery': 'worker-crash-recovery',
  'ha-master-failover': 'worker-ha',
  'tls-transport': 'worker-tls-transport',
  'sasl-auth': 'worker-sasl-auth',
};

function caseId(scenario) {
  return caseIds[scenario] ?? `worker-${scenario}`;
}

function topologyListenerNames(topology) {
  const names = [];
  for (const master of topology.masters) for (const name of master.listeners) names.push(name);
  for (const worker of topology.workers) {
    for (const role of ['rpc', 'push', 'fetch', 'replicate', 'http']) names.push(worker.listeners[role]);
    if (worker.listeners.internal !== undefined) names.push(worker.listeners.internal);
  }
  return names;
}

function canonicalPorts(evidence) {
  const ports = {};
  for (const name of topologyListenerNames(evidence.topology)) {
    const values = [evidence.ports[name], evidence.ports[`${name}-actual`]];
    ports[name] = [...new Set(values.filter(Number.isInteger))];
  }
  return ports;
}

function canonicalStorages(evidence) {
  const storages = {};
  for (const worker of evidence.topology.workers) {
    const root = evidence.storageRoots?.[worker.id] ?? evidence.workerStorage;
    if (typeof root !== 'string' || root.length === 0) {
      throw new Error(`Missing JVM storage root for worker ${worker.id}`);
    }
    const paths = [root];
    let resolved = root;
    try { resolved = realpathSync(root); } catch { resolved = root; }
    if (resolved !== root) paths.push(resolved);
    storages[worker.id] = paths;
  }
  return storages;
}

function workerPortPairs(evidence) {
  return evidence.topology.workers.map(worker => ({
    baseline: {
      rpc: evidence.ports[worker.listeners.rpc],
      push: evidence.ports[worker.listeners.push],
      fetch: evidence.ports[worker.listeners.fetch],
      replicate: evidence.ports[worker.listeners.replicate],
    },
  }));
}

function portPlaceholders(ports) {
  const replacements = [];
  for (const [name, values] of Object.entries(ports)) {
    for (const value of values) replacements.push([String(value), `{{${name}}}`]);
  }
  replacements.sort((left, right) => right[0].length - left[0].length);
  return replacements;
}

function normalizeProperties(evidence, ports, storages) {
  const replacements = portPlaceholders(ports);
  const recoveryRoots = evidence.recoveryRoots ?? {};
  const tlsFixtures = evidence.tlsFixtures ?? {};
  const result = {};
  for (const key of Object.keys(evidence.properties ?? {}).sort()) {
    let value = String(evidence.properties[key]);
    for (const [name, path] of Object.entries(tlsFixtures)) {
      value = value.split(path).join(`{{tls:${name}}}`);
    }
    let ownWorker = null;
    const workerMatch = /^worker:([^:]+):(.+)$/.exec(key);
    if (workerMatch) {
      ownWorker = workerMatch[1];
      if (recoveryRoots[ownWorker]) {
        value = value.split(recoveryRoots[ownWorker]).join('{{recovery}}');
      }
    }
    for (const [workerId, candidates] of Object.entries(storages)) {
      const placeholder = workerId === ownWorker ? '{{storage}}' : `{{storage:${workerId}}}`;
      const ordered = [...candidates].sort((left, right) => right.length - left.length);
      for (const candidate of ordered) value = value.split(candidate).join(placeholder);
    }
    for (const [port, placeholder] of replacements) {
      value = value.replace(new RegExp(`(?<!\\d)${port}(?!\\d)`, 'g'), placeholder);
    }
    result[key] = value;
  }
  return result;
}

function workerProperties(normalizedProperties, workerId) {
  const result = {};
  for (const [key, value] of Object.entries(normalizedProperties)) {
    const match = /^worker:([^:]+):(.+)$/.exec(key);
    if (match && match[1] === workerId) result[match[2]] = value;
  }
  return result;
}

function recordSummary(records) {
  const map = new Map();
  for (const record of records) {
    const key = `${record.length}:${record.sha256}`;
    if (!map.has(key)) map.set(key, { sha256: record.sha256, length: record.length, count: 0 });
    map.get(key).count += 1;
  }
  return [...map.values()];
}

function recordOrder(output, records) {
  const order = [];
  const used = new Set();
  let position = 0;
  while (position < output.length) {
    let matched = -1;
    for (let pass = 0; pass < 2 && matched < 0; pass += 1) {
      for (let index = 0; index < records.length; index += 1) {
        if (pass === 0 && used.has(index)) continue;
        const bytes = Buffer.from(records[index].base64, 'base64');
        if (position + bytes.length <= output.length && output.subarray(position, position + bytes.length).equals(bytes)) {
          matched = index;
          position += bytes.length;
          used.add(index);
          break;
        }
      }
    }
    if (matched < 0) return null;
    order.push(matched);
  }
  return order;
}

function workerEvents(evidence, masterIds) {
  return evidence.transcript.filter(event => !masterIds.includes(event.endpoint)).map(event => ({
    endpoint: event.endpoint, connection: event.connection, direction: event.direction,
    type: event.type, bytes: event.bytes,
  }));
}

function canonicalRest(evidence, ports, storages) {
  if (!Array.isArray(evidence.rest)) throw new Error(`JVM evidence has no REST exchanges for ${evidence.scenario}`);
  if (evidence.scenario === 'rest-metrics' && evidence.rest.length === 0) {
    throw new Error('JVM REST/metrics scenario recorded no REST exchanges');
  }
  return evidence.rest.map(item => ({
    id: item.id,
    method: item.method,
    path: item.path,
    status: item.status,
    contentType: String(item.contentType ?? '').split(';')[0].trim().toLowerCase(),
    body: canonicalRestBody(String(item.body ?? ''), { ports, storages }),
  }));
}

function canonicalExchanges(exchanges, ports, storages) {
  if (!Array.isArray(exchanges)) throw new Error('JVM evidence has no REST exchanges');
  return exchanges.map(item => ({
    ...item,
    contentType: String(item.contentType ?? '').split(';')[0].trim().toLowerCase(),
    body: canonicalRestBody(String(item.body ?? ''), { ports, storages }),
  }));
}

function canonicalDrain(evidence, ports, storages) {
  if (!evidence.drain) throw new Error(`JVM evidence has no drain barrier for ${evidence.scenario}`);
  return {
    before: canonicalExchanges(evidence.drain.before, ports, storages),
    request: canonicalExchanges([evidence.drain.request], ports, storages)[0],
    status: canonicalExchanges([evidence.drain.status], ports, storages)[0],
    exitCode: evidence.drain.exitCode,
  };
}

const selectedMetricNames = [
  'metrics_ActiveChunkStreamCount_Value',
  'metrics_ActiveSlotsCount_Value',
  'metrics_CommitFilesFailCount_Count',
  'metrics_EvictedDfsFileCount_Value',
  'metrics_EvictedFileCount_Value',
  'metrics_EvictedLocalFileCount_Value',
  'metrics_FetchLocalChunkFailCount_Count',
  'metrics_FetchLocalChunkSuccessCount_Count',
  'metrics_FetchMemoryChunkFailCount_Count',
  'metrics_FetchMemoryChunkSuccessCount_Count',
  'metrics_LocalFlushCount_Count',
  'metrics_LocalFlushSize_Count',
  'metrics_MemoryFileStorageSize_Value',
  'metrics_MemoryStorageFileCount_Value',
  'metrics_OpenStreamFailCount_Count',
  'metrics_OpenStreamSuccessCount_Count',
  'metrics_SlotsAllocated_Count',
  'metrics_WriteDataFailCount_Count',
  'metrics_WriteDataSuccessCount_Count',
];

function canonicalMetrics(evidence, ports, storages) {
  const samples = selectPrometheusSamples(String(evidence.prometheus ?? ''), selectedMetricNames)
    .filter(sample => typeof sample.value === 'number');
  if (evidence.scenario === 'rest-metrics') {
    for (const name of selectedMetricNames) {
      if (!samples.some(sample => sample.name === name)) {
        throw new Error(`JVM metrics scrape is missing selected metric ${name}`);
      }
    }
  }
  const normalized = samples.map(sample => ({
    name: sample.name,
    labels: canonicalRestBody(sample.labels, { ports, storages }),
    value: sample.value,
  }));
  normalized.sort((left, right) => metricIdentity(left).localeCompare(metricIdentity(right)));
  return normalized;
}

function storageEntries(evidence, workerId) {
  const byWorker = evidence.storageByWorker;
  if (byWorker && byWorker[workerId] !== undefined) return byWorker[workerId];
  if (evidence.topology.workers.length === 1 && evidence.storage !== undefined) return evidence.storage;
  throw new Error(`Missing storage snapshot for worker ${workerId}`);
}

function handshakeSessions(evidence, topology, masterIds) {
  const events = evidence.transcript.filter(event => masterIds.includes(event.endpoint));
  const byConnection = new Map();
  const firstIndex = new Map();
  events.forEach((event, index) => {
    if (!byConnection.has(event.connection)) {
      byConnection.set(event.connection, []);
      firstIndex.set(event.connection, index);
    }
    byConnection.get(event.connection).push(event);
  });
  const workerRpcActual = {};
  for (const worker of topology.workers) {
    workerRpcActual[evidence.ports[`${worker.listeners.rpc}-actual`]] = worker.id;
  }
  const candidates = [];
  for (const connection of [...byConnection.keys()].sort()) {
    const connectionEvents = byConnection.get(connection);
    let workerId = null;
    let hasRegistration = false;
    for (const event of connectionEvents) {
      if (event.direction !== 'c2s' || event.type !== 3) continue;
      try {
        const parsed = parseRpcRequest(Buffer.from(event.bytes, 'base64'));
        if (parsed.senderPort !== null && workerRpcActual[parsed.senderPort] !== undefined) {
          workerId = workerRpcActual[parsed.senderPort];
        }
        if (parsed.endpoint === 'MasterEndpoint' && javaTransportType(parsed.content) === 1) {
          hasRegistration = true;
        }
      } catch (error) {
        throw new Error(`Cannot parse master handshake event for connection ${connection}: ${error.message}`);
      }
    }
    if (workerId === null && topology.workers.length === 1) workerId = topology.workers[0].id;
    if (workerId === null) throw new Error(`Cannot attribute master handshake connection ${connection} to a worker`);
    candidates.push({ workerId, connection, connectionEvents, hasRegistration, index: firstIndex.get(connection) });
  }
  const sessions = {};
  for (const worker of topology.workers) {
    const forWorker = candidates.filter(candidate => candidate.workerId === worker.id);
    if (forWorker.length === 0) throw new Error(`No master handshake connection for worker ${worker.id}`);
    const withRegistration = forWorker.filter(candidate => candidate.hasRegistration);
    const pool = withRegistration.length > 0 ? withRegistration : forWorker;
    pool.sort((left, right) => left.index - right.index || left.connection.localeCompare(right.connection));
    sessions[worker.id] = pool[0].connectionEvents.map(event => ({
      endpoint: event.endpoint, connection: event.connection, direction: event.direction,
      type: event.type, bytes: event.bytes,
    }));
  }
  return sessions;
}

function topologyForManifest(evidence, normalizedProperties) {
  return {
    masters: evidence.topology.masters.map(master => ({ id: master.id, listeners: [...master.listeners] })),
    workers: evidence.topology.workers.map(worker => ({
      id: worker.id,
      listeners: { ...worker.listeners },
      storage: worker.storage,
      properties: workerProperties(normalizedProperties, worker.id),
    })),
  };
}

function findPrimaryWorker(evidence) {
  const pushByEndpoint = new Map();
  for (const worker of evidence.topology.workers) pushByEndpoint.set(worker.listeners.push, worker.id);
  for (const event of evidence.transcript) {
    if (event.direction !== 'c2s' || event.type !== 11) continue;
    const workerId = pushByEndpoint.get(event.endpoint);
    if (workerId !== undefined) return workerId;
  }
  return evidence.topology.workers.length === 1 ? evidence.topology.workers[0].id : null;
}

function relabelWorkerEvidence(evidence, primary) {
  const workerIds = evidence.topology.workers.map(worker => worker.id);
  if (workerIds.length === 1) return evidence;
  if (workerIds.length !== 2) throw new Error(`Cannot relabel ${workerIds.length} workers for scenario ${evidence.scenario}`);
  if (primary === null) throw new Error(`Cannot determine the primary worker for scenario ${evidence.scenario}`);
  const replica = workerIds.find(id => id !== primary);
  const mapping = { [primary]: workerIds[0], [replica]: workerIds[1] };
  const clone = structuredClone(evidence);
  const renameEndpoint = name => {
    for (const oldId of Object.keys(mapping)) {
      if (name === oldId || name.startsWith(`${oldId}-`)) {
        return mapping[oldId] + name.slice(oldId.length);
      }
    }
    return name;
  };
  const oldPorts = evidence.ports;
  const newPorts = {};
  for (const [name, value] of Object.entries(oldPorts)) {
    const canonicalName = renameEndpoint(name);
    newPorts[canonicalName] = value;
  }
  clone.ports = newPorts;
  clone.topology.workers = workerIds.map(oldId => {
    const newId = mapping[oldId];
    const worker = evidence.topology.workers.find(item => item.id === oldId);
    const listeners = {};
    for (const [role, name] of Object.entries(worker.listeners)) listeners[role] = renameEndpoint(name);
    return { id: newId, listeners, storage: newId };
  }).sort((left, right) => left.id.localeCompare(right.id));
  const newProperties = {};
  for (const [key, value] of Object.entries(evidence.properties ?? {})) {
    let nextKey = key;
    for (const [oldId, newId] of Object.entries(mapping)) {
      if (key.startsWith(`worker:${oldId}:`)) nextKey = `worker:${newId}:${key.slice(`worker:${oldId}:`.length)}`;
    }
    newProperties[nextKey] = value;
  }
  clone.properties = newProperties;
  const remapWorkerMap = map => {
    const result = {};
    for (const [oldId, value] of Object.entries(map ?? {})) result[mapping[oldId] ?? oldId] = value;
    return result;
  };
  if (evidence.storageByWorker) clone.storageByWorker = remapWorkerMap(evidence.storageByWorker);
  if (evidence.storageRoots) clone.storageRoots = remapWorkerMap(evidence.storageRoots);
  clone.storageExportWorkers = {};
  for (const [oldId, newId] of Object.entries(mapping)) clone.storageExportWorkers[newId] = oldId;
  clone.transcript = evidence.transcript.map(event => ({
    ...event,
    endpoint: renameEndpoint(event.endpoint),
    connection: renameEndpoint(event.connection),
  }));
  return clone;
}

function canonicalTranscriptOrder(normalizedA, normalizedB, scenario) {
  const signature = event => `${event.connection}\u0000${event.direction}\u0000${event.type}\u0000${event.bytes}`;
  const counts = events => {
    const map = new Map();
    for (const event of events) {
      const key = signature(event);
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  };
  if (normalizedA.length !== normalizedB.length) {
    throw new Error(`Normalized JVM transcript length differs for ${scenario}`);
  }
  const countsA = counts(normalizedA);
  const countsB = counts(normalizedB);
  for (const [key, value] of countsA) {
    if (countsB.get(key) !== value) throw new Error(`Normalized JVM transcript event differs for ${scenario}`);
  }
  const connections = [...new Set(normalizedA.map(event => event.connection))].sort();
  const sequences = new Map();
  for (const connection of connections) {
    const indicesA = normalizedA.map((event, index) => ({ event, index }))
      .filter(item => item.event.connection === connection);
    const signaturesA = indicesA.map(item => signature(item.event));
    const signaturesB = normalizedB.filter(event => event.connection === connection).map(signature);
    let canonicalIndices;
    if (JSON.stringify(signaturesA) === JSON.stringify(signaturesB)) {
      canonicalIndices = indicesA.map(item => item.index);
    } else {
      const hasDataFrames = indicesA.some(item => item.event.type !== 3 && item.event.type !== 4);
      if (hasDataFrames) {
        throw new Error(`Cannot deterministically reorder data-bearing connection ${connection} for ${scenario}`);
      }
      const direction = which => indicesA.filter(item => item.event.direction === which)
        .sort((left, right) => {
          if (left.event.type !== right.event.type) return left.event.type - right.event.type;
          const leftText = signature(left.event);
          const rightText = signature(right.event);
          return leftText < rightText ? -1 : leftText > rightText ? 1 : left.index - right.index;
        }).map(item => item.index);
      const c2s = direction('c2s');
      const s2c = direction('s2c');
      canonicalIndices = [...c2s, ...s2c];
    }
    sequences.set(connection, canonicalIndices);
  }
  const positionsInB = new Map();
  normalizedB.forEach((event, index) => {
    const key = signature(event);
    if (!positionsInB.has(key)) positionsInB.set(key, []);
    positionsInB.get(key).push(index);
  });
  const cursorsB = new Map([...positionsInB.keys()].map(key => [key, 0]));
  const items = [];
  for (const connection of connections) {
    const sequence = sequences.get(connection);
    sequence.forEach((indexA, canonicalIndex) => {
      const event = normalizedA[indexA];
      const key = signature(event);
      const cursor = cursorsB.get(key);
      const positions = positionsInB.get(key);
      const indexB = positions[cursor];
      cursorsB.set(key, cursor + 1);
      items.push({ indexA, connection, canonicalIndex, position: Math.min(indexA, indexB) });
    });
  }
  const perConnection = new Map(connections.map(connection => [connection, []]));
  for (const item of items) perConnection.get(item.connection).push(item);
  const cursors = new Map(connections.map(connection => [connection, 0]));
  const order = [];
  for (let emitted = 0; emitted < normalizedA.length; emitted += 1) {
    let chosen = null;
    for (const connection of connections) {
      const list = perConnection.get(connection);
      const cursor = cursors.get(connection);
      if (cursor >= list.length) continue;
      const candidate = list[cursor];
      if (chosen === null || candidate.position < chosen.position ||
          (candidate.position === chosen.position && connection < chosen.connection)) {
        chosen = { ...candidate, connection };
      }
    }
    if (chosen === null) throw new Error(`Cannot order normalized JVM transcript for ${scenario}`);
    cursors.set(chosen.connection, cursors.get(chosen.connection) + 1);
    order.push(chosen.indexA);
  }
  return order;
}

function mergeTemplateEntry(target, key, entry, context) {
  if (typeof entry === 'string') {
    if (target[key] === undefined) target[key] = entry;
    else if (target[key] !== entry) throw new Error(`JVM master template conflict for ${key} (${context})`);
    return;
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`Unsupported JVM master template entry for ${key} (${context})`);
  }
  if (target[key] !== undefined && (typeof target[key] !== 'object' || target[key] === null || Array.isArray(target[key]))) {
    throw new Error(`JVM master template conflict for ${key} (${context})`);
  }
  if (target[key] === undefined) target[key] = {};
  for (const [state, frame] of Object.entries(entry)) {
    if (target[key][state] === undefined) target[key][state] = frame;
    else if (target[key][state] !== frame) {
      throw new Error(`JVM master template state conflict for ${key}.${state} (${context})`);
    }
  }
}

function symmetrizeTemplates(templates, masterIds) {
  const union = {};
  for (const masterId of masterIds) {
    const entries = templates[masterId] ?? {};
    for (const [key, entry] of Object.entries(entries)) mergeTemplateEntry(union, key, entry, masterId);
  }
  const result = {};
  for (const masterId of masterIds) result[masterId] = JSON.parse(JSON.stringify(union));
  return result;
}

async function readScenario(capture, stage) {
  const runA = resolve(capture.runA);
  const runB = resolve(capture.runB);
  let evidenceA = JSON.parse(await readFile(join(runA, 'evidence.json'), 'utf8'));
  let evidenceB = JSON.parse(await readFile(join(runB, 'evidence.json'), 'utf8'));
  const scenario = capture.scenario ?? evidenceA.scenario ?? 'reduce-none';
  if (evidenceA.scenario !== scenario || evidenceB.scenario !== scenario) {
    throw new Error(`Scenario mismatch for ${scenario}`);
  }
  if (!Array.isArray(evidenceA.transcript) || !Array.isArray(evidenceB.transcript)) {
    throw new Error(`JVM transcript evidence is missing for ${scenario}`);
  }
  if (!evidenceA.topology || !evidenceB.topology) throw new Error(`JVM evidence has no topology for ${scenario}`);
  if (JSON.stringify(evidenceA.topology) !== JSON.stringify(evidenceB.topology)) {
    throw new Error(`JVM topology is not deterministic for ${scenario}`);
  }
  evidenceA = relabelWorkerEvidence(evidenceA, findPrimaryWorker(evidenceA));
  evidenceB = relabelWorkerEvidence(evidenceB, findPrimaryWorker(evidenceB));
  for (const field of ['compressionCodec', 'partitionType', 'numMappers']) {
    if (evidenceA[field] !== evidenceB[field]) throw new Error(`Scenario metadata mismatch for ${scenario}`);
  }
  const topology = evidenceA.topology;
  const masterIds = topology.masters.map(master => master.id);
  const portsA = canonicalPorts(evidenceA);
  const portsB = canonicalPorts(evidenceB);
  const storagesA = canonicalStorages(evidenceA);
  const storagesB = canonicalStorages(evidenceB);
  const pairsA = workerPortPairs(evidenceA);
  const pairsB = workerPortPairs(evidenceB);

  const outputA = await readFile(join(runA, 'output.bin'));
  const outputB = await readFile(join(runB, 'output.bin'));
  if (!outputA.equals(outputB) || sha256(outputA) !== evidenceA.outputSha256 || sha256(outputB) !== evidenceB.outputSha256) {
    throw new Error(`JVM control outputs are not deterministic for ${scenario}`);
  }
  const normalizedA = normalizeTranscriptEvents(evidenceA.transcript, {
    appId: evidenceA.appId, portPairs: pairsA, masterIds,
  });
  const normalizedB = normalizeTranscriptEvents(evidenceB.transcript, {
    appId: evidenceB.appId, portPairs: pairsB, masterIds,
  });
  const transcriptOrder = canonicalTranscriptOrder(normalizedA, normalizedB, scenario);
  let templatesA = extractMasterTemplates(evidenceA.transcript, masterIds);
  let templatesB = extractMasterTemplates(evidenceB.transcript, masterIds);
  if (scenario === 'ha-master-failover') {
    templatesA = symmetrizeTemplates(templatesA, masterIds);
    templatesB = symmetrizeTemplates(templatesB, masterIds);
  }
  if (JSON.stringify(templatesA) !== JSON.stringify(templatesB)) {
    throw new Error(`JVM master response templates are not deterministic for ${scenario}`);
  }
  const restA = canonicalRest(evidenceA, portsA, storagesA);
  const restB = canonicalRest(evidenceB, portsB, storagesB);
  if (JSON.stringify(restA) !== JSON.stringify(restB)) {
    throw new Error(`JVM REST exchanges are not deterministic for ${scenario}`);
  }
  const metricsA = canonicalMetrics(evidenceA, portsA, storagesA);
  const metricsB = canonicalMetrics(evidenceB, portsB, storagesB);
  if (JSON.stringify(metricsA) !== JSON.stringify(metricsB)) {
    throw new Error(`JVM selected metrics are not deterministic for ${scenario}`);
  }
  let drainA = null;
  let drainB = null;
  if (scenario === 'drain-graceful-exit') {
    drainA = canonicalDrain(evidenceA, portsA, storagesA);
    drainB = canonicalDrain(evidenceB, portsB, storagesB);
    if (JSON.stringify(drainA) !== JSON.stringify(drainB)) {
      throw new Error(`JVM drain barrier is not deterministic for ${scenario}`);
    }
  }
  let recoveryRestA = null;
  let recoveryRestB = null;
  if (scenario === 'crash-recovery') {
    if (!Number.isInteger(evidenceA.transcriptBoundary) || !Number.isInteger(evidenceB.transcriptBoundary)) {
      throw new Error(`JVM recovery transcript boundary is missing for ${scenario}`);
    }
    if (!Array.isArray(evidenceA.recoveryRest) || evidenceA.recoveryRest.length === 0) {
      throw new Error(`JVM recovery REST evidence is missing for ${scenario}`);
    }
    for (const field of ['transcriptBoundary', 'firstOutputSha256', 'rejections']) {
      if (JSON.stringify(evidenceA[field]) !== JSON.stringify(evidenceB[field])) {
        throw new Error(`JVM recovery ${field} is not deterministic for ${scenario}`);
      }
    }
    if (JSON.stringify(evidenceA.preCrashStorageByWorker) !== JSON.stringify(evidenceB.preCrashStorageByWorker)) {
      throw new Error(`JVM pre-crash storage is not deterministic for ${scenario}`);
    }
    recoveryRestA = canonicalExchanges(evidenceA.recoveryRest, portsA, storagesA);
    recoveryRestB = canonicalExchanges(evidenceB.recoveryRest, portsB, storagesB);
    if (JSON.stringify(recoveryRestA) !== JSON.stringify(recoveryRestB)) {
      throw new Error(`JVM recovery REST exchanges are not deterministic for ${scenario}`);
    }
  }
  if (scenario === 'tls-transport') {
    if (!evidenceA.tls || !evidenceB.tls ||
        JSON.stringify(evidenceA.tls) !== JSON.stringify(evidenceB.tls)) {
      throw new Error(`JVM TLS identity evidence is missing or not deterministic for ${scenario}`);
    }
  }
  if (scenario === 'sasl-auth') {
    if (!evidenceA.sasl || !evidenceB.sasl ||
        JSON.stringify(evidenceA.sasl) !== JSON.stringify(evidenceB.sasl)) {
      throw new Error(`JVM SASL identity evidence is missing or not deterministic for ${scenario}`);
    }
  }
  let haRestA = null;
  let haRestB = null;
  if (scenario === 'ha-master-failover') {
    if (!Number.isInteger(evidenceA.transcriptBoundary) || !Number.isInteger(evidenceB.transcriptBoundary)) {
      throw new Error(`JVM HA transcript boundary is missing for ${scenario}`);
    }
    if (!Array.isArray(evidenceA.haRest) || evidenceA.haRest.length === 0) {
      throw new Error(`JVM HA REST evidence is missing for ${scenario}`);
    }
    if (evidenceA.transcriptBoundary !== evidenceB.transcriptBoundary) {
      throw new Error(`JVM HA transcript boundary is not deterministic for ${scenario}`);
    }
    haRestA = canonicalExchanges(evidenceA.haRest, portsA, storagesA);
    haRestB = canonicalExchanges(evidenceB.haRest, portsB, storagesB);
    if (JSON.stringify(haRestA) !== JSON.stringify(haRestB)) {
      throw new Error(`JVM HA REST exchanges are not deterministic for ${scenario}`);
    }
  }
  for (const field of ['outputLength', 'outputSha256', 'statuses', 'pushResults', 'inputRecords',
    'evictedFileCount', 'evictedLocalFileCount']) {
    if (JSON.stringify(evidenceA[field]) !== JSON.stringify(evidenceB[field])) {
      throw new Error(`JVM control ${field} is not deterministic for ${scenario}`);
    }
  }
  for (const worker of topology.workers) {
    if (JSON.stringify(storageEntries(evidenceA, worker.id)) !==
        JSON.stringify(storageEntries(evidenceB, worker.id))) {
      throw new Error(`JVM storage for ${worker.id} is not deterministic for ${scenario}`);
    }
  }
  const propertiesA = normalizeProperties(evidenceA, portsA, storagesA);
  const propertiesB = normalizeProperties(evidenceB, portsB, storagesB);
  if (JSON.stringify(propertiesA) !== JSON.stringify(propertiesB)) {
    const keys = new Set([...Object.keys(propertiesA), ...Object.keys(propertiesB)]);
    const differing = [...keys].filter(key => propertiesA[key] !== propertiesB[key]).slice(0, 5)
      .map(key => `${key}=${JSON.stringify(propertiesA[key])}/${JSON.stringify(propertiesB[key])}`);
    throw new Error(`Normalized JVM configuration is not deterministic for ${scenario}: ${differing.join('; ')}`);
  }
  const handshakeA = handshakeSessions(evidenceA, topology, masterIds);
  const handshakeB = handshakeSessions(evidenceB, topology, masterIds);
  const handshakeShape = sessions => Object.fromEntries(Object.entries(sessions).map(([workerId, events]) => [
    workerId, events.map(event => [event.endpoint, event.direction, event.type, event.bytes.length]),
  ]));
  if (JSON.stringify(handshakeShape(handshakeA)) !== JSON.stringify(handshakeShape(handshakeB))) {
    throw new Error(`JVM master handshake sequence is not deterministic for ${scenario}`);
  }
  if (scenario === 'rest-metrics') {
    return {
      scenario, id: 'worker-rest-metrics', support: true, caseValue: null,
      templates: templatesA, rest: restA, metrics: metricsA, evidence: evidenceA,
      normalizedProperties: propertiesA, handshake: handshakeA,
    };
  }
  const id = caseId(scenario);
  const directory = join(stage, 'cases', id);
  await mkdir(directory, { recursive: true });
  const records = evidenceA.inputRecords.map(item => ({
    sha256: item.sha256, length: item.length, base64: item.base64,
  }));
  const allWorkerEvents = workerEvents(evidenceA, masterIds);
  const transcript = transcriptOrder.map(index => allWorkerEvents[index]);
  let fetchedFile = null;
  for (const event of transcript) {
    if (event.direction !== 's2c') continue;
    const bytes = Buffer.from(event.bytes, 'base64');
    if (event.type === 1) {
      const body = bytes.subarray(29);
      fetchedFile = { sha256: sha256(body), length: body.length };
    }
  }
  if (fetchedFile === null && scenario === 'map-credit-fetch') {
    fetchedFile = { sha256: evidenceA.outputSha256, length: evidenceA.outputLength, creditStream: true };
  }
  const order = recordOrder(outputA, records);
  const sameAsInput = order !== null && order.every((index, position) => index === position);
  if (sameAsInput && !Buffer.concat(records.map(item => Buffer.from(item.base64, 'base64'))).equals(outputA)) {
    throw new Error(`JVM output does not equal the pushed records for ${scenario}`);
  }
  const phases = [{ id: 'start', kind: 'start' }];
  if (scenario === 'tls-transport') {
    await writeFile(join(directory, 'transcript.json'), JSON.stringify({ events: transcript }, null, 2) + '\n');
    await writeFile(join(directory, 'semantic.json'), JSON.stringify({
      driver: 'tls-transport',
      transcript: `cases/${id}/transcript.json`,
      input: `cases/${id}/input.json`,
      tls: evidenceA.tls,
      outputSha256: evidenceA.outputSha256,
      outputLength: evidenceA.outputLength,
      recordOrderIndexes: order,
      records: recordSummary(records),
      statuses: evidenceA.statuses,
      fetchedFile,
    }, null, 2) + '\n');
    phases.push({
      id: 'semantic-tls', kind: 'semantic', driver: 'tls-transport',
      evidence: `cases/${id}/semantic.json`, transcript: `cases/${id}/transcript.json`,
    });
  } else if (scenario === 'sasl-auth') {
    await writeFile(join(directory, 'semantic.json'), JSON.stringify({
      driver: 'sasl-digest-md5',
      mechanism: evidenceA.sasl.mechanism,
      appId: evidenceA.sasl.appId,
      secret: evidenceA.sasl.secret,
      accepted: evidenceA.sasl.accepted,
      rejected: evidenceA.sasl.rejected,
      statuses: evidenceA.statuses,
    }, null, 2) + '\n');
    phases.push({
      id: 'semantic-sasl', kind: 'semantic', driver: 'sasl-digest-md5',
      evidence: `cases/${id}/semantic.json`,
    });
  } else if (scenario === 'crash-recovery') {
    const boundary = evidenceA.transcriptBoundary;
    const firstEvents = transcriptOrder.filter(index => index < boundary).map(index => allWorkerEvents[index]);
    const recoveredEvents = transcriptOrder.filter(index => index >= boundary).map(index => allWorkerEvents[index]);
    await writeFile(join(directory, 'transcript-crash1.json'),
      JSON.stringify({ events: firstEvents }, null, 2) + '\n');
    await writeFile(join(directory, 'transcript-crash2.json'),
      JSON.stringify({ events: recoveredEvents }, null, 2) + '\n');
    phases.push({ id: 'transcript-crash1', kind: 'transcript', transcript: `cases/${id}/transcript-crash1.json` });
    const preStorageFiles = [];
    for (const entry of evidenceA.preCrashStorageByWorker[topology.workers[0].id]) {
      const relativePath = entry.path;
      const sourcePath = join(runA, 'storage-pre', topology.workers[0].id, ...relativePath.split('/'));
      const data = await readFile(sourcePath);
      if (data.length !== entry.size || sha256(data) !== entry.sha256) {
        throw new Error(`JVM pre-crash storage file changed for ${scenario}: ${relativePath}`);
      }
      const target = join(directory, 'storage-pre', topology.workers[0].id, ...relativePath.split('/'));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
      preStorageFiles.push({ ...entry, file: `cases/${id}/storage-pre/${topology.workers[0].id}/${relativePath}` });
    }
    phases.push({
      id: 'storage-pre-crash', kind: 'storage', worker: topology.workers[0].id, files: preStorageFiles,
    });
    phases.push({ id: 'crash', kind: 'signal', worker: topology.workers[0].id, signal: 'SIGKILL' });
    phases.push({ id: 'wait-crash', kind: 'wait-exit', worker: topology.workers[0].id, signal: 'SIGKILL' });
    phases.push({ id: 'restart', kind: 'restart', worker: topology.workers[0].id });
    phases.push({ id: 'transcript-recovered', kind: 'transcript', transcript: `cases/${id}/transcript-crash2.json` });
    phases.push({
      id: 'recovery-http', kind: 'http', worker: topology.workers[0].id, exchanges: recoveryRestA,
    });
  } else if (scenario === 'ha-master-failover') {
    const boundary = evidenceA.transcriptBoundary;
    const firstEvents = transcriptOrder.filter(index => index < boundary).map(index => allWorkerEvents[index]);
    const recoveredEvents = transcriptOrder.filter(index => index >= boundary).map(index => allWorkerEvents[index]);
    await writeFile(join(directory, 'transcript-ha1.json'),
      JSON.stringify({ events: firstEvents }, null, 2) + '\n');
    await writeFile(join(directory, 'transcript-ha2.json'),
      JSON.stringify({ events: recoveredEvents }, null, 2) + '\n');
    phases.push({ id: 'transcript-ha1', kind: 'transcript', transcript: `cases/${id}/transcript-ha1.json` });
    phases.push({ id: 'failover', kind: 'failover', worker: topology.workers[0].id });
    phases.push({ id: 'transcript-ha2', kind: 'transcript', transcript: `cases/${id}/transcript-ha2.json` });
    phases.push({
      id: 'ha-http', kind: 'http', worker: topology.workers[0].id, exchanges: haRestA,
    });
  } else {
    await writeFile(join(directory, 'transcript.json'), JSON.stringify({ events: transcript }, null, 2) + '\n');
    phases.push({ id: 'transcript', kind: 'transcript', transcript: `cases/${id}/transcript.json` });
  }
  if (scenario === 'drain-graceful-exit') {
    phases.push({
      id: 'before-drain', kind: 'http', worker: topology.workers[0].id, exchanges: drainA.before,
    });
    phases.push({
      id: 'drain', kind: 'drain', worker: topology.workers[0].id,
      request: drainA.request, status: drainA.status, exit: { exitCode: drainA.exitCode },
    });
  }
  if (scenario === 'reduce-memory-hdd') {
    phases.push({ id: 'http', kind: 'http', worker: topology.workers[0].id, exchanges: restA });
    phases.push({
      id: 'metrics', kind: 'metrics', worker: topology.workers[0].id,
      path: '/metrics/prometheus', status: evidenceA.prometheusStatus, selected: metricsA,
    });
  }
  for (const worker of topology.workers) {
    const storage = [];
    const storageFiles = [];
    for (const entry of storageEntries(evidenceA, worker.id)) {
      const relativePath = entry.path;
      const exportWorker = evidenceA.storageExportWorkers?.[worker.id] ?? worker.id;
      const sourcePath = join(runA, 'storage', exportWorker, ...relativePath.split('/'));
      const data = await readFile(sourcePath);
      if (data.length !== entry.size || sha256(data) !== entry.sha256) {
        throw new Error(`JVM storage file changed for ${scenario}: ${worker.id}/${relativePath}`);
      }
      const target = join(directory, 'storage', worker.id, ...relativePath.split('/'));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
      storage.push(entry);
      storageFiles.push({ ...entry, file: `cases/${id}/storage/${worker.id}/${relativePath}` });
    }
    phases.push({ id: `storage-${worker.id}`, kind: 'storage', worker: worker.id, files: storageFiles });
  }
  await writeFile(join(directory, 'input.json'), JSON.stringify({
    appId: evidenceA.appId,
    scenario,
    records,
    statuses: evidenceA.statuses,
    pushResults: evidenceA.pushResults,
    creditFetch: evidenceA.creditFetch ?? null,
  }, null, 2) + '\n');
  await writeFile(join(directory, 'output.bin'), outputA);
  const caseValue = {
    id,
    kind: 'phased',
    topology: topologyForManifest(evidenceA, propertiesA),
    ports: Object.fromEntries(topologyListenerNames(topology).map(name => [name, evidenceA.ports[name]])),
    appId: evidenceA.appId,
    shuffleId: evidenceA.shuffleId,
    mapId: evidenceA.mapId,
    attemptId: evidenceA.attemptId,
    partitionId: evidenceA.partitionId,
    compressionCodec: evidenceA.compressionCodec,
    partitionType: evidenceA.partitionType,
    records: recordSummary(records),
    recordOrder: order === null ? null : order.map(index => records[index].sha256),
    recordOrderIndexes: order,
    recordFormat: scenario === 'map-credit-fetch' ? 'map-partition-credit-stream-bytes' : 'records',
    outputSha256: evidenceA.outputSha256,
    outputLength: evidenceA.outputLength,
    fetchedFile,
    statuses: evidenceA.statuses,
    pushResults: evidenceA.pushResults,
    phases,
    config: {
      compressionCodec: evidenceA.compressionCodec,
      storage: scenario === 'reduce-memory-hdd' ? 'memory+hdd' : 'local-disk',
      masters: topology.masters.length,
      workers: topology.workers.length,
      replication: Object.entries(propertiesA).some(([key, value]) =>
        key.split(':').pop() === 'celeborn.client.push.replicate.enabled' && value === 'true'),
      partitionType: evidenceA.partitionType,
      scenario,
      appId: evidenceA.appId,
      shuffleId: evidenceA.shuffleId,
      mapId: evidenceA.mapId,
      attemptId: evidenceA.attemptId,
      partitionId: evidenceA.partitionId,
      numMappers: evidenceA.numMappers,
      numPartitions: evidenceA.numPartitions,
      payload: 'fixed deterministic records',
      properties: propertiesA,
    },
  };
  if (evidenceA.creditFetch) caseValue.creditFetch = evidenceA.creditFetch;
  return {
    scenario, id, caseValue, templates: templatesA, evidence: evidenceA,
    normalizedProperties: propertiesA, handshake: handshakeA,
  };
}

function cloneCase(value) {
  return JSON.parse(JSON.stringify(value));
}

function addHttpCase(baseCase, support, kind) {
  const value = cloneCase(baseCase);
  value.topology = topologyForManifest(support.evidence, support.normalizedProperties);
  value.config.properties = support.normalizedProperties;
  value.config.scenario = support.evidence.scenario;
  value.config.masters = value.topology.masters.length;
  value.config.workers = value.topology.workers.length;
  const storageIndex = value.phases.findIndex(phase => phase.kind === 'storage');
  if (storageIndex < 0) throw new Error(`HTTP support case ${baseCase.id} has no storage phase`);
  if (kind === 'rest') {
    value.id = 'worker-rest-endpoints';
    const phase = { id: 'http', kind: 'http', worker: value.topology.workers[0].id, exchanges: support.rest };
    value.phases.splice(storageIndex, 0, phase);
  } else {
    value.id = 'worker-metrics';
    const phase = {
      id: 'metrics', kind: 'metrics', worker: value.topology.workers[0].id,
      path: '/metrics/prometheus', status: support.evidence.prometheusStatus, selected: support.metrics,
    };
    value.phases.splice(storageIndex, 0, phase);
  }
  return value;
}

async function registerFiles(stage, names, files) {
  for (const name of names) {
    files[name] = sha256(await readFile(join(stage, ...name.split('/'))));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = resolve(requireOption(args, 'source'));
  const bundle = resolve(requireOption(args, 'bundle'));
  const captures = args.captures
    ? JSON.parse(await readFile(resolve(args.captures), 'utf8'))
    : [{ runA: resolve(requireOption(args, 'run-a')), runB: resolve(requireOption(args, 'run-b')) }];
  const stage = await mkdtemp(join(tmpdir(), 'celeborn-baseline-'));
  try {
    const fixturesSource = resolve(requireOption(args, 'fixtures'));
    const fixtureNames = (await readdir(fixturesSource)).sort();
    await mkdir(join(stage, 'fixtures', 'tls'), { recursive: true });
    for (const fixtureName of fixtureNames) {
      await copyFile(join(fixturesSource, fixtureName), join(stage, 'fixtures', 'tls', fixtureName));
    }
    const produced = [];
    for (const capture of captures) produced.push(await readScenario(capture, stage));
    const templates = {};
    for (const scenario of produced) {
      for (const [masterId, entries] of Object.entries(scenario.templates)) {
        if (templates[masterId] === undefined) templates[masterId] = {};
        for (const [key, entry] of Object.entries(entries)) {
          mergeTemplateEntry(templates[masterId], key, entry, `${masterId}:${scenario.scenario}`);
        }
      }
    }
    await writeFile(join(stage, 'templates.json'), JSON.stringify({
      version: 3, sets: { default: templates },
    }, null, 2) + '\n');
    const transcriptScenarios = produced.filter(scenario => !scenario.support);
    const support = produced.find(scenario => scenario.support);
    if (transcriptScenarios.length === 0) throw new Error('Baseline capture has no transcript scenario');
    const cases = transcriptScenarios.map(scenario => scenario.caseValue);
    const handshakeCases = {};
    for (const scenario of transcriptScenarios) handshakeCases[scenario.id] = scenario.handshake;
    const baseCase = cases.find(item => item.id === 'worker-reduce-push-commit-fetch');
    if (!baseCase) throw new Error('Baseline capture requires worker-reduce-push-commit-fetch');
    if (support) {
      const restCase = addHttpCase(baseCase, support, 'rest');
      const metricsCase = addHttpCase(baseCase, support, 'metrics');
      cases.push(restCase, metricsCase);
      handshakeCases[restCase.id] = handshakeCases[baseCase.id];
      handshakeCases[metricsCase.id] = handshakeCases[baseCase.id];
    }
    const listenerCase = {
      id: 'worker-listener-handoff',
      kind: 'listener-handoff',
      topology: {
        masters: [{ id: 'master', listeners: ['master-rpc'] }],
        workers: [{
          id: 'worker',
          listeners: {
            rpc: 'worker-rpc', push: 'worker-push', fetch: 'worker-fetch',
            replicate: 'worker-replicate', http: 'worker-http',
          },
          storage: 'worker',
        }],
      },
      phases: [
        { id: 'start', kind: 'start' },
        { id: 'gate', kind: 'gate', listeners: ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate'] },
      ],
      stimulus: { invalidMessageType: 127 },
      expect: 'connection closed by the Worker transport decoder',
    };
    cases.unshift(listenerCase);
    handshakeCases[listenerCase.id] = handshakeCases[baseCase.id];
    await writeFile(join(stage, 'handshake.json'), JSON.stringify({
      version: 3, cases: handshakeCases,
    }, null, 2) + '\n');
    const units = {
      'worker-listener-handoff': { case: 'worker-listener-handoff' },
      'worker-transport': { case: 'worker-listener-handoff' },
      'worker-push': { case: 'worker-reduce-push-commit-fetch', events: 10 },
      'worker-commit': { case: 'worker-reduce-push-commit-fetch', events: 12 },
      'worker-rpc': { case: 'worker-reduce-push-commit-fetch', events: 12 },
      'worker-fetch': { case: 'worker-reduce-push-commit-fetch', events: 17 },
      'worker-storage': { case: 'worker-reduce-push-commit-fetch', events: 17 },
    };
    for (const scenario of transcriptScenarios) {
      if (scenario.id === 'worker-reduce-push-commit-fetch') continue;
      const eventCount = scenario.evidence.transcript.filter(event =>
        !scenario.evidence.topology.masters.some(master => master.id === event.endpoint)).length;
      if (scenario.scenario === 'reduce-lz4') units['worker-compression-lz4'] = { case: scenario.id, events: eventCount };
      if (scenario.scenario === 'reduce-zstd') units['worker-compression-zstd'] = { case: scenario.id, events: eventCount };
      if (scenario.scenario === 'reduce-sort-fetch') units['worker-sort'] = { case: scenario.id, events: eventCount };
      if (scenario.scenario === 'map-credit-fetch') {
        units['worker-credit-fetch'] = { case: scenario.id, events: eventCount };
        units['worker-map-partition'] = { case: scenario.id, events: eventCount };
      }
      if (scenario.scenario === 'reduce-memory-hdd') {
        units['worker-memory-hdd-tiering'] = { case: scenario.id, events: eventCount };
        units['worker-tiering'] = { case: scenario.id, events: eventCount };
      }
    }
    const restCase = cases.find(item => item.id === 'worker-rest-endpoints');
    const metricsCase = cases.find(item => item.id === 'worker-metrics');
    if (restCase) units['worker-rest'] = { case: restCase.id };
    if (metricsCase) units['worker-metrics'] = { case: metricsCase.id };
    const replicationCase = cases.find(item => item.id === 'worker-replication');
    if (replicationCase) {
      const storagePhases = replicationCase.phases.filter(phase => phase.kind === 'storage');
      units['worker-replication'] = { case: replicationCase.id };
      units['worker-replication-transcript'] = { case: replicationCase.id, through: 'transcript' };
      units['worker-replication-storage'] = { case: replicationCase.id, through: storagePhases[storagePhases.length - 1].id };
    }
    const drainCase = cases.find(item => item.id === 'worker-drain');
    if (drainCase) {
      units['worker-drain'] = { case: drainCase.id };
      units['worker-drain-transcript'] = { case: drainCase.id, through: 'transcript' };
      units['worker-drain-shutdown'] = { case: drainCase.id, through: 'drain' };
    }
    const crashCase = cases.find(item => item.id === 'worker-crash-recovery');
    if (crashCase) {
      units['worker-crash-recovery'] = { case: crashCase.id };
      units['worker-crash-recovery-commit'] = { case: crashCase.id, through: 'storage-pre-crash' };
      units['worker-crash-recovery-restart'] = { case: crashCase.id, through: 'restart' };
      units['worker-crash-recovery-fetch'] = { case: crashCase.id, through: 'recovery-http' };
    }
    const haCase = cases.find(item => item.id === 'worker-ha');
    if (haCase) {
      units['worker-ha'] = { case: haCase.id };
      units['worker-ha-transcript'] = { case: haCase.id, through: 'transcript-ha1' };
      units['worker-ha-failover'] = { case: haCase.id, through: 'failover' };
      units['worker-ha-recovery'] = { case: haCase.id, through: 'ha-http' };
    }
    const tlsCase = cases.find(item => item.id === 'worker-tls-transport');
    if (tlsCase) {
      units['worker-tls'] = { case: tlsCase.id };
      units['worker-tls-identity'] = { case: tlsCase.id, through: 'semantic-tls' };
    }
    const saslCase = cases.find(item => item.id === 'worker-sasl-auth');
    if (saslCase) {
      units['worker-sasl'] = { case: saslCase.id };
      units['worker-sasl-identity'] = { case: saslCase.id, through: 'semantic-sasl' };
    }
    const coverage = [
      ...(restCase ? [{ category: 'rest', implemented: true, cases: [restCase.id], units: ['worker-rest'] }] : []),
      ...(metricsCase ? [{ category: 'metrics', implemented: true, cases: [metricsCase.id], units: ['worker-metrics'] }] : []),
      ...(units['worker-tiering'] ? [{
        category: 'rollover-tiering',
        implemented: true,
        cases: [units['worker-memory-hdd-tiering'].case],
        units: ['worker-tiering', 'worker-memory-hdd-tiering'],
      }] : []),
      ...(replicationCase ? [{
        category: 'replication', implemented: true, cases: [replicationCase.id],
        units: ['worker-replication', 'worker-replication-transcript', 'worker-replication-storage'],
      }] : [{
        category: 'replication', implemented: false, unit: 'worker-replication',
        reason: 'multi-worker topology, dual transcript capture and per-worker inherited fd subsets are not implemented',
      }]),
      ...(crashCase ? [{
        category: 'crash-recovery', implemented: true, cases: [crashCase.id],
        units: ['worker-crash-recovery', 'worker-crash-recovery-commit',
          'worker-crash-recovery-restart', 'worker-crash-recovery-fetch'],
      }] : [{
        category: 'crash-recovery', implemented: false, unit: 'worker-crash-recovery',
        reason: 'no separate-JVM SIGKILL/restart scenario with deterministic recovery metadata and post-recovery fetch/rejection evidence has been captured',
      }]),
      ...(drainCase ? [{
        category: 'drain', implemented: true, cases: [drainCase.id],
        units: ['worker-drain', 'worker-drain-transcript', 'worker-drain-shutdown'],
      }] : [{
        category: 'drain', implemented: false, unit: 'worker-drain',
        reason: 'no captured drain barrier with final storage and status evidence is implemented',
      }]),
      ...(haCase ? [{
        category: 'ha', implemented: true, cases: [haCase.id],
        units: ['worker-ha', 'worker-ha-transcript', 'worker-ha-failover', 'worker-ha-recovery'],
      }] : [{
        category: 'ha', implemented: false, unit: 'worker-ha',
        reason: 'no deterministic multi-master failover scenario with per-master templates and re-registration evidence has been captured',
      }]),
      ...(tlsCase || saslCase ? [{
        category: 'tls-sasl', implemented: true,
        cases: [tlsCase?.id, saslCase?.id].filter(Boolean),
        units: [
          ...(tlsCase ? ['worker-tls', 'worker-tls-identity'] : []),
          ...(saslCase ? ['worker-sasl', 'worker-sasl-identity'] : []),
        ],
      }] : [{
        category: 'tls-sasl', implemented: false, unit: 'worker-tls-sasl',
        reason: 'TLS/SASL semantic cases are not implemented',
      }]),
      {
        category: 'remote-storage', implemented: false, unit: 'worker-remote-storage',
        reason: 'no deterministic offline S3/OSS/HDFS backend on additional loopback listeners is implemented',
      },
    ];
    const files = {};
    await registerFiles(stage, ['templates.json', 'handshake.json'], files);
    for (const fixtureName of fixtureNames) {
      await registerFiles(stage, [`fixtures/tls/${fixtureName}`], files);
    }
    for (const item of cases) {
      for (const phase of item.phases) {
        if (phase.kind === 'transcript') await registerFiles(stage, [phase.transcript], files);
        if (phase.kind === 'semantic') {
          await registerFiles(stage, [phase.evidence], files);
          if (phase.transcript) await registerFiles(stage, [phase.transcript], files);
        }
        if (phase.kind === 'storage') {
          for (const entry of phase.files) if (entry.file) await registerFiles(stage, [entry.file], files);
        }
      }
      for (const name of ['input.json', 'output.bin']) {
        const path = `cases/${item.id}/${name}`;
        if (existsSync(join(stage, ...path.split('/')))) await registerFiles(stage, [path], files);
      }
    }
    const gitCommit = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    if (gitCommit.status !== 0 || gitCommit.stdout.trim() !== '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23') {
      throw new Error(`Source checkout is not at the pinned commit: ${gitCommit.stdout.trim()}`);
    }
    const gitStatus = spawnSync('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' });
    if (gitStatus.status !== 0) throw new Error(gitStatus.stderr);
    const trackedTreeClean = gitStatus.stdout.trim() === '';
    if (!trackedTreeClean) throw new Error('Pinned source checkout has tracked modifications');
    const artifactPaths = [
      'pom.xml',
      'worker/target/celeborn-worker_2.12-0.7.0.jar',
      'worker/target/celeborn-worker_2.12-0.7.0-tests.jar',
      'worker/target/test-classes/org/apache/celeborn/service/deploy/MiniClusterFeature.class',
      'client/target/celeborn-client_2.12-0.7.0.jar',
      'common/target/celeborn-common_2.12-0.7.0.jar',
      'master/target/celeborn-master_2.12-0.7.0.jar',
      'service/target/celeborn-service_2.12-0.7.0.jar',
      'spi/target/celeborn-spi-0.7.0.jar',
    ];
    const artifacts = [];
    for (const relativePath of artifactPaths) {
      const data = await readFile(join(source, relativePath));
      artifacts.push({ path: relativePath, sha256: sha256(data), length: data.length });
    }
    const manifest = {
      version: 3,
      kind: 'celeborn-worker-jvm-control',
      provenance: {
        kind: 'jvm-control',
        controlRuns: 2,
        deterministic: true,
        harness: 'oracle/jvm/CelebornControl.scala',
        build: 'mvn -q -DskipTests -pl worker -am package',
        buildSkipped: args.skipBuild === true,
        command: 'node oracle/jvm/capture-control.mjs (host-only; JVM MiniClusterFeature + ShuffleClientImpl)',
      },
      reference: {
        project: 'Apache Celeborn',
        version: '0.7.0',
        commit: '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23',
        trackedTreeClean,
        jvm: {},
        artifacts,
      },
      config: baseCase.config,
      templates: 'templates.json',
      handshake: 'handshake.json',
      files,
      cases,
      units,
      coverage,
    };
    const evidenceMeta = JSON.parse(await readFile(join(resolve(captures[0].runA), 'evidence.json'), 'utf8'));
    manifest.reference.jvm = {
      version: evidenceMeta.javaVersion,
      vendor: evidenceMeta.javaVendor,
      osName: evidenceMeta.osName,
      osArch: evidenceMeta.osArch,
      scalaVersion: '2.12.18',
    };
    await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await mkdir(dirname(bundle), { recursive: true });
    const tar = spawnSync('/usr/bin/tar', ['-cf', bundle, '-C', stage, '.'], { encoding: 'utf8' });
    if (tar.status !== 0) throw new Error(tar.stderr || 'Cannot create baseline tar');
    console.log(`Wrote ${bundle} with ${cases.length} cases and ${produced.length} transcript scenarios`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 2; });
