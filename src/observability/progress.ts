/**
 * Live progress reporter for AAMF migrations.
 *
 * Tracks stage transitions, compilation units, Ready-DAG task states,
 * active workers, merge-queue contention, prompt cache hit rate, and safe
 * points, emitting human-readable summaries and atomic `progress.md` /
 * `progress.json` snapshots.
 *
 * @module observability/progress
 */

import { join } from 'node:path';
import pLimit from 'p-limit';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  InvocationRecord,
  SafePointKind,
  TaskDifficulty,
} from '../spec/contracts.js';
import type { MergeQueueMetrics } from '../workspace/merge-queue.js';
import type { WideUnitModeThresholds } from '../analysis/index.js';
import { emptyUsageCoverage, type RunLedger, type UsageCoverage } from '../workspace/run-ledger.js';
import { atomicWrite, ensureDir, fileExists, writeJson } from '../util/fs.js';
import type { TaskNodeTelemetry, UnitNodeTelemetry } from './graph-layout.js';
import { formatCostUsd } from './node-inspector.js';
import { reconcileConvergenceSnapshots } from './convergence/progress.js';
import { renderMigrationVisualizerHtml } from './visualizer-html.js';
import { formatUsageCoverage } from './usage.js';

export type ProgressLedgerSource = Pick<
  RunLedger,
  'getRunMeta' | 'getCostSummary' | 'listSafePoints' | 'listUnits' | 'listTasks'
>;

const STAGE_LABELS: Readonly<Record<number, string>> = {
  0: 'Stage 0: Index & Baseline',
  1: 'Stage 1: Architect & Propose',
  2: 'Stage 2: Scaffold & Freeze DAG',
  3: 'Stage 3: Unit-Scoped DAG Build & Certification',
  4: 'Stage 4: Functional & Oracle Convergence',
  5: 'Stage 5: Cross-Unit Parity Audit & Finalization',
};

export type TaskProgressStatus = 'pending' | 'running' | 'integrated' | 'failed';
export type UnitProgressStatus = 'pending' | 'in-progress' | 'certified' | 'provisional' | 'failed';
export type RunProcessStatus =
  | 'waiting'
  | 'plan-preview'
  | 'running'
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
  readonly elapsedMs: number;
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
  readonly status: 'pending' | 'active' | 'done' | 'failed' | 'stopped';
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
  readonly lastHeartbeatAt: string;
  readonly endedAt?: string;
  readonly durationMs: number;
  readonly exitStatus: 'running' | 'completed' | 'failed' | 'stopped' | 'crashed';
  readonly exitReason?: string;
  readonly pauseBeforeMs?: number;
  readonly invocations: number;
  readonly costUsd: number;
}

export type Stage4PhaseStatus =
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
  readonly status: 'running' | 'unsettled' | 'ok' | 'failed' | 'cancelled';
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
  readonly clusterCount: number;
  readonly runningCount: number;
  readonly promotedCount: number;
  readonly skippedCount: number;
  readonly mergeStatus: 'pending' | 'merging' | 'completed' | 'failed';
  readonly workers: readonly Stage4WaveWorkerSummary[];
}

export interface Stage5WorkPackageSummary {
  readonly workPackageId: string;
  readonly index: number;
  readonly total: number;
  readonly title: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly invocationId?: string;
  readonly resolverStatus?: Stage4InvocationSummary['status'];
  readonly model?: string;
  readonly startedAt: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly error?: string;
}

export interface Stage5WorkPackageBatchSummary {
  readonly attempt: number;
  readonly workPackages: readonly Stage5WorkPackageSummary[];
}

export interface Stage4RoundView {
  readonly round: number;
  readonly scopeId: string;
  readonly treeOid: string;
  readonly startedAt: string;
  readonly passed: boolean;
  readonly findingCount: number;
  readonly gates: readonly Stage4GateStatus[];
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
  readonly rounds: readonly Stage4RoundView[];
  readonly activeInvocation?: Stage4InvocationSummary;
  readonly activeInvocations: readonly Stage4InvocationSummary[];
  readonly openObligations: Stage4OpenObligationsSummary;
  readonly substeps?: readonly Stage4SubstepSummary[];
  readonly finalizationInvocations?: readonly Stage4InvocationSummary[];
}

export interface LedgerDegradation {
  readonly state: 'uninitialized' | 'unreadable' | 'unsupported';
  readonly message: string;
}

