/**
 * Sharded, Bounded, Causal Unit Gate Auditing & Three-State Certification (Pillar 4).
 *
 * - Deterministically shards large units (> 5,000 LOC or > 6 files) into
 *   bounded ~4k–6k LOC logical submodule shards so large units are audited
 *   thoroughly with positive `checkedFiles`/`checkedSymbols` coverage per shard.
 * - Host mechanically routes out-of-unit findings to their owning unit or
 *   Stage 4 external queue so an innocent unit's resolver is never blamed for
 *   workspace-root files (e.g. `LICENSE.md`) or sibling crates.
 * - Sweep 1 establishes the frozen Resolution Queue `F_0`. On re-audit, host
 *   retains findings in `F_0` AND new findings ONLY when they carry a concrete
 *   causal link (`causedByChange`) to a file/symbol modified in the resolver's
 *   diff — dropping unlinked pre-existing nitpicks.
 * - Implements three-state unit certification (`certified` | `provisional` | `blocked`).
 *
 * @module verification/unit-audit
 */

import { basename, dirname } from 'node:path';
import type { AuditorOutput } from '../agents/role-schemas.js';
import { declarationSymbolExtractor, type DeclarationSymbolPack } from '../languages/diff-syntax.js';
import { isModuleEntryFile, isProtectedManifestFilename } from '../languages/metadata.js';
import type { LanguagePackMetadata } from '../languages/types.js';
import { isManifestPath, type ManifestPack } from '../workspace/manifests.js';
import type {
  CompilationUnitSpec,
  GateFinding,
  ObligationRecord,
  UnitCertStatus,
} from '../spec/contracts.js';
import type { OperatorWaiver } from '../spec/schema.js';
import {
  findMatchingObligationWaiver,
  type ObligationWaiverTarget,
} from './obligation-ledger.js';
import { FindingIndex } from './finding-index.js';
import { computeDeterministicSampleValue } from './risk-gate.js';
import {
  buildConflictComponents, effectiveRepairPaths, isPathInsidePrefix, matchPathToCompilationUnit,
  normalizeGitPath, normalizeRelPath, normalizeUnitTargetPath, pathsOverlapHierarchy,
} from '../workspace/paths.js';

export const DEFAULT_SHARD_LOC_TRIGGER = 5_000;
export const DEFAULT_SHARD_FILE_TRIGGER = 16;
export const DEFAULT_TARGET_LOC_PER_SHARD = 5_000;
export const DEFAULT_MAX_FILES_PER_SHARD = 16;

/**
 * Audit finding categories representing structural completeness or wiring gaps
 * that MUST block unit certification rather than aging out into `'provisional'`.
 */
export const STRUCTURAL_BLOCKING_AUDIT_CATEGORIES: ReadonlySet<string> = new Set([
  'unwired-integration',
  'missing-export',
]);

export interface AuditFileInfo {
  readonly path: string;
  readonly estimatedLines: number;
}

export interface UnitAuditShard {
  readonly shardIndex: number;
  readonly totalShards: number;
  readonly label: string;
  readonly files: readonly string[];
  readonly estimatedLines: number;
}

export interface BuildUnitAuditShardsOptions {
  readonly locTrigger?: number;
  readonly fileTrigger?: number;
  readonly targetLocPerShard?: number;
  readonly maxFilesPerShard?: number;
}

export interface RoutedOutOfUnitFinding {
  readonly finding: GateFinding;
  readonly target: 'owning-unit' | 'stage4-external';
  readonly owningUnitId?: string;
}

export interface AuditFindingRoutingResult {
  readonly inUnitFindings: readonly GateFinding[];
  readonly outOfUnitFindings: readonly RoutedOutOfUnitFinding[];
}

export interface CausalReauditFilterResult {
  readonly retainedFindings: readonly GateFinding[];
  readonly droppedUnlinkedFindings: readonly GateFinding[];
}

