import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { fixture } from '../helpers/verification.ts';
import { binary, implementation, mutation, unitTest } from './fixture.ts';
import { checkExport } from './oracle.ts';
import { disposable } from '../../src/verification/sandbox.ts';

function checkout() {
  const cwd = mkdtempSync(resolve('.quality-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'src'));
  mkdirSync(join(cwd, 'data'));
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
  writeFileSync(join(cwd, 'src/index.js'), implementation);
  writeFileSync(join(cwd, 'twice.test.js'), unitTest);
  writeFileSync(join(cwd, 'data/fixture.bin'), binary);
  return cwd;
}

it('rejects a compiling mutation that passes generated tests and detects corrupted binary assets', () => {
  const cwd = checkout();
  checkExport(cwd);
  writeFileSync(join(cwd, 'data/fixture.bin'), 'corrupt');
  expect(() => checkExport(cwd)).toThrow(/Binary asset changed/);
  writeFileSync(join(cwd, 'data/fixture.bin'), binary);
  writeFileSync(join(cwd, 'src/index.js'), mutation);
  execFileSync(process.execPath, ['--check', 'src/index.js'], { cwd });
  execFileSync(process.execPath, ['--test'], { cwd });
  expect(() => checkExport(cwd)).toThrow(/External behavior mismatch/);
});

it('distinguishes a defective test from a missing public symbol', () => {
  const cwd = checkout();
  writeFileSync(join(cwd, 'twice.test.js'), unitTest.replace('18', '17'));
  const defective = spawnSync(process.execPath, ['--test'], { cwd, encoding: 'utf8' });
  expect(defective.status).toBe(1);
  expect(defective.stdout).toContain('18');
  checkExport(cwd);
  writeFileSync(join(cwd, 'src/index.js'), implementation.replace('twice', 'renamed'));
  execFileSync(process.execPath, ['--check', 'src/index.js'], { cwd });
  expect(() => checkExport(cwd)).toThrow(/does not provide an export named 'twice'/);
});


type SourcePolicyCheck = { rule: string; status: string; coveredPaths?: string[]; findings: unknown[] };
type SourcePolicyReport = { requestId: string; treeOid: string; profileId: string; checks: SourcePolicyCheck[] };

const celeborn = resolve('examples/celeborn-worker');
const celebornOracle = join(celeborn, 'oracle', 'oracle.mjs');
const oracleBaselineReady = existsSync(join(celeborn, 'oracle', 'baseline.tar'));
const oracleIt = oracleBaselineReady ? it : it.skip;

function findingCount(report: SourcePolicyReport, rule: string) {
  const check = report.checks.find(candidate => candidate.rule === rule);
  if (!check) throw new Error(`Missing source-policy check: ${rule}`);
  return check.findings.length;
}

function celebornCommand(args: string[], env: NodeJS.ProcessEnv = {}, input?: string, cwd?: string) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8', env: { ...process.env, ...env }, input, cwd,
  });
}

