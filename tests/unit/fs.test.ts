import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertNoPathOverlap,
  atomicWriteFile,
  atomicWriteFileSync,
  cloneDirectory,
  containsPath,
  ensureDir,
  ensureDirectories,
  ensureDirSync,
  isExistingDirSync,
  isExistingFileSync,
  listFilesBounded,
  listFilesWithSize,
  lstatIfPresent,
  lstatIfPresentSync,
  makeWritableRecursive,
  normalizeComparablePath,
  openConfinedRead,
  openExclusiveLogStream,
  PathConfinementError,
  pathsOverlap,
  promoteDir,
  readBoundedPreview,
  readdirIfPresent,
  removeTree,
  resolveCanonicalPath,
  resolveCanonicalPathSync,
  resolveExecutable,
  resolveExistingDirectoryAnchor,
  statIfPresent,
  statIfPresentSync,
  toPosixPath,
  unlinkIfPresent,
  unlinkIfPresentSync,
  withTempDir,
} from '../../src/fs.ts';
import { preservesPosixMode } from '../../src/platform.ts';

async function withFixtureRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'raa-fs-unit-'));
  try {
    return await fn(root);
  } finally {
    await removeTree(root);
  }
}

describe('fs path normalization and containment', () => {
  it('normalizes POSIX separators and evaluates containment and overlap across platforms', () => {
    expect(toPosixPath('a\\b\\c.ts')).toBe('a/b/c.ts');
    expect(normalizeComparablePath('/Users/Demo/Sub', 'darwin')).toBe('/users/demo/sub');
    expect(normalizeComparablePath('/Users/Demo/Sub', 'linux')).toBe('/Users/Demo/Sub');
    expect(normalizeComparablePath('C:\\Repo\\Src', 'win32')).toBe('c:\\repo\\src');

    expect(containsPath('/repo', '/repo', 'linux')).toBe(true);
    expect(containsPath('/repo', '/repo/src/index.ts', 'linux')).toBe(true);
    expect(containsPath('/repo', '/repo-other/index.ts', 'linux')).toBe(false);
    expect(containsPath('/', '/repo/a', 'linux')).toBe(true);
    expect(containsPath('/Repo', '/repo/a', 'linux')).toBe(false);
    expect(containsPath('/Repo', '/repo/a', 'darwin')).toBe(true);
    expect(containsPath('C:\\Repo', 'c:\\repo\\a', 'win32')).toBe(true);

    expect(pathsOverlap('/a/b', '/a/b/c', 'linux')).toBe(true);
    expect(pathsOverlap('/a/b/c', '/a/b', 'linux')).toBe(true);
    expect(pathsOverlap('/a/b', '/a/bc', 'linux')).toBe(false);

    expect(() => assertNoPathOverlap('/a/b', '/a/bc', 'no overlap', 'linux')).not.toThrow();
    expect(() => assertNoPathOverlap('/a/b', '/a/b/c', 'paths overlap', 'linux')).toThrow('paths overlap');
    expect(() => assertNoPathOverlap('/a/b/c', '/a/b', () => new TypeError('custom overlap'), 'linux')).toThrow(TypeError);
  });
});

