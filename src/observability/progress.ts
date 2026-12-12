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
} from '../spec/contracts.js';
import type { MergeQueueMetrics } from '../workspace/merge-queue.js';
import type { RunLedger } from '../workspace/run-ledger.js';
import { atomicWrite, ensureDir, writeJson } from '../util/fs.js';

export type ProgressLedgerSource = Pick<
  RunLedger,
  'getRunMeta' | 'getCostSummary' | 'listSafePoints' | 'listUnits' | 'listTasks'
>;

const STAGE_LABELS: Readonly<Record<number, string>> = {
  0: 'Stage 0: Index & Baseline',
  1: 'Stage 1: Architect & Propose',
  2: 'Stage 2: Scaffold & Freeze DAG',
  3: 'Stage 3: Unit-Scoped DAG Build & Certification',
  4: 'Stage 4: Finalize & Certify',
};

export type TaskProgressStatus = 'pending' | 'running' | 'integrated' | 'failed';
export type UnitProgressStatus = 'pending' | 'in-progress' | 'certified' | 'failed';

export interface TaskProgressEntry {
  readonly taskId: string;
  readonly unitId: string;
  readonly status: TaskProgressStatus;
  readonly lastError?: string;
}

export interface UnitProgressEntry {
  readonly unitId: string;
  readonly name: string;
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
  readonly tasksTotal: number;
  readonly tasksCompleted: number;
  readonly tasksFailed: number;
  readonly tasksRunning: number;
  readonly unitsTotal: number;
  readonly unitsCertified: number;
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

export interface ProgressReporterOptions {
  readonly projectName: string;
  readonly runId: string;
  readonly now?: () => number;
  readonly startedAt?: string | number;
}

function round(value: number, decimals = 4): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

export class ProgressReporter {
  private readonly projectName: string;
  private readonly runId: string;
  private readonly nowFn: () => number;
  private startedAtMs: number;
  private startedAtIso: string;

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

  private readonly unitNames = new Map<string, string>();
  private readonly unitStatuses = new Map<string, UnitProgressStatus>();
  private readonly taskStatuses = new Map<string, { unitId: string; status: TaskProgressStatus; lastError?: string }>();
  private readonly safePoints: SafePointSummary[] = [];