export function reconcileAuditVerdicts(
  prior: readonly GateFinding[],
  reported: readonly GateFinding[],
  audit: Pick<AuditorOutput, 'status' | 'passed' | 'coverage' | 'verdicts'>,
): GateFinding[] {
  const byId = new FindingIndex<GateFinding>();
  for (const finding of reported) byId.add({ id: finding.id, value: finding });
  const remaining = new Map<string, GateFinding>();
  for (const finding of prior) {
    const verdicts = audit.verdicts?.filter((v) => v.findingId === finding.id) ?? [];
    const verdict = verdicts.length === 1 ? verdicts[0] : undefined;
    const paths = effectiveRepairPaths(finding);
    if (audit.status === 'completed' && audit.passed && verdict && verdict.status !== 'incomplete'
      && !byId.get(finding.id) && audit.coverage.checkedFiles.some((file) =>
        file.trim() && verdict.evidence.includes(file)
        && (!paths.length || paths.some((path) => isPathInsidePrefix(file, path))),
      )) continue;
    remaining.set(finding.id, byId.get(finding.id)?.value ?? finding);
  }

  for (const finding of reported) remaining.set(finding.id, finding);
  return [...remaining.values()];
}

export function partitionUnitAuditRepairs(
  findings: readonly GateFinding[], unitPath: string,
  pack?: ManifestPack & Pick<LanguagePackMetadata, 'unitRootBarrels' | 'moduleEntryNames'>,
): GateFinding[][] {
  const barrier = (path: string) => isModuleEntryFile(path, pack)
    || (pack ? isManifestPath(path, pack) : isProtectedManifestFilename(basename(path)));
  const unscoped: GateFinding[] = [];
  const scoped: GateFinding[] = [];
  for (const finding of [...findings].sort((a, b) => a.id.localeCompare(b.id))) {
    const own = effectiveRepairPaths(finding);
    if (own.length === 0 || own.some((path) => !isPathInsideUnit(path, unitPath))) unscoped.push(finding);
    else scoped.push(finding);
  }
  const groups = buildConflictComponents(scoped, {
    paths: effectiveRepairPaths,
    connect: (a, b) => effectiveRepairPaths(a).some((ap) => barrier(ap)
      && effectiveRepairPaths(b).some((bp) => barrier(bp))),
    mergeOrder: true,
  });
  if (unscoped.length > 0) groups.push(unscoped);
  return groups.sort((a, b) => a[0]!.id.localeCompare(b[0]!.id))
    .flatMap((group) => group.length <= 8 ? [group] : Array.from({ length: Math.ceil(group.length / 8) }, (_, idx) => group.slice(idx * 8, idx * 8 + 8)));
}

export interface ChangedDiffInfo {
  readonly changedFiles: ReadonlySet<string>;
  readonly changedSymbolsByFile: ReadonlyMap<string, ReadonlySet<string>>;
  readonly changedLinesByFile: ReadonlyMap<string, readonly (readonly [number, number])[]>;
}

const HUNK_HEADER_RE = /^@@\s+-\d+(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;
const GIT_PATH_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\',
};

