import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseConfig } from '../../../../src/config.ts';
import { runInSandbox } from '../../../../src/verification/sandbox.ts';
import {
  ARM64_HDFS_IMAGE,
  DEFAULT_HDFS_IMAGE,
  buildHdfsContainerSpec,
  detectContainerRuntime,
  discoverColimaRuntime,
  ensureHdfsImage,
  normalizeHdfsPath,
  runtimeSpecForId,
} from '../hdfs-container.mjs';
import { HDFS_SCENARIO_IDS } from '../hdfs-scenarios.mjs';
import { LIVE_SCENARIO_IDS } from '../live-scenarios.ts';
import { startMockS3 } from '../mock-s3.mjs';
import {
  PbApplicationLostResponseSchema,
  PbApplicationLostSchema,
  PbAuthenticationInitiationRequestSchema,
  PbAuthenticationInitiationResponseSchema,
  PbRegisterApplicationRequestSchema,
  PbRegisterApplicationResponseSchema,
  PbRequestSlotsResponseSchema,
  PbRequestSlotsSchema,
  PbStreamHandlerSchema,
  PbUnregisterShuffleResponseSchema,
  PbUnregisterShuffleSchema,
  decodePbPackedPartitionLocationsPair,
  decodePbRequestSlotsResponse,
  decodeProto,
  decodeRoaringBitmap,
  encodePbPackedPartitionLocationsPair,
  encodeProto,
  encodeRoaringBitmap,
  lz4DecompressRawBlock,
} from '../protocol.mjs';

const celebornRoot = resolve('examples/celeborn-worker');
const oracleScript = join(celebornRoot, 'oracle', 'oracle.mjs');
const listenerHost = join(celebornRoot, 'oracle', 'test', 'listener-host.mjs');
const referenceWorker = join(celebornRoot, 'oracle', 'test', 'reference-worker.mjs');

