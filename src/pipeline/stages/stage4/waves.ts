/**
 * Deterministic Stage 4 failure extraction, family clustering, and safe
 * parallel convergence waves ("Cluster -> Parallel Isolated Warm Worktrees ->
 * Serialized 3-Way Merge").
 *
 * 100% repository- and language-agnostic.
 *
 * @module pipeline/stages/stage4/waves
 */

import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { randomUUID } from 'node:crypto';
import type { ResolverOutput } from '../../../agents/index.js';
import type {
  CompilationUnitSpec, GateFinding, GateResult, Stage4OwnershipBlockedFinding, } from '../../../spec/contracts.js';
import {
  FindingIndex, type DiagnosticPack, type NormalizedDiagnosticFinding, } from '../../../verification/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import { boundLine, extractStage4FailureItems, normalizeFailureReason, type Stage4FailureItem } from '../../../verification/workspace/diagnostics.js';
export { boundLine, deriveGenericFamilyStem, extractGateRawStreams, extractStage4FailureItems, formatFullStage4Diagnostics, isPureTimeoutOracleFailure, normalizeStage4DiagnosticText, type GateRawStream, type Stage4FailureItem } from '../../../verification/workspace/diagnostics.js';
export { runWarmDeterministicGates } from '../../convergence/policy.js';
export { buildStage4DeterministicGateSteps } from '../../../verification/workspace/gates.js';
import {
  buildConflictComponents, effectiveRepairPaths, isPathInsidePrefix, normalizeGitPath, normalizeRepoRelativePath, normalizeUniqueRepoRelativePaths, normalizeUnitTargetPath, pathsOverlapHierarchy,
} from '../../../workspace/paths.js';
export { normalizeRepoRelativePath, matchPathToCompilationUnit } from '../../../workspace/paths.js';
import type { SpanStatus } from '../../../workspace/run-ledger.js';
import {
  buildSourceContextSection, mergeCandidateWithResolution, RepairPromotionCoordinator, snapshotRepairCandidate, verifyRepairCandidate, type RepairExecutionPolicy, } from '../../convergence/remediation.js';
import {
  launchStageAgent, buildStage4WorkspaceUnitPrefix } from '../../types.js';

const MIN_PARALLEL_WAVE_ITEMS = 4;
const DOMINANT_BLOCKER_THRESHOLD = 0.6;
const MAX_ITEMS_PER_CLUSTER_PROMPT = 30;
const MAX_FINDINGS_PER_CLUSTER_PROMPT = 30;

export interface Stage4FailureFamilyGroup {
  readonly family: string;
  readonly targetUnits: readonly string[];
  readonly repairPaths?: readonly string[];
  readonly count: number;
  readonly subjects: readonly string[];
  readonly sampleReasons: readonly string[];
}

export interface Stage4FailureCluster {
  readonly clusterIndex: number;
  readonly clusterId: string;
  readonly label: string;
  readonly families: readonly string[];
  readonly targetUnits: readonly string[];
  readonly items: readonly Stage4FailureItem[];
  readonly summary: string;
}

export interface DominantBlockerInfo {
  readonly reason: string;
  readonly count: number;
  readonly totalReasoned: number;
  readonly ratio: number;
}

export interface Stage4FailurePartition {
  readonly totalItems: number;
  readonly families: readonly Stage4FailureFamilyGroup[];
  readonly clusters: readonly Stage4FailureCluster[];
  readonly fallbackReason?:
    | 'width-below-two'
    | 'too-few-items'
    | 'too-few-families'
    | 'overlapping-repair-footprints'
    | 'dominant-global-blocker';
  readonly dominantBlocker?: DominantBlockerInfo;
}

export interface PartitionStage4FailureClustersInput {
  readonly results: readonly GateResult[];
  readonly maxClusters: number;
  readonly units?: readonly CompilationUnitSpec[];
}

export type Stage4WaveClusterOutcomeStatus =
  | 'merged'
  | 'conflicted'
  | 'regressed'
  | 'no-edits'
  | 'failed';

export interface Stage4WaveClusterOutcome {
  readonly clusterId: string;
  readonly clusterIndex: number;
  readonly label: string;
  readonly status: Stage4WaveClusterOutcomeStatus;
  readonly invocationId?: string;
  readonly model?: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly conflictedPaths?: readonly string[];
  readonly failedGates?: readonly string[];
  readonly lintRescued?: boolean;
  readonly mergeResolved?: boolean;
  readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
  readonly summary?: string;
  readonly error?: string;
}

export interface Stage4ParallelWaveInput {
  readonly ctx: PipelineContext;
  readonly attempt: number;
  readonly sessionAttempt?: number;
  readonly maxAttempts: number;
  readonly roundLabel?: string;
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly clusters: readonly Stage4FailureCluster[];
  readonly pack: DiagnosticPack;
  /** Optional untruncated findings list used for cluster filtering when `pack.truncatedFindings > 0`. */
  readonly allFindings?: readonly NormalizedDiagnosticFinding[];
  readonly roundDiagDir: string;
  readonly diagLogPath: string;
  readonly failureSummaryPath: string;
  readonly failureManifestPath: string;
  readonly stage4CacheKey: string;
  readonly policy?: RepairExecutionPolicy;
  readonly parentSpanId?: string;
}

export interface Stage4ParallelWaveResult {
  readonly mergedCommit: string;
  readonly mergedTree: string;
  readonly promotedCount: number;
  readonly skippedCount: number;
  readonly noEditCount: number;
  readonly failedCount: number;
  readonly candidateCount: number;
  readonly ownershipBlockedFindings: readonly Stage4OwnershipBlockedFinding[];
  readonly outcomes: readonly Stage4WaveClusterOutcome[];
}

/**
 * Returns true iff all deterministic workspace gates (build, lint, test) in
 * `results` passed and at least one gate failed overall.
 */
export function areDeterministicGatesPassing(results: readonly GateResult[]): boolean {
  if (!results.some((r) => !r.passed)) return false;
  for (const r of results) {
    const gateKind = r.evidence?.['gateKind'];
    const isDeterministic =
      gateKind === 'static'
      || gateKind === 'build'
      || gateKind === 'lint'
      || gateKind === 'test'
      || /-(?:build|lint|test)$/.test(r.gateName);
    if (isDeterministic && !r.passed) {
      return false;
    }
  }
  return true;
}

function buildClusterSummary(
  label: string,
  families: readonly string[],
  targetUnits: readonly string[],
  items: readonly Stage4FailureItem[],
): string {
  const lines: string[] = [
    `### Assigned Cluster \`${label}\` (${items.length} failing item(s) across ${families.length} family/families)`,
    `- Families: ${families.map((f) => `\`${f}\``).join(', ')}`,
  ];
  if (targetUnits.length > 0) {
    lines.push(`- Primary target unit(s): ${targetUnits.map((u) => `\`${u}\``).join(', ')}`);
  }
  lines.push('- Assigned failure items:');
  for (const item of items.slice(0, MAX_ITEMS_PER_CLUSTER_PROMPT)) {
    const repairSuffix =
      item.repairPaths && item.repairPaths.length > 0
        ? ` [repair: ${item.repairPaths.join(', ')}]`
        : '';
    lines.push(`  - \`${item.subject}\` (${item.gateName})${repairSuffix}: ${boundLine(item.reason)}`);
  }
  if (items.length > MAX_ITEMS_PER_CLUSTER_PROMPT) {
    lines.push(`  - ... (+${items.length - MAX_ITEMS_PER_CLUSTER_PROMPT} additional item(s); see \`failure-summary.md\`)`);
  }
  return lines.join('\n');
}

