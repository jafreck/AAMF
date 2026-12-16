/**
 * Stage-parameterized Deterministic Cross-Unit Remediation (`stage: 4 | 5`) &
 * Shared Merge-Resolution Reconciliation.
 *
 * Shared cleanly between:
 *   - Stage 4 (`kind: 'oracle'`): non-trivial oracle parity convergence.
 *   - Stage 5 (`kind: 'audit'`): cross-unit audit remediation with verify-before-promote
 *     (Tier 0 policy guards + build + lint + test + oracle inside the worktree lease)
 *     and lightweight resolver bailout feedback forwarded to the next audit sweep.
 *
 * Uses `$0` file-conflict partitioning and locality-aware packing, executes
 * disjoint groups concurrently in isolated warm CoW worktrees via Cadre `map`,
 * and reconciles any 3-way merge conflicts or post-merge verification
 * regressions via a bounded Merge-Resolution `resolver` agent so valid worker
 * edits are never silently discarded.
 *
 * @module pipeline/remediation-batch
 */

import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { defineFlow, map, step } from '@cadre-dev/framework/flow';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  GateFinding,
  GateResult,
  RemediationBatch,
  RemediationFindingAttempt,
  RemediationFindingAttemptOutcome,
  RemediationPackage,
  Stage5ResolverFeedback,
} from '../spec/contracts.js';
import { ensureDir } from '../util/fs.js';
import { buildDiagnosticPack } from '../verification/index.js';
import type { WorktreeLease } from '../workspace/index.js';
import {
  recordStageGates,
  runCadreFlowUnwrapped,
  runVerificationInLease,
} from './convergence-helpers.js';
import {
  isEditableManifestPath,
  snapshotWithManifestAwareLockfiles,
  type SnapshotLockfileOptions,
} from './convergence-policy.js';
import {
  formatFullStage4Diagnostics,
  matchPathToCompilationUnit,
  normalizeRepoRelativePath,
  runWarmDeterministicGates,
} from './stage4-waves.js';
import {
  authoredDeltaFromDiffs,
  buildStage4WorkspaceUnitPrefix,
  runWithSpan,
  type PipelineContext,
} from './types.js';

export const MAX_WORK_PACKAGES_PER_BATCH = 5;
export const MAX_WP_GATE_RETRIES = 2;
export const MAX_MERGE_RESOLUTION_ATTEMPTS = 2;
export const MAX_FINDING_HISTORY_ENTRIES = 5;

const SEVERITY_RANK: Readonly<Record<GateFinding['severity'], number>> = {
  critical: 3,
  major: 2,
  minor: 1,
};

const MAX_GATE_ERROR_CHARS = 12_000;
const MAX_INLINE_MERGE_PATCH_CHARS = 12_000;
const MAX_FULL_MERGE_PATCH_CHARS = 256 * 1024;
const MAX_SOURCE_FILES_PER_UNIT = 20;
const MAX_TOTAL_SOURCE_FILES = 40;
const MAX_BOUNDARY_CONTRACTS = 10;
export const MAX_SOURCE_REF_LINES_PER_FINDING = 80;
export const MAX_SOURCE_REF_LINES_TOTAL = 300;
const WORKSPACE_BUCKET = '<workspace>';

export type RemediationStage = 4 | 5;
export type RemediationKind = 'oracle' | 'audit';

export interface BuildSourceContextOptions {
  readonly targetUnitIds?: readonly string[];
  readonly findings?: readonly GateFinding[];
  readonly extraPaths?: readonly string[];
}

function cleanPathForUnitMatch(rawPath: string): string {
  return rawPath.replace(/:\d+(?::\d+)?$/, '').trim();
}

/**
 * Build a concise Markdown `'Upstream Source Context'` section mapping affected
 * compilation units to bounded upstream `sourceFiles` (up to 20/unit, 40 total)
 * and relevant `boundaryContracts` (up to 10), paired with explicit behavioral
 * parity preservation rules.
 */
export function buildSourceContextSection(
  ctx: { readonly frozenPlan?: Pick<FrozenPlan, 'units' | 'boundaryContracts'> },
  options: BuildSourceContextOptions,
): string | undefined {
  const plan = ctx.frozenPlan;
  if (!plan || plan.units.length === 0) return undefined;

  const unitById = new Map<string, CompilationUnitSpec>(plan.units.map((u) => [u.id, u]));
  const matchedUnitIds = new Set<string>();

  for (const unitId of options.targetUnitIds ?? []) {
    if (unitById.has(unitId)) matchedUnitIds.add(unitId);
  }
  const addMatchedPath = (rawPath: string): void => {
    const matched = matchPathToCompilationUnit(cleanPathForUnitMatch(rawPath), plan.units);
    if (matched) matchedUnitIds.add(matched.id);
  };
  for (const finding of options.findings ?? []) {
    if (finding.filePath) addMatchedPath(finding.filePath);
    for (const repairPath of finding.repairPaths ?? []) addMatchedPath(repairPath);
  }
  for (const extraPath of options.extraPaths ?? []) {
    addMatchedPath(extraPath);
  }

  if (matchedUnitIds.size === 0) return undefined;

  const matchedUnits = [...matchedUnitIds]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => unitById.get(id)!);

  const lines: string[] = ['Mapped upstream source files for the affected target unit(s):'];
  let remainingBudget = MAX_TOTAL_SOURCE_FILES;

  for (const unit of matchedUnits) {
    const uniqueFiles = [...new Set(unit.sourceFiles)];
    if (uniqueFiles.length === 0) {
      lines.push(`- \`${unit.id}\` (\`${unit.targetPath}\`): *(no mapped source files)*`);
      continue;
    }
    const allowed = Math.min(MAX_SOURCE_FILES_PER_UNIT, remainingBudget);
    const shown = uniqueFiles.slice(0, allowed);
    remainingBudget -= shown.length;
    const omitted = uniqueFiles.length - shown.length;
    const fileList = shown.map((f) => `\`${f}\``).join(', ');
    const overflow =
      omitted > 0
        ? `${shown.length > 0 ? ', ' : ''}... (+${omitted} more; use Lore MCP to inspect)`
        : '';
    lines.push(`- \`${unit.id}\` (\`${unit.targetPath}\`): ${fileList}${overflow}`);
  }

  const relevantContracts = (plan.boundaryContracts ?? []).filter((bc) =>
    matchedUnitIds.has(bc.unitId),
  );
  if (relevantContracts.length > 0) {
    lines.push('', 'Relevant boundary contracts:');
    for (const bc of relevantContracts.slice(0, MAX_BOUNDARY_CONTRACTS)) {
      const typesSuffix = bc.sharedTypes?.length
        ? ` (shared types: ${bc.sharedTypes.join(', ')})`
        : '';
      lines.push(`- \`${bc.unitId}\`: ${bc.contract}${typesSuffix}`);
    }
    if (relevantContracts.length > MAX_BOUNDARY_CONTRACTS) {
      lines.push(
        `- ... (+${relevantContracts.length - MAX_BOUNDARY_CONTRACTS} more boundary contract(s))`,
      );
    }
  }

  lines.push(
    '',
    'Compare failing target behavior directly against the mapped upstream source files and boundary contracts before editing. Fix the true behavioral root cause cleanly across units — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants just to turn an oracle test green.',
    'Use Lore MCP (`aamf-kb`) to inspect additional upstream symbols or call sites when needed.',
  );

  return lines.join('\n');
}

/**
 * Determine the normalized root-cause repair paths for a finding:
 * `finding.repairPaths` when non-empty, else `[finding.filePath]` when present.
 */
function resolveEffectiveRepairPaths(finding: GateFinding): string[] {
  const fromRepair = new Set<string>();
  for (const rp of finding.repairPaths ?? []) {
    const norm = normalizeRepoRelativePath(rp);
    if (norm) fromRepair.add(norm);
  }
  if (fromRepair.size > 0) {
    return [...fromRepair].sort();
  }
  if (finding.filePath) {
    const norm = normalizeRepoRelativePath(finding.filePath);
    if (norm) return [norm];
  }
  return [];
}

function resolveMatchedUnits(
  repairPaths: readonly string[],
  units: readonly CompilationUnitSpec[] | undefined,
): string[] {
  const matched = new Set<string>();
  for (const p of repairPaths) {
    const unit = matchPathToCompilationUnit(p, units);
    if (unit) matched.add(unit.id);
  }
  return [...matched].sort();
}

function defaultVerificationHint(ctx: PipelineContext): string {
  const cmds = [
    ctx.spec.target.commands.build,
    ctx.spec.target.commands.lint,
    ctx.spec.target.commands.test,
  ].filter((c): c is string => Boolean(c));
  return cmds.length > 0
    ? `Run ${cmds.map((c) => `\`${c}\``).join(', ')} and verify all pass cleanly.`
    : 'Verify build, lint, and tests pass cleanly.';
}

function formatRawFindingBlock(finding: GateFinding): string {
  const loc = finding.filePath
    ? finding.line !== undefined
      ? ` (${finding.filePath}:${finding.line})`
      : ` (${finding.filePath})`
    : '';
  const repair =
    finding.repairPaths && finding.repairPaths.length > 0
      ? ` [repairPaths: ${finding.repairPaths.join(', ')}]`
      : '';
  const srcRef = finding.sourceRef ? ` [sourceRef: ${finding.sourceRef}]` : '';
  const lines = [
    `- \`${finding.id}\` **${finding.severity.toUpperCase()}** [${finding.category}]${loc}${repair}${srcRef}: ${stripVTControlCharacters(finding.message)}`,
  ];
  if (finding.suggestedFix) {
    lines.push(`  - Auditor note: ${stripVTControlCharacters(finding.suggestedFix)}`);
  }
  return lines.join('\n');
}

export interface ParsedSourceRef {
  readonly relPath: string;
  readonly symbolName?: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

/**
 * Parse a soft `sourceRef` token (`path`, `path::symbol`, or `path:start-end`).
 */
export function parseSourceRef(raw: string): ParsedSourceRef | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const symIdx = trimmed.indexOf('::');
  if (symIdx > 0) {
    const relPath = normalizeRepoRelativePath(trimmed.slice(0, symIdx));
    const symbolName = trimmed.slice(symIdx + 2).trim();
    return relPath ? { relPath, ...(symbolName ? { symbolName } : {}) } : undefined;
  }
  const rangeMatch = /^(.+?):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const relPath = normalizeRepoRelativePath(rangeMatch[1]);
    const startLine = Math.max(1, Number.parseInt(rangeMatch[2], 10));
    const parsedEnd = rangeMatch[3] ? Number.parseInt(rangeMatch[3], 10) : startLine;
    const endLine = Math.max(startLine, parsedEnd);
    return relPath ? { relPath, startLine, endLine } : undefined;
  }
  const relPath = normalizeRepoRelativePath(trimmed);
  return relPath ? { relPath } : undefined;
}

/**
 * Best-effort, hard-capped upstream snippet resolver for findings carrying
 * `sourceRef` (`<= 80` lines per finding, `<= 300` lines total per prompt).
 * Resolves `path::symbol` via `ctx.sourceIndex?.graph` symbol spans and
 * `path:start-end` / `path` directly from `ctx.spec.source.path`, falling back
 * cleanly to raw `sourceRef` + read-only source root / `aamf-kb` MCP.
 */