describe('fs canonical path resolution', () => {
  it('walks up existing ancestors for nested missing paths and handles broken symlinks, loops, and ENOTDIR', async () => {
    await withFixtureRoot(async root => {
      const realRoot = await realpath(root);
      const realDir = join(realRoot, 'real-dir');
      const linkDir = join(realRoot, 'link-dir');
      const regularFile = join(realRoot, 'plain.txt');
      const brokenLink = join(realRoot, 'broken-link');
      const loopA = join(realRoot, 'loop-a');
      const loopB = join(realRoot, 'loop-b');

      await mkdir(realDir, { recursive: true });
      await writeFile(regularFile, 'hello', 'utf8');
      await symlink(realDir, linkDir);
      await symlink(join(realRoot, 'missing-target'), brokenLink);
      await symlink(loopB, loopA);
      await symlink(loopA, loopB);

      const nestedViaLink = join(linkDir, 'not-yet', 'deep', 'child');
      const expectedNested = join(realDir, 'not-yet', 'deep', 'child');
      expect(await resolveCanonicalPath(nestedViaLink)).toBe(expectedNested);
      expect(resolveCanonicalPathSync(nestedViaLink)).toBe(expectedNested);

      await expect(resolveCanonicalPath(brokenLink)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(() => resolveCanonicalPathSync(brokenLink)).toThrow(/ENOENT/);
      await expect(resolveCanonicalPath(join(brokenLink, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(() => resolveCanonicalPathSync(join(brokenLink, 'nested'))).toThrow(/ENOENT/);

      expect(await resolveCanonicalPath(brokenLink, { allowUnresolvable: true })).toBe(join(realRoot, 'broken-link'));
      expect(resolveCanonicalPathSync(brokenLink, { allowUnresolvable: true })).toBe(join(realRoot, 'broken-link'));
      expect(await resolveCanonicalPath(join(brokenLink, 'nested'), { allowUnresolvable: true })).toBe(
        join(realRoot, 'broken-link', 'nested'),
      );
      expect(resolveCanonicalPathSync(join(brokenLink, 'nested'), { allowUnresolvable: true })).toBe(
        join(realRoot, 'broken-link', 'nested'),
      );

      expect(await resolveCanonicalPath(loopA, { allowUnresolvable: true })).toBe(join(realRoot, 'loop-a'));
      expect(resolveCanonicalPathSync(loopA, { allowUnresolvable: true })).toBe(join(realRoot, 'loop-a'));

      const underFile = join(regularFile, 'child');
      await expect(resolveCanonicalPath(underFile)).rejects.toMatchObject({ code: 'ENOTDIR' });
      expect(() => resolveCanonicalPathSync(underFile)).toThrow(/ENOTDIR/);
      expect(await resolveCanonicalPath(underFile, { allowUnresolvable: true })).toBe(join(realRoot, 'plain.txt', 'child'));
      expect(resolveCanonicalPathSync(underFile, { allowUnresolvable: true })).toBe(join(realRoot, 'plain.txt', 'child'));

      const anchor = await resolveExistingDirectoryAnchor(nestedViaLink);
      expect(anchor).toEqual({ existing: realDir, path: expectedNested });
      await expect(resolveExistingDirectoryAnchor(regularFile)).rejects.toThrow(/Not a directory/);
    });
  });
});

describe('fs safe stat, dir, unlink, and temp helpers', () => {
  it('handles missing entries uniformly without swallowing non-missing failures', async () => {
    await withFixtureRoot(async root => {
      const file = join(root, 'a.txt');
      const dir = join(root, 'sub');
      const missing = join(root, 'nope');
      const underFile = join(file, 'child');

      await ensureDir(dir, 0o700);
      ensureDirSync(join(root, 'sync-sub'), 0o700);
      await ensureDirectories([join(root, 'batch/a'), join(root, 'batch/b'), join(root, 'batch/a')]);
      await writeFile(file, 'data', 'utf8');

      expect((await statIfPresent(file))?.isFile()).toBe(true);
      expect(statIfPresentSync(file)?.isFile()).toBe(true);
      expect(await statIfPresent(missing)).toBeUndefined();
      expect(statIfPresentSync(missing)).toBeUndefined();
      expect(await statIfPresent(underFile)).toBeUndefined();
      expect(statIfPresentSync(underFile)).toBeUndefined();

      expect((await lstatIfPresent(dir))?.isDirectory()).toBe(true);
      expect(lstatIfPresentSync(dir)?.isDirectory()).toBe(true);
      expect(await lstatIfPresent(missing)).toBeUndefined();
      expect(lstatIfPresentSync(missing)).toBeUndefined();

      expect(isExistingFileSync(file)).toBe(true);
      expect(isExistingFileSync(dir)).toBe(false);
      expect(isExistingFileSync(missing)).toBe(false);
      expect(isExistingDirSync(dir)).toBe(true);
      expect(isExistingDirSync(file)).toBe(false);
      expect(isExistingDirSync(missing)).toBe(false);

      expect(await readdirIfPresent(missing)).toEqual([]);
      expect(await readdirIfPresent(file)).toEqual([]);
      expect(await readdirIfPresent(root)).toContain('a.txt');
      expect((await readdirIfPresent(root, { withFileTypes: true })).some(entry => entry.name === 'sub' && entry.isDirectory())).toBe(true);

      await unlinkIfPresent(missing);
      unlinkIfPresentSync(missing);
      await unlinkIfPresent(file);
      expect(isExistingFileSync(file)).toBe(false);

      await writeFile(file, 'again', 'utf8');
      unlinkIfPresentSync(file);
      expect(isExistingFileSync(file)).toBe(false);
    });
  });

  it('cleans up temporary directories created by withTempDir on both success and failure', async () => {
    await withFixtureRoot(async root => {
      let createdDir = '';
      const result = await withTempDir(join(root, 'nested-parent'), 'work-', async dir => {
        createdDir = dir;
        const roFile = join(dir, 'readonly.txt');
        await writeFile(roFile, 'locked', { mode: 0o400 });
        return 'ok';
      });
      expect(result).toBe('ok');
      expect(await lstatIfPresent(createdDir)).toBeUndefined();

      let failedDir = '';
      await expect(
        withTempDir(root, 'fail-', async dir => {
          failedDir = dir;
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await lstatIfPresent(failedDir)).toBeUndefined();
    });
  });
});

describe('fs atomic writes and directory promotion', () => {
  it('writes files atomically with 0o600 permissions and cleans up staged temp files on failure', async () => {
    await withFixtureRoot(async root => {
      const asyncTarget = join(root, 'async.json');
      await atomicWriteFile(asyncTarget, '{"a":1}');
      expect(await readFile(asyncTarget, 'utf8')).toBe('{"a":1}');
      if (preservesPosixMode()) {
        expect((await stat(asyncTarget)).mode & 0o777).toBe(0o600);
      }

      const syncTarget = join(root, 'sync.json');
      atomicWriteFileSync(syncTarget, '{"b":2}');
      expect(await readFile(syncTarget, 'utf8')).toBe('{"b":2}');
      if (preservesPosixMode()) {
        expect((await stat(syncTarget)).mode & 0o777).toBe(0o600);
      }

      const dirCollision = join(root, 'is-a-dir');
      await mkdir(dirCollision);
      await expect(atomicWriteFile(dirCollision, 'nope')).rejects.toThrow();
      expect(() => atomicWriteFileSync(dirCollision, 'nope')).toThrow();

      const remaining = await readdir(root);
      expect(remaining.filter(name => name.endsWith('.tmp'))).toEqual([]);
    });
  });

  it('promotes staged directories cleanly and tolerates an already-promoted directory target', async () => {
    await withFixtureRoot(async root => {
      const staged1 = join(root, 'staged-1');
      const staged2 = join(root, 'staged-2');
      const target = join(root, 'snapshots', 'abc123');
      await mkdir(staged1, { recursive: true });
      await writeFile(join(staged1, 'f.txt'), 'first', 'utf8');
      await promoteDir(staged1, target);
      expect(await readFile(join(target, 'f.txt'), 'utf8')).toBe('first');
      expect(await lstatIfPresent(staged1)).toBeUndefined();

      await mkdir(staged2, { recursive: true });
      await writeFile(join(staged2, 'f.txt'), 'second', 'utf8');
      await promoteDir(staged2, target);
      expect(await readFile(join(target, 'f.txt'), 'utf8')).toBe('first');

      const fileTarget = join(root, 'file-target');
      const staged3 = join(root, 'staged-3');
      await writeFile(fileTarget, 'not-a-dir', 'utf8');
      await mkdir(staged3, { recursive: true });
      await expect(promoteDir(staged3, fileTarget)).rejects.toThrow();
    });
  });
});

describe('fs tree cleanup, cloning, confined reads, and bounded listing', () => {
  it('removes read-only nested trees cleanly with removeTree and makeWritableRecursive', async () => {
    await withFixtureRoot(async root => {
      const lockedTree = join(root, 'locked');
      const nested = join(lockedTree, 'inner');
      const file = join(nested, 'file.txt');
      await mkdir(nested, { recursive: true });
      await writeFile(file, 'secret', 'utf8');
      if (preservesPosixMode()) {
        await chmod(file, 0o400);
        await chmod(nested, 0o500);
        await chmod(lockedTree, 0o500);
      }

      await removeTree(lockedTree);
      expect(await lstatIfPresent(lockedTree)).toBeUndefined();
      await expect(makeWritableRecursive(join(root, 'absent'))).resolves.toBeUndefined();
    });
  });

  it('enforces lexical, realpath, regular-file, and O_NOFOLLOW checks in openConfinedRead and readBoundedPreview', async () => {
    await withFixtureRoot(async root => {
      const confined = join(root, 'confined');
      const outside = join(root, 'outside');
      await mkdir(join(confined, 'sub'), { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(join(confined, 'sub', 'hello.txt'), '0123456789abcdef', 'utf8');
      await writeFile(join(outside, 'secret.txt'), 'secret', 'utf8');
      await symlink(join(outside, 'secret.txt'), join(confined, 'escape.txt'));
      await symlink('sub/hello.txt', join(confined, 'internal.txt'));

      const handle = await openConfinedRead(confined, 'sub/hello.txt');
      try {
        const buf = Buffer.alloc(16);
        const { bytesRead } = await handle.read(buf, 0, 16, 0);
        expect(buf.subarray(0, bytesRead).toString('utf8')).toBe('0123456789abcdef');
      } finally {
        await handle.close();
      }

      const internalPreview = await readBoundedPreview(confined, 'internal.txt', 100);
      expect(internalPreview).toEqual({ bytes: Buffer.from('0123456789abcdef'), truncated: false });

      const truncatedPreview = await readBoundedPreview(confined, 'sub/hello.txt', 6);
      expect(truncatedPreview).toEqual({ bytes: Buffer.from('012345'), truncated: true });

      await expect(openConfinedRead(confined, '../outside/secret.txt')).rejects.toMatchObject({
        name: 'PathConfinementError',
        code: 'INVALID_PATH',
      });
      await expect(openConfinedRead(confined, '/etc/passwd')).rejects.toBeInstanceOf(PathConfinementError);
      await expect(openConfinedRead(confined, 'a\\b.txt')).rejects.toMatchObject({ code: 'INVALID_PATH' });
      await expect(openConfinedRead(confined, 'escape.txt')).rejects.toMatchObject({ code: 'ESCAPE' });
      await expect(openConfinedRead(confined, 'sub')).rejects.toMatchObject({ code: 'NOT_REGULAR_FILE' });

      expect(await readBoundedPreview(confined, '../outside/secret.txt', 32)).toBeNull();
      expect(await readBoundedPreview(confined, 'escape.txt', 32)).toBeNull();
      expect(await readBoundedPreview(confined, 'sub', 32)).toBeNull();
      expect(await readBoundedPreview(confined, 'missing.txt', 32)).toBeNull();
    });
  });

  it('lists files with exclude predicates, depth/entry bounds, and sizes', async () => {
    await withFixtureRoot(async root => {
      await mkdir(join(root, 'a/b/c'), { recursive: true });
      await mkdir(join(root, 'ignored'), { recursive: true });
      await writeFile(join(root, 'top.txt'), 'hi', 'utf8');
      await writeFile(join(root, 'a/one.txt'), '1234', 'utf8');
      await writeFile(join(root, 'a/b/two.txt'), '123456', 'utf8');
      await writeFile(join(root, 'a/b/c/deep.txt'), 'deep', 'utf8');
      await writeFile(join(root, 'ignored/skip.txt'), 'skip', 'utf8');
      await symlink('top.txt', join(root, 'sym.txt'));

      expect(await listFilesBounded(root, {
        exclude: rel => rel === 'ignored',
      })).toEqual(['a/b/c/deep.txt', 'a/b/two.txt', 'a/one.txt', 'top.txt']);

      expect(await listFilesBounded(root, {
        includeSymlinks: true,
        maxDepth: 1,
        exclude: rel => rel === 'ignored',
      })).toEqual(['a/one.txt', 'sym.txt', 'top.txt']);

      expect((await listFilesBounded(root, { maxEntries: 2 })).length).toBe(2);

      const withSizes = await listFilesWithSize(root, { maxDepth: 1 });
      expect(withSizes).toEqual([
        { path: 'a/one.txt', bytes: 4 },
        { path: 'ignored/skip.txt', bytes: 4 },
        { path: 'top.txt', bytes: 2 },
      ]);
    });
  });

  it('rejects existing targets in openExclusiveLogStream and clones directories safely', async () => {
    await withFixtureRoot(async root => {
      const logFile = join(root, 'run.log');
      const stream = await openExclusiveLogStream(logFile, 10);
      stream.write('12345');
      stream.write('67890');
      stream.write('overflow');
      await stream.close();
      expect(await readFile(logFile, 'utf8')).toBe('1234567890\n... [oracle log truncated at 10B limit] ...\n');
      await expect(openExclusiveLogStream(logFile)).rejects.toMatchObject({ code: 'EEXIST' });

      const src = join(root, 'src');
      const dst = join(root, 'dst');
      await mkdir(join(src, 'sub'), { recursive: true });
      await mkdir(dst, { recursive: true });
      await writeFile(join(src, 'sub/data.txt'), 'ok', 'utf8');
      await writeFile(join(src, 'skip.txt'), 'no', 'utf8');
      await cloneDirectory(src, dst, [join(src, 'skip.txt')], new AbortController().signal);
      expect(await readFile(join(dst, 'sub/data.txt'), 'utf8')).toBe('ok');
      expect(await lstatIfPresent(join(dst, 'skip.txt'))).toBeUndefined();
    });
  });

  it('resolves executables on PATH for POSIX and Windows conventions', async () => {
    await withFixtureRoot(async root => {
      const binDir = join(root, 'bin');
      await mkdir(binDir, { recursive: true });
      const tool = join(binDir, 'demo-tool');
      await writeFile(tool, '#!/bin/sh\n', { mode: 0o755 });
      if (preservesPosixMode()) {
        expect(resolveExecutable('demo-tool', { PATH: binDir }, 'linux')).toBe(tool);
      }
      const winTool = join(binDir, 'demo-win.CMD');
      await writeFile(winTool, '@echo off\r\n', 'utf8');
      expect(resolveExecutable('demo-win', { Path: binDir, PathExt: '.CMD' }, 'win32')).toBe(winTool);
      expect(resolveExecutable('definitely-not-a-tool-xyz', { PATH: binDir })).toBeNull();
    });
  });
});
