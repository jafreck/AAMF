import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeAll, expect, it, onTestFinished } from 'vitest';
import { parseConfig } from '../../../../src/config.ts';
import { runInSandbox } from '../../../../src/verification/sandbox.ts';

async function oracleSandboxFixture(oracle: {
  command: string;
  assetsPath: string;
  loopbackListeners: { name: string; host: '127.0.0.1' }[];
}) {
  const root = await mkdtemp(join(tmpdir(), 'aamf-celeborn-oracle-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'target');
  const sourceRoot = join(root, 'source');
  await mkdir(cwd, { recursive: true });
  await mkdir(sourceRoot, { recursive: true });
  const spec = parseConfig({
    name: 'celeborn-oracle-test',
    stateDir: join(root, 'state'),
    source: { path: sourceRoot, languages: ['scala'] },
    target: { path: cwd, language: 'rust', oracle },
    checks: { offline: true },
  }, root);
  async function put(relPath: string, content: string) {
    const dest = join(cwd, relPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, 'utf8');
  }
  return { spec, put, env: { cwd, sourceRoot, signal: new AbortController().signal } };
}

const celeborn = resolve('examples/celeborn-worker');
const celebornOracle = join(celeborn, 'oracle', 'oracle.mjs');
const baselineBundle = join(celeborn, 'oracle', 'baseline.tar');

beforeAll(() => {
  if (!existsSync(baselineBundle)) {
    throw new Error(`Missing Celeborn oracle baseline bundle at ${baselineBundle}`);
  }
});

function celebornCommand(args: string[], env: NodeJS.ProcessEnv = {}, input?: string, cwd?: string) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8', env: { ...process.env, ...env }, input, cwd,
  });
}