export async function resolveSourceRefSnippetsSection(
  ctx: Pick<PipelineContext, 'spec' | 'sourceIndex'>,
  findings: readonly GateFinding[],
): Promise<string | undefined> {
  const withRefs = findings.filter((f) => Boolean(f.sourceRef?.trim()));
  if (withRefs.length === 0) return undefined;

  const sourceRoot = resolve(ctx.spec.source.path);
  const graph = ctx.sourceIndex?.graph;
  const blocks: string[] = [];
  let remainingTotal = MAX_SOURCE_REF_LINES_TOTAL;

  const fallback = (f: GateFinding, note?: string): string =>
    `- \`${f.id}\` -> \`${f.sourceRef}\`${note ? ` (${note})` : ''} — inspect under read-only upstream source root or via \`aamf-kb\` MCP.`;

  for (const finding of withRefs) {
    const parsed = parseSourceRef(finding.sourceRef!);
    if (!parsed || remainingTotal <= 0) {
      blocks.push(fallback(finding, remainingTotal <= 0 ? 'snippet budget reached' : undefined));
      continue;
    }

    const absPath = resolve(sourceRoot, parsed.relPath);
    if (absPath !== sourceRoot && !absPath.startsWith(`${sourceRoot}${sep}`)) {
      blocks.push(fallback(finding));
      continue;
    }

    let startLine = parsed.startLine;
    let endLine = parsed.endLine;
    if (parsed.symbolName) {
      const candidates =
        graph?.symbolsByFile.get(parsed.relPath)
        ?? [...(graph?.symbolsByFile.entries() ?? [])].find(([p]) => p.endsWith(`/${parsed.relPath}`))?.[1];
      const sym = candidates?.find(
        (s) =>
          s.name === parsed.symbolName
          || s.name.endsWith(`::${parsed.symbolName}`)
          || s.name.endsWith(`.${parsed.symbolName}`),
      );
      if (!sym) {
        blocks.push(fallback(finding, 'symbol span not in source index'));
        continue;
      }
      startLine = Math.max(1, sym.start_line);
      endLine = Math.max(startLine, sym.end_line);
    }

    let fileLines: string[];
    try {
      const raw = await readFile(absPath, 'utf-8');
      fileLines = raw.replace(/\r?\n$/, '').split(/\r?\n/);
    } catch {
      blocks.push(fallback(finding, 'file unavailable'));
      continue;
    }

    const effectiveStart = Math.max(1, Math.min(startLine ?? 1, fileLines.length));
    const maxForFinding = Math.min(MAX_SOURCE_REF_LINES_PER_FINDING, remainingTotal);
    const requestedEnd = Math.min(endLine ?? effectiveStart + maxForFinding - 1, fileLines.length);
    const clampedEnd = Math.min(requestedEnd, effectiveStart + maxForFinding - 1);
    const slice = fileLines.slice(effectiveStart - 1, clampedEnd);
    remainingTotal -= slice.length;
    const truncated = clampedEnd < requestedEnd;

    blocks.push(
      [
        `#### \`${finding.id}\` — \`${finding.sourceRef}\` (lines ${effectiveStart}-${clampedEnd}${truncated ? `, truncated from ${requestedEnd}` : ''})`,
        '```',
        ...slice.map((line, i) => `${effectiveStart + i}: ${line}`),
        '```',
      ].join('\n'),
    );
  }

  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}

function formatFindingHistorySection(
  findingIds: readonly string[],
  findingHistory: Readonly<Record<string, readonly RemediationFindingAttempt[]>>,
): string | undefined {
  const blocks: string[] = [];
  for (const id of findingIds) {
    const attempts = findingHistory[id] ?? [];
    if (attempts.length === 0) continue;
    const lines: string[] = [`#### Finding \`${id}\` (${attempts.length} prior attempt(s))`];
    if (attempts.length >= 2) {
      lines.push(
        `**ESCALATED: Architectural Redesign Mandatory** — this finding survived ${attempts.length} prior remediation attempt(s). Do NOT repeat prior local workarounds; redesign the underlying shared seam, ownership, or contract directly.`,
      );
    }
    for (const att of attempts) {
      const files =
        att.modifiedFiles.length > 0
          ? `; files: ${att.modifiedFiles.map((f) => `\`${f}\``).join(', ')}`
          : '';
      const reason = att.failureReason ? `; reason: ${att.failureReason}` : '';
      lines.push(
        `- Round ${att.round} (\`${att.workPackageId}\`, outcome: \`${att.outcome}\`${files}${reason}): ${att.summary}`,
      );
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}

export interface DeterministicFindingGroup {
  readonly key: string;
  readonly findings: readonly GateFinding[];
  readonly targetUnits: readonly string[];
  readonly repairPaths: readonly string[];
}

export interface PartitionFindingsOptions {
  readonly maxGroups?: number;
  readonly onOverflow?: (overflowGroupCount: number, overflowFindingCount: number, mergedIntoKey: string) => void;
}

/**
 * Deterministically partition blocking findings at `$0` into balanced,
 * locality-coherent groups using a 2-step file-union + affinity bin-pack:
 *
 * 1. **Atomic Conflict Clusters (file-level union-find):** Any two findings
 *    sharing a normalized `repairPath` (falling back to `filePath`) are glued
 *    into the same indivisible cluster so parallel workers never intentionally
 *    race on the same file. Unlike unit-level unioning, unrelated files inside
 *    a hub crate stay separate and never collapse into one mega-group.
 * 2. **Locality-Aware Balanced Bin-Packing (`<= maxGroups`):** When more
 *    atomic clusters exist than `maxGroups`, small clusters in the same
 *    directory are coalesced up to `ceil(totalFindings / maxGroups)`, and any
 *    remaining clusters are placed into the lightest bucket sharing a
 *    directory/unit (or lightest bucket overall) — preventing both worker
 *    proliferation and lopsided last-bucket overflow dumps.
 */
export function partitionFindingsDeterministically(
  blockingFindings: readonly GateFinding[],
  units: readonly CompilationUnitSpec[] | undefined,
  options?: PartitionFindingsOptions,
): DeterministicFindingGroup[] {
  if (blockingFindings.length === 0) return [];
  const maxGroups = Math.max(1, options?.maxGroups ?? MAX_WORK_PACKAGES_PER_BATCH);

  const n = blockingFindings.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const findRoot = (x: number): number => {
    let curr = x;
    while (parent[curr] !== curr) {
      parent[curr] = parent[parent[curr]!]!;
      curr = parent[curr]!;
    }
    return curr;
  };
  const unionIdx = (a: number, b: number): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const entryPaths: string[][] = [];
  const entryUnits: string[][] = [];
  const ownerByPath = new Map<string, number>();
  let workspaceBucketOwner: number | undefined;

  for (let i = 0; i < n; i++) {
    const finding = blockingFindings[i]!;
    const repairPaths = resolveEffectiveRepairPaths(finding);
    const matchedUnits = resolveMatchedUnits(repairPaths, units);
    entryPaths.push(repairPaths);
    entryUnits.push(matchedUnits);

    if (repairPaths.length === 0) {
      if (workspaceBucketOwner === undefined) {
        workspaceBucketOwner = i;
      } else {
        unionIdx(workspaceBucketOwner, i);
      }
      continue;
    }

    for (const p of repairPaths) {
      const prev = ownerByPath.get(p);
      if (prev === undefined) ownerByPath.set(p, i);
      else unionIdx(prev, i);
    }
  }

  interface MutableCluster {
    findings: GateFinding[];
    targetUnits: Set<string>;
    repairPaths: Set<string>;
    dirs: Set<string>;
  }

  const dirOf = (p: string): string => {
    const d = posix.dirname(p);
    return d === '.' ? '' : d;
  };

  const componentMap = new Map<number, MutableCluster>();
  for (let i = 0; i < n; i++) {
    const root = findRoot(i);
    let comp = componentMap.get(root);
    if (!comp) {
      comp = { findings: [], targetUnits: new Set(), repairPaths: new Set(), dirs: new Set() };
      componentMap.set(root, comp);
    }
    comp.findings.push(blockingFindings[i]!);
    for (const u of entryUnits[i]!) comp.targetUnits.add(u);
    for (const p of entryPaths[i]!) {
      comp.repairPaths.add(p);
      const d = dirOf(p);
      if (d) comp.dirs.add(d);
    }
  }

  const maxSev = (list: readonly GateFinding[]): number =>
    list.reduce((best, f) => Math.max(best, SEVERITY_RANK[f.severity]), 0);

  const clusterKey = (c: MutableCluster): string => {
    const sortedPaths = [...c.repairPaths].sort();
    const sortedUnits = [...c.targetUnits].sort();
    if (sortedPaths.length === 0 && sortedUnits.length === 0) return WORKSPACE_BUCKET;
    if (sortedUnits.length === 0) return sortedPaths[0]!;
    if (sortedPaths.length === 1) return sortedPaths[0]!;
    return sortedUnits.join('+');
  };

  const mergeInto = (dst: MutableCluster, src: MutableCluster): void => {
    dst.findings.push(...src.findings);
    for (const u of src.targetUnits) dst.targetUnits.add(u);
    for (const p of src.repairPaths) dst.repairPaths.add(p);
    for (const d of src.dirs) dst.dirs.add(d);
  };

  let clusters: MutableCluster[] = [...componentMap.values()];

  // Step 2a: If more atomic clusters exist than `maxGroups`, coalesce small
  // clusters sharing the same directory up to a balanced target size.
  if (clusters.length > maxGroups) {
    const targetSize = Math.max(1, Math.ceil(n / maxGroups));
    const sortedForDir = [...clusters].sort(
      (a, b) =>
        b.findings.length - a.findings.length
        || maxSev(b.findings) - maxSev(a.findings)
        || clusterKey(a).localeCompare(clusterKey(b)),
    );
    const coalesced: MutableCluster[] = [];
    for (const c of sortedForDir) {
      if (c.dirs.size === 1) {
        const onlyDir = [...c.dirs][0]!;
        const partner = coalesced.find(
          (existing) =>
            existing.dirs.has(onlyDir)
            && existing.findings.length + c.findings.length <= targetSize,
        );
        if (partner) {
          mergeInto(partner, c);
          continue;
        }
      }
      coalesced.push(c);
    }
    clusters = coalesced;
  }

  // Step 2b: If still > `maxGroups`, balanced affinity bin-packing into
  // `maxGroups` buckets (preferring directory affinity -> unit affinity -> lightest).
  if (clusters.length > maxGroups) {
    const sorted = [...clusters].sort(
      (a, b) =>
        b.findings.length - a.findings.length
        || maxSev(b.findings) - maxSev(a.findings)
        || clusterKey(a).localeCompare(clusterKey(b)),
    );
    const buckets: MutableCluster[] = sorted.slice(0, maxGroups);
    const overflow = sorted.slice(maxGroups);
    let overflowFindings = 0;

    for (const item of overflow) {
      overflowFindings += item.findings.length;
      let bestBucketIdx = 0;
      let bestScore = -1;
      let bestSize = Number.POSITIVE_INFINITY;

      for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
        const bucket = buckets[bIdx]!;
        let affinity = 0;
        for (const d of item.dirs) {
          if (bucket.dirs.has(d)) {
            affinity = 2;
            break;
          }
        }
        if (affinity === 0) {
          for (const u of item.targetUnits) {
            if (bucket.targetUnits.has(u)) {
              affinity = 1;
              break;
            }
          }
        }
        const size = bucket.findings.length;
        if (size < bestSize || (size === bestSize && affinity > bestScore)) {
          bestScore = affinity;
          bestSize = size;
          bestBucketIdx = bIdx;
        }
      }

      mergeInto(buckets[bestBucketIdx]!, item);
    }

    clusters = buckets;
    options?.onOverflow?.(
      overflow.length,
      overflowFindings,
      `${buckets.length} balanced bucket(s)`,
    );
  }

  // Build readable deterministic keys (use unit name when unique across groups,
  // or unit + representative path when a unit spans multiple parallel groups).
  const unitGroupCounts = new Map<string, number>();
  for (const c of clusters) {
    if (c.targetUnits.size > 0) {
      const uKey = [...c.targetUnits].sort().join('+');
      unitGroupCounts.set(uKey, (unitGroupCounts.get(uKey) ?? 0) + 1);
    }
  }

  return clusters
    .map((comp) => {
      const sortedUnits = [...comp.targetUnits].sort();
      const sortedPaths = [...comp.repairPaths].sort();
      const unitKey = sortedUnits.join('+');
      const key =
        sortedUnits.length > 0
          ? (unitGroupCounts.get(unitKey) ?? 0) > 1 && sortedPaths.length > 0
            ? `${unitKey}:${sortedPaths[0]!}`
            : unitKey
          : sortedPaths.length > 0
            ? sortedPaths[0]!
            : WORKSPACE_BUCKET;
      return {
        key,
        findings: comp.findings,
        targetUnits: sortedUnits,
        repairPaths: sortedPaths,
      };
    })
    .sort(
      (a, b) =>
        maxSev(b.findings) - maxSev(a.findings)
        || b.findings.length - a.findings.length
        || a.key.localeCompare(b.key),
    );
}