export interface ProgressSnapshot {
  readonly projectName: string;
  readonly runId: string;
  readonly generation?: number;
  readonly runStatus?: RunProcessStatus;
  readonly runStatusReason?: string;
  readonly runPid?: number;
  readonly ledgerDegradation?: LedgerDegradation;
  readonly currentStage: number;
  readonly stageLabel: string;
  readonly startedAt: string;
  readonly updatedAt: string;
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
  readonly cacheHitRate: number;
  readonly costUsd: number;
  readonly mergeQueueWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
  readonly safePoints: readonly SafePointSummary[];
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly wideUnit?: WideUnitModeThresholds;
  /** Authoritative status of synthetic wide-unit lifecycle steps (`spine:<unit>`, `integrate:<unit>`), kept out of `tasks` so `tasksTotal` reflects planned tasks only. */
  readonly lifecycleTasks?: Readonly<Record<string, TaskProgressStatus>>;
  readonly stage4?: Stage4ProgressView;
  readonly stage5?: Stage4ProgressView;
  readonly unitTelemetry?: Readonly<Record<string, UnitNodeTelemetry>>;
  readonly taskTelemetry?: Readonly<Record<string, TaskNodeTelemetry>>;
}

export type ProgressSnapshotListener = (snapshot: ProgressSnapshot) => void;

export interface ProgressReporterOptions {
  readonly projectName: string;
  readonly runId: string;
  readonly maxWorkers?: number;
  readonly maxConvergenceRounds?: number;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly wideUnit?: WideUnitModeThresholds;
  readonly now?: () => number;
  readonly startedAt?: string | number;
}

interface InternalTaskState {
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

export function isSyntheticLifecycleTaskId(taskId: string): boolean {
  return taskId.startsWith('spine:') || taskId.startsWith('integrate:');
}

interface InternalUnitMeta {
  readonly name: string;
  readonly targetPath?: string;
  readonly dependsOn: readonly string[];
}

function round(value: number, decimals = 4): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

export function normalizeSnapshotMetering(
  snapshot: Pick<ProgressSnapshot, 'invocations'> & Partial<Pick<ProgressSnapshot, 'cacheWriteTokens' | 'usageCoverage'>>,
): Pick<ProgressSnapshot, 'costBasis' | 'cacheWriteTokens' | 'usageCoverage'> {
  return {
    costBasis: 'estimated',
    cacheWriteTokens: snapshot.cacheWriteTokens ?? 0,
    usageCoverage: snapshot.usageCoverage ?? { ...emptyUsageCoverage(), unknown: snapshot.invocations },
  };
}

export class ProgressReporter {
  private readonly projectName: string;
  private readonly runId: string;
  private readonly maxWorkers?: number;
  private readonly maxConvergenceRounds?: number;
  private readonly wideUnitThresholds?: WideUnitModeThresholds;
  private readonly wideUnit?: WideUnitModeThresholds;
  private readonly nowFn: () => number;
  private startedAtMs: number;
  private startedAtIso: string;

  private generation = 0;
  private currentStage = 0;
  private stageLabel = 'Stage 0: Index & Baseline';
  private runStatus: RunProcessStatus = 'running';
  private runStatusReason?: string;
  private activeWorkers = 0;
  private effectiveParallelWidth = 0;
  private serializationRatio = 0;

  private invocations = 0;
  private inputTokens = 0;
  private cachedTokens = 0;
  private cacheWriteTokens = 0;
  private usageCoverage = emptyUsageCoverage();
  private outputTokens = 0;
  private costUsd = 0;

  private mergeQueueWaitMs = 0;
  private rebaseRetries = 0;
  private discardedCandidates = 0;

  private readonly unitMeta = new Map<string, InternalUnitMeta>();
  private readonly unitStatuses = new Map<string, UnitProgressStatus>();
  private readonly taskStatuses = new Map<string, InternalTaskState>();
  private readonly lifecycleStatuses = new Map<string, TaskProgressStatus>();
  private readonly safePoints: SafePointSummary[] = [];
  private readonly listeners = new Set<ProgressSnapshotListener>();
  private readonly jsonWriteLock = pLimit(1);
  private cachedStage4?: Stage4ProgressView;
  private cachedStage5?: Stage4ProgressView;

