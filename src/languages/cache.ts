import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cloneDirCow } from '@cadre-dev/workspace';
import { path } from '../contracts.ts';
import { errorCode, makeWritableRecursive } from '../platform.ts';
import type { LanguageAdapter } from './contract.ts';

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
): Promise<boolean> {
  const subdirs = [...new Set(Object.values(adapter.env.cache).map(dir => path.parse(dir)))];
  if (!subdirs.length) return false;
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
    const cloned = await cloneDirCow(src, dst, { fallbackToCopy: true });
    if (cloned) seeded = true;
  }
  return seeded;
}

export async function publishBuildCache(
  stateDir: string,
  adapter: LanguageAdapter,
  sourceRoot: string,
): Promise<void> {
  const subdirs = [...new Set(Object.values(adapter.env.cache).map(dir => path.parse(dir)))];
  if (!subdirs.length) return;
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
      if (await cloneDirCow(src, join(stage, subdir), { fallbackToCopy: true })) {
        copied = true;
      }
    }
    if (!copied) return;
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
          if (errorCode(restoreError) !== 'ENOENT' && errorCode(restoreError) !== 'EEXIST') throw restoreError;
        }
      }
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOENT') return;
      throw error;
    }
    if (movedOld) await removeQuiet(previous);
  } finally {
    if (await statDir(stage)) await removeQuiet(stage);
  }
}
