/**
 * Live HTTP + Server-Sent Events (SSE) visualization server for AAMF
 * migrations.
 *
 * Operates in two synchronized modes:
 * - **Embedded mode** (`aamf run --visualize` / `aamf resume --visualize`):
 *   subscribes directly to `ProgressReporter` for zero-latency live streaming.
 * - **Standalone watch mode** (`aamf visualize -c <config>`): watches
 *   `<stateDir>/progress.json` (with `run.db` + `plan/frozen-plan.json`
 *   fallback) so the live browser view always stays in sync with the progress
 *   documents on disk.
 *
 * @module observability/visualizer-server
 */

import { spawn } from 'node:child_process';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join, resolve } from 'node:path';
import type { FrozenPlan } from '../spec/contracts.js';
import { fileExists, readJson } from '../util/fs.js';
import { emptyUsageCoverage, RunLedger, type FlowSnapshotRow, type RunMetaRow } from '../workspace/run-ledger.js';
import {
  inspectRunLock,
  type InspectRunLockOptions,
  type RunLockInspection,
} from '../workspace/run-lock.js';
import {
  loadNodeDetail,
  loadRecentMigrationLogs,
} from './node-inspector.js';
import type {
  ProgressReporter,
  ProgressSnapshot,
  RunProcessStatus,
  TaskProgressEntry,
  TaskProgressStatus,
  UnitProgressEntry,
  UnitProgressStatus,
} from './progress.js';
import { reconcileStage4Snapshot } from './stage4-progress.js';
import {
  buildVisualizerPayload,
  createEmptyVisualizerPayload,
  renderVisualizerPayloadHtml,
  type VisualizerPayload,
} from './visualizer-html.js';

export const DEFAULT_VISUALIZER_HOST = '127.0.0.1';
export const DEFAULT_VISUALIZER_PORT = 4173;

export interface VisualizerServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface MigrationVisualizerServerOptions {
  /** In-process reporter for zero-latency embedded live streaming. */
  readonly reporter?: ProgressReporter;
  /** Migration state directory containing `progress.json`, `run.db`, and `plan/frozen-plan.json`. */
  readonly stateDir?: string;
  /** Optional explicit `frozen-plan.json` or `architecture-proposal.json` path to preview before running. */
  readonly planPath?: string;
  /** Project display name used before any snapshot exists on disk. */
  readonly projectName?: string;
  /** Configured worker concurrency cap displayed alongside active workers. */
  readonly maxWorkers?: number;
  /** Configured Stage 4 convergence round cap (`spec.verification.maxStage4Rounds`). */
  readonly maxStage4Rounds?: number;
  /** Bind host (defaults to loopback `127.0.0.1`). */
  readonly host?: string;
  /** Bind port (`0` selects an available OS port; defaults to `4173`). */
  readonly port?: number;
  /** Poll fallback interval (ms) in watch mode (defaults to `500`). */
  readonly pollIntervalMs?: number;
  /** SSE keep-alive heartbeat interval (ms) (defaults to `15000`). */
  readonly heartbeatIntervalMs?: number;
}

/**
 * Create a clean placeholder snapshot when the visualizer starts before the
 * migration has written its first progress snapshot.
 */
export function createWaitingSnapshot(
  projectName = 'migration',
  now: () => number = () => Date.now(),
): ProgressSnapshot {
  const iso = new Date(now()).toISOString();
  return {
    projectName,
    runId: 'waiting',
    runStatus: 'waiting',
    currentStage: 0,
    stageLabel: 'Waiting for migration run to start',
    startedAt: iso,
    updatedAt: iso,
    wallTimeMs: 0,
    activeWorkers: 0,
    tasksTotal: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
    tasksRunning: 0,
    unitsTotal: 0,
    unitsCertified: 0,
    unitsProvisional: 0,
    effectiveParallelWidth: 0,
    serializationRatio: 0,
    invocations: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    usageCoverage: emptyUsageCoverage(),
    costBasis: 'estimated',
    outputTokens: 0,
    cacheHitRate: 0,
    costUsd: 0,
    mergeQueueWaitMs: 0,
    rebaseRetries: 0,
    discardedCandidates: 0,
    safePoints: [],
    units: [],
    tasks: [],
  };
}

function mapLedgerTaskStatus(status: string): TaskProgressStatus {
  if (status === 'integrated') return 'integrated';
  if (status === 'running' || status === 'in-progress') return 'running';
  if (status === 'failed') return 'failed';
  return 'pending';
}

function mapLedgerUnitStatus(status: string, certStatus?: string): UnitProgressStatus {
  if (certStatus === 'provisional' || status === 'provisional') return 'provisional';
  if (certStatus === 'certified' || status === 'certified') return 'certified';
  if (status === 'failed' || status === 'blocked' || certStatus === 'blocked') return 'failed';
  if (status === 'running' || status === 'in-progress') return 'in-progress';
  return 'pending';
}

function inferStageFromLedger(
  safePointNames: ReadonlySet<string>,
  hasPlan: boolean,
  hasTaskProgress: boolean,
): { readonly stage: number; readonly label: string } {
  if (safePointNames.has('final') || safePointNames.has('verified')) {
    return { stage: 4, label: 'Stage 4: Finalize & Certify' };
  }
  if (hasTaskProgress || [...safePointNames].some((n) => n.startsWith('cut-'))) {
    return { stage: 3, label: 'Stage 3: Unit-Scoped DAG Build & Certification' };
  }
  if (safePointNames.has('skeleton') || hasPlan) {
    return { stage: 2, label: 'Stage 2: Scaffold & Freeze DAG' };
  }
  if (safePointNames.has('plan')) {
    return { stage: 1, label: 'Stage 1: Architect & Propose' };
  }
  return { stage: 0, label: 'Stage 0: Index & Baseline' };
}

