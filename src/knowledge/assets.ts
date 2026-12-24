import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { path, type Source } from '../contracts.ts';
import { preservesPosixMode } from '../platform.ts';
import type { Spec } from '../spec.ts';
import { readBoundFile } from './index.ts';
import { overlap } from './plan.ts';

export function deliverables(spec: Spec, scaffold: readonly string[]) {
  const targets = [...scaffold];
  const result = [];
  for (const asset of spec.source.assets) {
    if (asset.role !== 'deliverable') continue;
    const target = path.parse(asset.targetPath);
    if (targets.some(other => overlap(target, other))) throw new Error(`Asset conflicts with generated path: ${target}`);
    targets.push(target);
    result.push({ source: asset.path, target });
  }
  return result;
}

export async function copyAssets(
  source: Source, assets: ReturnType<typeof deliverables>, cwd: string, signal: AbortSignal,
) {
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