function runOracle(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [listenerHost, oracleScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

async function createWorkerTarget(profile: 'debug' | 'release' = 'debug') {
  const root = await mkdtemp(join(tmpdir(), 'raa-celeborn-target-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'target');
  const binDir = join(target, 'target', profile);
  await mkdir(binDir, { recursive: true });
  const wrapper = join(binDir, 'celeborn-worker');
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${referenceWorker}" "$@"\n`,
    'utf8',
  );
  await chmod(wrapper, 0o755);
  return { root, target, wrapper };
}

const MUTATION_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ['reduce-push-commit-fetch-none', 'corrupt-fetch', 'first diff at byte 0'],
  ['settings-validation', 'accept-unknown-conf', 'unknown celeborn.worker.*'],
  ['reduce-sort-subrange-fetch', 'bad-sort', 'Sub-range [1,2)'],
  ['reduce-sort-subrange-fetch', 'drop-map-bitmap', 'mapIdBitmap'],
  ['reduce-split-revive-lifecycle', 'wrong-hard-split-late-push', 'HARD_SPLIT'],
  ['cpp-v2-serde-and-packed-reserve', 'skip-v2-serde', 'V2 serde disabled'],
  ['map-partition-credit-flow', 'bad-map-filter', 'leaked subpartition 0 payload'],
  ['map-partition-credit-flow', 'ignore-credit', 'initialCredit=0'],
  ['map-partition-segment-granularity', 'ignore-segment-gate', 'before NotifyRequiredSegment'],
  ['replication-two-workers', 'drop-replica', 'worker2 replica'],
  ['replication-two-workers', 'skip-unavailable-peers', 'unavailable_peers'],
  ['crash-recovery-durability', 'drop-recovery', 'recovery metadata'],
  ['crash-recovery-durability', 'resurrect-expired-recovery', 'resurrected from recovery DB'],
  ['worker-events-decommission-recommission', 'skip-decommission', 'REPORT_WORKER_DECOMMISSION'],
  ['worker-events-decommission-recommission', 'empty-decommission-report', 'PbReportWorkerDecommission missing workers'],
  ['tls-pkcs12-transport', 'skip-mtls', 'untrusted client certificate'],
  ['sasl-digest-md5-enforcement', 'accept-unauth-sasl', 'Unauthenticated PushData'],
  ['sasl-digest-md5-enforcement', 'skip-cross-app-auth', 'Cross-app ReserveSlots'],
  ['rest-v1-legacy-and-metrics', 'bad-rest', '/api/v1/workers rpcPort mismatch'],
  ['rest-v1-legacy-and-metrics', 'bad-openapi-diskinfos', 'diskInfos must map mount points to non-empty strings'],
  ['rest-v1-legacy-and-metrics', 'bad-metrics', 'metrics_WriteDataSuccessCount_Count'],
  ['remote-storage-s3-multipart', 'skip-s3', 'Expected DestroyWorkerSlots to abort S3 multipart upload'],
  ['remote-storage-s3-multipart', 'single-put-s3', 'Expected DestroyWorkerSlots to abort S3 multipart upload'],
  ['remote-storage-s3-multipart', 'skip-s3-abort', 'Expected DestroyWorkerSlots to abort S3 multipart upload'],
  ['remote-storage-s3-multipart', 'skip-s3-expiry-delete', 'S3 data object was not deleted'],
  ['remote-storage-oss-multipart', 'skip-oss', 'Expected OSS multipart upload'],
  ['congestion-control-backpressure', 'skip-congestion', 'PUSH_DATA_SUCCESS_PRIMARY_CONGESTED'],
  ['ha-master-failover-and-expiry', 'skip-expired-cleanup', 'expired shuffle'],
  ['listener-handoff-and-malformed-input', 'bad-register-port', 'PbRegisterWorker'],
];

describe('protocol-native Celeborn 0.7.0 oracle', () => {
  it('parses examples/celeborn-worker/migration.config.json cleanly', async () => {
    const raw = JSON.parse(await readFile(join(celebornRoot, 'migration.config.json'), 'utf8')) as unknown;
    const spec = parseConfig(raw, celebornRoot);
    expect(spec.name).toBe('celeborn-worker-rs');
    expect(spec.target.oracle?.loopbackListeners?.length).toBeGreaterThanOrEqual(21);
  });

  it('passes all 22 behavioral parity scenarios in a single non-fail-fast verify run', async () => {
    const { target } = await createWorkerTarget();
    const res = runOracle(['verify', '--target', target]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('22 passed, 0 failed');
    for (const id of [
      'listener-handoff-and-malformed-input',
      'settings-validation',
      'reduce-push-commit-fetch-none',
      'reduce-compression-lz4-zstd',
      'reduce-sort-subrange-fetch',
      'reduce-split-revive-lifecycle',
      'cpp-v2-serde-and-packed-reserve',
      'map-partition-credit-flow',
      'map-partition-segment-granularity',
      'memory-hdd-ssd-tiering',
      'replication-two-workers',
      'crash-recovery-durability',
      'ha-master-failover-and-expiry',
      'graceful-drain-active-slot',
      'worker-events-decommission-recommission',
      'tls-pkcs12-transport',
      'sasl-digest-md5-enforcement',
      'rest-v1-legacy-and-metrics',
      'remote-storage-s3-multipart',
      'remote-storage-oss-multipart',
      'congestion-control-backpressure',
      'exit-modes-and-cli-flags',
    ]) {
      expect(res.stdout).toContain(`PASS [${id}]`);
    }
  });

  it('resolves release binaries when --profile release is passed', async () => {
    const { target } = await createWorkerTarget('release');
    const res = runOracle(['verify', '--target', target, '--profile', 'release', '--case', 'listener-handoff-and-malformed-input']);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('PASS [listener-handoff-and-malformed-input]');
  });

  it('round-trips RoaringBitmap encoding and decoding across containers', () => {
    const encoded = encodeRoaringBitmap([0, 1, 2, 70000]);
    const decoded = decodeRoaringBitmap(encoded);
    expect([...decoded].sort((a, b) => a - b)).toEqual([0, 1, 2, 70000]);
  });

  it.each(MUTATION_CASES)(
    'catches mutation %s (%s) with decoded diagnostic',
    async (caseId, mutation, expectedDiagnostic) => {
      const { target } = await createWorkerTarget();
      const res = runOracle(['verify', '--target', target, '--case', caseId, '--timeout', '8000'], {
        CELEBORN_ORACLE_MUTATION: mutation,
      });
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(1);
      expect(res.stderr).toContain(expectedDiagnostic);
    },
  );

  it('reports multiple scenario failures in one run instead of failing fast on the first mismatch', async () => {
    const { target } = await createWorkerTarget();
    const res = runOracle(['verify', '--target', target], {
      CELEBORN_ORACLE_MUTATION: 'corrupt-fetch',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('PASS [listener-handoff-and-malformed-input]');
    expect(res.stderr).toContain('FAIL [reduce-push-commit-fetch-none]');
    expect(res.stderr).toContain('FAIL [reduce-sort-subrange-fetch]');
    expect(res.stderr).toContain('FAIL [replication-two-workers]');
  });

  it('exits 2 for missing executables or unknown cases', async () => {
    const { root, target } = await createWorkerTarget();
    const missing = runOracle(['verify', '--target', join(root, 'missing-target')]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('Missing Celeborn Worker executable');

    const unknown = runOracle(['verify', '--target', target, '--case', 'does-not-exist']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('Unknown oracle case');
  });

  it('validates CompleteMultipartUpload parts and supports ListObjectsV2 and batch DeleteObjects in mock-s3', async () => {
    const s3 = await startMockS3({});
    onTestFinished(() => s3.close());
    const base = `http://127.0.0.1:${s3.port}`;

    const init = await fetch(`${base}/bucket/prefix/obj-a?uploads`, { method: 'POST' });
    expect(init.status).toBe(200);
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await init.text())?.[1];
    expect(uploadId).toBeTruthy();

    const p1 = await fetch(`${base}/bucket/prefix/obj-a?partNumber=1&uploadId=${uploadId}`, {
      method: 'PUT',
      body: 'hello-',
    });
    const etag1 = p1.headers.get('etag');
    const p2 = await fetch(`${base}/bucket/prefix/obj-a?partNumber=2&uploadId=${uploadId}`, {
      method: 'PUT',
      body: 'world',
    });
    const etag2 = p2.headers.get('etag');

    const emptyComplete = await fetch(`${base}/bucket/prefix/obj-a?uploadId=${uploadId}`, {
      method: 'POST',
      body: '<CompleteMultipartUpload></CompleteMultipartUpload>',
    });
    expect(emptyComplete.status).toBe(400);

    const badEtag = await fetch(`${base}/bucket/prefix/obj-a?uploadId=${uploadId}`, {
      method: 'POST',
      body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"deadbeef"</ETag></Part></CompleteMultipartUpload>`,
    });
    expect(badEtag.status).toBe(400);

    const validComplete = await fetch(`${base}/bucket/prefix/obj-a?uploadId=${uploadId}`, {
      method: 'POST',
      body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag1}</ETag></Part><Part><PartNumber>2</PartNumber><ETag>${etag2}</ETag></Part></CompleteMultipartUpload>`,
    });
    expect(validComplete.status).toBe(200);

    await fetch(`${base}/bucket/prefix/obj-b`, { method: 'PUT', body: 'second' });

    const listV2 = await fetch(`${base}/bucket?list-type=2&prefix=prefix/&max-keys=1`);
    expect(listV2.status).toBe(200);
    const page1 = await listV2.text();
    expect(page1).toContain('<Key>prefix/obj-a</Key>');
    expect(page1).toContain('<IsTruncated>true</IsTruncated>');
    const nextToken = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(page1)?.[1];
    expect(nextToken).toBe('prefix/obj-a');

    const listV2Page2 = await fetch(
      `${base}/bucket?list-type=2&prefix=prefix/&continuation-token=${encodeURIComponent(nextToken ?? '')}`,
    );
    const page2 = await listV2Page2.text();
    expect(page2).toContain('<Key>prefix/obj-b</Key>');
    expect(page2).toContain('<IsTruncated>false</IsTruncated>');

    const del = await fetch(`${base}/bucket?delete`, {
      method: 'POST',
      body: '<Delete><Object><Key>prefix/obj-a</Key></Object><Object><Key>prefix/obj-b</Key></Object></Delete>',
    });
    expect(del.status).toBe(200);
    const delXml = await del.text();
    expect(delXml).toContain('<Deleted><Key>prefix/obj-a</Key></Deleted>');
    expect(delXml).toContain('<Deleted><Key>prefix/obj-b</Key></Deleted>');
    expect(s3.stats().objectKeys).toEqual([]);

    const mismatchInit = await fetch(`${base}/bucket/prefix/obj-c?uploads`, { method: 'POST' });
    const mismatchUploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await mismatchInit.text())?.[1];
    expect(mismatchUploadId).toBeTruthy();
    const wrongKeyPut = await fetch(
      `${base}/bucket/prefix/other-key?partNumber=1&uploadId=${mismatchUploadId}`,
      { method: 'PUT', body: 'x' },
    );
    expect(wrongKeyPut.status).toBe(404);
    const wrongKeyList = await fetch(`${base}/bucket/prefix/other-key?uploadId=${mismatchUploadId}`);
    expect(wrongKeyList.status).toBe(404);
    const wrongKeyAbort = await fetch(`${base}/bucket/prefix/other-key?uploadId=${mismatchUploadId}`, {
      method: 'DELETE',
    });
    expect(wrongKeyAbort.status).toBe(404);

    const chunkedBody = '5;chunk-signature=0000\r\nhello\r\n0;chunk-signature=0000\r\n\r\n';
    const chunkedPut = await fetch(`${base}/bucket/prefix/chunked`, {
      method: 'PUT',
      headers: { 'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' },
      body: chunkedBody,
    });
    expect(chunkedPut.status).toBe(200);
    const chunkedGet = await fetch(`${base}/bucket/prefix/chunked`);
    expect(await chunkedGet.text()).toBe('hello');

    const badRange = await fetch(`${base}/bucket/prefix/chunked`, {
      headers: { range: 'bytes=10-20' },
    });
    expect(badRange.status).toBe(416);
    const invertedRange = await fetch(`${base}/bucket/prefix/chunked`, {
      headers: { range: 'bytes=4-2' },
    });
    expect(invertedRange.status).toBe(416);
  });

  it('rejects corrupt LZ4 raw blocks cleanly with bounds checks', () => {
    expect(() => lz4DecompressRawBlock(Buffer.from([0x10, 0x41, 0x00, 0x00]), 5)).toThrow(/offset/i);
    expect(() => lz4DecompressRawBlock(Buffer.from([0x10, 0x41, 0x05, 0x00]), 5)).toThrow(/offset/i);
    expect(() => lz4DecompressRawBlock(Buffer.from([0xf0]), 16)).toThrow(/literal/i);
    expect(() => lz4DecompressRawBlock(Buffer.from([0x50, 0x41, 0x42]), 5)).toThrow(/literal/i);
    expect(() => lz4DecompressRawBlock(Buffer.from([0x30, 0x41, 0x42, 0x43]), 2)).toThrow(/overflow/i);
  });

  it('runs inside RAA confined offline sandbox with inherited loopback listeners', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-celeborn-sandbox-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'target');
    const sourceRoot = join(root, 'source');
    await mkdir(join(cwd, 'target', 'debug'), { recursive: true });
    await mkdir(sourceRoot, { recursive: true });
    const command =
      'node "$RAA_ORACLE_ASSETS/oracle.mjs" verify --target "$RAA_TARGET_PATH" --case remote-storage-s3-multipart --timeout 10000';
    const spec = parseConfig(
      {
        name: 'celeborn-sandbox-test',
        stateDir: join(root, 'state'),
        source: { path: sourceRoot, languages: ['scala'] },
        target: {
          path: cwd,
          language: 'rust',
          oracle: {
            command,
            timeoutMs: 15000,
            assetsPath: 'oracle',
            loopbackListeners: [
              { name: 'master-rpc', host: '127.0.0.1' },
              { name: 'remote-storage', host: '127.0.0.1' },
              { name: 'worker-rpc', host: '127.0.0.1' },
              { name: 'worker-push', host: '127.0.0.1' },
              { name: 'worker-fetch', host: '127.0.0.1' },
              { name: 'worker-replicate', host: '127.0.0.1' },
              { name: 'worker-http', host: '127.0.0.1' },
            ],
          },
        },
        checks: { offline: true },
      },
      celebornRoot,
    );
    const workerBin = join(cwd, 'target', 'debug', 'celeborn-worker');
    await writeFile(
      workerBin,
      `#!/bin/sh\nexec "${process.execPath}" "${referenceWorker}" "$@"\n`,
      'utf8',
    );
    await chmod(workerBin, 0o755);

    await runInSandbox(spec, { cwd, sourceRoot, signal: new AbortController().signal }, async job => {
      const result = await job.exec(command, {}, { oracle: true });
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain('PASS [remote-storage-s3-multipart]');
    });
  });

  it('lists HDFS scenarios and validates qualify-hdfs CLI arguments without requiring a container runtime', () => {
    const listed = spawnSync(process.execPath, [oracleScript, 'list', '--hdfs'], { encoding: 'utf8' });
    expect(listed.status).toBe(0);
    expect(listed.stdout.trim().split('\n')).toEqual(HDFS_SCENARIO_IDS);
    expect(HDFS_SCENARIO_IDS).toEqual([
      'hdfs-reduce-push-commit-read',
      'hdfs-map-partition-credit-read',
      'hdfs-memory-eviction-to-hdfs',
      'hdfs-destroy-and-expiry-cleanup',
    ]);

    const missingTarget = spawnSync(process.execPath, [oracleScript, 'qualify-hdfs'], { encoding: 'utf8' });
    expect(missingTarget.status).toBe(2);
    expect(missingTarget.stderr).toContain('--certify-jvm');

    const badCase = spawnSync(
      process.execPath,
      [oracleScript, 'qualify-hdfs', '--certify-jvm', '--source', celebornRoot, '--case', 'no-such-hdfs-case'],
      { encoding: 'utf8' },
    );
    expect(badCase.status).toBe(2);
    expect(badCase.stderr).toContain('Unknown HDFS oracle case');
  });

  it('builds runtime-agnostic HDFS container specs and discovers Colima profiles cleanly', () => {
    const colimaSpec = discoverColimaRuntime((cmd, args) => {
      expect(cmd).toBe('colima');
      expect(args).toEqual(['list', '--json']);
      return {
        status: 0,
        stdout: [
          JSON.stringify({ name: 'default', status: 'Stopped', runtime: 'docker' }),
          JSON.stringify({ name: 'hdfs', status: 'Running', runtime: 'containerd' }),
        ].join('\n'),
        stderr: '',
      };
    });
    expect(colimaSpec.command).toBe('colima');
    expect(colimaSpec.prefixArgs).toEqual(['--profile', 'hdfs', 'nerdctl', '--']);

    const detected = detectContainerRuntime(undefined, (cmd, args) => {
      if (cmd === 'colima' && args[0] === 'list') {
        return { status: 0, stdout: JSON.stringify({ name: 'hdfs', status: 'Running', runtime: 'containerd' }), stderr: '' };
      }
      if (cmd === 'colima' && args.includes('info')) return { status: 0, stdout: 'ok', stderr: '' };
      return { status: 1, stdout: '', stderr: 'not installed' };
    });
    expect(detected.id).toBe('colima');

    expect(() =>
      detectContainerRuntime(undefined, () => ({ status: 1, stdout: '', stderr: 'unavailable' })),
    ).toThrow(/colima start --runtime containerd/);

    expect(() => runtimeSpecForId('invalid-runtime')).toThrow(/Unsupported container runtime/);

    expect(ensureHdfsImage(detected, undefined, 'x64')).toBe(DEFAULT_HDFS_IMAGE);
    expect(ensureHdfsImage(detected, 'custom/hadoop:3.3.6', 'arm64')).toBe('custom/hadoop:3.3.6');
    expect(
      ensureHdfsImage(detected, undefined, 'arm64', (_cmd, args) => {
        expect(args).toContain('inspect');
        return { status: 0, stdout: '[]', stderr: '' };
      }),
    ).toBe(ARM64_HDFS_IMAGE);

    const spec = buildHdfsContainerSpec({
      runtime: detected,
      image: ARM64_HDFS_IMAGE,
      containerName: 'celeborn-hdfs-test',
      nnPort: 19000,
      nnHttpPort: 19870,
      dnPort: 19866,
      dnIpcPort: 19867,
      dnHttpPort: 19864,
    });
    expect(spec.hdfsUri).toBe('hdfs://127.0.0.1:19000');
    expect(spec.webHdfsUri).toBe('http://127.0.0.1:19870');
    expect(spec.runArgs).toContain('127.0.0.1:19000:19000');
    expect(spec.runArgs).toContain('127.0.0.1:19866:19866');
    expect(spec.runArgs.at(-1)).toContain('dfs.datanode.hostname');
    expect(spec.runArgs.at(-1)).toContain('dfs.namenode.safemode.extension');

    expect(normalizeHdfsPath('hdfs://127.0.0.1:19000/celeborn/celeborn-worker/shuffle_data/a/1/0-0-0')).toBe(
      '/celeborn/celeborn-worker/shuffle_data/a/1/0-0-0',
    );
    expect(normalizeHdfsPath('celeborn/file')).toBe('/celeborn/file');
  });

  it('lists live Master-Worker scenarios and validates qualify-live CLI arguments', () => {
    const listed = spawnSync(process.execPath, [oracleScript, 'list', '--live'], { encoding: 'utf8' });
    expect(listed.status).toBe(0);
    expect(listed.stdout.trim().split('\n')).toEqual(LIVE_SCENARIO_IDS);
    expect(LIVE_SCENARIO_IDS).toEqual([
      'live-register-heartbeat-and-request-slots',
      'live-shuffle-expiry-and-application-lost',
      'live-worker-events-decommission-recommission-and-exit',
      'live-graceful-drain-and-unavailable-report',
      'live-crash-recovery-and-master-reregister',
      'live-sasl-auth-and-internal-endpoint',
      'live-bidirectional-mixed-replication',
    ]);

    const missingMode = spawnSync(process.execPath, [oracleScript, 'qualify-live', '--source', celebornRoot], {
      encoding: 'utf8',
    });
    expect(missingMode.status).toBe(2);
    expect(missingMode.stderr).toContain('--certify-jvm');

    const replica = {
      id: 0,
      epoch: 1,
      mode: 1,
      host: '127.0.0.1',
      rpcPort: 9101,
      pushPort: 9102,
      fetchPort: 9103,
      replicatePort: 9104,
      storageInfo: { type: 1, mountPoint: '/mnt/disk2', availableStorageTypes: 2 },
    };
    const primary = {
      id: 0,
      epoch: 1,
      mode: 0,
      host: '127.0.0.1',
      rpcPort: 9001,
      pushPort: 9002,
      fetchPort: 9003,
      replicatePort: 9004,
      peer: replica,
      storageInfo: { type: 1, mountPoint: '/mnt/disk1', availableStorageTypes: 2 },
    };
    const unpackedPair = decodePbPackedPartitionLocationsPair(encodePbPackedPartitionLocationsPair([primary]));
    expect(unpackedPair.primaryLocations).toHaveLength(1);
    expect(unpackedPair.primaryLocations[0]?.rpcPort).toBe(9001);
    expect((unpackedPair.primaryLocations[0]?.peer as { rpcPort?: number } | null)?.rpcPort).toBe(9101);

    const requestResp = decodePbRequestSlotsResponse(
      encodeProto(PbRequestSlotsResponseSchema, {
        status: 0,
        workerResource: {
          '127.0.0.1:9001:9002:9003:9004': {
            primaryPartitions: [primary],
            replicaPartitions: [],
            networkLocation: '/default-rack',
          },
        },
      }),
    );
    expect(requestResp.status).toBe(0);
    expect(requestResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.primaryPartitions).toHaveLength(1);
    expect(requestResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.networkLocation).toBe('/default-rack');

    const packedResp = decodePbRequestSlotsResponse(
      encodeProto(PbRequestSlotsResponseSchema, {
        status: 0,
        packedWorkerResource: {
          '127.0.0.1:9001:9002:9003:9004': {
            locationPairs: {
              locations: {
                ids: [0, 0],
                epoches: [1, 1],
                workerIds: [0, 1],
                workerIdsSet: ['127.0.0.1:9001:9002:9003:9004', '127.0.0.1:9101:9102:9103:9104'],
                types: [1, 1],
                mountPoints: [0, 1],
                mountPointsSet: ['/mnt/disk1', '/mnt/disk2'],
                availableStorageTypes: [2, 2],
                modes: [0, 1],
              },
              peerIndexes: [1, 0x7fffffff],
              inputLocationSize: 1,
            },
            networkLocation: '/rack-a',
          },
        },
      }),
    );
    expect(packedResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.primaryPartitions[0]?.rpcPort).toBe(9001);
    expect(
      (packedResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.primaryPartitions[0]?.peer as { rpcPort?: number } | null)
        ?.rpcPort,
    ).toBe(9101);
    expect(packedResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.networkLocation).toBe('/rack-a');

    const stream = decodeProto(
      PbStreamHandlerSchema,
      encodeProto(PbStreamHandlerSchema, {
        streamId: 9007199254740993n,
        numChunks: 2,
        chunkOffsets: [0n, 4096n],
        fullPath: '/tmp/shuffle/0-0-0',
      }),
    );
    expect({
      streamId: stream.streamId,
      numChunks: stream.numChunks,
      chunkOffsets: stream.chunkOffsets,
      fullPath: stream.fullPath,
    }).toEqual({
      streamId: 9007199254740993n,
      numChunks: 2,
      chunkOffsets: [0n, 4096n],
      fullPath: '/tmp/shuffle/0-0-0',
    });

    expect(
      encodeProto(PbRequestSlotsSchema, { applicationId: 'app', shuffleId: 1, partitionIdList: [0, 1] }).length,
    ).toBeGreaterThan(0);
    expect(encodeProto(PbApplicationLostSchema, { appId: 'app' }).length).toBeGreaterThan(0);
    expect(encodeProto(PbUnregisterShuffleSchema, { appId: 'app', shuffleId: 1 }).length).toBeGreaterThan(0);
    expect(encodeProto(PbRegisterApplicationRequestSchema, { id: 'app', secret: 'sec' }).length).toBeGreaterThan(0);
    expect(decodePbRequestSlotsResponse(encodeProto(PbRequestSlotsResponseSchema, { status: 6 })).status).toBe(6);
    expect(
      decodeProto(PbApplicationLostResponseSchema, encodeProto(PbApplicationLostResponseSchema, { status: 0 })).status,
    ).toBe(0);
    expect(
      decodeProto(PbUnregisterShuffleResponseSchema, encodeProto(PbUnregisterShuffleResponseSchema, { status: 0 }))
        .status,
    ).toBe(0);
    expect(
      decodeProto(
        PbAuthenticationInitiationResponseSchema,
        encodeProto(PbAuthenticationInitiationRequestSchema, {
          version: '1.0',
          authEnabled: true,
          saslMechanisms: [
            { mechanism: 'ANONYMOUS', authTypes: [1] },
            { mechanism: 'DIGEST-MD5', authTypes: [2] },
          ],
        }),
      ).authEnabled,
    ).toBe(true);
    expect(
      decodeProto(PbRegisterApplicationResponseSchema, encodeProto(PbRegisterApplicationResponseSchema, { status: true }))
        .status,
    ).toBe(true);
  });
});
