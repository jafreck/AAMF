import type {
  CheckName,
  CheckResult,
  CodeFileContent,
  DependencyBreak,
  GuidanceRecord,
  GuidanceScope,
  Issue,
  SkippedSource,
  Stop,
  TaskCodeFileResponse,
  TaskCodePayload,
  TaskTargetEntry,
  UndoPreview,
} from '../contracts.ts';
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

export type {
  AttemptScope,
  CodeFileContent,
  ReviewMode,
  TaskCodeFileResponse,
  TaskCodePayload,
  TaskTargetEntry,
};
export type RetryPreview = UndoPreview;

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
    readonly dependencyBreaks: readonly DependencyBreak[];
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
  readonly livePhase: LiveStatus['phase'] | null;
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
): string[] {
  const isOverflow = clusterId === '(other)' || clusterId.endsWith('/(other)');
  if (isOverflow && totalClusters > 1) return [];
  const matched = new Set<string>();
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

export function isBlockingFinding(finding: Pick<Issue, 'severity'>): boolean {
  return finding.severity !== 'minor' && finding.severity !== 'info';
}

export function isHardCheckFailure(check: Pick<CheckResult, 'passed' | 'severity'>): boolean {
  return !check.passed && check.severity === 'hard';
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

export interface ConfigDocument {
  readonly path: string | null;
  readonly config: Readonly<Record<string, unknown>>;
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

export interface ControlBootstrap extends ControlStateResponse {
  readonly token: string;
}

export interface ControlPlane {
  configSummary(): ConfigSummary;
  configDocument(): ConfigDocument;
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
