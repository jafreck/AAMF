import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseConfig } from '../../../../src/config.ts';
import { runInSandbox } from '../../../../src/verification/sandbox.ts';
import { signAwsV4Headers, verifyAwsV4Request } from '../harness/aws-sigv4.ts';
import {
  ARM64_HDFS_IMAGE,
  DEFAULT_HDFS_IMAGE,
  buildHdfsContainerSpec,
  detectContainerRuntime,
  discoverColimaRuntime,
  ensureHdfsImage,
  normalizeHdfsPath,
  runtimeSpecForId,
} from '../harness/hdfs-container.ts';
import { startMockS3 } from '../harness/mock-s3.ts';
import {
  DEFAULT_GARAGE_IMAGE,
  buildGarageConfigToml,
  buildGarageContainerSpec,
  normalizeS3Key,
  parseGarageKeyOutput,
  parseGarageNodeId,
} from '../harness/s3-container.ts';
import { CORE_SCENARIO_IDS, HDFS_SCENARIO_IDS, LIVE_SCENARIO_IDS, S3_SCENARIO_IDS } from '../scenarios/index.ts';
import {
  decodeCelebornLz4Block,
  decodeCelebornZstdBlock,
  decodeRoaringBitmap,
  encodeCelebornLz4Block,
  encodeCelebornZstdBlock,
  encodeRoaringBitmap,
  parsePrometheusMetrics,
} from '../wire/batch.ts';
import {
  decodeJavaObject,
  encodeJavaBoolean,
  encodeJavaCheckExistence,
  encodeJavaTransportMessage,
} from '../wire/rpc-envelope.ts';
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
  decodePackedLocationsPair,
  decodeProto,
  decodeRequestSlotsResponse,
  encodePackedLocationsPair,
  encodeProto,
} from '../wire/transport.ts';

const celebornRoot = resolve('examples/celeborn-worker');
const oracleScript = join(celebornRoot, 'oracle', 'oracle.ts');
const referenceWorker = join(celebornRoot, 'oracle', 'test', 'reference-worker.ts');

