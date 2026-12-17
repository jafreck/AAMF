import { basename, posix } from 'node:path';
import type { LanguagePack } from '../languages/types.js';
import type { ExcludeMatcher } from './git-repo.js';
import type { AuthoredDelta, CompilationUnitSpec } from '../spec/contracts.js';
import type { TreeDiffEntry, TreeEntry, WorkspaceGitRepo } from './git-repo.js';

/** Convert Git tree diff entries into an `AuthoredDelta` (`added`, `modified`, `deleted`). */
export function authoredDeltaFromDiffs(
  diffs: readonly Pick<TreeDiffEntry, 'path' | 'status'>[],
): AuthoredDelta {
  return {
    added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
    modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
    deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
  };
}

export function normalizeRelPath(p: string): string {
  return posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
}

export function normalizeGitPath(path: string): string | undefined {
  if (!path || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..')) {
    return undefined;
  }
  return posix.normalize(path).replace(/\/+$/, '') || '.';
}

export function isPathInsidePrefix(filePath: string, prefixPath: string): boolean {
  const file = normalizeRelPath(filePath);
  const owned = normalizeRelPath(prefixPath);
  if (owned === '' || owned === '.') return true;
  return file === owned || file.startsWith(`${owned}/`);
}

/**
 * Pure Git tree helper: extract diffs from `fromBaseTree` to `fromTargetTree`
 * filtered strictly to `allowedPaths`, and overlay those entries onto
 * `ontoBaseTree` without touching any files outside `allowedPaths`.
 */
export async function overlayScopedDelta(
  gitRepo: WorkspaceGitRepo,
  fromBaseTree: string,
  fromTargetTree: string,
  ontoBaseTree: string,
  allowedPaths: readonly string[],
): Promise<string> {
  const diffs = await gitRepo.diffTrees(fromBaseTree, fromTargetTree);
  const scopedDiffs = diffs.filter((d) =>
    allowedPaths.some((p) => isPathInsidePrefix(d.path, p)),
  );
  if (scopedDiffs.length === 0) return ontoBaseTree;

  const baseEntries = new Map<string, TreeEntry>(await gitRepo.readTreeEntries(ontoBaseTree));
  const targetEntries = await gitRepo.readTreeEntries(fromTargetTree);

  for (const d of scopedDiffs) {
    if (d.status === 'D') {
      baseEntries.delete(d.path);
    } else {
      baseEntries.set(d.path, targetEntries.get(d.path) ?? { mode: d.newMode, oid: d.newOid });
    }
  }
  return gitRepo.buildTreeFromEntries(baseEntries);
}

/**
 * Validate and normalize a repository-relative POSIX path, rejecting empty,
 * absolute, Windows-drive, NUL-containing, or parent-traversal (`..`) paths.
 */
export function normalizeRepoRelativePath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  const slashes = trimmed.replaceAll('\\', '/');
  if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) return undefined;
  const segments = slashes.split('/');
  if (segments.some((seg) => seg === '..')) return undefined;
  const norm = posix.normalize(slashes.replace(/^\.\//, '')).replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    return undefined;
  }
  return norm;
}

export function normalizeUniqueRepoRelativePaths(paths: readonly string[] | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeRepoRelativePath(raw);
    if (norm) unique.add(norm);
  }
  return [...unique].sort();
}

export function matchPathToCompilationUnit(
  relPath: string,
  units: readonly CompilationUnitSpec[] | undefined,
): CompilationUnitSpec | undefined {
  if (!units || units.length === 0) return undefined;
  const normFile = normalizeRepoRelativePath(relPath);
  if (!normFile) return undefined;
  const sortedByPath = [...units].sort((a, b) => b.targetPath.length - a.targetPath.length);
  for (const unit of sortedByPath) {
    const normPath = normalizeUnitTargetPath(unit.targetPath);
    if (!normPath) continue;
    if (normFile === normPath || normFile.startsWith(`${normPath}/`)) {
      return unit;
    }
  }
  return undefined;
}

export function normalizeUnitTargetPath(targetPath: string): string | undefined {
  const norm = posix
    .normalize(targetPath.replaceAll('\\', '/').replace(/^\.\//, ''))
    .replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..') return undefined;
  return norm;
}

export function isPathUnderPrefix(filePath: string, prefix: string): boolean {
  const norm = filePath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return norm === prefix || norm.startsWith(`${prefix}/`);
}

export function pathsOverlapHierarchy(a: string, b: string): boolean {
  return isPathUnderPrefix(a, b) || isPathUnderPrefix(b, a);
}

const OS_METADATA_EXCLUDES: ReadonlySet<string> = new Set([
  '.DS_Store',
  'Thumbs.db',
  'Desktop.ini',
]);

/**
 * Create a deterministic `ExcludeMatcher` for `GitWorkspaceRepo.writeTreeFromDir`
 * excluding `.git`, OS metadata junk (`.DS_Store`, `Thumbs.db`, `Desktop.ini`,
 * AppleDouble `._*`), language pack `excludedDirs`, and `buildOutputMarkers`.
 */
export function createLanguageExcludeMatcher(pack: LanguagePack): ExcludeMatcher {
  const excludedSet = new Set<string>([
    '.git',
    ...pack.excludedDirs.map((d) => d.replace(/\/+$/, '')),
    ...pack.buildOutputMarkers.map((m) => m.dir.replace(/\/+$/, '')),
  ]);
  return (relPosixPath: string, isDir: boolean): boolean => {
    const segments = relPosixPath.split('/');
    for (const seg of segments) {
      if (excludedSet.has(seg)) return true;
    }
    const base = basename(relPosixPath);
    if (!isDir && (OS_METADATA_EXCLUDES.has(base) || base.startsWith('._'))) {
      return true;
    }
    if (isDir && excludedSet.has(base)) return true;
    return false;
  };
}
