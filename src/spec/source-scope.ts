/**
 * Source scope normalization for AAMF v2.
 *
 * Converts directory names, relative paths, and explicit globs into canonical
 * root-relative glob patterns for Lore indexing and source file discovery.
 *
 * @module spec/source-scope
 */

const GLOB_META = /[*?[\]{}!()]/;

/**
 * Normalize source exclusions into root-relative glob patterns for Lore.
 * Plain directory names match at any depth; plain paths match that subtree;
 * explicit glob patterns are preserved after slash normalization.
 */
export function normalizeSourceExcludePatterns(patterns: readonly string[]): string[] {
  const normalized = patterns.flatMap(pattern => {
    const clean = pattern.trim()
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');
    if (!clean) return [];
    if (GLOB_META.test(clean)) return [clean];
    if (clean.includes('/')) return [clean, `${clean}/**`];
    return [`**/${clean}`, `**/${clean}/**`];
  });
  return [...new Set(normalized)].sort();
}
