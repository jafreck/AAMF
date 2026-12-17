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
import { computeDeterministicSampleValue, isCommentOnlyLine } from './risk-gate.js';
import {
  buildConflictComponents, effectiveRepairPaths, isPathInsidePrefix, matchPathToCompilationUnit,
  normalizeRelPath, normalizeUnitTargetPath, pathsOverlapHierarchy,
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

export function partitionUnitAuditRepairs(findings: readonly GateFinding[], unitPath: string): GateFinding[][] {
  const barrier = (path: string): boolean => /(?:^|\/)(?:lib|mod|index|__init__)\.[^/]+$|(?:^|\/)(?:Cargo\.toml|package\.json|go\.mod|pyproject\.toml)$/.test(path);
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
  readonly changedSymbols: ReadonlySet<string>;
  readonly changedLinesByFile: ReadonlyMap<string, readonly (readonly [number, number])[]>;
  readonly changedSymbolsByFile: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Diff evidence used to verify causal re-audit links; omitted fields provide no evidence. */
export type CausalDiffEvidence = Partial<Pick<ChangedDiffInfo, 'changedSymbols' | 'changedLinesByFile' | 'changedSymbolsByFile'>>;

const DECL_SYMBOL_RE =
  /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|unsafe|const|default|export|static|extern\s+"[^"]+")\s+)*(?:fn|function|func|def|struct|enum|trait|interface|class|type|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const CONST_OR_STATIC_SYMBOL_RE =
  /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=)/;
const IMPL_SYMBOL_RE =
  /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+?\s+for\s+)?(?:[A-Za-z_][A-Za-z0-9_]*::)*([A-Za-z_][A-Za-z0-9_]*)\b/;
const HUNK_HEADER_RE = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;
const IGNORED_SYMBOL_KEYWORDS: ReadonlySet<string> = new Set([
  'fn', 'mut', 'pub', 'const', 'static', 'type', 'struct', 'enum', 'trait', 'impl',
  'mod', 'use', 'let', 'var', 'def', 'class', 'func', 'function', 'interface', 'unsafe',
  'async', 'extern', 'return', 'if', 'else', 'for', 'while', 'match', 'self', 'Self',
  'crate', 'super', 'std', 'core', 'alloc',
  'of', 'in', 'as', 'is', 'to', 'by', 'the', 'and', 'or', 'new',
]);

function extractDeclarationSymbol(body: string): string | undefined {
  if (isCommentOnlyLine(body)) return undefined;
  const stripped = body.trim().startsWith('/*')
    ? body.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '')
    : body;
  const match =
    DECL_SYMBOL_RE.exec(stripped)
    ?? CONST_OR_STATIC_SYMBOL_RE.exec(stripped)
    ?? IMPL_SYMBOL_RE.exec(stripped);
  const sym = match?.[1];
  if (!sym || sym.length < 2 || IGNORED_SYMBOL_KEYWORDS.has(sym)) return undefined;
  return sym;
}

/**
 * Deterministically parse a unified git diff patch into changed files,
 * changed symbol identifiers (from hunk headers and added/removed declarations),
 * and changed new-file line ranges `[startLine, endLine]` per file.
 */