function patchPath(raw: string, prefix: string): string | undefined {
  const field = raw.split('\t', 1)[0]!;
  let path = field;
  if (field.startsWith('"') && field.endsWith('"')) {
    const text = field.slice(1, -1);
    const bytes: Buffer[] = [];
    let start = 0;
    for (const match of text.matchAll(/\\([0-3][0-7]{2}|[abtnvfr"\\])/g)) {
      bytes.push(Buffer.from(text.slice(start, match.index)));
      const escape = match[1]!;
      bytes.push(escape.length === 3 ? Buffer.from([Number.parseInt(escape, 8)]) : Buffer.from(GIT_PATH_ESCAPES[escape]!));
      start = match.index + match[0].length;
    }
    bytes.push(Buffer.from(text.slice(start)));
    path = Buffer.concat(bytes).toString('utf8');
  }
  return path.startsWith(prefix) ? normalizeGitPath(path.slice(prefix.length)) : undefined;
}

/**
 * Deterministically parse a unified git diff patch into changed files,
 * changed symbol identifiers (from hunk headers and added/removed declarations),
 * and changed new-file line ranges `[startLine, endLine]` per file.
 */
export function extractChangedDiffInfo(patch: string, pack?: DeclarationSymbolPack): ChangedDiffInfo {
  const changedFiles = new Set<string>();
  const changedSymbolsByFile = new Map<string, Set<string>>();
  const rangesMap = new Map<string, Array<readonly [number, number]>>();
  let oldFile: string | undefined;
  let newFile: string | undefined;
  let oldExtractor: DeclarationSymbolPack['extractDeclarationSymbol'];
  let newExtractor: DeclarationSymbolPack['extractDeclarationSymbol'];
  let remainingOld = 0;
  let remainingNew = 0;
  const recordSymbol = (file: string | undefined, symbol: string | undefined) => {
    if (!file || !symbol) return;
    const names = changedSymbolsByFile.get(file);
    if (names) names.add(symbol);
    else changedSymbolsByFile.set(file, new Set([symbol]));
  };

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const samePath = /^diff --git a\/(.+) b\/\1$/.exec(line)?.[1];
      const sameQuotedPath = /^diff --git "a\/(.+)" "b\/\1"$/.exec(line)?.[1];
      oldFile = newFile = samePath !== undefined ? patchPath(`b/${samePath}`, 'b/')
        : sameQuotedPath !== undefined ? patchPath(`"b/${sameQuotedPath}"`, 'b/') : undefined;
      if (newFile) changedFiles.add(newFile);
      remainingOld = remainingNew = 0;
      continue;
    }
    const hunk = HUNK_HEADER_RE.exec(line);
    if (hunk) {
      remainingOld = Number(hunk[1] ?? 1);
      remainingNew = Number(hunk[3] ?? 1);
      oldExtractor = oldFile ? declarationSymbolExtractor(oldFile, pack) : undefined;
      newExtractor = newFile ? declarationSymbolExtractor(newFile, pack) : undefined;
      const currentFile = newFile ?? oldFile;
      if (currentFile) {
        const start = Number(hunk[2]);
        const end = remainingNew > 0 ? start + remainingNew - 1 : start;
        const list = rangesMap.get(currentFile);
        if (list) list.push([start, end]);
        else rangesMap.set(currentFile, [[start, end]]);
      }
      const contextExtractor = oldFile ? oldExtractor : newExtractor;
      recordSymbol(oldFile ?? newFile, contextExtractor?.(hunk[4]!.trim()));
      continue;
    }
    if (remainingOld > 0 || remainingNew > 0) {
      if (line.startsWith('-') && remainingOld > 0) {
        remainingOld--;
        recordSymbol(oldFile, oldExtractor?.(line.slice(1)));
      } else if (line.startsWith('+') && remainingNew > 0) {
        remainingNew--;
        recordSymbol(newFile, newExtractor?.(line.slice(1)));
      } else if (line.startsWith(' ')) {
        remainingOld--;
        remainingNew--;
      }
      continue;
    }
    if (line.startsWith('--- ')) oldFile = patchPath(line.slice(4), 'a/');
    else if (line.startsWith('+++ ')) newFile = patchPath(line.slice(4), 'b/');
    else continue;
    const file = newFile ?? oldFile;
    if (file) changedFiles.add(file);
  }

  return { changedFiles, changedSymbolsByFile, changedLinesByFile: rangesMap };
}

function lineNearChangedHunk(
  line: number,
  ranges: readonly (readonly [number, number])[],
  tolerance = 25,
): boolean {
  return ranges.some(([start, end]) => line >= start - tolerance && line <= end + tolerance);
}

function linkContainsSymbol(link: string, symbol: string): boolean {
  if (symbol.length < 2) return false;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`).test(link);
}

function matchesChangedSymbol(
  link: string, changedFiles: ReadonlySet<string>, symbolsByFile: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const qualifier = /^(.+?)(?:::|#)(.+)$/.exec(link);
  if (qualifier) {
    const path = normalizeRelPath(qualifier[1]!);
    if (changedFiles.has(path) || /[/.]/.test(path)) {
      const candidates = changedFiles.has(path) ? [path] : [...changedFiles].filter((file) => file.endsWith(`/${path}`));
      const names = candidates.length === 1 ? symbolsByFile.get(candidates[0]!) : undefined;
      return names !== undefined && [...names].some((name) => linkContainsSymbol(qualifier[2]!, name));
    }
  }
  const files = [...symbolsByFile.values()].filter((names) => [...names].some((name) => linkContainsSymbol(link, name)));
  return files.length === 1;
}

function isPathInsideUnit(filePath: string, unitTargetPath: string): boolean {
  return isPathInsidePrefix(filePath, unitTargetPath) || (filePath === '.' && normalizeUnitTargetPath(unitTargetPath) === '.');
}

/**
 * Deterministically partition a unit's files into bounded audit shards.
 *
 * Units within `<= 5,000` LOC and `<= 6` files audit in a single shard.
 * Larger units are grouped by logical subdirectory/submodule prefix first,
 * then bin-packed into deterministic shards (~4k–6k LOC / `<= 6` files).
 */
export function buildUnitAuditShards(
  files: readonly AuditFileInfo[],
  options: BuildUnitAuditShardsOptions = {},
): UnitAuditShard[] {
  const locTrigger = options.locTrigger ?? DEFAULT_SHARD_LOC_TRIGGER;
  const fileTrigger = options.fileTrigger ?? DEFAULT_SHARD_FILE_TRIGGER;
  const targetLocPerShard = options.targetLocPerShard ?? DEFAULT_TARGET_LOC_PER_SHARD;
  const maxFilesPerShard = options.maxFilesPerShard ?? DEFAULT_MAX_FILES_PER_SHARD;

  const sorted = [...files]
    .map((f) => ({ path: f.path, estimatedLines: Math.max(1, Math.round(f.estimatedLines)) }))
    .sort((a, b) => a.path.localeCompare(b.path));

  if (sorted.length === 0) {
    return [
      {
        shardIndex: 0,
        totalShards: 1,
        label: 'shard-1',
        files: [],
        estimatedLines: 0,
      },
    ];
  }

  const totalLoc = sorted.reduce((sum, f) => sum + f.estimatedLines, 0);
  if (totalLoc <= locTrigger && sorted.length <= fileTrigger) {
    return [
      {
        shardIndex: 0,
        totalShards: 1,
        label: 'shard-1',
        files: sorted.map((f) => f.path),
        estimatedLines: totalLoc,
      },
    ];
  }

  // Group files by their parent directory (logical submodule) for locality
  const byDir = new Map<string, AuditFileInfo[]>();
  for (const f of sorted) {
    const dir = dirname(f.path);
    const list = byDir.get(dir);
    if (list) list.push(f);
    else byDir.set(dir, [f]);
  }

  const orderedDirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
  const rawShards: Array<{ label: string; files: string[]; estimatedLines: number }> = [];
  let currentFiles: string[] = [];
  let currentLoc = 0;
  let currentLabel = '';

  const flush = (): void => {
    if (currentFiles.length === 0) return;
    rawShards.push({
      label: currentLabel || `shard-${rawShards.length + 1}`,
      files: currentFiles,
      estimatedLines: currentLoc,
    });
    currentFiles = [];
    currentLoc = 0;
    currentLabel = '';
  };

  for (const dir of orderedDirs) {
    const group = byDir.get(dir)!;
    for (const file of group) {
      const wouldExceedLoc = currentFiles.length > 0 && currentLoc + file.estimatedLines > targetLocPerShard;
      const wouldExceedFiles = currentFiles.length >= maxFilesPerShard;
      if (wouldExceedLoc || wouldExceedFiles) {
        flush();
      }
      if (currentFiles.length === 0) {
        currentLabel = dir && dir !== '.' ? dir : `shard-${rawShards.length + 1}`;
      }
      currentFiles.push(file.path);
      currentLoc += file.estimatedLines;
    }
  }
  flush();

  const totalShards = rawShards.length;
  return rawShards.map((s, idx) => ({
    shardIndex: idx,
    totalShards,
    label: `${s.label} (${idx + 1}/${totalShards})`,
    files: s.files,
    estimatedLines: s.estimatedLines,
  }));
}

/**
 * Host-enforced finding routing: splits auditor findings strictly by `filePath`
 * against `unitTargetPath` so findings outside the unit NEVER reach or block
 * the unit's resolver.
 */
export function routeAuditFindings(
  findings: readonly GateFinding[],
  unitTargetPath: string,
  allUnits: readonly Pick<CompilationUnitSpec, 'id' | 'targetPath'>[],
): AuditFindingRoutingResult {
  const inUnitFindings: GateFinding[] = [];
  const outOfUnitFindings: RoutedOutOfUnitFinding[] = [];

  for (const finding of findings) {
    const paths = effectiveRepairPaths(finding);
    if (paths.length === 0) {
      inUnitFindings.push(finding);
      continue;
    }
    const ownerFor = (path: string) => {
      const owner = matchPathToCompilationUnit(path, allUnits);
      if (!owner || normalizeUnitTargetPath(owner.targetPath) === normalizeUnitTargetPath(unitTargetPath)) return undefined;
      return owner;
    };
    const outside = paths.filter((path) => {
      if (!isPathInsideUnit(path, unitTargetPath)) return true;
      const owner = ownerFor(path);
      return owner !== undefined && pathsOverlapHierarchy(path, owner.targetPath)
        && (normalizeUnitTargetPath(unitTargetPath) === '.' || isPathInsideUnit(owner.targetPath, unitTargetPath));
    });
    if (outside.length === 0) { inUnitFindings.push(finding); continue; }
    const inside = paths.filter((path) => !outside.includes(path));
    if (inside.length > 0) inUnitFindings.push({ ...finding, repairPaths: inside });
    for (const path of outside) {
      const owner = ownerFor(path);
      outOfUnitFindings.push({ finding: finding.repairPaths?.length ? { ...finding, repairPaths: [path] } : finding, target: owner ? 'owning-unit' : 'stage4-external', ...(owner ? { owningUnitId: owner.id } : {}) });
    }
  }

  return { inUnitFindings, outOfUnitFindings };
}

/**
 * Host-enforced causal re-audit filter:
 * - Any finding whose `id` is in the frozen Sweep 1 queue `F_0` is retained.
 * - Any NEW finding (not in `F_0`) is retained ONLY if it supplies a concrete
 *   `causedByChange` link referencing a symbol or file/hunk actually modified by
 *   the retry/resolver diff — never via a bare non-empty string on a modified file.
 * - Unlinked pre-existing findings surfaced on re-audit are mechanically dropped.
 */
export function filterCausalReauditFindings(
  findings: readonly GateFinding[],
  frozenQueueIds: ReadonlySet<string>,
  resolverChangedFiles: ReadonlySet<string>,
  diffInfo?: Pick<ChangedDiffInfo, 'changedSymbolsByFile' | 'changedLinesByFile'>,
): CausalReauditFilterResult {
  const changedLinesByFile = diffInfo?.changedLinesByFile;
  const normalizedChanged = new Set([...resolverChangedFiles].map(normalizeRelPath));
  const retainedFindings: GateFinding[] = [];
  const droppedUnlinkedFindings: GateFinding[] = [];
  const hasDiffLineEvidence = changedLinesByFile !== undefined && changedLinesByFile.size > 0;

  for (const finding of findings) {
    if (frozenQueueIds.has(finding.id)) {
      retainedFindings.push(finding);
      continue;
    }

    const link = finding.causedByChange?.trim();
    if (!link) {
      droppedUnlinkedFindings.push(finding);
      continue;
    }

    const linkNorm = normalizeRelPath(link);
    const rawPathPart = link.split('::')[0]!.split('#')[0]!.replace(/:\d+.*$/, '').trim();
    const linkPathPart = rawPathPart.length > 0 ? normalizeRelPath(rawPathPart) : '';
    const hasValidPathPart = linkPathPart.length > 0 && linkPathPart !== '.';
    const matchesSymbol = diffInfo && matchesChangedSymbol(link, normalizedChanged, diffInfo.changedSymbolsByFile);
    const matchesFileLink = [...normalizedChanged].some((changed) => {
      const changedBase = changed.split('/').pop() ?? changed;
      return (
        linkNorm === changed
        || linkNorm.startsWith(`${changed}::`)
        || linkNorm.startsWith(`${changed}#`)
        || linkNorm.startsWith(`${changed}:`)
        || linkNorm.includes(`/${changed}`)
        || (hasValidPathPart && (changed === linkPathPart || changed.endsWith(`/${linkPathPart}`)))
        || (hasValidPathPart && linkPathPart === changedBase && link.includes('::'))
      );
    });

    if (matchesSymbol) {
      retainedFindings.push(finding);
      continue;
    }

    if (!matchesFileLink) {
      droppedUnlinkedFindings.push(finding);
      continue;
    }
    if (!hasDiffLineEvidence) {
      retainedFindings.push(finding);
      continue;
    }

    const ranges = finding.filePath !== undefined
      ? changedLinesByFile.get(normalizeRelPath(finding.filePath))
      : undefined;
    // Cross-file or unlocated findings with diff evidence still require a symbol/hunk qualifier.
    const linkedToChange = ranges && ranges.length > 0 && finding.line !== undefined
      ? lineNearChangedHunk(finding.line, ranges)
      : link.includes('::') || link.includes('#') || /:\d+/.test(link);
    (linkedToChange ? retainedFindings : droppedUnlinkedFindings).push(finding);
  }

  return { retainedFindings, droppedUnlinkedFindings };
}

