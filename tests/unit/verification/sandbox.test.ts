import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import {
  containsPath,
  createFileStager,
  ensureDirectories,
  makeWritableRecursive,
  preservesPosixMode,
  removeTree,
  resolveExecutable,
  runBounded,
  runBoundedQueue,
} from '../../../src/platform.ts';
import { targetTools } from '../../../src/preflight.ts';
import { trimOutput } from '../../../src/verification/index.ts';
import { cloneDirectory, directCommand } from '../../../src/verification/sandbox.ts';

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
      expect(containsPath('/repo', '/repo/src/a.ts', 'linux')).toBe(true);
      expect(containsPath('/repo', '/repo-other/a.ts', 'linux')).toBe(false);

      await expect(makeWritableRecursive(join(root, 'does-not-exist'))).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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

  it('bounds concurrency, cancels sibling lanes on error or abort, and handles reflink fallback and chmod errors cleanly', async () => {
    let active = 0;
    let peak = 0;
    const completed: number[] = [];
    const gates: Array<() => void> = [];
    const runPromise = runBounded([0, 1, 2, 3, 4, 5], 2, async item => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => {
        gates.push(resolve);
      });
      completed.push(item);
      active -= 1;
    });

    while (completed.length < 6) {
      await Promise.resolve();
      const release = gates.shift();
      if (release) release();
    }
    await runPromise;
    expect(peak).toBe(2);
    expect([...completed].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);

    const preAborted = new AbortController();
    preAborted.abort(new Error('already-aborted'));
    await expect(runBounded([], 2, async () => {}, preAborted.signal)).rejects.toThrow('already-aborted');

    let siblingAborted = false;
    let releaseSibling: (() => void) | undefined;
    await expect(runBounded([1, 2, 3, 4], 2, async (item, laneSignal) => {
      if (item === 1) {
        await new Promise<void>(resolve => {
          releaseSibling = resolve;
          laneSignal.addEventListener('abort', () => {
            siblingAborted = true;
            resolve();
          }, { once: true });
        });
        return;
      }
      if (item === 2) throw new Error('stop-here');
    })).rejects.toThrow('stop-here');
    releaseSibling?.();
    expect(siblingAborted).toBe(true);

    const visitedNodes: string[] = [];
    await runBoundedQueue(['root'], 2, async (node, enqueue) => {
      visitedNodes.push(node);
      if (node === 'root') {
        enqueue('a');
        enqueue('b');
      } else if (node === 'a') {
        enqueue('a/leaf');
      }
    });
    expect([...visitedNodes].sort()).toEqual(['a', 'a/leaf', 'b', 'root']);

    const copyCalls: number[] = [];
    const fallbackStager = createFileStager({
      copyFile: async (_src, _dest, flags) => {
        copyCalls.push(flags ?? 0);
        if ((flags ?? 0) & constants.COPYFILE_FICLONE_FORCE) {
          const err = Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
          throw err;
        }
      },
      chmod: async () => {},
    });
    expect(await fallbackStager.stage('/a', '/b', 0o400)).toBe('copy');
    expect(await fallbackStager.stage('/c', '/d', 0o400)).toBe('copy');
    expect(copyCalls).toEqual([
      constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL,
      constants.COPYFILE_EXCL,
      constants.COPYFILE_EXCL,
    ]);

    if (preservesPosixMode()) {
      let chmodCalls = 0;
      let copyCount = 0;
      const chmodFailStager = createFileStager({
        copyFile: async () => {
          copyCount += 1;
        },
        chmod: async () => {
          chmodCalls += 1;
          throw Object.assign(new Error('chmod denied'), { code: 'EPERM' });
        },
      });
      await expect(chmodFailStager.stage('/a', '/b', 0o400)).rejects.toThrow('chmod denied');
      expect(copyCount).toBe(1);
      expect(chmodCalls).toBe(1);
    }

    const root = await mkdtemp(join(tmpdir(), 'raa-stager-unit-'));
    try {
      const srcDir = join(root, 'src');
      const destParent = join(root, 'dest/nested');
      const destDir = join(destParent, 'deep');
      await ensureDirectories([srcDir, join(root, 'dest'), destParent, destDir], 0o700);
      const srcFile = join(srcDir, 'mod.ts');
      const destFile = join(destDir, 'mod.ts');
      await writeFile(srcFile, 'export const v = 1;\n', { mode: 0o644 });

      const stager = createFileStager();
      const modeUsed = await stager.stage(srcFile, destFile, 0o400);
      expect(['reflink', 'copy']).toContain(modeUsed);
      expect(await readFile(destFile, 'utf8')).toBe('export const v = 1;\n');
      if (preservesPosixMode()) {
        expect((await stat(srcFile)).mode & 0o777).toBe(0o644);
        expect((await stat(destFile)).mode & 0o777).toBe(0o400);
      }

      await writeFile(srcFile, 'export const v = 2;\n', 'utf8');
      expect(await readFile(destFile, 'utf8')).toBe('export const v = 1;\n');

      await expect(stager.stage(srcFile, destFile, 0o400)).rejects.toThrow(/EEXIST/);

      if (preservesPosixMode()) {
        await chmod(destDir, 0o500);
        await chmod(destParent, 0o500);
        await chmod(join(root, 'dest'), 0o500);
      }
      await removeTree(join(root, 'dest'));
      await expect(lstat(join(root, 'dest'))).rejects.toThrow();
    } finally {
      await makeWritableRecursive(root);
      await rm(root, { recursive: true, force: true });
    }
  });
});