async function writeCargoWorkspace(target: string) {
  await mkdir(join(target, 'crates', 'worker', 'src'), { recursive: true });
  await writeFile(join(target, 'Cargo.toml'), '[workspace]\nmembers = ["crates/worker"]\nresolver = "2"\n');
  await writeFile(join(target, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "worker"\nversion = "0.1.0"\n');
  await writeFile(join(target, 'crates', 'worker', 'Cargo.toml'),
    '[package]\nname = "worker"\nversion = "0.1.0"\nedition = "2021"\n');
}

it('replays the frozen Celeborn JVM control, rejects a mutated response, and refuses unknown units', async () => {
  const root = await mkdtemp(resolve('.celeborn-oracle-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const target = join(root, 'target');
  await writeCargoWorkspace(target);
  const cargoTarget = join(root, 'cargo-target');
  await mkdir(join(cargoTarget, 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(cargoTarget, 'debug', 'celeborn-worker'));
  await chmod(join(cargoTarget, 'debug', 'celeborn-worker'), 0o755);
  const listenerHost = join(celeborn, 'oracle', 'test', 'listener-host.mjs');
  const cargoEnv = { CARGO_TARGET_DIR: cargoTarget };

  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', baselineBundle, '--baseline', baseline]);
  expect(captured.status, captured.stderr).toBe(0);

  const fixtureCase = 'worker-reduce-push-commit-fetch';
  const clean = celebornCommand([listenerHost, celebornOracle, 'differential', '--case', fixtureCase,
    '--target', target, '--baseline', baseline], {
    ...cargoEnv, CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase,
  });
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain(fixtureCase);
  expect(clean.stdout).toContain('17 transcript events matched');
  expect(clean.stdout).not.toContain('AAMF_ORACLE_FINDINGS_V1');

  const mutated = celebornCommand([listenerHost, celebornOracle, 'differential', '--case', fixtureCase,
    '--target', target, '--baseline', baseline], {
    ...cargoEnv, CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase, CELEBORN_FIXTURE_MUTATION: '1',
  });
  expect(mutated.status).toBe(1);
  expect(mutated.stderr).toContain('response mismatch at event 15');
  const markers = mutated.stdout.split('\n').filter(line => line.startsWith('AAMF_ORACLE_FINDINGS_V1 '));
  expect(markers).toHaveLength(1);
  const { findings } = JSON.parse(markers[0].slice('AAMF_ORACLE_FINDINGS_V1 '.length));
  expect(findings).toHaveLength(1);
  const [finding] = findings;
  expect(finding.id).toBe('oracle-mismatch.worker-reduce-push-commit-fetch.transcript');
  expect(finding.severity).toBe('major');
  expect(finding.category).toBe('behavior');
  expect(finding.message).toContain('response mismatch at event 15');
  expect(finding.repairPaths).toEqual(['Cargo.toml', 'Cargo.lock', 'crates/worker', 'crates/worker/Cargo.toml']);
  for (const repairPath of finding.repairPaths) {
    expect(repairPath).not.toBe('.');
    expect(existsSync(join(target, repairPath))).toBe(true);
  }

  const missing = celebornCommand([listenerHost, celebornOracle, 'differential', '--target', join(root, 'missing'), '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline, CARGO_TARGET_DIR: join(root, 'missing-target'),
  });
  expect(missing.status).toBe(2);
  expect(missing.stdout).not.toContain('AAMF_ORACLE_FINDINGS_V1');

  const unknown = celebornCommand([listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit', '--package', 'x',
    '--unit-path', 'x', '--target', target, '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase,
  });
  expect(unknown.status).toBe(2);
  expect(unknown.stderr).toContain('Unknown oracle unit');

  const unit = celebornCommand([listenerHost, celebornOracle, 'unit', '--unit', 'worker-push', '--package', 'worker-push',
    '--unit-path', 'crates/worker-push', '--target', target, '--baseline', baseline], {
    ...cargoEnv, CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase,
  });
  expect(unit.status, unit.stderr).toBe(0);
  expect(unit.stdout).toContain('10 transcript events matched');
});

it('replays the compression cases from the frozen JVM baseline', async () => {
  const root = await mkdtemp(resolve('.celeborn-cases-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const target = join(root, 'target');
  await writeCargoWorkspace(target);
  await mkdir(join(target, 'target', 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(target, 'target', 'debug', 'celeborn-worker'));
  await chmod(join(target, 'target', 'debug', 'celeborn-worker'), 0o755);
  const listenerHost = join(celeborn, 'oracle', 'test', 'listener-host.mjs');
  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', baselineBundle, '--baseline', baseline]);
  expect(captured.status, captured.stderr).toBe(0);
  for (const caseId of ['worker-reduce-push-commit-fetch-lz4', 'worker-reduce-push-commit-fetch-zstd']) {
    const added = celebornCommand([listenerHost, celebornOracle, 'differential', '--case', caseId,
      '--target', target, '--baseline', baseline], {
      CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: caseId,
    });
    expect(added.status, added.stderr).toBe(0);
  }
});

it('replays the sorting and credit-stream cases from the frozen JVM baseline', async () => {
  const root = await mkdtemp(resolve('.celeborn-cases-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const target = join(root, 'target');
  await writeCargoWorkspace(target);
  await mkdir(join(target, 'target', 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(target, 'target', 'debug', 'celeborn-worker'));
  await chmod(join(target, 'target', 'debug', 'celeborn-worker'), 0o755);
  const listenerHost = join(celeborn, 'oracle', 'test', 'listener-host.mjs');
  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', baselineBundle, '--baseline', baseline]);
  expect(captured.status, captured.stderr).toBe(0);
  for (const caseId of ['worker-reduce-sort-range-fetch', 'worker-map-credit-stream-fetch']) {
    const added = celebornCommand([listenerHost, celebornOracle, 'differential', '--case', caseId,
      '--target', target, '--baseline', baseline], {
      CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: caseId,
    });
    expect(added.status, added.stderr).toBe(0);
  }
  const creditMutation = celebornCommand([listenerHost, celebornOracle, 'differential',
    '--case', 'worker-map-credit-stream-fetch', '--target', target, '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline,
    CELEBORN_FIXTURE_CASE: 'worker-map-credit-stream-fetch',
    CELEBORN_FIXTURE_MUTATION: '1',
  });
  expect(creditMutation.status).toBe(1);
});

async function captureCelebornShapeFixture() {
  const root = await mkdtemp(resolve('.celeborn-shape-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const target = join(root, 'target');
  await writeCargoWorkspace(target);
  await mkdir(join(target, 'target', 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(target, 'target', 'debug', 'celeborn-worker'));
  await chmod(join(target, 'target', 'debug', 'celeborn-worker'), 0o755);
  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', baselineBundle, '--baseline', baseline]);
  expect(captured.status, captured.stderr).toBe(0);
  return { root, baseline, target, listenerHost: join(celeborn, 'oracle', 'test', 'listener-host.mjs') };
}

type CelebornShapeFixture = Awaited<ReturnType<typeof captureCelebornShapeFixture>>;

function replayShapeFixture(context: CelebornShapeFixture, caseId: string, mutation = '') {
  return celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', caseId,
    '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline,
    CELEBORN_FIXTURE_CASE: caseId,
    ...(mutation ? { CELEBORN_FIXTURE_MUTATION: mutation } : {}),
  });
}

it('replays Worker REST exchanges and rejects a one-byte response mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-rest-endpoints');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('5 HTTP exchanges matched');
  const mutated = replayShapeFixture(context, 'worker-rest-endpoints', 'http');
  expect(mutated.status).toBe(1);
  expect(mutated.stderr).toContain('HTTP GET /ping body differs from the JVM control');
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-rest',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-rest-endpoints',
  });
  expect(unit.status, unit.stderr).toBe(0);
  expect(unit.stdout).toContain('5 HTTP exchanges matched');
});

it('replays selected Worker metrics and rejects a one-byte metric value mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-metrics');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('19 metric samples matched');
  const mutated = replayShapeFixture(context, 'worker-metrics', 'metrics');
  expect(mutated.status).toBe(1);
  expect(mutated.stderr).toContain('expected 3');
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-metrics',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-metrics',
  });
  expect(unit.status, unit.stderr).toBe(0);
  expect(unit.stdout).toContain('19 metric samples matched');
});

it('replays memory-HDD eviction evidence and rejects HTTP and metric mutations', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-memory-hdd-tiering');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('5 HTTP exchanges matched');
  expect(clean.stdout).toContain('19 metric samples matched');
  expect(replayShapeFixture(context, 'worker-memory-hdd-tiering', 'http').status).toBe(1);
  expect(replayShapeFixture(context, 'worker-memory-hdd-tiering', 'metrics').status).toBe(1);
});

it('fails closed for missing shape fixtures and explicitly unimplemented categories', async () => {
  const context = await captureCelebornShapeFixture();
  const missing = celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', 'worker-rest-endpoints',
    '--target', join(context.root, 'missing'), '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-rest-endpoints',
  });
  expect(missing.status).toBe(2);
  const unknown = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit',
    '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-rest-endpoints',
  });
  expect(unknown.status).toBe(2);
  expect(unknown.stderr).toContain('Unknown oracle unit');
  for (const category of ['worker-remote-storage']) {
    const unimplementedUnit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', category,
      '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
      CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-rest-endpoints',
    });
    expect(unimplementedUnit.status).toBe(2);
    expect(unimplementedUnit.stderr).toContain('explicitly unimplemented');
    const unimplementedCase = celebornCommand([context.listenerHost, celebornOracle, 'differential',
      '--case', category, '--target', context.target, '--baseline', context.baseline], {
      CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-rest-endpoints',
    });
    expect(unimplementedCase.status).toBe(2);
    expect(unimplementedCase.stderr).toContain('explicitly unimplemented');
  }
});