/**
 * Normalize a `ProgressSnapshot` loaded from disk, filling in any missing
 * dependency or metadata fields from `FrozenPlan` when available.
 */
export function normalizeSnapshotWithPlan(
  raw: ProgressSnapshot,
  plan?: FrozenPlan,
): ProgressSnapshot {
  const planUnits = new Map(plan?.units.map((u) => [u.id, u]) ?? []);
  const planTasks = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);

  const units: UnitProgressEntry[] = (raw.units ?? []).map((u) => {
    const pu = planUnits.get(u.unitId);
    const targetPath = u.targetPath ?? pu?.targetPath;
    return {
      unitId: u.unitId,
      name: u.name || pu?.name || u.unitId,
      ...(targetPath !== undefined ? { targetPath } : {}),
      dependsOn: Array.isArray(u.dependsOn) && u.dependsOn.length > 0
        ? [...u.dependsOn]
        : [...(pu?.dependsOn ?? [])],
      status: u.status,
      totalTasks: u.totalTasks,
      completedTasks: u.completedTasks,
    };
  });

  const tasks: TaskProgressEntry[] = (raw.tasks ?? []).map((t) => {
    const pt = planTasks.get(t.taskId);
    const difficulty = t.difficulty ?? pt?.difficulty;
    const estimatedLines = t.estimatedLines ?? pt?.estimatedLines;
    return {
      taskId: t.taskId,
      unitId: t.unitId,
      name: t.name || pt?.name || t.taskId,
      dependsOn: Array.isArray(t.dependsOn) && t.dependsOn.length > 0
        ? [...t.dependsOn]
        : [...(pt?.dependsOn ?? [])],
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(estimatedLines !== undefined ? { estimatedLines } : {}),
      status: t.status,
      ...(t.lastError !== undefined ? { lastError: t.lastError } : {}),
    };
  });

  const unitsProvisional =
    raw.unitsProvisional ?? units.filter((u) => u.status === 'provisional').length;

  return {
    ...raw,
    costBasis: 'estimated',
    cacheWriteTokens: raw.cacheWriteTokens ?? 0,
    usageCoverage: raw.usageCoverage ?? { ...emptyUsageCoverage(), unknown: raw.invocations },
    unitsProvisional,
    units,
    tasks,
  };
}

async function readOptionalFrozenPlan(stateDir: string): Promise<FrozenPlan | undefined> {
  const planPath = join(stateDir, 'plan', 'frozen-plan.json');
  if (!(await fileExists(planPath))) return undefined;
  try {
    return await readJson<FrozenPlan>(planPath);
  } catch {
    return undefined;
  }
}

interface LatestFlowStatus {
  readonly status?: string;
  readonly error?: string;
  readonly updatedAt: string;
}

interface LedgerStatusContext {
  readonly meta?: RunMetaRow;
  readonly flow?: LatestFlowStatus;
}

export interface LoadSnapshotOptions extends InspectRunLockOptions {
  /** Configured Stage 4 convergence round cap (`spec.verification.maxStage4Rounds`). */
  readonly maxStage4Rounds?: number;
}

function parseFlowError(rawError: unknown): string | undefined {
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError.trim();
  }
  if (rawError && typeof rawError === 'object' && !Array.isArray(rawError)) {
    const msg = (rawError as Record<string, unknown>)['message'];
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg.trim();
    }
  }
  return undefined;
}

function extractLatestFlowStatus(
  rows: readonly FlowSnapshotRow[],
  generation?: number,
): LatestFlowStatus | undefined {
  if (rows.length === 0) return undefined;
  const matching =
    generation !== undefined ? rows.filter((r) => r.generation === generation) : rows;
  const candidates = matching.length > 0 ? matching : rows;
  const sorted = [...candidates].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const chosen = sorted[0];
  if (!chosen) return undefined;
  const snapObj =
    chosen.snapshot && typeof chosen.snapshot === 'object' && !Array.isArray(chosen.snapshot)
      ? (chosen.snapshot as Record<string, unknown>)
      : undefined;
  const status = typeof snapObj?.['status'] === 'string' ? snapObj['status'] : undefined;
  const error = parseFlowError(snapObj?.['error']);
  return {
    ...(status !== undefined ? { status } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt: chosen.updatedAt,
  };
}

function maxIsoTimestamp(a: string, b?: string): string {
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(tb) && (!Number.isFinite(ta) || tb > ta)) {
    return b;
  }
  return a;
}

function deriveFailureReason(snapshot: ProgressSnapshot): string | undefined {
  const failedUnits = snapshot.units.filter((u) => u.status === 'failed');
  if (failedUnits.length > 0) {
    const ids = failedUnits.slice(0, 4).map((u) => u.unitId).join(', ');
    const extra = failedUnits.length > 4 ? ` (+${failedUnits.length - 4} more)` : '';
    return `Unit${failedUnits.length > 1 ? 's' : ''} blocked/failed: ${ids}${extra}`;
  }
  const failedTasks = snapshot.tasks.filter((t) => t.status === 'failed');
  if (failedTasks.length > 0) {
    const firstWithError = failedTasks.find((t) => t.lastError);
    if (firstWithError?.lastError) {
      return `Task "${firstWithError.taskId}" failed: ${firstWithError.lastError}`;
    }
    const ids = failedTasks.slice(0, 4).map((t) => t.taskId).join(', ');
    const extra = failedTasks.length > 4 ? ` (+${failedTasks.length - 4} more)` : '';
    return `Task${failedTasks.length > 1 ? 's' : ''} failed: ${ids}${extra}`;
  }
  return undefined;
}

