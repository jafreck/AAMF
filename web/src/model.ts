export type Stop = 'init' | 'plan' | 'skeleton' | 'final' | `unit:${string}`;
export type GuidanceScope = 'global' | 'unit' | 'task';
type ReviewMode = 'none' | 'unit' | 'task';
type RunAvailability = 'absent' | 'uninitialized' | 'ready' | 'unreadable' | 'unsupported';
type LivePhase = 'starting' | 'indexing' | 'planning' | 'scaffolding' | 'executing' | 'finalizing' | 'recovery' | 'finishing';
type CheckName = 'build' | 'test' | 'lint' | 'format' | 'oracle' | 'dependencies';
type TaskStatus = 'pending' | 'running' | 'done' | 'paused' | 'failed';
export type NodeState = 'pending' | 'running' | 'verifying' | 'reviewing' | 'done' | 'paused' | 'failed';
export type StageStepStatus = NodeState | 'cancelled' | 'interrupted';
export type StageStepKind = 'checkpoint' | 'plan' | 'scaffold' | 'check' | 'oracle' | 'repair' | 'review';

export interface Issue {
  readonly id: string;
  readonly message: string;
  readonly paths: readonly string[];
  readonly severity: 'critical' | 'major' | 'minor' | 'info';
  readonly category?: string;
  readonly sourceRef?: string;
}

export interface CheckResult {
  readonly name: CheckName;
  readonly passed: boolean;
  readonly severity: 'hard' | 'advisory';
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly output: string;
  readonly logDir?: string;
  readonly skipped?: boolean;
}

export interface GuidanceRecord {
  readonly id: number;
  readonly scope: GuidanceScope;
  readonly targetId: string | null;
  readonly body: string;
  readonly active: boolean;
  readonly origin: 'config' | 'operator' | 'replan';
  readonly createdAt: number;
}

export interface AttemptRecord {
  readonly id: number;
  readonly sessionId: string;
  readonly unitId: string | null;
  readonly taskId: string | null;
  readonly scope: 'setup' | 'unit' | 'finalization';
  readonly kind: 'plan' | 'plan-unit' | 'replan' | 'scaffold' | 'task' | 'check' | 'repair' | 'review' | 'conflict' | 'merge';
  readonly role: 'planner' | 'worker' | 'reviewer' | null;
  readonly model: string | null;
  readonly promptHash: string | null;
  readonly baseCommit: string | null;
  readonly resultCommit: string | null;
  readonly status: 'running' | 'passed' | 'failed' | 'paused' | 'cancelled' | 'interrupted';
  readonly summary: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly cost: number | null;
  readonly durationMs: number | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly diagnostics: string | null;
  readonly findings: readonly Issue[];
  readonly checks: readonly CheckResult[];
}

export interface CheckpointRecord {
  readonly name: string;
  readonly stage: number;
  readonly commit: string;
  readonly tree: string;
  readonly unitId: string | null;
  readonly createdAt: number;
}

interface EventRecord {
  readonly id: number;
  readonly sessionId: string | null;
  readonly kind: 'session' | 'checkpoint' | 'undo' | 'rewind' | 'retry' | 'replan' | 'guidance' | 'export';
  readonly target: string | null;
  readonly fromCommit: string | null;
  readonly toCommit: string | null;
  readonly archiveRef: string | null;
  readonly detail: unknown;
  readonly createdAt: number;
}

interface CostTotals {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number | null;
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
  readonly sources: readonly string[];
  readonly sourceLines: number;
  readonly jitPending: boolean;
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
  readonly status: TaskStatus;
  readonly dependsOn: readonly string[];
  readonly baseCommit: string | null;
  readonly commitSha: string | null;
  readonly attempts: number;
}

export interface DashboardSnapshot {
  readonly availability: RunAvailability;
  readonly marker: { readonly runId: string; readonly revision: number } | null;
  readonly run: {
    readonly id: string;
    readonly name: string;
    readonly status: string;
    readonly headCommit: string | null;
    readonly sourceFingerprint: string | null;
    readonly architecture: string | null;
    readonly skippedSources: readonly { readonly path: string; readonly reason: string }[];
    readonly error: string | null;
    readonly createdAt: number;
    readonly updatedAt: number;
  } | null;
  readonly live: {
    readonly active: boolean;
    readonly phase: LivePhase | null;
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
  readonly livePhase: LivePhase | null;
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

export function isUnitJitPending(hasTasks: boolean, status: NodeState): boolean {
  return !hasTasks && status === 'pending';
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

export function formatCompactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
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
  readonly version?: string;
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
  readonly canReadCode: boolean;
}

export interface ControlBootstrap extends ControlStateResponse {
  readonly token: string;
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
  readonly status: TaskStatus;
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