it('replays the REST case under confined offline verification with inherited loopback listeners', async () => {
  const context = await captureCelebornShapeFixture();
  const assets = join(celeborn, 'oracle');
  const command = 'node "$AAMF_ORACLE_ASSETS/oracle.mjs" differential --case worker-rest-endpoints --target "$AAMF_TARGET_PATH" --bundle "$AAMF_ORACLE_ASSETS/baseline.tar"';
  const { spec, put, env } = await oracleSandboxFixture({
    command,
    assetsPath: assets,
    loopbackListeners: [
      { name: 'master-rpc', host: '127.0.0.1' },
      { name: 'worker-rpc', host: '127.0.0.1' },
      { name: 'worker-push', host: '127.0.0.1' },
      { name: 'worker-fetch', host: '127.0.0.1' },
      { name: 'worker-replicate', host: '127.0.0.1' },
      { name: 'worker-http', host: '127.0.0.1' },
    ],
  });
  await put('target/debug/celeborn-worker', await readFile(join(assets, 'test', 'fixture-worker.py'), 'utf8'));
  await chmod(join(env.cwd, 'target', 'debug', 'celeborn-worker'), 0o755);
  await runInSandbox(spec, env, async job => {
    const result = await job.exec(command, {
      CELEBORN_FIXTURE_BASELINE: context.baseline,
      CELEBORN_FIXTURE_CASE: 'worker-rest-endpoints',
    }, { oracle: true, readableRoots: [context.baseline] });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('5 HTTP exchanges matched');
  });
});