function reconcileRunLiveness(
  snapshot: ProgressSnapshot,
  lock: RunLockInspection,
  ledgerCtx: LedgerStatusContext,
  baselineUpdatedAt: string,
): ProgressSnapshot {
  const { runPid: _prevPid, runStatusReason: _prevReason, ...baseSnapshot } = snapshot;

  if (lock.state === 'active') {
    const pid = typeof lock.metadata.pid === 'number' ? lock.metadata.pid : undefined;
    return {
      ...baseSnapshot,
      runStatus: 'running',
      ...(pid !== undefined ? { runPid: pid } : {}),
    };
  }

  if (snapshot.runId === 'waiting') {
    return { ...baseSnapshot, runStatus: 'waiting' };
  }
  if (snapshot.runId === 'plan-preview') {
    return { ...baseSnapshot, runStatus: 'plan-preview' };
  }

  const { meta, flow } = ledgerCtx;
  const baselineMs = Date.parse(baselineUpdatedAt);
  const flowMs = flow ? Date.parse(flow.updatedAt) : Number.NaN;
  const isFlowCurrent =
    flow !== undefined
    && (!Number.isFinite(baselineMs) || (Number.isFinite(flowMs) && flowMs + 5_000 >= baselineMs));

  const hasFinalSafePoint = snapshot.safePoints.some((sp) => sp.name === 'final');
  const failedReason = deriveFailureReason(snapshot);

  let runStatus: RunProcessStatus;
  let runStatusReason: string | undefined;

  if (lock.state === 'stale') {
    const pidLabel = typeof lock.metadata.pid === 'number' ? ` (PID ${lock.metadata.pid})` : '';
    const staleMsg = `Migration process${pidLabel} exited unexpectedly (stale run.lock)`;
    if (
      meta?.status === 'failed'
      || (isFlowCurrent && flow?.status === 'failed')
      || snapshot.runStatus === 'failed'
    ) {
      runStatus = 'failed';
      runStatusReason =
        (isFlowCurrent ? flow?.error : undefined)
        ?? snapshot.runStatusReason
        ?? failedReason
        ?? staleMsg;
    } else {
      runStatus = 'stopped';
      runStatusReason = staleMsg;
    }
  } else if (
    meta?.status === 'completed'
    || hasFinalSafePoint
    || snapshot.runStatus === 'completed'
  ) {
    runStatus = 'completed';
    runStatusReason = snapshot.runStatusReason;
  } else if (
    meta?.status === 'failed'
    || (isFlowCurrent && flow?.status === 'failed')
    || snapshot.runStatus === 'failed'
  ) {
    runStatus = 'failed';
    runStatusReason =
      (isFlowCurrent ? flow?.error : undefined)
      ?? snapshot.runStatusReason
      ?? failedReason
      ?? 'Migration exited with failure';
  } else if (
    meta?.status === 'cancelled'
    || (isFlowCurrent && flow?.status === 'cancelled')
  ) {
    runStatus = 'stopped';
    runStatusReason = snapshot.runStatusReason ?? 'Migration run was cancelled';
  } else if (isFlowCurrent && flow?.status === 'completed') {
    runStatus = 'stopped';
    runStatusReason =
      snapshot.runStatusReason ?? 'Migration stopped cleanly at configured stage boundary';
  } else if (failedReason !== undefined) {
    runStatus = 'failed';
    runStatusReason = snapshot.runStatusReason ?? failedReason;
  } else {
    runStatus = 'stopped';
    runStatusReason =
      snapshot.runStatusReason ?? 'No active migration process detected (run.lock absent)';
  }

  const tasks: TaskProgressEntry[] = snapshot.tasks.map((t) =>
    t.status === 'running' ? { ...t, status: 'pending' } : t,
  );

  return {
    ...baseSnapshot,
    runStatus,
    ...(runStatusReason !== undefined ? { runStatusReason } : {}),
    activeWorkers: 0,
    tasksRunning: 0,
    tasks,
  };
}

