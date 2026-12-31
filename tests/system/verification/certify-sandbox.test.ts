import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { SandboxUnavailableError } from '@cadre-dev/framework/sandbox';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { runCertifyInSandbox } from '../../../src/verification/sandbox.ts';

describe('read-only source certification sandbox', () => {
  it('mounts source.path read-only at RAA_SOURCE_PATH with writable workDir and cleans up temporary dirs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-certify-ro-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const extraReadable = join(root, 'extra-readable');
      await Promise.all([
        mkdir(sourceDir, { recursive: true }),
        mkdir(targetDir, { recursive: true }),
        mkdir(extraReadable, { recursive: true }),
      ]);
      await writeFile(join(sourceDir, 'fixture.txt'), 'SOURCE_CONTENT\n', 'utf8');
      await writeFile(join(extraReadable, 'ref.txt'), 'EXTRA_REF\n', 'utf8');

      const spec = parseConfig({
        name: 'certify-ro-sys',
        stateDir,
        source: { path: sourceDir, languages: ['python'] },
        target: { path: targetDir, language: 'rust' },
      }, root);

      const probeScript = [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const src = process.env.RAA_SOURCE_PATH;',
        "const content = fs.readFileSync(path.join(src, 'fixture.txt'), 'utf8').trim();",
        "const ref = fs.readFileSync(path.join(process.env.EXTRA_REF_DIR, 'ref.txt'), 'utf8').trim();",
        "fs.writeFileSync(path.join(process.cwd(), 'artifact.txt'), 'WORK_OK', 'utf8');",
        'let wroteSource = false;',
        "try { fs.writeFileSync(path.join(src, 'tamper.txt'), 'bad'); wroteSource = true; } catch {}",
        'console.log(JSON.stringify({ content, ref, wroteSource, cwd: process.cwd(), src }));',
      ].join(' ');

      const signal = new AbortController().signal;
      let capturedWorkDir = '';
      let capturedSourceRoot = '';

      await runCertifyInSandbox(
        spec,
        signal,
        {
          readableRoots: [extraReadable],
          extraEnv: { EXTRA_REF_DIR: extraReadable },
        },
        async job => {
          capturedWorkDir = job.workDir;
          capturedSourceRoot = job.sourceRoot;
          expect(job.sourceRoot).toBe(await realpath(sourceDir));

          const result = await job.exec(`node -e ${JSON.stringify(probeScript)}`);
          expect(result.exitCode, result.stderr).toBe(0);
          const parsed = JSON.parse(result.stdout.trim()) as {
            content: string;
            ref: string;
            wroteSource: boolean;
            cwd: string;
            src: string;
          };
          expect(parsed.content).toBe('SOURCE_CONTENT');
          expect(parsed.ref).toBe('EXTRA_REF');
          expect(parsed.wroteSource).toBe(false);
          expect(parsed.cwd).toBe(await realpath(job.workDir));
          expect(parsed.src).toBe(job.sourceRoot);
          expect(await readFile(join(job.workDir, 'artifact.txt'), 'utf8')).toBe('WORK_OK');

          const inSourceCwd = await job.exec(
            `node -e "const fs = require('node:fs'); let wrote = false; try { fs.writeFileSync('in-source.txt', 'no'); wrote = true; } catch {} console.log(JSON.stringify({ cwd: process.cwd(), wrote }));"`,
            { cwd: job.sourceRoot },
          );
          expect(inSourceCwd.exitCode, inSourceCwd.stderr).toBe(0);
          const inSourceParsed = JSON.parse(inSourceCwd.stdout.trim()) as { cwd: string; wrote: boolean };
          expect(inSourceParsed.cwd).toBe(job.sourceRoot);
          expect(inSourceParsed.wrote).toBe(false);
        },
      );

      expect(capturedSourceRoot).toBe(await realpath(sourceDir));
      await expect(readFile(join(sourceDir, 'tamper.txt'), 'utf8')).rejects.toThrow();
      await expect(readFile(join(sourceDir, 'in-source.txt'), 'utf8')).rejects.toThrow();
      await expect(readdir(capturedWorkDir)).rejects.toThrow();
      expect(await readdir(join(stateDir, 'checks'))).toEqual([]);

      await expect(
        runCertifyInSandbox(spec, signal, { readableRoots: [stateDir] }, async () => undefined),
      ).rejects.toThrow(/cannot overlap stateDir/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('executes source repos containing absolute .venv/bin symlinks on PATH with narrow read roots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-certify-venv-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const extToolPrefix = join(root, 'ext-runtime');
      const extToolBin = join(extToolPrefix, 'bin');
      const extToolLib = join(extToolPrefix, 'lib');
      const unrelatedSecretDir = join(root, 'unrelated-secret');
      const localBinRel = preservesPosixMode() ? '.venv/bin' : '.venv/Scripts';
      const venvBin = join(sourceDir, localBinRel);

      await Promise.all([
        mkdir(venvBin, { recursive: true }),
        mkdir(targetDir, { recursive: true }),
        mkdir(extToolBin, { recursive: true }),
        mkdir(extToolLib, { recursive: true }),
        mkdir(unrelatedSecretDir, { recursive: true }),
      ]);

      await writeFile(join(extToolLib, 'data.txt'), 'RUNTIME_LIB_OK\n', 'utf8');
      await writeFile(join(unrelatedSecretDir, 'secret.txt'), 'DO_NOT_READ\n', 'utf8');

      const toolName = preservesPosixMode() ? 'certify-venv-tool' : 'certify-venv-tool.cmd';
      const extToolPath = join(extToolBin, toolName);
      if (preservesPosixMode()) {
        await writeFile(
          extToolPath,
          `#!/bin/sh\necho "TOOL_OK:$(cat ${JSON.stringify(join(extToolLib, 'data.txt'))})"\n`,
          'utf8',
        );
        await chmod(extToolPath, 0o755);
      } else {
        await writeFile(
          extToolPath,
          `@echo off\r\ntype ${JSON.stringify(join(extToolLib, 'data.txt'))}\r\n`,
          'utf8',
        );
      }
      await symlink(extToolPath, join(venvBin, toolName));

      const spec = parseConfig({
        name: 'certify-venv-sys',
        stateDir,
        source: { path: sourceDir, languages: ['python'] },
        target: { path: targetDir, language: 'rust' },
      }, root);

      await runCertifyInSandbox(spec, new AbortController().signal, {}, async job => {
        const runTool = await job.exec(toolName);
        expect(runTool.exitCode, runTool.stderr).toBe(0);
        expect(runTool.stdout).toContain('RUNTIME_LIB_OK');

        const inspectScript = [
          "const fs = require('node:fs');",
          'let readSecret = false;',
          "try { fs.readFileSync(process.env.SECRET_PATH, 'utf8'); readSecret = true; } catch {}",
          'console.log(JSON.stringify({ pathEntries: (process.env.PATH || "").split(process.env.PATH_DELIM), readSecret }));',
        ].join(' ');
        const inspectEnv = await job.exec(`node -e ${JSON.stringify(inspectScript)}`, {
          vars: {
            SECRET_PATH: join(unrelatedSecretDir, 'secret.txt'),
            PATH_DELIM: delimiter,
          },
        });
        expect(inspectEnv.exitCode, inspectEnv.stderr).toBe(0);
        const info = JSON.parse(inspectEnv.stdout.trim()) as { pathEntries: string[]; readSecret: boolean };
        const expectedBinDir = join(job.sourceRoot, localBinRel);
        const venvIndex = info.pathEntries.indexOf(expectedBinDir);
        const nodeBinIndex = info.pathEntries.indexOf(dirname(process.execPath));
        expect(venvIndex).toBeGreaterThanOrEqual(0);
        expect(nodeBinIndex).toBeGreaterThan(venvIndex);
        expect(info.readSecret).toBe(false);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('wires sourceAdapters cache, sharedCache, offline env, unix-socket dir, and loopback services', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-certify-env-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const sharedPipDir = join(stateDir, 'sandbox', 'shared-cache', 'pip');
      await Promise.all([
        mkdir(sourceDir, { recursive: true }),
        mkdir(targetDir, { recursive: true }),
        mkdir(sharedPipDir, { recursive: true }),
      ]);
      await writeFile(join(sharedPipDir, 'wheel.txt'), 'PREWARMED_WHEEL\n', 'utf8');

      const spec = parseConfig({
        name: 'certify-env-sys',
        stateDir,
        source: { path: sourceDir, languages: ['python', 'typescript'] },
        target: { path: targetDir, language: 'rust' },
      }, root);

      const signal = new AbortController().signal;
      await runCertifyInSandbox(
        spec,
        signal,
        { network: 'unix-socket', extraEnv: { CUSTOM_TOP: 'top-val' } },
        async job => {
          expect(job.socketDir).toBeTruthy();
          const res = await job.exec(
            [
              'node -e "',
              "const fs = require('node:fs');",
              "const path = require('node:path');",
              'const pipDir = process.env.PIP_CACHE_DIR;',
              "const seed = fs.readFileSync(path.join(pipDir, 'wheel.txt'), 'utf8').trim();",
              "fs.writeFileSync(path.join(pipDir, 'written.txt'), 'isolated', 'utf8');",
              'console.log(JSON.stringify({',
              '  seed,',
              '  pipNoIndex: process.env.PIP_NO_INDEX,',
              '  npmOffline: process.env.npm_config_offline,',
              '  npmCache: Boolean(process.env.npm_config_cache),',
              '  xdgCache: Boolean(process.env.XDG_CACHE_HOME),',
              '  socketDir: process.env.RAA_ORACLE_SOCKET_DIR,',
              '  customTop: process.env.CUSTOM_TOP,',
              '  perExec: process.env.PER_EXEC,',
              '}));"',
            ].join(' '),
            { vars: { PER_EXEC: 'exec-val' } },
          );
          expect(res.exitCode, res.stderr).toBe(0);
          const env = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
          expect(env).toEqual({
            seed: 'PREWARMED_WHEEL',
            pipNoIndex: '1',
            npmOffline: 'true',
            npmCache: true,
            xdgCache: true,
            socketDir: job.socketDir,
            customTop: 'top-val',
            perExec: 'exec-val',
          });
        },
      );
      await expect(readFile(join(sharedPipDir, 'written.txt'), 'utf8')).rejects.toThrow();

      const serviceScript = join(root, 'certify-service.mjs');
      const serviceClosedMarker = join(root, 'certify-service-closed.txt');
      await writeFile(
        serviceScript,
        [
          "import fs from 'node:fs';",
          "import http from 'node:http';",
          `const marker = ${JSON.stringify(serviceClosedMarker)};`,
          "const server = http.createServer((_req, res) => res.end('CERTIFY_SVC_OK'));",
          "await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });",
          'const { port } = server.address();',
          'const url = `http://127.0.0.1:${port}`;',
          'console.log(JSON.stringify({ ready: true, env: { CERTIFY_SVC_URL: url }, ports: [port] }));',
          "const shutdown = () => { fs.writeFileSync(marker, 'closed', 'utf8'); server.close(() => process.exit(0)); };",
          "process.on('SIGTERM', shutdown);",
          "process.on('SIGINT', shutdown);",
        ].join('\n') + '\n',
        'utf8',
      );

      const services = [
        {
          name: 'api',
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(serviceScript)}`,
          readyTimeoutMs: 10_000,
          matchFilters: ['api*'],
        },
      ];

      await expect(
        runCertifyInSandbox(spec, signal, { services, oracleFilter: 'api-test' }, async () => undefined),
      ).rejects.toThrow(/network: loopback/);

      const runWithService = () => runCertifyInSandbox(
        spec,
        signal,
        { network: 'loopback', services, oracleFilter: 'api-test' },
        async job => {
          const res = await job.exec(
            `node -e "fetch(process.env.CERTIFY_SVC_URL).then(r => r.text()).then(t => console.log(t))"`,
          );
          expect(res.exitCode, res.stderr).toBe(0);
          expect(res.stdout.trim()).toBe('CERTIFY_SVC_OK');
        },
      );
      if (process.platform === 'win32') {
        await expect(runWithService()).rejects.toThrow(SandboxUnavailableError);
      } else {
        await runWithService();
        expect(await readFile(serviceClosedMarker, 'utf8')).toBe('closed');
      }

      const symlinkStateDir = join(root, 'symlink-cache-state');
      await mkdir(join(symlinkStateDir, 'sandbox'), { recursive: true });
      await symlink(root, join(symlinkStateDir, 'sandbox', 'shared-cache'));
      const symlinkCacheSpec = parseConfig({
        name: 'certify-symlink-cache',
        stateDir: symlinkStateDir,
        source: { path: sourceDir, languages: ['python'] },
        target: { path: targetDir, language: 'rust' },
      }, root);
      await expect(
        runCertifyInSandbox(symlinkCacheSpec, signal, {}, async () => undefined),
      ).rejects.toThrow(/symlinked shared cache/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('supports explicit confinement: none via Sandbox mode disabled and respects spec.checks.offline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-certify-none-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const outsideMarker = join(root, 'unconfined-marker.txt');
      await Promise.all([
        mkdir(sourceDir, { recursive: true }),
        mkdir(targetDir, { recursive: true }),
      ]);

      const onlineSpec = parseConfig({
        name: 'certify-none-online',
        stateDir,
        source: { path: sourceDir, languages: ['python'] },
        target: { path: targetDir, language: 'rust' },
        checks: { offline: false },
      }, root);

      const unconfinedScript = [
        "const fs = require('node:fs');",
        "fs.writeFileSync(process.env.MARKER_PATH, 'unconfined', 'utf8');",
        'console.log(JSON.stringify({ pipNoIndex: process.env.PIP_NO_INDEX ?? null, sourcePath: process.env.RAA_SOURCE_PATH, ci: process.env.CI }));',
      ].join(' ');
      await runCertifyInSandbox(
        onlineSpec,
        new AbortController().signal,
        { confinement: 'none' },
        async job => {
          const res = await job.exec(`node -e ${JSON.stringify(unconfinedScript)}`, {
            vars: { MARKER_PATH: outsideMarker },
          });
          expect(res.exitCode, res.stderr).toBe(0);
          const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
          expect(parsed).toEqual({
            pipNoIndex: null,
            sourcePath: job.sourceRoot,
            ci: '1',
          });
        },
      );
      expect(await readFile(outsideMarker, 'utf8')).toBe('unconfined');

      const offlineSpec = parseConfig({
        name: 'certify-none-offline',
        stateDir,
        source: { path: sourceDir, languages: ['python'] },
        target: { path: targetDir, language: 'rust' },
        checks: { offline: true },
      }, root);

      await runCertifyInSandbox(
        offlineSpec,
        new AbortController().signal,
        { confinement: 'none' },
        async job => {
          const res = await job.exec(
            `node -e "console.log(JSON.stringify({ pipNoIndex: process.env.PIP_NO_INDEX ?? null }))"`,
          );
          expect(res.exitCode, res.stderr).toBe(0);
          expect(JSON.parse(res.stdout.trim())).toEqual({ pipNoIndex: '1' });
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
