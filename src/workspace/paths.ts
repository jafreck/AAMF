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
  return posix.normalize(p.trim().replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
}

/** Prefixes may explicitly name the workspace root; repository file paths may not. */
export function normalizeUnitTargetPath(targetPath: string): string | undefined {
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  const slashes = trimmed.replaceAll('\\', '/');
  if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) return undefined;
  if (slashes.split('/').includes('..')) return undefined;
  const norm = normalizeRelPath(slashes);
  return norm === '' || norm === '.' ? '.' : norm;
}

export function normalizeGitPath(path: string): string | undefined {
  if (!path || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..')) {
    return undefined;
  }
  return posix.normalize(path).replace(/\/+$/, '') || '.';
}

export function normalizeGitPath(path: string): string | undefined {
  if (!path || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..')) {
    return undefined;
  }
  return posix.normalize(path).replace(/\/+$/, '') || '.';
}

export function isPathInsidePrefix(filePath: string, prefixPath: string): boolean {
  const file = normalizeGitPath(filePath);
  const owned = prefixPath === '' ? '.' : normalizeGitPath(prefixPath);
  if (!file || !owned) return false;
  return owned === '.' || file === owned || file.startsWith(`${owned}/`);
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
  const norm = normalizeRelPath(slashes);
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

export function normalizeUniqueRepoPrefixes(paths: readonly string[] | undefined): string[] {
  const unique = new Set<string>();
  for (const path of paths ?? []) {
    const norm = normalizeUnitTargetPath(path);
    if (norm) unique.add(norm);
  }
  return [...unique].sort();
}

export function matchPathToCompilationUnit<T extends Pick<CompilationUnitSpec, 'id' | 'targetPath'>>(
  relPath: string,
  units: readonly T[] | undefined,
): T | undefined {
  if (!units || units.length === 0) return undefined;
  const normFile = normalizeGitPath(relPath);
  if (!normFile) return undefined;
  return units
    .map((unit) => ({ unit, prefix: normalizeGitPath(unit.targetPath.replaceAll('\\', '/')) }))
    .filter((entry): entry is { unit: T; prefix: string } => entry.prefix !== undefined)
    .filter(({ prefix }) => isPathInsidePrefix(normFile, prefix))
    .sort((a, b) => (b.prefix === '.' ? 0 : b.prefix.length) - (a.prefix === '.' ? 0 : a.prefix.length)
      || a.unit.id.localeCompare(b.unit.id))[0]?.unit;
}

export function isPathUnderPrefix(filePath: string, prefix: string): boolean {
  const file = normalizeUnitTargetPath(filePath);
  const owned = normalizeUnitTargetPath(prefix);
  if (!file || !owned) return false;
  return owned === '.' || file === owned || file.startsWith(`${owned}/`);
}

export function pathsOverlapHierarchy(a: string, b: string): boolean {
  return isPathUnderPrefix(a, b) || isPathUnderPrefix(b, a);
}

/** Concrete repair prefixes win; an unusable list falls back to the file evidence. */
export function effectiveRepairPaths(finding: {
  readonly filePath?: string;
  readonly repairPaths?: readonly string[];
}): string[] {
  const repairs = normalizeUniqueRepoPrefixes(finding.repairPaths);
  if (repairs.length > 0) return repairs;
  const file = finding.filePath ? normalizeRepoRelativePath(finding.filePath) : undefined;
  return file ? [file] : [];
}

export function matchedUnitIds<T extends Pick<CompilationUnitSpec, 'id' | 'targetPath'>>(
  paths: readonly string[],
  units: readonly T[] | undefined,
): string[] {
  const matched = new Set<string>();
  for (const path of paths) {
    const unit = matchPathToCompilationUnit(path, units);
    if (unit) matched.add(unit.id);
  }
  return [...matched].sort();
}

export interface ConflictComponentOptions<T> {
  readonly paths: (item: T) => readonly string[];
  readonly connect?: (a: T, b: T) => boolean;
  readonly unscoped?: 'separate' | 'together';
  readonly mergeOrder?: boolean;
}

/** Union overlapping footprints without collapsing unrelated files in the same unit. */
export function buildConflictComponents<T>(items: readonly T[], options: ConflictComponentOptions<T>): T[][] {
  const paths = items.map(options.paths);
  const connected = (a: number, b: number): boolean =>
    Boolean(options.connect?.(items[a]!, items[b]!))
    || paths[a]!.some((p) => paths[b]!.some((q) => pathsOverlapHierarchy(p, q)));
  if (options.mergeOrder) {
    const groups: Array<{ items: T[]; indices: number[] }> = [];
    for (let i = 0; i < items.length; i++) {
      const matching = groups.filter((group) => group.indices.some((j) =>
        connected(j, i) || (options.unscoped === 'together' && paths[j]!.length === 0 && paths[i]!.length === 0),
      ));
      if (matching.length === 0) {
        groups.push({ items: [items[i]!], indices: [i] });
      } else {
        const first = matching[0]!;
        first.items.push(items[i]!);
        first.indices.push(i);
        for (const other of matching.slice(1)) {
          first.items.push(...other.items);
          first.indices.push(...other.indices);
          groups.splice(groups.indexOf(other), 1);
        }
      }
    }
    return groups.map((group) => group.items);
  }
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  let unscoped: number | undefined;
  for (let i = 0; i < items.length; i++) {
    if (paths[i]!.length === 0 && options.unscoped === 'together') {
      if (unscoped === undefined) unscoped = i;
      else union(unscoped, i);
    }
    for (let j = 0; j < i; j++) {
      if (connected(j, i)) union(j, i);
    }
  }
  const groups = new Map<number, T[]>();
  for (let i = 0; i < items.length; i++) {
    const root = find(i);
    const group = groups.get(root);
    if (group) group.push(items[i]!);
    else groups.set(root, [items[i]!]);
  }
  return [...groups.values()];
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
