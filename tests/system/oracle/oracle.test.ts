import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { main } from '../../../src/index.ts';
import {
  certifyOracle,
  inspectOracle,
  oracleManifestSchema,
  verifyOracle,
  writeOracleManifest,
} from '../../../src/oracle/index.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { createChecker } from '../../../src/verification/index.ts';
import { runCertifyInSandbox } from '../../../src/verification/sandbox.ts';

function buildCliOracleScript(): string {
  return `import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const cmd = args[0];
const flagValue = name => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const hasFlag = name => args.includes(name);
const scenarios = [
  { id: 'upper-hello', group: 'smoke', kind: 'cli', polarity: 'positive', sourceFiles: ['cli.mjs'], description: 'Uppercases hello' },
  { id: 'reject-empty', group: 'smoke', kind: 'error', polarity: 'negative', sourceFiles: ['cli.mjs'], description: 'Rejects missing arg' },
];

if (cmd === 'list') {
  console.log(JSON.stringify(scenarios));
  process.exit(0);
}

const jsonMode = hasFlag('--json');
const noFailFast = hasFlag('--no-fail-fast');
const emit = records => {
  if (jsonMode) console.log(JSON.stringify(records));
};

if (cmd === 'certify') {
  const sourceDir = flagValue('--source') || process.env.RAA_SOURCE_PATH;
  const script = join(sourceDir, 'cli.mjs');
  if (!existsSync(script)) process.exit(2);
  const out = execFileSync(process.execPath, [script, 'hello'], { encoding: 'utf8' }).trim();
  if (hasFlag('--capture') && process.env.RAA_ORACLE_CAPTURE_DIR) {
    mkdirSync(process.env.RAA_ORACLE_CAPTURE_DIR, { recursive: true });
    writeFileSync(join(process.env.RAA_ORACLE_CAPTURE_DIR, 'golden.json'), JSON.stringify({ hello: out }) + '\\n', 'utf8');
  }
  const assetsDir = process.env.RAA_ORACLE_ASSETS;
  const goldenPath = assetsDir ? join(assetsDir, 'fixtures', 'golden.json') : null;
  if (!hasFlag('--capture') && goldenPath && existsSync(goldenPath)) {
    const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
    if (golden.hello !== out) process.exit(1);
  }
  if (out !== 'HELLO') process.exit(1);
  let badCode = 0;
  try {
    execFileSync(process.execPath, [script], { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    badCode = err.status ?? 1;
  }
  if (badCode === 0) process.exit(1);
  emit([
    { id: 'upper-hello', status: 'pass', durationMs: 1 },
    { id: 'reject-empty', status: 'pass', durationMs: 1 },
  ]);
  process.exit(0);
}

if (cmd === 'verify') {
  const targetDir = flagValue('--target') || process.env.RAA_TARGET_PATH;
  const bin = join(targetDir, 'demo-cli');
  if (!existsSync(bin)) {
    emit([
      { id: 'upper-hello', status: 'setup-error', detail: 'missing binary' },
      { id: 'reject-empty', status: 'setup-error', detail: 'missing binary' },
    ]);
    process.exit(2);
  }
  const records = [];
  let failed = false;
  try {
    const out = execFileSync(bin, ['hello'], { encoding: 'utf8', stdio: 'pipe' }).trim();
    if (out === 'HELLO') {
      records.push({ id: 'upper-hello', status: 'pass', durationMs: 1 });
    } else {
      failed = true;
      records.push({ id: 'upper-hello', status: 'fail', detail: 'got ' + out });
    }
  } catch {
    failed = true;
    records.push({ id: 'upper-hello', status: 'fail', detail: 'non-zero exit' });
  }
  if (!failed || noFailFast) {
    let badCode = 0;
    try {
      execFileSync(bin, [], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      badCode = err.status ?? 1;
    }
    if (badCode !== 0) {
      records.push({ id: 'reject-empty', status: 'pass', durationMs: 1 });
    } else {
      failed = true;
      records.push({ id: 'reject-empty', status: 'fail', detail: 'expected non-zero' });
    }
  }
  emit(records);
  process.exit(failed ? 1 : 0);
}

process.exit(3);
`;
}

