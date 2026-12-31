import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfinementCheckResult } from '@cadre-dev/framework/sandbox';
import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import {
  containsPath,
  makeWritableRecursive,
  resolveExecutable,
} from '../../../src/fs.ts';
import { language } from '../../../src/languages/index.ts';
import { verifyConfinement } from '../../../src/confinement.ts';
import { errorCode } from '../../../src/platform.ts';
import { targetTools } from '../../../src/preflight.ts';
import { trimOutput } from '../../../src/verification/index.ts';
import {
  cloneDirectory,
  collectLocalBinReadRoots,
  directCommand,
  formatInSandbox,
  openExclusiveLogStream,
  resolveLanguageHostPaths,
  withOracleLogs,
} from '../../../src/verification/sandbox.ts';

describe('sandbox directCommand parser', () => {
  it('parses simple commands without invoking a shell', () => {
    expect(directCommand('cargo test --workspace')).toEqual({
      command: 'cargo',
      args: ['test', '--workspace'],
    });
    expect(directCommand('pytest "tests/unit"')).toEqual({
      command: 'pytest',
      args: ['tests/unit'],
    });
    const rSpec = parseConfig({
      name: 'r-direct',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'r' },
    }, '/workspace');
    const rAdapter = language(rSpec, 'r');
    expect(directCommand(rAdapter.build!.workspace)).toEqual({
      command: 'Rscript',
      args: ['-e', "invisible(lapply(list.files('R', full.names=TRUE), parse))"],
    });
    expect(directCommand(rAdapter.test!.workspace)).toEqual({
      command: 'Rscript',
      args: ['-e', "testthat::test_dir('tests/testthat')"],
    });
  });

  it('falls back to shell for pipelines, env vars, globs, expansions, comments, escapes, or builtins', () => {
    expect(directCommand('cmake -S . -B build && cmake --build build')).toBeUndefined();
    expect(directCommand('echo hello')).toBeUndefined();
    expect(directCommand('node $RAA_SOURCE_PATH/oracle.mjs')).toBeUndefined();
    expect(directCommand('NODE_ENV=test npm test')).toBeUndefined();
    expect(directCommand('ls *.ts')).toBeUndefined();
    expect(directCommand('ls file?.ts')).toBeUndefined();
    expect(directCommand('ls [a-z].ts')).toBeUndefined();
    expect(directCommand('ls ~/docs')).toBeUndefined();
    expect(directCommand('cargo test # comment')).toBeUndefined();
    expect(directCommand('(cargo test)')).toBeUndefined();
    expect(directCommand('cp {a,b} dest')).toBeUndefined();
    expect(directCommand('cat path\\ with\\ space')).toBeUndefined();
    expect(directCommand('echo "escaped\\nchar"')).toBeUndefined();
  });

  it('trims multi-byte UTF-8 output cleanly within byte bounds without splitting surrogate pairs', () => {
    const emoji = '🚀';
    const largeEmoji = emoji.repeat(12_000);
    const trimmedEmoji = trimOutput(largeEmoji, '');
    expect(Buffer.byteLength(trimmedEmoji, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(trimmedEmoji).toContain('... [truncated] ...');
    expect(trimmedEmoji.isWellFormed()).toBe(true);

    const largeCjk = '漢'.repeat(20_000);
    const trimmedCjk = trimOutput(largeCjk, '');
    expect(Buffer.byteLength(trimmedCjk, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(trimmedCjk.isWellFormed()).toBe(true);
  });

  it('skips shell builtins in preflight targetTools validation', () => {
    const spec = parseConfig({
      name: 'builtin-cmd',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'cd . && node --version',
          test: 'true',
        },
      },
    }, '/workspace');
    expect(targetTools(spec)).toEqual([]);
  });

  it('skips lint and format.fix tools when disabled by checks config', () => {
    const disabledSpec = parseConfig({
      name: 'disabled-tools',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'true',
          test: 'true',
          lint: 'definitely-missing-linter-bin --check',
          format: { fix: 'definitely-missing-formatter-bin --write' },
        },
      },
      checks: { lint: 'off', autoFormat: false },
    }, '/workspace');
    expect(targetTools(disabledSpec)).toEqual([]);

    const lintEnabledSpec = parseConfig({
      name: 'lint-enabled',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'true',
          test: 'true',
          lint: 'definitely-missing-linter-bin --check',
        },
      },
      checks: { lint: 'advisory', autoFormat: false },
    }, '/workspace');
    expect(() => targetTools(lintEnabledSpec)).toThrow(/definitely-missing-linter-bin/);

    const formatEnabledSpec = parseConfig({
      name: 'format-enabled',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'true',
          test: 'true',
          format: { fix: 'definitely-missing-formatter-bin --write' },
        },
      },
      checks: { lint: 'off', autoFormat: true },
    }, '/workspace');
    expect(() => targetTools(formatEnabledSpec)).toThrow(/definitely-missing-formatter-bin/);
  });

  it('handles Windows mixed-case Path, platform-specific containsPath, and ENOENT in makeWritableRecursive', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-platform-unit-'));
    try {
      await mkdir(join(root, 'bin'), { recursive: true });
      const cmdBin = join(root, 'bin', 'demo.CMD');
      await writeFile(cmdBin, '@echo off\r\n', 'utf8');
      const winResolved = resolveExecutable('demo', { Path: join(root, 'bin'), PathExt: '.CMD' }, 'win32');
      expect(winResolved).toBe(cmdBin);

      expect(containsPath('C:\\Repo', 'C:\\repo\\src\\a.ts', 'win32')).toBe(true);
      expect(containsPath('C:\\Repo', 'C:\\RepoOther\\a.ts', 'win32')).toBe(false);
      expect(containsPath('/Users/Repo', '/users/repo/src/a.ts', 'darwin')).toBe(true);
      expect(containsPath('/Users/Repo', '/users/repo-other/a.ts', 'darwin')).toBe(false);
      expect(containsPath('/repo', '/repo/src/a.ts', 'linux')).toBe(true);
      expect(containsPath('/repo', '/repo-other/a.ts', 'linux')).toBe(false);

      await expect(makeWritableRecursive(join(root, 'does-not-exist'))).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('extracts string error codes from Error instances and plain objects while ignoring non-object values', () => {
    const errWithCode = Object.assign(new Error('missing'), { code: 'ENOENT' });
    expect(errorCode(errWithCode)).toBe('ENOENT');
    expect(errorCode(new Error('no code'))).toBeUndefined();
    expect(errorCode({ code: 'ENOENT' })).toBe('ENOENT');
    expect(errorCode({ code: 404 })).toBeUndefined();
    expect(errorCode({})).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode(undefined)).toBeUndefined();
    expect(errorCode('ENOENT')).toBeUndefined();
    expect(errorCode(42)).toBeUndefined();
    expect(errorCode(true)).toBeUndefined();
  });

  it('allows safe internal relative symlinks, rejects escaping or climb-out symlinks, and excludes symlinked paths cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-unit-clone-'));
    try {
      const hostSecret = join(root, 'secret.txt');
      await writeFile(hostSecret, 'top-secret', 'utf8');

      const srcTop = join(root, 'src-top');
      const destTop = join(root, 'dest-top');
      await mkdir(srcTop, { recursive: true });
      await mkdir(destTop, { recursive: true });
      await symlink(hostSecret, join(srcTop, 'leak.txt'));

      await expect(
        cloneDirectory(srcTop, destTop, [], new AbortController().signal),
      ).rejects.toThrow(/symlink/i);

      const srcNested = join(root, 'src-nested');
      const destNested = join(root, 'dest-nested');
      await mkdir(join(srcNested, 'sub'), { recursive: true });
      await mkdir(destNested, { recursive: true });
      await writeFile(join(srcNested, 'ok.txt'), 'ok', 'utf8');
      await symlink(hostSecret, join(srcNested, 'sub', 'nested-leak.txt'));

      await expect(
        cloneDirectory(srcNested, destNested, [], new AbortController().signal),
      ).rejects.toThrow(/symlink/i);

      const srcRelEscape = join(root, 'src-rel-escape');
      const destRelEscape = join(root, 'dest-rel-escape');
      await mkdir(join(srcRelEscape, 'sub'), { recursive: true });
      await mkdir(destRelEscape, { recursive: true });
      await symlink('../../secret.txt', join(srcRelEscape, 'sub', 'rel-leak.txt'));

      await expect(
        cloneDirectory(srcRelEscape, destRelEscape, [], new AbortController().signal),
      ).rejects.toThrow(/symlink/i);

      const srcClimbReenter = join(root, 'src-climb');
      const destClimbReenter = join(root, 'dest-climb');
      await mkdir(join(srcClimbReenter, 'sub'), { recursive: true });
      await mkdir(destClimbReenter, { recursive: true });
      await writeFile(join(srcClimbReenter, 'file.txt'), 'inside', 'utf8');
      await symlink('../../src-climb/file.txt', join(srcClimbReenter, 'sub', 'link'));

      await expect(
        cloneDirectory(srcClimbReenter, destClimbReenter, [], new AbortController().signal),
      ).rejects.toThrow(/symlink/i);

      const srcSafe = join(root, 'src-safe');
      const destSafe = join(root, 'dest-safe');
      await mkdir(join(srcSafe, 'node_modules/.bin'), { recursive: true });
      await mkdir(join(srcSafe, 'node_modules/pkg'), { recursive: true });
      await mkdir(destSafe, { recursive: true });
      await writeFile(join(srcSafe, 'node_modules/pkg/cli.js'), 'console.log("ok");\n', 'utf8');
      await symlink('../pkg/cli.js', join(srcSafe, 'node_modules/.bin/cli'));

      await cloneDirectory(srcSafe, destSafe, [], new AbortController().signal);
      expect((await lstat(join(destSafe, 'node_modules/.bin/cli'))).isSymbolicLink()).toBe(true);
      expect(await readFile(join(destSafe, 'node_modules/.bin/cli'), 'utf8')).toBe('console.log("ok");\n');

      const symlinkAlias = join(root, 'src-safe-link');
      const destExcluded = join(root, 'dest-excluded');
      await mkdir(destExcluded, { recursive: true });
      await symlink(srcSafe, symlinkAlias);
      await cloneDirectory(
        symlinkAlias,
        destExcluded,
        [join(symlinkAlias, 'node_modules'), join(symlinkAlias, 'missing-dir')],
        new AbortController().signal,
      );
      await expect(lstat(join(destExcluded, 'node_modules'))).rejects.toThrow();

      const srcExcludedLink = join(root, 'src-excluded-link');
      const destExcludedLink = join(root, 'dest-excluded-link');
      await mkdir(srcExcludedLink, { recursive: true });
      await mkdir(destExcludedLink, { recursive: true });
      await writeFile(join(srcExcludedLink, 'keep.txt'), 'keep', 'utf8');
      await symlink(hostSecret, join(srcExcludedLink, 'excluded-secret-link'));
      await cloneDirectory(
        srcExcludedLink,
        destExcludedLink,
        [join(srcExcludedLink, 'excluded-secret-link')],
        new AbortController().signal,
      );
      expect(await readFile(join(destExcludedLink, 'keep.txt'), 'utf8')).toBe('keep');
      await expect(lstat(join(destExcludedLink, 'excluded-secret-link'))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves language host paths read-only, skips missing paths, and rejects stateDir overlap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-host-paths-unit-'));
    try {
      const stateDir = join(root, 'state');
      const fakeJdk = join(root, 'fake-jdk');
      const stateNestedJdk = join(stateDir, 'nested-jdk');
      await mkdir(fakeJdk, { recursive: true });
      await mkdir(stateNestedJdk, { recursive: true });

      const jvmSpec = parseConfig({
        name: 'host-paths-jvm',
        stateDir,
        source: { path: join(root, 'src'), languages: ['scala'] },
        target: { path: join(root, 'out'), language: 'rust' },
      }, root);
      const tsSpec = parseConfig({
        name: 'host-paths-ts',
        stateDir,
        source: { path: join(root, 'src'), languages: ['typescript'] },
        target: { path: join(root, 'out'), language: 'javascript' },
      }, root);

      const resolved = await resolveLanguageHostPaths(jvmSpec, { JAVA_HOME: fakeJdk });
      expect(resolved.env).toEqual({ JAVA_HOME: fakeJdk });
      expect(resolved.roots).toContain(await realpath(fakeJdk));

      await expect(
        resolveLanguageHostPaths(jvmSpec, { JAVA_HOME: fakeJdk }, [jvmSpec.target.language]),
      ).resolves.toEqual({ roots: [], env: {} });
      await expect(
        resolveLanguageHostPaths(jvmSpec, { JAVA_HOME: stateNestedJdk }, [jvmSpec.target.language]),
      ).resolves.toEqual({ roots: [], env: {} });

      const javaTargetSpec = parseConfig({
        name: 'host-paths-java-target',
        stateDir,
        source: { path: join(root, 'src'), languages: ['typescript'] },
        target: { path: join(root, 'out'), language: 'java' },
      }, root);
      const targetResolved = await resolveLanguageHostPaths(
        javaTargetSpec,
        { JAVA_HOME: fakeJdk },
        [javaTargetSpec.target.language],
      );
      expect(targetResolved.env).toEqual({ JAVA_HOME: fakeJdk });
      expect(targetResolved.roots).toContain(await realpath(fakeJdk));
      await expect(
        resolveLanguageHostPaths(javaTargetSpec, { JAVA_HOME: stateNestedJdk }, [javaTargetSpec.target.language]),
      ).rejects.toThrow('Readable path cannot overlap stateDir');

      await expect(resolveLanguageHostPaths(jvmSpec, { JAVA_HOME: join(root, 'missing-jdk') })).resolves.toEqual({
        roots: [],
        env: {},
      });
      await expect(resolveLanguageHostPaths(tsSpec, { JAVA_HOME: fakeJdk })).resolves.toEqual({
        roots: [],
        env: {},
      });
      await expect(resolveLanguageHostPaths(jvmSpec, { JAVA_HOME: stateNestedJdk })).rejects.toThrow(
        'Readable path cannot overlap stateDir',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scopes verifyConfinement cache by directory and scope key and evicts failures', async () => {
    const okResult: ConfinementCheckResult = {
      ok: true,
      confined: true,
      platform: process.platform,
      mechanism: 'seatbelt',
    };
    const failResult: ConfinementCheckResult = {
      ok: false,
      confined: false,
      platform: process.platform,
      mechanism: 'direct',
    };
    const verify = vi.fn<() => Promise<ConfinementCheckResult>>(async () => okResult);
    const fakeSandbox = { verify };
    const baseDir = `/raa-verify-confinement-unit-${process.pid}-${Date.now()}`;

    await verifyConfinement(fakeSandbox, baseDir, 'sandbox:target-a:source-a');
    await verifyConfinement(fakeSandbox, baseDir, 'sandbox:target-a:source-a');
    expect(verify).toHaveBeenCalledTimes(1);

    await verifyConfinement(fakeSandbox, baseDir, 'provider:target-a:source-a');
    expect(verify).toHaveBeenCalledTimes(2);

    await verifyConfinement(fakeSandbox, `${baseDir}-other`, 'sandbox:target-a:source-a');
    expect(verify).toHaveBeenCalledTimes(3);

    verify.mockResolvedValueOnce(failResult).mockResolvedValueOnce(okResult);
    await expect(
      verifyConfinement(fakeSandbox, baseDir, 'evict-on-fail'),
    ).rejects.toThrow('OS confinement is required');
    await expect(
      verifyConfinement(fakeSandbox, baseDir, 'evict-on-fail'),
    ).resolves.toEqual(okResult);
    expect(verify).toHaveBeenCalledTimes(5);
  });

  it('caps openExclusiveLogStream output once maxBytes is exceeded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-log-cap-unit-'));
    try {
      const logPath = join(root, 'oracle.stdout.log');
      const log = await openExclusiveLogStream(logPath, 16);
      log.write('1234567890');
      log.write('abcdef');
      log.write('overflow-chunk');
      log.write('ignored-after-truncation');
      await log.close();

      const written = await readFile(logPath, 'utf8');
      expect(written).toBe('1234567890abcdef\n... [oracle log truncated at 16B limit] ...\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects escaping paths and skips .git paths in formatInSandbox before spawning', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fmt-paths-unit-'));
    try {
      const spec = parseConfig({
        name: 'fmt-paths-unit',
        stateDir: join(root, 'state'),
        source: { path: join(root, 'src'), languages: ['typescript'] },
        target: { path: join(root, 'out'), language: 'javascript' },
      }, root);
      const signal = new AbortController().signal;

      await expect(formatInSandbox(spec, root, ['../escape.js'], 'true', signal)).rejects.toThrow(
        /Expected a relative POSIX path/,
      );
      await expect(formatInSandbox(spec, root, ['.git/../escape.js'], 'true', signal)).rejects.toThrow(
        /Expected a relative POSIX path/,
      );
      await expect(formatInSandbox(spec, root, ['.', '../escape.js'], 'true', signal)).rejects.toThrow(
        /Expected a relative POSIX path/,
      );
      await expect(formatInSandbox(spec, root, ['.git/config', '.git'], 'false', signal)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('withOracleLogs', () => {
  it('discards logs by default and preserves them across return or throw only when kept', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-oracle-logs-unit-'));
    try {
      const stateDir = join(root, 'state');

      const discarded = await withOracleLogs(stateDir, 'unit-', async logs => {
        logs.onOutput('discarded\n', 'stdout');
        return 'ok';
      });
      expect(discarded).toEqual({ value: 'ok' });
      expect(await readdir(join(stateDir, 'oracle-logs'))).toEqual([]);

      await expect(
        withOracleLogs(stateDir, 'unit-', async logs => {
          logs.onOutput('unkept-err\n', 'stderr');
          throw new Error('boom-discard');
        }),
      ).rejects.toThrow('boom-discard');
      expect(await readdir(join(stateDir, 'oracle-logs'))).toEqual([]);

      const kept = await withOracleLogs(stateDir, 'unit-', async logs => {
        logs.onOutput('kept-out\n', 'stdout');
        logs.onOutput('kept-err\n', 'stderr');
        logs.keep();
        return 'failed';
      });
      expect(kept.value).toBe('failed');
      expect(kept.logDir).toBeTruthy();
      expect(await readFile(join(kept.logDir!, 'oracle.stdout.log'), 'utf8')).toBe('kept-out\n');
      expect(await readFile(join(kept.logDir!, 'oracle.stderr.log'), 'utf8')).toBe('kept-err\n');

      let crashedLogDir = '';
      await expect(
        withOracleLogs(stateDir, 'unit-', async logs => {
          crashedLogDir = logs.logDir;
          logs.onOutput('before-crash\n', 'stdout');
          logs.keep();
          throw new Error('boom-keep');
        }),
      ).rejects.toThrow('boom-keep');
      expect(await readFile(join(crashedLogDir, 'oracle.stdout.log'), 'utf8')).toBe('before-crash\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('collectLocalBinReadRoots', () => {
  it('collects narrow symlink-target read roots for localBinDirs without ever granting home or home ancestors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-local-bin-roots-unit-'));
    try {
      const canonicalRoot = await realpath(root);
      const fakeHome = join(canonicalRoot, 'home');
      const sourceDir = join(fakeHome, 'workspace', 'source');
      const stateDir = join(canonicalRoot, 'state');
      const venvBin = join(sourceDir, '.venv', 'bin');
      const pyenvPrefix = join(fakeHome, '.pyenv', 'versions', '3.12');
      const pyenvBin = join(pyenvPrefix, 'bin');
      const plainExtBin = join(fakeHome, 'custom-tools', 'bin');
      const homeBin = join(fakeHome, 'bin');
      const hopAliasDir = join(fakeHome, 'tool-alias');
      const hopRealPrefix = join(fakeHome, 'tool-real');
      const hopRealBin = join(hopRealPrefix, 'bin');
      const miseRealPrefix = join(fakeHome, '.mise', 'installs', 'python', '3.12.7');
      const miseAliasPrefix = join(fakeHome, '.mise', 'installs', 'python', '3.12');
      const nestedAliasParent = join(fakeHome, 'nested-alias');
      const aliasToState = join(nestedAliasParent, 'state-alias');
      const aliasToHome = join(nestedAliasParent, 'home-alias');
      const dirAliasToHome = join(nestedAliasParent, 'dir-to-home-alias');

      await Promise.all([
        mkdir(venvBin, { recursive: true }),
        mkdir(join(sourceDir, 'scripts'), { recursive: true }),
        mkdir(stateDir, { recursive: true }),
        mkdir(pyenvBin, { recursive: true }),
        mkdir(join(pyenvPrefix, 'lib'), { recursive: true }),
        mkdir(plainExtBin, { recursive: true }),
        mkdir(homeBin, { recursive: true }),
        mkdir(join(fakeHome, 'lib'), { recursive: true }),
        mkdir(hopAliasDir, { recursive: true }),
        mkdir(hopRealBin, { recursive: true }),
        mkdir(join(miseRealPrefix, 'bin'), { recursive: true }),
        mkdir(join(miseRealPrefix, 'lib'), { recursive: true }),
        mkdir(nestedAliasParent, { recursive: true }),
      ]);

      const pyenvPython = join(pyenvBin, 'python3.12');
      const plainTool = join(plainExtBin, 'linter');
      const homeBinTool = join(homeBin, 'helper');
      const directHomeFile = join(fakeHome, 'direct-home-tool');
      const parentOfHomeFile = join(canonicalRoot, 'parent-of-home-tool');
      const stateSecret = join(stateDir, 'run.db');
      const internalScript = join(sourceDir, 'scripts', 'local.sh');
      const hopRealTool = join(hopRealBin, 'chained-real');
      const hopMidLink = join(hopAliasDir, 'chained-mid');
      const miseRealPython = join(miseRealPrefix, 'bin', 'python3');
      const stateHopLink = join(stateDir, 'hop-to-tool');
      const homeHopLink = join(fakeHome, 'home-hop-to-tool');

      await Promise.all([
        writeFile(pyenvPython, '#!/bin/sh\n', 'utf8'),
        writeFile(plainTool, '#!/bin/sh\n', 'utf8'),
        writeFile(homeBinTool, '#!/bin/sh\n', 'utf8'),
        writeFile(directHomeFile, '#!/bin/sh\n', 'utf8'),
        writeFile(parentOfHomeFile, '#!/bin/sh\n', 'utf8'),
        writeFile(stateSecret, 'secret', 'utf8'),
        writeFile(internalScript, '#!/bin/sh\n', 'utf8'),
        writeFile(hopRealTool, '#!/bin/sh\n', 'utf8'),
        writeFile(miseRealPython, '#!/bin/sh\n', 'utf8'),
      ]);

      await Promise.all([
        symlink(hopRealTool, hopMidLink, 'file'),
        symlink(miseRealPrefix, miseAliasPrefix, 'dir'),
        symlink(stateDir, aliasToState, 'dir'),
        symlink(fakeHome, aliasToHome, 'dir'),
        symlink(fakeHome, dirAliasToHome, 'dir'),
        symlink(plainTool, stateHopLink, 'file'),
        symlink(plainTool, homeHopLink, 'file'),
      ]);

      await Promise.all([
        symlink(pyenvPython, join(venvBin, 'python3'), 'file'),
        symlink(plainTool, join(venvBin, 'linter'), 'file'),
        symlink(homeBinTool, join(venvBin, 'helper'), 'file'),
        symlink(directHomeFile, join(venvBin, 'direct-home-tool'), 'file'),
        symlink(parentOfHomeFile, join(venvBin, 'parent-of-home-tool'), 'file'),
        symlink(fakeHome, join(venvBin, 'dir-to-home'), 'dir'),
        symlink(canonicalRoot, join(venvBin, 'dir-to-home-parent'), 'dir'),
        symlink(stateSecret, join(venvBin, 'state-leak'), 'file'),
        symlink(internalScript, join(venvBin, 'internal-tool'), 'file'),
        symlink(join(canonicalRoot, 'does-not-exist'), join(venvBin, 'broken-link'), 'file'),
        symlink(hopMidLink, join(venvBin, 'chained-tool'), 'file'),
        symlink(join(miseAliasPrefix, 'bin', 'python3'), join(venvBin, 'mise-python'), 'file'),
        symlink(join(aliasToState, 'hop-to-tool'), join(venvBin, 'state-alias-hop'), 'file'),
        symlink(join(aliasToHome, 'home-hop-to-tool'), join(venvBin, 'home-alias-hop'), 'file'),
        symlink(dirAliasToHome, join(venvBin, 'chained-dir-to-home'), 'dir'),
      ]);

      const collected = await collectLocalBinReadRoots(
        sourceDir,
        ['.venv/bin', 'venv/bin', '../outside'],
        stateDir,
        fakeHome,
      );

      expect(collected.binDirs).toEqual([venvBin]);
      expect(collected.readRoots).toContain(pyenvPrefix);
      expect(collected.readRoots).toContain(plainExtBin);
      expect(collected.readRoots).toContain(homeBin);
      expect(collected.readRoots).toContain(directHomeFile);
      expect(collected.readRoots).toContain(parentOfHomeFile);
      expect(collected.readRoots).toContain(hopAliasDir);
      expect(collected.readRoots).toContain(hopRealBin);
      expect(collected.readRoots).toContain(miseAliasPrefix);
      expect(collected.readRoots).toContain(miseRealPrefix);
      expect(collected.readRoots).toContain(homeHopLink);
      expect(collected.readRoots).not.toContain(aliasToState);
      expect(collected.readRoots).not.toContain(aliasToHome);
      expect(collected.readRoots).not.toContain(nestedAliasParent);

      for (const readRoot of collected.readRoots) {
        expect(containsPath(readRoot, fakeHome)).toBe(false);
        expect(containsPath(readRoot, canonicalRoot)).toBe(false);
        expect(containsPath(readRoot, stateDir)).toBe(false);
        expect(containsPath(stateDir, readRoot)).toBe(false);
      }

      const externalVenv = join(fakeHome, 'external-venv');
      await Promise.all([
        mkdir(join(externalVenv, 'bin'), { recursive: true }),
        mkdir(join(externalVenv, 'lib'), { recursive: true }),
      ]);
      await symlink(externalVenv, join(sourceDir, 'venv'), 'dir');
      await symlink(fakeHome, join(sourceDir, 'home-bin'), 'dir');

      const withExternalVenv = await collectLocalBinReadRoots(
        sourceDir,
        ['venv/bin', 'home-bin'],
        stateDir,
        fakeHome,
      );
      expect(withExternalVenv.binDirs).toEqual([join(sourceDir, 'venv', 'bin')]);
      expect(withExternalVenv.readRoots).toEqual([externalVenv]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