  constructor(options: ProgressReporterOptions) {
    this.projectName = options.projectName;
    this.runId = options.runId;
    this.maxWorkers = options.maxWorkers;
    this.maxConvergenceRounds = options.maxConvergenceRounds;
    this.wideUnitThresholds = options.wideUnitThresholds ?? options.wideUnit;
    this.wideUnit = options.wideUnit;
    this.nowFn = options.now ?? (() => Date.now());
    this.startedAtMs = this.nowFn();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
    if (options.startedAt !== undefined) {
      this.applyStartedAt(options.startedAt);
    }
  }

  private applyStartedAt(value: string | number): void {
    const parsed = typeof value === 'number' ? value : Date.parse(value);
    if (Number.isFinite(parsed)) {
      this.startedAtMs = parsed;
      this.startedAtIso = new Date(parsed).toISOString();
    }
  }

  /**
   * Hydrate cumulative spend, run start timestamp, safe points, and active
   * unit/task projections from the authoritative SQLite `RunLedger`.
   *
   * Replaces counters directly (never adds) so repeated calls are idempotent
   * and subsequent `recordInvocation` calls never double-count.
   */
  hydrateFromLedger(
    ledger: ProgressLedgerSource,
    options?: { readonly stage?: number },
  ): void {
    const meta = ledger.getRunMeta();
    this.generation = meta?.generation ?? 0;
    if (meta?.createdAt) {
      this.applyStartedAt(meta.createdAt);
    }

    const cost = ledger.getCostSummary();
    this.invocations = cost.invocations;
    this.inputTokens = cost.inputTokens;
    this.cachedTokens = cost.cachedTokens;
    this.cacheWriteTokens = cost.cacheWriteTokens;
    this.usageCoverage = { ...cost.usageCoverage };
    this.outputTokens = cost.outputTokens;
    this.costUsd = cost.costUsd;

    const ledgerUnits = ledger.listUnits();
    const unitById = new Map<string, (typeof ledgerUnits)[number]>(ledgerUnits.map((u) => [u.unitId, u]));
    const safePoints = ledger.listSafePoints();
    this.safePoints.length = 0;
    for (const sp of safePoints) {
      let activeLine = false;
      if (sp.generation === this.generation) {
        activeLine = true;
      } else if (sp.generation < this.generation) {
        if (sp.name === 'final' || sp.name === 'verified' || sp.name === 'oracle') {
          activeLine = false;
        } else if (sp.kind === 'cut') {
          activeLine =
            sp.unitCerts.length > 0
            && sp.unitCerts.every((cert) => {
              const currentUnit = unitById.get(cert.unitId);
              if (!currentUnit) return false;
              return (
                (currentUnit.cert?.commitOid !== undefined && currentUnit.cert.commitOid === cert.commitOid)
                || (currentUnit.certTree !== undefined && currentUnit.certTree === cert.treeOid)
              );
            });
        } else {
          activeLine = true;
        }
      }
      this.safePoints.push({
        name: sp.name,
        kind: sp.kind,
        recordedAt: sp.createdAt,
        generation: sp.generation,
        commitOid: sp.commitOid,
        treeOid: sp.treeOid,
        activeLine,
      });
    }

    this.activeWorkers = 0;
    for (const unit of ledgerUnits) {
      if (!this.unitMeta.has(unit.unitId)) {
        this.unitMeta.set(unit.unitId, {
          name: unit.packageName ?? unit.unitId,
          targetPath: unit.targetPath,
          dependsOn: [],
        });
      }
      const status: UnitProgressStatus =
        unit.status === 'provisional' || unit.cert?.status === 'provisional'
          ? 'provisional'
          : unit.status === 'certified' || unit.cert?.status === 'certified'
            ? 'certified'
            : unit.status === 'blocked' || unit.status === 'failed'
              ? 'failed'
              : unit.status === 'in-progress' || unit.status === 'running'
                ? 'in-progress'
                : 'pending';
      this.unitStatuses.set(unit.unitId, status);
    }

    for (const task of ledger.listTasks()) {
      if (isSyntheticLifecycleTaskId(task.taskId)) continue;
      const prev = this.taskStatuses.get(task.taskId);
      const isWipDone = Boolean(task.wipCompleted) && task.status !== 'integrated';
      const status: TaskProgressStatus =
        task.status === 'integrated' || isWipDone
          ? 'integrated'
          : task.status === 'failed'
            ? 'failed'
            : 'pending';
      this.taskStatuses.set(task.taskId, {
        unitId: task.unitId,
        name: prev?.name ?? task.taskId,
        dependsOn: prev?.dependsOn ?? [...task.dependsOn],
        ...(prev?.difficulty !== undefined ? { difficulty: prev.difficulty } : {}),
        ...(prev?.estimatedLines !== undefined ? { estimatedLines: prev.estimatedLines } : {}),
        status,
        ...(isWipDone ? { wipCompleted: true } : {}),
        ...(prev?.lastError !== undefined && status === 'failed' ? { lastError: prev.lastError } : {}),
      });
      if (status === 'integrated' && this.unitStatuses.get(task.unitId) === 'pending') {
        this.unitStatuses.set(task.unitId, 'in-progress');
      }
    }

    if (options?.stage !== undefined) {
      this.setStage(options.stage, STAGE_LABELS[options.stage] ?? this.stageLabel);
      return;
    }

    const activeSafePoints = this.safePoints.filter((sp) => sp.activeLine !== false);
    const spNames = new Set(activeSafePoints.map((sp) => sp.name));
    const hasCut = activeSafePoints.some((sp) => sp.kind === 'cut');
    const hasUnitProgress = [...this.unitStatuses.values()].some((s) => s !== 'pending')
      || [...this.taskStatuses.values()].some((t) => t.status !== 'pending');
    if (spNames.has('final') || spNames.has('verified')) {
      this.setStage(5, STAGE_LABELS[5]!);
    } else if (spNames.has('oracle')) {
      this.setStage(4, STAGE_LABELS[4]!);
    } else if (hasCut || hasUnitProgress) {
      this.setStage(3, STAGE_LABELS[3]!);
    } else if (spNames.has('skeleton')) {
      this.setStage(2, STAGE_LABELS[2]!);
    } else if (spNames.has('plan')) {
      this.setStage(1, STAGE_LABELS[1]!);
    } else if (spNames.has('init')) {
      this.setStage(0, STAGE_LABELS[0]!);
    }
  }