  constructor(options: ProgressReporterOptions) {
    this.projectName = options.projectName;
    this.runId = options.runId;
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
    if (meta?.createdAt) {
      this.applyStartedAt(meta.createdAt);
    }

    const cost = ledger.getCostSummary();
    this.invocations = cost.invocations;
    this.inputTokens = cost.inputTokens;
    this.cachedTokens = cost.cachedTokens;
    this.outputTokens = cost.outputTokens;
    this.costUsd = cost.costUsd;

    const safePoints = ledger.listSafePoints();
    this.safePoints.length = 0;
    for (const sp of safePoints) {
      this.safePoints.push({
        name: sp.name,
        kind: sp.kind,
        recordedAt: sp.createdAt,
      });
    }

    this.activeWorkers = 0;
    for (const unit of ledger.listUnits()) {
      if (!this.unitNames.has(unit.unitId)) {
        this.unitNames.set(unit.unitId, unit.packageName ?? unit.unitId);
      }
      const status: UnitProgressStatus =
        unit.status === 'certified' || unit.status === 'provisional'
          ? 'certified'
          : unit.status === 'blocked' || unit.status === 'failed'
            ? 'failed'
            : 'pending';
      this.unitStatuses.set(unit.unitId, status);
    }

    for (const task of ledger.listTasks()) {
      const status: TaskProgressStatus =
        task.status === 'integrated'
          ? 'integrated'
          : task.status === 'failed'
            ? 'failed'
            : 'pending';
      this.taskStatuses.set(task.taskId, {
        unitId: task.unitId,
        status,
      });
      if (status === 'integrated' && this.unitStatuses.get(task.unitId) === 'pending') {
        this.unitStatuses.set(task.unitId, 'in-progress');
      }
    }

    if (options?.stage !== undefined) {
      this.setStage(options.stage, STAGE_LABELS[options.stage] ?? this.stageLabel);
      return;
    }

    const spNames = new Set(safePoints.map((sp) => sp.name));
    const hasCut = safePoints.some((sp) => sp.kind === 'cut');
    const hasUnitProgress = [...this.unitStatuses.values()].some((s) => s !== 'pending')
      || [...this.taskStatuses.values()].some((t) => t.status !== 'pending');
    if (spNames.has('final') || spNames.has('verified')) {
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

  setStage(stage: number, label: string): void {
    this.currentStage = stage;
    this.stageLabel = label;
  }

  setPlanSummary(plan: FrozenPlan): void {
    this.effectiveParallelWidth = plan.effectiveParallelWidth;
    this.serializationRatio = plan.serializationRatio;
    const validUnitIds = new Set(plan.units.map((u) => u.id));
    for (const id of [...this.unitNames.keys()]) {
      if (!validUnitIds.has(id)) {
        this.unitNames.delete(id);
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
      this.unitNames.set(unit.id, unit.name);
      if (!this.unitStatuses.has(unit.id)) {
        this.unitStatuses.set(unit.id, 'pending');
      }
    }
    for (const task of plan.tasks) {
      const existing = this.taskStatuses.get(task.id);
      if (!existing || existing.unitId !== task.unitId) {
        this.taskStatuses.set(task.id, { unitId: task.unitId, status: 'pending' });
      }
    }
  }

  setActiveWorkers(count: number): void {
    this.activeWorkers = Math.max(0, count);
  }

  onTaskStarted(taskId: string, unitId: string): void {
    this.taskStatuses.set(taskId, { unitId, status: 'running' });
    if (this.unitStatuses.get(unitId) === 'pending') {
      this.unitStatuses.set(unitId, 'in-progress');
    }
    this.activeWorkers += 1;
  }

  onTaskCompleted(taskId: string, unitId: string): void {
    const prev = this.taskStatuses.get(taskId);
    if (prev?.status === 'running' && this.activeWorkers > 0) {
      this.activeWorkers -= 1;
    }
    this.taskStatuses.set(taskId, { unitId, status: 'integrated' });
    if (this.unitStatuses.get(unitId) === 'pending') {
      this.unitStatuses.set(unitId, 'in-progress');
    }
  }

  onTaskFailed(taskId: string, unitId: string, reason: string): void {
    const prev = this.taskStatuses.get(taskId);
    if (prev?.status === 'running' && this.activeWorkers > 0) {
      this.activeWorkers -= 1;
    }
    this.taskStatuses.set(taskId, { unitId, status: 'failed', lastError: reason });
  }

  onUnitCertified(unitId: string): void {
    this.unitStatuses.set(unitId, 'certified');
  }

  onUnitFailed(unitId: string): void {
    this.unitStatuses.set(unitId, 'failed');
  }

  onSafePointRecorded(name: string, kind: SafePointKind, recordedAt?: string): void {
    const timestamp = recordedAt ?? new Date(this.nowFn()).toISOString();
    const existingIdx = this.safePoints.findIndex((sp) => sp.name === name);
    const entry: SafePointSummary = { name, kind, recordedAt: timestamp };
    if (existingIdx >= 0) {
      this.safePoints[existingIdx] = entry;
    } else {
      this.safePoints.push(entry);
    }
  }

  recordInvocation(record: Pick<InvocationRecord, 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'costUsd'>): void {
    this.invocations += 1;
    this.inputTokens += record.inputTokens;
    this.cachedTokens += record.cachedTokens;
    this.outputTokens += record.outputTokens;
    this.costUsd += record.costUsd;
  }

  updateMergeMetrics(metrics: Pick<MergeQueueMetrics, 'mergeQueueWaitMs' | 'rebaseRetries' | 'discardedCandidates'>): void {
    this.mergeQueueWaitMs = metrics.mergeQueueWaitMs;
    this.rebaseRetries = metrics.rebaseRetries;
    this.discardedCandidates = metrics.discardedCandidates;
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
    for (const [unitId, status] of [...this.unitStatuses.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (status === 'certified') unitsCertified += 1;
      units.push({
        unitId,
        name: this.unitNames.get(unitId) ?? unitId,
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
      tasksTotal: tasks.length,
      tasksCompleted,
      tasksFailed,
      tasksRunning,
      unitsTotal: units.length,
      unitsCertified,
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

    return lines.join('\n');
  }

  async writeSnapshot(stateDir: string): Promise<{ readonly markdownPath: string; readonly jsonPath: string }> {
    await ensureDir(stateDir);
    const snapshot = this.getSnapshot();
    const jsonPath = join(stateDir, 'progress.json');
    const markdownPath = join(stateDir, 'progress.md');
    await Promise.all([
      writeJson(jsonPath, snapshot),
      atomicWrite(markdownPath, this.renderMarkdown()),
    ]);
    return { markdownPath, jsonPath };
  }
}
