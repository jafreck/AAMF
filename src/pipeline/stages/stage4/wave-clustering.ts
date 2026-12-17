/**
 * Stage 4 failure cluster types, formatting, cluster path boundaries,
 * finding filtering, and ownership-blocked finding validation.
 *
 * @module pipeline/stages/stage4/wave-clustering
 */

import type { ResolverOutput } from '../../../agents/index.js';
import type {
  CompilationUnitSpec,
  GateFinding,
  GateResult,
  Stage4OwnershipBlockedFinding,
} from '../../../spec/contracts.js';
import {
  FindingIndex,
  type NormalizedDiagnosticFinding,
} from '../../../verification/index.js';
import {
  boundLine,
  type Stage4FailureItem,
} from '../../../verification/workspace/diagnostics.js';
import {
  effectiveRepairPaths,
  isPathInsidePrefix,
  normalizeGitPath,
  normalizeRepoRelativePath,
  normalizeUniqueRepoRelativePaths,
  normalizeUnitTargetPath,
  pathsOverlapHierarchy,
} from '../../../workspace/paths.js';

export const MIN_PARALLEL_WAVE_ITEMS = 4;
export const DOMINANT_BLOCKER_THRESHOLD = 0.6;
export const MAX_ITEMS_PER_CLUSTER_PROMPT = 30;
export const MAX_FINDINGS_PER_CLUSTER_PROMPT = 30;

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

export interface ClusterPathBoundaries {
  readonly ownedPaths: readonly string[];
  readonly siblingOwnedPaths: readonly string[];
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

export function findSiblingOwnedViolations(
  changedPaths: readonly string[],
  siblingOwnedPaths: readonly string[],
): string[] {
  if (siblingOwnedPaths.length === 0) return [];
  return changedPaths
    .filter((p) => siblingOwnedPaths.some((sib) => isPathInsidePrefix(p, sib)))
    .sort();
}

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
      return explicitRepairPaths.some((rp) =>
        ownedPaths.some((own) => pathsOverlapHierarchy(rp, own)),
      );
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

  const compatible = (
    a: Pick<Stage4OwnershipBlockedFinding, 'gateName' | 'subject'>,
    b: Pick<Stage4OwnershipBlockedFinding, 'gateName' | 'subject'>,
  ): boolean =>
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

export function summarizeWorkerText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = boundLine(value);
  return trimmed.length > 0 ? trimmed : undefined;
}
