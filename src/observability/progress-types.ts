/**
 * Pure TypeScript view-model types and metering normalizers for AAMF live
 * progress snapshots (browser-safe; zero Node.js imports).
 *
 * @module observability/progress-types
 */

import type { SafePointKind, TaskDifficulty } from '../spec/contracts.js';
import type { UsageCoverage } from '../workspace/ledger/types.js';

export interface ProgressWideUnitThresholds {
  readonly minParallelWidth?: number;
  readonly minEstimatedLines?: number;
  readonly zeroSpineMinEstimatedLines?: number;
}

export interface ProgressUnitExecution {
  readonly mode: 'stateful-unit-branch' | 'wide-unit';
  readonly maxParallelWidth: number;
  readonly zeroSpine?: boolean;
}

export interface ProgressTaskNodeTelemetry {
  readonly durationMs?: number;
  readonly computeMs?: number;
  readonly costUsd?: number;
  readonly attempts?: number;
  readonly invocations?: number;
  readonly lastRole?: string;
  readonly lastModel?: string;
  readonly wipCompleted?: boolean;
}

export interface ProgressUnitNodeTelemetry {
  readonly activeWallMs?: number;
  readonly computeMs?: number;
  readonly gateMs?: number;
  readonly costUsd?: number;
  readonly invocations?: number;
  readonly activePhase?: string;
  readonly activeAgentCount?: number;
  readonly publishedTasks?: number;
  readonly wipCompletedTasks?: number;
  readonly openObligationsCount?: number;
  readonly openDebtCount?: number;
}

export const STAGE_LABELS: Readonly<Record<number, string>> = {
  0: 'Stage 0: Index & Baseline',
  1: 'Stage 1: Architect & Propose',
  2: 'Stage 2: Scaffold & Freeze DAG',
  3: 'Stage 3: Unit-Scoped DAG Build & Certification',
  4: 'Stage 4: Functional & Oracle Convergence',
  5: 'Stage 5: Cross-Unit Parity Audit & Finalization',
};

export type TaskProgressStatus = 'pending' | 'running' | 'prepared' | 'integrated' | 'failed' | 'unknown' | 'interrupted';
export type UnitProgressStatus = 'pending' | 'in-progress' | 'certified' | 'provisional' | 'failed';
export type RunProcessStatus =
  | 'waiting'
  | 'plan-preview'
  | 'running'
  | 'unknown'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface TaskProgressEntry {
  readonly taskId: string;
  readonly unitId: string;
  readonly name: string;
  readonly dependsOn: readonly string[];
  readonly difficulty?: TaskDifficulty;
  readonly estimatedLines?: number;
  readonly ownedPaths?: readonly string[];
  readonly status: TaskProgressStatus;
  readonly wipCompleted?: boolean;
  readonly lastError?: string;
}

export interface UnitProgressEntry {
  readonly unitId: string;
  readonly name: string;
  readonly targetPath?: string;
  readonly dependsOn: readonly string[];
  readonly status: UnitProgressStatus;
  readonly totalTasks: number;
  readonly completedTasks: number;
}

export interface SafePointSummary {
  readonly id?: string;
  readonly name: string;
  readonly kind: SafePointKind;
  readonly recordedAt: string;
  readonly generation?: number;
  readonly commitOid?: string;
  readonly treeOid?: string;
  readonly activeLine?: boolean;
}

export interface ActiveAgentSummary {
  readonly id?: string;
  readonly stage: number;
  readonly role: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly attempt?: number;
  readonly model?: string;
  readonly startedAt: string;
  readonly elapsedMs?: number;
  readonly label: string;
  readonly hasLogFile: boolean;
  readonly sessionId?: string;
}

export interface StageSubstepSummary {
  readonly kind: string;
  readonly label: string;
  readonly status: string;
  readonly durationMs: number;
  readonly count: number;
}

export interface StageProgressSummary {
  readonly stage: number;
  readonly shortLabel: string;
  readonly title: string;
  readonly status: 'pending' | 'active' | 'done' | 'failed' | 'stopped' | 'unknown' | 'interrupted';
  readonly activeDurationMs: number;
  readonly computeMs: number;
  readonly gateMs: number;
  readonly costUsd: number;
  readonly invocations: number;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly substeps: readonly StageSubstepSummary[];
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly index: number;
  readonly generation: number;
  readonly pid: number;
  readonly hostname: string;
  readonly command: string;
  readonly fromSafePoint?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly interruptedAt?: string;
  readonly previousSessionId?: string;
  readonly exitStatus: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  readonly exitReason?: string;
  readonly pauseBeforeMs?: number;
  readonly invocations: number;
  readonly costUsd: number;
}

