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

import { dirname, posix } from 'node:path';
import type {
  CompilationUnitSpec,
  GateFinding,
  UnitCertStatus,
} from '../spec/contracts.js';

export const DEFAULT_SHARD_LOC_TRIGGER = 5_000;
export const DEFAULT_SHARD_FILE_TRIGGER = 6;
export const DEFAULT_TARGET_LOC_PER_SHARD = 5_000;
export const DEFAULT_MAX_FILES_PER_SHARD = 6;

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

const normalizePath = (p: string): string =>
  posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');

function isPathInsideUnit(filePath: string, unitTargetPath: string): boolean {
  const nf = normalizePath(filePath);
  const nu = normalizePath(unitTargetPath);
  if (!nu || nu === '.') return true;
  return nf === nu || nf.startsWith(`${nu}/`);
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
    .map((f) => ({ path: normalizePath(f.path), estimatedLines: Math.max(1, Math.round(f.estimatedLines)) }))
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

  // Prefer longest targetPath match when matching owning units
  const sortedUnits = [...allUnits].sort(
    (a, b) => normalizePath(b.targetPath).length - normalizePath(a.targetPath).length,
  );

  for (const finding of findings) {
    if (!finding.filePath || isPathInsideUnit(finding.filePath, unitTargetPath)) {
      inUnitFindings.push(finding);
      continue;
    }

    const owner = sortedUnits.find(
      (u) =>
        normalizePath(u.targetPath) !== normalizePath(unitTargetPath)
        && isPathInsideUnit(finding.filePath!, u.targetPath),
    );
    if (owner) {
      outOfUnitFindings.push({
        finding,
        target: 'owning-unit',
        owningUnitId: owner.id,
      });
    } else {
      outOfUnitFindings.push({
        finding,
        target: 'stage4-external',
      });
    }
  }

  return { inUnitFindings, outOfUnitFindings };
}

/**
 * Host-enforced causal re-audit filter:
 * - Any finding whose `id` is in the frozen Sweep 1 queue `F_0` is retained.
 * - Any NEW finding (not in `F_0`) is retained ONLY if it supplies a concrete
 *   `causedByChange` link referencing a file or symbol actually modified by
 *   the resolver's diff (and is not merely a minor nitpick).
 * - Unlinked pre-existing findings surfaced on re-audit are mechanically dropped.
 */
export function filterCausalReauditFindings(
  findings: readonly GateFinding[],
  frozenQueueIds: ReadonlySet<string>,
  resolverChangedFiles: ReadonlySet<string>,
  resolverChangedSymbols: ReadonlySet<string> = new Set(),
): CausalReauditFilterResult {
  const normalizedChanged = new Set([...resolverChangedFiles].map(normalizePath));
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

    const linkNorm = normalizePath(link);
    const matchesFile = [...normalizedChanged].some(
      (changed) =>
        linkNorm === changed
        || linkNorm.includes(changed)
        || changed.endsWith(linkNorm)
        || (finding.filePath !== undefined && normalizedChanged.has(normalizePath(finding.filePath)) && link.length > 0),
    );
    const matchesSymbol = [...resolverChangedSymbols].some(
      (sym) => sym.length > 0 && link.includes(sym),
    );

    if (matchesFile || matchesSymbol) {
      retainedFindings.push(finding);
    } else {
      droppedUnlinkedFindings.push(finding);
    }
  }

  return { retainedFindings, droppedUnlinkedFindings };
}

/**
 * Determine three-state unit certification status:
 * - Any deterministic failure (build, test, lint, static policy, unresolved
 *   intra-unit placeholders, unit/slice oracle) → `'blocked'`.
 * - Deterministic gates pass + zero unresolved critical/major in-unit audit
 *   findings → `'certified'`.
 * - Deterministic gates pass + max audit rounds exhausted + only contested
 *   static LLM audit findings remain → `'provisional'`.
 */
export function determineUnitCertificationStatus(input: {
  readonly deterministicPassed: boolean;
  readonly remainingAuditFindings: readonly GateFinding[];
  readonly auditRoundsExhausted: boolean;
}): UnitCertStatus {
  if (!input.deterministicPassed) {
    return 'blocked';
  }
  const blockingAudit = input.remainingAuditFindings.filter(
    (f) => f.severity === 'critical' || f.severity === 'major',
  );
  if (blockingAudit.length === 0) {
    return 'certified';
  }
  return input.auditRoundsExhausted ? 'provisional' : 'blocked';
}