function synthesizeSnapshotFromLedger(
  dbPath: string,
  projectName: string,
  plan?: FrozenPlan,
): { readonly snapshot: ProgressSnapshot; readonly ledgerCtx: LedgerStatusContext; readonly baselineUpdatedAt: string } | undefined {
  const ledger = new RunLedger(dbPath, { readOnly: true });
  try {
    const meta = ledger.getRunMeta();
    if (!meta) return undefined;

    const unitRows = ledger.listUnits();
    const taskRows = ledger.listTasks();
    const safePoints = ledger.listSafePoints();
    const cost = ledger.getCostSummary();
    const flow = extractLatestFlowStatus(ledger.listFlowSnapshots(), meta.generation);

    const unitRowById = new Map(unitRows.map((u) => [u.unitId, u]));
    const taskRowById = new Map(taskRows.map((t) => [t.taskId, t]));

    const allTaskIds = new Set<string>([
      ...(plan?.tasks.map((t) => t.id) ?? []),
      ...taskRows.map((t) => t.taskId),
    ]);
    const planTaskById = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);
    const planUnitById = new Map(plan?.units.map((u) => [u.id, u]) ?? []);

    const tasks: TaskProgressEntry[] = [...allTaskIds]
      .sort((a, b) => a.localeCompare(b))
      .map((taskId) => {
        const pt = planTaskById.get(taskId);
        const row = taskRowById.get(taskId);
        const status = row ? mapLedgerTaskStatus(row.status) : 'pending';
        return {
          taskId,
          unitId: row?.unitId ?? pt?.unitId ?? 'unknown',
          name: pt?.name ?? taskId,
          dependsOn: [...(pt?.dependsOn ?? row?.dependsOn ?? [])],
          ...(pt?.difficulty !== undefined ? { difficulty: pt.difficulty } : {}),
          ...(pt?.estimatedLines !== undefined ? { estimatedLines: pt.estimatedLines } : {}),
          status,
        };
      });

    const unitTotals = new Map<string, number>();
    const unitCompleted = new Map<string, number>();
    for (const t of tasks) {
      unitTotals.set(t.unitId, (unitTotals.get(t.unitId) ?? 0) + 1);
      if (t.status === 'integrated') {
        unitCompleted.set(t.unitId, (unitCompleted.get(t.unitId) ?? 0) + 1);
      }
    }

    const allUnitIds = new Set<string>([
      ...(plan?.units.map((u) => u.id) ?? []),
      ...unitRows.map((u) => u.unitId),
    ]);
    const units: UnitProgressEntry[] = [...allUnitIds]
      .sort((a, b) => a.localeCompare(b))
      .map((unitId) => {
        const pu = planUnitById.get(unitId);
        const row = unitRowById.get(unitId);
        const status = row ? mapLedgerUnitStatus(row.status, row.cert?.status) : 'pending';
        const targetPath = row?.targetPath ?? pu?.targetPath;
        return {
          unitId,
          name: pu?.name ?? unitId,
          ...(targetPath !== undefined ? { targetPath } : {}),
          dependsOn: [...(pu?.dependsOn ?? [])],
          status,
          totalTasks: unitTotals.get(unitId) ?? 0,
          completedTasks: unitCompleted.get(unitId) ?? 0,
        };
      });

    const tasksCompleted = tasks.filter((t) => t.status === 'integrated').length;
    const tasksFailed = tasks.filter((t) => t.status === 'failed').length;
    const tasksRunning = tasks.filter((t) => t.status === 'running').length;
    const unitsCertified = units.filter((u) => u.status === 'certified').length;
    const unitsProvisional = units.filter((u) => u.status === 'provisional').length;

    const spNames = new Set(safePoints.map((sp) => sp.name));
    const inferred = inferStageFromLedger(
      spNames,
      plan !== undefined || tasks.length > 0,
      tasksCompleted > 0 || tasksRunning > 0 || tasksFailed > 0,
    );

    const updatedAt = maxIsoTimestamp(meta.updatedAt, flow?.updatedAt);
    const wallTimeMs = Math.max(0, Date.parse(updatedAt) - Date.parse(meta.createdAt));
    const cacheHitRate =
      cost.inputTokens > 0
        ? Math.round((cost.cachedTokens / cost.inputTokens) * 10_000) / 10_000
        : 0;

    return {
      snapshot: {
        projectName,
        runId: meta.runId,
        currentStage: inferred.stage,
        stageLabel: inferred.label,
        startedAt: meta.createdAt,
        updatedAt,
        wallTimeMs,
        activeWorkers: tasksRunning,
        tasksTotal: tasks.length,
        tasksCompleted,
        tasksFailed,
        tasksRunning,
        unitsTotal: units.length,
        unitsCertified,
        unitsProvisional,
        effectiveParallelWidth: plan?.effectiveParallelWidth ?? 0,
        serializationRatio: plan?.serializationRatio ?? 0,
        invocations: cost.invocations,
        inputTokens: cost.inputTokens,
        cachedTokens: cost.cachedTokens,
        cacheWriteTokens: cost.cacheWriteTokens,
        usageCoverage: cost.usageCoverage,
        costBasis: 'estimated',
        outputTokens: cost.outputTokens,
        cacheHitRate,
        costUsd: Math.round(cost.costUsd * 1_000_000) / 1_000_000,
        mergeQueueWaitMs: 0,
        rebaseRetries: 0,
        discardedCandidates: 0,
        safePoints: safePoints.map((sp) => ({
          name: sp.name,
          kind: sp.kind,
          recordedAt: sp.createdAt,
        })),
        units,
        tasks,
      },
      ledgerCtx: { meta, ...(flow !== undefined ? { flow } : {}) },
      baselineUpdatedAt: meta.updatedAt,
    };
  } finally {
    ledger.close();
  }
}