function makeDeterministicPackage(
  id: string,
  group: DeterministicFindingGroup,
  verificationHint: string,
  findingHistory: Readonly<Record<string, readonly RemediationFindingAttempt[]>>,
): RemediationPackage {
  const escalatedIds = group.findings
    .map((f) => f.id)
    .filter((fid) => (findingHistory[fid]?.length ?? 0) >= 2);
  const title =
    group.key === WORKSPACE_BUCKET
      ? 'Workspace-level remediation'
      : `Remediate findings in ${group.key}`;

  const briefLines = [
    'Resolve the assigned blocking finding(s) at their architectural root cause across the full workspace:',
    ...(escalatedIds.length > 0
      ? [
          `**ESCALATED ARCHITECTURAL REDESIGN MANDATORY**: finding(s) ${escalatedIds.map((fid) => `\`${fid}\``).join(', ')} survived >= 2 prior remediation attempts. Redesign the underlying shared seam, ownership, or contract directly instead of repeating local workarounds.`,
        ]
      : []),
    ...group.findings.map(
      (f) =>
        `- \`${f.id}\`: ${stripVTControlCharacters(f.message)}${f.suggestedFix ? ` (${stripVTControlCharacters(f.suggestedFix)})` : ''}`,
    ),
  ];
  return {
    id,
    title,
    findingIds: group.findings.map((f) => f.id),
    targetUnits: [...group.targetUnits],
    affectedPaths: [...group.repairPaths],
    designBrief: briefLines.join('\n'),
    antiPatterns: [
      'Do not apply per-callsite band-aid workarounds, suppressions, or weakened tests when refactoring the shared internal seam solves the defect class cleanly.',
    ],
    verificationHint,
    status: 'pending',
  };
}

export interface BuildDeterministicRemediationBatchInput {
  readonly ctx: PipelineContext;
  readonly stage: RemediationStage;
  readonly kind: RemediationKind;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly globalRound: number;
  readonly blockingFindings: readonly GateFinding[];
  readonly findingHistory: Readonly<Record<string, readonly RemediationFindingAttempt[]>>;
  readonly maxGroups?: number;
}

function buildRemediationSourceContext(
  ctx: PipelineContext,
  kind: RemediationKind,
  options: BuildSourceContextOptions,
): string | undefined {
  const direct = buildSourceContextSection(ctx, options);
  if (direct || kind !== 'oracle' || !ctx.frozenPlan || ctx.frozenPlan.units.length === 0) {
    return direct;
  }
  return buildSourceContextSection(ctx, {
    targetUnitIds: ctx.frozenPlan.units.map((u) => u.id),
  });
}

/**
 * Build a `$0` deterministic connected-component `RemediationBatch` for Stage 4
 * oracle failures or Stage 5 cross-unit audit findings (zero LLM calls).
 */
export function buildDeterministicRemediationBatch(
  input: BuildDeterministicRemediationBatchInput,
): RemediationBatch {
  const {
    ctx,
    stage,
    kind,
    commitOid,
    treeOid,
    scopeLabel,
    globalRound,
    blockingFindings,
    findingHistory,
  } = input;
  const stageTag = `stage${stage}`;
  const verificationHint = defaultVerificationHint(ctx);
  const batchId = `${stageTag}-batch-${scopeLabel}-r${globalRound}`;

  const effectiveMaxGroups = Math.max(
    1,
    input.maxGroups ?? Math.min(8, Math.max(MAX_WORK_PACKAGES_PER_BATCH, ctx.spec.agents.concurrency)),
  );
  const groups = partitionFindingsDeterministically(blockingFindings, ctx.frozenPlan?.units, {
    maxGroups: effectiveMaxGroups,
    onOverflow: (overflowGroupCount, overflowFindingCount, mergedIntoKey) => {
      ctx.logger.info(
        `Stage ${stage} ${kind} remediation (${scopeLabel}, round ${globalRound}): balanced ${overflowGroupCount} overflow cluster(s) (${overflowFindingCount} finding(s)) into ${mergedIntoKey} (cap ${effectiveMaxGroups})`,
      );
    },
  });

  const packages = groups.map((group, idx) =>
    makeDeterministicPackage(`wp-${idx + 1}`, group, verificationHint, findingHistory),
  );

  ctx.logger.info(
    `Stage ${stage} ${kind} deterministic partitioning (${scopeLabel}, round ${globalRound}): grouped ${blockingFindings.length} blocking finding(s) into ${packages.length} connected-component Work Package(s) [${packages.map((p) => `${p.id}:${p.findingIds.length}`).join(', ')}]`,
  );

  return {
    batchId,
    sourceRound: globalRound,
    preBatchCommit: commitOid,
    preBatchTree: treeOid,
    lastPromotedCommit: commitOid,
    lastPromotedTree: treeOid,
    packages,
    findings: [...blockingFindings],
  };
}

export interface CandidateVerificationResult {
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly operatorOraclePassed?: boolean;
  readonly synthesizedOracleVerified?: boolean;
}

export interface MergeCandidateWithResolutionInput {
  readonly ctx: PipelineContext;
  readonly stage: RemediationStage;
  readonly kind: RemediationKind;
  readonly label: string;
  readonly candidateId: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly baseTree: string;
  readonly mergedCommit: string;
  readonly mergedTree: string;
  readonly candidateTree: string;
  /**
   * Optional verification result already obtained on `baseTree -> candidateTree`.
   * Reused on the fast path (`mergedTree === baseTree`) to avoid redundant runs.
   */
  readonly preVerifiedCheck?: CandidateVerificationResult;
  /** Lazily acquired warm check lease provider (reused across candidates). */
  readonly getCheckLease: () => Promise<WorktreeLease>;
  /** Full verification inside the check lease (manifest Tier 0 guards + build/lint/test/+oracle). */
  readonly verifyInLease: (
    lease: WorktreeLease,
    treeOid: string,
    changedManifestPaths: readonly string[],
    suffix: string,
  ) => Promise<CandidateVerificationResult>;
  readonly lockfileOptions?: SnapshotLockfileOptions;
  readonly assignedFindings?: readonly GateFinding[];
  readonly targetUnitIds?: readonly string[];
  readonly extraContextPaths?: readonly string[];
  readonly diagDir?: string;
  readonly extraReadOnlyDirs?: readonly string[];
  readonly parentSpanId?: string;
  readonly extraContractLines?: readonly string[];
  /** Optional post-snapshot check (e.g. sibling-boundary guard); return error message to reject. */
  readonly validateResolvedPaths?: (changedPaths: readonly string[]) => string | undefined;
  readonly cancelMessage?: string;
  readonly promoteSubject: string;
  /** When false, stage the verified merged tree without advancing `integration` (default: true). */
  readonly promote?: boolean;
  readonly onPromoted?: (
    verify: CandidateVerificationResult,
    promoted: { readonly commitOid: string; readonly treeOid: string },
  ) => void;
}

export type MergeCandidateWithResolutionResult =
  | {
      readonly status: 'merged';
      readonly commitOid: string;
      readonly treeOid: string;
      readonly modifiedFiles: readonly string[];
      readonly resolvedByAgent: boolean;
      readonly initialFailureWasLintOnly: boolean;
      readonly verify: CandidateVerificationResult;
      readonly durationMs: number;
      readonly costUsd: number;
    }
  | {
      readonly status: 'no-edits';
      readonly durationMs: number;
      readonly costUsd: number;
    }
  | {
      readonly status: 'conflicted' | 'regressed';
      readonly conflictedPaths?: readonly string[];
      readonly failedGates?: readonly string[];
      readonly verify?: CandidateVerificationResult;
      readonly error: string;
      readonly durationMs: number;
      readonly costUsd: number;
    };

function isLintOnlyFailure(results: readonly GateResult[]): boolean {
  const failed = results.filter((r) => !r.passed);
  return (
    failed.length > 0
    && failed.every((r) => r.evidence?.['gateKind'] === 'lint' || /-lint$/.test(r.gateName))
  );
}

async function listChangedManifestPaths(
  ctx: PipelineContext,
  fromTree: string,
  toTree: string,
): Promise<string[]> {
  const diffs = await ctx.gitRepo.diffTrees(fromTree, toTree);
  return diffs
    .filter((d) => d.status !== 'D' && isEditableManifestPath(d.path, ctx.languagePack))
    .map((d) => d.path);
}

/**
 * Shared merge-and-reconcile helper used by BOTH Stage 4 parallel waves and
 * Stage 4/5 parallel remediation batches:
 *   1. Fast-path when `mergedTree === baseTree` (no 3-way merge needed).
 *   2. `$0` `git merge-tree` when `mergedTree !== baseTree`, followed by full
 *      in-lease verification before promotion.
 *   3. On `git merge-tree` conflict OR post-merge verification failure, NEVER
 *      silently discards the worker's work — launches a bounded Merge-Resolution
 *      `resolver` agent (up to `MAX_MERGE_RESOLUTION_ATTEMPTS = 2`) with the
 *      candidate diff patch, conflict/gate diagnostics, assigned findings, and
 *      `Upstream Source Context`, verifies inside the lease, and promotes the
 *      reconciled tree preserving BOTH workers' edits.
 */
