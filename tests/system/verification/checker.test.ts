import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox, SandboxUnavailableError } from '@cadre-dev/framework/sandbox';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { createChecker, createFormatter } from '../../../src/verification/index.ts';
import { formatInSandbox, reconcileInSandbox } from '../../../src/verification/sandbox.ts';
import { createOracleServiceSession } from '../../../src/verification/services.ts';

describe('sandboxed invariant checks', () => {
  it('runs build, test, and oracle exit-code invariants without test-output parsing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-check-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
      await writeFile(
        join(targetDir, 'index.test.js'),
        "import assert from 'node:assert/strict';\nimport { add } from './src/index.js';\nconsole.log('free-form stdout works');\nassert.equal(add(2, 3), 5);\n",
        'utf8',
      );
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { join } from 'node:path';",
          "import { pathToFileURL } from 'node:url';",
          "const { add } = await import(pathToFileURL(join(process.env.RAA_TARGET_PATH, 'src', 'index.js')).href);",
          'assert.equal(add(10, 20), 30);',
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'check-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: 'node --check src/index.js',
            test: 'node index.test.js',
            lint: 'node -e "process.exit(1)"',
          },
          oracle: {
            command: process.platform === 'win32'
              ? 'node "%RAA_SOURCE_PATH%\\oracle.mjs"'
              : 'node "$RAA_SOURCE_PATH/oracle.mjs"',
          },
        },
        checks: { lint: 'advisory' },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
      });

      expect(results.map(r => [r.name, r.passed, r.severity])).toEqual([
        ['dependencies', true, 'hard'],
        ['build', true, 'hard'],
        ['test', true, 'hard'],
        ['lint', false, 'advisory'],
        ['oracle', true, 'hard'],
      ]);

      await writeFile(join(targetDir, 'src/index.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
      const failed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: false,
      });
      const testCheck = failed.find(r => r.name === 'test');
      expect(testCheck?.passed).toBe(false);
      expect(testCheck?.exitCode).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports malformed target manifests as a failed dependencies check and rejects unsafe package names and unit paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-manifest-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(join(targetDir, 'pkg'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{ malformed json', 'utf8');

      const spec = parseConfig({
        name: 'manifest-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: { workspace: 'true', unit: 'echo {unit} {unitPath}' },
            test: 'true',
          },
        },
        checks: { lint: 'off', autoFormat: false },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'alpha', root: 'pkg' },
      });
      const depCheck = results.find(r => r.name === 'dependencies');
      expect(depCheck).toBeDefined();
      expect(depCheck?.passed).toBe(false);
      expect(depCheck?.severity).toBe('hard');
      expect(depCheck?.output).toContain('package.json');
      expect(results.find(r => r.name === 'build')).toBeUndefined();

      await writeFile(join(targetDir, 'package.json'), '{"name":"root"}\n', 'utf8');
      await writeFile(join(targetDir, 'pkg/package.json'), '{"name":"bad; rm -rf /"}\n', 'utf8');
      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg' },
        }),
      ).rejects.toThrow(/Unsafe unit package name/);

      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg', packageName: 'bad $(whoami)' },
        }),
      ).rejects.toThrow(/Unsafe unit package name/);

      await writeFile(join(targetDir, 'pkg/package.json'), '{"name":"pkg"}\n', 'utf8');
      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg; echo injected' },
        }),
      ).rejects.toThrow(/Unsafe unit path/);

      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg/$(whoami)' },
        }),
      ).rejects.toThrow(/Unsafe unit path/);

      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: '--flag-injection' },
        }),
      ).rejects.toThrow(/Unsafe unit path/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('supports JS/TS node_modules/.bin symlinks, unit lint fallback, non-throwing format failure, and non-file reconcile rejection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-hardening-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(join(targetDir, 'node_modules/.bin'), { recursive: true });
      await mkdir(join(targetDir, 'node_modules/demo-tool'), { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'node_modules/demo-tool/package.json'), '{"name":"demo-tool","dependencies":{"evil":"1.0.0"}}\n', 'utf8');
      await writeFile(join(targetDir, 'node_modules/demo-tool/cli.js'), 'console.log("ok");\n', 'utf8');
      await symlink('../demo-tool/cli.js', join(targetDir, 'node_modules/.bin/demo-tool'));
      await writeFile(join(targetDir, 'src/a.js'), 'export const a = 1;\n', 'utf8');

      const spec = parseConfig({
        name: 'hardening-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: 'node --check src/a.js',
            test: 'node --check src/a.js',
            lint: 'node -e "process.exit(0)"',
            format: { fix: 'node -e "require(\'node:fs\').writeFileSync(\'src/a.js\', \'corrupted\\n\'); process.exit(2)"' },
          },
        },
        checks: { lint: 'hard', autoFormat: true },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const unitResults = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'unit-a', root: 'src' },
      });
      expect(unitResults.map(r => [r.name, r.passed])).toEqual([
        ['dependencies', true],
        ['build', true],
        ['test', true],
        ['lint', true],
      ]);

      await expect(
        formatInSandbox(spec, targetDir, [], 'node -e "process.exit(99)"', new AbortController().signal),
      ).resolves.toBeUndefined();

      const formatter = createFormatter(spec);
      expect(formatter).toBeDefined();
      await expect(
        formatter!(targetDir, ['src/a.js'], new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(await readFile(join(targetDir, 'src/a.js'), 'utf8')).toBe('export const a = 1;\n');

      await mkdir(join(targetDir, 'not-a-file.lock'), { recursive: true });
      await expect(
        reconcileInSandbox(
          spec,
          targetDir,
          new AbortController().signal,
          async cwd => {
            await rm(join(cwd, 'not-a-file.lock'), { recursive: true, force: true });
            await writeFile(join(cwd, 'not-a-file.lock'), 'data\n', 'utf8');
            return ['not-a-file.lock'];
          },
        ),
      ).rejects.toThrow(/non-file/i);
      expect(await readFile(join(targetDir, 'src/a.js'), 'utf8')).toBe('export const a = 1;\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('allows loopback HTTP while blocking external IPs when oracle.network is loopback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-check-loopback-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const value = 7;\n', 'utf8');
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import http from 'node:http';",
          "import net from 'node:net';",
          "const srv = http.createServer((_q, r) => r.end('loopback-ok'));",
          "await new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', res); });",
          'try {',
          '  const reply = await fetch(`http://127.0.0.1:${srv.address().port}/`);',
          "  assert.equal(await reply.text(), 'loopback-ok');",
          '} finally { await new Promise(res => srv.close(res)); }',
          'const blocked = await new Promise(res => {',
          "  const s = net.createConnection({ host: '192.0.2.1', port: 80, timeout: 2000 });",
          "  s.once('connect', () => { s.destroy(); res(false); });",
          "  s.once('error', () => { s.destroy(); res(true); });",
          "  s.once('timeout', () => { s.destroy(); res(true); });",
          '});',
          'assert.equal(blocked, true);',
          "console.log('loopback-verified');",
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'check-loopback-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: 'node --check src/index.js', test: 'node --check src/index.js' },
          oracle: {
            command: process.platform === 'win32' ? 'node "%RAA_SOURCE_PATH%\\oracle.mjs"' : 'node "$RAA_SOURCE_PATH/oracle.mjs"',
            network: 'loopback',
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const run = () => createChecker(spec)({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
      });
      if (process.platform === 'win32') {
        await expect(run()).rejects.toThrow(SandboxUnavailableError);
      } else {
        const results = await run();
        const oracle = results.find(r => r.name === 'oracle');
        expect(oracle?.passed, oracle?.output).toBe(true);
        expect(oracle?.output).toContain('loopback-verified');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs unconfined oracle on the built sandbox cwd with RAA env vars, exit codes, and build short-circuit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-check-unconfined-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const assetsDir = join(root, 'assets');
      const markerPath = join(root, 'outside-marker.json');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const value = 1;\n', 'utf8');
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const built = fs.readFileSync(path.join(process.env.RAA_TARGET_PATH, 'built.txt'), 'utf8');",
          `fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ cwd: process.cwd(), built, sourcePath: process.env.RAA_SOURCE_PATH, targetPath: process.env.RAA_TARGET_PATH, assetsPath: process.env.RAA_ORACLE_ASSETS, scope: process.env.RAA_SCOPE, ci: process.env.CI }));`,
          "const src = fs.readFileSync(path.join(process.env.RAA_TARGET_PATH, 'src', 'index.js'), 'utf8');",
          "if (src.includes('FAIL_ORACLE')) { console.error('oracle-failed'); process.exit(2); }",
          "console.log('unconfined-oracle-ok');",
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'check-unconfined-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: `node --check src/index.js && node -e "require('node:fs').writeFileSync('built.txt','fresh-artifact')"`,
            test: 'node --check src/index.js',
          },
          oracle: {
            command: process.platform === 'win32' ? 'node "%RAA_SOURCE_PATH%\\oracle.mjs"' : 'node "$RAA_SOURCE_PATH/oracle.mjs"',
            assetsPath: assetsDir,
            confinement: 'none',
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const req = { cwd: targetDir, sourceRoot: sourceDir, signal: new AbortController().signal, scope: 'workspace' as const, includeOracle: true };
      const pass = (await checker(req)).find(r => r.name === 'oracle');
      expect(pass?.passed, pass?.output).toBe(true);
      expect(pass?.output).toContain('unconfined-oracle-ok');

      const observed = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, string>;
      expect(observed.cwd).toBe(observed.targetPath);
      expect(observed.built).toBe('fresh-artifact');
      expect(observed).toMatchObject({
        sourcePath: sourceDir,
        assetsPath: spec.target.oracle?.assetsPath,
        scope: 'workspace',
        ci: '1',
      });

      await writeFile(join(targetDir, 'src/index.js'), 'export const value = "FAIL_ORACLE";\n', 'utf8');
      const fail = (await checker(req)).find(r => r.name === 'oracle');
      expect(fail?.passed).toBe(false);
      expect(fail?.exitCode).toBe(2);

      await rm(markerPath, { force: true });
      await writeFile(join(targetDir, 'src/index.js'), 'export const broken = ;\n', 'utf8');
      const buildFail = await checker(req);
      expect(buildFail.find(r => r.name === 'build')?.passed).toBe(false);
      expect(buildFail.find(r => r.name === 'oracle')).toBeUndefined();
      await expect(readFile(markerPath, 'utf8')).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retains RAA_ORACLE_LOG_DIR on failed oracle checks, cleans it up on pass, and exposes JAVA_HOME as readable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-logs-'));
    const previousJavaHome = process.env.JAVA_HOME;
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const fakeJavaHome = join(root, 'fake-jdk');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await mkdir(fakeJavaHome, { recursive: true });
      await writeFile(join(fakeJavaHome, 'release'), 'JAVA_VERSION="17.0.0"\n', 'utf8');
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const mode = "pass";\n', 'utf8');
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const logDir = process.env.RAA_ORACLE_LOG_DIR;",
          "if (!logDir) throw new Error('missing RAA_ORACLE_LOG_DIR');",
          "const release = fs.readFileSync(path.join(process.env.JAVA_HOME, 'release'), 'utf8').trim();",
          "fs.writeFileSync(path.join(logDir, 'worker.log'), `${release}\\n`, 'utf8');",
          "const src = fs.readFileSync(path.join(process.env.RAA_TARGET_PATH, 'src', 'index.js'), 'utf8');",
          "console.log(`LOG_DIR=${logDir}`);",
          "if (src.includes('fail')) {",
          "  fs.writeFileSync(path.join(logDir, 'report.json'), JSON.stringify({ summary: { selected: 2, executed: 2, passed: 1, failed: 1 }, scenarios: [{ id: 'case-ok', ok: true }, { id: 'case-bad', ok: false, message: 'boom' }] }), 'utf8');",
          "  console.log('MID_MARKER_' + 'X'.repeat(40000) + '_TAIL');",
          "  console.error('oracle-failed');",
          "  process.exit(1);",
          "}",
        ].join('\n') + '\n',
        'utf8',
      );

      process.env.JAVA_HOME = fakeJavaHome;
      const spec = parseConfig({
        name: 'oracle-logs-sys',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: 'node --check src/index.js', test: 'node --check src/index.js' },
          oracle: {
            command: process.platform === 'win32'
              ? 'node "%RAA_SOURCE_PATH%\\oracle.mjs"'
              : 'node "$RAA_SOURCE_PATH/oracle.mjs"',
            reportFile: 'report.json',
            readableEnvPaths: ['JAVA_HOME'],
            network: 'loopback',
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const req = {
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace' as const,
        includeOracle: true,
      };
      if (process.platform === 'win32') {
        await expect(checker(req)).rejects.toThrow(SandboxUnavailableError);
      } else {
        const passResults = await checker(req);
        const passOracle = passResults.find(r => r.name === 'oracle');
        expect(passOracle?.passed, passOracle?.output).toBe(true);
        expect(passOracle?.logDir).toBeUndefined();
        expect(await readdir(join(stateDir, 'oracle-logs'))).toEqual([]);

        await writeFile(join(targetDir, 'src/index.js'), 'export const mode = "fail";\n', 'utf8');
        const failResults = await checker(req);
        const failOracle = failResults.find(r => r.name === 'oracle');
        expect(failOracle?.passed).toBe(false);
        expect(failOracle?.output).not.toContain('MID_MARKER_');
        expect(failOracle?.output).not.toContain('... [truncated] ...');
        expect(failOracle?.output).toContain('case-bad');
        expect(failOracle?.oracleReport?.summary).toEqual({ selected: 2, executed: 2, passed: 1, failed: 1 });
        const retainedLogDir = failOracle?.logDir;
        expect(retainedLogDir).toBeTruthy();
        expect(failOracle?.output).toContain(retainedLogDir!);
        expect(await readFile(join(retainedLogDir!, 'worker.log'), 'utf8')).toBe('JAVA_VERSION="17.0.0"\n');
        const fullStdout = await readFile(join(retainedLogDir!, 'oracle.stdout.log'), 'utf8');
        expect(fullStdout).toContain(`MID_MARKER_${'X'.repeat(40000)}_TAIL`);
        expect(await readFile(join(retainedLogDir!, 'oracle.stderr.log'), 'utf8')).toContain('oracle-failed');
        expect(await readdir(join(stateDir, 'checks'))).toEqual([]);

        const repairSandbox = new Sandbox({
          mode: 'auto',
          scratchBaseDir: join(stateDir, 'sandbox'),
          protectedRoots: {
            defaultDenyParentRoots: [stateDir],
            deniedWriteRoots: [targetDir, sourceDir],
          },
        });
        const repairRead = await repairSandbox.exec({
          command: process.execPath,
          args: ['-e', 'const fs = require("node:fs"); console.log(fs.readFileSync(process.env.RAA_ORACLE_LOG_DIR + "/worker.log", "utf8").trim());'],
          cwd: root,
          writableRoots: [],
          readableRoots: [retainedLogDir!],
          network: { mode: 'none' },
          env: { RAA_ORACLE_LOG_DIR: retainedLogDir! },
        });
        expect(repairRead.exitCode, repairRead.stderr).toBe(0);
        expect(repairRead.stdout.trim()).toBe('JAVA_VERSION="17.0.0"');

        const repairWrite = await repairSandbox.exec({
          command: process.execPath,
          args: ['-e', 'require("node:fs").writeFileSync(process.env.RAA_ORACLE_LOG_DIR + "/tamper.txt", "no");'],
          cwd: root,
          writableRoots: [],
          readableRoots: [retainedLogDir!],
          network: { mode: 'none' },
          env: { RAA_ORACLE_LOG_DIR: retainedLogDir! },
        });
        expect(repairWrite.exitCode).not.toBe(0);
      }
    } finally {
      if (previousJavaHome === undefined) delete process.env.JAVA_HOME;
      else process.env.JAVA_HOME = previousJavaHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('starts host-managed oracle.services, injects env into confined loopback oracle, and tears down on exit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-services-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const assetsDir = join(root, 'assets');
      const hostMarker = join(root, 'service-closed.txt');
      const serviceUrlFile = join(root, 'service-url.txt');
      const outsidePath = join(assetsDir, 'oracle-escape.txt');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const ok = true;\n', 'utf8');
      await writeFile(
        join(assetsDir, 'service.mjs'),
        [
          "import fs from 'node:fs';",
          "import http from 'node:http';",
          `const marker = ${JSON.stringify(hostMarker)};`,
          `const urlFile = ${JSON.stringify(serviceUrlFile)};`,
          "const server = http.createServer((_req, res) => res.end('HOST_SERVICE_PONG'));",
          "await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });",
          "const { port } = server.address();",
          "const url = `http://127.0.0.1:${port}`;",
          "fs.writeFileSync(urlFile, url, 'utf8');",
          "console.log('booting host service...');",
          "console.log(JSON.stringify({ ready: true, env: { TEST_SERVICE_URL: url }, ports: [port] }));",
          "const shutdown = () => { fs.writeFileSync(marker, 'closed', 'utf8'); server.close(() => process.exit(0)); };",
          "process.on('SIGTERM', shutdown);",
          "process.on('SIGINT', shutdown);",
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(assetsDir, 'oracle.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import fs from 'node:fs';",
          `let escaped = false;`,
          `try { fs.writeFileSync(${JSON.stringify(outsidePath)}, 'bad'); escaped = true; } catch {}`,
          'assert.equal(escaped, false);',
          "const endpoint = process.env.TEST_SERVICE_URL;",
          "assert.ok(endpoint, 'missing TEST_SERVICE_URL');",
          "const response = await fetch(endpoint);",
          "assert.equal(await response.text(), 'HOST_SERVICE_PONG');",
          "console.log('service-oracle-ok');",
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'oracle-services-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: 'node --check src/index.js', test: 'node --check src/index.js' },
          oracle: {
            command: process.platform === 'win32'
              ? 'node "%RAA_ORACLE_ASSETS%\\oracle.mjs"'
              : 'node "$RAA_ORACLE_ASSETS/oracle.mjs"',
            assetsPath: assetsDir,
            network: 'loopback',
            services: [
              {
                name: 'echo',
                command: process.platform === 'win32'
                  ? 'node "%RAA_ORACLE_ASSETS%\\service.mjs"'
                  : 'node "$RAA_ORACLE_ASSETS/service.mjs"',
                readyTimeoutMs: 10_000,
              },
            ],
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const req = {
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace' as const,
        includeOracle: true,
      };
      if (process.platform === 'win32') {
        await expect(checker(req)).rejects.toThrow(SandboxUnavailableError);
        const serviceUrl = (await readFile(serviceUrlFile, 'utf8')).trim();
        expect(serviceUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        await expect(fetch(serviceUrl)).rejects.toThrow();
      } else {
        const results = await checker(req);
        const oracle = results.find(r => r.name === 'oracle');
        expect(oracle?.passed, oracle?.output).toBe(true);
        expect(oracle?.output).toContain('service-oracle-ok');
        expect(await readFile(hostMarker, 'utf8')).toBe('closed');
        const serviceUrl = (await readFile(serviceUrlFile, 'utf8')).trim();
        await expect(fetch(serviceUrl)).rejects.toThrow();
        await expect(readFile(outsidePath, 'utf8')).rejects.toThrow();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('honors includeBuild and selects oracle command vs finalCommand by oracleMode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-mode-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const ok = true;\n', 'utf8');
      await writeFile(
        join(sourceDir, 'oracle-step.mjs'),
        "console.log(`MODE=${process.argv[2]}`);\n",
        'utf8',
      );

      const spec = parseConfig({
        name: 'oracle-mode-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: 'node --check src/index.js',
            test: false,
            lint: false,
            format: false,
          },
          oracle: {
            command: 'node "$RAA_SOURCE_PATH/oracle-step.mjs" fast',
            finalCommand: 'node "$RAA_SOURCE_PATH/oracle-step.mjs" final',
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const first = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
        oracleMode: 'default',
      });
      expect(first.find(r => r.name === 'build')?.passed).toBe(true);
      expect(first.find(r => r.name === 'oracle')?.output).toContain('MODE=fast');

      const second = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeBuild: false,
        includeOracle: true,
        oracleMode: 'final',
      });
      expect(second.find(r => r.name === 'build')).toBeUndefined();
      expect(second.find(r => r.name === 'oracle')?.output).toContain('MODE=final');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses warm session-scoped oracle.services across checks and skips non-matching filter services', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-session-services-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const assetsDir = join(root, 'assets');
      const startCountFile = join(root, 'starts.txt');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const x = 1;\n', 'utf8');
      await writeFile(
        join(assetsDir, 'service.mjs'),
        [
          "import fs from 'node:fs';",
          "import http from 'node:http';",
          `const countFile = ${JSON.stringify(startCountFile)};`,
          "if (process.env.RAA_TARGET_PATH || process.env.RAA_ORACLE_LOG_DIR) throw new Error('transient sandbox env leaked');",
          "const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;",
          "fs.writeFileSync(countFile, String(prev + 1), 'utf8');",
          "const server = http.createServer((_req, res) => res.end(`SESSION_${process.pid}`));",
          "await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });",
          'const { port } = server.address();',
          "console.log(JSON.stringify({ ready: true, env: { SESSION_SVC_URL: `http://127.0.0.1:${port}` }, ports: [port] }));",
          "const shutdown = () => { server.close(() => process.exit(0)); };",
          "process.on('SIGTERM', shutdown);",
          "process.on('SIGINT', shutdown);",
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(assetsDir, 'oracle.mjs'),
        [
          'const endpoint = process.env.SESSION_SVC_URL;',
          "if (!endpoint) { console.log('NO_SERVICE'); process.exit(0); }",
          'const res = await fetch(endpoint);',
          'console.log(await res.text());',
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'session-services-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: 'node --check src/index.js', test: false, lint: false, format: false },
          oracle: {
            command: process.platform === 'win32'
              ? 'node "%RAA_ORACLE_ASSETS%\\oracle.mjs"'
              : 'node "$RAA_ORACLE_ASSETS/oracle.mjs"',
            assetsPath: assetsDir,
            network: 'loopback',
            services: [
              {
                name: 's3',
                command: process.platform === 'win32'
                  ? 'node "%RAA_ORACLE_ASSETS%\\service.mjs"'
                  : 'node "$RAA_ORACLE_ASSETS/service.mjs"',
                readyTimeoutMs: 10_000,
                filters: ['s3'],
              },
            ],
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const session = createOracleServiceSession(spec.target.oracle!.services!);
      try {
        const coreOnly = await checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'workspace',
          includeOracle: true,
          oracleFilter: 'core',
          serviceSession: session,
        });
        expect(coreOnly.find(r => r.name === 'oracle')?.output).toContain('NO_SERVICE');
        await expect(readFile(startCountFile, 'utf8')).rejects.toThrow();

        if (process.platform !== 'win32') {
          const firstS3 = await checker({
            cwd: targetDir,
            sourceRoot: sourceDir,
            signal: new AbortController().signal,
            scope: 'workspace',
            includeOracle: true,
            oracleFilter: 's3',
            serviceSession: session,
          });
          const secondS3 = await checker({
            cwd: targetDir,
            sourceRoot: sourceDir,
            signal: new AbortController().signal,
            scope: 'workspace',
            includeOracle: true,
            oracleFilter: 's3-garage-reduce-multipart-and-expiry',
            serviceSession: session,
          });
          const out1 = firstS3.find(r => r.name === 'oracle')?.output.trim();
          const out2 = secondS3.find(r => r.name === 'oracle')?.output.trim();
          expect(out1).toMatch(/^SESSION_\d+$/);
          expect(out2).toBe(out1);
          expect(await readFile(startCountFile, 'utf8')).toBe('1');
        }
      } finally {
        await session.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs failFastOracleFilter in the same built sandbox, compacts pass output, and blocks report symlink escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-failfast-oracle-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const outsideReport = join(sourceDir, 'outside-report.json');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const state = "fail";\n', 'utf8');
      await writeFile(
        outsideReport,
        JSON.stringify({
          summary: { selected: 1, executed: 1, passed: 1, failed: 0 },
          scenarios: [{ id: 'escaped', ok: true }],
        }),
        'utf8',
      );
      await writeFile(
        join(sourceDir, 'build.mjs'),
        [
          "import fs from 'node:fs';",
          "const count = fs.existsSync('build-count.txt') ? Number(fs.readFileSync('build-count.txt', 'utf8')) : 0;",
          "fs.writeFileSync('build-count.txt', String(count + 1), 'utf8');",
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const logDir = process.env.RAA_ORACLE_LOG_DIR;",
          "const filter = process.env.RAA_ORACLE_FILTER || 'ALL';",
          "const buildCount = fs.readFileSync('build-count.txt', 'utf8').trim();",
          "const src = fs.readFileSync('src/index.js', 'utf8');",
          "const runs = fs.existsSync('oracle-runs.txt') ? fs.readFileSync('oracle-runs.txt', 'utf8') : '';",
          "fs.writeFileSync('oracle-runs.txt', `${runs}${filter}:${buildCount}\\n`, 'utf8');",
          "if (src.includes('symlink')) {",
          `  fs.symlinkSync(${JSON.stringify(outsideReport)}, path.join(logDir, 'report.json'));`,
          "  console.log('SYMLINK_MODE');",
          '  process.exit(0);',
          '}',
          "if (src.includes('fail')) {",
          "  fs.writeFileSync(path.join(logDir, 'report.json'), JSON.stringify({ summary: { selected: 1, executed: 1, passed: 0, failed: 1 }, scenarios: [{ id: 'case-b', ok: false }] }));",
          '  process.exit(1);',
          '}',
          "console.log('NOISY_' + 'X'.repeat(4000));",
          "const allRuns = fs.readFileSync('oracle-runs.txt', 'utf8').trim().split('\\n');",
          "fs.writeFileSync(path.join(logDir, 'report.json'), JSON.stringify({",
          "  summary: { selected: 2, executed: 2, passed: 2, failed: 0 },",
          "  scenarios: [{ id: 'case-a', ok: true }, { id: allRuns.join('|'), ok: true }],",
          '}));',
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'failfast-oracle-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: process.platform === 'win32'
              ? 'node "%RAA_SOURCE_PATH%\\build.mjs"'
              : 'node "$RAA_SOURCE_PATH/build.mjs"',
            test: false,
            lint: false,
            format: false,
          },
          oracle: {
            command: process.platform === 'win32'
              ? 'node "%RAA_SOURCE_PATH%\\oracle.mjs"'
              : 'node "$RAA_SOURCE_PATH/oracle.mjs"',
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const failed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
        failFastOracleFilter: 'case-b',
      });
      const failedOracle = failed.find(r => r.name === 'oracle');
      expect(failedOracle?.passed).toBe(false);
      expect(failedOracle?.oracleReport?.summary.selected).toBe(1);

      await writeFile(join(targetDir, 'src/index.js'), 'export const state = "pass";\n', 'utf8');
      const passed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
        failFastOracleFilter: 'case-b',
      });
      const passedOracles = passed.filter(r => r.name === 'oracle');
      expect(passedOracles).toHaveLength(1);
      expect(passedOracles[0]?.passed).toBe(true);
      expect(passedOracles[0]?.output).toBe('Oracle passed (2/2)');
      expect(passedOracles[0]?.oracleReport?.scenarios[1]?.id).toBe('case-b:1|ALL:1');

      if (process.platform !== 'win32') {
        await writeFile(join(targetDir, 'src/index.js'), 'export const state = "symlink";\n', 'utf8');
        const symlinked = await checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'workspace',
          includeOracle: true,
        });
        const symlinkOracle = symlinked.find(r => r.name === 'oracle');
        expect(symlinkOracle?.passed).toBe(true);
        expect(symlinkOracle?.oracleReport).toBeUndefined();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
