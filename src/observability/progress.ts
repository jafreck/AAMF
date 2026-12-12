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
import type {
  FrozenPlan,
  InvocationRecord,
  SafePointKind,
  TaskDifficulty,
} from '../spec/contracts.js';
import type { MergeQueueMetrics } from '../workspace/merge-queue.js';
import { atomicWrite, ensureDir, writeJson } from '../util/fs.js';
import { renderMigrationVisualizerHtml } from './visualizer-html.js';

export type TaskProgressStatus = 'pending' | 'running' | 'integrated' | 'failed';
export type UnitProgressStatus = 'pending' | 'in-progress' | 'certified' | 'provisional' | 'failed';

export interface TaskProgressEntry {
  readonly taskId: string;
  readonly unitId: string;
  readonly name: string;
  readonly dependsOn: readonly string[];
  readonly difficulty?: TaskDifficulty;
  readonly estimatedLines?: number;
  readonly status: TaskProgressStatus;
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
}

export interface ProgressSnapshot {
  readonly projectName: string;
  readonly runId: string;
  readonly currentStage: number;
  readonly stageLabel: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly wallTimeMs: number;
  readonly activeWorkers: number;
  readonly maxWorkers?: number;
  readonly tasksTotal: number;
  readonly tasksCompleted: number;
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
  readonly outputTokens: number;
  readonly cacheHitRate: number;
  readonly costUsd: number;
  readonly mergeQueueWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
  readonly safePoints: readonly SafePointSummary[];
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
}

export type ProgressSnapshotListener = (snapshot: ProgressSnapshot) => void;

export interface ProgressReporterOptions {
  readonly projectName: string;
  readonly runId: string;
  readonly maxWorkers?: number;
  readonly now?: () => number;
}

interface InternalTaskState {
  readonly unitId: string;
  readonly name: string;
  readonly dependsOn: readonly string[];
  readonly difficulty?: TaskDifficulty;
  readonly estimatedLines?: number;
  readonly status: TaskProgressStatus;
  readonly lastError?: string;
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

export class ProgressReporter {
  private readonly projectName: string;
  private readonly runId: string;
  private readonly maxWorkers?: number;
  private readonly nowFn: () => number;
  private readonly startedAtMs: number;
  private readonly startedAtIso: string;

  private currentStage = 0;
  private stageLabel = 'Stage 0: Index & Baseline';
  private activeWorkers = 0;
  private effectiveParallelWidth = 0;
  private serializationRatio = 0;

  private invocations = 0;
  private inputTokens = 0;
  private cachedTokens = 0;
  private outputTokens = 0;
  private costUsd = 0;

  private mergeQueueWaitMs = 0;
  private rebaseRetries = 0;
  private discardedCandidates = 0;

  private readonly unitMeta = new Map<string, InternalUnitMeta>();
  private readonly unitStatuses = new Map<string, UnitProgressStatus>();
  private readonly taskStatuses = new Map<string, InternalTaskState>();
  private readonly safePoints: SafePointSummary[] = [];
  private readonly listeners = new Set<ProgressSnapshotListener>();