export async function mergeCandidateWithResolution(
  input: MergeCandidateWithResolutionInput,
): Promise<MergeCandidateWithResolutionResult> {
  const {
    ctx,
    stage,
    kind,
    label,
    candidateId,
    scopeLabel,
    round,
    baseTree,
    mergedCommit,
    mergedTree,
    candidateTree,
    preVerifiedCheck,
    getCheckLease,
    verifyInLease,
    lockfileOptions,
    assignedFindings = [],
    targetUnitIds,
    extraContextPaths,
    diagDir,
    extraReadOnlyDirs = [],
    parentSpanId,
    extraContractLines = [],
    validateResolvedPaths,
    cancelMessage,
    promoteSubject,
    promote = true,
    onPromoted,
  } = input;

  const cancelledError = (detail?: string): Error =>
    new Error(
      cancelMessage
        ?? `Stage ${stage} merge reconciliation (${label}) cancelled${detail ? `: ${detail}` : ''}`,
    );

  if (ctx.signal?.aborted) {
    throw cancelledError();
  }

  const stageTag = `stage${stage}`;
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();

  const promoteVerifiedTree = async (
    resultTreeOid: string,
    verify: CandidateVerificationResult,
    resolvedByAgent: boolean,
    initialFailureWasLintOnly: boolean,
    durationMs: number,
    costUsd: number,
  ): Promise<MergeCandidateWithResolutionResult> => {
    const diffs = await ctx.gitRepo.diffTrees(mergedTree, resultTreeOid);
    const modifiedFiles = diffs.map((d) => d.path);
    if (!promote) {
      return {
        status: 'merged',
        commitOid: mergedCommit,
        treeOid: resultTreeOid,
        modifiedFiles,
        resolvedByAgent,
        initialFailureWasLintOnly,
        verify,
        durationMs,
        costUsd,
      };
    }
    const promoted = await ctx.gitRepo.promote(ctx.ledger, {
      generation,
      planHash: runPlanHash,
      kind: 'repair',
      expectedParentCommit: mergedCommit,
      resultTreeOid,
      authoredDelta: authoredDeltaFromDiffs(diffs),
      subject: promoteSubject,
    });
    onPromoted?.(verify, promoted);
    return {
      status: 'merged',
      commitOid: promoted.commitOid,
      treeOid: promoted.treeOid,
      modifiedFiles,
      resolvedByAgent,
      initialFailureWasLintOnly,
      verify,
      durationMs,
      costUsd,
    };
  };

  let trigger: 'merge-conflict' | 'post-merge-verification-failed' | undefined;
  let conflictedPaths: readonly string[] = [];
  let proposedTree: string | undefined;
  let latestVerify: CandidateVerificationResult | undefined;
  let initialFailureWasLintOnly = false;
  let checkLease: WorktreeLease | undefined;

  if (mergedTree === baseTree) {
    if (candidateTree === mergedTree) {
      return { status: 'no-edits', durationMs: 0, costUsd: 0 };
    }
    if (preVerifiedCheck?.passed) {
      return promoteVerifiedTree(candidateTree, preVerifiedCheck, false, false, 0, 0);
    }
    proposedTree = candidateTree;
    checkLease = await getCheckLease();
    await ctx.gitRepo.materializeTreeToDir(proposedTree, checkLease.path);
    const changedManifests = await listChangedManifestPaths(ctx, mergedTree, proposedTree);
    latestVerify = await verifyInLease(checkLease, proposedTree, changedManifests, '');
    if (ctx.signal?.aborted) {
      throw cancelledError();
    }
    if (latestVerify.passed) {
      return promoteVerifiedTree(proposedTree, latestVerify, false, false, 0, 0);
    }
    trigger = 'post-merge-verification-failed';
    initialFailureWasLintOnly = isLintOnlyFailure(latestVerify.results);
  } else {
    const mergeRes = await ctx.gitRepo.mergeTrees(baseTree, mergedTree, candidateTree);
    if (mergeRes.clean && mergeRes.treeOid) {
      if (mergeRes.treeOid === mergedTree) {
        return { status: 'no-edits', durationMs: 0, costUsd: 0 };
      }
      proposedTree = mergeRes.treeOid;
      checkLease = await getCheckLease();
      await ctx.gitRepo.materializeTreeToDir(proposedTree, checkLease.path);
      const changedManifests = await listChangedManifestPaths(ctx, mergedTree, proposedTree);
      latestVerify = await verifyInLease(checkLease, proposedTree, changedManifests, '');
      if (ctx.signal?.aborted) {
        throw cancelledError();
      }
      if (latestVerify.passed) {
        return promoteVerifiedTree(proposedTree, latestVerify, false, false, 0, 0);
      }
      trigger = 'post-merge-verification-failed';
      initialFailureWasLintOnly = isLintOnlyFailure(latestVerify.results);
    } else {
      trigger = 'merge-conflict';
      conflictedPaths = mergeRes.conflictedPaths;
      checkLease = await getCheckLease();
      await ctx.gitRepo.materializeTreeToDir(mergedTree, checkLease.path);
    }
  }

  // Merge conflict or post-merge verification failure -> launch bounded
  // Merge-Resolution `resolver` agent instead of silently discarding work!
  const candidateDiffFull = await ctx.gitRepo
    .diffTreesPatch(baseTree, candidateTree, undefined, MAX_FULL_MERGE_PATCH_CHARS)
    .catch(() => '');
  const diffExceedsInline = candidateDiffFull.length > MAX_INLINE_MERGE_PATCH_CHARS;
  const inlinePatch = diffExceedsInline
    ? `${candidateDiffFull.slice(0, MAX_INLINE_MERGE_PATCH_CHARS)}\n... [truncated ${candidateDiffFull.length - MAX_INLINE_MERGE_PATCH_CHARS} chars; see full patch file]`
    : candidateDiffFull;

  let ephemeralPatchDir: string | undefined;
  let fullPatchFilePath: string | undefined;
  if (diffExceedsInline && candidateDiffFull.length > 0) {
    const targetDir =
      diagDir ?? join(ctx.stateDir, 'merge-diagnostics', `${stageTag}-${randomUUID().slice(0, 8)}`);
    if (!diagDir) {
      ephemeralPatchDir = targetDir;
    }
    await ensureDir(targetDir);
    const safeId = candidateId.replace(/[^A-Za-z0-9._-]+/g, '_');
    fullPatchFilePath = join(targetDir, `candidate-${safeId}-r${round}.patch`);
    await writeFile(fullPatchFilePath, candidateDiffFull, 'utf-8');
  }

  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
  const candidateAuthoredPaths = (await ctx.gitRepo.diffTrees(baseTree, candidateTree)).map(
    (d) => d.path,
  );
  const sourceContextSection = buildRemediationSourceContext(ctx, kind, {
    targetUnitIds,
    findings: assignedFindings,
    extraPaths: [...(extraContextPaths ?? []), ...candidateAuthoredPaths],
  });
  const mergeSpanKind = stage === 4 ? 'stage4-merge-resolve' : 'stage5-merge-resolve';

  let totalDurationMs = 0;
  let totalCostUsd = 0;
  let lastError =
    trigger === 'merge-conflict'
      ? `3-way merge conflict${conflictedPaths.length > 0 ? `: ${conflictedPaths.slice(0, 4).join(', ')}` : ''}`
      : `Post-merge verification failed (${(latestVerify?.results ?? []).filter((r) => !r.passed).map((r) => r.gateName).join(', ') || 'unknown'})`;

  ctx.logger.warn(
    `Stage ${stage} (${scopeLabel}, round ${round}) candidate "${label}" hit ${trigger === 'merge-conflict' ? `3-way merge conflict (${conflictedPaths.join(', ') || 'unknown paths'})` : `post-merge verification failure [${(latestVerify?.results ?? []).filter((r) => !r.passed).map((r) => r.gateName).join(', ')}]`}; launching bounded merge-resolution agent (up to ${MAX_MERGE_RESOLUTION_ATTEMPTS} attempt(s))`,
  );

  const accumulatedMergeVerifyFindings: GateFinding[] = [];
  try {
    for (
      let mergeAttempt = 1;
      mergeAttempt <= MAX_MERGE_RESOLUTION_ATTEMPTS && !ctx.signal?.aborted;
      mergeAttempt++
    ) {
      if (latestVerify) {
        accumulatedMergeVerifyFindings.push(
          ...latestVerify.results.filter((r) => !r.passed).flatMap((r) => r.findings),
        );
      }
      const failedGatesNow = (latestVerify?.results ?? [])
        .filter((r) => !r.passed)
        .map((r) => r.gateName);
      const gateDiagnostics = latestVerify
        ? formatFullStage4Diagnostics(latestVerify.results, MAX_GATE_ERROR_CHARS)
        : '';
      const gatePack = latestVerify ? buildDiagnosticPack(latestVerify.results) : undefined;

      const reasonSummary =
        trigger === 'merge-conflict' && mergeAttempt === 1
          ? `3-way git merge-tree conflicted on path(s): ${conflictedPaths.join(', ') || '(see candidate diff)'}. The worktree currently holds the clean already-landed \`mergedTree\` with zero conflict markers.`
          : `Post-merge verification failed on gate(s): ${failedGatesNow.join(', ') || 'unknown'}. The worktree currently holds the merged candidate code.`;

      const contractLines = [
        `You are executing in **Stage ${stage} Merge-Resolution Mode** (attempt ${mergeAttempt}/${MAX_MERGE_RESOLUTION_ATTEMPTS}) for candidate \`${label}\` (\`${candidateId}\`).`,
        '**CRITICAL CONTRACT — PRESERVE ALREADY-LANDED CHANGES**: The current worktree contains already-verified changes from earlier parallel workers in `mergedTree`. You MUST **preserve ALL already-landed changes** while integrating this worker\'s verified fix from the Candidate Diff below.',
        `Reason reconciliation is required: ${reasonSummary}`,
        '**NEVER revert earlier sibling fixes, NEVER weaken assertions, and NEVER emit `apiChangeRequest`.**',
        ...(fullPatchFilePath
          ? [`Full untruncated candidate patch is available read-only at: \`${fullPatchFilePath}\``]
          : []),
        ...extraContractLines,
        `Verify all workspace gates (${kind === 'audit' && promote ? 'build, lint, test, and oracle' : 'build, lint, and test'}) pass cleanly before finishing.`,
      ];

      const extraSections: Record<string, string> = {
        [`Stage ${stage} Merge-Resolution Mode`]: contractLines.join('\n'),
      };
      if (inlinePatch.trim().length > 0) {
        extraSections['Verified Candidate Diff Patch (Integrate onto Current Worktree)'] =
          `\`\`\`diff\n${inlinePatch.trimEnd()}\n\`\`\``;
      }
      if (assignedFindings.length > 0) {
        extraSections['Assigned Findings for This Candidate'] = assignedFindings
          .map(formatRawFindingBlock)
          .join('\n');
      }
      if (sourceContextSection) {
        extraSections['Upstream Source Context'] = sourceContextSection;
      }

      const diagFindings =
        gatePack && gatePack.findings.length > 0
          ? gatePack.findings.map((f) => ({
              id: f.id,
              severity: f.severity,
              category: f.category,
              message: f.message,
              ...(f.filePath ? { filePath: f.filePath } : {}),
              ...(f.line !== undefined ? { line: f.line } : {}),
              ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
            }))
          : assignedFindings;

      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { extraSections },
        diagnosticPack: {
          attempt: mergeAttempt,
          reason:
            trigger === 'merge-conflict' && mergeAttempt === 1
              ? `Stage ${stage} merge conflict integrating candidate "${label}" (${conflictedPaths.join(', ') || 'shared files'})`
              : `Stage ${stage} post-merge verification failure integrating candidate "${label}" (${failedGatesNow.join(', ') || 'verification failed'})`,
          commandOutput:
            gateDiagnostics
            || gatePack?.commandOutput
            || gatePack?.summary
            || (conflictedPaths.length > 0
              ? `Conflicted paths during 3-way merge: ${conflictedPaths.join(', ')}`
              : '3-way merge conflict'),
          findings: diagFindings,
        },
      });

      const resolved = await runWithSpan(
        ctx,
        {
          stage,
          kind: mergeSpanKind,
          ...(parentSpanId ? { parentSpanId } : {}),
          label: `Stage ${stage} merge-resolve ${label} (${mergeAttempt}/${MAX_MERGE_RESOLUTION_ATTEMPTS})`,
          meta: {
            round,
            attempt: mergeAttempt,
            scopeLabel,
            candidateId,
            label,
            trigger,
            ...(conflictedPaths.length > 0 ? { conflictedPaths: [...conflictedPaths] } : {}),
          },
        },
        async () => {
          ctx.progress.notify();
          return ctx.launcher.launch({
            role: 'resolver',
            stage: stageTag,
            generation,
            taskId: `${stageTag}-merge-resolve-${candidateId}-r${round}-a${mergeAttempt}`,
            prompt,
            cwd: checkLease!.path,
            writableDirs: [checkLease!.path, ...(checkLease!.cacheDir ? [checkLease!.cacheDir] : [])],
            readOnlyDirs: [
              ctx.spec.source.path,
              ...extraReadOnlyDirs,
              ...(diagDir ? [diagDir] : []),
              ...(ephemeralPatchDir ? [ephemeralPatchDir] : []),
            ],
            attempt: mergeAttempt,
            retryKind: 'localized-fix',
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
            extraEnv: checkLease!.env,
          });
        },
      );

      totalDurationMs += resolved.invocation.durationMs;
      totalCostUsd += resolved.invocation.costUsd;

      if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw cancelledError(resolved.error);
      }
      const canPreservePartial =
        !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
      if (!resolved.ok && !canPreservePartial) {
        lastError = `Merge-resolution agent failed: ${resolved.error}`;
        ctx.logger.warn(
          `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${MAX_MERGE_RESOLUTION_ATTEMPTS}) failed: ${resolved.error}`,
        );
        continue;
      }

      const mergeLockfileOptions: SnapshotLockfileOptions = {
        ...(lockfileOptions?.expectedPaths ? { expectedPaths: lockfileOptions.expectedPaths } : {}),
        findings: [
          ...(lockfileOptions?.findings ?? []),
          ...accumulatedMergeVerifyFindings,
        ],
      };
      const snap = await snapshotWithManifestAwareLockfiles(
        ctx,
        mergedTree,
        checkLease!.path,
        mergeLockfileOptions,
      );
      if (snap.treeOid === mergedTree) {
        lastError = 'Merge-resolution agent produced zero promotable edits relative to mergedTree';
        ctx.logger.warn(
          `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${MAX_MERGE_RESOLUTION_ATTEMPTS}) made zero edits; aborting reconciliation without corrupting integration`,
        );
        break;
      }

      if (validateResolvedPaths) {
        const deltaPaths = (await ctx.gitRepo.diffTrees(mergedTree, snap.treeOid)).map(
          (d) => d.path,
        );
        const violation = validateResolvedPaths(deltaPaths);
        if (violation) {
          lastError = violation;
          ctx.logger.warn(
            `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${MAX_MERGE_RESOLUTION_ATTEMPTS}) rejected: ${violation}`,
          );
          break;
        }
      }

      const recheck = await verifyInLease(
        checkLease!,
        snap.treeOid,
        snap.changedManifestPaths,
        `-merge-resolve-a${mergeAttempt}`,
      );
      if (ctx.signal?.aborted) {
        throw cancelledError();
      }

      latestVerify = recheck;
      if (recheck.passed) {
        ctx.logger.info(
          `Stage ${stage} merge-resolution (${label}) succeeded on attempt ${mergeAttempt}/${MAX_MERGE_RESOLUTION_ATTEMPTS}; promoting reconciled tree`,
        );
        return promoteVerifiedTree(
          snap.treeOid,
          recheck,
          true,
          initialFailureWasLintOnly,
          totalDurationMs,
          totalCostUsd,
        );
      }

      const failedNames = recheck.results
        .filter((r) => !r.passed)
        .map((r) => r.gateName)
        .join(', ');
      lastError = `Post-reconciliation verification failed [${failedNames || 'unknown'}]`;
      ctx.logger.warn(
        `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${MAX_MERGE_RESOLUTION_ATTEMPTS}) still failed verification [${failedNames}]`,
      );
    }

    const failedGates = (latestVerify?.results ?? [])
      .filter((r) => !r.passed)
      .map((r) => r.gateName);

    return {
      status: trigger === 'merge-conflict' ? 'conflicted' : 'regressed',
      ...(conflictedPaths.length > 0 ? { conflictedPaths } : {}),
      ...(failedGates.length > 0 ? { failedGates } : {}),
      ...(latestVerify ? { verify: latestVerify } : {}),
      error: lastError,
      durationMs: totalDurationMs,
      costUsd: totalCostUsd,
    };
  } finally {
    if (ephemeralPatchDir) {
      await rm(ephemeralPatchDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export interface ExecuteRemediationBatchInput {
  readonly ctx: PipelineContext;
  readonly stage: RemediationStage;
  readonly kind: RemediationKind;
  readonly scopeLabel: string;
  readonly globalRound: number;
  readonly roundLabel?: string;
  readonly batch: RemediationBatch;
  readonly blockingFindingsById: ReadonlyMap<string, GateFinding>;
  readonly findingHistory: Record<string, RemediationFindingAttempt[]>;
  readonly cacheKey: string;
  readonly onPersist?: (batch: RemediationBatch) => void;
  readonly pendingOwnershipHandoffSection?: string;
  readonly forceSerial?: boolean;
  readonly roundDiagDir?: string;
  readonly diagLogPath?: string;
  readonly failureSummaryPath?: string;
  readonly failureManifestPath?: string;
  readonly oracleCommandOutput?: string;
  readonly parentSpanId?: string;
}

export interface ExecuteRemediationBatchResult {
  readonly batch: RemediationBatch;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly promotedCount: number;
  readonly failedCount: number;
  readonly resolverFeedback: readonly Stage5ResolverFeedback[];
  readonly verifiedOracleStatus?: {
    readonly operatorOraclePassed: boolean;
    readonly synthesizedOracleVerified: boolean;
  };
}

type WorkPackageWorkerOutcome =
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'candidate';
      readonly candidateTreeOid: string;
      readonly verifyCheck: CandidateVerificationResult;
      readonly summary: string;
      readonly notes?: string;
      readonly unresolvedFindingIds: readonly string[];
    }
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'no-edits';
      readonly reason: string;
      readonly summary: string;
      readonly notes?: string;
      readonly unresolvedFindingIds: readonly string[];
    }
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'gate-failed';
      readonly reason: string;
      readonly summary: string;
      readonly attemptedFiles: readonly string[];
    }
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'agent-failed';
      readonly reason: string;
    };