function runOracle(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [oracleScript, ...args], {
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
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${referenceWorker}" "$@"\n`, 'utf8');
  await chmod(wrapper, 0o755);
  return { root, target, wrapper };
}

const MUTATION_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ['reduce-push-commit-fetch-none', 'corrupt-fetch', 'first diff at byte 0'],
  ['reduce-push-commit-fetch-none', 'bad-commit-accounting', 'totalWritten mismatch'],
  ['settings-validation', 'accept-unknown-conf', 'unknown celeborn.worker.*'],
  ['reduce-sort-subrange-fetch', 'bad-sort', 'Sub-range [1,2)'],
  ['reduce-sort-subrange-fetch', 'drop-map-bitmap', 'mapIdBitmap'],
  ['reduce-split-revive-lifecycle', 'wrong-hard-split-late-push', 'HARD_SPLIT'],
  ['cpp-v2-serde-and-packed-reserve', 'skip-v2-serde', 'V2 serde disabled'],
  ['map-partition-credit-flow', 'bad-map-filter', 'leaked subpartition 0 payload'],
  ['map-partition-credit-flow', 'ignore-credit', 'initialCredit=0'],
  ['map-partition-credit-flow', 'ignore-credit-step', 'after credit=1 was exhausted'],
  ['map-partition-segment-granularity', 'ignore-segment-gate', 'before NotifyRequiredSegment'],
  ['replication-two-workers', 'drop-replica', 'worker2 replica'],
  ['replication-two-workers', 'skip-unavailable-peers', 'unavailable_peers'],
  ['crash-recovery-durability', 'drop-recovery', 'recovery metadata'],
  ['crash-recovery-durability', 'resurrect-expired-recovery', 'resurrected from recovery DB'],
  ['worker-events-decommission-recommission', 'skip-decommission', 'REPORT_WORKER_DECOMMISSION'],
  ['worker-events-decommission-recommission', 'empty-decommission-report', 'PbReportWorkerDecommission missing workers'],
  ['tls-pkcs12-transport', 'skip-mtls', 'untrusted client certificate'],
  ['tls-pkcs12-transport', 'bad-tls-downgrade', 'TLS 1.2 version downgrade'],
  ['sasl-digest-md5-enforcement', 'accept-unauth-sasl', 'Unauthenticated'],
  ['sasl-digest-md5-enforcement', 'skip-cross-app-auth', 'Cross-app ReserveSlots'],
  ['rest-v1-legacy-and-metrics', 'bad-rest', '/api/v1/workers rpcPort mismatch'],
  ['rest-v1-legacy-and-metrics', 'bad-openapi-diskinfos', 'OpenAPI schema mismatch'],
  ['rest-v1-legacy-and-metrics', 'bad-metrics', 'metrics_WriteDataSuccessCount_Count'],
  ['remote-storage-s3-multipart', 'skip-s3', 'Expected S3 multipart upload'],
  ['remote-storage-s3-multipart', 'single-put-s3', '"multipartCompleted":0'],
  ['remote-storage-s3-multipart', 'skip-s3-abort', 'Expected DestroyWorkerSlots to abort S3 multipart upload'],
  ['remote-storage-s3-multipart', 'bad-s3-sigv4', 'PushData(S3 batch0)'],
  ['remote-storage-s3-multipart', 'skip-s3-expiry-delete', 'S3 data object deletion'],
  ['remote-storage-oss-multipart', 'skip-oss', 'Expected OSS multipart upload'],
  ['remote-storage-oss-multipart', 'skip-oss-abort', 'Expected DestroyWorkerSlots to abort OSS multipart upload'],
  ['congestion-control-backpressure', 'skip-congestion', 'PUSH_DATA_SUCCESS_PRIMARY_CONGESTED'],
  ['ha-master-failover-and-expiry', 'skip-expired-cleanup', 'expired shuffle'],
  ['startup-registration-and-malformed-input', 'bad-register-port', 'PbRegisterWorker'],
  ['startup-registration-and-malformed-input', 'bad-suid', 'Invalid serialVersionUID'],
];

