import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { cloneDirCow, type CloneDirCowOptions } from '@cadre-dev/workspace';
import { path } from '../contracts.ts';
import { errorCode, makeWritableRecursive, normalizeComparablePath } from '../platform.ts';
import type { LanguageAdapter } from './contract.ts';

const COW_ONLY: CloneDirCowOptions = { linuxReflink: 'always', fallbackToCopy: false };

interface CacheLock {
  readers: number;
  writing: boolean;
  writers: Array<() => void>;
  waiters: Array<() => void>;
}

const cacheLocks = new Map<string, CacheLock>();

function getCacheLock(key: string): CacheLock {
  let lock = cacheLocks.get(key);
  if (!lock) {
    lock = { readers: 0, writing: false, writers: [], waiters: [] };
    cacheLocks.set(key, lock);
  }
  return lock;
}

function releaseCacheLock(key: string, lock: CacheLock): void {
  if (lock.readers === 0 && !lock.writing && lock.writers.length === 0 && lock.waiters.length === 0) {
    cacheLocks.delete(key);
  }
}

async function withCacheRead<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeComparablePath(stateDir);
  const lock = getCacheLock(key);
  if (lock.writing || lock.writers.length > 0) {
    await new Promise<void>(resolveWait => {
      lock.waiters.push(resolveWait);
    });
  } else {
    lock.readers += 1;
  }
  try {
    return await fn();
  } finally {
    lock.readers -= 1;
    if (lock.readers === 0 && lock.writers.length > 0) {
      lock.writing = true;
      lock.writers.shift()!();
    }
    releaseCacheLock(key, lock);
  }
}

async function withCacheWrite<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeComparablePath(stateDir);
  const lock = getCacheLock(key);
  if (lock.writing || lock.readers > 0) {
    await new Promise<void>(resolveWait => {
      lock.writers.push(resolveWait);
    });
  } else {
    lock.writing = true;
  }
  try {
    return await fn();
  } finally {
    if (lock.writers.length > 0) {
      lock.writers.shift()!();
    } else {
      lock.writing = false;
      const pending = lock.waiters.splice(0);
      lock.readers += pending.length;
      for (const wake of pending) wake();
    }
    releaseCacheLock(key, lock);
  }
}

function cacheSubdirs(adapter: LanguageAdapter): string[] {
  const parsed = [...new Set(Object.values(adapter.env.cache).map(dir => path.parse(dir)))].sort(
    (a, b) => a.length - b.length,
  );
  return parsed.filter(
    (dir, index) => !parsed.slice(0, index).some(parent => dir.startsWith(`${parent}/`)),
  );
}

export function cacheEnvironment(adapter: LanguageAdapter, scratch: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(adapter.env.cache).map(([name, dir]) => [name, join(scratch, path.parse(dir))]),
  );
}

export function sharedCacheEnvironment(adapter: LanguageAdapter, root: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(adapter.env.sharedCache).map(([name, dir]) => [name, join(root, path.parse(dir))]),
  );
}

async function statDir(dir: string) {
  try {
    return await lstat(dir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function removeQuiet(dir: string): Promise<void> {
  await makeWritableRecursive(dir);
  await rm(dir, { recursive: true, force: true });
}

export async function seedBuildCache(
  stateDir: string,
  adapter: LanguageAdapter,
  destRoot: string,
  cloneOptions: CloneDirCowOptions = COW_ONLY,
): Promise<boolean> {
  const subdirs = cacheSubdirs(adapter);
  if (!subdirs.length) return false;
  return withCacheRead(stateDir, async () => {
    const seedRoot = join(resolve(stateDir), 'sandbox', 'build-cache');
    const seedStat = await statDir(seedRoot);
    if (!seedStat || seedStat.isSymbolicLink() || !seedStat.isDirectory()) return false;
    const canonicalSeed = await realpath(seedRoot);
    let seeded = false;
    for (const subdir of subdirs) {
      const src = join(canonicalSeed, subdir);
      const srcStat = await statDir(src);
      if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) continue;
      const dst = join(destRoot, subdir);
      await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      if (await cloneDirCow(src, dst, cloneOptions)) seeded = true;
    }
    return seeded;
  });
}

export async function publishBuildCache(
  stateDir: string,
  adapter: LanguageAdapter,
  sourceRoot: string,
  cloneOptions: CloneDirCowOptions = COW_ONLY,
): Promise<boolean> {
  const subdirs = cacheSubdirs(adapter);
  if (!subdirs.length) return false;
  return withCacheWrite(stateDir, async () => {
    const sandboxRoot = join(resolve(stateDir), 'sandbox');
    await mkdir(sandboxRoot, { recursive: true, mode: 0o700 });
    const stage = join(sandboxRoot, `build-cache-tmp-${randomUUID()}`);
    await mkdir(stage, { mode: 0o700 });
    let copied = false;
    try {
      for (const subdir of subdirs) {
        const src = join(sourceRoot, subdir);
        const srcStat = await statDir(src);
        if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) continue;
        const dst = join(stage, subdir);
        await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
        if (await cloneDirCow(src, dst, cloneOptions)) copied = true;
      }
      if (!copied) return false;
      const target = join(sandboxRoot, 'build-cache');
      const previous = join(sandboxRoot, `build-cache-old-${randomUUID()}`);
      let movedOld = false;
      try {
        await rename(target, previous);
        movedOld = true;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      try {
        await rename(stage, target);
      } catch (error) {
        const code = errorCode(error);
        if (movedOld) {
          try {
            await rename(previous, target);
          } catch (restoreError) {
            const restoreCode = errorCode(restoreError);
            if (restoreCode !== 'ENOENT' && restoreCode !== 'EEXIST' && restoreCode !== 'ENOTEMPTY') {
              throw restoreError;
            }
            if (await statDir(previous)) await removeQuiet(previous);
          }
        }
        if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOENT') return false;
        throw error;
      }
      if (movedOld) await removeQuiet(previous);
      return true;
    } finally {
      if (await statDir(stage)) await removeQuiet(stage);
    }
  });
}
