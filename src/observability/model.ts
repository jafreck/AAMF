import type { ClusterGraph, DependencyBreak, GuidanceRecord, PlanState } from '../contracts.ts';
import type { LiveStatus } from '../state/live.ts';
import type { CostTotals, RunAvailability, RunMarker } from '../state/read-model.ts';
import type { AttemptRecord, CheckpointRecord, EventRecord, TaskRecord } from '../state/store.ts';

export type NodeState = 'pending' | 'running' | 'verifying' | 'reviewing' | 'done' | 'paused' | 'failed';

export interface DashboardUnit {
  readonly id: string;
  readonly root: string;
  readonly packageName: string | null;
  readonly contract: string;
  readonly planState: PlanState;
  readonly sourceCount: number;
  readonly sourceLines: number;
  readonly sourcePrefixes: readonly string[];
  readonly status: NodeState;
  readonly dependsOn: readonly string[];
  readonly baseCommit: string | null;
  readonly branchCommit: string | null;
  readonly mergedCommit: string | null;
  readonly needsReverify: boolean;
  readonly repairAttempts: number;
  readonly reviewRounds: number;
  readonly taskTotal: number;
  readonly taskDone: number;
  readonly attemptCount: number;
  readonly cost: number;
}

export interface DashboardTask {
  readonly id: string;
  readonly unitId: string;
  readonly description: string;
  readonly sources: readonly string[];
  readonly paths: readonly string[];
  readonly status: TaskRecord['status'];
  readonly dependsOn: readonly string[];
  readonly baseCommit: string | null;
  readonly commitSha: string | null;
  readonly attempts: number;
}

export interface DashboardSnapshot {
  readonly availability: RunAvailability;
  readonly marker: RunMarker | null;
  readonly run: {
    readonly id: string;
    readonly name: string;
    readonly status: string;
    readonly headCommit: string | null;
    readonly architecture: string | null;
    readonly dependencyBreaks: readonly DependencyBreak[];
    readonly error: string | null;
    readonly createdAt: number;
    readonly updatedAt: number;
  } | null;
  readonly live: {
    readonly active: boolean;
    readonly phase: LiveStatus['phase'] | null;
    readonly detail: string | null;
  };
  readonly units: readonly DashboardUnit[];
  readonly tasks: readonly DashboardTask[];
  readonly guidance: readonly GuidanceRecord[];
  readonly attempts: readonly AttemptRecord[];
  readonly checkpoints: readonly CheckpointRecord[];
  readonly events: readonly EventRecord[];
  readonly totals: CostTotals;
}

export interface RunInvalidation {
  readonly revision: number;
  readonly runId: string | null;
  readonly availability: RunAvailability;
  readonly liveActive: boolean;
  readonly livePhase: string | null;
  readonly liveDetail: string | null;
}

export function invalidationKey(inv: RunInvalidation): string {
  return JSON.stringify([
    inv.availability,
    inv.runId,
    inv.revision,
    inv.liveActive,
    inv.livePhase,
    inv.liveDetail,
  ]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isClusterGraph(value: unknown): value is ClusterGraph {
  if (!isRecord(value)) return false;
  return typeof value.prefix === 'string'
    && typeof value.totalFiles === 'number'
    && typeof value.totalLines === 'number'
    && typeof value.totalSymbols === 'number'
    && Array.isArray(value.entryPoints)
    && Array.isArray(value.clusters)
    && Array.isArray(value.edges)
    && Array.isArray(value.cycles)
    && Array.isArray(value.cycleBreakHints)
    && typeof value.unresolvedCount === 'number';
}

function prefixOverlaps(a: string, b: string): boolean {
  if (a === '.' || b === '.' || a === '' || b === '') return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function matchClusterToUnits(
  clusterId: string,
  clusterPrefix: string,
  fileCount: number,
  totalClusters: number,
  unplannedUnits: readonly DashboardUnit[],
  exactFileToUnits: ReadonlyMap<string, ReadonlySet<string>>,
  prefixToPlannedUnits: ReadonlyMap<string, ReadonlySet<string>>,
  sampleFiles?: readonly string[],
): string[] {
  const isOverflow = clusterId === '(other)'
    || clusterId.endsWith('/(other)')
    || clusterId === '(isolated)'
    || clusterId.endsWith('/(isolated)');
  if (isOverflow && totalClusters > 1 && !sampleFiles?.length) return [];
  const matched = new Set<string>();
  if (sampleFiles?.length) {
    for (const file of sampleFiles) {
      for (const owner of exactFileToUnits.get(file) ?? []) matched.add(owner);
    }
    if (!isOverflow) {
      for (const unit of unplannedUnits) {
        if (sampleFiles.some(file => unit.sourcePrefixes.some(prefix => prefixOverlaps(prefix, file)))) {
          matched.add(unit.id);
        }
      }
    }
    return [...matched].sort();
  }
  if (fileCount === 1) {
    for (const owner of exactFileToUnits.get(clusterPrefix) ?? []) matched.add(owner);
  } else if (clusterPrefix === '.' || clusterPrefix === '') {
    for (const owners of exactFileToUnits.values()) {
      for (const owner of owners) matched.add(owner);
    }
  } else {
    for (const owner of prefixToPlannedUnits.get(clusterPrefix) ?? []) matched.add(owner);
  }
  for (const unit of unplannedUnits) {
    if (unit.sourcePrefixes.some(prefix => prefixOverlaps(prefix, clusterPrefix))) {
      matched.add(unit.id);
    }
  }
  return [...matched].sort();
}