export function auditFindingToWaiverTarget(
  finding: Pick<GateFinding, 'id' | 'category' | 'filePath' | 'message'>,
  unitId?: string,
): ObligationWaiverTarget {
  return {
    id: unitId !== undefined ? `audit-debt:${unitId}:${finding.id}` : `audit-debt:${finding.id}`,
    kind: 'audit-debt',
    subject: finding.filePath
      ? `[${finding.category}] ${finding.filePath}: ${finding.message}`
      : `[${finding.category}] ${finding.message}`,
    ...(unitId !== undefined ? { unitId } : {}),
    findingId: finding.id,
    findingCategory: finding.category,
  };
}

export function isBlockingFinding(finding: GateFinding): boolean {
  return finding.severity === 'critical' || finding.severity === 'major';
}

/**
 * Return unwaived critical/major findings whose category belongs to
 * `STRUCTURAL_BLOCKING_AUDIT_CATEGORIES`.
 */
export function getStructuralBlockingAuditFindings(
  findings: readonly GateFinding[],
  waivers?: readonly OperatorWaiver[],
  unitId?: string,
): readonly GateFinding[] {
  return findings.filter(
    (f) =>
      isBlockingFinding(f)
      && STRUCTURAL_BLOCKING_AUDIT_CATEGORIES.has(f.category)
      && findMatchingObligationWaiver(waivers, auditFindingToWaiverTarget(f, unitId)) === undefined,
  );
}