oracleIt('replays the frozen Celeborn JVM control, rejects a mutated response, and refuses unknown units', async () => {
  const root = await mkdtemp(resolve('.celeborn-oracle-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const target = join(root, 'target');
  await mkdir(join(target, 'target', 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(target, 'target', 'debug', 'celeborn-worker'));
  await chmod(join(target, 'target', 'debug', 'celeborn-worker'), 0o755);
  const listenerHost = join(celeborn, 'oracle', 'test', 'listener-host.mjs');

  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', join(celeborn, 'oracle', 'baseline.tar'), '--baseline', baseline]);
  expect(captured.status, captured.stderr).toBe(0);

  const fixtureCase = 'worker-reduce-push-commit-fetch';
  const clean = celebornCommand([listenerHost, celebornOracle, 'differential', '--case', fixtureCase,
    '--target', target, '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase,
  });
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain(fixtureCase);
  expect(clean.stdout).toContain('17 transcript events matched');

  const mutated = celebornCommand([listenerHost, celebornOracle, 'differential', '--case', fixtureCase,
    '--target', target, '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase, CELEBORN_FIXTURE_MUTATION: '1',
  });
  expect(mutated.status).toBe(1);
  expect(mutated.stderr).toContain('response mismatch at event 15');


  const missing = celebornCommand([listenerHost, celebornOracle, 'differential', '--target', join(root, 'missing'), '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline,
  });
  expect(missing.status).toBe(2);

  const unknown = celebornCommand([listenerHost, celebornOracle, 'unit', '--unit', 'not-a-defined-unit', '--package', 'x',
    '--unit-path', 'x', '--target', target, '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase,
  });
  expect(unknown.status).toBe(2);
  expect(unknown.stderr).toContain('Unknown oracle unit');

  const unit = celebornCommand([listenerHost, celebornOracle, 'unit', '--unit', 'worker-push', '--package', 'worker-push',
    '--unit-path', 'crates/worker-push', '--target', target, '--baseline', baseline], {
    CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: fixtureCase,
  });
  expect(unit.status, unit.stderr).toBe(0);
  expect(unit.stdout).toContain('10 transcript events matched');
});

it('enforces prohibited dependencies and reports stable Celeborn source-policy findings', async () => {
  const root = await mkdtemp(resolve('.celeborn-policy-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  const config = join(celeborn, 'migration.config.json');
  const setUp = async (lock: string, source: string) => {
    await writeFile(join(root, 'Cargo.toml'), '[package]\nname = "worker"\nversion = "0.1.0"\n');
    await writeFile(join(root, 'Cargo.lock'), lock);
    await writeFile(join(root, 'src', 'lib.rs'), source);
  };
  await setUp('version = 4\n\n[[package]]\nname = "worker"\nversion = "0.1.0"\n',
    '#![forbid(unsafe_code)]\nconst RAW: &str = r#"unsafe extern crate nix;"#;\npub fn value() -> u32 { 7 }\n');
  const clean = celebornCommand([celebornOracle, 'policy', '--target', root, '--config', config]);
  expect(clean.status, clean.stderr).toBe(0);

  const request = JSON.stringify({
    version: 1, requestId: 'request-1', treeOid: 'tree-1', profileId: 'default', language: 'rust',
    ffi: 'forbid', paths: ['src/lib.rs'], profiles: [{ id: 'default', defines: [] }],
    rules: ['stub', 'ffi', 'lint-suppression'],
  });
  const codeClean = celebornCommand([celebornOracle, 'source-policy'], {}, request, root);
  expect(codeClean.status, codeClean.stderr).toBe(0);
  const cleanReport = JSON.parse(codeClean.stdout) as SourcePolicyReport;
  expect(cleanReport.requestId).toBe('request-1');
  expect(cleanReport.treeOid).toBe('tree-1');
  expect(cleanReport.profileId).toBe('default');
  expect(cleanReport.checks.map(check => check.status)).toEqual(['complete', 'complete', 'complete']);
  expect(cleanReport.checks.every(check => JSON.stringify(check.coveredPaths) === JSON.stringify(['src/lib.rs']))).toBe(true);

  await setUp('version = 4\n\n[[package]]\nname = "worker"\nversion = "0.1.0"\n\n[[package]]\nname = "nix"\nversion = "0.1.0"\n',
    '#![forbid(unsafe_code)]\npub fn value() -> u32 { todo!() }\nunsafe fn bad() {}\n#[allow(dead_code)]\nfn x() {}\n');
  const prohibited = celebornCommand([celebornOracle, 'policy', '--target', root, '--config', config]);
  expect(prohibited.status).toBe(1);
  expect(prohibited.stdout).toContain('Prohibited resolved dependency: nix');

  const cleanLock = 'version = 4\n\n[[package]]\nname = "worker"\nversion = "0.1.0"\n';
  await setUp(cleanLock, '#![forbid(unsafe_code)]\nextern crate nix;\npub fn value() -> u32 { 7 }\n');
  const externCrate = celebornCommand([celebornOracle, 'policy', '--target', root, '--config', config]);
  expect(externCrate.status).toBe(1);
  expect(externCrate.stdout).toContain('Prohibited native crate referenced: nix');
  await setUp(cleanLock, '#![forbid(unsafe_code)]\nfn value() { let _ = nix :: unistd::getpid(); }\n');
  const spacedCrate = celebornCommand([celebornOracle, 'policy', '--target', root, '--config', config]);
  expect(spacedCrate.status).toBe(1);
  expect(spacedCrate.stdout).toContain('Prohibited native crate referenced: nix');
  await setUp(cleanLock, '// #![forbid(unsafe_code)]\npub fn value() -> u32 { 7 }\n');
  const fakeForbid = celebornCommand([celebornOracle, 'policy', '--target', root, '--config', config]);
  expect(fakeForbid.status).toBe(1);
  expect(fakeForbid.stdout).toContain('Crate root must contain #![forbid(unsafe_code)]');
  await setUp('version = 4\n\n[[package]]\nname = "worker"\nversion = "0.1.0"\n\n[[package]]\nname = "nix"\nversion = "0.1.0"\n',
    '#![forbid(unsafe_code)]\npub fn value() -> u32 { todo!() }\nunsafe fn bad() {}\n#[allow(dead_code)]\nfn x() {}\n');

  const dirtyRequest = JSON.stringify({
    version: 1, requestId: 'request-2', treeOid: 'tree-2', profileId: 'default', language: 'rust',
    ffi: 'forbid', paths: ['src/lib.rs'], profiles: [{ id: 'default', defines: [] }],
    rules: ['stub', 'ffi', 'lint-suppression'],
  });
  const dirty = celebornCommand([celebornOracle, 'source-policy'], {}, dirtyRequest, root);
  expect(dirty.status, dirty.stderr).toBe(0);
  const report = JSON.parse(dirty.stdout) as SourcePolicyReport;
  expect(findingCount(report, 'stub')).toBe(1);
  expect(findingCount(report, 'ffi')).toBe(1);
  expect(findingCount(report, 'lint-suppression')).toBe(1);
  for (const check of report.checks) expect(check.status).toBe('complete');
});


oracleIt('replays the compression cases from the frozen JVM baseline', async () => {
  const root = await mkdtemp(resolve('.celeborn-cases-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const target = join(root, 'target');
  await mkdir(join(target, 'target', 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(target, 'target', 'debug', 'celeborn-worker'));
  await chmod(join(target, 'target', 'debug', 'celeborn-worker'), 0o755);
  const listenerHost = join(celeborn, 'oracle', 'test', 'listener-host.mjs');
  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', join(celeborn, 'oracle', 'baseline.tar'), '--baseline', baseline]);
  expect(captured.status, captured.stderr).toBe(0);
  for (const caseId of ['worker-reduce-push-commit-fetch-lz4', 'worker-reduce-push-commit-fetch-zstd']) {
    const added = celebornCommand([listenerHost, celebornOracle, 'differential', '--case', caseId,
      '--target', target, '--baseline', baseline], {
      CELEBORN_FIXTURE_BASELINE: baseline, CELEBORN_FIXTURE_CASE: caseId,
    });
    expect(added.status, added.stderr).toBe(0);
  }
});

oracleIt('replays the sorting and credit-stream cases from the frozen JVM baseline', async () => {
  const root = await mkdtemp(resolve('.celeborn-cases-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const target = join(root, 'target');
  await mkdir(join(target, 'target', 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(target, 'target', 'debug', 'celeborn-worker'));
  await chmod(join(target, 'target', 'debug', 'celeborn-worker'), 0o755);
  const listenerHost = join(celeborn, 'oracle', 'test', 'listener-host.mjs');
  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', join(celeborn, 'oracle', 'baseline.tar'), '--baseline', baseline]);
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
  await mkdir(join(target, 'target', 'debug'), { recursive: true });
  await copyFile(join(celeborn, 'oracle', 'test', 'fixture-worker.py'), join(target, 'target', 'debug', 'celeborn-worker'));
  await chmod(join(target, 'target', 'debug', 'celeborn-worker'), 0o755);
  const captured = celebornCommand([celebornOracle, 'capture', '--bundle', join(celeborn, 'oracle', 'baseline.tar'), '--baseline', baseline]);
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

oracleIt('replays Worker REST exchanges and rejects a one-byte response mutation', async () => {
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

oracleIt('replays selected Worker metrics and rejects a one-byte metric value mutation', async () => {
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

oracleIt('replays memory-HDD eviction evidence and rejects HTTP and metric mutations', async () => {
  const context = await captureCelebornShapeFixture();
  const clean = replayShapeFixture(context, 'worker-memory-hdd-tiering');
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain('5 HTTP exchanges matched');
  expect(clean.stdout).toContain('19 metric samples matched');
  expect(replayShapeFixture(context, 'worker-memory-hdd-tiering', 'http').status).toBe(1);
  expect(replayShapeFixture(context, 'worker-memory-hdd-tiering', 'metrics').status).toBe(1);
});

oracleIt('fails closed for missing shape fixtures and explicitly unimplemented categories', async () => {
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

oracleIt('replays the REST case under confined offline verification with inherited loopback listeners', async () => {
  const { spec, put, env } = await fixture();
  const assets = join(celeborn, 'oracle');
  spec.verification.offlineVerify = true;
  spec.oracle = {
    captureCommand: 'node "$AAMF_ORACLE_ASSETS/oracle.mjs" capture --bundle "$AAMF_ORACLE_ASSETS/baseline.tar" --baseline "$AAMF_ORACLE_DIR"',
    verifyCommand: 'node "$AAMF_ORACLE_ASSETS/oracle.mjs" differential --case worker-rest-endpoints --target "$AAMF_TARGET_PATH" --baseline "$AAMF_ORACLE_DIR"',
    assetsPath: assets,
    loopbackListeners: [
      { name: 'master-rpc', host: '127.0.0.1' },
      { name: 'worker-rpc', host: '127.0.0.1' },
      { name: 'worker-push', host: '127.0.0.1' },
      { name: 'worker-fetch', host: '127.0.0.1' },
      { name: 'worker-replicate', host: '127.0.0.1' },
      { name: 'worker-http', host: '127.0.0.1' },
    ],
  };
  await put('target/debug/celeborn-worker', await readFile(join(assets, 'test', 'fixture-worker.py'), 'utf8'));
  await chmod(join(env.cwd, 'target', 'debug', 'celeborn-worker'), 0o755);
  await disposable(spec, { cwd: env.cwd, sourceRoot: env.sourceRoot, signal: env.signal }, async job => {
    await job.run(spec.oracle!.captureCommand, {}, { oracle: true, capture: true });
    const result = await job.run(spec.oracle!.verifyCommand, {
      CELEBORN_FIXTURE_BASELINE: job.oracle,
      CELEBORN_FIXTURE_CASE: 'worker-rest-endpoints',
    }, { oracle: true });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('5 HTTP exchanges matched');
  });
});


oracleIt('replays the dual-worker replication case and rejects a response mutation', async () => {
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

oracleIt('replays the graceful drain case and rejects an exit-code mutation', async () => {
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

oracleIt('replays the replication case under confined offline verification with inherited loopback listeners', async () => {
  const { spec, put, env } = await fixture();
  const assets = join(celeborn, 'oracle');
  spec.verification.offlineVerify = true;
  spec.oracle = {
    captureCommand: 'node "$AAMF_ORACLE_ASSETS/oracle.mjs" capture --bundle "$AAMF_ORACLE_ASSETS/baseline.tar" --baseline "$AAMF_ORACLE_DIR"',
    verifyCommand: 'node "$AAMF_ORACLE_ASSETS/oracle.mjs" differential --case worker-replication --target "$AAMF_TARGET_PATH" --baseline "$AAMF_ORACLE_DIR"',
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
  };
  await put('target/debug/celeborn-worker', await readFile(join(assets, 'test', 'fixture-worker.py'), 'utf8'));
  await chmod(join(env.cwd, 'target', 'debug', 'celeborn-worker'), 0o755);
  await disposable(spec, { cwd: env.cwd, sourceRoot: env.sourceRoot, signal: env.signal }, async job => {
    await job.run(spec.oracle!.captureCommand, {}, { oracle: true, capture: true });
    const result = await job.run(spec.oracle!.verifyCommand, {
      CELEBORN_FIXTURE_BASELINE: job.oracle,
      CELEBORN_FIXTURE_CASE: 'worker-replication',
    }, { oracle: true });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('29 transcript events matched');
  });
});


oracleIt('replays the crash-recovery kill/restart case and rejects a response mutation', async () => {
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

oracleIt('replays the HA master failover case and rejects a response mutation', async () => {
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

oracleIt('replays the TLS semantic case and rejects a decoded transcript mutation', async () => {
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


oracleIt('replays the SASL DIGEST-MD5 identity case and rejects a wrong-secret acceptance mutation', async () => {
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
