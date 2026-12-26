import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Spec } from '../config.ts';
import { path, pathsOverlap, type Source } from '../contracts.ts';
import { preservesPosixMode } from '../platform.ts';
import { readBoundFile } from './index.ts';

export function deliverables(spec: Spec) {
  const targets: string[] = [];
  const result: { source: string; target: string }[] = [];
  for (const asset of spec.source.assets) {
    if (asset.role !== 'deliverable' || !asset.targetPath) continue;
    const target = path.parse(asset.targetPath);
    if (targets.some(other => pathsOverlap(target, other))) {
      throw new Error(`Asset conflicts with generated path: ${target}`);
    }
    targets.push(target);
    result.push({ source: asset.path, target });
  }
  return result;
}

export async function copyAssets(
  source: Source,
  assets: ReturnType<typeof deliverables>,
  cwd: string,
  signal: AbortSignal,
): Promise<void> {
  nextAsset: for (const asset of assets) {
    signal.throwIfAborted();
    const { bytes, executable } = await readBoundFile(source, asset.source, signal);
    const dest = join(cwd, asset.target);
    let file = cwd;
    for (const part of asset.target.split('/')) {
      file = join(file, part);
      const metadata = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!metadata) break;
      if (metadata.isSymbolicLink() || (file === dest ? !metadata.isFile() : !metadata.isDirectory())) {
        throw new Error(`Invalid asset destination: ${asset.target}`);
      }
      if (file === dest) {
        const modeMismatch = preservesPosixMode() && Boolean(metadata.mode & 0o111) !== executable;
        if (modeMismatch || !(await readFile(dest, { signal })).equals(bytes)) {
          throw new Error(`Refusing to overwrite existing asset: ${asset.target}`);
        }
        continue nextAsset;
      }
    }
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytes, { flag: 'wx', signal, mode: executable ? 0o755 : 0o644 });
  }
}