export type Stage4PhaseStatus =
  | 'unknown'
  | 'verifying'
  | 'resolving'
  | 'auditing'
  | 'finalizing'
  | 'passed'
  | 'failed';

export interface Stage4FindingExcerpt {
  readonly id: string;
  readonly severity: string;
  readonly category: string;
  readonly message: string;
  readonly filePath?: string;
  readonly line?: number;
}

export interface Stage4GateStatus {
  readonly id?: string;
  readonly verificationId?: string;
  readonly decisionKind?: 'deferral' | 'assurance';
  readonly sourceGateId?: string;
  readonly deferred?: boolean;
  readonly deferralReason?: string;
  readonly gateName: string;
  readonly scopeId: string;
  readonly passed: boolean;
  readonly findingCount: number;
  readonly findings: readonly Stage4FindingExcerpt[];
  readonly treeOid: string;
  readonly createdAt: string;
}

export interface Stage4InvocationSummary {
  readonly id?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly role: string;
  readonly contextLabel?: string;
  readonly attempt: number;
  readonly status: 'running' | 'unsettled' | 'ok' | 'failed' | 'cancelled' | 'interrupted';
  readonly model?: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly error?: string;
  readonly startedAt?: string;
  readonly createdAt: string;
  readonly hasLogFile?: boolean;
}

export type Stage4WaveWorkerStatus =
  | 'running'
  | 'interrupted'
  | 'merged'
  | 'conflicted'
  | 'regressed'
  | 'no-edits'
  | 'failed'
  | 'completed';

export interface Stage4WaveWorkerSummary {
  readonly clusterId: string;
  readonly clusterIndex: number;
  readonly label: string;
  readonly families: readonly string[];
  readonly itemCount: number;
  readonly targetUnits: readonly string[];
  readonly status: Stage4WaveWorkerStatus;
  readonly invocationId?: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly model?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly summary?: string;
  readonly error?: string;
}

export interface Stage4WaveSummary {
  readonly id?: string;
  readonly clusterCount: number;
  readonly runningCount: number;
  readonly promotedCount: number;
  readonly skippedCount: number;
  readonly mergeStatus: 'pending' | 'merging' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
  readonly workers: readonly Stage4WaveWorkerSummary[];
}

export interface Stage5WorkPackageSummary {
  readonly workPackageId: string;
  readonly index: number;
  readonly total: number;
  readonly title: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  readonly invocationId?: string;
  readonly resolverStatus?: Stage4InvocationSummary['status'];
  readonly model?: string;
  readonly startedAt: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly error?: string;
}

export interface Stage5WorkPackageBatchSummary {
  readonly id?: string;
  readonly previousId?: string;
  readonly attempt: number;
  readonly workPackages: readonly Stage5WorkPackageSummary[];
}

export interface Stage4RoundView {
  readonly id?: string;
  readonly verificationIds?: readonly string[];
  readonly generation?: number;
  readonly superseded?: boolean;
  readonly round: number;
  readonly scopeId: string;
  readonly treeOid: string;
  readonly startedAt: string;
  readonly passed?: boolean;
  readonly findingCount: number;
  readonly gates: readonly Stage4GateStatus[];
  readonly gateCount?: number;
  readonly resolver?: Stage4InvocationSummary;
  readonly resolverAttempts?: number;
  readonly wave?: Stage4WaveSummary;
  readonly workPackageBatches?: readonly Stage5WorkPackageBatchSummary[];
  readonly sessionId?: string;
  readonly sessionIndex?: number;
  readonly verifyDurationMs?: number;
  readonly findingsDelta?: number;
}

export interface Stage4ObligationBucket {
  readonly unitId: string;
  readonly count: number;
  readonly byKind: Readonly<Record<string, number>>;
}

export interface Stage4ObligationItem {
  readonly id: string;
  readonly kind: string;
  readonly unitId: string;
  readonly subject: string;
}

export interface Stage4OpenObligationsSummary {
  readonly total: number;
  readonly byUnit: readonly Stage4ObligationBucket[];
  readonly byKind: Readonly<Record<string, number>>;
  readonly items?: readonly Stage4ObligationItem[];
}

export interface Stage4SubstepSummary {
  readonly key: string;
  readonly label: string;
  readonly status: 'pending' | 'active' | 'done' | 'failed';
  readonly durationMs: number;
}

