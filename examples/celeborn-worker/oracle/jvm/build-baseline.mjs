#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, rm, writeFile, copyFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
  return {
    records: [...map.values()],
    order: records.map(record => record.sha256),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runA = resolve(requireOption(args, 'run-a'));
  const runB = resolve(requireOption(args, 'run-b'));
  const source = resolve(requireOption(args, 'source'));
  const bundle = resolve(requireOption(args, 'bundle'));
  const evidenceA = JSON.parse(await readFile(join(runA, 'evidence.json'), 'utf8'));
  const evidenceB = JSON.parse(await readFile(join(runB, 'evidence.json'), 'utf8'));
  const outputA = await readFile(join(runA, 'output.bin'));
  const outputB = await readFile(join(runB, 'output.bin'));
  if (!outputA.equals(outputB) || sha256(outputA) !== evidenceA.outputSha256 || sha256(outputB) !== evidenceB.outputSha256) {
    throw new Error('JVM control outputs are not deterministic');
  }
  const normalizedA = normalizeTranscriptForDeterminism(evidenceA);
  const normalizedB = normalizeTranscriptForDeterminism(evidenceB);
  if (JSON.stringify(normalizedA) !== JSON.stringify(normalizedB)) throw new Error('Normalized JVM transcripts are not deterministic');
  const templatesA = extractMasterTemplates(evidenceA);
  const templatesB = extractMasterTemplates(evidenceB);
  if (JSON.stringify(templatesA) !== JSON.stringify(templatesB)) throw new Error('JVM master response templates are not deterministic');
  for (const field of ['outputLength', 'outputSha256', 'statuses', 'pushResults', 'storage', 'inputRecords']) {
    if (JSON.stringify(evidenceA[field]) !== JSON.stringify(evidenceB[field])) throw new Error(`JVM control ${field} is not deterministic`);
  }
  const records = evidenceA.inputRecords.map(item => ({
    sha256: item.sha256, length: item.length, base64: item.base64,
  }));
  const sameAsInput = Buffer.concat(records.map(item => Buffer.from(item.base64, 'base64')));
  if (!sameAsInput.equals(outputA)) throw new Error('JVM readPartition output does not equal the pushed records in order');
  const transcript = evidenceA.transcript.filter(event => event.endpoint !== 'master').map(event => ({
    endpoint: event.endpoint, connection: event.connection, direction: event.direction,
    type: event.type, bytes: event.bytes,
  }));
  let streamId = null;
  let fetchedFile = null;
  for (const event of transcript) {
    const bytes = Buffer.from(event.bytes, 'base64');
    if (event.direction === 's2c') {
      const handler = streamHandlerFromFrame(bytes);
      if (handler) streamId = handler.streamId;
    }
    if (event.direction === 's2c' && event.type === 1) {
      const body = bytes.subarray(29);
      fetchedFile = { sha256: sha256(body), length: body.length };
    }
  }
  if (streamId === null || fetchedFile === null) throw new Error('JVM control did not exercise open stream and chunk fetch');
  if (fetchedFile.length !== evidenceA.storage[0]?.size || fetchedFile.sha256 !== evidenceA.storage[0]?.sha256) {
    throw new Error('JVM fetched chunk does not match the captured storage file');
  }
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
  const recordSummaryValue = recordSummary(records);
  const normalizedProperties = normalizeProperties(evidenceA.properties, evidenceA.ports, evidenceA.workerStorage);
  const propertyB = normalizeProperties(evidenceB.properties, evidenceB.ports, evidenceB.workerStorage);
  if (JSON.stringify(normalizedProperties) !== JSON.stringify(propertyB)) throw new Error('Normalized JVM configuration is not deterministic');
  const stage = await mkdtemp(join(tmpdir(), 'celeborn-baseline-'));
  try {
    await writeFile(join(stage, 'input.json'), JSON.stringify({
      appId: evidenceA.appId,
      records,
      operations: [
        { operation: 'pushData', recordIndexes: [0, 1], arguments: { shuffleId: 1, mapId: 0, attemptId: 0, partitionId: 0, numMappers: 1, numPartitions: 1 } },
        { operation: 'mergeData', recordIndexes: [2, 3] },
        { operation: 'pushMergedData' },
        { operation: 'mapperEnd', arguments: { numMappers: 1, numPartitions: 1 } },
        { operation: 'readPartition', arguments: { shuffleId: 1, appShuffleId: 1, partitionId: 0, startMapIndex: 0, endMapIndex: -1 } },
      ],
      statuses: evidenceA.statuses,
      pushResults: evidenceA.pushResults,
    }, null, 2) + '\n');
    await writeFile(join(stage, 'output.bin'), outputA);
    await writeFile(join(stage, 'transcript.json'), JSON.stringify({ streamId, events: transcript }, null, 2) + '\n');
    await writeFile(join(stage, 'templates.json'), JSON.stringify(
      Object.entries(templatesA).map(([key, frame]) => ({ key, frame })).sort((a, b) => a.key.localeCompare(b.key)),
      null, 2) + '\n');
    const handshakeEvents = evidenceA.transcript.filter(event => event.endpoint === 'master').map(event => ({
      endpoint: event.endpoint, connection: event.connection, direction: event.direction,
      type: event.type, bytes: event.bytes,
    }));
    await writeFile(join(stage, 'handshake.json'), JSON.stringify({ events: handshakeEvents }, null, 2) + '\n');
    const files = {};
    for (const name of ['input.json', 'output.bin', 'transcript.json', 'templates.json', 'handshake.json']) {
      files[name] = sha256(await readFile(join(stage, name)));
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
        jvm: {
          version: evidenceA.javaVersion,
          vendor: evidenceA.javaVendor,
          osName: evidenceA.osName,
          osArch: evidenceA.osArch,
          scalaVersion: '2.12.18',
        },
        artifacts,
      },
      config: {
        compressionCodec: 'NONE',
        storage: 'local-disk',
        masters: 1,
        workers: 1,
        replication: false,
        partitionType: 'REDUCE',
        appId: evidenceA.appId,
        shuffleId: evidenceA.shuffleId,
        mapId: evidenceA.mapId,
        attemptId: evidenceA.attemptId,
        partitionId: evidenceA.partitionId,
        numMappers: evidenceA.numMappers,
        numPartitions: evidenceA.numPartitions,
        payload: 'fixed deterministic records',
        properties: normalizedProperties,
      },
      ports: evidenceA.ports,
      templates: 'templates.json',
      handshake: 'handshake.json',
      files,
      gate: { listeners: ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate'] },
      cases: [
        {
          id: 'worker-listener-handoff',
          kind: 'listener-handoff',
          listeners: ['worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate'],
          stimulus: { invalidMessageType: 127 },
          expect: 'connection closed by the Worker transport decoder',
        },
        {
          id: 'worker-reduce-push-commit-fetch',
          kind: 'transcript',
          listeners: ['master-rpc', 'worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate', 'worker-http'],
          transcript: 'transcript.json',
          input: 'input.json',
          output: 'output.bin',
          appId: evidenceA.appId,
          shuffleId: evidenceA.shuffleId,
          mapId: evidenceA.mapId,
          attemptId: evidenceA.attemptId,
          partitionId: evidenceA.partitionId,
          compressionCodec: 'NONE',
          partitionType: 'REDUCE',
          streamId,
          records: recordSummaryValue.records,
          recordOrder: recordSummaryValue.order,
          outputSha256: evidenceA.outputSha256,
          outputLength: evidenceA.outputLength,
          fetchedFile,
          storage: evidenceA.storage,
          statuses: evidenceA.statuses,
          pushResults: evidenceA.pushResults,
        },
      ],
      units: {
        'worker-listener-handoff': { case: 'worker-listener-handoff' },
        'worker-transport': { case: 'worker-listener-handoff' },
        'worker-push': { case: 'worker-reduce-push-commit-fetch', events: 10 },
        'worker-commit': { case: 'worker-reduce-push-commit-fetch', events: 12 },
        'worker-rpc': { case: 'worker-reduce-push-commit-fetch', events: 12 },
        'worker-fetch': { case: 'worker-reduce-push-commit-fetch', events: 17 },
        'worker-storage': { case: 'worker-reduce-push-commit-fetch', events: 17, storage: true },
      },
    };
    await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await mkdir(resolve(bundle, '..'), { recursive: true });
    const tar = spawnSync('/usr/bin/tar', ['-cf', bundle, '-C', stage,
      'manifest.json', 'input.json', 'output.bin', 'transcript.json', 'templates.json', 'handshake.json'], { encoding: 'utf8' });
    if (tar.status !== 0) throw new Error(tar.stderr || 'Cannot create baseline tar');
    console.log(`Wrote ${bundle}`);
    console.log(`transcripts deterministic; output=${evidenceA.outputSha256}; fetchedFile=${fetchedFile.sha256}`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 2; });