/**
 * Execute all `pending` Work Packages in `batch`:
 *   - Concurrently in isolated warm CoW worktrees via Cadre `map` when `>= 2`
 *     pending groups exist and `spec.agents.concurrency >= 2`, followed by
 *     serialized merge-and-promote via `mergeCandidateWithResolution` (never
 *     silently discarding valid work on merge conflict or post-merge regression).
 *   - Sequentially when only 1 pending group exists or `concurrency === 1`.
 *
 * - Stage 4 (`kind: 'oracle'`): verifies Tier 0 manifest policy checks + warm
 *   deterministic gates (`build`, `lint`, `test`) before promoting.
 * - Stage 5 (`kind: 'audit'`):
 *   - Parallel waves (`concurrency >= 2`, `>= 2` pending groups): workers and
 *     staged 3-way merges verify Tier 0 policy guards + `build`, `lint`, `test`,
 *     then run a single uncontended full verification (`build`, `lint`, `test`,
 *     `oracle`) once at wave end (with bounded post-wave repair retries) before
 *     promoting to `integration`.
 *   - Sequential mode (`concurrency === 1` or single pending group): verifies
 *     full warm verification (`runVerificationInLease`) per WP before promoting.
 *
 * Captures lightweight resolver bailout rationale from `unresolvedFindingIds`
 * so Stage 5 can forward it to the next regular audit sweep.
 */
