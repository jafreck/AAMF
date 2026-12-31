import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import type { Spec } from '../config.ts';
import { findOverlappingPaths, isGlobPath, path } from '../contracts.ts';
import { preservesPosixMode } from '../platform.ts';

export interface DeliverableAsset {
  readonly source: string;
  readonly target: string;
}

export type BoundFileReader = (
  file: string,
  signal: AbortSignal,
) => Promise<{ readonly bytes: Buffer; readonly executable: boolean }>;

function expandGlobDeliverable(
  pattern: string,
  targetPath: string,
  assetFiles: readonly string[] | undefined,
): DeliverableAsset[] {
  if (!assetFiles) {
    throw new Error(`Deliverable asset glob requires resolved source files: ${pattern}`);
  }
  const matched = assetFiles.filter(file => matchesGlob(file, pattern)).sort();
  if (!matched.length) {
    throw new Error(`Asset glob matched no files: ${pattern}`);
  }
  const segments = pattern.split('/');
  const firstGlob = segments.findIndex(isGlobPath);
  const prefix = firstGlob > 0 ? `${segments.slice(0, firstGlob).join('/')}/` : '';
  const base = path.parse(targetPath);
  return matched.map(source => ({
    source,
    target: path.parse(`${base}/${prefix && source.startsWith(prefix) ? source.slice(prefix.length) : source}`),
  }));
}

export function deliverables(
  spec: Pick<Spec, 'source'>,
  assetFiles?: readonly string[],
): DeliverableAsset[] {
  const result: DeliverableAsset[] = [];
  for (const asset of spec.source.assets) {
    if (asset.role !== 'deliverable' || !asset.targetPath) continue;
    const entries = isGlobPath(asset.path)
      ? expandGlobDeliverable(asset.path, asset.targetPath, assetFiles)
      : [{ source: asset.path, target: path.parse(asset.targetPath) }];
    result.push(...entries);
  }
  const [conflict] = findOverlappingPaths(result.map(entry => entry.target));
  if (conflict) {
    throw new Error(`Asset conflicts with generated path: ${conflict}`);
  }
  return result;
}

export async function copyAssets(
  readSourceFile: BoundFileReader,
  assets: readonly DeliverableAsset[],
  cwd: string,
  signal: AbortSignal,
): Promise<void> {
  nextAsset: for (const asset of assets) {
    signal.throwIfAborted();
    const { bytes, executable } = await readSourceFile(asset.source, signal);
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