function enrichSnapshotFromLedger(
  snapshot: ProgressSnapshot,
  dbPath: string,
): { readonly snapshot: ProgressSnapshot; readonly ledgerCtx: LedgerStatusContext } {
  const ledger = new RunLedger(dbPath, { readOnly: true });
  try {
    const meta = ledger.getRunMeta();
    const flow = extractLatestFlowStatus(ledger.listFlowSnapshots(), meta?.generation);
    const ledgerSafePoints = ledger.listSafePoints().map((sp) => ({
      name: sp.name,
      kind: sp.kind,
      recordedAt: sp.createdAt,
    }));
    const safePoints =
      ledgerSafePoints.length > snapshot.safePoints.length
        ? ledgerSafePoints
        : snapshot.safePoints;

    const ledgerTasks = new Map(ledger.listTasks().map((t) => [t.taskId, t]));
    const unitCompleted = new Map<string, number>();
    let tasksCompleted = 0;
    let tasksFailed = 0;
    let tasksRunning = 0;
    const tasks: TaskProgressEntry[] = snapshot.tasks.map((t) => {
      const row = ledgerTasks.get(t.taskId);
      let status: TaskProgressStatus = t.status;
      if (row) {
        if (row.status === 'integrated') status = 'integrated';
        else if (row.status === 'failed') status = 'failed';
      }
      if (status === 'integrated') {
        tasksCompleted += 1;
        unitCompleted.set(t.unitId, (unitCompleted.get(t.unitId) ?? 0) + 1);
      } else if (status === 'failed') {
        tasksFailed += 1;
      } else if (status === 'running') {
        tasksRunning += 1;
      }
      return status === t.status ? t : { ...t, status };
    });

    const ledgerUnits = new Map(ledger.listUnits().map((u) => [u.unitId, u]));
    let unitsCertified = 0;
    let unitsProvisional = 0;
    const units: UnitProgressEntry[] = snapshot.units.map((u) => {
      const row = ledgerUnits.get(u.unitId);
      let status: UnitProgressStatus = u.status;
      if (row) {
        if (row.status === 'blocked' || row.status === 'failed' || row.cert?.status === 'blocked') {
          status = 'failed';
        } else if (row.cert?.status === 'provisional' || row.status === 'provisional') {
          status = 'provisional';
        } else if (row.cert?.status === 'certified' || row.status === 'certified') {
          status = 'certified';
        }
      }
      if (status === 'certified') unitsCertified += 1;
      else if (status === 'provisional') unitsProvisional += 1;
      const completedTasks = Math.max(u.completedTasks, unitCompleted.get(u.unitId) ?? 0);
      return status === u.status && completedTasks === u.completedTasks
        ? u
        : { ...u, status, completedTasks };
    });

    const cost = ledger.getCostSummary();
    const useLedgerUsage = meta?.runId === snapshot.runId;
    const invocations = useLedgerUsage ? cost.invocations : snapshot.invocations;
    const inputTokens = useLedgerUsage ? cost.inputTokens : snapshot.inputTokens;
    const cachedTokens = useLedgerUsage ? cost.cachedTokens : snapshot.cachedTokens;
    const outputTokens = useLedgerUsage ? cost.outputTokens : snapshot.outputTokens;
    const costUsd = useLedgerUsage
      ? Math.round(cost.costUsd * 1_000_000) / 1_000_000
      : snapshot.costUsd;
    const cacheHitRate = useLedgerUsage
      ? inputTokens > 0
        ? Math.round((cachedTokens / inputTokens) * 10_000) / 10_000
        : 0
      : snapshot.cacheHitRate;

    const updatedAt = maxIsoTimestamp(
      maxIsoTimestamp(snapshot.updatedAt, meta?.updatedAt),
      flow?.updatedAt,
    );
    const computedWall = Date.parse(updatedAt) - Date.parse(snapshot.startedAt);
    const wallTimeMs = Number.isFinite(computedWall)
      ? Math.max(snapshot.wallTimeMs, computedWall)
      : snapshot.wallTimeMs;

    return {
      snapshot: {
        ...snapshot,
        updatedAt,
        wallTimeMs,
        invocations,
        inputTokens,
        cachedTokens,
        cacheWriteTokens: useLedgerUsage ? cost.cacheWriteTokens : snapshot.cacheWriteTokens,
        usageCoverage: useLedgerUsage ? cost.usageCoverage : snapshot.usageCoverage,
        outputTokens,
        cacheHitRate,
        costUsd,
        tasksCompleted,
        tasksFailed,
        tasksRunning,
        safePoints,
        units,
        tasks,
        unitsCertified,
        unitsProvisional,
      },
      ledgerCtx: {
        ...(meta !== undefined ? { meta } : {}),
        ...(flow !== undefined ? { flow } : {}),
      },
    };
  } catch {
    return { snapshot, ledgerCtx: {} };
  } finally {
    ledger.close();
  }
}

interface PlanPreviewFile {
  readonly units?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly targetPath?: string;
    readonly dependsOn?: readonly string[];
  }[];
  readonly tasks?: readonly {
    readonly id: string;
    readonly unitId: string;
    readonly name?: string;
    readonly dependsOn?: readonly string[];
    readonly difficulty?: TaskProgressEntry['difficulty'];
    readonly estimatedLines?: number;
  }[];
  readonly effectiveParallelWidth?: number;
  readonly serializationRatio?: number;
  readonly createdAt?: string;
}

