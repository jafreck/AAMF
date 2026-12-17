/**
 * Deterministic Stage 4 failure extraction, family clustering, and safe
 * parallel convergence waves ("Cluster -> Parallel Isolated Warm Worktrees ->
 * Serialized 3-Way Merge").
 *
 * 100% repository- and language-agnostic.
 *
 * @module pipeline/stages/stage4/waves
 */

import {
  boundLine,
  extractStage4FailureItems,
  normalizeFailureReason,
  type Stage4FailureItem,
} from '../../../verification/workspace/diagnostics.js';
import {
  buildConflictComponents,
  effectiveRepairPaths,
  normalizeGitPath,
} from '../../../workspace/paths.js';
import {
  DOMINANT_BLOCKER_THRESHOLD,
  MAX_ITEMS_PER_CLUSTER_PROMPT,
  MIN_PARALLEL_WAVE_ITEMS,
  areDeterministicGatesPassing,
  buildStage4FailureManifestJson,
  filterFindingsForCluster,
  formatStage4FailureSummaryMarkdown,
  mergeOwnershipBlockedFindings,
  resolveClusterPathBoundaries,
  validateOwnershipBlockedFindings,
  type ClusterPathBoundaries,
  type DominantBlockerInfo,
  type PartitionStage4FailureClustersInput,
  type Stage4FailureCluster,
  type Stage4FailureFamilyGroup,
  type Stage4FailurePartition,
  type ValidateOwnershipBlockedFindingsInput,
  type ValidateOwnershipBlockedFindingsResult,
} from './wave-clustering.js';
import {
  runStage4ParallelWave,
  type Stage4ParallelWaveInput,
  type Stage4ParallelWaveResult,
  type Stage4WaveClusterOutcome,
  type Stage4WaveClusterOutcomeStatus,
} from './wave-execution.js';

export {
  areDeterministicGatesPassing,
  buildStage4FailureManifestJson,
  filterFindingsForCluster,
  formatStage4FailureSummaryMarkdown,
  mergeOwnershipBlockedFindings,
  resolveClusterPathBoundaries,
  runStage4ParallelWave,
  validateOwnershipBlockedFindings,
};
export type {
  ClusterPathBoundaries,
  DominantBlockerInfo,
  PartitionStage4FailureClustersInput,
  Stage4FailureCluster,
  Stage4FailureFamilyGroup,
  Stage4FailurePartition,
  Stage4ParallelWaveInput,
  Stage4ParallelWaveResult,
  Stage4WaveClusterOutcome,
  Stage4WaveClusterOutcomeStatus,
  ValidateOwnershipBlockedFindingsInput,
  ValidateOwnershipBlockedFindingsResult,
};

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
 */
export function partitionStage4FailureClusters(
  input: PartitionStage4FailureClustersInput,
): Stage4FailurePartition {
  const items = extractStage4FailureItems(input.results, input.units);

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
    return { totalItems: items.length, families, clusters: [], fallbackReason: 'too-few-items' };
  }
  if (families.length < 2) {
    return { totalItems: items.length, families, clusters: [], fallbackReason: 'too-few-families' };
  }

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

  return { totalItems: items.length, families, clusters };
}
