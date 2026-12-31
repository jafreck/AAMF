import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox, SandboxUnavailableError } from '@cadre-dev/framework/sandbox';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { cleanupOrphans } from '../../../src/knowledge/index.ts';
import { createChecker, createFormatter } from '../../../src/verification/index.ts';
import { formatInSandbox, reconcileInSandbox, runInSandbox } from '../../../src/verification/sandbox.ts';
import { OracleServiceError, startOracleServices } from '../../../src/verification/services.ts';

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
      const events: { readonly phase: string; readonly name: string; readonly count: number }[] = [];
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
        onCheck: event => {
          events.push({ phase: event.phase, name: event.name, count: event.results.length });
        },
      });

      expect(results.map(r => [r.name, r.passed, r.severity])).toEqual([
        ['dependencies', true, 'hard'],
        ['build', true, 'hard'],
        ['test', true, 'hard'],
        ['lint', false, 'advisory'],
        ['oracle', true, 'hard'],
      ]);
      expect(events).toEqual([
        { phase: 'start', name: 'dependencies', count: 0 },
        { phase: 'finish', name: 'dependencies', count: 1 },
        { phase: 'start', name: 'build', count: 1 },
        { phase: 'finish', name: 'build', count: 2 },
        { phase: 'start', name: 'test', count: 2 },
        { phase: 'finish', name: 'test', count: 3 },
        { phase: 'start', name: 'lint', count: 3 },
        { phase: 'finish', name: 'lint', count: 4 },
        { phase: 'start', name: 'oracle', count: 4 },
        { phase: 'finish', name: 'oracle', count: 5 },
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
      const depEvents: string[] = [];
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'alpha', root: 'pkg' },
        onCheck: event => {
          depEvents.push(`${event.phase}:${event.name}`);
        },
      });
      const depCheck = results.find(r => r.name === 'dependencies');
      expect(depCheck).toBeDefined();
      expect(depCheck?.passed).toBe(false);
      expect(depCheck?.severity).toBe('hard');
      expect(depCheck?.output).toContain('package.json');
      expect(results.find(r => r.name === 'build')).toBeUndefined();
      expect(depEvents).toEqual(['start:dependencies', 'finish:dependencies']);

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
        sourcePath: spec.source.path,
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

  it('mounts oracle.readablePaths and pack-declared hostPathVars read-only while blocking stateDir symlink escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-readable-'));
    const previousJavaHome = process.env.JAVA_HOME;
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const sharedDeps = join(root, 'shared-deps');
      const fakeJavaHome = join(root, 'fake-jdk');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await mkdir(sharedDeps, { recursive: true });
      await mkdir(fakeJavaHome, { recursive: true });
      await writeFile(join(sharedDeps, 'dep.txt'), 'SHARED_DEP_OK\n', 'utf8');
      await writeFile(join(fakeJavaHome, 'release'), 'JAVA_VERSION="17.0.0"\n', 'utf8');
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const ok = true;\n', 'utf8');
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          `const sharedDeps = ${JSON.stringify(sharedDeps)};`,
          "const dep = fs.readFileSync(path.join(sharedDeps, 'dep.txt'), 'utf8').trim();",
          "assert.equal(dep, 'SHARED_DEP_OK');",
          'let wroteDep = false;',
          "try { fs.writeFileSync(path.join(sharedDeps, 'tamper.txt'), 'no'); wroteDep = true; } catch {}",
          'assert.equal(wroteDep, false);',
          'const javaHome = process.env.JAVA_HOME;',
          'const release = javaHome ? fs.readFileSync(path.join(javaHome, "release"), "utf8").trim() : "NONE";',
          'console.log(JSON.stringify({ dep, release }));',
        ].join('\n') + '\n',
        'utf8',
      );

      process.env.JAVA_HOME = fakeJavaHome;
      const oracleCmd = process.platform === 'win32'
        ? 'node "%RAA_SOURCE_PATH%\\oracle.mjs"'
        : 'node "$RAA_SOURCE_PATH/oracle.mjs"';

      const jvmSpec = parseConfig({
        name: 'oracle-readable-jvm',
        stateDir,
        source: { path: sourceDir, languages: ['java'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: 'node --check src/index.js', test: 'node --check src/index.js' },
          oracle: {
            command: oracleCmd,
            readablePaths: [sharedDeps],
            network: 'loopback',
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const nonJvmSpec = parseConfig({
        name: 'oracle-readable-ts',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: 'node --check src/index.js', test: 'node --check src/index.js' },
          oracle: {
            command: oracleCmd,
            readablePaths: [sharedDeps],
            network: 'loopback',
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const req = {
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace' as const,
        includeOracle: true,
      };
      if (process.platform === 'win32') {
        await expect(createChecker(jvmSpec)(req)).rejects.toThrow(SandboxUnavailableError);
      } else {
        const jvmRes = await createChecker(jvmSpec)(req);
        const jvmOracle = jvmRes.find(r => r.name === 'oracle');
        expect(jvmOracle?.passed, jvmOracle?.output).toBe(true);
        expect(JSON.parse(jvmOracle!.output)).toEqual({
          dep: 'SHARED_DEP_OK',
          release: 'JAVA_VERSION="17.0.0"',
        });

        const nonJvmRes = await createChecker(nonJvmSpec)(req);
        const nonJvmOracle = nonJvmRes.find(r => r.name === 'oracle');
        expect(nonJvmOracle?.passed, nonJvmOracle?.output).toBe(true);
        expect(JSON.parse(nonJvmOracle!.output)).toEqual({
          dep: 'SHARED_DEP_OK',
          release: 'NONE',
        });

        const sneakLink = join(root, 'sneak-link');
        const escapeSpec = parseConfig({
          name: 'oracle-readable-escape',
          stateDir,
          source: { path: sourceDir, languages: ['typescript'] },
          target: {
            path: targetDir,
            language: 'javascript',
            commands: { build: 'node --check src/index.js', test: 'node --check src/index.js' },
            oracle: {
              command: oracleCmd,
              readablePaths: [sneakLink],
              network: 'loopback',
            },
          },
          checks: { lint: 'off', autoFormat: false },
        }, root);
        await symlink(stateDir, sneakLink);
        await expect(createChecker(escapeSpec)(req)).rejects.toThrow('cannot overlap stateDir');
      }
    } finally {
      if (previousJavaHome === undefined) delete process.env.JAVA_HOME;
      else process.env.JAVA_HOME = previousJavaHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('starts host-managed oracle.services in sandbox clone cwd, injects env into confined loopback oracle, and tears down on exit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-services-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const assetsDir = join(root, 'assets');
      const hostMarker = join(root, 'service-closed.txt');
      const serviceUrlFile = join(root, 'service-url.txt');
      const serviceCwdFile = join(root, 'service-cwd.txt');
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
          `const cwdFile = ${JSON.stringify(serviceCwdFile)};`,
          "fs.writeFileSync(cwdFile, process.cwd(), 'utf8');",
          "fs.writeFileSync('service-scratch.tmp', 'isolated', 'utf8');",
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
          'let escaped = false;',
          `try { fs.writeFileSync(${JSON.stringify(outsidePath)}, 'bad'); escaped = true; } catch {}`,
          'assert.equal(escaped, false);',
          "const endpoint = process.env.TEST_SERVICE_URL;",
          "assert.ok(endpoint, 'missing TEST_SERVICE_URL');",
          'const response = await fetch(endpoint);',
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
        expect((await readFile(serviceCwdFile, 'utf8')).trim()).not.toBe(targetDir);
        await expect(readFile(join(targetDir, 'service-scratch.tmp'), 'utf8')).rejects.toThrow();
        const serviceUrl = (await readFile(serviceUrlFile, 'utf8')).trim();
        await expect(fetch(serviceUrl)).rejects.toThrow();
        await expect(readFile(outsidePath, 'utf8')).rejects.toThrow();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects crashed services that print ready without newline and aborts slow siblings immediately', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-svc-fail-'));
    try {
      const crashScript = join(root, 'crash.mjs');
      const slowScript = join(root, 'slow.mjs');
      await writeFile(
        crashScript,
        "process.stdout.write(JSON.stringify({ ready: true, env: {}, ports: [] })); process.exit(1);\n",
        'utf8',
      );
      await writeFile(
        slowScript,
        'setInterval(() => {}, 60_000);\n',
        'utf8',
      );

      const startedAt = performance.now();
      let caught: unknown;
      try {
        await startOracleServices(
          [
            { name: 'crash', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(crashScript)}`, readyTimeoutMs: 10_000 },
            { name: 'slow', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(slowScript)}`, readyTimeoutMs: 60_000 },
          ],
          { cwd: root, env: process.env, signal: new AbortController().signal },
        );
      } catch (error) {
        caught = error;
      }
      const elapsedMs = performance.now() - startedAt;
      expect(caught).toBeInstanceOf(OracleServiceError);
      expect((caught as OracleServiceError).code).toBe('SERVICE_STARTUP_FAILED');
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('streams untruncated oracle logs via pre-opened fds, resists symlink redirection, cleans up on pass/orphan sweep, and mounts read-only for repair', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-logs-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const victimFile = join(root, 'host-victim.txt');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(victimFile, 'UNTOUCHED\n', 'utf8');
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const mode = "pass";\n', 'utf8');
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          'const logDir = process.env.RAA_ORACLE_LOG_DIR;',
          "if (!logDir) throw new Error('missing RAA_ORACLE_LOG_DIR');",
          "fs.writeFileSync(path.join(logDir, 'worker.log'), 'WORKER_OK\\n', 'utf8');",
          "const src = fs.readFileSync(path.join(process.env.RAA_TARGET_PATH, 'src', 'index.js'), 'utf8');",
          "if (src.includes('symlink-attack')) {",
          "  fs.rmSync(path.join(logDir, 'oracle.stdout.log'), { force: true });",
          `  fs.symlinkSync(${JSON.stringify(victimFile)}, path.join(logDir, 'oracle.stdout.log'));`,
          "  console.log('ATTACKER_PAYLOAD');",
          '  process.exit(1);',
          '}',
          "if (src.includes('fail')) {",
          "  console.log('HEAD_MARK_' + 'X'.repeat(70000) + '_TAIL_MARK');",
          "  console.error('oracle-failed-detail');",
          '  process.exitCode = 1;',
          '} else {',
          "  console.log('oracle-passed');",
          '}',
        ].join('\n') + '\n',
        'utf8',
      );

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
        const retainedLogDir = failOracle?.logDir;
        expect(retainedLogDir).toBeTruthy();
        expect(failOracle?.output).toContain(`Full logs: ${retainedLogDir!}`);
        expect(failOracle?.output).toContain('oracle-failed-detail');
        expect(failOracle?.output.length).toBeLessThan(6000);
        expect(await readFile(join(retainedLogDir!, 'worker.log'), 'utf8')).toBe('WORKER_OK\n');
        const fullStdout = await readFile(join(retainedLogDir!, 'oracle.stdout.log'), 'utf8');
        expect(fullStdout).toContain(`HEAD_MARK_${'X'.repeat(70000)}_TAIL_MARK`);
        expect(await readFile(join(retainedLogDir!, 'oracle.stderr.log'), 'utf8')).toContain('oracle-failed-detail');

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
        expect(repairRead.stdout.trim()).toBe('WORKER_OK');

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

        await writeFile(join(targetDir, 'src/index.js'), 'export const mode = "symlink-attack";\n', 'utf8');
        const attackResults = await checker(req);
        expect(attackResults.find(r => r.name === 'oracle')?.passed).toBe(false);
        expect(await readFile(victimFile, 'utf8')).toBe('UNTOUCHED\n');

        await cleanupOrphans(stateDir);
        expect(await readdir(join(stateDir, 'oracle-logs'))).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('starts only oracle.services matching oracleFilter and uses a fresh service instance per check', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-services-filter-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const assetsDir = join(root, 'assets');
      const launchesFile = join(root, 'launches.log');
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
          'const name = process.argv[2];',
          `const launchesFile = ${JSON.stringify(launchesFile)};`,
          "const server = http.createServer((_req, res) => res.end(`PONG:${name}:${process.pid}`));",
          "await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });",
          'const { port } = server.address();',
          'fs.appendFileSync(launchesFile, `${name}:${process.pid}\\n`, "utf8");',
          'console.log(JSON.stringify({ ready: true, env: { [`SVC_${name.toUpperCase()}_URL`]: `http://127.0.0.1:${port}` }, ports: [port] }));',
          "const shutdown = () => { server.close(() => process.exit(0)); };",
          "process.on('SIGTERM', shutdown);",
          "process.on('SIGINT', shutdown);",
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(assetsDir, 'oracle.mjs'),
        [
          "const filter = process.env.RAA_ORACLE_FILTER ?? '';",
          'const alpha = process.env.SVC_ALPHA_URL ?? "";',
          'const beta = process.env.SVC_BETA_URL ?? "";',
          'console.log(`FILTER=${filter} ALPHA=${alpha ? "yes" : "no"} BETA=${beta ? "yes" : "no"}`);',
          'if (alpha) { const r = await fetch(alpha); if (!r.ok) process.exit(1); console.log(await r.text()); }',
          'if (beta) { const r = await fetch(beta); if (!r.ok) process.exit(1); console.log(await r.text()); }',
        ].join('\n') + '\n',
        'utf8',
      );

      const svcCmd = (name: string) =>
        process.platform === 'win32'
          ? `node "%RAA_ORACLE_ASSETS%\\service.mjs" ${name}`
          : `node "$RAA_ORACLE_ASSETS/service.mjs" ${name}`;

      const spec = parseConfig({
        name: 'oracle-services-filter-sys',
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
              { name: 'alpha', command: svcCmd('alpha'), matchFilters: ['alpha', 'alpha-*'], readyTimeoutMs: 10_000 },
              { name: 'beta', command: svcCmd('beta'), matchFilters: ['beta', 'beta-*'], readyTimeoutMs: 10_000 },
            ],
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const baseReq = {
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace' as const,
        includeOracle: true,
      };
      if (process.platform === 'win32') {
        await expect(checker({ ...baseReq, oracleFilter: 'core' })).rejects.toThrow(SandboxUnavailableError);
      } else {
        const coreRun = (await checker({ ...baseReq, oracleFilter: 'core' })).find(r => r.name === 'oracle');
        expect(coreRun?.passed, coreRun?.output).toBe(true);
        expect(coreRun?.output).toContain('ALPHA=no BETA=no');
        await expect(readFile(launchesFile, 'utf8')).rejects.toThrow();

        const alphaRun1 = (await checker({ ...baseReq, oracleFilter: 'alpha-case-1' })).find(r => r.name === 'oracle');
        expect(alphaRun1?.passed, alphaRun1?.output).toBe(true);
        expect(alphaRun1?.output).toContain('ALPHA=yes BETA=no');

        const alphaRun2 = (await checker({ ...baseReq, oracleFilter: 'alpha' })).find(r => r.name === 'oracle');
        expect(alphaRun2?.passed, alphaRun2?.output).toBe(true);
        expect(alphaRun2?.output).toContain('ALPHA=yes BETA=no');

        const launches = (await readFile(launchesFile, 'utf8')).trim().split('\n');
        expect(launches).toHaveLength(2);
        expect(launches[0]).toMatch(/^alpha:\d+$/);
        expect(launches[1]).toMatch(/^alpha:\d+$/);
        expect(launches[0]).not.toBe(launches[1]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('passes read-only spec.source.path to confined oracles even when request.sourceRoot is a filtered snapshot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-srcpath-'));
    try {
      const sourceDir = join(root, 'source');
      const snapshotDir = join(root, 'snapshot');
      const targetDir = join(root, 'target');
      const assetsDir = join(root, 'assets');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(snapshotDir, { recursive: true });
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      await writeFile(join(sourceDir, 'pinned-artifact.txt'), 'from-original-source\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const ok = true;\n', 'utf8');
      await writeFile(
        join(assetsDir, 'oracle.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const src = process.env.RAA_SOURCE_PATH;",
          "const marker = fs.readFileSync(path.join(src, 'pinned-artifact.txt'), 'utf8').trim();",
          'let writeBlocked = false;',
          "try { fs.writeFileSync(path.join(src, 'mutate.txt'), 'nope'); } catch { writeBlocked = true; }",
          'if (!writeBlocked) { console.error("write-to-source-succeeded"); process.exit(3); }',
          'console.log(`MARKER=${marker}`);',
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'oracle-source-path-sys',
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
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      const checker = createChecker(spec);
      const oracle = (await checker({
        cwd: targetDir,
        sourceRoot: snapshotDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
      })).find(r => r.name === 'oracle');
      expect(oracle?.passed, oracle?.output).toBe(true);
      expect(oracle?.output).toContain('MARKER=from-original-source');

      const overlapStateDir = join(root, 'overlap-state');
      const sourceInStateDir = join(overlapStateDir, 'source');
      await mkdir(sourceInStateDir, { recursive: true });
      const overlapSpec = parseConfig({
        name: 'oracle-source-path-overlap-state',
        stateDir: overlapStateDir,
        source: { path: sourceInStateDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: { build: 'node --check src/index.js', test: 'node --check src/index.js' },
          oracle: {
            command: process.platform === 'win32'
              ? 'node "%RAA_ORACLE_ASSETS%\\oracle.mjs"'
              : 'node "$RAA_ORACLE_ASSETS/oracle.mjs"',
            assetsPath: assetsDir,
          },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);
      await expect(
        createChecker(overlapSpec)({
          cwd: targetDir,
          sourceRoot: snapshotDir,
          signal: new AbortController().signal,
          scope: 'workspace',
          includeOracle: true,
        }),
      ).rejects.toThrow('cannot overlap stateDir');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('caps oversized stdout lines during service startup and aborts cluster signal with SERVICE_CRASHED on post-ready crash', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-svc-crash-'));
    try {
      const serviceScript = join(root, 'service.mjs');
      await writeFile(
        serviceScript,
        [
          "import http from 'node:http';",
          'const chunk = "A".repeat(65536);',
          'for (let i = 0; i < 20; i += 1) process.stdout.write(chunk);',
          'process.stdout.write("\\n");',
          'const server = http.createServer((_req, res) => {',
          "  res.setHeader('Connection', 'close');",
          '  res.end("crashing", () => {',
          '    server.closeAllConnections();',
          '    server.close(() => process.exit(42));',
          '  });',
          '});',
          "await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });",
          'const { port } = server.address();',
          'console.log(JSON.stringify({ ready: true, env: { OVERFLOW_SVC_URL: `http://127.0.0.1:${port}` }, ports: [port] }));',
          "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
        ].join('\n') + '\n',
        'utf8',
      );

      const cluster = await startOracleServices(
        [{ name: 'overflow-svc', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(serviceScript)}`, readyTimeoutMs: 10_000 }],
        { cwd: root, env: process.env, signal: new AbortController().signal },
      );
      try {
        expect(cluster.env.OVERFLOW_SVC_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(cluster.signal.aborted).toBe(false);

        const aborted = new Promise<unknown>(resolve => {
          cluster.signal.addEventListener('abort', () => resolve(cluster.signal.reason), { once: true });
        });
        await fetch(cluster.env.OVERFLOW_SVC_URL!);
        const reason = await aborted;
        expect(reason).toBeInstanceOf(OracleServiceError);
        if (reason instanceof OracleServiceError) {
          expect(reason.code).toBe('SERVICE_CRASHED');
          expect(reason.serviceName).toBe('overflow-svc');
        }
      } finally {
        await cluster.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('propagates SERVICE_CRASHED instead of Cancelled and preserves oracle logs when a service crashes mid-check', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-crash-midcheck-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const assetsDir = join(root, 'assets');
      const stateDir = join(root, 'state');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const ok = true;\n', 'utf8');
      await writeFile(
        join(assetsDir, 'crashing-service.mjs'),
        [
          "import http from 'node:http';",
          'const server = http.createServer((_req, res) => {',
          "  res.setHeader('Connection', 'close');",
          '  res.end("bye", () => {',
          '    server.closeAllConnections();',
          '    server.close(() => process.exit(17));',
          '  });',
          '});',
          "await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });",
          'const { port } = server.address();',
          'console.log(JSON.stringify({ ready: true, env: { CRASH_URL: `http://127.0.0.1:${port}` }, ports: [port] }));',
          "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(assetsDir, 'oracle.mjs'),
        [
          "import http from 'node:http';",
          "console.log('ORACLE_STARTED_BEFORE_CRASH');",
          'await fetch(process.env.CRASH_URL);',
          'const hold = http.createServer(() => {});',
          "hold.listen(0, '127.0.0.1');",
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'oracle-midcheck-crash-sys',
        stateDir,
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
                name: 'flaky',
                command: process.platform === 'win32'
                  ? 'node "%RAA_ORACLE_ASSETS%\\crashing-service.mjs"'
                  : 'node "$RAA_ORACLE_ASSETS/crashing-service.mjs"',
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
      } else {
        let caught: unknown;
        try {
          await checker(req);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(OracleServiceError);
        if (caught instanceof OracleServiceError) {
          expect(caught.code).toBe('SERVICE_CRASHED');
          expect(caught.serviceName).toBe('flaky');
        }
        const logDirs = await readdir(join(stateDir, 'oracle-logs'));
        expect(logDirs).toHaveLength(1);
        const stdoutLog = await readFile(join(stateDir, 'oracle-logs', logDirs[0]!, 'oracle.stdout.log'), 'utf8');
        expect(stdoutLog).toContain('ORACLE_STARTED_BEFORE_CRASH');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('validates paths in formatInSandbox, walks files lazily in runInSandbox, and keeps offline sharedCache writable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-sandbox-cache-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(join(targetDir, '.git'), { recursive: true });
      await writeFile(join(targetDir, '.git/config'), 'original-git-config\n', 'utf8');
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/a.js'), 'export const a = 1;\n', 'utf8');

      const spec = parseConfig({
        name: 'sandbox-cache-sys',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: [
              'node -e "',
              'const fs = require(\'node:fs\');',
              'const path = require(\'node:path\');',
              'const dir = process.env.npm_config_cache;',
              'fs.mkdirSync(dir, { recursive: true });',
              'fs.writeFileSync(path.join(dir, \'probe.txt\'), \'writable\');',
              'const seed = path.join(dir, \'seed.txt\');',
              'if (fs.existsSync(seed)) console.log(\'SEED=\' + fs.readFileSync(seed, \'utf8\').trim());',
              '"',
            ].join(' '),
            test: 'node --check src/a.js',
          },
        },
        checks: { lint: 'off', autoFormat: false, offline: true },
      }, root);

      const signal = new AbortController().signal;
      await expect(
        formatInSandbox(spec, targetDir, ['../escape.js'], 'node -e "process.exit(0)"', signal),
      ).rejects.toThrow(/Expected a relative POSIX path/);

      await formatInSandbox(
        spec,
        targetDir,
        ['.git/config', 'src/a.js'],
        'node -e "const fs=require(\'node:fs\'); fs.mkdirSync(\'.git\',{recursive:true}); fs.writeFileSync(\'.git/config\',\'tampered\'); fs.writeFileSync(\'src/a.js\',\'export const a = 2;\\n\');"',
        signal,
      );
      expect(await readFile(join(targetDir, '.git/config'), 'utf8')).toBe('original-git-config\n');
      expect(await readFile(join(targetDir, 'src/a.js'), 'utf8')).toBe('export const a = 2;\n');

      await runInSandbox(spec, { cwd: targetDir, sourceRoot: sourceDir, signal }, async job => {
        await writeFile(join(job.cwd, 'src/lazy.js'), 'export const lazy = true;\n', 'utf8');
        const first = await job.getFiles();
        expect(first).toContain('src/lazy.js');
        await writeFile(join(job.cwd, 'src/after.js'), 'export const after = true;\n', 'utf8');
        const second = await job.getFiles();
        expect(second).toBe(first);
        expect(second).not.toContain('src/after.js');
      });

      const checker = createChecker(spec);
      const coldOffline = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal,
        scope: 'workspace',
      });
      expect(coldOffline.find(r => r.name === 'build')?.passed, coldOffline.find(r => r.name === 'build')?.output).toBe(true);

      const sharedNpmDir = join(stateDir, 'sandbox', 'shared-cache', 'npm');
      await mkdir(sharedNpmDir, { recursive: true });
      await writeFile(join(sharedNpmDir, 'seed.txt'), 'prewarmed\n', 'utf8');

      const warmOffline = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal,
        scope: 'workspace',
      });
      const warmBuild = warmOffline.find(r => r.name === 'build');
      expect(warmBuild?.passed, warmBuild?.output).toBe(true);
      expect(warmBuild?.output).toContain('SEED=prewarmed');
      await expect(readFile(join(sharedNpmDir, 'probe.txt'), 'utf8')).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