export function extractChangedDiffInfo(patch: string): ChangedDiffInfo {
  const changedFiles = new Set<string>();
  const changedSymbols = new Set<string>();
  const symbolsByFile = new Map<string, Set<string>>();
  const rangesMap = new Map<string, Array<readonly [number, number]>>();
  let currentFile: string | undefined;
  const addSymbol = (symbol: string | undefined): void => {
    if (!symbol || !currentFile) return;
    changedSymbols.add(symbol);
    const symbols = symbolsByFile.get(currentFile) ?? new Set<string>();
    symbols.add(symbol);
    symbolsByFile.set(currentFile, symbols);
  };

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (m?.[2]) {
        currentFile = normalizeRelPath(m[2]);
        changedFiles.add(currentFile);
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      if (raw !== '/dev/null') {
        currentFile = normalizeRelPath(raw.replace(/^b\//, ''));
        changedFiles.add(currentFile);
      }
      continue;
    }
    const hunk = HUNK_HEADER_RE.exec(line);
    if (hunk && currentFile) {
      const start = Number.parseInt(hunk[1]!, 10);
      const count = hunk[2] !== undefined ? Number.parseInt(hunk[2], 10) : 1;
      const end = count > 0 ? start + count - 1 : start;
      const list = rangesMap.get(currentFile);
      if (list) list.push([start, end]);
      else rangesMap.set(currentFile, [[start, end]]);
      const ctx = hunk[3]?.trim() ?? '';
      addSymbol(ctx ? extractDeclarationSymbol(ctx) : undefined);
      continue;
    }
    if ((line.startsWith('+') && !line.startsWith('+++ ')) || (line.startsWith('-') && !line.startsWith('--- '))) {
      addSymbol(extractDeclarationSymbol(line.slice(1)));
    }
  }

  return { changedFiles, changedSymbols, changedLinesByFile: rangesMap, changedSymbolsByFile: symbolsByFile };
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
 *   `causedByChange` link referencing a symbol or hunk actually modified by the
 *   retry/resolver diff in the finding's own changed file — never via a bare
 *   non-empty string, a same-named symbol in another file, or an arbitrary
 *   `file::qualifier` / `file:line` on a modified file.
 * - Unlinked pre-existing findings surfaced on re-audit are mechanically dropped.
 *
 * Accepted link forms: `path::Symbol[::Nested][:line]`, `path#L<n>`, `path:<n>`,
 * a bare changed `path` (requires `finding.line` near a changed hunk), or free text
 * naming a symbol changed in the finding's file.
 */
export function filterCausalReauditFindings(
  findings: readonly GateFinding[],
  frozenQueueIds: ReadonlySet<string>,
  resolverChangedFiles: ReadonlySet<string>,
  diff: CausalDiffEvidence = {},
): CausalReauditFilterResult {
  const changed = new Set([...resolverChangedFiles].map(normalizeRelPath));
  const rangesByFile = new Map([...(diff.changedLinesByFile ?? [])].map(([file, ranges]) => [normalizeRelPath(file), ranges]));
  const symbolsByFile = new Map([...(diff.changedSymbolsByFile ?? [])].map(([file, symbols]) => [normalizeRelPath(file), symbols]));
  // Without per-file symbol evidence, unscoped symbols are only attributable to a sole changed file.
  const symbolsFor = (file: string): ReadonlySet<string> =>
    symbolsByFile.get(file) ?? (symbolsByFile.size === 0 && changed.size === 1 ? diff.changedSymbols ?? new Set() : new Set());
  const matchingFile = (raw: string): string | undefined => {
    const path = normalizeRelPath(raw.trim());
    if (changed.has(path)) return path;
    const matches = [...changed].filter((file) => file.endsWith(`/${path}`));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const looksLikePath = (text: string): boolean => /[/\\]/.test(text) || /\.[A-Za-z0-9]+$/.test(text);

  const retainedFindings: GateFinding[] = [];
  const droppedUnlinkedFindings: GateFinding[] = [];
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

    // `path::Symbol`: prefer the longest prefix naming a changed file (Rust paths nest `::`).
    let qualified: { file: string; symbol: string } | undefined;
    const firstSeparator = link.indexOf('::');
    for (const match of link.matchAll(/::/g)) {
      const prefix = link.slice(0, match.index);
      if (matchingFile(prefix)) qualified = { file: prefix, symbol: link.slice(match.index + 2) };
    }
    if (!qualified && firstSeparator >= 0 && looksLikePath(link.slice(0, firstSeparator))) {
      qualified = { file: link.slice(0, firstSeparator), symbol: link.slice(firstSeparator + 2) };
    }
    const lineLink = qualified ? null : /^(.*?)(?:#L?(\d+)(?::\d+)?|:(\d+)(?::\d+)?)$/.exec(link);
    const rawPath = qualified?.file ?? lineLink?.[1] ?? link;
    const linkedFile = matchingFile(rawPath);
    const findingFile = finding.filePath ? matchingFile(finding.filePath) : undefined;
    const unresolvedLinkPath = !linkedFile && ((qualified || lineLink) ? rawPath.length > 0 : rawPath.includes('/'));
    if (
      unresolvedLinkPath
      || (finding.filePath !== undefined && !findingFile)
      || (linkedFile !== undefined && findingFile !== undefined && linkedFile !== findingFile)
    ) {
      droppedUnlinkedFindings.push(finding);
      continue;
    }

    const file = linkedFile ?? findingFile;
    const symbolWithLine = qualified ? /^(.*):(\d+)$/.exec(qualified.symbol) : null;
    const qualifierLine = lineLink?.[2] ?? lineLink?.[3] ?? symbolWithLine?.[2];
    const symbol = symbolWithLine?.[1] ?? qualified?.symbol;
    const ranges = file ? rangesByFile.get(file) : undefined;
    const nearHunk = (line: number | undefined): boolean =>
      line !== undefined && ranges !== undefined && ranges.length > 0 && lineNearChangedHunk(line, ranges);
    const namesChangedSymbol = (candidate: string, exact: boolean): boolean =>
      file !== undefined && [...symbolsFor(file)].some((sym) =>
        exact ? candidate === sym || candidate.endsWith(`::${sym}`) : linkContainsSymbol(candidate, sym));

    const lineMatches = qualifierLine === undefined
      || (nearHunk(Number(qualifierLine)) && (finding.line === undefined || nearHunk(finding.line)));
    const matched = lineMatches && (
      symbol !== undefined ? namesChangedSymbol(symbol, true)
        : qualifierLine !== undefined ? true
          : linkedFile !== undefined ? nearHunk(finding.line)
            : namesChangedSymbol(link, firstSeparator >= 0)
    );
    (matched ? retainedFindings : droppedUnlinkedFindings).push(finding);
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
    const isRootOrSpine = rootBarrels.has(relInUnit) || base === 'spine.rs' || base.startsWith('spine.');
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
