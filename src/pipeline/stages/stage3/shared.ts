import type { PipelineContext } from '../../runtime/context.js';
import { readFile } from 'node:fs/promises';
import { basename, extname, join, posix } from 'node:path';
import { extractTargetApiSignatures } from '../../../analysis/index.js';
import { applyOfflineVerifyFlag } from '../../../languages/index.js';
import { type CompilationUnitSpec } from '../../../spec/index.js';
import {
  type AuthoredFileContent, type ManifestFileContent, } from '../../../verification/index.js';
import {
  isPathInsidePrefix } from '../../types.js';

export function buildUnitStructuralGuidance(
  unit: Pick<CompilationUnitSpec, 'id' | 'dependsOn' | 'isPublicBoundary'>,
): Record<string, string> {
  const lines: string[] = [];
  if (unit.dependsOn.length >= 2) {
    lines.push(
      `Multi-dependency integrator (\`dependsOn\`: ${unit.dependsOn.map((d) => `\`${d}\``).join(', ')}): production entry points MUST wire real upstream implementations, not test-only mocks/fixtures (blocking \`unwired-integration\` defect).`,
    );
  }
  if (unit.isPublicBoundary) {
    lines.push(
      'Public-boundary unit (`isPublicBoundary: true`): MUST directly export all declared public boundary symbols/ABI, not stubs or unexported wrappers (blocking `missing-export` defect).',
    );
  }
  return lines.length > 0 ? { 'Structural Wiring & Public Boundary Contract': lines.join('\n') } : {};
}

export const normPath = (p: string): string => posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');

export const GENERIC_INDEX_BASENAMES: ReadonlySet<string> = new Set([
  'mod.rs', 'lib.rs', 'main.rs', 'index.ts', 'index.js', 'index.mjs', '__init__.py',
]);

export async function readTargetApiSignaturesForPrefixes(
  ctx: PipelineContext,
  treeOid: string,
  prefixes: readonly string[],
  options: {
    readonly maxBytes?: number;
    readonly includePackageInternal?: boolean;
    readonly excludePrefixes?: readonly string[];
  } = {},
): Promise<string | undefined> {
  if (prefixes.length === 0) return undefined;
  const entries = await ctx.gitRepo.readTreeEntries(treeOid);
  const exclude = (options.excludePrefixes ?? []).map(normPath);
  const unitBarrels = new Set(ctx.languagePack.unitRootBarrels.map(normPath));

  // Bucket candidate paths per prefix (prioritizing root barrels first) and round-robin
  // across prefixes so multi-crate upstream dependencies are all represented within the cap.
  const buckets = prefixes.map((prefix) => {
    const normPref = normPath(prefix);
    const barrelPaths: string[] = [];
    const otherPaths: string[] = [];
    for (const relPath of [...entries.keys()].sort()) {
      if (!isPathInsidePrefix(relPath, prefix)) continue;
      if (exclude.some((ex) => isPathInsidePrefix(relPath, ex))) continue;
      const base = basename(relPath);
      if (ctx.languagePack.manifestNames.includes(base)) continue;
      if (ctx.languagePack.sourceExtension && !relPath.endsWith(ctx.languagePack.sourceExtension)) continue;
      const nf = normPath(relPath);
      const relInPref = nf.startsWith(`${normPref}/`) ? nf.slice(normPref.length + 1) : nf;
      if (unitBarrels.has(relInPref) || GENERIC_INDEX_BASENAMES.has(base)) {
        barrelPaths.push(relPath);
      } else {
        otherPaths.push(relPath);
      }
    }
    return [...barrelPaths, ...otherPaths];
  });

  const candidatePaths: string[] = [];
  const seen = new Set<string>();
  const maxFiles = 64;
  for (let roundIdx = 0; candidatePaths.length < maxFiles; roundIdx++) {
    let addedInRound = false;
    for (const bucket of buckets) {
      if (roundIdx >= bucket.length) continue;
      const p = bucket[roundIdx]!;
      if (!seen.has(p)) {
        seen.add(p);
        candidatePaths.push(p);
        addedInRound = true;
        if (candidatePaths.length >= maxFiles) break;
      }
    }
    if (!addedInRound) break;
  }

  if (candidatePaths.length === 0) return undefined;
  // Read strictly from Git blobs at `treeOid` (never dirty worktree files on disk!)
  const files: AuthoredFileContent[] = [];
  for (const relPath of candidatePaths) {
    const entry = entries.get(relPath);
    if (!entry) continue;
    try {
      const content = await ctx.gitRepo.readBlob(entry.oid);
      files.push({ path: relPath, content });
    } catch {
      // Skip unreadable/binary blobs
    }
  }
  const rendered = extractTargetApiSignatures(files, {
    maxBytes: options.maxBytes,
    includePackageInternal: options.includePackageInternal,
  });
  return rendered.length > 0 ? rendered : undefined;
}

export function applyOffline(ctx: PipelineContext, command: string): string {
  return applyOfflineVerifyFlag(
    ctx.spec.target.language,
    command,
    ctx.spec.verification.offlineVerify,
    ctx.spec.languages,
  );
}

export async function readFilesFromWorktree(
  worktreePath: string,
  relPaths: readonly string[],
): Promise<AuthoredFileContent[]> {
  const files: AuthoredFileContent[] = [];
  for (const relPath of relPaths) {
    try {
      const content = await readFile(join(worktreePath, relPath), 'utf-8');
      files.push({ path: relPath, content });
    } catch {
      // Binary or deleted file; skip
    }
  }
  return files;
}

export async function readManifestFiles(
  ctx: PipelineContext,
  worktreePath: string,
  treeOid: string,
): Promise<ManifestFileContent[]> {
  const entries = await ctx.gitRepo.readTreeEntries(treeOid);
  const manifests: ManifestFileContent[] = [];
  for (const relPath of entries.keys()) {
    const base = basename(relPath);
    const ext = extname(base);
    if (
      ctx.languagePack.manifestNames.includes(base)
      || (ext.length > 0 && ctx.languagePack.manifestExtensions.includes(ext))
    ) {
      try {
        const content = await readFile(join(worktreePath, relPath), 'utf-8');
        manifests.push({ path: relPath, content });
      } catch {
        // Unreadable manifest; skip
      }
    }
  }
  return manifests;
}