/**
 * Determine three-state unit certification status:
 * - Any deterministic failure (build, test, lint, static policy, unresolved
 *   intra-unit placeholders, unit/slice oracle) → `'blocked'`.
 * - Any unwaived critical/major structural completeness finding
 *   (`unwired-integration`, `missing-export`) → `'blocked'` (never ages out
 *   into `'provisional'`).
 * - Deterministic gates pass + zero unresolved critical/major in-unit audit
 *   findings → `'certified'`.
 * - Deterministic gates pass + max audit rounds exhausted + only contested
 *   behavioral/parity LLM audit findings remain → `'provisional'`.
 */
export function determineUnitCertificationStatus(input: {
  readonly deterministicPassed: boolean;
  readonly remainingAuditFindings: readonly GateFinding[];
  readonly auditRoundsExhausted: boolean;
  readonly waivers?: readonly OperatorWaiver[];
  readonly unitId?: string;
}): UnitCertStatus {
  if (!input.deterministicPassed) {
    return 'blocked';
  }
  const blockingAudit = input.remainingAuditFindings.filter(isBlockingFinding);
  if (blockingAudit.length === 0) {
    return 'certified';
  }
  if (getStructuralBlockingAuditFindings(blockingAudit, input.waivers, input.unitId).length > 0) {
    return 'blocked';
  }
  return input.auditRoundsExhausted ? 'provisional' : 'blocked';
}