describe('protocol-native Celeborn 0.7.0 oracle', () => {
  it('parses examples/celeborn-worker/migration.config.json cleanly with loopback oracle mode', async () => {
    const raw = JSON.parse(await readFile(join(celebornRoot, 'migration.config.json'), 'utf8')) as unknown;
    const spec = parseConfig(raw, celebornRoot);
    expect(spec.name).toBe('celeborn-worker-rs');
    expect(spec.target.oracle?.network).toBe('loopback');
    expect(spec.target.oracle?.loopbackListeners).toBeUndefined();
  });

  it('passes all 32 behavioral parity scenarios in a single non-fail-fast verify run', async () => {
    const { target } = await createWorkerTarget();
    const res = runOracle(['verify', '--target', target]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('32 passed, 0 failed');
    for (const id of CORE_SCENARIO_IDS) {
      expect(res.stdout).toContain(`PASS [${id}]`);
    }
  });

  it('resolves release binaries when --profile release is passed', async () => {
    const { target } = await createWorkerTarget('release');
    const res = runOracle(['verify', '--target', target, '--profile', 'release', '--case', 'startup-registration-and-malformed-input']);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('PASS [startup-registration-and-malformed-input]');
  });

  it('round-trips bundled RoaringBitmap, LZ4Block, ZSTDBlock, and Prometheus codecs', () => {
    const encoded = encodeRoaringBitmap([0, 1, 2, 70000]);
    expect([...decodeRoaringBitmap(encoded)].sort((a, b) => a - b)).toEqual([0, 1, 2, 70000]);

    const plain = Buffer.from('celeborn-codec-block-'.repeat(64));
    const lz4 = encodeCelebornLz4Block(plain);
    expect(decodeCelebornLz4Block(lz4)).toEqual(plain);
    const badLz4 = Buffer.from(lz4);
    badLz4[badLz4.length - 1] ^= 0xff;
    expect(() => decodeCelebornLz4Block(badLz4)).toThrow();

    const zstd = encodeCelebornZstdBlock(plain);
    expect(decodeCelebornZstdBlock(zstd)).toEqual(plain);

    const samples = parsePrometheusMetrics(
      '# HELP m desc\n# TYPE m counter\nm{role="Worker"} 7\n# HELP metrics_ReplicaRegionStartTime_Count \n# TYPE metrics_ReplicaRegionStartTime_Count counter\nmetrics_ReplicaRegionStartTime_Count{role="Worker"} 0',
    );
    expect(samples).toEqual([
      { name: 'm', labels: { role: 'Worker' }, value: 7 },
      { name: 'metrics_ReplicaRegionStartTime_Count', labels: { role: 'Worker' }, value: 0 },
    ]);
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
    expect(res.stdout).toContain('PASS [startup-registration-and-malformed-input]');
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

  it('validates CompleteMultipartUpload XML via saxes and supports ListObjectsV2 and batch DeleteObjects in mock-s3', async () => {
    const s3 = await startMockS3({});
    onTestFinished(() => s3.close());
    const base = `http://127.0.0.1:${s3.port}`;

    const init = await fetch(`${base}/bucket/prefix/obj-a?uploads`, { method: 'POST' });
    expect(init.status).toBe(200);
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await init.text())?.[1];
    expect(uploadId).toBeTruthy();

    const p1 = await fetch(`${base}/bucket/prefix/obj-a?partNumber=1&uploadId=${uploadId}`, { method: 'PUT', body: 'hello-' });
    const etag1 = p1.headers.get('etag');
    const p2 = await fetch(`${base}/bucket/prefix/obj-a?partNumber=2&uploadId=${uploadId}`, { method: 'PUT', body: 'world' });
    const etag2 = p2.headers.get('etag');

    expect((await fetch(`${base}/bucket/prefix/obj-a?uploadId=${uploadId}`, { method: 'POST', body: '<CompleteMultipartUpload></CompleteMultipartUpload>' })).status).toBe(400);
    expect((await fetch(`${base}/bucket/prefix/obj-a?uploadId=${uploadId}`, { method: 'POST', body: '<CompleteMultipartUpload><Part><PartNumber>1' })).status).toBe(400);
    expect((await fetch(`${base}/bucket/prefix/obj-a?uploadId=${uploadId}`, { method: 'POST', body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"deadbeef"</ETag></Part></CompleteMultipartUpload>` })).status).toBe(400);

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

    const page2 = await (await fetch(`${base}/bucket?list-type=2&prefix=prefix/&continuation-token=${encodeURIComponent(nextToken ?? '')}`)).text();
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

    const mismatchUploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(
      await (await fetch(`${base}/bucket/prefix/obj-c?uploads`, { method: 'POST' })).text(),
    )?.[1];
    expect((await fetch(`${base}/bucket/prefix/other-key?partNumber=1&uploadId=${mismatchUploadId}`, { method: 'PUT', body: 'x' })).status).toBe(404);
    expect((await fetch(`${base}/bucket/prefix/other-key?uploadId=${mismatchUploadId}`)).status).toBe(404);
    expect((await fetch(`${base}/bucket/prefix/other-key?uploadId=${mismatchUploadId}`, { method: 'DELETE' })).status).toBe(404);

    const chunkedPut = await fetch(`${base}/bucket/prefix/chunked`, {
      method: 'PUT',
      headers: { 'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' },
      body: '5;chunk-signature=0000\r\nhello\r\n0;chunk-signature=0000\r\n\r\n',
    });
    expect(chunkedPut.status).toBe(200);
    expect(await (await fetch(`${base}/bucket/prefix/chunked`)).text()).toBe('hello');
    expect((await fetch(`${base}/bucket/prefix/chunked`, { headers: { range: 'bytes=10-20' } })).status).toBe(416);
    expect((await fetch(`${base}/bucket/prefix/chunked`, { headers: { range: 'bytes=4-2' } })).status).toBe(416);
    expect((await fetch(`${base}/bucket/prefix/chunked`, { headers: { authorization: 'Bearer invalid-scheme' } })).status).toBe(403);
    expect((await fetch(`${base}/bucket/prefix/chunked`, { headers: { authorization: 'AWS4-HMAC-SHA256 Credential=bad' } })).status).toBe(403);
    expect((await fetch(`${base}/bucket/prefix/chunked`, { headers: { authorization: 'OSS key:sig' } })).status).toBe(200);
  });

  it('runs inside RAA confined offline sandbox with isolated loopback mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-celeborn-sandbox-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'target');
    const sourceRoot = join(root, 'source');
    await mkdir(join(cwd, 'target', 'debug'), { recursive: true });
    await mkdir(sourceRoot, { recursive: true });
    const command =
      'node "$RAA_ORACLE_ASSETS/oracle.ts" verify --target "$RAA_TARGET_PATH" --case remote-storage-s3-multipart --timeout 10000';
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
            network: 'loopback',
          },
        },
        checks: { offline: true },
      },
      celebornRoot,
    );
    const workerBin = join(cwd, 'target', 'debug', 'celeborn-worker');
    await writeFile(workerBin, `#!/bin/sh\nexec "${process.execPath}" "${referenceWorker}" "$@"\n`, 'utf8');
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
      'hdfs-range-bitmap-and-replication',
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
    expect(() => detectContainerRuntime(undefined, () => ({ status: 1, stdout: '', stderr: 'unavailable' }))).toThrow(/colima start --runtime containerd/);
    expect(() => runtimeSpecForId('invalid-runtime')).toThrow(/Unsupported container runtime/);

    expect(ensureHdfsImage(detected, undefined, 'x64')).toBe(DEFAULT_HDFS_IMAGE);
    expect(ensureHdfsImage(detected, 'custom/hadoop:3.3.6', 'arm64')).toBe('custom/hadoop:3.3.6');
    expect(ensureHdfsImage(detected, undefined, 'arm64', (_cmd, args) => {
      expect(args).toContain('inspect');
      return { status: 0, stdout: '[]', stderr: '' };
    })).toBe(ARM64_HDFS_IMAGE);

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

  it('lists live Master-Worker scenarios and validates qualify-live CLI arguments and proto packing', () => {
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
      'live-jvm-shuffle-client-interop',
      'live-bidirectional-mixed-replication',
    ]);

    const missingMode = spawnSync(process.execPath, [oracleScript, 'qualify-live', '--source', celebornRoot], { encoding: 'utf8' });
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
    const unpackedPair = decodePackedLocationsPair(encodePackedLocationsPair([primary]));
    expect(unpackedPair.primaryLocations).toHaveLength(1);
    expect(unpackedPair.primaryLocations[0]?.rpcPort).toBe(9001);
    expect(unpackedPair.primaryLocations[0]?.peer?.rpcPort).toBe(9101);

    const requestResp = decodeRequestSlotsResponse(
      encodeProto(PbRequestSlotsResponseSchema, {
        status: 0,
        workerResource: {
          '127.0.0.1:9001:9002:9003:9004': { primaryPartitions: [primary], replicaPartitions: [], networkLocation: '/default-rack' },
        },
      }),
    );
    expect(requestResp.status).toBe(0);
    expect(requestResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.primaryPartitions).toHaveLength(1);

    const packedResp = decodeRequestSlotsResponse(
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
    expect(packedResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.primaryPartitions[0]?.peer?.rpcPort).toBe(9101);
    expect(packedResp.workerResource['127.0.0.1:9001:9002:9003:9004']?.networkLocation).toBe('/rack-a');

    const stream = decodeProto(
      PbStreamHandlerSchema,
      encodeProto(PbStreamHandlerSchema, { streamId: 9007199254740993n, numChunks: 2, chunkOffsets: [0n, 4096n], fullPath: '/tmp/shuffle/0-0-0' }),
    );
    expect({ streamId: stream.streamId, numChunks: stream.numChunks, chunkOffsets: stream.chunkOffsets, fullPath: stream.fullPath }).toEqual({
      streamId: 9007199254740993n,
      numChunks: 2,
      chunkOffsets: [0n, 4096n],
      fullPath: '/tmp/shuffle/0-0-0',
    });

    expect(encodeProto(PbRequestSlotsSchema, { applicationId: 'app', shuffleId: 1, partitionIdList: [0, 1] }).length).toBeGreaterThan(0);
    expect(encodeProto(PbApplicationLostSchema, { appId: 'app' }).length).toBeGreaterThan(0);
    expect(encodeProto(PbUnregisterShuffleSchema, { appId: 'app', shuffleId: 1 }).length).toBeGreaterThan(0);
    expect(encodeProto(PbRegisterApplicationRequestSchema, { id: 'app', secret: 'sec' }).length).toBeGreaterThan(0);
    expect(decodeRequestSlotsResponse(encodeProto(PbRequestSlotsResponseSchema, { status: 6 })).status).toBe(6);
    expect(decodeProto(PbApplicationLostResponseSchema, encodeProto(PbApplicationLostResponseSchema, { status: 0 })).status).toBe(0);
    expect(decodeProto(PbUnregisterShuffleResponseSchema, encodeProto(PbUnregisterShuffleResponseSchema, { status: 0 })).status).toBe(0);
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
    expect(decodeProto(PbRegisterApplicationResponseSchema, encodeProto(PbRegisterApplicationResponseSchema, { status: true })).status).toBe(true);
  });

  it('lists Garage S3 scenarios, validates qualify-s3 CLI, and builds Garage config, container specs, and SigV4 headers', () => {
    const listed = spawnSync(process.execPath, [oracleScript, 'list', '--s3'], { encoding: 'utf8' });
    expect(listed.status).toBe(0);
    expect(listed.stdout.trim().split('\n')).toEqual(S3_SCENARIO_IDS);
    expect(S3_SCENARIO_IDS).toEqual([
      's3-garage-reduce-multipart-and-expiry',
      's3-garage-memory-eviction-to-s3',
    ]);

    const missingTarget = spawnSync(process.execPath, [oracleScript, 'qualify-s3'], { encoding: 'utf8' });
    expect(missingTarget.status).toBe(2);
    expect(missingTarget.stderr).toContain('--certify-jvm');

    const badCase = spawnSync(
      process.execPath,
      [oracleScript, 'qualify-s3', '--certify-jvm', '--source', celebornRoot, '--case', 'no-such-s3-case'],
      { encoding: 'utf8' },
    );
    expect(badCase.status).toBe(2);
    expect(badCase.stderr).toContain('Unknown S3 oracle case');

    const toml = buildGarageConfigToml({
      s3Port: 3900,
      rpcPort: 3901,
      adminPort: 3903,
      rpcSecret: 'deadbeef'.repeat(8),
      adminToken: 'tok123',
      region: 'garage',
    });
    expect(toml).toContain('db_engine = "sqlite"');
    expect(toml).toContain('replication_factor = 1');
    expect(toml).toContain('s3_region = "garage"');
    expect(toml).toContain('api_bind_addr = "0.0.0.0:3900"');

    const spec = buildGarageContainerSpec({
      runtime: runtimeSpecForId('docker'),
      containerName: 'garage-test',
      configPath: '/tmp/garage.toml',
      s3Port: 3900,
      rpcPort: 3901,
      adminPort: 3903,
    });
    expect(spec.image).toBe(DEFAULT_GARAGE_IMAGE);
    expect(spec.endpoint).toBe('http://127.0.0.1:3900');
    expect(spec.runArgs).toContain('/tmp/garage.toml:/etc/garage.toml:ro');

    expect(parseGarageNodeId('ID                Hostname  Address\n563e1acb825101a0  garage    127.0.0.1:3901\n')).toBe('563e1acb825101a0');
    expect(parseGarageKeyOutput('Key ID: GK12345\nSecret key: 99aabbcc\n')).toEqual({
      accessKey: 'GK12345',
      secretKey: '99aabbcc',
    });
    expect(normalizeS3Key('s3a://celeborn-oracle/shuffle/app-1/0-0-0', 'celeborn-oracle')).toBe('shuffle/app-1/0-0-0');
    expect(normalizeS3Key('/celeborn-oracle/shuffle/a', 'celeborn-oracle')).toBe('shuffle/a');

    const headers = signAwsV4Headers({
      method: 'GET',
      url: new URL('http://127.0.0.1:3900/celeborn-oracle?list-type=2&prefix=shuffle%2F'),
      region: 'garage',
      accessKey: 'GK12345',
      secretKey: '99aabbcc',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(headers['x-amz-date']).toBe('20260101T000000Z');
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=GK12345\/20260101\/garage\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );

    const verified = verifyAwsV4Request({
      method: 'GET',
      rawUrl: '/celeborn-oracle?list-type=2&prefix=shuffle%2F',
      headers: { host: '127.0.0.1:3900', ...headers },
      rawBody: Buffer.alloc(0),
      credentials: { GK12345: '99aabbcc' },
    });
    expect(verified).toEqual({ ok: true, accessKey: 'GK12345', region: 'garage', service: 's3' });

    const tampered = verifyAwsV4Request({
      method: 'GET',
      rawUrl: '/celeborn-oracle?list-type=2&prefix=shuffle%2F',
      headers: { host: '127.0.0.1:3900', ...headers },
      rawBody: Buffer.alloc(0),
      credentials: { GK12345: 'wrong-secret' },
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe('SignatureDoesNotMatch');

    const badPayload = verifyAwsV4Request({
      method: 'PUT',
      rawUrl: '/celeborn-oracle/obj',
      headers: {
        host: '127.0.0.1:3900',
        ...signAwsV4Headers({
          method: 'PUT',
          url: new URL('http://127.0.0.1:3900/celeborn-oracle/obj'),
          region: 'garage',
          accessKey: 'GK12345',
          secretKey: '99aabbcc',
          payload: Buffer.from('expected'),
        }),
      },
      rawBody: Buffer.from('tampered'),
      credentials: { GK12345: '99aabbcc' },
    });
    expect(badPayload.ok).toBe(false);
    if (!badPayload.ok) expect(badPayload.code).toBe('XAmzContentSHA256Mismatch');
  });

  it('rejects corrupted Java serialVersionUID and serialization flags in rpc-envelope', () => {
    const cases: ReadonlyArray<readonly [string, Buffer]> = [
      ['org.apache.celeborn.common.network.protocol.TransportMessage', encodeJavaTransportMessage(1, Buffer.from([1, 2]))],
      ['org.apache.celeborn.common.rpc.netty.RpcEndpointVerifier$CheckExistence', encodeJavaCheckExistence('WorkerEndpoint')],
      ['java.lang.Boolean', encodeJavaBoolean(true)],
    ];
    for (const [className, valid] of cases) {
      expect(() => decodeJavaObject(valid)).not.toThrow();
      const idx = valid.indexOf(Buffer.from(className, 'utf8'));
      expect(idx).toBeGreaterThan(0);

      const badSuid = Buffer.from(valid);
      badSuid[idx + className.length] ^= 0xff;
      expect(() => decodeJavaObject(badSuid)).toThrow(/Invalid serialVersionUID/);

      const badFlags = Buffer.from(valid);
      badFlags[idx + className.length + 8] = 0x04;
      expect(() => decodeJavaObject(badFlags)).toThrow(/Invalid serialization flags/);
    }
  });
});
