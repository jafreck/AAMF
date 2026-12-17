import { copyFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path';
import type { Logger } from '../logging/logger.js';
import { resolveSourceAssetRole, type SourceAsset } from '../spec/index.js';
import { ensureDir } from '../util/fs.js';

/**
 * Materialize declared `spec.source.assets` entries whose resolved asset role
 * is `'deliverable'` and that specify a safe relative `targetPath`, copying
 * from `sourceRoot` into `targetDir`. Never copies `fixture`, `schema`, or
 * `reference` assets (such as `test/` or `parse.y`). Existing files in
 * `targetDir` are preserved. Returns relative POSIX paths copied into `targetDir`.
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
    const srcRel = asset.path.replaceAll('\\', '/').replace(/^\.\//, '');
    const dstRel = asset.targetPath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (
      !srcRel
      || !dstRel
      || isAbsolute(asset.path)
      || isAbsolute(asset.targetPath)
      || /^[A-Za-z]:/.test(srcRel)
      || /^[A-Za-z]:/.test(dstRel)
      || srcRel.split('/').includes('..')
      || dstRel.split('/').includes('..')
    ) {
      logger?.warn(
        `Skipping declared asset with unsafe path (path="${asset.path}", targetPath="${asset.targetPath}")`,
      );
      continue;
    }

    const srcAbs = resolve(absSourceRoot, srcRel);
    const dstAbs = resolve(absTargetRoot, dstRel);
    const srcRelCheck = relative(absSourceRoot, srcAbs);
    const dstRelCheck = relative(absTargetRoot, dstAbs);
    if (
      srcRelCheck.startsWith('..')
      || isAbsolute(srcRelCheck)
      || dstRelCheck.startsWith('..')
      || isAbsolute(dstRelCheck)
    ) {
      logger?.warn(
        `Skipping declared asset escaping workspace root (path="${asset.path}", targetPath="${asset.targetPath}")`,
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

    const alreadyPresent = await stat(dstAbs).then(() => true, () => false);
    if (alreadyPresent) continue;

    await ensureDir(dirname(dstAbs));
    await copyFile(srcAbs, dstAbs);
    materialized.push(posix.normalize(dstRel));
  }

  return materialized;
}