/**
 * Deterministically ($0) group Stage 4 failures by subsystem/family and bin-pack
 * them into `2..maxClusters` balanced disjoint clusters.
 *
 * Returns `clusters: []` with an explicit `fallbackReason` whenever parallel
 * execution is unsafe (width < 2, < 4 items, < 2 families, or a single
 * normalized failure reason accounts for > 60% of reasoned failure items).
 */
export function partitionStage4FailureClusters(
  input: PartitionStage4FailureClustersInput,
): Stage4FailurePartition {
  const items = extractStage4FailureItems(input.results, input.units);

  // Build family groups sorted deterministically (count desc, family name asc)
  const byFamily = new Map<string, Stage4FailureItem[]>();
  for (const item of items) {
    const list = byFamily.get(item.family);
    if (list) list.push(item);
    else byFamily.set(item.family, [item]);
  }

  const families: Stage4FailureFamilyGroup[] = [...byFamily.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([family, groupItems]) => {
      const targetUnitSet = new Set<string>();
      const repairPathSet = new Set<string>();
      for (const item of groupItems) {
        if (item.targetUnit) targetUnitSet.add(item.targetUnit);
        for (const u of item.targetUnits ?? []) targetUnitSet.add(u);
        for (const rp of item.repairPaths ?? []) repairPathSet.add(rp);
      }
      const targetUnits = [...targetUnitSet].sort();
      const repairPaths = [...repairPathSet].sort();
      const sampleReasons = [
        ...new Set(
          groupItems
            .map((i) => i.specificReason ?? i.reason)
            .map((r) => boundLine(r))
            .filter(Boolean),
        ),
      ].slice(0, 3);
      return {
        family,
        targetUnits,
        ...(repairPaths.length > 0 ? { repairPaths } : {}),
        count: groupItems.length,
        subjects: groupItems.map((i) => i.subject),
        sampleReasons,
      };
    });

  // Dominant global-blocker check over items with concrete extracted failure reasons
  const reasonedItems = items.filter((i) => i.specificReason !== undefined);
  let dominantBlocker: DominantBlockerInfo | undefined;
  if (reasonedItems.length >= 2) {
    const reasonCounts = new Map<string, number>();
    for (const item of reasonedItems) {
      const norm = normalizeFailureReason(item.specificReason!);
      if (!norm) continue;
      reasonCounts.set(norm, (reasonCounts.get(norm) ?? 0) + 1);
    }
    let topReason = '';
    let topCount = 0;
    for (const [reason, count] of reasonCounts.entries()) {
      if (count > topCount || (count === topCount && reason < topReason)) {
        topReason = reason;
        topCount = count;
      }
    }
    const ratio = topCount / reasonedItems.length;
    if (topCount >= 2 && ratio > DOMINANT_BLOCKER_THRESHOLD) {
      dominantBlocker = {
        reason: topReason,
        count: topCount,
        totalReasoned: reasonedItems.length,
        ratio: Number(ratio.toFixed(3)),
      };
    }
  }

  if (input.maxClusters < 2) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'width-below-two',
      ...(dominantBlocker ? { dominantBlocker } : {}),
    };
  }
  if (dominantBlocker) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'dominant-global-blocker',
      dominantBlocker,
    };
  }
  if (items.length < MIN_PARALLEL_WAVE_ITEMS) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'too-few-items',
    };
  }
  if (families.length < 2) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'too-few-families',
    };
  }

  // Combine families with overlapping repair footprints (shared targetUnit or
  // overlapping explicit repairPaths) into indivisible ownership groups via
  // union-find, without merging along static compilation-unit dependencies.
  const unitTargetPathById = new Map<string, string>();
  for (const unit of input.units ?? []) {
    const norm = normalizeGitPath(unit.targetPath.replaceAll('\\', '/'));
    if (norm) unitTargetPathById.set(unit.id, norm);
  }

  const effectiveFootprints: string[][] = families.map((fam) => {
    const paths = new Set<string>();
    for (const u of fam.targetUnits) {
      const unitPath = unitTargetPathById.get(u);
      if (unitPath) paths.add(unitPath);
    }
    for (const item of byFamily.get(fam.family) ?? []) {
      for (const rp of effectiveRepairPaths(item)) paths.add(rp);
    }
    return [...paths].sort();
  });

  const components = buildConflictComponents(families.map((family, i) => ({ family, i })), {
    paths: ({ i }) => effectiveFootprints[i]!,
    connect: (a, b) => a.family.targetUnits.some((u) => b.family.targetUnits.includes(u)),
  });
  const ownershipGroups = components.map((component) => {
    const group = { families: [] as string[], targetUnits: new Set<string>(), items: [] as Stage4FailureItem[] };
    for (const { family } of component) {
      group.families.push(family.family);
      for (const u of family.targetUnits) group.targetUnits.add(u);
      group.items.push(...byFamily.get(family.family)!);
    }
    return group;
  }).sort(
    (a, b) =>
      b.items.length - a.items.length
      || (a.families[0] ?? '').localeCompare(b.families[0] ?? ''),
  );

  if (ownershipGroups.length < 2) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'overlapping-repair-footprints',
    };
  }

  // Greedy LPT bin-packing: keep every ownership group intact inside a single cluster
  const clusterCount = Math.min(input.maxClusters, ownershipGroups.length);
  const buckets: Array<{
    families: string[];
    targetUnits: Set<string>;
    items: Stage4FailureItem[];
  }> = Array.from({ length: clusterCount }, () => ({
    families: [],
    targetUnits: new Set<string>(),
    items: [],
  }));

  for (const group of ownershipGroups) {
    let targetBucketIdx = 0;
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i]!.items.length < buckets[targetBucketIdx]!.items.length) {
        targetBucketIdx = i;
      }
    }
    const bucket = buckets[targetBucketIdx]!;
    bucket.families.push(...group.families);
    for (const u of group.targetUnits) bucket.targetUnits.add(u);
    bucket.items.push(...group.items);
  }

  const clusters: Stage4FailureCluster[] = buckets
    .filter((b) => b.items.length > 0)
    .map((bucket, idx) => {
      const labelTokens = [
        ...new Set(
          bucket.families.flatMap((f) =>
            f.startsWith('units:')
              ? f.slice('units:'.length).split('+')
              : [f.replace(/^unit:/, '')],
          ),
        ),
      ];
      const label = labelTokens.slice(0, 3).join('+').slice(0, 48);
      const targetUnits = [...bucket.targetUnits].sort();
      return {
        clusterIndex: idx,
        clusterId: `cluster-${idx + 1}`,
        label: label || `cluster-${idx + 1}`,
        families: bucket.families,
        targetUnits,
        items: bucket.items,
        summary: buildClusterSummary(label || `cluster-${idx + 1}`, bucket.families, targetUnits, bucket.items),
      };
    });

  return {
    totalItems: items.length,
    families,
    clusters,
  };
}

