import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseConfig } from '../../../../src/config.ts';
import { runInSandbox } from '../../../../src/verification/sandbox.ts';
import { selectOracleServices } from '../../../../src/verification/services.ts';
import { createClusterHarness } from '../harness/cluster.ts';
import { allocateFreePort, releasePorts } from '../harness/listeners.ts';
import { countOpenFds, countProcessRssBytes } from '../scenarios/resource.ts';
import {
  ALL_SCENARIO_IDS,
  CORE_SCENARIO_IDS,
  HDFS_SCENARIO_IDS,
  S3_SCENARIO_IDS,
} from '../scenarios/index.ts';

const celebornRoot = resolve('examples/celeborn-worker');
const oracleScript = join(celebornRoot, 'oracle', 'oracle.ts');

function runOracle(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [oracleScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

async function createStubTarget(profile: 'debug' | 'release' = 'debug') {
  const root = await mkdtemp(join(tmpdir(), 'raa-celeborn-target-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'target');
  const binDir = join(target, 'target', profile);
  await mkdir(binDir, { recursive: true });
  const binary = join(binDir, 'celeborn-worker');
  await writeFile(binary, '#!/bin/sh\nexit 1\n', 'utf8');
  await chmod(binary, 0o755);
  return { root, target, binary };
}

describe('protocol-native Celeborn 0.7.0 oracle', () => {
  it('parses examples/celeborn-worker/migration.config.json cleanly with unified verify, loopback confinement, and host services', async () => {
    const raw = JSON.parse(await readFile(join(celebornRoot, 'migration.config.json'), 'utf8')) as unknown;
    const spec = parseConfig(raw, celebornRoot);
    expect(spec.name).toBe('celeborn-worker-rs');
    expect(spec.target.oracle?.confinement).toBe('confined');
    expect(spec.target.oracle?.network).toBe('loopback');
    expect(spec.target.oracle?.loopbackListeners).toBeUndefined();
    expect(spec.target.oracle?.command).toContain('verify');
    expect(spec.target.oracle?.command).toContain('$RAA_SOURCE_PATH');
    expect(spec.target.oracle?.command).not.toContain('--release');
    expect(spec.target.oracle?.command).not.toContain('--profile release');
    expect(spec.target.oracle?.readablePaths).toEqual([resolve('node_modules')]);
    expect(spec.target.oracle?.services?.map(service => service.name)).toEqual(['hdfs', 's3']);
    const services = spec.target.oracle?.services ?? [];
    expect(selectOracleServices(services, 'core').map(service => service.name)).toEqual([]);
    for (const id of CORE_SCENARIO_IDS) {
      expect(selectOracleServices(services, id).map(service => service.name)).toEqual([]);
    }
    for (const id of HDFS_SCENARIO_IDS) {
      expect(selectOracleServices(services, id).map(service => service.name)).toEqual(['hdfs']);
    }
    for (const id of S3_SCENARIO_IDS) {
      expect(selectOracleServices(services, id).map(service => service.name)).toEqual(['s3']);
    }
    expect(spec.budgets.maxRepairAttempts).toBe(15);
  });

  it('lists all live-only scenarios and honors --suite and RAA_ORACLE_FILTER', () => {
    const all = runOracle(['list']);
    expect(all.status, `${all.stdout}\n${all.stderr}`).toBe(0);
    expect(all.stdout.trim().split('\n')).toEqual(ALL_SCENARIO_IDS);
    expect(CORE_SCENARIO_IDS.length).toBeGreaterThan(25);
    expect(CORE_SCENARIO_IDS).toContain('resource-bounds-backpressure-and-cleanup');
    expect(CORE_SCENARIO_IDS).toContain('map-partition-master-interop');
    expect(HDFS_SCENARIO_IDS.length).toBeGreaterThan(0);
    expect(S3_SCENARIO_IDS.length).toBeGreaterThan(0);

    const coreList = runOracle(['list', '--suite', 'core']);
    expect(coreList.status).toBe(0);
    expect(coreList.stdout.trim().split('\n')).toEqual(CORE_SCENARIO_IDS);

    const filteredSuite = runOracle(['list'], { RAA_ORACLE_FILTER: 's3' });
    expect(filteredSuite.status).toBe(0);
    expect(filteredSuite.stdout.trim().split('\n')).toEqual(S3_SCENARIO_IDS);

    const filteredCase = runOracle(['list'], { RAA_ORACLE_FILTER: 'hdfs-reduce-push-commit-read' });
    expect(filteredCase.status).toBe(0);
    expect(filteredCase.stdout.trim().split('\n')).toEqual(['hdfs-reduce-push-commit-read']);

    const filteredClientCase = runOracle(['list'], { RAA_ORACLE_FILTER: 'hdfs-reduce-push-commit-read:jvm' });
    expect(filteredClientCase.status).toBe(0);
    expect(filteredClientCase.stdout.trim().split('\n')).toEqual(['hdfs-reduce-push-commit-read']);

    const badFilter = runOracle(['list'], { RAA_ORACLE_FILTER: 'no-such-scenario' });
    expect(badFilter.status).toBe(2);
    expect(badFilter.stderr).toContain('Unknown oracle case');
  });

  it('allocates collision-free ports below OS ephemeral range and releases them cleanly', async () => {
    const allocated = await Promise.all(Array.from({ length: 64 }, () => allocateFreePort()));
    try {
      expect(new Set(allocated).size).toBe(64);
      for (const port of allocated) {
        expect(port).toBeGreaterThanOrEqual(20000);
        expect(port).toBeLessThanOrEqual(32767);
      }
    } finally {
      releasePorts(allocated);
    }
  });

  it('validates oracle and services CLI arguments without launching containers or JVMs', async () => {
    const { root, target } = await createStubTarget('release');
    const missing = runOracle(['verify', '--target', join(root, 'missing-target')]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('Missing Celeborn Worker executable');

    const wrongProfile = runOracle(['verify', '--target', target, '--profile', 'debug']);
    expect(wrongProfile.status).toBe(2);
    expect(wrongProfile.stderr).toContain('Missing Celeborn Worker executable');

    const missingSource = runOracle(['verify', '--target', target, '--profile', 'release']);
    expect(missingSource.status).toBe(2);
    expect(missingSource.stderr).toContain('--source');

    const unknown = runOracle(['verify', '--target', target, '--profile', 'release', '--case', 'does-not-exist']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('Unknown oracle case');

    const badSuite = runOracle(['verify', '--target', target, '--profile', 'release', '--suite', 'live']);
    expect(badSuite.status).toBe(2);
    expect(badSuite.stderr).toContain('Invalid --suite');

    const badClient = runOracle(['verify', '--target', target, '--profile', 'release', '--client', 'bogus']);
    expect(badClient.status).toBe(2);
    expect(badClient.stderr).toContain('Invalid --client');
    expect(badClient.stderr).toContain('jvm, wire, both');

    const help = runOracle(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--client <jvm|wire|both>');

    const mixedRequiresRust = runOracle([
      'certify-jvm',
      '--source',
      celebornRoot,
      '--case',
      'bidirectional-mixed-replication',
    ]);
    expect(mixedRequiresRust.status).toBe(2);
    expect(mixedRequiresRust.stderr).toContain('--target');

    const servicesScript = join(celebornRoot, 'oracle', 'services.ts');
    const servicesHelp = spawnSync(process.execPath, [servicesScript, '--help'], { encoding: 'utf8' });
    expect(servicesHelp.status).toBe(0);
    expect(servicesHelp.stdout).toContain('services.ts <hdfs|s3>');

    const unknownService = spawnSync(process.execPath, [servicesScript, 'bogus'], { encoding: 'utf8' });
    expect(unknownService.status).toBe(1);
    expect(unknownService.stderr).toContain('Unknown service');
  });

  it('runs oracle assets inside RAA confined offline sandbox with isolated loopback mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-celeborn-sandbox-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'target');
    const sourceRoot = join(root, 'source');
    await mkdir(cwd, { recursive: true });
    await mkdir(sourceRoot, { recursive: true });
    const probeScript = join(sourceRoot, 'loopback-probe.mjs');
    await writeFile(
      probeScript,
      [
        "import http from 'node:http';",
        "import { writeFileSync } from 'node:fs';",
        "import { pathToFileURL } from 'node:url';",
        "import { join } from 'node:path';",
        'const assets = process.env.RAA_ORACLE_ASSETS;',
        "const { allocateFreePort, releasePorts } = await import(pathToFileURL(join(assets, 'harness', 'listeners.ts')).href);",
        "const { validateWorkerApi } = await import(pathToFileURL(join(assets, 'client', 'session.ts')).href);",
        "const { encodeRoaringBitmap, decodeRoaringBitmap } = await import(pathToFileURL(join(assets, 'wire', 'batch.ts')).href);",
        'if (!validateWorkerApi("GET /api/v1/applications", { applications: ["a1"] }).ok) process.exit(2);',
        'if (!decodeRoaringBitmap(encodeRoaringBitmap([7])).has(7)) process.exit(3);',
        'let writeBlocked = false;',
        'try { writeFileSync(join(assets, "..", "..", "..", "node_modules", ".raa-ro-probe"), "x"); } catch { writeBlocked = true; }',
        'if (!writeBlocked) process.exit(4);',
        'const port = await allocateFreePort();',
        "const server = http.createServer((_req, res) => res.end('ok'));",
        "await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });",
        'try {',
        '  const res = await fetch(`http://127.0.0.1:${port}/probe`);',
        '  if (res.status !== 200) process.exit(1);',
        '  console.log("SANDBOX_LOOPBACK_OK");',
        '} finally {',
        '  await new Promise(resolve => server.close(resolve));',
        '  releasePorts([port]);',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    const command = 'node "$RAA_SOURCE_PATH/loopback-probe.mjs"';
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
            readablePaths: ['../../node_modules'],
            network: 'loopback',
          },
        },
        checks: { offline: true },
      },
      celebornRoot,
    );

    await runInSandbox(spec, { cwd, sourceRoot, signal: new AbortController().signal }, async job => {
      const result = await job.exec(command, {}, { oracle: true });
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain('SANDBOX_LOOPBACK_OK');
    });
  });

  it('streams >32 KiB worker logs untruncated directly to scenarioLogDir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-celeborn-stream-logs-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const logDir = join(root, 'scenario-logs');
    const scriptPath = join(root, 'noisy-worker.mjs');
    await writeFile(
      scriptPath,
      [
        "process.stdout.write('HEAD_MARK_' + 'A'.repeat(45000) + '_TAIL_MARK\\n');",
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );
    const cluster = createClusterHarness({
      subjectKind: 'rust',
      target: root,
      binary: process.execPath,
      timeoutMs: 5000,
      scenarioLogDir: logDir,
      workerLauncher: (_args, env) => ({
        command: process.execPath,
        args: [scriptPath],
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    });
    const worker = await cluster.startWorker({
      id: 'noisy',
      waitForRegister: false,
      extraProps: { 'celeborn.master.endpoints': '127.0.0.1:9097' },
    });
    await worker.exitPromise;
    await cluster.cleanup();
    const persisted = await readFile(join(logDir, 'noisy.log'), 'utf8');
    expect(persisted.length).toBeGreaterThan(45_000);
    expect(persisted).toContain('HEAD_MARK_');
    expect(persisted).toContain('_TAIL_MARK');
  });

  it('measures open file descriptors and RSS for the current process on supported POSIX hosts', async () => {
    const fds = await countOpenFds(process.pid);
    const rss = await countProcessRssBytes(process.pid);
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect(fds).not.toBeNull();
      expect(fds!).toBeGreaterThan(0);
      expect(rss).not.toBeNull();
      expect(rss!).toBeGreaterThan(0);
    }
    expect(await countOpenFds(undefined)).toBeNull();
    expect(await countProcessRssBytes(undefined)).toBeNull();
  });
});
