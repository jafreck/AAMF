import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, readlink, stat } from 'node:fs/promises';
import { basename, dirname, posix, relative, resolve, sep } from 'node:path';
import type { Logger } from '../logging/logger.js';
import { resolveSourceAssetRole, type SourceAsset } from '../spec/index.js';
import { ensureDir, isPathInsideRoot } from '../util/fs.js';

class UnsafeAssetPath extends Error {}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function assetRelativePath(raw: string): string | undefined {
  if (!raw || raw.includes('\0')) return undefined;
  const slashes = raw.replaceAll('\\', '/');
  if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes) || slashes.split('/').includes('..')) return undefined;
  const norm = posix.normalize(slashes.replace(/^\.\//, '')).replace(/\/+$/, '');
  return norm && norm !== '.' ? norm : undefined;
}

/** Canonicalize existing ancestors and the root itself, preserving missing components. */
async function probeRoot(path: string, links = 0): Promise<string> {
  const parent = dirname(path);
  if (parent === path) return path;
  const canonicalParent = await probeRoot(parent, links);
  const canonicalPath = resolve(canonicalParent, basename(path));
  try {
    const info = await lstat(canonicalPath);
    if (!info.isSymbolicLink()) return canonicalPath;
    if (links >= 40) throw new UnsafeAssetPath(`Symlink cycle at "${canonicalPath}"`);
    return probeRoot(resolve(canonicalParent, await readlink(canonicalPath)), links + 1);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return canonicalPath;
  }
}

/**
 * Probe every component, even dangling symlinks and not-yet-created destination
 * directories. Only symlink targets inside the configured root are allowed.
 */
async function probeAssetPath(root: string, relativePath: string): Promise<string> {
  const canonicalRoot = await probeRoot(root);
  let current = canonicalRoot;
  let pending = relativePath.split('/');
  let links = 0;
  while (pending.length > 0) {
    const segment = pending.shift()!;
    const path = resolve(current, segment);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
      current = path;
      continue;
    }
    if (!info.isSymbolicLink()) {
      current = path;
      continue;
    }
    if (++links > 40) throw new UnsafeAssetPath(`Symlink cycle at "${path}"`);
    const link = resolve(dirname(path), await readlink(path));
    const canonicalLink = resolve(await probeRoot(dirname(link)), basename(link));
    if (!isPathInsideRoot(canonicalRoot, canonicalLink)) throw new UnsafeAssetPath(`Symlink at "${path}" escapes asset root`);
    const rel = relative(canonicalRoot, canonicalLink);
    pending = [...(rel ? rel.split(sep) : []), ...pending];
    current = canonicalRoot;
  }
  return current;
}

async function destinationExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function digestSourceAsset(sourceRoot: string, path: string): Promise<string> {
  const rel = assetRelativePath(path);
  if (!rel) throw new Error(`Unsafe source asset path "${path}"`);
  const file = await probeAssetPath(resolve(sourceRoot), rel);
  if (!(await stat(file)).isFile()) throw new Error(`Source asset "${path}" is not a regular file`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Materialize declared `spec.source.assets` entries whose resolved asset role
 * is `'deliverable'` and that specify a safe relative `targetPath`, copying
 * from `sourceRoot` into `targetDir`. Never copies `fixture`, `schema`, or
 * `reference` assets (such as `test/` or `parse.y`). Internal symlinks are
 * supported; escaping symlinks are rejected. Existing destination entries are
 * preserved. Returns relative POSIX paths copied into `targetDir`.
 */
export async function materializeDeclaredAssets(
  sourceRoot: string,
  assets: readonly SourceAsset[],
  targetDir: string,
  logger?: Logger,
): Promise<string[]> {
  const materialized: string[] = [];
  const absSourceRoot = resolve(sourceRoot);
  const absTargetRoot = resolve(targetDir);

  for (const asset of assets) {
    if (resolveSourceAssetRole(asset) !== 'deliverable' || !asset.targetPath) continue;
    const srcRel = assetRelativePath(asset.path);
    const dstRel = assetRelativePath(asset.targetPath);
    if (!srcRel || !dstRel) {
      logger?.warn(
        `Skipping declared asset with unsafe path (path="${asset.path}", targetPath="${asset.targetPath}")`,
      );
      continue;
    }

    let srcAbs: string;
    let dstAbs: string;
    try {
      srcAbs = await probeAssetPath(absSourceRoot, srcRel);
      dstAbs = await probeAssetPath(absTargetRoot, dstRel);
    } catch (error) {
      if (!(error instanceof UnsafeAssetPath)) throw error;
      logger?.warn(
        `Skipping declared asset escaping workspace root (path="${asset.path}", targetPath="${asset.targetPath}"): ${error.message}`,
      );
      continue;
    }

    try {
      const srcInfo = await stat(srcAbs);
      if (!srcInfo.isFile()) continue;
    } catch {
      logger?.warn(`Declared source asset "${asset.path}" not found at "${srcAbs}"; skipping`);
      continue;
    }

    if (await destinationExists(resolve(absTargetRoot, dstRel))) continue;

    await ensureDir(dirname(dstAbs));
    try {
      await copyFile(srcAbs, dstAbs, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') continue;
      throw error;
    }
    materialized.push(dstRel);
  }

  return materialized;
}