  /**
   * Subscribe to live `ProgressSnapshot` updates emitted whenever stage, plan,
   * task, unit, invocation, merge, or safe-point state changes.
   */
  subscribe(listener: ProgressSnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(snapshot?: ProgressSnapshot): void {
    if (this.listeners.size === 0) return;
    const snap = snapshot ?? this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Never allow observability listeners to interrupt migration execution
      }
    }
  }

  /**
   * Push a fresh snapshot to subscribed live listeners (e.g. when out-of-band
   * SQLite telemetry such as Stage 4 gate results or active agent metadata
   * updates without changing in-memory reporter counters).
   */
  notify(snapshot?: ProgressSnapshot): void {
    this.emit(snapshot);
  }

  setStage(stage: number, label: string): void {
    this.currentStage = stage;
    this.stageLabel = label;
    if (stage < 4) {
      this.cachedStage4 = undefined;
    }
    if (stage < 5) {
      this.cachedStage5 = undefined;
    }
    this.emit();
  }

  setRunStatus(status: RunProcessStatus, reason?: string): void {
    this.runStatus = status;
    this.runStatusReason = reason;
    if (status === 'completed' || status === 'failed' || status === 'stopped') {
      this.activeWorkers = 0;
      for (const [taskId, entry] of this.taskStatuses.entries()) {
        if (entry.status === 'running') {
          this.taskStatuses.set(taskId, { ...entry, status: 'pending' });
        }
      }
      for (const [lifecycleId, lcStatus] of this.lifecycleStatuses.entries()) {
        if (lcStatus === 'running') {
          this.lifecycleStatuses.set(lifecycleId, 'pending');
        }
      }
    }
    this.emit();
  }

  /**
   * Populate compilation unit preview from Stage 1 architecture proposal so
   * the unit dependency graph is visualized ahead of Stage 2/3 execution.
   */
  setProposalPreview(
    units: readonly Pick<CompilationUnitSpec, 'id' | 'name' | 'targetPath' | 'dependsOn'>[],
  ): void {
    const validIds = new Set(units.map((u) => u.id));
    for (const id of [...this.unitMeta.keys()]) {
      if (!validIds.has(id)) {
        this.unitMeta.delete(id);
        this.unitStatuses.delete(id);
      }
    }
    for (const unit of units) {
      this.unitMeta.set(unit.id, {
        name: unit.name,
        targetPath: unit.targetPath,
        dependsOn: [...unit.dependsOn],
      });
      if (!this.unitStatuses.has(unit.id)) {
        this.unitStatuses.set(unit.id, 'pending');
      }
    }
    this.emit();
  }

