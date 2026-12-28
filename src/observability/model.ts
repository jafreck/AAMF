import type { CheckName, CheckResult, GuidanceRecord, Issue, SkippedSource } from '../contracts.ts';
import type { LiveStatus } from '../state/live.ts';
import type { CostTotals, RunAvailability, RunMarker } from '../state/read-model.ts';
import type {
  AttemptRecord,
  AttemptScope,
  CheckpointRecord,
  EventRecord,
  ReviewMode,
  TaskRecord,
} from '../state/store.ts';

export type { AttemptScope, ReviewMode };

export type NodeState = 'pending' | 'running' | 'verifying' | 'reviewing' | 'done' | 'paused' | 'failed';
export type StageStepStatus = NodeState | 'cancelled' | 'interrupted';
export type StageStepKind = 'checkpoint' | 'plan' | 'scaffold' | 'check' | 'oracle' | 'repair' | 'review';

export interface DashboardCapabilities {
  readonly hasOracle?: boolean;
  readonly reviewMode?: ReviewMode;
}

export interface DashboardStageStep {
  readonly id: string;
  readonly stage: 'setup' | 'finalization';
  readonly kind: StageStepKind;
  readonly label: string;
  readonly meta: string;
  readonly status: StageStepStatus;
  readonly attemptId: number | null;
  readonly trigger: string | null;
  readonly checks: readonly CheckResult[];
  readonly findings: readonly Issue[];
  readonly summary: string | null;
  readonly diagnostics: string | null;
  readonly commit: string | null;
  readonly durationMs: number | null;
  readonly cost: number;
}

export interface DashboardSetup {
  readonly status: StageStepStatus;
  readonly doneCount: number;
  readonly totalCount: number;
  readonly repairCount: number;
  readonly cost: number;
  readonly steps: readonly DashboardStageStep[];
  readonly attemptIds: readonly number[];
}

export interface DashboardFinalization {
  readonly status: StageStepStatus;
  readonly oracleConfigured: boolean;
  readonly reviewConfigured: boolean;
  readonly oracleStatus: StageStepStatus | null;
  readonly latestChecks: readonly CheckResult[];
  readonly repairCount: number;
  readonly reviewCount: number;
  readonly cost: number;
  readonly checkpointCommit: string | null;
  readonly steps: readonly DashboardStageStep[];
  readonly attemptIds: readonly number[];
}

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
    readonly architecture: string | null;
    readonly skippedSources: readonly SkippedSource[];
    readonly error: string | null;
    readonly createdAt: number;
    readonly updatedAt: number;
  } | null;
  readonly live: {
    readonly active: boolean;
    readonly phase: LiveStatus['phase'] | null;
    readonly detail: string | null;
    readonly check: CheckName | null;
  };
  readonly setup: DashboardSetup;
  readonly finalization: DashboardFinalization;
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
  readonly liveCheck: CheckName | null;
}

export function invalidationKey(inv: RunInvalidation): string {
  return JSON.stringify([
    inv.availability,
    inv.runId,
    inv.revision,
    inv.liveActive,
    inv.livePhase,
    inv.liveDetail,
    inv.liveCheck,
  ]);
}

export function isBlockingFinding(finding: Pick<Issue, 'severity'>): boolean {
  return finding.severity !== 'minor' && finding.severity !== 'info';
}

export function formatDuration(durationMs: number | null, empty = '-'): string {
  return durationMs !== null ? `${(durationMs / 1000).toFixed(1)}s` : empty;
}

export function shortCommit(sha: string | null | undefined, length = 8, empty = '-'): string {
  return sha ? sha.slice(0, length) : empty;
}
