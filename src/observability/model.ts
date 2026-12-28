import type { GuidanceRecord } from '../contracts.ts';
import type { ReportOracleSummary } from '../reporting/index.ts';
import type { LiveStatus } from '../state/live.ts';
import type { CostTotals, RunAvailability, RunMarker } from '../state/read-model.ts';
import type { AttemptRecord, CheckpointRecord, EventRecord, TaskRecord } from '../state/store.ts';

export type NodeState = 'pending' | 'running' | 'verifying' | 'reviewing' | 'done' | 'paused' | 'failed';

export interface DashboardUnit {
  readonly id: string;
  readonly root: string;
  readonly packageName: string | null;
  readonly contract: string;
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
    readonly oracleDigest: string | null;
    readonly architecture: string | null;
    readonly error: string | null;
    readonly createdAt: number;
    readonly updatedAt: number;
  } | null;
  readonly oracle: ReportOracleSummary | null;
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
