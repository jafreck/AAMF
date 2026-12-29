import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  GEOS_PINNED_COMMIT,
  GEOS_PINNED_VERSION,
  PROTOCOL_VERSION,
  sha256,
} from '../../examples/geos/oracle/lib.mjs';

const oracleScript = resolve('examples/geos/oracle/oracle.mjs');
const mutateScript = resolve('examples/geos/oracle/mutate.mjs');

function packUstar(entries: Array<[string, Buffer]>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, payload] of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    chunks.push(header, payload);
    const pad = (512 - (payload.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

interface FixtureBundle {
  readonly root: string;
  readonly bundlePath: string;
  readonly targetDir: string;
}

async function createFixtureBundle(tamperHash = false): Promise<FixtureBundle> {
  const root = await mkdtemp(join(tmpdir(), 'raa-geos-oracle-sys-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const targetDir = join(root, 'target');
  await mkdir(targetDir, { recursive: true });

  const suiteARecords = [
    {
      req: { id: 'suite-a:wkt-pt', op: 'wkt_roundtrip', a: 'POINT (1 2)' },
      expected: { id: 'suite-a:wkt-pt', ok: true, kind: 'string', value: 'POINT (1 2)' },
    },
    {
      req: { id: 'suite-a:dist', op: 'distance', a: 'POINT (0 0)', b: 'POINT (3 4)' },
      expected: { id: 'suite-a:dist', ok: true, kind: 'number', value: 5 },
    },
  ];
  const suiteBRecords = [
    {
      req: { id: 'suite-b:orient', op: 'orientation_index', params: { ax: 0, ay: 0, bx: 1, by: 0, px: 0, py: 1 } },
      expected: { id: 'suite-b:orient', ok: true, kind: 'int', value: 1 },
    },
  ];

  const gzA = gzipSync(Buffer.from(`${suiteARecords.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8'));
  const gzB = gzipSync(Buffer.from(`${suiteBRecords.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8'));

  const manifest = {
    version: 1,
    kind: 'geos-cpp-control',
    protocol: PROTOCOL_VERSION,
    reference: {
      project: 'GEOS',
      version: GEOS_PINNED_VERSION,
      commit: GEOS_PINNED_COMMIT,
    },
    provenance: {
      kind: 'cpp-control',
      controlRuns: 2,
      deterministic: true,
      totalChecks: 3,
    },
    cases: [
      {
        id: 'suite-a',
        category: 'io',
        threads: 1,
        units: ['io'],
        file: 'cases/suite-a.ndjson.gz',
        checks: suiteARecords.length,
        sha256: tamperHash ? '0'.repeat(64) : sha256(gzA),
      },
      {
        id: 'suite-b',
        category: 'concurrency',
        threads: 2,
        units: ['algo'],
        file: 'cases/suite-b.ndjson.gz',
        checks: suiteBRecords.length,
        sha256: sha256(gzB),
      },
    ],
    units: {
      io: ['suite-a'],
      algo: ['suite-b'],
    },
  };

  const bundleBuf = packUstar([
    ['manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')],
    ['cases/suite-a.ndjson.gz', gzA],
    ['cases/suite-b.ndjson.gz', gzB],
  ]);
  const bundlePath = join(root, 'baseline.tar');
  await writeFile(bundlePath, bundleBuf);
  return { root, bundlePath, targetDir };
}

async function createMockRunner(root: string, name: string, jsBody: string): Promise<string> {
  const scriptPath = join(root, `${name}.mjs`);
  await writeFile(scriptPath, jsBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(root, `${name}.cmd`);
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const wrapperPath = join(root, name);
  await writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

function runOracle(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [oracleScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

describe('GEOS oracle CLI and mutator', () => {
  it('verifies passing candidates from an in-memory tar bundle, lists suites, and filters via RAA_ORACLE_FILTER', async () => {
    const { root, bundlePath, targetDir } = await createFixtureBundle();
    const binary = await createMockRunner(
      root,
      'good-runner',
      [
        "import { readFileSync } from 'node:fs';",
        "if (process.argv.includes('--version')) { console.log('geos-oracle-v1'); process.exit(0); }",
        "const lines = readFileSync(0, 'utf8').split('\\n').filter(Boolean);",
        'for (const raw of lines) {',
        '  const req = JSON.parse(raw);',
        "  if (req.op === 'wkt_roundtrip') console.log(JSON.stringify({ id: req.id, ok: true, kind: 'string', value: req.a }));",
        "  else if (req.op === 'distance') console.log(JSON.stringify({ id: req.id, ok: true, kind: 'number', value: 5 }));",
        "  else if (req.op === 'orientation_index') console.log(JSON.stringify({ id: req.id, ok: true, kind: 'int', value: 1 }));",
        '}',
      ].join('\n'),
    );

    const listRes = runOracle(['list', '--bundle', bundlePath]);
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain('suite-a');
    expect(listRes.stdout).toContain('suite-b');

    const verifyRes = runOracle(['verify', '--target', targetDir, '--bundle', bundlePath, '--binary', binary]);
    expect(verifyRes.status).toBe(0);
    expect(verifyRes.stdout).toContain('Oracle summary: 2 passed, 0 failed');

    const filteredRes = runOracle(
      ['verify', '--target', targetDir, '--bundle', bundlePath, '--binary', binary],
      { RAA_ORACLE_FILTER: 'distance' },
    );
    expect(filteredRes.status).toBe(0);
    expect(filteredRes.stdout).toContain('1 passed, 0 failed (1 suites, 1 passing checks)');
  });

  it('writes structured summary.json and per-suite failures.jsonl into RAA_ORACLE_LOG_DIR on mismatch', async () => {
    const { root, bundlePath, targetDir } = await createFixtureBundle();
    const logDir = join(root, 'logs');
    const binary = await createMockRunner(
      root,
      'wrong-runner',
      [
        "import { readFileSync } from 'node:fs';",
        "if (process.argv.includes('--version')) { console.log('geos-oracle-v1'); process.exit(0); }",
        "const lines = readFileSync(0, 'utf8').split('\\n').filter(Boolean);",
        'for (const raw of lines) {',
        '  const req = JSON.parse(raw);',
        "  if (req.op === 'distance') console.log(JSON.stringify({ id: req.id, ok: true, kind: 'number', value: 99 }));",
        "  else if (req.op === 'wkt_roundtrip') console.log(JSON.stringify({ id: req.id, ok: true, kind: 'string', value: req.a }));",
        "  else console.log(JSON.stringify({ id: req.id, ok: true, kind: 'int', value: 1 }));",
        '}',
      ].join('\n'),
    );

    const res = runOracle(
      ['verify', '--target', targetDir, '--bundle', bundlePath, '--binary', binary],
      { RAA_ORACLE_LOG_DIR: logDir },
    );
    expect(res.status).toBe(1);

    const summary = JSON.parse(await readFile(join(logDir, 'summary.json'), 'utf8'));
    expect(summary.failedSuites).toBe(1);
    expect(summary.passedSuites).toBe(1);
    const failuresRaw = (await readFile(join(logDir, 'suite-a.failures.jsonl'), 'utf8')).trim();
    const failure = JSON.parse(failuresRaw);
    expect(failure.id).toBe('suite-a:dist');
    expect(failure.req.a).toBe('POINT (0 0)');
    expect(failure.actual.value).toBe(99);
    expect(failure.expected.value).toBe(5);
  });

  it('classifies crash, timeout with in-flight check ID, and thread divergence as exit 1, and setup/tamper errors as exit 2', async () => {
    const { root, bundlePath, targetDir } = await createFixtureBundle();
    const logDir = join(root, 'crash-logs');

    const crashBin = await createMockRunner(
      root,
      'crash-runner',
      [
        "if (process.argv.includes('--version')) { console.log('geos-oracle-v1'); process.exit(0); }",
        "console.error('fatal panic in geos-overlay');",
        'process.exit(101);',
      ].join('\n'),
    );
    const crashRes = runOracle(
      ['verify', '--target', targetDir, '--bundle', bundlePath, '--binary', crashBin, '--case', 'suite-a'],
      { RAA_ORACLE_LOG_DIR: logDir },
    );
    expect(crashRes.status).toBe(1);
    expect(crashRes.stderr).toContain('inFlight=suite-a:wkt-pt');
    const savedStderr = await readFile(join(logDir, 'suite-a.stderr.log'), 'utf8');
    expect(savedStderr).toContain('fatal panic in geos-overlay');

    const hangBin = await createMockRunner(
      root,
      'hang-runner',
      [
        "if (process.argv.includes('--version')) { console.log('geos-oracle-v1'); process.exit(0); }",
        "process.stdout.write(JSON.stringify({ id: 'suite-a:wkt-pt', ok: true, kind: 'string', value: 'POINT (1 2)' }) + '\\n', () => { for (;;) {} });",
      ].join('\n'),
    );
    const hangRes = runOracle([
      'verify', '--target', targetDir, '--bundle', bundlePath, '--binary', hangBin, '--case', 'suite-a', '--timeout', '250',
    ]);
    expect(hangRes.status).toBe(1);
    expect(hangRes.stderr).toContain('last=suite-a:wkt-pt');
    expect(hangRes.stderr).toContain('inFlight=suite-a:dist');

    const threadDivergeBin = await createMockRunner(
      root,
      'thread-diverge-runner',
      [
        "import { readFileSync } from 'node:fs';",
        "if (process.argv.includes('--version')) { console.log('geos-oracle-v1'); process.exit(0); }",
        "const threaded = process.argv.includes('--threads');",
        "const lines = readFileSync(0, 'utf8').split('\\n').filter(Boolean);",
        'for (const raw of lines) {',
        '  const req = JSON.parse(raw);',
        "  console.log(JSON.stringify({ id: req.id, ok: true, kind: 'int', value: threaded ? 1 : -1 }));",
        '}',
      ].join('\n'),
    );
    const divergeRes = runOracle([
      'verify', '--target', targetDir, '--bundle', bundlePath, '--binary', threadDivergeBin, '--case', 'suite-b',
    ]);
    expect(divergeRes.status).toBe(1);
    expect(divergeRes.stderr).toContain('diverges from --threads 1');

    const badTimeoutRes = runOracle([
      'verify', '--target', targetDir, '--bundle', bundlePath, '--binary', crashBin, '--timeout', 'not-a-number',
    ]);
    expect(badTimeoutRes.status).toBe(2);

    const tampered = await createFixtureBundle(true);
    const tamperRes = runOracle([
      'verify', '--target', tampered.targetDir, '--bundle', tampered.bundlePath, '--binary', crashBin, '--case', 'suite-a',
    ]);
    expect(tamperRes.status).toBe(2);
    expect(tamperRes.stderr).toContain('integrity mismatch');
  });

  it('mutates Rust binary entrypoints cleanly in both error and semantic modes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-geos-mutate-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'src'), { recursive: true });
    const mainRs = join(root, 'src', 'main.rs');
    const original = 'fn main() {\n    println!("ok");\n}\n';
    await writeFile(mainRs, original, 'utf8');

    const errRes = spawnSync(process.execPath, [mutateScript, '--mode', 'error', '--target', root], { encoding: 'utf8' });
    expect(errRes.status).toBe(0);
    const mutatedErr = await readFile(mainRs, 'utf8');
    expect(mutatedErr).toContain('--version');
    expect(mutatedErr).toContain('"ok\\":false');

    await writeFile(mainRs, original, 'utf8');
    const semRes = spawnSync(process.execPath, [mutateScript, '--mode', 'semantic', '--target', root], { encoding: 'utf8' });
    expect(semRes.status).toBe(0);
    const mutatedSem = await readFile(mainRs, 'utf8');
    expect(mutatedSem).toContain('POINT (999999 999999)');
  });
});
