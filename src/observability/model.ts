import type { CheckName, CheckResult, GuidanceRecord, GuidanceScope, Issue, SkippedSource, Stop } from '../contracts.ts';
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
  readonly cost: number | null;
}

export interface DashboardSetup {
  readonly status: StageStepStatus;
  readonly doneCount: number;
  readonly totalCount: number;
  readonly repairCount: number;
  readonly cost: number | null;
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
  readonly cost: number | null;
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
  readonly cost: number | null;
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

export function formatCost(cost: number | null | undefined, empty = '-'): string {
  return cost !== null && cost !== undefined ? `$${cost.toFixed(4)}` : empty;
}

export interface ConfigSummary {
  readonly name: string;
  readonly sourcePath: string;
  readonly sourceLanguages: readonly string[];
  readonly targetPath: string;
  readonly targetLanguage: string;
  readonly stateDir: string;
  readonly runtime: string;
  readonly concurrency: number;
  readonly reviewMode: ReviewMode;
  readonly lintMode: 'hard' | 'advisory' | 'off';
  readonly hasOracle: boolean;
  readonly maxRepairAttempts: number;
  readonly maxReviewRounds: number;
  readonly onExhausted: 'pause' | 'continue';
}

export interface PreflightSummary {
  readonly ok: boolean;
  readonly node?: string;
  readonly gitVersion?: string;
  readonly gitInitRequired?: boolean;
  readonly files?: number;
  readonly indexers?: readonly string[];
  readonly commands?: readonly string[];
  readonly confinement?: string;
  readonly agentRuntime?: string;
  readonly agentVersion?: string;
  readonly error?: string;
}

export interface RetryPreview {
  readonly targetKind: 'unit' | 'task';
  readonly unitId: string;
  readonly taskId: string | null;
  readonly invalidatedUnits: readonly string[];
  readonly invalidatedTasks: readonly string[];
  readonly preservedUnits: readonly string[];
  readonly preservedTasks: readonly string[];
}

export interface CodeFileContent {
  readonly path: string;
  readonly content: string | null;
  readonly missing: boolean;
  readonly binary: boolean;
  readonly truncated: boolean;
}

export interface TaskTargetEntry {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted' | 'planned';
}

export interface TaskCodePayload {
  readonly taskId: string;
  readonly unitId: string;
  readonly status: TaskRecord['status'];
  readonly description: string;
  readonly baseCommit: string | null;
  readonly commitSha: string | null;
  readonly sources: readonly string[];
  readonly targets: readonly TaskTargetEntry[];
}

export interface TaskCodeFileResponse {
  readonly file: CodeFileContent;
  readonly diff: string | null;
}

export interface ControlStatus {
  readonly writable: boolean;
  readonly managedActive: boolean;
  readonly activeAction: string | null;
  readonly lastError: string | null;
}

export interface ControlStateResponse {
  readonly config: ConfigSummary | null;
  readonly status: ControlStatus;
}

export interface ControlPlane {
  configSummary(): ConfigSummary;
  status(): ControlStatus;
  preflight(skipIndex?: boolean): Promise<PreflightSummary>;
  start(options: { readonly until?: Stop }): Promise<ControlStatus>;
  resume(options: { readonly until?: Stop }): Promise<ControlStatus>;
  cancel(): Promise<ControlStatus>;
  previewRetry(target: string): RetryPreview;
  retry(
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ): Promise<ControlStatus>;
  replan(
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ): Promise<ControlStatus>;
  addGuidance(input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }): Promise<GuidanceRecord>;
  setGuidanceActive(id: number, active: boolean): Promise<GuidanceRecord>;
  exportRef(source: string, options: { readonly ref: string; readonly expected?: string }): Promise<CheckpointRecord>;
  taskCode(taskId: string): Promise<TaskCodePayload>;
  taskCodeFile(taskId: string, side: 'source' | 'target', filePath: string): Promise<TaskCodeFileResponse>;
  subscribe?(listener: () => void): () => void;
  dispose?(): void;
}