function buildSnapshotFromPlanObject(
  planObj: PlanPreviewFile,
  projectName: string,
): ProgressSnapshot {
  const base = createWaitingSnapshot(projectName);
  const rawUnits = Array.isArray(planObj.units) ? planObj.units : [];
  const rawTasks = Array.isArray(planObj.tasks) ? planObj.tasks : [];

  const unitTaskCounts = new Map<string, number>();
  const tasks: TaskProgressEntry[] = rawTasks
    .map((t) => {
      unitTaskCounts.set(t.unitId, (unitTaskCounts.get(t.unitId) ?? 0) + 1);
      return {
        taskId: t.id,
        unitId: t.unitId,
        name: t.name ?? t.id,
        dependsOn: Array.isArray(t.dependsOn) ? [...t.dependsOn] : [],
        ...(t.difficulty !== undefined ? { difficulty: t.difficulty } : {}),
        ...(t.estimatedLines !== undefined ? { estimatedLines: t.estimatedLines } : {}),
        status: 'pending' as const,
      };
    })
    .sort((a, b) => a.taskId.localeCompare(b.taskId));

  const units: UnitProgressEntry[] = rawUnits
    .map((u) => ({
      unitId: u.id,
      name: u.name ?? u.id,
      ...(u.targetPath !== undefined ? { targetPath: u.targetPath } : {}),
      dependsOn: Array.isArray(u.dependsOn) ? [...u.dependsOn] : [],
      status: 'pending' as const,
      totalTasks: unitTaskCounts.get(u.id) ?? 0,
      completedTasks: 0,
    }))
    .sort((a, b) => a.unitId.localeCompare(b.unitId));

  const hasTasks = tasks.length > 0;
  return {
    ...base,
    runId: 'plan-preview',
    runStatus: 'plan-preview',
    currentStage: hasTasks ? 2 : 1,
    stageLabel: hasTasks
      ? 'Plan Preview — Frozen Task DAG (Ready to Start)'
      : 'Plan Preview — Architecture Proposal',
    updatedAt: planObj.createdAt ?? base.updatedAt,
    tasksTotal: tasks.length,
    unitsTotal: units.length,
    effectiveParallelWidth: planObj.effectiveParallelWidth ?? 0,
    serializationRatio: planObj.serializationRatio ?? 0,
    units,
    tasks,
  };
}

/**
 * Load a pre-migration visualization snapshot directly from a `frozen-plan.json`
 * or `architecture-proposal.json` file so operators can inspect the full plan
 * before starting Stage 3 execution.
 */
export async function loadSnapshotFromPlanFile(
  planPath: string,
  projectName = 'migration',
): Promise<ProgressSnapshot> {
  const resolvedPath = resolve(planPath);
  const raw = await readJson<PlanPreviewFile>(resolvedPath);
  return buildSnapshotFromPlanObject(raw, projectName);
}

async function readOptionalProposal(stateDir: string): Promise<PlanPreviewFile | undefined> {
  const proposalPath = join(stateDir, 'plan', 'architecture-proposal.json');
  if (!(await fileExists(proposalPath))) return undefined;
  try {
    return await readJson<PlanPreviewFile>(proposalPath);
  } catch {
    return undefined;
  }
}

/**
 * Load the latest `ProgressSnapshot` from an AAMF state directory, preferring
 * `<stateDir>/progress.json` (kept in sync with `progress.md` and
 * `progress.html`), falling back to `<stateDir>/run.db`, and finally to
 * pre-execution plan artifacts (`plan/frozen-plan.json` or
 * `plan/architecture-proposal.json`).
 */
export async function loadSnapshotFromStateDir(
  stateDir: string,
  fallbackProjectName = 'migration',
  options: LoadSnapshotOptions = {},
): Promise<ProgressSnapshot | undefined> {
  const resolvedDir = resolve(stateDir);
  const [plan, lock] = await Promise.all([
    readOptionalFrozenPlan(resolvedDir),
    inspectRunLock(join(resolvedDir, 'run.lock'), options),
  ]);
  const lockAcquiredAt = lock.state === 'active' ? (lock.metadata.acquiredAt ?? null) : null;
  const progressJsonPath = join(resolvedDir, 'progress.json');
  const dbPath = join(resolvedDir, 'run.db');

  if (await fileExists(progressJsonPath)) {
    try {
      const raw = await readJson<ProgressSnapshot>(progressJsonPath);
      const baselineUpdatedAt = raw.updatedAt;
      let normalized = normalizeSnapshotWithPlan(raw, plan);
      if (normalized.units.length === 0 && normalized.tasks.length === 0) {
        const previewSource = plan ?? (await readOptionalProposal(resolvedDir));
        if (previewSource) {
          const preview = buildSnapshotFromPlanObject(previewSource, normalized.projectName);
          normalized = {
            ...normalized,
            units: preview.units,
            tasks: preview.tasks,
            unitsTotal: preview.unitsTotal,
            tasksTotal: preview.tasksTotal,
            effectiveParallelWidth: preview.effectiveParallelWidth || normalized.effectiveParallelWidth,
            serializationRatio: preview.serializationRatio || normalized.serializationRatio,
          };
        }
      }
      if (await fileExists(dbPath)) {
        const enriched = enrichSnapshotFromLedger(normalized, dbPath);
        const reconciled = reconcileRunLiveness(
          enriched.snapshot,
          lock,
          enriched.ledgerCtx,
          baselineUpdatedAt,
        );
        return reconcileStage4Snapshot(reconciled, {
          stateDir: resolvedDir,
          dbPath,
          maxStage4Rounds: options.maxStage4Rounds,
          lockAcquiredAt,
        });
      }
      const reconciled = reconcileRunLiveness(normalized, lock, {}, baselineUpdatedAt);
      return reconcileStage4Snapshot(reconciled, {
        stateDir: resolvedDir,
        dbPath,
        maxStage4Rounds: options.maxStage4Rounds,
        lockAcquiredAt,
      });
    } catch {
      // Transient partial read during atomic rename — fall through to retry/ledger
    }
  }

  if (await fileExists(dbPath)) {
    try {
      const fromDb = synthesizeSnapshotFromLedger(dbPath, fallbackProjectName, plan);
      if (fromDb) {
        let snap = fromDb.snapshot;
        if (snap.units.length === 0 && snap.tasks.length === 0) {
          const proposal = await readOptionalProposal(resolvedDir);
          if (proposal) {
            const preview = buildSnapshotFromPlanObject(proposal, fallbackProjectName);
            snap = { ...snap, units: preview.units, unitsTotal: preview.unitsTotal };
          }
        }
        const reconciled = reconcileRunLiveness(
          snap,
          lock,
          fromDb.ledgerCtx,
          fromDb.baselineUpdatedAt,
        );
        return reconcileStage4Snapshot(reconciled, {
          stateDir: resolvedDir,
          dbPath,
          maxStage4Rounds: options.maxStage4Rounds,
          lockAcquiredAt,
        });
      }
    } catch {
      // Fall through to plan preview files
    }
  }

  if (plan) {
    const preview = buildSnapshotFromPlanObject(plan, fallbackProjectName);
    return reconcileRunLiveness(preview, lock, {}, preview.updatedAt);
  }
  const proposal = await readOptionalProposal(resolvedDir);
  if (proposal) {
    const preview = buildSnapshotFromPlanObject(proposal, fallbackProjectName);
    return reconcileRunLiveness(preview, lock, {}, preview.updatedAt);
  }

  if (lock.state === 'active') {
    const starting = createWaitingSnapshot(lock.metadata.projectName ?? fallbackProjectName);
    return reconcileRunLiveness(
      {
        ...starting,
        runId: lock.metadata.runId ?? 'starting',
        stageLabel: 'Stage 0: Index & Baseline',
      },
      lock,
      {},
      starting.updatedAt,
    );
  }

  return undefined;
}

