import { copyFile as fsCopyFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  atomicWriteFile,
  atomicWriteJSON,
  ensureDir,
  exists,
  readJSON,
} from '@cadre-dev/framework/util/fs';

export {
  atomicWriteFile as atomicWrite,
  ensureDir,
  exists as fileExists,
  readJSON as readJson,
  atomicWriteJSON as writeJson,
};

/**
 * Return true when `candidatePath` resolves inside (or equal to) `rootPath`.
 */
export function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootPath), resolve(candidatePath));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Copy a file from src to dest, creating the destination directory if needed.
 */
export async function copyFile(src: string, dest: string): Promise<void> {
  await ensureDir(dirname(dest));
  await fsCopyFile(src, dest);
}

/**
 * Recursively remove a directory. No-op if it does not exist.
 */
export async function removeDir(dirPath: string): Promise<void> {
  await rm(dirPath, { recursive: true, force: true });
}