  setPlanSummary(plan: FrozenPlan): void {
    this.effectiveParallelWidth = plan.effectiveParallelWidth;
    this.serializationRatio = plan.serializationRatio;
    const validUnitIds = new Set(plan.units.map((u) => u.id));
    for (const id of [...this.unitMeta.keys()]) {
      if (!validUnitIds.has(id)) {
        this.unitMeta.delete(id);
        this.unitStatuses.delete(id);
      }
    }
    const validTaskIds = new Set(plan.tasks.map((t) => t.id));
    for (const id of [...this.taskStatuses.keys()]) {
      if (!validTaskIds.has(id)) {
        this.taskStatuses.delete(id);
      }
    }
    for (const unit of plan.units) {
      this.unitMeta.set(unit.id, {
        name: unit.name,
        targetPath: unit.targetPath,
        dependsOn: [...unit.dependsOn],
      });
      if (!this.unitStatuses.has(unit.id)) {
        this.unitStatuses.set(unit.id, 'pending');
      }
    }
    for (const task of plan.tasks) {
      const existing = this.taskStatuses.get(task.id);
      const status: TaskProgressStatus =
        existing && existing.unitId === task.unitId ? existing.status : 'pending';
      const lastError =
        existing && existing.unitId === task.unitId ? existing.lastError : undefined;
      this.taskStatuses.set(task.id, {
        unitId: task.unitId,
        name: task.name,
        dependsOn: [...task.dependsOn],
        difficulty: task.difficulty,
        estimatedLines: task.estimatedLines,
        ...(task.ownedPaths.length > 0 ? { ownedPaths: [...task.ownedPaths] } : {}),
        status,
        ...(lastError !== undefined ? { lastError } : {}),
      });
    }
    this.emit();
  }

  setActiveWorkers(count: number): void {
    this.activeWorkers = Math.max(0, count);
    this.emit();
  }

  onTaskStarted(
    taskId: string,
    unitId: string,
    meta?: {
      readonly name?: string;
      readonly dependsOn?: readonly string[];
      readonly difficulty?: TaskDifficulty;
      readonly estimatedLines?: number;
    },
  ): void {
    if (isSyntheticLifecycleTaskId(taskId)) {
      this.lifecycleStatuses.set(taskId, 'running');
      const unitStatus = this.unitStatuses.get(unitId);
      if (unitStatus === undefined || unitStatus === 'pending' || unitStatus === 'failed') {
        this.unitStatuses.set(unitId, 'in-progress');
      }
      this.emit();
      return;
    }
    const prev = this.taskStatuses.get(taskId);
    const difficulty = prev?.difficulty ?? meta?.difficulty;
    const estimatedLines = prev?.estimatedLines ?? meta?.estimatedLines;
    this.taskStatuses.set(taskId, {
      unitId,
      name: prev?.name ?? meta?.name ?? taskId,
      dependsOn: prev?.dependsOn ?? (meta?.dependsOn ? [...meta.dependsOn] : []),
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(estimatedLines !== undefined ? { estimatedLines } : {}),
      status: 'running',
    });
    const unitStatus = this.unitStatuses.get(unitId);
    if (unitStatus === undefined || unitStatus === 'pending' || unitStatus === 'failed') {
      this.unitStatuses.set(unitId, 'in-progress');
    }
    this.emit();
  }

  onTaskCompleted(taskId: string, unitId: string): void {
    if (isSyntheticLifecycleTaskId(taskId)) {
      this.lifecycleStatuses.set(taskId, 'integrated');
      if (this.unitStatuses.get(unitId) === 'pending') {
        this.unitStatuses.set(unitId, 'in-progress');
      }
      this.emit();
      return;
    }
    const prev = this.taskStatuses.get(taskId);
    this.taskStatuses.set(taskId, {
      unitId,
      name: prev?.name ?? taskId,
      dependsOn: prev?.dependsOn ?? [],
      ...(prev?.difficulty !== undefined ? { difficulty: prev.difficulty } : {}),
      ...(prev?.estimatedLines !== undefined ? { estimatedLines: prev.estimatedLines } : {}),
      status: 'integrated',
    });
    if (this.unitStatuses.get(unitId) === 'pending') {
      this.unitStatuses.set(unitId, 'in-progress');
    }
    this.emit();
  }

