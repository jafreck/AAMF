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
import type { WideUnitModeThresholds } from '../analysis/index.js';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  InvocationRecord,
  SafePointKind,
  TaskDifficulty,
} from '../spec/contracts.js';
import { atomicWrite, ensureDir, fileExists, writeJson } from '../util/fs.js';
import type { MergeQueueMetrics } from '../workspace/merge-queue.js';
import { emptyUsageCoverage } from '../workspace/run-ledger.js';
import { reconcileConvergenceSnapshots } from './convergence/progress.js';
import {
  formatProgressSummary,
  hydrateProgressFromLedger,
  renderProgressMarkdown,
  type InternalTaskState,
  type InternalUnitMeta,
  type ProgressLedgerSource,
} from './progress-hydrate.js';
import {
  isSyntheticLifecycleTaskId,
  normalizeSnapshotMetering,
  roundProgressNumber as round,
  type ProgressReporterOptions,
  type ProgressSnapshot,
  type ProgressSnapshotListener,
  type RunProcessStatus,
  type SafePointSummary,
  type Stage4ProgressView,
  type TaskProgressEntry,
  type TaskProgressStatus,
  type UnitProgressEntry,
  type UnitProgressStatus,
} from './progress-types.js';
import { renderMigrationVisualizerHtml } from './visualizer-html.js';

export * from './progress-types.js';
export type { ProgressLedgerSource } from './progress-hydrate.js';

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
    const state = {
      generation: this.generation,
      invocations: this.invocations,
      inputTokens: this.inputTokens,
      cachedTokens: this.cachedTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      usageCoverage: this.usageCoverage,
      outputTokens: this.outputTokens,
      costUsd: this.costUsd,
      activeWorkers: this.activeWorkers,
      stageLabel: this.stageLabel,
      safePoints: this.safePoints,
      unitMeta: this.unitMeta,
      unitStatuses: this.unitStatuses,
      taskStatuses: this.taskStatuses,
      applyStartedAt: (value: string | number) => this.applyStartedAt(value),
    };
    const nextStage = hydrateProgressFromLedger(state, ledger, options);
    this.generation = state.generation;
    this.invocations = state.invocations;
    this.inputTokens = state.inputTokens;
    this.cachedTokens = state.cachedTokens;
    this.cacheWriteTokens = state.cacheWriteTokens;
    this.usageCoverage = state.usageCoverage;
    this.outputTokens = state.outputTokens;
    this.costUsd = state.costUsd;
    this.activeWorkers = state.activeWorkers;
    if (nextStage) {
      this.setStage(nextStage.stage, nextStage.label);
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

  recordInvocation(
    record: Pick<
      InvocationRecord,
      'inputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'outputTokens' | 'costUsd' | 'usageStatus'
    >,
  ): void {
    this.invocations += 1;
    this.inputTokens += record.inputTokens;
    this.cachedTokens += record.cachedTokens;
    this.cacheWriteTokens += record.cacheWriteTokens ?? 0;
    this.usageCoverage[record.usageStatus ?? 'unknown']++;
    this.outputTokens += record.outputTokens;
    this.costUsd += record.costUsd;
    this.emit();
  }

  updateMergeMetrics(
    metrics: Pick<MergeQueueMetrics, 'mergeQueueWaitMs' | 'rebaseRetries' | 'discardedCandidates'>,
  ): void {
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

    for (const [taskId, entry] of [...this.taskStatuses.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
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
    for (const [unitId, status] of [...this.unitStatuses.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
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
      ...(this.wideUnitThresholds !== undefined
        ? { wideUnitThresholds: this.wideUnitThresholds }
        : {}),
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
        ? {
            lifecycleTasks: Object.fromEntries(
              [...this.lifecycleStatuses.entries()].sort(([a], [b]) => a.localeCompare(b)),
            ),
          }
        : {}),
    };
  }

  formatSummary(): string {
    return formatProgressSummary(this.getSnapshot());
  }

  renderMarkdown(): string {
    return renderProgressMarkdown(this.getSnapshot());
  }

  private buildPersistableSnapshot(): ProgressSnapshot {
    const snapshot = this.getSnapshot();
    return {
      ...snapshot,
      ...(this.currentStage >= 4 && this.cachedStage4 !== undefined
        ? { stage4: this.cachedStage4 }
        : {}),
      ...(this.currentStage >= 5 && this.cachedStage5 !== undefined
        ? { stage5: this.cachedStage5 }
        : {}),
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

export { normalizeSnapshotMetering };
