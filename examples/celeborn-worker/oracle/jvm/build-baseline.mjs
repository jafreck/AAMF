#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256, normalizeTranscriptForDeterminism, extractMasterTemplates, streamHandlerFromFrame } from '../lib.mjs';

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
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
};

function caseId(scenario) {
  return caseIds[scenario] ?? `worker-${scenario}`;
}

function normalizeProperties(properties, ports, storage) {
  const result = {};
  const roles = Object.entries(ports).sort((a, b) => String(b[1]).length - String(a[1]).length);
  for (const key of Object.keys(properties).sort()) {
    let value = String(properties[key]);
    value = value.split(storage).join('{{storageRoot}}');
    for (const [role, port] of roles) value = value.split(String(port)).join(`{{${role}}}`);
    result[key] = value;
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

function workerEvents(evidence) {
  return evidence.transcript.filter(event => event.endpoint !== 'master').map(event => ({
    endpoint: event.endpoint, connection: event.connection, direction: event.direction,
    type: event.type, bytes: event.bytes,
  }));
}

async function readScenario(capture, stage) {
  const runA = resolve(capture.runA);
  const runB = resolve(capture.runB);
  const evidenceA = JSON.parse(await readFile(join(runA, 'evidence.json'), 'utf8'));
  const evidenceB = JSON.parse(await readFile(join(runB, 'evidence.json'), 'utf8'));
  const scenario = capture.scenario ?? evidenceA.scenario ?? 'reduce-none';
  if (evidenceA.scenario !== scenario || evidenceB.scenario !== scenario) {
    throw new Error(`Scenario mismatch for ${scenario}`);
  }
  if (evidenceA.compressionCodec !== evidenceB.compressionCodec ||
      evidenceA.partitionType !== evidenceB.partitionType ||
      evidenceA.numMappers !== evidenceB.numMappers) {
    throw new Error(`Scenario metadata mismatch for ${scenario}`);
  }
  const outputA = await readFile(join(runA, 'output.bin'));
  const outputB = await readFile(join(runB, 'output.bin'));
  if (!outputA.equals(outputB) || sha256(outputA) !== evidenceA.outputSha256 || sha256(outputB) !== evidenceB.outputSha256) {
    throw new Error(`JVM control outputs are not deterministic for ${scenario}`);
  }
  if (JSON.stringify(normalizeTranscriptForDeterminism(evidenceA)) !==
      JSON.stringify(normalizeTranscriptForDeterminism(evidenceB))) {
    throw new Error(`Normalized JVM transcript is not deterministic for ${scenario}`);
  }
  const templatesA = extractMasterTemplates(evidenceA);
  const templatesB = extractMasterTemplates(evidenceB);
  if (JSON.stringify(templatesA) !== JSON.stringify(templatesB)) {
    throw new Error(`JVM master response templates are not deterministic for ${scenario}`);
  }
  for (const field of ['outputLength', 'outputSha256', 'statuses', 'pushResults', 'storage', 'inputRecords']) {
    if (JSON.stringify(evidenceA[field]) !== JSON.stringify(evidenceB[field])) {
      throw new Error(`JVM control ${field} is not deterministic for ${scenario}`);
    }
  }
  const propertiesA = normalizeProperties(evidenceA.properties, evidenceA.ports, evidenceA.workerStorage);
  const propertiesB = normalizeProperties(evidenceB.properties, evidenceB.ports, evidenceB.workerStorage);
  if (JSON.stringify(propertiesA) !== JSON.stringify(propertiesB)) {
    throw new Error(`Normalized JVM configuration is not deterministic for ${scenario}`);
  }
  const id = caseId(scenario);
  const directory = join(stage, 'cases', id);
  await mkdir(directory, { recursive: true });
  const records = evidenceA.inputRecords.map(item => ({
    sha256: item.sha256, length: item.length, base64: item.base64,
  }));
  const transcript = workerEvents(evidenceA);
  let streamId = null;
  let fetchedFile = null;
  for (const event of transcript) {
    const bytes = Buffer.from(event.bytes, 'base64');
    if (event.direction === 's2c') {
      const handler = streamHandlerFromFrame(bytes);
      if (handler) streamId = handler.streamId;
      if (event.type === 1) {
        const body = bytes.subarray(29);
        fetchedFile = { sha256: sha256(body), length: body.length };
      }
    }
  }
  if (streamId === null) throw new Error(`JVM scenario ${scenario} did not open a stream`);
  if (fetchedFile === null) {
    fetchedFile = { sha256: evidenceA.outputSha256, length: evidenceA.outputLength, creditStream: true };
  }
  const order = recordOrder(outputA, records);
  const sameAsInput = order !== null && order.every((index, position) => index === position);
  if (sameAsInput && !Buffer.concat(records.map(item => Buffer.from(item.base64, 'base64'))).equals(outputA)) {
    throw new Error(`JVM output does not equal the pushed records for ${scenario}`);
  }
  const storage = [];
  const storageFiles = [];
  for (const entry of evidenceA.storage) {
    const relativePath = entry.path;
    const sourcePath = join(runA, 'storage', ...relativePath.split('/'));
    const data = await readFile(sourcePath);
    if (data.length !== entry.size || sha256(data) !== entry.sha256) {
      throw new Error(`JVM storage file changed for ${scenario}: ${relativePath}`);
    }
    const target = join(directory, 'storage', ...relativePath.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    storage.push(entry);
    storageFiles.push({ ...entry, file: `cases/${id}/storage/${relativePath}` });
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
  await writeFile(join(directory, 'transcript.json'), JSON.stringify({ streamId, events: transcript }, null, 2) + '\n');
  const caseValue = {
    id,
    kind: 'transcript',
    listeners: ['master-rpc', 'worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate', 'worker-http'],
    transcript: `cases/${id}/transcript.json`,
    input: `cases/${id}/input.json`,
    output: `cases/${id}/output.bin`,
    appId: evidenceA.appId,
    shuffleId: evidenceA.shuffleId,
    mapId: evidenceA.mapId,
    attemptId: evidenceA.attemptId,
    partitionId: evidenceA.partitionId,
    compressionCodec: evidenceA.compressionCodec,
    partitionType: evidenceA.partitionType,
    streamId,
    records: recordSummary(records),
    recordOrder: order === null ? null : order.map(index => records[index].sha256),
    recordOrderIndexes: order,
    recordFormat: scenario === 'map-credit-fetch' ? 'map-partition-credit-stream-bytes' : 'records',
    outputSha256: evidenceA.outputSha256,
    outputLength: evidenceA.outputLength,
    fetchedFile,
    storage,
    storageFiles,
    statuses: evidenceA.statuses,
    pushResults: evidenceA.pushResults,
    ports: evidenceA.ports,
    config: {
      compressionCodec: evidenceA.compressionCodec,
      storage: 'local-disk',
      masters: 1,
      workers: 1,
      replication: false,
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
  return { scenario, id, caseValue, templates: templatesA, handshake: evidenceA.transcript.filter(event => event.endpoint === 'master'), workerEventCount: transcript.length };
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
    const scenarios = [];
    for (const capture of captures) scenarios.push(await readScenario(capture, stage));
    const templates = scenarios[0].templates;
    for (const scenario of scenarios) {
      if (JSON.stringify(scenario.templates) !== JSON.stringify(templates)) {
        throw new Error(`JVM master templates differ across scenarios: ${scenario.scenario}`);
      }
    }
    const handshakeEvents = scenarios[0].handshake.map(event => ({
      endpoint: event.endpoint, connection: event.connection, direction: event.direction,
      type: event.type, bytes: event.bytes,
    }));
    await writeFile(join(stage, 'templates.json'), JSON.stringify(
      Object.entries(templates).map(([key, frame]) => ({ key, frame })).sort((a, b) => a.key.localeCompare(b.key)),
      null, 2) + '\n');
    await writeFile(join(stage, 'handshake.json'), JSON.stringify({ events: handshakeEvents }, null, 2) + '\n');
    const gitCommit = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    if (gitCommit.status !== 0 || gitCommit.stdout.trim() !== '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23') {
      throw new Error(`Source checkout is not at the pinned commit: ${gitCommit.stdout.trim()}`);
    }
    const gitStatus = spawnSync('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' });
    if (gitStatus.status !== 0) throw new Error(gitStatus.stderr);
    const trackedTreeClean = gitStatus.stdout.trim() === '';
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
    const first = scenarios[0].caseValue;
    const files = {};
    async function register(name) {
      files[name] = sha256(await readFile(join(stage, ...name.split('/'))));
    }
    await register('templates.json');
    await register('handshake.json');
    for (const scenario of scenarios) {
      const id = scenario.id;
      for (const name of [`cases/${id}/input.json`, `cases/${id}/output.bin`, `cases/${id}/transcript.json`]) await register(name);
      for (const entry of scenario.caseValue.storageFiles) await register(entry.file);
    }
    const listenerCase = {
      id: 'worker-listener-handoff',
      kind: 'listener-handoff',
      listeners: ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate'],
      stimulus: { invalidMessageType: 127 },
      expect: 'connection closed by the Worker transport decoder',
    };
    const cases = [listenerCase, ...scenarios.map(scenario => scenario.caseValue)];
    const units = {
      'worker-listener-handoff': { case: 'worker-listener-handoff' },
      'worker-transport': { case: 'worker-listener-handoff' },
      'worker-push': { case: 'worker-reduce-push-commit-fetch', events: 10 },
      'worker-commit': { case: 'worker-reduce-push-commit-fetch', events: 12 },
      'worker-rpc': { case: 'worker-reduce-push-commit-fetch', events: 12 },
      'worker-fetch': { case: 'worker-reduce-push-commit-fetch', events: 17 },
      'worker-storage': { case: 'worker-reduce-push-commit-fetch', events: 17, storage: true },
    };
    for (const scenario of scenarios) {
      if (scenario.id === 'worker-reduce-push-commit-fetch') continue;
      const eventCount = scenario.workerEventCount;
      if (scenario.scenario === 'reduce-lz4') units['worker-compression-lz4'] = { case: scenario.id, events: eventCount };
      if (scenario.scenario === 'reduce-zstd') units['worker-compression-zstd'] = { case: scenario.id, events: eventCount };
      if (scenario.scenario === 'reduce-sort-fetch') units['worker-sort'] = { case: scenario.id, events: eventCount };
      if (scenario.scenario === 'map-credit-fetch') {
        units['worker-credit-fetch'] = { case: scenario.id, events: eventCount };
        units['worker-map-partition'] = { case: scenario.id, events: eventCount };
      }
    }
    const manifest = {
      version: 1,
      kind: 'celeborn-worker-jvm-control',
      provenance: {
        kind: 'jvm-control',
        controlRuns: 2,
        deterministic: true,
        harness: 'oracle/jvm/CelebornControl.scala',
        build: 'mvn -q -DskipTests -pl worker -am package',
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
      config: first.config,
      ports: first.ports,
      templates: 'templates.json',
      handshake: 'handshake.json',
      files,
      gate: { listeners: ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate'] },
      cases,
      units,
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
    console.log(`Wrote ${bundle} with ${scenarios.length} transcript scenarios`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 2; });