  onTaskFailed(taskId: string, unitId: string, reason: string): void {
    if (isSyntheticLifecycleTaskId(taskId)) {
      this.lifecycleStatuses.set(taskId, 'failed');
      this.emit();
      return;
    }
    const prev = this.taskStatuses.get(taskId);
    this.taskStatuses.set(taskId, {
      unitId,
      name: prev?.name ?? taskId,
      dependsOn: prev?.dependsOn ?? [],
      ...(prev?.difficulty !== undefined ? { difficulty: prev.difficulty } : {}),
      ...(prev?.estimatedLines !== undefined ? { estimatedLines: prev.estimatedLines } : {}),
      status: 'failed',
      lastError: reason,
    });
    this.emit();
  }

  onUnitStarted(unitId: string): void {
    const prev = this.unitStatuses.get(unitId);
    if (prev !== 'certified' && prev !== 'provisional') {
      this.unitStatuses.set(unitId, 'in-progress');
      this.emit();
    }
  }

  onUnitCertified(unitId: string, status: 'certified' | 'provisional' = 'certified'): void {
    this.unitStatuses.set(unitId, status);
    this.emit();
  }

  onUnitFailed(unitId: string): void {
    this.unitStatuses.set(unitId, 'failed');
    this.emit();
  }

  onSafePointRecorded(name: string, kind: SafePointKind, recordedAt?: string): void {
    const timestamp = recordedAt ?? new Date(this.nowFn()).toISOString();
    const existingIdx = this.safePoints.findIndex((sp) => sp.name === name);
    const entry: SafePointSummary = {
      name,
      kind,
      recordedAt: timestamp,
      generation: this.generation,
      activeLine: true,
    };
    if (existingIdx >= 0) {
      this.safePoints[existingIdx] = entry;
    } else {
      this.safePoints.push(entry);
    }
    this.emit();
  }

  recordInvocation(record: Pick<InvocationRecord,
    'inputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'outputTokens' | 'costUsd' | 'usageStatus'>): void {
    this.invocations += 1;
    this.inputTokens += record.inputTokens;
    this.cachedTokens += record.cachedTokens;
    this.cacheWriteTokens += record.cacheWriteTokens ?? 0;
    this.usageCoverage[record.usageStatus ?? 'unknown']++;
    this.outputTokens += record.outputTokens;
    this.costUsd += record.costUsd;
    this.emit();
  }

  updateMergeMetrics(metrics: Pick<MergeQueueMetrics, 'mergeQueueWaitMs' | 'rebaseRetries' | 'discardedCandidates'>): void {
    this.mergeQueueWaitMs = metrics.mergeQueueWaitMs;
    this.rebaseRetries = metrics.rebaseRetries;
    this.discardedCandidates = metrics.discardedCandidates;
    this.emit();
  }