/**
 * Best-effort cross-platform browser launcher for `aamf visualize --open`.
 */
export function openVisualizerInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
): boolean {
  try {
    const [cmd, args]: [string, string[]] =
      platform === 'darwin'
        ? ['open', [url]]
        : platform === 'win32'
          ? ['cmd', ['/c', 'start', '', url]]
          : ['xdg-open', [url]];
    const child = spawnFn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export class MigrationVisualizerServer {
  private readonly reporter?: ProgressReporter;
  private readonly stateDir?: string;
  private readonly planPath?: string;
  private readonly projectName: string;
  private readonly maxWorkers?: number;
  private readonly maxStage4Rounds?: number;
  private readonly host: string;
  private readonly port: number;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;

  private server?: Server;
  private address?: VisualizerServerAddress;
  private unsubscribe?: () => void;
  private fsWatcher?: FSWatcher;
  private pollTimer?: ReturnType<typeof setInterval>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private refreshInFlight = false;
  private broadcastQueue: Promise<void> = Promise.resolve();

  private readonly clients = new Set<ServerResponse>();
  private currentSnapshot: ProgressSnapshot;
  private currentPayload: VisualizerPayload;
  private lastPayloadJson = '';

  constructor(options: MigrationVisualizerServerOptions = {}) {
    this.reporter = options.reporter;
    this.stateDir = options.stateDir ? resolve(options.stateDir) : undefined;
    this.planPath = options.planPath ? resolve(options.planPath) : undefined;
    this.projectName = options.projectName ?? 'migration';
    this.maxWorkers = options.maxWorkers;
    this.maxStage4Rounds = options.maxStage4Rounds;
    this.host = options.host ?? DEFAULT_VISUALIZER_HOST;
    this.port = options.port ?? DEFAULT_VISUALIZER_PORT;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.currentSnapshot = this.withMaxWorkers(
      options.reporter
        ? options.reporter.getSnapshot()
        : createWaitingSnapshot(this.projectName),
    );
    this.currentPayload = createEmptyVisualizerPayload(this.currentSnapshot);
    this.lastPayloadJson = JSON.stringify(this.currentPayload);
  }

  private withMaxWorkers(snapshot: ProgressSnapshot): ProgressSnapshot {
    if (this.maxWorkers === undefined || snapshot.maxWorkers !== undefined) {
      return snapshot;
    }
    return { ...snapshot, maxWorkers: this.maxWorkers };
  }

  getAddress(): VisualizerServerAddress | undefined {
    return this.address;
  }

  getCurrentSnapshot(): ProgressSnapshot {
    return this.currentSnapshot;
  }

  private async applyPayload(snapshot: ProgressSnapshot, emitSse: boolean): Promise<void> {
    let normalized = this.withMaxWorkers(snapshot);
    if (this.reporter && this.stateDir && normalized.currentStage >= 4) {
      if (normalized.stage4 === undefined) {
        normalized = await reconcileStage4Snapshot(normalized, {
          stateDir: this.stateDir,
          maxStage4Rounds: this.maxStage4Rounds,
        });
      } else if (normalized.stage4.maxRounds === undefined && this.maxStage4Rounds !== undefined) {
        normalized = {
          ...normalized,
          stage4: { ...normalized.stage4, maxRounds: this.maxStage4Rounds },
        };
      }
    }
    const payload = await buildVisualizerPayload(normalized);
    const payloadJson = JSON.stringify(payload);
    if (payloadJson === this.lastPayloadJson) return;
    this.currentSnapshot = normalized;
    this.currentPayload = payload;
    this.lastPayloadJson = payloadJson;

    if (!emitSse) return;
    const frame = `event: snapshot\ndata: ${payloadJson}\n\n`;
    for (const res of [...this.clients]) {
      if (res.writableEnded || res.destroyed) {
        this.clients.delete(res);
        continue;
      }
      res.write(frame);
    }
  }

  /**
   * Push a new snapshot to all connected SSE clients (deduplicating identical
   * payloads and preserving FIFO order across async ELK layout passes).
   */
  broadcast(snapshot: ProgressSnapshot): void {
    this.broadcastQueue = this.broadcastQueue
      .then(() => this.applyPayload(snapshot, true))
      .catch(() => undefined);
  }

  /**
   * Start listening for HTTP + SSE connections and attach live telemetry hooks.
   */
  async start(): Promise<VisualizerServerAddress> {
    if (this.address) return this.address;

    let initialSnapshot = this.currentSnapshot;
    if (this.reporter) {
      initialSnapshot = this.reporter.getSnapshot();
      this.unsubscribe = this.reporter.subscribe((snap) => this.broadcast(snap));
    } else if (this.planPath) {
      initialSnapshot = await loadSnapshotFromPlanFile(this.planPath, this.projectName);
    } else if (this.stateDir) {
      initialSnapshot =
        (await loadSnapshotFromStateDir(this.stateDir, this.projectName, {
          maxStage4Rounds: this.maxStage4Rounds,
        }))
        ?? this.currentSnapshot;
      this.attachStateDirWatch();
    }
    await this.applyPayload(initialSnapshot, false);

    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(this.port, this.host, () => {
        server.off('error', rejectPromise);
        resolvePromise();
      });
    });

    const bound = server.address();
    const actualPort = typeof bound === 'object' && bound ? bound.port : this.port;
    const hostForUrl = this.host.includes(':') ? `[${this.host}]` : this.host;
    this.address = {
      host: this.host,
      port: actualPort,
      url: `http://${hostForUrl}:${actualPort}`,
    };

    this.heartbeatTimer = setInterval(() => {
      for (const res of [...this.clients]) {
        if (res.writableEnded || res.destroyed) {
          this.clients.delete(res);
        } else {
          res.write(': ping\n\n');
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    return this.address;
  }

  /**
   * Stop watching, disconnect all SSE clients, and close the HTTP server.
   */
  async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;

    this.fsWatcher?.close();
    this.fsWatcher = undefined;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }

    for (const res of [...this.clients]) {
      res.end();
    }
    this.clients.clear();

    const server = this.server;
    this.server = undefined;
    this.address = undefined;
    if (server) {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    }
  }

  private attachStateDirWatch(): void {
    const dir = this.stateDir;
    if (!dir) return;

    const tryWatch = (): void => {
      if (this.fsWatcher || !existsSync(dir)) return;
      try {
        this.fsWatcher = watch(dir, (_eventType, filename) => {
          if (
            !filename
            || filename === 'progress.json'
            || filename === 'run.db'
            || filename === 'run.db-wal'
            || filename === 'run.lock'
          ) {
            void this.refreshFromDisk();
          }
        });
        this.fsWatcher.on('error', () => {
          this.fsWatcher?.close();
          this.fsWatcher = undefined;
        });
      } catch {
        // Fallback polling continues cleanly if OS watchers are unavailable
      }
    };

    tryWatch();
    this.pollTimer = setInterval(() => {
      tryWatch();
      void this.refreshFromDisk();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  private async refreshFromDisk(): Promise<void> {
    if (!this.stateDir || this.refreshInFlight) return;
    this.refreshInFlight = true;
    try {
      const next = await loadSnapshotFromStateDir(this.stateDir, this.projectName, {
        maxStage4Rounds: this.maxStage4Rounds,
      });
      if (next) {
        this.broadcast(next);
      }
    } finally {
      this.refreshInFlight = false;
    }
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const path = rawUrl.split('?')[0] ?? '/';

    if (method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    if (path === '/' || path === '/index.html') {
      const html = renderVisualizerPayloadHtml(this.currentPayload, {
        liveEndpoint: '/api/events',
        pollEndpoint: '/api/snapshot',
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (path === '/api/snapshot') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(this.lastPayloadJson);
      return;
    }

    if (path === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.flushHeaders();
      res.write(`event: snapshot\ndata: ${this.lastPayloadJson}\n\n`);
      this.clients.add(res);
      req.on('close', () => {
        this.clients.delete(res);
      });
      return;
    }

    if (path === '/health') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: true, clients: this.clients.size }));
      return;
    }

    if (path === '/api/logs') {
      void this.handleLogsRequest(res);
      return;
    }

    const nodeMatch = /^\/api\/node\/(tasks|units)\/(.+)$/.exec(path);
    if (nodeMatch) {
      const mode = nodeMatch[1] as 'tasks' | 'units';
      let nodeId: string;
      try {
        nodeId = decodeURIComponent(nodeMatch[2]!);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid node ID encoding' }));
        return;
      }
      const query = rawUrl.includes('?') ? new URLSearchParams(rawUrl.slice(rawUrl.indexOf('?') + 1)) : undefined;
      const invocationId = query?.get('invocation') || undefined;
      void this.handleNodeDetailRequest(mode, nodeId, invocationId, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private async handleLogsRequest(res: ServerResponse): Promise<void> {
    const logs = this.stateDir ? await loadRecentMigrationLogs(this.stateDir, 150) : [];
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ logs }));
  }

  private async handleNodeDetailRequest(
    mode: 'tasks' | 'units',
    nodeId: string,
    invocationId: string | undefined,
    res: ServerResponse,
  ): Promise<void> {
    const detail = this.stateDir
      ? await loadNodeDetail(this.stateDir, mode, nodeId, invocationId)
      : {
        mode,
        nodeId,
        invocations: [],
        outputFormatted: '',
        outputRaw: '',
        outputTruncated: false,
        attempts: [],
        gates: [],
        logs: [],
      };
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(detail));
  }
}
