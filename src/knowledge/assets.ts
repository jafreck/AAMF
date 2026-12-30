import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import type { Spec } from '../config.ts';
import { isGlobPath, path, pathsOverlap } from '../contracts.ts';
import { preservesPosixMode } from '../platform.ts';

export interface DeliverableAsset {
  readonly source: string;
  readonly target: string;
}

export type BoundFileReader = (
  file: string,
  signal: AbortSignal,
) => Promise<{ readonly bytes: Buffer; readonly executable: boolean }>;

function globStaticPrefix(pattern: string): string {
  const segments = pattern.split('/');
  const firstGlob = segments.findIndex(segment => isGlobPath(segment));
  if (firstGlob <= 0) return '';
  return `${segments.slice(0, firstGlob).join('/')}/`;
}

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
  const prefix = globStaticPrefix(pattern);
  const base = path.parse(targetPath);
  return matched.map(source => {
    const tail = prefix && source.startsWith(prefix) ? source.slice(prefix.length) : source;
    return { source, target: path.parse(`${base}/${tail}`) };
  });
}

export function deliverables(
  spec: Pick<Spec, 'source'>,
  assetFiles?: readonly string[],
): DeliverableAsset[] {
  const targets: string[] = [];
  const result: DeliverableAsset[] = [];
  for (const asset of spec.source.assets) {
    if (asset.role !== 'deliverable' || !asset.targetPath) continue;
    const entries = isGlobPath(asset.path)
      ? expandGlobDeliverable(asset.path, asset.targetPath, assetFiles)
      : [{ source: asset.path, target: path.parse(asset.targetPath) }];
    for (const entry of entries) {
      if (targets.some(other => pathsOverlap(entry.target, other))) {
        throw new Error(`Asset conflicts with generated path: ${entry.target}`);
      }
      targets.push(entry.target);
      result.push(entry);
    }
  }
  return result;
}

export function deliverableTargetPaths(
  spec: Pick<Spec, 'source'>,
  assetFiles?: readonly string[],
): string[] {
  const result: string[] = [];
  for (const asset of spec.source.assets) {
    if (asset.role !== 'deliverable' || !asset.targetPath) continue;
    if (isGlobPath(asset.path) && assetFiles) {
      for (const entry of expandGlobDeliverable(asset.path, asset.targetPath, assetFiles)) {
        result.push(entry.target);
      }
    } else {
      result.push(path.parse(asset.targetPath));
    }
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