describe('system oracle sandbox, certification, verification, and standalone CLI', () => {
  it('mounts source read-only in runCertifyInSandbox, tolerates source symlinks, exposes localBinDirs, and rejects capture symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-certify-sandbox-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const outsideFile = join(root, 'outside.txt');
      const captureDest = join(root, 'captured');
      await mkdir(join(sourceDir, '.venv/bin'), { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await writeFile(outsideFile, 'host-file\n', 'utf8');
      await writeFile(join(sourceDir, 'app.py'), 'print("ok")\n', 'utf8');
      await symlink(outsideFile, join(sourceDir, 'abs-link.txt'));
      if (preservesPosixMode()) {
        const localTool = join(sourceDir, '.venv/bin/my-venv-tool');
        await writeFile(localTool, '#!/bin/sh\necho "venv-tool-ok"\n', 'utf8');
        await chmod(localTool, 0o755);
      }

      const spec = parseConfig({
        name: 'certify-sandbox',
        stateDir,
        source: { path: sourceDir, languages: ['python'] },
        target: { path: targetDir, language: 'javascript' },
      }, root);

      const signal = new AbortController().signal;
      const result = await runCertifyInSandbox(spec, signal, { captureDestDir: captureDest }, async job => {
        const writeAttempt = await job.exec(
          `node -e "require('node:fs').writeFileSync(process.env.RAA_SOURCE_PATH + '/mutated.txt', 'bad')"`,
        );
        const toolCheck = preservesPosixMode()
          ? await job.exec('my-venv-tool')
          : { exitCode: 0, stdout: 'venv-tool-ok' };
        const captureWrite = await job.exec(
          `node -e "require('node:fs').writeFileSync(process.env.RAA_ORACLE_CAPTURE_DIR + '/out.json', '{\\"ok\\":true}')"`,
        );
        const copied = await job.commitCapture();
        return { writeAttempt, toolCheck, captureWrite, copied };
      });

      expect(result.writeAttempt.exitCode).not.toBe(0);
      expect(existsSync(join(sourceDir, 'mutated.txt'))).toBe(false);
      expect(result.toolCheck.exitCode).toBe(0);
      expect(result.toolCheck.stdout).toContain('venv-tool-ok');
      expect(result.captureWrite.exitCode).toBe(0);
      expect(result.copied).toEqual(['out.json']);
      expect(await readFile(join(captureDest, 'out.json'), 'utf8')).toBe('{"ok":true}');

      await expect(runCertifyInSandbox(spec, signal, { captureDestDir: captureDest }, async job => {
        await job.exec(
          `node -e "require('node:fs').symlinkSync('/etc/hosts', process.env.RAA_ORACLE_CAPTURE_DIR + '/evil')"`,
        );
        await job.commitCapture();
      })).rejects.toThrow(/symlink/i);

      const directResult = await runCertifyInSandbox(spec, signal, { confinement: 'none' }, job =>
        job.exec('node -e "console.log(\'direct-certify-ok\')"'),
      );
      expect(directResult.exitCode).toBe(0);
      expect(directResult.stdout).toContain('direct-certify-ok');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('certifies, inspects, verifies, resolves via createChecker, and keeps standalone CLI isolated from run.db', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-e2e-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const oracleDir = join(root, 'oracle');
      const stateDir = join(root, 'state');
      const configPath = join(root, 'migration.config.json');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await mkdir(oracleDir, { recursive: true });

      await writeFile(
        join(sourceDir, 'cli.mjs'),
        'const arg = process.argv[2]; if (!arg) process.exit(1); console.log(arg.toUpperCase());\n',
        'utf8',
      );
      await writeFile(join(oracleDir, 'oracle.mjs'), buildCliOracleScript(), 'utf8');
      await writeOracleManifest(oracleDir, oracleManifestSchema.parse({
        schemaVersion: 1,
        archetype: 'cli',
        summary: 'Uppercasing CLI oracle',
        verify: {
          command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" verify --target "$RAA_TARGET_PATH"',
          network: 'none',
          confinement: 'confined',
        },
        certify: {
          command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" certify --source "$RAA_SOURCE_PATH"',
          network: 'none',
          confinement: 'confined',
        },
        list: { command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" list --json' },
        targetContract: {
          summary: 'Provide demo-cli binary that uppercases its first argument',
          entrypoint: 'demo-cli',
          boundaryMode: null,
          invariants: ['Exit 0 and print uppercase arg', 'Exit non-zero when arg omitted'],
          outOfScope: ['Unicode locale folding'],
        },
        groups: [{ id: 'smoke', gate: true }],
        scenarios: [],
      }));

      const rawConfig = {
        name: 'sys-oracle',
        stateDir,
        source: { path: sourceDir, languages: ['javascript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: false, test: false, lint: false, format: false },
          oracle: { mode: 'auto', dir: oracleDir },
        },
      };
      await writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf8');
      const spec = parseConfig(rawConfig, root);
      const signal = new AbortController().signal;

      const certified = await certifyOracle(spec, signal, { capture: true });
      expect(certified.ok, JSON.stringify(certified.hardIssues)).toBe(true);
      expect(certified.capturedFiles).toEqual(['golden.json']);
      expect(certified.determinism).toEqual({ checked: true, consistent: true });
      expect(certified.absentTargetExitCode).toBe(2);
      expect(certified.stubProbe.applicable).toBe(true);
      expect(certified.stubProbe.garbageStubFailedIds).toContain('upper-hello');
      expect(certified.stubProbe.benignStubFailedIds).toContain('upper-hello');
      expect(certified.stubProbe.benignStubPassedIds).not.toContain('upper-hello');
      expect(existsSync(join(stateDir, 'run.db'))).toBe(false);
      expect(existsSync(join(targetDir, '.git'))).toBe(false);

      const inspected = await inspectOracle(spec);
      expect(inspected.exists).toBe(true);
      expect(inspected.stale.oracleEdited).toBe(false);
      expect(inspected.summary?.status).toBe('certified');

      const binPath = join(targetDir, 'demo-cli');
      await writeFile(
        binPath,
        '#!/bin/sh\nif [ -z "$1" ]; then exit 1; fi\necho "$1" | tr "[:lower:]" "[:upper:]"\n',
        'utf8',
      );
      if (preservesPosixMode()) await chmod(binPath, 0o755);

      const verified = await verifyOracle(spec, signal, { json: true });
      expect(verified.passed, verified.output).toBe(true);
      expect(verified.records.map(r => r.id)).toEqual(['upper-hello', 'reject-empty']);

      const checker = createChecker(spec);
      const checkResults = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal,
        scope: 'workspace',
        includeOracle: true,
      });
      expect(checkResults.find(r => r.name === 'oracle')?.passed).toBe(true);

      const inspectCode = await main(['-c', configPath, 'oracle', 'inspect', '--json']);
      expect(inspectCode).toBe(0);
      const certifyCode = await main(['-c', configPath, 'oracle', 'certify']);
      expect(certifyCode).toBe(0);
      const verifyCode = await main(['-c', configPath, 'oracle', 'verify', '--json']);
      expect(verifyCode).toBe(0);
      expect(existsSync(join(stateDir, 'run.db'))).toBe(false);
      expect(existsSync(join(targetDir, '.git'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