export async function executeRemediationBatch(
  input: ExecuteRemediationBatchInput,
): Promise<ExecuteRemediationBatchResult> {
  const {
    ctx,
    stage,
    kind,
    scopeLabel,
    globalRound,
    roundLabel,
    blockingFindingsById,
    findingHistory,
    cacheKey,
    onPersist,
    pendingOwnershipHandoffSection,
    roundDiagDir,
    diagLogPath,
    failureSummaryPath,
    failureManifestPath,
    oracleCommandOutput,
    parentSpanId,
  } = input;

  const stageTag = `stage${stage}`;
  const resolverSpanKind = stage === 4 ? 'stage4-resolver' : 'stage5-resolver';
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
  const mutablePackages: RemediationPackage[] = [...input.batch.packages];
  const collectedResolverFeedback: Stage5ResolverFeedback[] = [];

  let activeCommit = input.batch.lastPromotedCommit;
  let activeTree = input.batch.lastPromotedTree;
  let promotedCount = 0;
  let failedCount = 0;
  let verifiedOracleStatus:
    | { readonly operatorOraclePassed: boolean; readonly synthesizedOracleVerified: boolean }
    | undefined;

  const snapshotBatch = (): RemediationBatch => ({
    ...input.batch,
    lastPromotedCommit: activeCommit,
    lastPromotedTree: activeTree,
    packages: mutablePackages,
  });

  const persistProgress = (): void => {
    onPersist?.(snapshotBatch());
  };

  const recordAttemptHistory = (
    pkg: RemediationPackage,
    outcome: RemediationFindingAttemptOutcome,
    summary: string,
    modifiedFiles: readonly string[],
    failureReason?: string,
  ): void => {
    const entry: RemediationFindingAttempt = {
      round: globalRound,
      workPackageId: pkg.id,
      outcome,
      summary,
      modifiedFiles: [...modifiedFiles],
      ...(failureReason ? { failureReason } : {}),
    };
    for (const key of pkg.findingIds) {
      const prev = findingHistory[key] ?? [];
      findingHistory[key] = [...prev, entry].slice(-MAX_FINDING_HISTORY_ENTRIES);
    }
  };

  const captureResolverBailoutFeedback = (
    pkg: RemediationPackage,
    unresolvedFindingIds: readonly string[],
    summary: string,
    notes?: string,
  ): void => {
    if (kind !== 'audit' || unresolvedFindingIds.length === 0) return;
    const eligibleIds = new Set<string>(pkg.findingIds);
    const matched = [
      ...new Set(
        unresolvedFindingIds
          .map((id) => id.trim())
          .filter((id) => id.length > 0 && eligibleIds.has(id)),
      ),
    ];
    if (matched.length === 0) return;
    const rationale = [summary.trim(), notes?.trim()].filter(Boolean).join(' — ');
    if (!rationale) return;
    collectedResolverFeedback.push({
      findingIds: matched,
      summary: rationale,
      round: globalRound,
    });
  };

  const pendingIndices = mutablePackages
    .map((pkg, idx) => (pkg.status === 'pending' ? idx : -1))
    .filter((idx) => idx >= 0);

  const workerConcurrency = Math.min(
    ctx.spec.agents.concurrency,
    stage === 4 ? ctx.spec.verification.stage4ParallelWidth : pendingIndices.length,
    pendingIndices.length,
  );
  const runInParallel = !input.forceSerial && workerConcurrency >= 2;
  // Parallel Stage 5 waves run deterministic gates (build/lint/test) in workers
  // and during staged merges, then run a single uncontended oracle once at wave
  // end before promoting so parallel workers never oversubscribe CPU on oracle runs.
  const deferOracleToWaveEnd = kind === 'audit' && runInParallel;

  const verifyTreeInLease = async (
    lease: WorktreeLease,
    treeOid: string,
    changedManifestPaths: readonly string[],
    pkgId: string,
    suffix: string,
  ): Promise<CandidateVerificationResult> => {
    if (kind === 'audit' && !deferOracleToWaveEnd) {
      return runVerificationInLease(ctx, lease, treeOid, scopeLabel, {
        stage,
        warmCache: true,
        changedManifestPaths,
        recordInLedger: false,
        promoteCacheSeed: true,
      });
    }
    return runWarmDeterministicGates(
      ctx,
      lease,
      treeOid,
      `${stageTag}-wp-r${globalRound}-${pkgId}${suffix}`,
      changedManifestPaths,
    );
  };

  const totalPackages = mutablePackages.length;

  const runWorkerForPackage = async (
    wpIdx: number,
    baseCommit: string,
    baseTree: string,
  ): Promise<WorkPackageWorkerOutcome> => {
    const pkg = mutablePackages[wpIdx]!;
    const taskId = `${stageTag}-wp-${pkg.id}-r${globalRound}`;
    if (ctx.signal?.aborted) {
      throw new Error(
        `Stage ${stage} remediation batch (${scopeLabel}) cancelled before ${pkg.id}`,
      );
    }

    return runWithSpan(
      ctx,
      {
        stage,
        kind: resolverSpanKind,
        taskId,
        ...(parentSpanId ? { parentSpanId } : {}),
        label: `Stage ${stage} WP ${wpIdx + 1}/${totalPackages}: ${pkg.title}`,
        meta: {
          round: globalRound,
          attempt: globalRound,
          scopeLabel,
          kind,
          workPackageId: pkg.id,
          workPackageIndex: wpIdx,
          totalWorkPackages: totalPackages,
          title: pkg.title,
          findingIds: [...pkg.findingIds],
        },
      },
      async (): Promise<WorkPackageWorkerOutcome> => {
        const lease = await ctx.worktreePool.acquire(baseCommit, {
          leaseId: `${stageTag}-wp-${scopeLabel}-r${globalRound}-${pkg.id}-${randomUUID().slice(0, 6)}`,
          ...(ctx.languagePack.cacheSeed
            ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey }
            : {}),
        });

        try {
          const assignedFindings = pkg.findingIds
            .map((id) => blockingFindingsById.get(id))
            .filter((f): f is GateFinding => f !== undefined);
          const missingIds = pkg.findingIds.filter((id) => !blockingFindingsById.has(id));
          const historySection = formatFindingHistorySection(pkg.findingIds, findingHistory);
          const sourceContextSection = buildRemediationSourceContext(ctx, kind, {
            targetUnitIds: pkg.targetUnits,
            findings: assignedFindings,
            extraPaths: pkg.affectedPaths,
          });
          const sourceRefSnippetsSection = await resolveSourceRefSnippetsSection(ctx, assignedFindings);

          const wpLines = [
            `**Work Package**: \`${pkg.id}\` — ${pkg.title}`,
            ...(pkg.targetUnits.length > 0
              ? [`**Target Units**: ${pkg.targetUnits.map((u) => `\`${u}\``).join(', ')}`]
              : []),
            ...(pkg.affectedPaths.length > 0
              ? [`**Affected Paths**: ${pkg.affectedPaths.map((p) => `\`${p}\``).join(', ')}`]
              : []),
            '',
            '#### Architectural Design Brief',
            pkg.designBrief,
            '',
            '#### Anti-Patterns to Avoid',
            ...pkg.antiPatterns.map((ap) => `- ${ap}`),
            '',
            '#### Verification Hint',
            pkg.verificationHint,
          ];

          const rawFindingLines = [
            ...assignedFindings.map(formatRawFindingBlock),
            ...missingIds.map((id) => `- \`${id}\``),
          ];

          const extraSections: Record<string, string> = {
            [`Stage ${stage} Full-Workspace Architectural Remediation`]: [
              'You are executing in **Full-Workspace Mode** with write access to ALL compilation units and workspace manifests.',
              '**Cross-unit refactoring of internal traits, locking/ownership seams, and shared helpers is explicitly authorized.**',
              '**NEVER emit `apiChangeRequest`** — edit upstream and downstream units directly so the root cause is fixed cleanly across the shared seam.',
              'Do NOT bolt on per-callsite band-aid caches, snapshots, stubs, test-specific special cases, or suppressions when refactoring the shared internal seam solves the defect class cleanly.',
              ...(kind === 'audit'
                ? [
                    'If an assigned audit finding is already fixed, factually false, out of scope, or contradicts active policy, do NOT apply a harmful workaround — leave it unedited (or fix other assigned findings), list its ID in `unresolvedFindingIds`, and explain your concrete rationale in `summary` / `notes` so the auditor re-evaluates it on the next sweep.',
                  ]
                : []),
              'Ensure workspace build, lint, and tests pass cleanly before finishing.',
            ].join('\n'),
            [`Assigned Work Package (${pkg.id})`]: wpLines.join('\n'),
            [kind === 'oracle' ? 'Assigned Oracle Failure Items' : 'Assigned Raw Audit Findings']:
              rawFindingLines.join('\n'),
          };
          if (sourceContextSection) {
            extraSections['Upstream Source Context'] = sourceContextSection;
          }
          if (sourceRefSnippetsSection) {
            extraSections['Upstream Source Reference Snippets'] = sourceRefSnippetsSection;
          }
          if (kind === 'oracle' && diagLogPath && failureSummaryPath && failureManifestPath) {
            extraSections['Full Untruncated Verification Log & Failure Map'] = [
              `- Grouped failure summary: \`${failureSummaryPath}\` (structured JSON: \`${failureManifestPath}\`)`,
              `- Full untruncated verification/oracle log: \`${diagLogPath}\``,
            ].join('\n');
          }
          if (pendingOwnershipHandoffSection) {
            extraSections['Ownership-Blocked Findings From Prior Parallel Wave'] =
              pendingOwnershipHandoffSection;
          }
          if (historySection) {
            extraSections['Prior Remediation Attempt History'] = historySection;
          }

          const prompt = await ctx.promptAssembler.assemble({
            role: 'resolver',
            ...(workspaceUnit ? { unit: workspaceUnit } : {}),
            taskContext: { extraSections },
            diagnosticPack: {
              attempt: globalRound,
              reason: `Stage ${stage} ${kind} remediation Work Package ${pkg.id}: ${pkg.title}${roundLabel ? ` (${roundLabel})` : ''}`,
              ...(kind === 'oracle' && oracleCommandOutput
                ? { commandOutput: oracleCommandOutput }
                : {}),
              findings: assignedFindings,
            },
          });

          ctx.progress.notify();
          const resolved = await ctx.launcher.launch({
            role: 'resolver',
            stage: stageTag,
            generation,
            taskId,
            prompt,
            cwd: lease.path,
            writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
            readOnlyDirs: [
              ctx.spec.source.path,
              ...(roundDiagDir ? [roundDiagDir] : []),
            ],
            attempt: globalRound,
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
            extraEnv: lease.env,
          });

          if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
            throw new Error(`Stage ${stage} remediation WP ${pkg.id} cancelled: ${resolved.error}`);
          }
          const canPreservePartial =
            !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
          if (!resolved.ok && !canPreservePartial) {
            return {
              wpIdx,
              pkg,
              assignedFindings,
              status: 'agent-failed',
              reason: resolved.error,
            };
          }

          const initialOutput = resolved.ok ? resolved.output : resolved.output!;
          let resolverSummary = initialOutput.summary;
          let resolverNotes = initialOutput.notes;
          let resolverUnresolved = [...initialOutput.unresolvedFindingIds];
          const lockfileOpts: SnapshotLockfileOptions = {
            expectedPaths: pkg.affectedPaths,
            findings: assignedFindings,
          };
          let snap = await snapshotWithManifestAwareLockfiles(ctx, baseTree, lease.path, lockfileOpts);

          const makeNoEdit = (
            baseNoEditReason: string,
            revertedLockfiles: readonly string[],
          ): WorkPackageWorkerOutcome => ({
            wpIdx,
            pkg,
            assignedFindings,
            status: 'no-edits',
            reason:
              revertedLockfiles.length > 0
                ? `Only auto-generated lockfile(s) [${revertedLockfiles.join(', ')}] changed and were reverted because no manifest or lockfile finding targeted them`
                : baseNoEditReason,
            summary: resolverSummary,
            ...(resolverNotes ? { notes: resolverNotes } : {}),
            unresolvedFindingIds: resolverUnresolved,
          });

          if (snap.treeOid === baseTree) {
            return makeNoEdit('Resolver produced zero file edits', snap.revertedLockfiles);
          }

          let verifyCheck = await verifyTreeInLease(
            lease,
            snap.treeOid,
            snap.changedManifestPaths,
            pkg.id,
            '',
          );
          if (ctx.signal?.aborted) {
            throw new Error(`Stage ${stage} remediation WP ${pkg.id} cancelled during gate verification`);
          }

          const retryVerifyFindings: GateFinding[] = [];
          for (
            let retryIdx = 0;
            !verifyCheck.passed && retryIdx < MAX_WP_GATE_RETRIES;
            retryIdx++
          ) {
            retryVerifyFindings.push(
              ...verifyCheck.results.filter((r) => !r.passed).flatMap((r) => r.findings),
            );
            const failedNames = verifyCheck.results
              .filter((r) => !r.passed)
              .map((r) => r.gateName)
              .join(', ');
            ctx.logger.warn(
              `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) failed verification gate(s) [${failedNames}]; running in-lease repair retry ${retryIdx + 1}/${MAX_WP_GATE_RETRIES}`,
            );
            const gateErrorOutput = formatFullStage4Diagnostics(
              verifyCheck.results,
              MAX_GATE_ERROR_CHARS,
            );
            const gatePack = buildDiagnosticPack(verifyCheck.results);

            const retryExtraSections: Record<string, string> = {
              [`Stage ${stage} Work Package Gate Repair Retry`]: [
                `Your edits for Work Package \`${pkg.id}\` (**${pkg.title}**) failed verification gate(s): ${failedNames || 'unknown'} (retry ${retryIdx + 1}/${MAX_WP_GATE_RETRIES}).`,
                `Fix the policy, build, lint, test${kind === 'audit' && !deferOracleToWaveEnd ? ', or oracle' : ''} errors in-place **while preserving the full architectural remediation described below** — never revert the audit/oracle fix or weaken assertions just to make verification green.`,
                '**Do NOT emit `apiChangeRequest`.**',
              ].join('\n'),
              [`Assigned Work Package (${pkg.id})`]: wpLines.join('\n'),
              [kind === 'oracle' ? 'Assigned Oracle Failure Items' : 'Assigned Raw Audit Findings']:
                rawFindingLines.join('\n'),
            };
            if (sourceContextSection) {
              retryExtraSections['Upstream Source Context'] = sourceContextSection;
            }
            if (sourceRefSnippetsSection) {
              retryExtraSections['Upstream Source Reference Snippets'] = sourceRefSnippetsSection;
            }

            const retryPrompt = await ctx.promptAssembler.assemble({
              role: 'resolver',
              ...(workspaceUnit ? { unit: workspaceUnit } : {}),
              taskContext: { extraSections: retryExtraSections },
              diagnosticPack: {
                attempt: retryIdx + 1,
                reason: `Stage ${stage} WP ${pkg.id} verification failure (${failedNames})`,
                commandOutput: gateErrorOutput || gatePack.summary,
                findings: gatePack.findings.map((f) => ({
                  id: f.id,
                  severity: f.severity,
                  category: f.category,
                  message: f.message,
                  ...(f.filePath ? { filePath: f.filePath } : {}),
                  ...(f.line !== undefined ? { line: f.line } : {}),
                  ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
                })),
              },
            });

            const repaired = await ctx.launcher.launch({
              role: 'resolver',
              stage: stageTag,
              generation,
              taskId: `${stageTag}-wp-${pkg.id}-r${globalRound}-retry${retryIdx + 1}`,
              prompt: retryPrompt,
              cwd: lease.path,
              writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
              readOnlyDirs: [
                ctx.spec.source.path,
                ...(roundDiagDir ? [roundDiagDir] : []),
              ],
              attempt: retryIdx + 1,
              retryKind: 'localized-fix',
              mcpServers: ctx.getMcpServers(),
              signal: ctx.signal,
              extraEnv: lease.env,
            });
            if (!repaired.ok && (repaired.errorKind === 'cancelled' || ctx.signal?.aborted)) {
              throw new Error(`Stage ${stage} remediation WP ${pkg.id} retry cancelled: ${repaired.error}`);
            }
            if (repaired.ok || (repaired.errorKind === 'semantic' && repaired.output)) {
              const repairOut = repaired.ok ? repaired.output : repaired.output!;
              resolverSummary = repairOut.summary;
              resolverNotes = repairOut.notes;
              resolverUnresolved = [...repairOut.unresolvedFindingIds];
              snap = await snapshotWithManifestAwareLockfiles(ctx, baseTree, lease.path, {
                ...lockfileOpts,
                findings: [...assignedFindings, ...retryVerifyFindings],
              });
              if (snap.treeOid === baseTree) break;
              verifyCheck = await verifyTreeInLease(
                lease,
                snap.treeOid,
                snap.changedManifestPaths,
                pkg.id,
                `-retry${retryIdx + 1}`,
              );
              if (ctx.signal?.aborted) {
                throw new Error(`Stage ${stage} remediation WP ${pkg.id} cancelled during retry gate verification`);
              }
            }
          }

          const candidateTree = snap.treeOid;
          if (candidateTree === baseTree) {
            return makeNoEdit('Resolver reverted all edits during gate repair retry', snap.revertedLockfiles);
          }

          if (!verifyCheck.passed) {
            const failedNames = verifyCheck.results
              .filter((r) => !r.passed)
              .map((r) => r.gateName)
              .join(', ');
            const gatePack = buildDiagnosticPack(verifyCheck.results);
            const reason = `Failed verification gate(s) [${failedNames}]: ${gatePack.summary}`;
            const attemptedFiles = (await ctx.gitRepo.diffTrees(baseTree, candidateTree)).map(
              (d) => d.path,
            );
            return {
              wpIdx,
              pkg,
              assignedFindings,
              status: 'gate-failed',
              reason,
              summary: resolverSummary,
              attemptedFiles,
            };
          }

          if (lease.cacheDir && ctx.languagePack.cacheSeed) {
            await ctx.worktreePool
              .promoteSeed(lease.cacheDir, cacheKey, ctx.languagePack.cacheSeed)
              .catch(() => undefined);
          }

          return {
            wpIdx,
            pkg,
            assignedFindings,
            status: 'candidate',
            candidateTreeOid: candidateTree,
            verifyCheck,
            summary: resolverSummary,
            ...(resolverNotes ? { notes: resolverNotes } : {}),
            unresolvedFindingIds: resolverUnresolved,
          };
        } finally {
          await lease.release();
          await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
        }
      },
    );
  };

  const recordNonCandidateOutcome = (outcome: Exclude<WorkPackageWorkerOutcome, { status: 'candidate' }>): void => {
    const { wpIdx, pkg } = outcome;
    if (outcome.status === 'agent-failed') {
      mutablePackages[wpIdx] = { ...pkg, status: 'failed', failureReason: outcome.reason };
      failedCount += 1;
      recordAttemptHistory(pkg, 'agent-failed', outcome.reason, [], outcome.reason);
      persistProgress();
      ctx.logger.warn(
        `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) agent failed: ${outcome.reason}`,
      );
      return;
    }
    if (outcome.status === 'no-edits') {
      captureResolverBailoutFeedback(pkg, outcome.unresolvedFindingIds, outcome.summary, outcome.notes);
      mutablePackages[wpIdx] = { ...pkg, status: 'failed', failureReason: outcome.reason };
      failedCount += 1;
      recordAttemptHistory(pkg, 'no-edits', outcome.summary || outcome.reason, [], outcome.reason);
      persistProgress();
      ctx.logger.warn(
        `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) produced no promotable edits (${outcome.reason}); continuing remaining items`,
      );
      return;
    }
    mutablePackages[wpIdx] = {
      ...pkg,
      status: 'failed',
      modifiedFiles: [...outcome.attemptedFiles],
      failureReason: outcome.reason,
    };
    failedCount += 1;
    recordAttemptHistory(pkg, 'gate-failed', outcome.summary, outcome.attemptedFiles, outcome.reason);
    persistProgress();
    ctx.logger.warn(
      `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) discarded without promotion: ${outcome.reason}`,
    );
  };

  if (runInParallel) {
    const batchBaseCommit = activeCommit;
    const batchBaseTree = activeTree;
    ctx.logger.info(
      `Stage ${stage} ${kind} remediation batch ${input.batch.batchId}: executing ${pendingIndices.length} connected-component group(s) concurrently in isolated warm CoW worktrees (concurrency=${workerConcurrency})`,
    );

    const parallelFlow = defineFlow<PipelineContext>(
      `${stageTag}-remediation-parallel-${input.batch.batchId}`,
      [
        map<PipelineContext, unknown, WorkPackageWorkerOutcome>({
          id: 'remediation-parallel-workers',
          items: pendingIndices,
          concurrency: workerConcurrency,
          do: async (_execCtx, idx) =>
            runWorkerForPackage(idx as number, batchBaseCommit, batchBaseTree),
        }),
      ],
      `Stage ${stage} parallel CoW remediation workers`,
    );

    const flowRes = await runCadreFlowUnwrapped(parallelFlow, ctx, {
      concurrentNodes: true,
      concurrency: workerConcurrency,
      cancelMessage: `Stage ${stage} remediation batch (${scopeLabel}) cancelled`,
    });

    const workerOutcomes = (
      (flowRes.outputs['remediation-parallel-workers'] as WorkPackageWorkerOutcome[] | undefined) ?? []
    ).sort((a, b) => a.wpIdx - b.wpIdx);

    let checkLease: WorktreeLease | undefined;
    let lastCheckLeaseBuildPassed = false;
    const getCheckLease = async (): Promise<WorktreeLease> => {
      if (!checkLease) {
        checkLease = await ctx.worktreePool.acquire(batchBaseCommit, {
          leaseId: `${stageTag}-batch-merge-${scopeLabel}-r${globalRound}-${randomUUID().slice(0, 6)}`,
          ...(ctx.languagePack.cacheSeed
            ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey }
            : {}),
        });
      }
      return checkLease;
    };

    let stagedTree = activeTree;
    interface StagedWaveOutcome {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly summary: string;
      readonly notes?: string;
      readonly unresolvedFindingIds: readonly string[];
      readonly modifiedFiles: readonly string[];
      readonly resolvedByAgent: boolean;
    }
    const stagedOutcomes: StagedWaveOutcome[] = [];

    try {
      for (const outcome of workerOutcomes) {
        if (outcome.status !== 'candidate') {
          recordNonCandidateOutcome(outcome);
          continue;
        }
        const { wpIdx, pkg, assignedFindings } = outcome;
        const mergeOutcome = await mergeCandidateWithResolution({
          ctx,
          stage,
          kind,
          label: pkg.title,
          candidateId: pkg.id,
          scopeLabel,
          round: globalRound,
          baseTree: batchBaseTree,
          mergedCommit: activeCommit,
          mergedTree: deferOracleToWaveEnd ? stagedTree : activeTree,
          candidateTree: outcome.candidateTreeOid,
          preVerifiedCheck: outcome.verifyCheck,
          getCheckLease,
          verifyInLease: (lease, treeOid, changedManifestPaths, suffix) =>
            verifyTreeInLease(lease, treeOid, changedManifestPaths, pkg.id, suffix),
          lockfileOptions: {
            expectedPaths: pkg.affectedPaths,
            findings: assignedFindings,
          },
          assignedFindings,
          targetUnitIds: pkg.targetUnits,
          extraContextPaths: pkg.affectedPaths,
          ...(roundDiagDir ? { diagDir: roundDiagDir, extraReadOnlyDirs: [roundDiagDir] } : {}),
          ...(parentSpanId ? { parentSpanId } : {}),
          promoteSubject: `aamf: ${stageTag} remediation ${pkg.id} (${pkg.title.slice(0, 60)})`,
          promote: !deferOracleToWaveEnd,
          ...(!deferOracleToWaveEnd
            ? {
                onPromoted: (verify: CandidateVerificationResult) => {
                  if (kind === 'audit') {
                    recordStageGates(ctx, stage, generation, scopeLabel, verify.results);
                    verifiedOracleStatus = {
                      operatorOraclePassed: verify.operatorOraclePassed ?? false,
                      synthesizedOracleVerified: verify.synthesizedOracleVerified ?? false,
                    };
                  }
                },
              }
            : {}),
        });

        if (mergeOutcome.status === 'merged') {
          const buildGate = mergeOutcome.verify.results.find((r) => r.evidence?.['gateKind'] === 'build');
          lastCheckLeaseBuildPassed = !buildGate || buildGate.passed;
          if (deferOracleToWaveEnd) {
            stagedTree = mergeOutcome.treeOid;
            stagedOutcomes.push({
              wpIdx,
              pkg,
              assignedFindings,
              summary: outcome.summary,
              ...(outcome.notes ? { notes: outcome.notes } : {}),
              unresolvedFindingIds: outcome.unresolvedFindingIds,
              modifiedFiles: mergeOutcome.modifiedFiles,
              resolvedByAgent: mergeOutcome.resolvedByAgent,
            });
            ctx.logger.info(
              `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) staged for end-of-wave oracle verification${mergeOutcome.resolvedByAgent ? ' via merge-resolution' : ''} (${mergeOutcome.modifiedFiles.length} file(s))`,
            );
          } else {
            activeCommit = mergeOutcome.commitOid;
            activeTree = mergeOutcome.treeOid;
            promotedCount += 1;
            captureResolverBailoutFeedback(pkg, outcome.unresolvedFindingIds, outcome.summary, outcome.notes);
            mutablePackages[wpIdx] = {
              ...pkg,
              status: 'promoted',
              commitOid: activeCommit,
              modifiedFiles: [...mergeOutcome.modifiedFiles],
            };
            recordAttemptHistory(pkg, 'promoted', outcome.summary, mergeOutcome.modifiedFiles);
            persistProgress();
            ctx.logger.info(
              `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) promoted${mergeOutcome.resolvedByAgent ? ' via merge-resolution' : ''} (${mergeOutcome.modifiedFiles.length} file(s), commit ${activeCommit.slice(0, 12)})`,
            );
          }
        } else if (mergeOutcome.status === 'no-edits') {
          recordNonCandidateOutcome({
            wpIdx,
            pkg,
            assignedFindings,
            status: 'no-edits',
            reason: 'Candidate edits already subsumed by mergedTree',
            summary: outcome.summary,
            ...(outcome.notes ? { notes: outcome.notes } : {}),
            unresolvedFindingIds: outcome.unresolvedFindingIds,
          });
        } else {
          const attemptedFiles = (
            await ctx.gitRepo.diffTrees(batchBaseTree, outcome.candidateTreeOid)
          ).map((d) => d.path);
          mutablePackages[wpIdx] = {
            ...pkg,
            status: 'failed',
            modifiedFiles: attemptedFiles,
            failureReason: mergeOutcome.error,
          };
          failedCount += 1;
          recordAttemptHistory(pkg, 'gate-failed', outcome.summary, attemptedFiles, mergeOutcome.error);
          persistProgress();
          ctx.logger.warn(
            `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) failed merge reconciliation: ${mergeOutcome.error}`,
          );
        }
      }

      if (deferOracleToWaveEnd && stagedOutcomes.length > 0 && stagedTree !== batchBaseTree) {
        const waveLease = await getCheckLease();
        await ctx.gitRepo.materializeTreeToDir(stagedTree, waveLease.path);
        let finalWaveTree = stagedTree;
        let finalWaveManifests = await listChangedManifestPaths(ctx, batchBaseTree, finalWaveTree);

        const runWaveOracleVerify = (
          treeOid: string,
          changedManifestPaths: readonly string[],
          labelSuffix: string,
        ): Promise<CandidateVerificationResult> =>
          runWithSpan(
            ctx,
            {
              stage,
              kind: 'stage5-verify',
              ...(parentSpanId ? { parentSpanId } : {}),
              label: `Warm end-of-wave verification (${scopeLabel}, r${globalRound}${labelSuffix})`,
              meta: {
                round: globalRound,
                attempt: globalRound,
                scopeLabel,
                warmCache: true,
                workPackageIds: stagedOutcomes.map((s) => s.pkg.id),
              },
            },
            () =>
              runVerificationInLease(ctx, waveLease, treeOid, scopeLabel, {
                stage,
                warmCache: true,
                changedManifestPaths,
                recordInLedger: false,
                promoteCacheSeed: true,
              }),
          );

        ctx.logger.info(
          `Stage ${stage} remediation wave (r${globalRound}): running single uncontended end-of-wave verification + oracle across ${stagedOutcomes.length} staged WP(s) [${stagedOutcomes.map((s) => s.pkg.id).join(', ')}]`,
        );
        let waveVerify = await runWaveOracleVerify(finalWaveTree, finalWaveManifests, '');
        if (ctx.signal?.aborted) {
          throw new Error(`Stage ${stage} end-of-wave verification (${scopeLabel}) cancelled`);
        }

        const mergedFindings = stagedOutcomes.flatMap((s) => s.assignedFindings);
        const mergedAffectedPaths = [
          ...new Set(stagedOutcomes.flatMap((s) => [...s.pkg.affectedPaths, ...s.modifiedFiles])),
        ];
        const mergedTargetUnits = [
          ...new Set(stagedOutcomes.flatMap((s) => s.pkg.targetUnits)),
        ];
        const accumulatedWaveVerifyFindings: GateFinding[] = [];

        for (
          let retryIdx = 0;
          !waveVerify.passed && retryIdx < MAX_WP_GATE_RETRIES;
          retryIdx++
        ) {
          accumulatedWaveVerifyFindings.push(
            ...waveVerify.results.filter((r) => !r.passed).flatMap((r) => r.findings),
          );
          const failedNames = waveVerify.results
            .filter((r) => !r.passed)
            .map((r) => r.gateName)
            .join(', ');
          ctx.logger.warn(
            `Stage ${stage} end-of-wave verification (r${globalRound}) failed gate(s) [${failedNames}]; launching post-wave repair resolver ${retryIdx + 1}/${MAX_WP_GATE_RETRIES}`,
          );

          const gateErrorOutput = formatFullStage4Diagnostics(
            waveVerify.results,
            MAX_GATE_ERROR_CHARS,
          );
          const gatePack = buildDiagnosticPack(waveVerify.results);
          const waveSourceContext = buildRemediationSourceContext(ctx, kind, {
            targetUnitIds: mergedTargetUnits,
            findings: mergedFindings,
            extraPaths: mergedAffectedPaths,
          });
          const waveSourceRefSnippets = await resolveSourceRefSnippetsSection(
            ctx,
            mergedFindings,
          );
          const waveSummaryLines = stagedOutcomes.map(
            (s) => `- \`${s.pkg.id}\` (**${s.pkg.title}**): ${s.modifiedFiles.map((f) => `\`${f}\``).join(', ') || '(no diff)'}`,
          );
          const waveExtraSections: Record<string, string> = {
            [`Stage ${stage} Post-Wave Verification & Oracle Repair`]: [
              `The combined Stage ${stage} remediation wave (round ${globalRound}, ${stagedOutcomes.length} merged Work Package(s)) failed end-of-wave verification gate(s): ${failedNames || 'unknown'} (repair attempt ${retryIdx + 1}/${MAX_WP_GATE_RETRIES}).`,
              'Fix the verification/oracle failures in-place **while preserving all merged Work Package fixes listed below** — never revert the parity fixes or weaken assertions just to make verification green.',
              '**Do NOT emit `apiChangeRequest`.**',
            ].join('\n'),
            'Merged Work Packages in This Wave': waveSummaryLines.join('\n'),
            'Assigned Raw Audit Findings in This Wave': mergedFindings
              .map(formatRawFindingBlock)
              .join('\n'),
          };
          if (waveSourceContext) {
            waveExtraSections['Upstream Source Context'] = waveSourceContext;
          }
          if (waveSourceRefSnippets) {
            waveExtraSections['Upstream Source Reference Snippets'] = waveSourceRefSnippets;
          }

          const repairPrompt = await ctx.promptAssembler.assemble({
            role: 'resolver',
            ...(workspaceUnit ? { unit: workspaceUnit } : {}),
            taskContext: { extraSections: waveExtraSections },
            diagnosticPack: {
              attempt: retryIdx + 1,
              reason: `Stage ${stage} wave r${globalRound} post-wave verification failure (${failedNames})`,
              commandOutput: gateErrorOutput || gatePack.summary,
              findings: gatePack.findings.map((f) => ({
                id: f.id,
                severity: f.severity,
                category: f.category,
                message: f.message,
                ...(f.filePath ? { filePath: f.filePath } : {}),
                ...(f.line !== undefined ? { line: f.line } : {}),
                ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
              })),
            },
          });

          const repairTaskId = `${stageTag}-wave-oracle-repair-r${globalRound}-retry${retryIdx + 1}`;
          const repaired = await runWithSpan(
            ctx,
            {
              stage,
              kind: resolverSpanKind,
              taskId: repairTaskId,
              ...(parentSpanId ? { parentSpanId } : {}),
              label: `Stage ${stage} post-wave oracle repair (${retryIdx + 1}/${MAX_WP_GATE_RETRIES})`,
              meta: {
                round: globalRound,
                attempt: globalRound,
                scopeLabel,
                kind,
                postWaveRepair: true,
                retryAttempt: retryIdx + 1,
                workPackageIds: stagedOutcomes.map((s) => s.pkg.id),
              },
            },
            async () => {
              ctx.progress.notify();
              return ctx.launcher.launch({
                role: 'resolver',
                stage: stageTag,
                generation,
                taskId: repairTaskId,
                prompt: repairPrompt,
                cwd: waveLease.path,
                writableDirs: [waveLease.path, ...(waveLease.cacheDir ? [waveLease.cacheDir] : [])],
                readOnlyDirs: [
                  ctx.spec.source.path,
                  ...(roundDiagDir ? [roundDiagDir] : []),
                ],
                attempt: retryIdx + 1,
                retryKind: 'localized-fix',
                mcpServers: ctx.getMcpServers(),
                signal: ctx.signal,
                extraEnv: waveLease.env,
              });
            },
          );
          if (!repaired.ok && (repaired.errorKind === 'cancelled' || ctx.signal?.aborted)) {
            throw new Error(`Stage ${stage} post-wave repair (${scopeLabel}) cancelled: ${repaired.error}`);
          }
          if (repaired.ok || (repaired.errorKind === 'semantic' && repaired.output)) {
            const snap = await snapshotWithManifestAwareLockfiles(ctx, batchBaseTree, waveLease.path, {
              expectedPaths: mergedAffectedPaths,
              findings: [...mergedFindings, ...accumulatedWaveVerifyFindings],
            });
            finalWaveTree = snap.treeOid;
            finalWaveManifests = snap.changedManifestPaths;
            if (finalWaveTree === batchBaseTree) break;
            waveVerify = await runWaveOracleVerify(
              finalWaveTree,
              finalWaveManifests,
              `-retry${retryIdx + 1}`,
            );
            if (ctx.signal?.aborted) {
              throw new Error(`Stage ${stage} post-wave repair verification (${scopeLabel}) cancelled`);
            }
          }
        }

        if (waveVerify.passed && finalWaveTree !== batchBaseTree) {
          const waveDiffs = await ctx.gitRepo.diffTrees(batchBaseTree, finalWaveTree);
          const waveModifiedFiles = waveDiffs.map((d) => d.path);
          const stagedIds = stagedOutcomes.map((s) => s.pkg.id).join(',');
          const promoted = await ctx.gitRepo.promote(ctx.ledger, {
            generation,
            planHash: runPlanHash,
            kind: 'repair',
            expectedParentCommit: batchBaseCommit,
            resultTreeOid: finalWaveTree,
            authoredDelta: authoredDeltaFromDiffs(waveDiffs),
            subject: `aamf: ${stageTag} remediation wave r${globalRound} (${stagedOutcomes.length} WP(s): ${stagedIds.slice(0, 50)})`,
          });
          recordStageGates(ctx, stage, generation, scopeLabel, waveVerify.results);
          verifiedOracleStatus = {
            operatorOraclePassed: waveVerify.operatorOraclePassed ?? false,
            synthesizedOracleVerified: waveVerify.synthesizedOracleVerified ?? false,
          };
          activeCommit = promoted.commitOid;
          activeTree = promoted.treeOid;
          const buildGate = waveVerify.results.find((r) => r.evidence?.['gateKind'] === 'build');
          lastCheckLeaseBuildPassed = !buildGate || buildGate.passed;

          for (const staged of stagedOutcomes) {
            promotedCount += 1;
            captureResolverBailoutFeedback(
              staged.pkg,
              staged.unresolvedFindingIds,
              staged.summary,
              staged.notes,
            );
            mutablePackages[staged.wpIdx] = {
              ...staged.pkg,
              status: 'promoted',
              commitOid: activeCommit,
              modifiedFiles: [...staged.modifiedFiles],
            };
            recordAttemptHistory(staged.pkg, 'promoted', staged.summary, staged.modifiedFiles);
          }
          persistProgress();
          ctx.logger.info(
            `Stage ${stage} remediation wave (r${globalRound}) passed end-of-wave verification and promoted ${stagedOutcomes.length} WP(s) (${waveModifiedFiles.length} file(s), commit ${activeCommit.slice(0, 12)})`,
          );
        } else {
          const failedNames = waveVerify.results
            .filter((r) => !r.passed)
            .map((r) => r.gateName)
            .join(', ');
          const gatePack = buildDiagnosticPack(waveVerify.results);
          const waveFailureReason =
            finalWaveTree === batchBaseTree
              ? 'Post-wave repair reverted all wave edits'
              : `Post-wave verification failed gate(s) [${failedNames || 'unknown'}]: ${gatePack.summary}`;
          for (const staged of stagedOutcomes) {
            mutablePackages[staged.wpIdx] = {
              ...staged.pkg,
              status: 'failed',
              modifiedFiles: [...staged.modifiedFiles],
              failureReason: waveFailureReason,
            };
            failedCount += 1;
            recordAttemptHistory(
              staged.pkg,
              'gate-failed',
              staged.summary,
              staged.modifiedFiles,
              waveFailureReason,
            );
          }
          persistProgress();
          ctx.logger.warn(
            `Stage ${stage} remediation wave (r${globalRound}) discarded without promoting to integration (${stagedOutcomes.length} staged WP(s)): ${waveFailureReason}`,
          );
        }
      }

      if (lastCheckLeaseBuildPassed && checkLease?.cacheDir && ctx.languagePack.cacheSeed) {
        await ctx.worktreePool
          .promoteSeed(checkLease.cacheDir, cacheKey, ctx.languagePack.cacheSeed)
          .catch(() => undefined);
      }
    } finally {
      if (checkLease) {
        await checkLease.release();
      }
      await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
    }
  } else if (pendingIndices.length > 0) {
    const wpNodes = pendingIndices.map((wpIdx) => {
      const initialPkg = mutablePackages[wpIdx]!;
      return step<PipelineContext>({
        id: initialPkg.id,
        name: `Stage ${stage} WP ${wpIdx + 1}/${totalPackages}: ${initialPkg.title}`,
        run: async () => {
          const outcome = await runWorkerForPackage(wpIdx, activeCommit, activeTree);
          if (outcome.status !== 'candidate') {
            recordNonCandidateOutcome(outcome);
            return 'failed';
          }
          const { pkg } = outcome;
          const diffs = await ctx.gitRepo.diffTrees(activeTree, outcome.candidateTreeOid);
          const modifiedFiles = diffs.map((d) => d.path);
          const promoted = await ctx.gitRepo.promote(ctx.ledger, {
            generation,
            planHash: runPlanHash,
            kind: 'repair',
            expectedParentCommit: activeCommit,
            resultTreeOid: outcome.candidateTreeOid,
            authoredDelta: authoredDeltaFromDiffs(diffs),
            subject: `aamf: ${stageTag} remediation ${pkg.id} (${pkg.title.slice(0, 60)})`,
          });

          if (kind === 'audit') {
            recordStageGates(ctx, stage, generation, scopeLabel, outcome.verifyCheck.results);
            verifiedOracleStatus = {
              operatorOraclePassed: outcome.verifyCheck.operatorOraclePassed ?? false,
              synthesizedOracleVerified: outcome.verifyCheck.synthesizedOracleVerified ?? false,
            };
          }

          activeCommit = promoted.commitOid;
          activeTree = promoted.treeOid;
          promotedCount += 1;
          captureResolverBailoutFeedback(pkg, outcome.unresolvedFindingIds, outcome.summary, outcome.notes);
          mutablePackages[wpIdx] = {
            ...pkg,
            status: 'promoted',
            commitOid: activeCommit,
            modifiedFiles,
          };
          recordAttemptHistory(pkg, 'promoted', outcome.summary, modifiedFiles);
          persistProgress();
          ctx.logger.info(
            `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) promoted (${modifiedFiles.length} file(s), commit ${activeCommit.slice(0, 12)})`,
          );
          return 'promoted';
        },
      });
    });

    const wpFlow = defineFlow<PipelineContext>(
      `${stageTag}-remediation-batch-${input.batch.batchId}`,
      wpNodes,
      `Stage ${stage} sequential remediation queue`,
    );
    await runCadreFlowUnwrapped(wpFlow, ctx, {
      concurrentNodes: false,
      concurrency: 1,
      continueOnError: false,
      cancelMessage: `Stage ${stage} remediation batch (${scopeLabel}) cancelled`,
    });
  }

  return {
    batch: snapshotBatch(),
    commitOid: activeCommit,
    treeOid: activeTree,
    promotedCount,
    failedCount,
    resolverFeedback: collectedResolverFeedback,
    ...(verifiedOracleStatus ? { verifiedOracleStatus } : {}),
  };
}