export interface Stage4ProgressView {
  readonly status: Stage4PhaseStatus;
  readonly currentRound: number;
  readonly maxRounds?: number;
  readonly totalCostUsd: number;
  readonly totalDurationMs: number;
  readonly elapsedMs: number;
  readonly activeElapsedMs?: number;
  readonly calendarElapsedMs?: number;
  readonly currentSessionRound?: number;
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly latestGates: readonly Stage4GateStatus[];
  readonly latestGateCount?: number;
  readonly rounds: readonly Stage4RoundView[];
  readonly nextRoundCursor?: string;
  readonly activeInvocation?: Stage4InvocationSummary;
  readonly activeInvocations: readonly Stage4InvocationSummary[];
  readonly openObligations: Stage4OpenObligationsSummary;
  readonly substeps?: readonly Stage4SubstepSummary[];
  readonly finalizationInvocations?: readonly Stage4InvocationSummary[];
  readonly finalizationInvocationCount?: number;
}

export interface LedgerDegradation {
  readonly state: 'uninitialized' | 'unreadable' | 'unsupported';
  readonly message: string;
}

export type RunInvalidation =
  | { readonly state: 'ready'; readonly runId: string; readonly revision: number }
  | { readonly state: 'absent' | 'uninitialized' | 'unreadable' | 'unsupported' | 'preview' };

export interface ProgressSnapshot {
  readonly projectName: string;
  readonly runId: string;
  readonly generation?: number;
  readonly revision?: number;
  readonly runStatus?: RunProcessStatus;
  readonly runStatusReason?: string;
  readonly runPid?: number;
  readonly ledgerDegradation?: LedgerDegradation;
  readonly currentStage: number;
  readonly stageLabel: string;
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly wallTimeMs: number;
  readonly activeWallTimeMs?: number;
  readonly calendarSpanMs?: number;
  readonly pausedTimeMs?: number;
  readonly totalComputeMs?: number;
  readonly totalGateMs?: number;
  readonly sessionCount?: number;
  readonly sessions?: readonly SessionSummary[];
  readonly activeAgents?: readonly ActiveAgentSummary[];
  readonly stages?: readonly StageProgressSummary[];
  readonly activeWorkers: number;
  readonly pendingInvocations?: number;
  readonly maxWorkers?: number;
  readonly tasksTotal: number;
  readonly tasksCompleted: number;
  readonly tasksPublished?: number;
  readonly tasksWipCompleted?: number;
  readonly tasksFailed: number;
  readonly tasksRunning: number;
  readonly unitsTotal: number;
  readonly unitsCertified: number;
  readonly unitsProvisional: number;
  readonly effectiveParallelWidth: number;
  readonly serializationRatio: number;
  readonly invocations: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly usageCoverage: UsageCoverage;
  readonly costBasis: 'estimated';
  readonly outputTokens: number;
  readonly cacheReadFraction: number | null;
  readonly costUsd: number;
  readonly mergeQueueWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
  readonly safePoints: readonly SafePointSummary[];
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly wideUnitThresholds?: ProgressWideUnitThresholds;
  readonly wideUnit?: ProgressWideUnitThresholds;
  /** Authoritative status of synthetic wide-unit lifecycle steps (`spine:<unit>`, `integrate:<unit>`), kept out of `tasks` so `tasksTotal` reflects planned tasks only. */
  readonly lifecycleTasks?: Readonly<Record<string, TaskProgressStatus>>;
  /**
   * Stage 3 execution modes recorded by the scheduler in `run.db`, keyed by unit. Present on recorded-run
   * projections: the graph then renders only these modes and never infers readiness. Plan previews omit it.
   */
  readonly unitExecutions?: Readonly<Record<string, ProgressUnitExecution>>;
  readonly stage4?: Stage4ProgressView;
  readonly stage5?: Stage4ProgressView;
  readonly unitTelemetry?: Readonly<Record<string, ProgressUnitNodeTelemetry>>;
  readonly taskTelemetry?: Readonly<Record<string, ProgressTaskNodeTelemetry>>;
}

export function isSyntheticLifecycleTaskId(taskId: string): boolean {
  return taskId.startsWith('spine:') || taskId.startsWith('integrate:');
}

export function normalizeSnapshotMetering(
  snapshot: Pick<ProgressSnapshot, 'invocations'>
    & Partial<Pick<ProgressSnapshot, 'cacheWriteTokens' | 'usageCoverage'>>,
): Pick<ProgressSnapshot, 'costBasis' | 'cacheWriteTokens' | 'usageCoverage'> {
  return {
    costBasis: 'estimated',
    cacheWriteTokens: snapshot.cacheWriteTokens ?? 0,
    usageCoverage: snapshot.usageCoverage ?? {
      complete: 0,
      partial: 0,
      unavailable: 0,
      unknown: snapshot.invocations,
    },
  };
}
