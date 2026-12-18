import { posix } from 'node:path';

/** Normalize a file path to clean root-relative POSIX form. */
export function normalizeSourcePath(filePath: string, rootDir?: string): string {
  const clean = filePath.replaceAll('\\', '/');
  let rel = clean;
  if (rootDir) {
    const cleanRoot = rootDir.replaceAll('\\', '/').replace(/\/+$/, '');
    if (cleanRoot && clean.startsWith(`${cleanRoot}/`)) rel = clean.slice(cleanRoot.length + 1);
  }
  const norm = posix.normalize(rel).replace(/^\.\//, '');
  return norm === '' || norm === '.' ? clean.replace(/^\.\//, '') : norm;
}
