/**
 * Deterministic, fail-closed production-code diff classifier.
 *
 * Used during Phase 4 epoch sealing and crash recovery to determine whether
 * post-integration changes (such as `test-writer` inline `#[cfg(test)]` blocks,
 * diagnostic-only Rust lint-suppression attributes, or formatter whitespace
 * adjustments) altered any non-test production code.
 *
 * Language-specific tokenizers and normalizers live in
 * `src/languages/production-diff.ts`. All ambiguity, unrecognized extensions,
 * or syntax anomalies fail closed (returning `true` = semantic production code
 * change).
 *
 * @module core/production-diff
 */

import { extname } from 'node:path';
import { hasLanguageProductionCodeChange } from '../languages/production-diff.js';
import type { TargetChangeSetManager } from './target-change-set.js';

/**
 * Returns `true` if the change to `relPath` may have altered non-test
 * production code (fail-closed). Returns `false` ONLY when we can prove
 * deterministically that production tokens are identical (e.g., byte-identical,
 * Rust `#[cfg(test)]`-only / safe lint-attribute-only / `rustfmt`-only changes,
 * or whitespace-only formatting changes in brace-delimited languages).
 */
export function hasProductionCodeChange(
  relPath: string,
  before: string | undefined,
  after: string | undefined,
): boolean {
  if (before === after) return false;
  if (before === undefined || after === undefined) return true;

  const ext = extname(relPath).toLowerCase();
  return hasLanguageProductionCodeChange(ext, before, after);
}

/**
 * Returns `true` when `relPath` unambiguously identifies a dedicated test file
 * (outside production source modules), such as `tests/...`, `__tests__/...`,
 * `*_test.<ext>`, `*.test.<ext>`, or `*.spec.<ext>`.
 */
export function isDedicatedTestPath(relPath: string): boolean {
  const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (/(?:^|\/)(?:tests|__tests__)\//.test(norm)) return true;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (/(?:_test|\.(?:test|spec))\.[^./]+$/i.test(base)) return true;
  if (/^test_[^/]+\.py$/i.test(base)) return true;
  return false;
}

/**
 * Filter `changedPaths` between `fromTreeOid` and `toTreeOid` down to paths
 * that have a potential non-test production code change.
 * Fails closed (retains the path) whenever blobs cannot be read or classified.
 */
export async function filterSemanticChangedPaths(
  fromTreeOid: string,
  toTreeOid: string,
  changedPaths: readonly string[],
  targetChanges: TargetChangeSetManager,
): Promise<string[]> {
  if (changedPaths.length === 0 || fromTreeOid === toTreeOid) return [];

  const [beforeEntries, afterEntries] = await Promise.all([
    targetChanges.getTreeEntries(fromTreeOid),
    targetChanges.getTreeEntries(toTreeOid),
  ]);

  const semantic: string[] = [];
  for (const relPath of changedPaths) {
    const beforeEntry = beforeEntries.get(relPath);
    const afterEntry = afterEntries.get(relPath);
    if (!beforeEntry && !afterEntry) continue;
    if (beforeEntry && afterEntry && beforeEntry.mode === afterEntry.mode && beforeEntry.sha === afterEntry.sha) {
      continue;
    }
    // Mode change (e.g. executable bit or symlink), addition, or deletion fails closed.
    if (!beforeEntry || !afterEntry || beforeEntry.mode !== afterEntry.mode || beforeEntry.mode === '120000') {
      semantic.push(relPath);
      continue;
    }
    const [beforeText, afterText] = await Promise.all([
      targetChanges.readBlobUtf8(beforeEntry.sha),
      targetChanges.readBlobUtf8(afterEntry.sha),
    ]);
    if (beforeText === undefined || afterText === undefined) {
      semantic.push(relPath);
      continue;
    }
    if (hasProductionCodeChange(relPath, beforeText, afterText)) {
      semantic.push(relPath);
    }
  }
  return semantic;
}