/** Deterministically partition a large finding queue into file-local chunks of `<= chunkSize`. */
export function chunkAuditFindings(
  findings: readonly GateFinding[],
  chunkSize = 8,
): GateFinding[][] {
  if (findings.length <= chunkSize) {
    return findings.length > 0 ? [[...findings]] : [];
  }
  const sorted = [...findings].sort((a, b) => {
    const fa = a.filePath ? normalizeRelPath(a.filePath) : '\uffff';
    const fb = b.filePath ? normalizeRelPath(b.filePath) : '\uffff';
    return fa.localeCompare(fb) || a.id.localeCompare(b.id);
  });
  const chunks: GateFinding[][] = [];
  for (let i = 0; i < sorted.length; i += chunkSize) {
    chunks.push(sorted.slice(i, i + chunkSize));
  }
  return chunks;
}

export interface SinglePassAuditPartition {
  readonly fullAuditFiles: readonly AuditFileInfo[];
  readonly skippedCleanAuditedFiles: readonly string[];
}

/**
 * Partition Unit-Gate Sweep 1 files for non-L0, non-public-boundary units so
 * unchanged clean task-audited files skip redundant single-file line-by-line
 * re-reads (subject to a deterministic recall sample) and are instead covered
 * by a dedicated Cross-Task Integration & Seam Audit shard.
 */