export function formatStage4FailureSummaryMarkdown(
  partition: Stage4FailurePartition,
  results: readonly GateResult[],
): string {
  const failedGates = results.filter((r) => !r.passed);
  const lines: string[] = [
    '# Stage 4 Grouped Failure Summary',
    '',
    `- Failed gates (${failedGates.length}): ${failedGates.map((g) => `\`${g.gateName}\``).join(', ') || 'none'}`,
    `- Total extracted failure items: ${partition.totalItems}`,
    `- Distinct failure families: ${partition.families.length}`,
  ];

  if (partition.dominantBlocker) {
    const pct = Math.round(partition.dominantBlocker.ratio * 100);
    lines.push(
      `- Dominant global blocker detected (${partition.dominantBlocker.count}/${partition.dominantBlocker.totalReasoned}, ${pct}%): \`${partition.dominantBlocker.reason}\``,
    );
  }

  if (partition.families.length > 0) {
    lines.push('', '## Failures by Family', '');
    for (const fam of partition.families) {
      const unitNote = fam.targetUnits.length > 0 ? ` [units: ${fam.targetUnits.join(', ')}]` : '';
      const subjectList = fam.subjects.slice(0, 12).join(', ');
      const extra = fam.subjects.length > 12 ? `, ... (+${fam.subjects.length - 12} more)` : '';
      lines.push(`- **${fam.family}** (${fam.count})${unitNote}: ${subjectList}${extra}`);
      for (const reason of fam.sampleReasons.slice(0, 2)) {
        lines.push(`  - ${reason}`);
      }
    }
  }

  if (partition.clusters.length >= 2) {
    lines.push('', '## Planned Parallel Wave Clusters', '');
    for (const c of partition.clusters) {
      lines.push(
        `- \`${c.clusterId}\` (**${c.label}**, ${c.items.length} item(s)): ${c.families.join(', ')}`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function buildStage4FailureManifestJson(
  partition: Stage4FailurePartition,
  results: readonly GateResult[],
): Record<string, unknown> {
  return {
    failedGates: results
      .filter((r) => !r.passed)
      .map((g) => ({
        gateName: g.gateName,
        tier: g.tier,
        findingCount: g.findings.length,
      })),
    totalItems: partition.totalItems,
    ...(partition.fallbackReason ? { fallbackReason: partition.fallbackReason } : {}),
    ...(partition.dominantBlocker ? { dominantBlocker: partition.dominantBlocker } : {}),
    families: partition.families,
    clusters: partition.clusters.map((c) => ({
      clusterId: c.clusterId,
      label: c.label,
      families: c.families,
      targetUnits: c.targetUnits,
      itemCount: c.items.length,
      subjects: c.items.map((i) => i.subject),
    })),
  };
}

type WaveWorkerOutcome =
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'candidate';
      readonly candidateTreeOid: string;
      readonly assignedFindings: readonly GateFinding[];
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
      readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
      readonly summary?: string;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'no-edits';
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
      readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
      readonly summary?: string;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'failed';
      readonly error: string;
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'cancelled';
      readonly error: string;
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
    };

type SpanResultSetter = (res: {
  readonly status?: Exclude<SpanStatus, 'running'>;
  readonly meta?: Record<string, unknown>;
}) => void;

async function runSpanWithMeta<T>(
  ctx: PipelineContext,
  input: Parameters<NonNullable<PipelineContext['startSpan']>>[0],
  fn: (spanId: string, setResult: SpanResultSetter) => Promise<T>,
): Promise<T> {
  if (ctx.startSpan && ctx.endSpan) {
    const spanId = ctx.startSpan(input);
    let endStatus: Exclude<SpanStatus, 'running'> = 'ok';
    let endMeta: Record<string, unknown> | undefined;
    try {
      const value = await fn(spanId, (res) => {
        if (res.status) endStatus = res.status;
        if (res.meta) endMeta = { ...(endMeta ?? {}), ...res.meta };
      });
      ctx.endSpan(spanId, endStatus, endMeta);
      return value;
    } catch (err) {
      const isCancelled =
        Boolean(ctx.signal?.aborted)
        || (err instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(err.message));
      ctx.endSpan(spanId, isCancelled ? 'cancelled' : 'failed', {
        ...(endMeta ?? {}),
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
  return runWithSpan(ctx, input, (spanId) => fn(spanId, () => undefined));
}

function summarizeWorkerText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = boundLine(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface ClusterPathBoundaries {
  readonly ownedPaths: readonly string[];
  readonly siblingOwnedPaths: readonly string[];
}

export function resolveClusterPathBoundaries(
  clusters: readonly Stage4FailureCluster[],
  units?: readonly CompilationUnitSpec[],
): ReadonlyMap<number, ClusterPathBoundaries> {
  const unitPathById = new Map<string, string>();
  for (const unit of units ?? []) {
    const norm = normalizeGitPath(unit.targetPath.replaceAll('\\', '/'));
    if (norm) unitPathById.set(unit.id, norm);
  }
  const ownedByCluster = new Map<number, string[]>();
  for (const cluster of clusters) {
    const owned = new Set<string>();
    for (const unitId of cluster.targetUnits) {
      const p = unitPathById.get(unitId);
      if (p) owned.add(p);
    }
    for (const item of cluster.items) {
      for (const rp of item.repairPaths ?? []) {
        const normRp = normalizeUnitTargetPath(rp);
        if (!normRp) continue;
        if (![...owned].some((own) => isPathInsidePrefix(normRp, own))) owned.add(normRp);
      }
    }
    ownedByCluster.set(cluster.clusterIndex, [...owned].sort());
  }
  const result = new Map<number, ClusterPathBoundaries>();
  for (const cluster of clusters) {
    const ownedPaths = ownedByCluster.get(cluster.clusterIndex) ?? [];
    const siblingPaths = new Set<string>();
    for (const other of clusters) {
      if (other.clusterIndex === cluster.clusterIndex) continue;
      for (const otherPath of ownedByCluster.get(other.clusterIndex) ?? []) {
        if (!ownedPaths.some((own) => pathsOverlapHierarchy(own, otherPath))) siblingPaths.add(otherPath);
      }
    }
    result.set(cluster.clusterIndex, { ownedPaths, siblingOwnedPaths: [...siblingPaths].sort() });
  }
  return result;
}

function findSiblingOwnedViolations(
  changedPaths: readonly string[],
  siblingOwnedPaths: readonly string[],
): string[] {
  if (siblingOwnedPaths.length === 0) return [];
  return changedPaths
    .filter((p) => siblingOwnedPaths.some((sib) => isPathInsidePrefix(p, sib)))
    .sort();
}

/**
 * Narrow `DiagnosticPack.findings` to findings matching a specific wave
 * cluster's owned paths, repair footprint, or item IDs/subjects, falling back
 * only to coarse/unscoped findings (never sibling-cluster owned paths) when no
 * direct match exists.
 */
export function filterFindingsForCluster<T extends GateFinding>(
  findings: readonly T[],
  cluster: Stage4FailureCluster,
  ownedPaths: readonly string[],
  siblingOwnedPaths: readonly string[] = [],
): readonly T[] {
  if (findings.length === 0) return findings;
  const isSiblingOwned = (f: GateFinding): boolean => {
    if (siblingOwnedPaths.length === 0) return false;
    const explicitRepairPaths = effectiveRepairPaths({ repairPaths: f.repairPaths });
    if (explicitRepairPaths.length > 0) {
      return explicitRepairPaths.some((rp) =>
        siblingOwnedPaths.some((sib) => isPathInsidePrefix(rp, sib)),
      );
    }
    if (!f.filePath) return false;
    const normFile = normalizeRepoRelativePath(f.filePath);
    if (!normFile) return false;
    return siblingOwnedPaths.some((sib) => isPathInsidePrefix(normFile, sib));
  };
  const assignedIds = new FindingIndex<true>();
  const subjectsByGate = new Map<string, Set<string>>();
  const clusterGateNames = new Set<string>();
  for (const item of cluster.items) {
    const subject = normalizeRepoRelativePath(item.subject) ?? item.subject;
    const subjects = subjectsByGate.get(item.gateName) ?? new Set<string>();
    subjects.add(subject);
    subjectsByGate.set(item.gateName, subjects);
    clusterGateNames.add(item.gateName);
    assignedIds.add({
      id: item.diagnosticFindingId ?? item.findingId ?? item.subject,
      gateName: item.gateName,
      aliases: [item.findingId, item.subject],
      value: true,
    });
  }
  const matched = findings.filter((f) => {
    const rawId = 'rawId' in f && typeof f.rawId === 'string' ? f.rawId : undefined;
    const gateName = 'gateName' in f && typeof f.gateName === 'string' ? f.gateName : undefined;
    const subjectSets = gateName ? [subjectsByGate.get(gateName)] : [...subjectsByGate.values()];
    const hasSubject = (subject: string): boolean => subjectSets.some((subjects) => subjects?.has(subject));
    if (assignedIds.get(f.id, gateName) || (rawId !== undefined && assignedIds.get(rawId, gateName)) || hasSubject(f.id)) {
      return true;
    }
    const explicitRepairPaths = effectiveRepairPaths({ repairPaths: f.repairPaths });
    if (explicitRepairPaths.length > 0) {
      if (
        explicitRepairPaths.some((rp) =>
          ownedPaths.some((own) => pathsOverlapHierarchy(rp, own)),
        )
      ) {
        return true;
      }
      return false;
    }
    if (f.filePath) {
      const normFile = normalizeRepoRelativePath(f.filePath);
      if (!normFile) return false;
      if (hasSubject(normFile) || hasSubject(f.filePath)) return true;
      if (f.line !== undefined && hasSubject(`${normFile}:${f.line}`)) return true;
      if (ownedPaths.some((own) => isPathInsidePrefix(normFile, own))) return true;
    }
    return cluster.items.some(
      (item) =>
        (!gateName || item.gateName === gateName)
        && (item.rawLine.includes(f.id)
          || (rawId !== undefined && item.rawLine.includes(rawId))
          || (f.message.length > 0 && (item.reason === f.message || item.rawLine.includes(f.message)))),
    );
  });
  if (matched.length > 0) return matched;

  // Fall back only to coarse aggregate findings (no filePath and no repairPaths,
  // and never sibling-cluster owned), never leaking another cluster's scoped findings.
  const isCoarse = (f: T): boolean =>
    !normalizeRepoRelativePath(f.filePath ?? '')
    && effectiveRepairPaths({ repairPaths: f.repairPaths }).length === 0
    && !isSiblingOwned(f);
  const coarseSameGate = findings.filter(
    (f) =>
      isCoarse(f)
      && (!('gateName' in f) || typeof f.gateName !== 'string' || clusterGateNames.has(f.gateName)),
  );
  if (coarseSameGate.length > 0) return coarseSameGate;
  return findings.filter(isCoarse);
}

export interface ValidateOwnershipBlockedFindingsInput {
  readonly output: Pick<ResolverOutput, 'blockedFindings'> | undefined;
  readonly cluster: Stage4FailureCluster;
  readonly clusterFindings: readonly NormalizedDiagnosticFinding[];
  readonly boundaries: ClusterPathBoundaries;
}

export interface ValidateOwnershipBlockedFindingsResult {
  readonly accepted: readonly Stage4OwnershipBlockedFinding[];
  readonly rejectedReasons: readonly string[];
}

/**
 * Validate worker-reported `blockedFindings` (`reason: 'ownership'`):
 *   - `findingId` must belong to the worker's assigned cluster findings/items;
 *   - `requiredPaths` must contain at least one valid repository-relative path;
 *   - when the cluster has explicit `ownedPaths`, at least one `requiredPath`
 *     must lie outside `ownedPaths` (otherwise it is not an ownership block).
 */
export function validateOwnershipBlockedFindings(
  input: ValidateOwnershipBlockedFindingsInput,
): ValidateOwnershipBlockedFindingsResult {
  const rawBlocked = input.output?.blockedFindings;
  if (!rawBlocked || rawBlocked.length === 0) {
    return { accepted: [], rejectedReasons: [] };
  }

  interface AssignedMeta {
    readonly canonicalId: string;
    readonly rawFindingId?: string;
    readonly gateName?: string;
    readonly subject?: string;
  }

  const assignedById = new FindingIndex<AssignedMeta>();
  const register = (meta: AssignedMeta, aliases: readonly (string | undefined)[]): void => {
    const prev = assignedById.get(meta.canonicalId, meta.gateName)?.value;
    const merged = prev?.canonicalId === meta.canonicalId ? {
      canonicalId: prev.canonicalId,
      ...(prev.rawFindingId ?? meta.rawFindingId ? { rawFindingId: prev.rawFindingId ?? meta.rawFindingId } : {}),
      ...(prev.gateName ?? meta.gateName ? { gateName: prev.gateName ?? meta.gateName } : {}),
      ...(prev.subject ?? meta.subject ? { subject: prev.subject ?? meta.subject } : {}),
    } : meta;
    assignedById.add({ id: meta.canonicalId, gateName: meta.gateName, aliases, value: merged });
  };

  for (const item of input.cluster.items) {
    const canonicalId = item.diagnosticFindingId ?? item.findingId ?? item.subject;
    const meta: AssignedMeta = {
      canonicalId,
      ...(item.findingId ? { rawFindingId: item.findingId } : {}),
      gateName: item.gateName,
      subject: item.subject,
    };
    register(meta, [item.findingId, item.subject]);
  }

  for (const finding of input.clusterFindings) {
    const existing = assignedById.get(finding.id, finding.gateName)?.value
      ?? (finding.rawId ? assignedById.get(finding.rawId, finding.gateName)?.value : undefined);
    const subject = finding.filePath
      ? (finding.line !== undefined ? `${finding.filePath}:${finding.line}` : finding.filePath)
      : finding.id;
    const rawFindingId = existing?.rawFindingId ?? finding.rawId;
    const meta: AssignedMeta = {
      canonicalId: finding.id,
      ...(rawFindingId ? { rawFindingId } : {}),
      gateName: finding.gateName,
      subject: existing?.subject ?? subject,
    };
    register(meta, [finding.rawId]);
  }

  const gateNames = new Set<string>([
    ...input.cluster.items.map((item) => item.gateName),
    ...input.clusterFindings.map((finding) => finding.gateName),
  ]);
  const onlyGate = gateNames.size === 1 ? [...gateNames][0] : undefined;
  const byCanonicalId = new Map<
    string,
    {
      findingId: string;
      rawFindingId?: string;
      gateName?: string;
      subject?: string;
      requiredPaths: Set<string>;
      note?: string;
    }
  >();
  const rejectedReasons: string[] = [];

  for (const entry of rawBlocked) {
    if (entry.reason !== 'ownership') continue;
    const assigned = assignedById.get(entry.findingId, onlyGate)?.value;
    if (!assigned) {
      rejectedReasons.push(`findingId "${entry.findingId}" is not in cluster "${input.cluster.label}" assignment`);
      continue;
    }

    const validPaths = normalizeUniqueRepoRelativePaths(entry.requiredPaths);
    if (validPaths.length === 0) {
      rejectedReasons.push(`findingId "${entry.findingId}" has no valid repository-relative requiredPaths`);
      continue;
    }

    if (
      input.boundaries.ownedPaths.length > 0
      && validPaths.every((p) => input.boundaries.ownedPaths.some((own) => isPathInsidePrefix(p, own)))
    ) {
      rejectedReasons.push(
        `findingId "${entry.findingId}" requiredPaths (${validPaths.join(', ')}) are already inside cluster "${input.cluster.label}" ownedPaths`,
      );
      continue;
    }

    const existing = byCanonicalId.get(assigned.canonicalId);
    if (existing) {
      for (const p of validPaths) existing.requiredPaths.add(p);
      if (!existing.note && entry.note) existing.note = entry.note;
    } else {
      byCanonicalId.set(assigned.canonicalId, {
        findingId: assigned.canonicalId,
        ...(assigned.rawFindingId && assigned.rawFindingId !== assigned.canonicalId
          ? { rawFindingId: assigned.rawFindingId }
          : {}),
        ...(assigned.gateName ? { gateName: assigned.gateName } : {}),
        ...(assigned.subject ? { subject: assigned.subject } : {}),
        requiredPaths: new Set(validPaths),
        ...(entry.note ? { note: entry.note } : {}),
      });
    }
  }

  const accepted: Stage4OwnershipBlockedFinding[] = [...byCanonicalId.values()]
    .sort((a, b) => a.findingId.localeCompare(b.findingId))
    .map((entry) => ({
      findingId: entry.findingId,
      ...(entry.rawFindingId ? { rawFindingId: entry.rawFindingId } : {}),
      ...(entry.gateName ? { gateName: entry.gateName } : {}),
      ...(entry.subject ? { subject: entry.subject } : {}),
      clusterId: input.cluster.clusterId,
      clusterLabel: input.cluster.label,
      requiredPaths: [...entry.requiredPaths].sort(),
      ...(entry.note ? { note: entry.note } : {}),
    }));

  return { accepted, rejectedReasons };
}

export function mergeOwnershipBlockedFindings(
  lists: readonly (readonly Stage4OwnershipBlockedFinding[] | undefined)[],
): readonly Stage4OwnershipBlockedFinding[] {
  const entries: Array<{
    findingId: string;
    rawFindingId?: string;
    gateName?: string;
    subject?: string;
    clusterId: string;
    clusterLabel: string;
    requiredPaths: Set<string>;
    note?: string;
  }> = [];

  const compatible = (a: Pick<Stage4OwnershipBlockedFinding, 'gateName' | 'subject'>, b: Pick<Stage4OwnershipBlockedFinding, 'gateName' | 'subject'>): boolean =>
    (!a.gateName || !b.gateName || a.gateName === b.gateName)
    && (!a.subject || !b.subject || (normalizeRepoRelativePath(a.subject) ?? a.subject) === (normalizeRepoRelativePath(b.subject) ?? b.subject));
  const matching = (item: Stage4OwnershipBlockedFinding): typeof entries[number] | undefined => {
    const candidates = entries.filter((entry) => compatible(entry, item) && (
      entry.findingId === item.findingId
      || (item.rawFindingId && (entry.findingId === item.rawFindingId || entry.rawFindingId === item.rawFindingId))
      || (entry.rawFindingId && entry.rawFindingId === item.findingId)
    ));
    if (candidates.length === 1) return candidates[0];
    const exact = candidates.filter((entry) => entry.findingId === item.findingId);
    if (exact.length === 1) return exact[0];
    const scoped = (exact.length ? exact : candidates).filter((entry) =>
      item.gateName && entry.gateName === item.gateName && (!item.subject || entry.subject === item.subject));
    return scoped.length === 1 ? scoped[0] : undefined;
  };

  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      const existing = matching(item);
      if (existing) {
        for (const p of item.requiredPaths) existing.requiredPaths.add(p);
        if (!existing.rawFindingId && item.rawFindingId) existing.rawFindingId = item.rawFindingId;
        if (!existing.gateName && item.gateName) existing.gateName = item.gateName;
        if (!existing.subject && item.subject) existing.subject = item.subject;
        if (!existing.note && item.note) existing.note = item.note;
      } else {
        entries.push({
          findingId: item.findingId,
          ...(item.rawFindingId ? { rawFindingId: item.rawFindingId } : {}),
          ...(item.gateName ? { gateName: item.gateName } : {}),
          ...(item.subject ? { subject: item.subject } : {}),
          clusterId: item.clusterId,
          clusterLabel: item.clusterLabel,
          requiredPaths: new Set(item.requiredPaths),
          ...(item.note ? { note: item.note } : {}),
        });
      }
    }
  }

  return entries
    .sort((a, b) => a.findingId.localeCompare(b.findingId)
      || (a.gateName ?? '').localeCompare(b.gateName ?? '')
      || (a.subject ?? '').localeCompare(b.subject ?? ''))
    .map((entry) => ({
      findingId: entry.findingId,
      ...(entry.rawFindingId ? { rawFindingId: entry.rawFindingId } : {}),
      ...(entry.gateName ? { gateName: entry.gateName } : {}),
      ...(entry.subject ? { subject: entry.subject } : {}),
      clusterId: entry.clusterId,
      clusterLabel: entry.clusterLabel,
      requiredPaths: [...entry.requiredPaths].sort(),
      ...(entry.note ? { note: entry.note } : {}),
    }));
}

/**
 * Execute a Stage 4 parallel convergence wave:
 *   1. Acquire K isolated warm worktrees on `verifiedCommit` (each with its own
 *      private cache dir seeded via CoW so concurrent builds never contend).
 *   2. Launch K cluster-scoped resolvers concurrently (bounded by AgentLauncher),
 *      each tracked in its own `stage4-wave-worker` child span with explicit
 *      cluster path boundaries and cluster-filtered diagnostics.
 *   3. Pipeline serialized 3-way merges in deterministic cluster-priority order
 *      as prefix workers complete, enforcing sibling-unit path isolation,
 *      trying `$0` `git merge-tree` + warm deterministic gates (with Tier 0
 *      manifest guards), and launching a bounded Merge-Resolution `resolver`
 *      agent on any merge conflict or post-merge verification regression so
 *      valid worker edits are never silently discarded.
 */
export async function runStage4ParallelWave(
  input: Stage4ParallelWaveInput,
): Promise<Stage4ParallelWaveResult> {
  const { ctx, attempt, maxAttempts, verifiedCommit, verifiedTree, clusters, parentSpanId } = input;
  const sessionAttempt = input.sessionAttempt ?? attempt;
  const roundLabel = input.roundLabel ?? `round ${attempt}/${maxAttempts}`;
  const generation = ctx.getGeneration();
  const totalWorkers = clusters.length;
  const boundariesByCluster = resolveClusterPathBoundaries(clusters, ctx.frozenPlan?.units);
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
  const promotion = new RepairPromotionCoordinator(ctx);

  ctx.logger.info(
    `Stage 4 ${roundLabel}: launching parallel convergence wave with ${totalWorkers} cluster worker(s) [${clusters.map((c) => `${c.label}(${c.items.length})`).join(', ')}]`,
  );
  ctx.progress.notify();

  // Serialized in-order merge state (drains contiguous completed prefix while stragglers run)
  let mergedCommit = verifiedCommit;
  let mergedTree = verifiedTree;
  let promotedCount = 0;
  let skippedCount = 0;
  let noEditCount = 0;
  let failedCount = 0;
  let candidateCount = 0;
  let lastCheckLeasePromoted = false;
  let checkLease: WorktreeLease | undefined;
  let mergeSpanId: string | undefined;
  let mergeError: unknown;
  let nextMergeIndex = 0;
  let mergeChain: Promise<void> = Promise.resolve();
  const completedByIndex = new Map<number, WaveWorkerOutcome>();
  const outcomeByCluster = new Map<number, Stage4WaveClusterOutcome>();

  const ensureMergeSpanStarted = (): void => {
    if (mergeSpanId || !ctx.startSpan) return;
    mergeSpanId = ctx.startSpan({
      stage: 4,
      kind: 'stage4-wave-merge',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: 'Serialized 3-way merge & verification',
      meta: {
        round: attempt,
        attempt,
        sessionAttempt,
        maxAttempts,
        clusterCount: totalWorkers,
      },
    });
    ctx.progress.notify();
  };

  const getCheckLease = async (): Promise<WorktreeLease> => {
    if (!checkLease) {
      checkLease = await ctx.worktreePool.acquire(verifiedCommit, {
        leaseId: `stage4-wave-check-r${attempt}-${randomUUID().slice(0, 6)}`,
        ...(ctx.languagePack.cacheSeed
          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
          : {}),
      });
    }
    return checkLease;
  };

  const processCandidate = async (
    candidate: Extract<WaveWorkerOutcome, { status: 'candidate' }>,
  ): Promise<void> => {
    if (mergeError !== undefined) return;
    if (ctx.signal?.aborted) {
      throw new Error('Stage 4 parallel wave cancelled');
    }

    ensureMergeSpanStarted();
    const boundaries = boundariesByCluster.get(candidate.cluster.clusterIndex) ?? {
      ownedPaths: [],
      siblingOwnedPaths: [],
    };
    const authoredDiffs = await ctx.gitRepo.diffTrees(verifiedTree, candidate.candidateTreeOid);
    const authoredPaths = authoredDiffs.map((d) => d.path);

    const ownershipBlocked =
      candidate.ownershipBlockedFindings && candidate.ownershipBlockedFindings.length > 0
        ? { ownershipBlockedFindings: candidate.ownershipBlockedFindings }
        : {};

    // Guard A: reject edits into directories owned exclusively by sibling clusters
    const siblingViolations = findSiblingOwnedViolations(
      authoredPaths,
      boundaries.siblingOwnedPaths,
    );
    if (siblingViolations.length > 0 && input.policy?.ownership !== 'workspace') {
      ctx.logger.warn(
        `Stage 4 wave round ${attempt} cluster ${candidate.cluster.label} edited sibling-cluster owned path(s) (${siblingViolations.join(', ')}); deferring cleanly`,
      );
      skippedCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'conflicted',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: candidate.durationMs,
        costUsd: candidate.costUsd,
        conflictedPaths: siblingViolations,
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
        error: `Out-of-scope sibling path(s): ${siblingViolations.slice(0, 4).join(', ')}`,
      });
      return;
    }

    lastCheckLeasePromoted = false;
    const mergeOutcome = await mergeCandidateWithResolution({
      ctx,
      stage: 4,
      kind: 'oracle',
      label: candidate.cluster.label,
      candidateId: candidate.cluster.clusterId,
      scopeLabel: 'oracle',
      round: attempt,
      baseTree: verifiedTree,
      mergedCommit,
      mergedTree,
      candidateTree: candidate.candidateTreeOid,
      getCheckLease,
      verifyInLease: async (lease, treeOid, changedManifestPaths, suffix) => {
        return verifyRepairCandidate(
          ctx, 4, 'oracle', lease, treeOid, changedManifestPaths,
          `wave-r${attempt}-${candidate.cluster.clusterId}${suffix}`, input.policy?.verification === 'full' && input.policy.oracle === 'per-candidate',
        );
      },
      lockfileOptions: {
        expectedPaths: boundaries.ownedPaths,
        findings: candidate.assignedFindings,
      },
      assignedFindings: candidate.assignedFindings,
      targetUnitIds: candidate.cluster.targetUnits,
      extraContextPaths: boundaries.ownedPaths,
      diagDir: input.roundDiagDir,
      extraReadOnlyDirs: [input.roundDiagDir],
      ...(mergeSpanId ? { parentSpanId: mergeSpanId } : parentSpanId ? { parentSpanId } : {}),
      extraContractLines:
        boundaries.siblingOwnedPaths.length > 0
          ? [
              `**DO NOT EDIT sibling-owned paths:** ${boundaries.siblingOwnedPaths.map((p) => `\`${p}\``).join(', ')}`,
            ]
          : [],
      validateResolvedPaths: (deltaPaths) => {
        const violations = input.policy?.ownership === 'workspace' ? [] : findSiblingOwnedViolations(deltaPaths, boundaries.siblingOwnedPaths);
        return violations.length > 0
          ? `Merge-resolution strayed into sibling-owned path(s): ${violations.join(', ')}`
          : undefined;
      },
      cancelMessage: 'Stage 4 parallel wave cancelled',
    });

    const totalDurationMs = candidate.durationMs + mergeOutcome.durationMs;
    const totalCostUsd = candidate.costUsd + mergeOutcome.costUsd;

    if (mergeOutcome.status === 'no-edits') {
      noEditCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'no-edits',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: totalDurationMs,
        costUsd: totalCostUsd,
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
      });
      return;
    }

    if (mergeOutcome.status === 'merged') {
      const promoted = await promotion.promote({
        operationKey: `remediation:stage4-wave:${attempt}:${candidate.cluster.clusterId}`,
        baseCommit: mergedCommit,
        baseTree: mergedTree,
        resultTree: mergeOutcome.treeOid,
        subject: `aamf: stage4 wave round ${attempt} cluster ${candidate.cluster.label}`,
        verification: mergeOutcome.verify,
        diffs: mergeOutcome.diffs,
      });
      mergedCommit = promoted.commitOid;
      mergedTree = promoted.treeOid;
      promotedCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'merged',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: totalDurationMs,
        costUsd: totalCostUsd,
        ...(mergeOutcome.resolvedByAgent && mergeOutcome.initialFailureWasLintOnly
          ? { lintRescued: true }
          : {}),
        ...(mergeOutcome.resolvedByAgent ? { mergeResolved: true } : {}),
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
      });
      const buildGate = mergeOutcome.verify.results.find((r) => r.evidence?.['gateKind'] === 'build');
      lastCheckLeasePromoted = !buildGate || buildGate.passed;
      return;
    }

    skippedCount += 1;
    outcomeByCluster.set(candidate.cluster.clusterIndex, {
      clusterId: candidate.cluster.clusterId,
      clusterIndex: candidate.cluster.clusterIndex,
      label: candidate.cluster.label,
      status: mergeOutcome.status,
      invocationId: candidate.invocationId,
      model: candidate.model,
      durationMs: totalDurationMs,
      costUsd: totalCostUsd,
      ...(mergeOutcome.conflictedPaths && mergeOutcome.conflictedPaths.length > 0
        ? { conflictedPaths: mergeOutcome.conflictedPaths }
        : {}),
      ...(mergeOutcome.failedGates && mergeOutcome.failedGates.length > 0
        ? { failedGates: mergeOutcome.failedGates }
        : {}),
      ...ownershipBlocked,
      ...(candidate.summary ? { summary: candidate.summary } : {}),
      error: mergeOutcome.error,
    });
  };

  const drainReadyOutcomes = (): void => {
    while (completedByIndex.has(nextMergeIndex)) {
      const idx = nextMergeIndex;
      nextMergeIndex += 1;
      const wo = completedByIndex.get(idx)!;
      if (wo.status === 'candidate') {
        candidateCount += 1;
        mergeChain = mergeChain
          .then(() => processCandidate(wo))
          .catch((err) => {
            if (mergeError === undefined) mergeError = err;
          });
      } else if (wo.status === 'no-edits') {
        noEditCount += 1;
        outcomeByCluster.set(wo.cluster.clusterIndex, {
          clusterId: wo.cluster.clusterId,
          clusterIndex: wo.cluster.clusterIndex,
          label: wo.cluster.label,
          status: 'no-edits',
          invocationId: wo.invocationId,
          model: wo.model,
          durationMs: wo.durationMs,
          costUsd: wo.costUsd,
          ...(wo.ownershipBlockedFindings && wo.ownershipBlockedFindings.length > 0
            ? { ownershipBlockedFindings: wo.ownershipBlockedFindings }
            : {}),
          ...(wo.summary ? { summary: wo.summary } : {}),
        });
      } else if (wo.status === 'failed') {
        failedCount += 1;
        outcomeByCluster.set(wo.cluster.clusterIndex, {
          clusterId: wo.cluster.clusterId,
          clusterIndex: wo.cluster.clusterIndex,
          label: wo.cluster.label,
          status: 'failed',
          invocationId: wo.invocationId,
          model: wo.model,
          durationMs: wo.durationMs,
          costUsd: wo.costUsd,
          error: boundLine(wo.error),
        });
      }
    }
  };

  // 1 & 2. Launch K isolated warm worktree resolvers concurrently and pipeline merges
  const settledOutcomes = await Promise.allSettled(
    clusters.map(async (cluster, idx): Promise<WaveWorkerOutcome> => {
      try {
        const outcome = await runSpanWithMeta(
          ctx,
          {
            stage: 4,
            kind: 'stage4-wave-worker',
            ...(parentSpanId ? { parentSpanId } : {}),
            label: `Cluster ${idx + 1}/${totalWorkers}: ${cluster.label}`,
            meta: {
              round: attempt,
              attempt,
              sessionAttempt,
              maxAttempts,
              clusterId: cluster.clusterId,
              clusterIndex: idx,
              totalClusters: totalWorkers,
              label: cluster.label,
              families: cluster.families,
              itemCount: cluster.items.length,
              targetUnits: cluster.targetUnits,
            },
          },
          async (_workerSpanId, setSpanResult): Promise<WaveWorkerOutcome> => {
            const lease = await ctx.worktreePool.acquire(verifiedCommit, {
              leaseId: `stage4-wave-r${attempt}-w${idx}-${randomUUID().slice(0, 6)}`,
              ...(ctx.languagePack.cacheSeed
                ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
                : {}),
            });

            try {
              const boundaries = boundariesByCluster.get(cluster.clusterIndex) ?? {
                ownedPaths: [],
                siblingOwnedPaths: [],
              };
              const clusterFindings = filterFindingsForCluster(
                input.allFindings ?? input.pack.findings,
                cluster,
                boundaries.ownedPaths,
                boundaries.siblingOwnedPaths,
              );
              const promptFindings = clusterFindings.slice(0, MAX_FINDINGS_PER_CLUSTER_PROMPT);
              const sourceContextSection = buildSourceContextSection(ctx, {
                targetUnitIds: cluster.targetUnits,
                findings: promptFindings,
                extraPaths: boundaries.ownedPaths,
              });

              const contractLines = [
                '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!**',
                'Compare failing target behavior directly against the mapped upstream source files and preserve behavioral parity — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants just to turn an oracle test green.',
                ...(boundaries.ownedPaths.length > 0
                  ? [`Primary owned path(s) for this cluster: ${boundaries.ownedPaths.map((p) => `\`${p}\``).join(', ')}.`]
                  : ['Stay strictly within your assigned subsystem files.']),
                ...(boundaries.siblingOwnedPaths.length > 0
                  ? [
                      `**Sibling-cluster owned path(s) — DO NOT EDIT:** ${boundaries.siblingOwnedPaths.map((p) => `\`${p}\``).join(', ')}. Edits to sibling-owned paths or files also modified by sibling workers will be rejected during merge; if a fix genuinely requires editing sibling-owned or out-of-scope paths, leave that finding in \`unresolvedFindingIds\` AND report it in \`blockedFindings\` with \`reason: "ownership"\` and the repository-relative \`requiredPaths\` so the host schedules a guaranteed full-workspace serial follow-up round.`,
                    ]
                  : []),
                'Run fast targeted repro commands (single test / filtered case) while iterating.',
                ...(ctx.spec.target.commands.lint
                  ? [
                      `Before finishing, you MUST run workspace lint (\`${ctx.spec.target.commands.lint}\`) and ensure build/lint/tests pass cleanly so your patch is not rejected during merge.`,
                    ]
                  : []),
              ];

              const extraSections: Record<string, string> = {
                'Stage 4 Parallel Wave Repair Contract': contractLines.join('\n'),
                'Stage 4 Parallel Wave Assignment': [
                  `You are worker ${idx + 1}/${totalWorkers} in a parallel Stage 4 convergence wave.`,
                  'Focus strictly on fixing your assigned failure cluster; do not modify sibling-owned crates or unrelated files so your patch merges cleanly via 3-way Git merge.',
                  'Do NOT emit `apiChangeRequest`.',
                  '',
                  cluster.summary,
                ].join('\n'),
                'Full Untruncated Verification Log & Failure Map': [
                  `- Grouped failure summary: \`${input.failureSummaryPath}\` (structured JSON: \`${input.failureManifestPath}\`)`,
                  `- Full untruncated verification/oracle log: \`${input.diagLogPath}\``,
                ].join('\n'),
              };

              if (sourceContextSection) {
                extraSections['Upstream Source Context'] = sourceContextSection;
              }

              const prompt = await ctx.promptAssembler.assemble({
                role: 'resolver',
                ...(workspaceUnit ? { unit: workspaceUnit } : {}),
                taskContext: { extraSections },
                diagnosticPack: {
                  attempt,
                  reason: `Stage 4 parallel wave worker ${idx + 1}/${totalWorkers} (cluster ${cluster.label}, ${roundLabel})`,
                  commandOutput: input.pack.commandOutput ?? input.pack.summary,
                  findings: promptFindings.map((f) => ({
                    id: f.id,
                    severity: f.severity,
                    category: f.category,
                    message: f.message,
                    ...(f.filePath ? { filePath: f.filePath } : {}),
                    ...(f.line !== undefined ? { line: f.line } : {}),
                    ...(f.repairPaths && f.repairPaths.length > 0 ? { repairPaths: [...f.repairPaths] } : {}),
                    ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
                  })),
                },
              });

              ctx.progress.notify();
              const resolved = await launchStageAgent(ctx, {
                role: 'resolver',
                stage: 4,
                generation,
                prompt,
                workspace: lease,
                readOnlyDirs: [input.roundDiagDir],
                attempt,
              });

              const invocationId = resolved.invocation.id;
              const model = resolved.model.model;
              const durationMs = resolved.invocation.durationMs;
              const costUsd = resolved.invocation.costUsd;
              const summary = summarizeWorkerText(resolved.output?.summary);
              const baseMeta = {
                invocationId,
                model,
                durationMs,
                costUsd,
                ...(summary ? { summary } : {}),
              };

              if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
                setSpanResult({
                  status: 'cancelled',
                  meta: { ...baseMeta, workerStatus: 'cancelled', error: resolved.error },
                });
                return {
                  cluster,
                  status: 'cancelled',
                  error: resolved.error,
                  invocationId,
                  model,
                  durationMs,
                  costUsd,
                };
              }
              const canPreservePartial =
                !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
              if (!resolved.ok && !canPreservePartial) {
                ctx.logger.warn(
                  `Stage 4 wave round ${attempt} worker ${idx + 1}/${totalWorkers} (${cluster.label}) failed: ${resolved.error}`,
                );
                setSpanResult({
                  status: 'failed',
                  meta: { ...baseMeta, workerStatus: 'failed', error: resolved.error },
                });
                return {
                  cluster,
                  status: 'failed',
                  error: resolved.error,
                  invocationId,
                  model,
                  durationMs,
                  costUsd,
                };
              }

              const blockedValidation = validateOwnershipBlockedFindings({
                output: resolved.output,
                cluster,
                clusterFindings,
                boundaries,
              });
              if (blockedValidation.rejectedReasons.length > 0) {
                ctx.logger.warn(
                  `Stage 4 wave round ${attempt} cluster ${cluster.label} ignored ${blockedValidation.rejectedReasons.length} invalid ownership blockedFindings entry/entries: ${blockedValidation.rejectedReasons.join('; ')}`,
                );
              }
              const ownershipBlockedFindings = blockedValidation.accepted;
              const blockedMeta =
                ownershipBlockedFindings.length > 0
                  ? {
                      ownershipBlockedCount: ownershipBlockedFindings.length,
                      ownershipBlockedFindingIds: ownershipBlockedFindings.map((b) => b.findingId),
                    }
                  : {};

              const snap = await snapshotRepairCandidate(ctx, verifiedTree, lease, {
                expectedPaths: boundaries.ownedPaths,
                findings: promptFindings,
              });
              const candidateTreeOid = snap.treeOid;
              if (candidateTreeOid === verifiedTree) {
                setSpanResult({
                  status: 'ok',
                  meta: { ...baseMeta, ...blockedMeta, workerStatus: 'no-edits' },
                });
                return {
                  cluster,
                  status: 'no-edits',
                  invocationId,
                  model,
                  durationMs,
                  costUsd,
                  ...(ownershipBlockedFindings.length > 0 ? { ownershipBlockedFindings } : {}),
                  ...(summary ? { summary } : {}),
                };
              }
              setSpanResult({
                status: 'ok',
                meta: { ...baseMeta, ...blockedMeta, workerStatus: 'candidate' },
              });
              return {
                cluster,
                status: 'candidate',
                candidateTreeOid,
                assignedFindings: promptFindings,
                invocationId,
                model,
                durationMs,
                costUsd,
                ...(ownershipBlockedFindings.length > 0 ? { ownershipBlockedFindings } : {}),
                ...(summary ? { summary } : {}),
              };
            } finally {
              await lease.release();
            }
          },
        );
        completedByIndex.set(cluster.clusterIndex, outcome);
        drainReadyOutcomes();
        return outcome;
      } finally {
        ctx.progress.notify();
      }
    }),
  );

  // Wait for any in-flight pipelined merges before finalizing leases and spans
  await mergeChain;

  const firstRejected = settledOutcomes.find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
  );
  const workerOutcomes: WaveWorkerOutcome[] = firstRejected
    ? []
    : settledOutcomes.map((outcome) => (outcome as PromiseFulfilledResult<WaveWorkerOutcome>).value);
  const cancelled = workerOutcomes.find((o) => o.status === 'cancelled');

  const finalError =
    firstRejected?.reason
    ?? (cancelled
      ? new Error(`Stage 4 parallel wave cancelled on attempt ${attempt}: ${cancelled.error}`)
      : undefined)
    ?? mergeError
    ?? (ctx.signal?.aborted ? new Error('Stage 4 parallel wave cancelled') : undefined);

  const orderedOutcomes = [...outcomeByCluster.values()].sort(
    (a, b) => a.clusterIndex - b.clusterIndex,
  );
  const ownershipBlockedFindings = mergeOwnershipBlockedFindings(
    orderedOutcomes.map((o) => o.ownershipBlockedFindings),
  );

  try {
    if (!finalError && lastCheckLeasePromoted && checkLease?.cacheDir && ctx.languagePack.cacheSeed) {
      await ctx.worktreePool
        .promoteSeed(checkLease.cacheDir, input.stage4CacheKey, ctx.languagePack.cacheSeed)
        .catch(() => undefined);
    }
  } finally {
    if (checkLease) {
      await checkLease.release();
    }
    if (!finalError) {
      ensureMergeSpanStarted();
    }
    if (mergeSpanId && ctx.endSpan) {
      const blockedCountMeta =
        ownershipBlockedFindings.length > 0
          ? { ownershipBlockedCount: ownershipBlockedFindings.length }
          : {};
      if (finalError) {
        const isCancelled =
          Boolean(ctx.signal?.aborted)
          || (finalError instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(finalError.message));
        ctx.endSpan(mergeSpanId, isCancelled ? 'cancelled' : 'failed', {
          promotedCount,
          skippedCount,
          noEditCount,
          failedCount,
          candidateCount,
          ...blockedCountMeta,
          outcomes: orderedOutcomes,
          error: finalError instanceof Error ? finalError.message : String(finalError),
        });
      } else {
        ctx.endSpan(mergeSpanId, 'ok', {
          promotedCount,
          skippedCount,
          noEditCount,
          failedCount,
          candidateCount,
          ...blockedCountMeta,
          outcomes: orderedOutcomes,
        });
      }
    }
    ctx.progress.notify();
  }

  if (finalError) {
    throw finalError;
  }

  const blockedSuffix =
    ownershipBlockedFindings.length > 0
      ? `, ${ownershipBlockedFindings.length} ownership-blocked`
      : '';
  ctx.logger.info(
    `Stage 4 ${roundLabel} parallel wave: ${promotedCount}/${candidateCount} cluster(s) merged cleanly (${skippedCount} conflicted/regressed, ${noEditCount} zero-edit, ${failedCount} failed${blockedSuffix})`,
  );

  return {
    mergedCommit,
    mergedTree,
    promotedCount,
    skippedCount,
    noEditCount,
    failedCount,
    candidateCount,
    ownershipBlockedFindings,
    outcomes: orderedOutcomes,
  };
}