it('replays the dual-worker replication case and rejects a response mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-replication');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('2 worker startup registrations observed');
  expect(clean.stdout).toContain('29 transcript events matched');
  expect(clean.stdout).toContain('worker1 storage matched');
  expect(clean.stdout).toContain('worker2 storage matched');
  const mutated = replayShapeFixture(context, 'worker-replication', '1');
  expect(mutated.status).toBe(1);
  expect(mutated.stderr).toContain('response mismatch');
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-replication',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-replication',
  });
  expect(unit.status, unit.stderr).toBe(0);
  expect(unit.stdout).toContain('29 transcript events matched');
  const missing = celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', 'worker-replication',
    '--target', join(context.root, 'missing'), '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-replication',
  });
  expect(missing.status).toBe(2);
  const unknown = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit',
    '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-replication',
  });
  expect(unknown.status).toBe(2);
});

it('replays the graceful drain case and rejects an exit-code mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-drain');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('2 HTTP exchanges matched');
  expect(clean.stdout).toContain('drain request, shutdown status and exit matched');
  const mutated = replayShapeFixture(context, 'worker-drain', 'drain');
  expect(mutated.status).toBe(1);
  expect(mutated.stderr).toContain('drain exit');
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-drain',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-drain',
  });
  expect(unit.status, unit.stderr).toBe(0);
  expect(unit.stdout).toContain('drain request, shutdown status and exit matched');
  const missing = celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', 'worker-drain',
    '--target', join(context.root, 'missing'), '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-drain',
  });
  expect(missing.status).toBe(2);
  const unknown = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit',
    '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-drain',
  });
  expect(unknown.status).toBe(2);
});

it('replays the replication case under confined offline verification with inherited loopback listeners', async () => {
  const context = await captureCelebornShapeFixture();
  const assets = join(celeborn, 'oracle');
  const command = 'node "$AAMF_ORACLE_ASSETS/oracle.mjs" differential --case worker-replication --target "$AAMF_TARGET_PATH" --bundle "$AAMF_ORACLE_ASSETS/baseline.tar"';
  const { spec, put, env } = await oracleSandboxFixture({
    command,
    assetsPath: assets,
    loopbackListeners: [
      { name: 'master-rpc', host: '127.0.0.1' },
      { name: 'worker1-rpc', host: '127.0.0.1' },
      { name: 'worker1-push', host: '127.0.0.1' },
      { name: 'worker1-fetch', host: '127.0.0.1' },
      { name: 'worker1-replicate', host: '127.0.0.1' },
      { name: 'worker1-http', host: '127.0.0.1' },
      { name: 'worker2-rpc', host: '127.0.0.1' },
      { name: 'worker2-push', host: '127.0.0.1' },
      { name: 'worker2-fetch', host: '127.0.0.1' },
      { name: 'worker2-replicate', host: '127.0.0.1' },
      { name: 'worker2-http', host: '127.0.0.1' },
    ],
  });
  await put('target/debug/celeborn-worker', await readFile(join(assets, 'test', 'fixture-worker.py'), 'utf8'));
  await chmod(join(env.cwd, 'target', 'debug', 'celeborn-worker'), 0o755);
  await runInSandbox(spec, env, async job => {
    const result = await job.exec(command, {
      CELEBORN_FIXTURE_BASELINE: context.baseline,
      CELEBORN_FIXTURE_CASE: 'worker-replication',
    }, { oracle: true, readableRoots: [context.baseline] });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('29 transcript events matched');
  });
});