  getSnapshot(): ProgressSnapshot {
    const nowMs = this.nowFn();
    const tasks: TaskProgressEntry[] = [];
    let tasksCompleted = 0;
    let tasksFailed = 0;
    let tasksRunning = 0;

    const unitTaskTotals = new Map<string, number>();
    const unitTaskDone = new Map<string, number>();

    for (const [taskId, entry] of [...this.taskStatuses.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      tasks.push({
        taskId,
        unitId: entry.unitId,
        name: entry.name,
        dependsOn: [...entry.dependsOn],
        ...(entry.difficulty !== undefined ? { difficulty: entry.difficulty } : {}),
        ...(entry.estimatedLines !== undefined ? { estimatedLines: entry.estimatedLines } : {}),
        ...(entry.ownedPaths !== undefined ? { ownedPaths: entry.ownedPaths } : {}),
        status: entry.status,
        ...(entry.wipCompleted !== undefined ? { wipCompleted: entry.wipCompleted } : {}),
        ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
      });
      unitTaskTotals.set(entry.unitId, (unitTaskTotals.get(entry.unitId) ?? 0) + 1);
      if (entry.status === 'integrated') {
        tasksCompleted += 1;
        unitTaskDone.set(entry.unitId, (unitTaskDone.get(entry.unitId) ?? 0) + 1);
      } else if (entry.status === 'failed') {
        tasksFailed += 1;
      } else if (entry.status === 'running') {
        tasksRunning += 1;
      }
    }

    const units: UnitProgressEntry[] = [];
    let unitsCertified = 0;
    let unitsProvisional = 0;
    for (const [unitId, status] of [...this.unitStatuses.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (status === 'certified') unitsCertified += 1;
      else if (status === 'provisional') unitsProvisional += 1;
      const meta = this.unitMeta.get(unitId);
      units.push({
        unitId,
        name: meta?.name ?? unitId,
        ...(meta?.targetPath !== undefined ? { targetPath: meta.targetPath } : {}),
        dependsOn: [...(meta?.dependsOn ?? [])],
        status,
        totalTasks: unitTaskTotals.get(unitId) ?? 0,
        completedTasks: unitTaskDone.get(unitId) ?? 0,
      });
    }

    const cacheHitRate = this.inputTokens > 0 ? round(this.cachedTokens / this.inputTokens) : 0;

    return {
      projectName: this.projectName,
      runId: this.runId,
      generation: this.generation,
      runStatus: this.runStatus,
      ...(this.runStatusReason !== undefined ? { runStatusReason: this.runStatusReason } : {}),
      currentStage: this.currentStage,
      stageLabel: this.stageLabel,
      startedAt: this.startedAtIso,
      updatedAt: new Date(nowMs).toISOString(),
      wallTimeMs: Math.max(0, nowMs - this.startedAtMs),
      activeWorkers: this.activeWorkers,
      ...(this.maxWorkers !== undefined ? { maxWorkers: this.maxWorkers } : {}),
      ...(this.wideUnitThresholds !== undefined ? { wideUnitThresholds: this.wideUnitThresholds } : {}),
      ...(this.wideUnit !== undefined ? { wideUnit: this.wideUnit } : {}),
      tasksTotal: tasks.length,
      tasksCompleted,
      tasksFailed,
      tasksRunning,
      unitsTotal: units.length,
      unitsCertified,
      unitsProvisional,
      effectiveParallelWidth: this.effectiveParallelWidth,
      serializationRatio: this.serializationRatio,
      invocations: this.invocations,
      inputTokens: this.inputTokens,
      cachedTokens: this.cachedTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      usageCoverage: { ...this.usageCoverage },
      costBasis: 'estimated',
      outputTokens: this.outputTokens,
      cacheHitRate,
      costUsd: round(this.costUsd, 6),
      mergeQueueWaitMs: this.mergeQueueWaitMs,
      rebaseRetries: this.rebaseRetries,
      discardedCandidates: this.discardedCandidates,
      safePoints: [...this.safePoints],
      units,
      tasks,
      ...(this.lifecycleStatuses.size > 0
        ? { lifecycleTasks: Object.fromEntries([...this.lifecycleStatuses.entries()].sort(([a], [b]) => a.localeCompare(b))) }
        : {}),
    };
  }

  formatSummary(): string {
    const s = this.getSnapshot();
    const pct = s.tasksTotal > 0 ? Math.round((s.tasksCompleted / s.tasksTotal) * 100) : 0;
    const cachePct = (s.cacheHitRate * 100).toFixed(1);
    const lines = [
      `[${s.projectName}] ${s.stageLabel} | Units: ${s.unitsCertified}/${s.unitsTotal} | Tasks: ${s.tasksCompleted}/${s.tasksTotal} (${pct}%)`,
      `Active workers: ${s.activeWorkers} | Estimated cost: ${formatCostUsd(s.costUsd)} | Cache hit: ${cachePct}% (${s.cacheWriteTokens} cache writes) | Merge wait: ${s.mergeQueueWaitMs}ms (rebases: ${s.rebaseRetries})`,
      `Usage coverage: ${formatUsageCoverage(s.usageCoverage)}`,
    ];
    if (s.safePoints.length > 0) {
      lines.push(`Safe points: ${s.safePoints.map((sp) => sp.name).join(', ')}`);
    }
    return lines.join('\n');
  }

  renderMarkdown(): string {
    const s = this.getSnapshot();
    const cachePct = (s.cacheHitRate * 100).toFixed(1);
    const lines: string[] = [
      `# Migration Progress — ${s.projectName}`,
      '',
      `- **Run ID**: \`${s.runId}\``,
      ...(s.runStatus !== undefined
        ? [`- **Run Status**: ${s.runStatus}${s.runStatusReason ? ` — ${s.runStatusReason}` : ''}`]
        : []),
      `- **Stage**: ${s.currentStage} (${s.stageLabel})`,
      `- **Updated**: ${s.updatedAt}`,
      `- **Wall Time**: ${(s.wallTimeMs / 1000).toFixed(1)}s`,
      `- **Active Workers**: ${s.activeWorkers}`,
      `- **Units Certified**: ${s.unitsCertified} / ${s.unitsTotal}`,
      `- **Tasks Integrated**: ${s.tasksCompleted} / ${s.tasksTotal} (running: ${s.tasksRunning}, failed: ${s.tasksFailed})`,
      `- **Effective Parallel Width**: ${s.effectiveParallelWidth} (serialization ratio: ${s.serializationRatio})`,
      `- **Estimated Cost**: ${formatCostUsd(s.costUsd)} (${s.invocations} invocations)`,
      `- **Recorded Tokens**: ${s.inputTokens} input (${s.cachedTokens} cache reads, ${s.cacheWriteTokens} cache writes, ${cachePct}% cache hit), ${s.outputTokens} output`,
      `- **Usage Coverage**: ${formatUsageCoverage(s.usageCoverage)}`,
      `- **Merge Queue**: wait ${s.mergeQueueWaitMs}ms, rebases ${s.rebaseRetries}, discarded ${s.discardedCandidates}`,
      '',
    ];

    if (s.safePoints.length > 0) {
      lines.push('## Safe Points', '');
      for (const sp of s.safePoints) {
        lines.push(`- \`${sp.name}\` (${sp.kind}) — ${sp.recordedAt}`);
      }
      lines.push('');
    }

    if (s.units.length > 0) {
      lines.push('## Compilation Units', '', '| Unit | Status | Tasks |', '|------|--------|-------|');
      for (const u of s.units) {
        lines.push(`| \`${u.unitId}\` | ${u.status} | ${u.completedTasks}/${u.totalTasks} |`);
      }
      lines.push('');
    }

    if (s.tasks.length > 0) {
      lines.push('## Tasks', '', '| Task | Unit | Status | Depends On |', '|------|------|--------|------------|');
      for (const t of s.tasks) {
        const deps = t.dependsOn.length > 0 ? t.dependsOn.map((d) => `\`${d}\``).join(', ') : '—';
        lines.push(`| \`${t.taskId}\` | \`${t.unitId}\` | ${t.status} | ${deps} |`);
      }
      lines.push('');
    }

    lines.push('Interactive visualization: [`progress.html`](./progress.html)', '');

    return lines.join('\n');
  }

  private buildPersistableSnapshot(): ProgressSnapshot {
    const snapshot = this.getSnapshot();
    return {
      ...snapshot,
      ...(this.currentStage >= 4 && this.cachedStage4 !== undefined ? { stage4: this.cachedStage4 } : {}),
      ...(this.currentStage >= 5 && this.cachedStage5 !== undefined ? { stage5: this.cachedStage5 } : {}),
    };
  }

  async writeJsonSnapshot(stateDir: string): Promise<string> {
    return this.jsonWriteLock(async () => {
      await ensureDir(stateDir);
      const jsonPath = join(stateDir, 'progress.json');
      await writeJson(jsonPath, this.buildPersistableSnapshot());
      return jsonPath;
    });
  }

  async writeSnapshot(stateDir: string): Promise<{
    readonly markdownPath: string;
    readonly jsonPath: string;
    readonly htmlPath: string;
  }> {
    await ensureDir(stateDir);
    let snapshot = this.getSnapshot();
    if (snapshot.currentStage >= 4) {
      const dbPath = join(stateDir, 'run.db');
      if (await fileExists(dbPath)) {
        snapshot = await reconcileConvergenceSnapshots(snapshot, {
          stateDir,
          dbPath,
          maxConvergenceRounds: this.maxConvergenceRounds,
        });
        if (this.currentStage >= 4) {
          this.cachedStage4 = snapshot.stage4;
        }
        if (this.currentStage >= 5) {
          this.cachedStage5 = snapshot.stage5;
        }
      }
    }
    const jsonPath = join(stateDir, 'progress.json');
    const markdownPath = join(stateDir, 'progress.md');
    const htmlPath = join(stateDir, 'progress.html');
    const html = await renderMigrationVisualizerHtml(snapshot);
    await Promise.all([
      this.jsonWriteLock(() => writeJson(jsonPath, this.buildPersistableSnapshot())),
      atomicWrite(markdownPath, this.renderMarkdown()),
      atomicWrite(htmlPath, html),
    ]);
    if (snapshot.currentStage >= 4) {
      this.emit(this.buildPersistableSnapshot());
    }
    return { markdownPath, jsonPath, htmlPath };
  }
}