export function partitionSinglePassUnitAuditFiles(input: {
  readonly planHash: string;
  readonly unit: Pick<CompilationUnitSpec, 'id' | 'targetPath' | 'dependsOn' | 'isPublicBoundary'>;
  readonly auditFiles: readonly AuditFileInfo[];
  readonly currentBlobOids: ReadonlyMap<string, string>;
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  readonly unitRootBarrels: readonly string[];
  readonly openUnitObligations: readonly ObligationRecord[];
  readonly recallSampleRate?: number;
}): SinglePassAuditPartition {
  const { planHash, unit, auditFiles, currentBlobOids, auditedFileBlobs, unitRootBarrels, openUnitObligations } = input;
  const recallSampleRate = input.recallSampleRate ?? 0.15;
  if (
    unit.isPublicBoundary
    || unit.dependsOn.length === 0
    || !auditedFileBlobs
    || Object.keys(auditedFileBlobs).length === 0
  ) {
    return { fullAuditFiles: auditFiles, skippedCleanAuditedFiles: [] };
  }

  const rootBarrels = new Set(unitRootBarrels.map(normalizeRelPath));
  const normTarget = normalizeRelPath(unit.targetPath);
  const debtSubjects = openUnitObligations
    .filter((ob) => ob.kind === 'audit-debt')
    .map((ob) => ob.subject);

  const fullAuditFiles: AuditFileInfo[] = [];
  const skippedCleanAuditedFiles: string[] = [];

  for (const file of auditFiles) {
    const nf = normalizeRelPath(file.path);
    const currentBlob = currentBlobOids.get(file.path) ?? currentBlobOids.get(nf);
    const auditedBlob = auditedFileBlobs[nf];
    const relInUnit = nf.startsWith(`${normTarget}/`) ? nf.slice(normTarget.length + 1) : nf;
    const base = basename(nf);
    const isRootOrSpine = rootBarrels.has(relInUnit) || base.startsWith('spine.');
    const hasOpenDebt = debtSubjects.some((s) => s.includes(nf) || s.includes(base));
    const sampledForRecall =
      computeDeterministicSampleValue(planHash, `unit-recall:${unit.id}:${nf}`) < recallSampleRate;

    if (currentBlob && auditedBlob && currentBlob === auditedBlob && !isRootOrSpine && !hasOpenDebt && !sampledForRecall) {
      skippedCleanAuditedFiles.push(nf);
    } else {
      fullAuditFiles.push(file);
    }
  }

  return skippedCleanAuditedFiles.length > 0
    ? { fullAuditFiles, skippedCleanAuditedFiles }
    : { fullAuditFiles: auditFiles, skippedCleanAuditedFiles: [] };
}