it('replays the crash-recovery kill/restart case and rejects a response mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-crash-recovery');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('23 transcript events matched');
  expect(clean.stdout).toContain('SIGKILL sent to worker');
  expect(clean.stdout).toContain('worker exit matched');
  expect(clean.stdout).toContain('worker restart registration observed');
  expect(clean.stdout).toContain('3 HTTP exchanges matched');
  const mutated = replayShapeFixture(context, 'worker-crash-recovery', '1');
  expect(mutated.status).toBe(1);
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-crash-recovery',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-crash-recovery',
  });
  expect(unit.status, unit.stderr).toBe(0);
  const missing = celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', 'worker-crash-recovery',
    '--target', join(context.root, 'missing'), '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-crash-recovery',
  });
  expect(missing.status).toBe(2);
  const unknown = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit',
    '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-crash-recovery',
  });
  expect(unknown.status).toBe(2);
});

it('replays the HA master failover case and rejects a response mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-ha');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('16 transcript events matched');
  expect(clean.stdout).toContain('re-registered on');
  expect(clean.stdout).toContain('3 HTTP exchanges matched');
  const mutated = replayShapeFixture(context, 'worker-ha', '1');
  expect(mutated.status).toBe(1);
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-ha-failover',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-ha',
  });
  expect(unit.status, unit.stderr).toBe(0);
  const missing = celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', 'worker-ha',
    '--target', join(context.root, 'missing'), '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-ha',
  });
  expect(missing.status).toBe(2);
  const unknown = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit',
    '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-ha',
  });
  expect(unknown.status).toBe(2);
});

it('replays the TLS semantic case and rejects a decoded transcript mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-tls-transport');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('decoded records matched');
  expect(clean.stdout).toContain('TLS identity matched (TLSv1.2)');
  expect(clean.stdout).toContain('rejected identity matched');
  const mutated = replayShapeFixture(context, 'worker-tls-transport', '1');
  expect(mutated.status).toBe(1);
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-tls',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-tls-transport',
  });
  expect(unit.status, unit.stderr).toBe(0);
  const missing = celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', 'worker-tls-transport',
    '--target', join(context.root, 'missing'), '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-tls-transport',
  });
  expect(missing.status).toBe(2);
  const unknown = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit',
    '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-tls-transport',
  });
  expect(unknown.status).toBe(2);
});

it('replays the SASL DIGEST-MD5 identity case and rejects a wrong-secret acceptance mutation', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-sasl-auth');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('SASL identity matched (DIGEST-MD5 on rpc, push, fetch)');
  expect(clean.stdout).toContain('rejected identity matched');
  const mutated = replayShapeFixture(context, 'worker-sasl-auth', 'sasl');
  expect(mutated.status).toBe(1);
  expect(mutated.stderr).toContain('SASL accepted the wrong secret');
  const unit = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'worker-sasl',
    '--package', 'worker', '--unit-path', 'crates/worker', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-sasl-auth',
  });
  expect(unit.status, unit.stderr).toBe(0);
  expect(unit.stdout).toContain('SASL identity matched');
  const missing = celebornCommand([context.listenerHost, celebornOracle, 'differential', '--case', 'worker-sasl-auth',
    '--target', join(context.root, 'missing'), '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-sasl-auth',
  });
  expect(missing.status).toBe(2);
  const unknown = celebornCommand([context.listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit',
    '--package', 'x', '--unit-path', 'x', '--target', context.target, '--baseline', context.baseline], {
    CELEBORN_FIXTURE_BASELINE: context.baseline, CELEBORN_FIXTURE_CASE: 'worker-sasl-auth',
  });
  expect(unknown.status).toBe(2);
});