  constructor(options: ProgressReporterOptions) {
    this.projectName = options.projectName;
    this.runId = options.runId;
    this.maxWorkers = options.maxWorkers;
    this.nowFn = options.now ?? (() => Date.now());
    this.startedAtMs = this.nowFn();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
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

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Never allow observability listeners to interrupt migration execution
      }
    }
  }

  setStage(stage: number, label: string): void {
    this.currentStage = stage;
    this.stageLabel = label;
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

  onTaskStarted(taskId: string, unitId: string): void {
    const prev = this.taskStatuses.get(taskId);
    this.taskStatuses.set(taskId, {
      unitId,
      name: prev?.name ?? taskId,
      dependsOn: prev?.dependsOn ?? [],
      ...(prev?.difficulty !== undefined ? { difficulty: prev.difficulty } : {}),
      ...(prev?.estimatedLines !== undefined ? { estimatedLines: prev.estimatedLines } : {}),
      status: 'running',
    });
    if (this.unitStatuses.get(unitId) === 'pending') {
      this.unitStatuses.set(unitId, 'in-progress');
    }
    this.activeWorkers += 1;
    this.emit();
  }

  onTaskCompleted(taskId: string, unitId: string): void {
    const prev = this.taskStatuses.get(taskId);
    if (prev?.status === 'running' && this.activeWorkers > 0) {
      this.activeWorkers -= 1;
    }
    this.taskStatuses.set(taskId, {
      unitId,
      name: prev?.name ?? taskId,
      dependsOn: prev?.dependsOn ?? [],
      ...(prev?.difficulty !== undefined ? { difficulty: prev.difficulty } : {}),
      ...(prev?.estimatedLines !== undefined ? { estimatedLines: prev.estimatedLines } : {}),
      status: 'integrated',
    });
    this.emit();
  }

  onTaskFailed(taskId: string, unitId: string, reason: string): void {
    const prev = this.taskStatuses.get(taskId);
    if (prev?.status === 'running' && this.activeWorkers > 0) {
      this.activeWorkers -= 1;
    }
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

  onUnitCertified(unitId: string, status: 'certified' | 'provisional' = 'certified'): void {
    this.unitStatuses.set(unitId, status);
    this.emit();
  }

  onUnitFailed(unitId: string): void {
    this.unitStatuses.set(unitId, 'failed');
    this.emit();
  }

  onSafePointRecorded(name: string, kind: SafePointKind): void {
    const recordedAt = new Date(this.nowFn()).toISOString();
    const existingIdx = this.safePoints.findIndex((sp) => sp.name === name);
    const entry: SafePointSummary = { name, kind, recordedAt };
    if (existingIdx >= 0) {
      this.safePoints[existingIdx] = entry;
    } else {
      this.safePoints.push(entry);
    }
    this.emit();
  }

  recordInvocation(record: Pick<InvocationRecord, 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'costUsd'>): void {
    this.invocations += 1;
    this.inputTokens += record.inputTokens;
    this.cachedTokens += record.cachedTokens;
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
        status: entry.status,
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
      currentStage: this.currentStage,
      stageLabel: this.stageLabel,
      startedAt: this.startedAtIso,
      updatedAt: new Date(nowMs).toISOString(),
      wallTimeMs: Math.max(0, nowMs - this.startedAtMs),
      activeWorkers: this.activeWorkers,
      ...(this.maxWorkers !== undefined ? { maxWorkers: this.maxWorkers } : {}),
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
      outputTokens: this.outputTokens,
      cacheHitRate,
      costUsd: round(this.costUsd, 6),
      mergeQueueWaitMs: this.mergeQueueWaitMs,
      rebaseRetries: this.rebaseRetries,
      discardedCandidates: this.discardedCandidates,
      safePoints: [...this.safePoints],
      units,
      tasks,
    };
  }

  formatSummary(): string {
    const s = this.getSnapshot();
    const pct = s.tasksTotal > 0 ? Math.round((s.tasksCompleted / s.tasksTotal) * 100) : 0;
    const cachePct = (s.cacheHitRate * 100).toFixed(1);
    const lines = [
      `[${s.projectName}] ${s.stageLabel} | Units: ${s.unitsCertified}/${s.unitsTotal} | Tasks: ${s.tasksCompleted}/${s.tasksTotal} (${pct}%)`,
      `Active workers: ${s.activeWorkers} | Cost: $${s.costUsd.toFixed(4)} | Cache hit: ${cachePct}% | Merge wait: ${s.mergeQueueWaitMs}ms (rebases: ${s.rebaseRetries})`,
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
      `- **Stage**: ${s.currentStage} (${s.stageLabel})`,
      `- **Updated**: ${s.updatedAt}`,
      `- **Wall Time**: ${(s.wallTimeMs / 1000).toFixed(1)}s`,
      `- **Active Workers**: ${s.activeWorkers}`,
      `- **Units Certified**: ${s.unitsCertified} / ${s.unitsTotal}`,
      `- **Tasks Integrated**: ${s.tasksCompleted} / ${s.tasksTotal} (running: ${s.tasksRunning}, failed: ${s.tasksFailed})`,
      `- **Effective Parallel Width**: ${s.effectiveParallelWidth} (serialization ratio: ${s.serializationRatio})`,
      `- **Billed Cost**: $${s.costUsd.toFixed(4)} (${s.invocations} invocations)`,
      `- **Tokens**: ${s.inputTokens} input (${s.cachedTokens} cached, ${cachePct}% cache hit), ${s.outputTokens} output`,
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

  async writeSnapshot(stateDir: string): Promise<{
    readonly markdownPath: string;
    readonly jsonPath: string;
    readonly htmlPath: string;
  }> {
    await ensureDir(stateDir);
    const snapshot = this.getSnapshot();
    const jsonPath = join(stateDir, 'progress.json');
    const markdownPath = join(stateDir, 'progress.md');
    const htmlPath = join(stateDir, 'progress.html');
    await Promise.all([
      writeJson(jsonPath, snapshot),
      atomicWrite(markdownPath, this.renderMarkdown()),
      atomicWrite(htmlPath, renderMigrationVisualizerHtml(snapshot)),
    ]);
    return { markdownPath, jsonPath, htmlPath };
  }
}
