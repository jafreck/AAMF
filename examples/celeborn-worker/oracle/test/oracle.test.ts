import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect as netConnect, createServer as netCreateServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseConfig } from '../../../../src/config.ts';
import { runInSandbox } from '../../../../src/verification/sandbox.ts';
import { createFdBridge } from '../fd-bridge.mjs';
import { startMockS3 } from '../mock-s3.mjs';
import { lz4DecompressRawBlock } from '../protocol.mjs';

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

async function createWorkerTarget() {
  const root = await mkdtemp(join(tmpdir(), 'aamf-celeborn-target-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'target');
  const binDir = join(target, 'target', 'debug');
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
  ['map-partition-credit-flow', 'bad-map-filter', 'leaked subpartition 0 payload'],
  ['replication-two-workers', 'drop-replica', 'worker2 replica'],
  ['crash-recovery-durability', 'drop-recovery', 'recovery metadata'],
  ['tls-pkcs12-transport', 'skip-mtls', 'untrusted client certificate'],
  ['sasl-digest-md5-enforcement', 'accept-unauth-sasl', 'Unauthenticated PushData'],
  ['rest-v1-legacy-and-metrics', 'bad-rest', '/api/v1/workers rpcPort mismatch'],
  ['rest-v1-legacy-and-metrics', 'bad-metrics', 'metrics_WriteDataSuccessCount_Count'],
  ['remote-storage-s3-multipart', 'skip-s3', 'Expected S3 objects uploaded'],
  ['ha-master-failover-and-expiry', 'skip-expired-cleanup', 'expired shuffle'],
  ['listener-handoff-and-malformed-input', 'bad-register-port', 'PbRegisterWorker'],
];

describe('protocol-native Celeborn 0.7.0 oracle', () => {
  it('parses examples/celeborn-worker/migration.config.json cleanly', async () => {
    const raw = JSON.parse(await readFile(join(celebornRoot, 'migration.config.json'), 'utf8')) as unknown;
    const spec = parseConfig(raw, celebornRoot);
    expect(spec.name).toBe('celeborn-worker-rs');
    expect(spec.target.oracle?.differentialCommand).toBeUndefined();
    expect(spec.target.oracle?.loopbackListeners?.length).toBeGreaterThanOrEqual(21);
  });

  it('passes all 16 behavioral parity scenarios in a single non-fail-fast verify run', async () => {
    const { target } = await createWorkerTarget();
    const res = runOracle(['verify', '--target', target]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('16 passed, 0 failed');
    for (const id of [
      'listener-handoff-and-malformed-input',
      'settings-validation',
      'reduce-push-commit-fetch-none',
      'reduce-compression-lz4-zstd',
      'reduce-sort-subrange-fetch',
      'reduce-split-revive-lifecycle',
      'map-partition-credit-flow',
      'memory-hdd-ssd-tiering',
      'replication-two-workers',
      'crash-recovery-durability',
      'ha-master-failover-and-expiry',
      'graceful-drain-active-slot',
      'tls-pkcs12-transport',
      'sasl-digest-md5-enforcement',
      'rest-v1-legacy-and-metrics',
      'remote-storage-s3-multipart',
    ]) {
      expect(res.stdout).toContain(`PASS [${id}]`);
    }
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

  it('preserves in-flight responses across TCP half-close in fd-bridge', async () => {
    const listener = netCreateServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      listener.once('error', rejectListen);
      listener.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP listener address');
    const fd = Reflect.get(Reflect.get(listener, '_handle') as object, 'fd') as number;
    const bridge = await createFdBridge([fd]);
    listener.close();
    onTestFinished(() => bridge.close());

    bridge.onConnection(0, socket => {
      const reqChunks: Buffer[] = [];
      socket.on('data', chunk => reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      socket.on('end', () => {
        const reqText = Buffer.concat(reqChunks).toString('utf8');
        socket.end(`echo:${reqText}`);
      });
    });

    const response = await new Promise<string>((resolveResp, rejectResp) => {
      const client = netConnect({ host: '127.0.0.1', port: addr.port });
      const chunks: Buffer[] = [];
      client.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      client.on('end', () => resolveResp(Buffer.concat(chunks).toString('utf8')));
      client.on('error', rejectResp);
      client.end('half-close-request');
    });
    expect(response).toBe('echo:half-close-request');
  });

  it('runs inside AAMF confined offline sandbox with inherited loopback listeners', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-celeborn-sandbox-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'target');
    const sourceRoot = join(root, 'source');
    await mkdir(join(cwd, 'target', 'debug'), { recursive: true });
    await mkdir(sourceRoot, { recursive: true });
    const command =
      'node "$AAMF_ORACLE_ASSETS/oracle.mjs" verify --target "$AAMF_TARGET_PATH" --case remote-storage-s3-multipart --timeout 10000';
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
});
