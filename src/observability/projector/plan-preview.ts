/**
 * Pre-execution plan preview snapshot builder and fallback snapshot
 * projection when `run.db` is not yet initialized.
 *
 * @module observability/projector/plan-preview
 */

import type { WideUnitModeThresholds } from "../../analysis/index.js";
import type { FrozenPlan } from "../../spec/contracts.js";
import type { RunLockInspection } from "../../workspace/run-lock.js";
import type { LedgerAvailability } from "../ledger-availability.js";
import type { AgentMetaFileEntry } from "../node-inspector.js";
import {
  isSyntheticLifecycleTaskId,
  normalizeSnapshotMetering,
  type ActiveAgentSummary,
  type ProgressSnapshot,
  type TaskProgressEntry,
  type TaskProgressStatus,
  type UnitProgressEntry,
} from "../progress-types.js";
import {
  PROGRESS_JSON_LOCK_GRACE_MS,
  STAGE_META,
  resolveRunLivenessStatus,
  type InternalProjectRunStateResult,
} from "./ledger-health.js";
import { projectActiveAgents } from "./session-projection.js";
import { buildStageSummaries } from "./stage-projection.js";
import type { PlanPreviewFile, PlanWideUnitOptions } from "./types.js";

export function buildPlanPreviewSnapshot(
  planObj: PlanPreviewFile,
  projectName: string,
  nowIso: string = new Date().toISOString(),
  wideUnitOptions?: PlanWideUnitOptions,
): ProgressSnapshot {
  const wideUnitThresholds = wideUnitOptions?.wideUnitThresholds ?? wideUnitOptions?.wideUnit ?? wideUnitOptions;
  const wideUnit = wideUnitOptions?.wideUnit ?? planObj.wideUnit;
  const rawUnits = Array.isArray(planObj.units) ? planObj.units : [];
  const rawTasks = (Array.isArray(planObj.tasks) ? planObj.tasks : []).filter(
    (t) => !isSyntheticLifecycleTaskId(t.id),
  );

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
        ...(t.ownedPaths !== undefined ? { ownedPaths: t.ownedPaths } : {}),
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
    projectName,
    runId: 'plan-preview',
    runStatus: 'plan-preview',
    currentStage: hasTasks ? 2 : 1,
    stageLabel: hasTasks
      ? 'Plan Preview — Frozen Task DAG (Ready to Start)'
      : 'Plan Preview — Architecture Proposal',
    startedAt: nowIso,
    updatedAt: planObj.createdAt ?? nowIso,
    wallTimeMs: 0,
    activeWallTimeMs: 0,
    calendarSpanMs: 0,
    pausedTimeMs: 0,
    totalComputeMs: 0,
    totalGateMs: 0,
    sessionCount: 0,
    sessions: [],
    activeAgents: [],
    activeWorkers: 0,
    tasksTotal: tasks.length,
    tasksCompleted: 0,
    tasksPublished: 0,
    tasksWipCompleted: 0,
    tasksFailed: 0,
    tasksRunning: 0,
    unitsTotal: units.length,
    unitsCertified: 0,
    unitsProvisional: 0,
    effectiveParallelWidth: planObj.effectiveParallelWidth ?? 0,
    serializationRatio: planObj.serializationRatio ?? 0,
    ...((wideUnitThresholds ?? planObj.wideUnitThresholds ?? planObj.wideUnit)
      ? { wideUnitThresholds: wideUnitThresholds ?? planObj.wideUnitThresholds ?? planObj.wideUnit } : {}),
    ...(wideUnit ? { wideUnit } : {}),
    invocations: 0,
    ...normalizeSnapshotMetering({ invocations: 0 }),
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
    costUsd: 0,
    mergeQueueWaitMs: 0,
    rebaseRetries: 0,
    discardedCandidates: 0,
    safePoints: [],
    units,
    tasks,
  };
}


export async function projectFallbackRunState(params: {
  readonly progressJson?: ProgressSnapshot;
  readonly plan?: FrozenPlan;
  readonly proposal?: PlanPreviewFile;
  readonly lock: RunLockInspection;
  readonly recentMeta: readonly AgentMetaFileEntry[];
  readonly ledger: LedgerAvailability;
  readonly fallbackProjectName: string;
  readonly nowMs: number;
  readonly nowIso: string;
  readonly localHostname: string;
  readonly checkPidAlive: (pid: number) => boolean;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
}): Promise<InternalProjectRunStateResult> {
  const {
    progressJson,
    plan,
    proposal,
    lock,
    recentMeta,
    ledger,
    fallbackProjectName,
    nowMs,
    nowIso,
    localHostname,
    checkPidAlive,
    wideUnitThresholds,
  } = params;

  // Fallback 1: progress.json exists without initialized run.db
  if (progressJson) {
    const planUnitById = new Map((plan?.units ?? []).map((u) => [u.id, u]));
    const planTaskById = new Map((plan?.tasks ?? []).filter((t) => !isSyntheticLifecycleTaskId(t.id)).map((t) => [t.id, t]));

    let rawUnits: readonly UnitProgressEntry[] = progressJson.units ?? [];
    let rawTasks: readonly TaskProgressEntry[] = (progressJson.tasks ?? []).filter(
      (t) => !isSyntheticLifecycleTaskId(t.taskId),
    );
    if (rawUnits.length === 0 && rawTasks.length === 0) {
      const previewSource = plan ?? proposal;
      if (previewSource) {
        const preview = buildPlanPreviewSnapshot(previewSource, progressJson.projectName, nowIso, wideUnitThresholds);
        rawUnits = preview.units;
        rawTasks = preview.tasks;
      }
    }

    const lockAcquiredMs =
      lock.state === 'active' && lock.metadata.acquiredAt
        ? Date.parse(lock.metadata.acquiredAt)
        : Number.NaN;
    const progressUpdatedMs = Date.parse(progressJson.updatedAt);
    const canTrustRunning =
      lock.state === 'active'
      && (!Number.isFinite(lockAcquiredMs)
        || !Number.isFinite(progressUpdatedMs)
        || progressUpdatedMs >= lockAcquiredMs - PROGRESS_JSON_LOCK_GRACE_MS);

    const tasks: TaskProgressEntry[] = rawTasks.map((t) => {
      const pt = planTaskById.get(t.taskId);
      const difficulty = t.difficulty ?? pt?.difficulty;
      const estimatedLines = t.estimatedLines ?? pt?.estimatedLines;
      const ownedPaths = t.ownedPaths ?? pt?.ownedPaths;
      const status: TaskProgressStatus =
        t.status === 'running' && !canTrustRunning ? 'pending' : t.status;
      return {
        taskId: t.taskId,
        unitId: t.unitId,
        name: t.name || pt?.name || t.taskId,
        dependsOn: Array.isArray(t.dependsOn) && t.dependsOn.length > 0 ? [...t.dependsOn] : [...(pt?.dependsOn ?? [])],
        ...(difficulty !== undefined ? { difficulty } : {}),
        ...(estimatedLines !== undefined ? { estimatedLines } : {}),
        ...(ownedPaths?.length ? { ownedPaths } : {}),
        status,
        ...(t.wipCompleted !== undefined ? { wipCompleted: t.wipCompleted } : {}),
        ...(t.lastError !== undefined ? { lastError: t.lastError } : {}),
      };
    });

    const units: UnitProgressEntry[] = rawUnits.map((u) => {
      const pu = planUnitById.get(u.unitId);
      const targetPath = u.targetPath ?? pu?.targetPath;
      return {
        unitId: u.unitId,
        name: u.name || pu?.name || u.unitId,
        ...(targetPath !== undefined ? { targetPath } : {}),
        dependsOn: Array.isArray(u.dependsOn) && u.dependsOn.length > 0 ? [...u.dependsOn] : [...(pu?.dependsOn ?? [])],
        status: u.status,
        totalTasks: u.totalTasks,
        completedTasks: u.completedTasks,
      };
    });

    const liveness = resolveRunLivenessStatus({
      lock,
      runId: progressJson.runId,
      activeSafePoints: (progressJson.safePoints ?? []).filter((sp) => sp.activeLine !== false),
      units,
      tasks,
      progressJsonStatus: progressJson.runStatus,
      progressJsonReason: progressJson.runStatusReason,
      baselineUpdatedAt: progressJson.updatedAt,
    });

    const activeAgents: ActiveAgentSummary[] = [];
    if (lock.state === 'active') {
      const { activeAgents: metaAgents } = await projectActiveAgents({
        lock,
        currentGeneration: progressJson.generation ?? 0,
        spans: [],
        recentMeta,
        completedIds: new Set(),
        nowMs,
        localHostname,
        checkPidAlive,
      });
      activeAgents.push(...metaAgents);
    }

    const tasksPublished = tasks.filter((t) => t.status === 'integrated' && !t.wipCompleted).length;
    const tasksWipCompleted = tasks.filter((t) => t.status === 'integrated' && t.wipCompleted).length;
    const tasksCompleted = tasksPublished + tasksWipCompleted;
    const tasksFailed = tasks.filter((t) => t.status === 'failed').length;
    const tasksRunning = tasks.filter((t) => t.status === 'running').length;
    const unitsCertified = units.filter((u) => u.status === 'certified').length;
    const unitsProvisional = units.filter((u) => u.status === 'provisional').length;

    const stages = buildStageSummaries({
      currentStage: progressJson.currentStage,
      runStatus: liveness.runStatus,
      invocations: [],
      gates: [],
      spans: [],
      sessions: [],
      nowMs,
    });

    const fallbackLifecycle: Record<string, TaskProgressStatus> = {};
    for (const [id, st] of Object.entries(progressJson.lifecycleTasks ?? {})) {
      if (isSyntheticLifecycleTaskId(id)) {
        fallbackLifecycle[id] = st === 'running' && !canTrustRunning ? 'pending' : st;
      }
    }

    return {
      snapshot: {
        ...progressJson,
        ...normalizeSnapshotMetering(progressJson),
        runStatus: liveness.runStatus,
        ...(liveness.runStatusReason !== undefined ? { runStatusReason: liveness.runStatusReason } : {}),
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
        activeWallTimeMs: progressJson.wallTimeMs,
        calendarSpanMs: progressJson.wallTimeMs,
        pausedTimeMs: 0,
        totalComputeMs: 0,
        totalGateMs: 0,
        sessionCount: 0,
        sessions: [],
        activeAgents,
        stages,
        activeWorkers: lock.state === 'active'
          ? (activeAgents.length > 0
              ? activeAgents.length
              : (canTrustRunning ? (progressJson.activeWorkers ?? 0) : 0))
          : 0,
        tasksTotal: tasks.length,
        tasksCompleted,
        tasksPublished,
        tasksWipCompleted,
        tasksFailed,
        tasksRunning,
        unitsTotal: units.length,
        unitsCertified,
        unitsProvisional,
        effectiveParallelWidth: plan?.effectiveParallelWidth || progressJson.effectiveParallelWidth,
        serializationRatio: plan?.serializationRatio || progressJson.serializationRatio,
        ...(wideUnitThresholds ? { wideUnitThresholds } : {}),
        units,
        tasks,
        lifecycleTasks: Object.keys(fallbackLifecycle).length > 0 ? fallbackLifecycle : undefined,
      },
      ledger,
      lock,
      nowMs,
    };
  }

  // Fallback 2: pre-execution plan artifacts
  if (plan) {
    const preview = buildPlanPreviewSnapshot(plan, fallbackProjectName, nowIso, wideUnitThresholds);
    const liveness = resolveRunLivenessStatus({
      lock,
      runId: preview.runId,
      activeSafePoints: [],
      units: preview.units,
      tasks: preview.tasks,
      baselineUpdatedAt: preview.updatedAt,
    });
    return {
      snapshot: {
        ...preview,
        runStatus: liveness.runStatus,
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
      },
      ledger,
      lock,
      nowMs,
    };
  }

  if (proposal) {
    const preview = buildPlanPreviewSnapshot(proposal, fallbackProjectName, nowIso, wideUnitThresholds);
    const liveness = resolveRunLivenessStatus({
      lock,
      runId: preview.runId,
      activeSafePoints: [],
      units: preview.units,
      tasks: preview.tasks,
      baselineUpdatedAt: preview.updatedAt,
    });
    return {
      snapshot: {
        ...preview,
        runStatus: liveness.runStatus,
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
      },
      ledger,
      lock,
      nowMs,
    };
  }

  // Fallback 3: active run.lock in an otherwise empty stateDir
  if (lock.state === 'active') {
    const projectName = lock.metadata.projectName ?? fallbackProjectName;
    const pid = typeof lock.metadata.pid === 'number' ? lock.metadata.pid : undefined;
    const startedAt = lock.metadata.acquiredAt ?? nowIso;
    const activeWallTimeMs = Math.max(0, nowMs - Date.parse(startedAt));
    return {
      snapshot: {
        projectName,
        runId: lock.metadata.runId ?? 'starting',
        runStatus: 'running',
        ...(pid !== undefined ? { runPid: pid } : {}),
        currentStage: 0,
        stageLabel: STAGE_META[0]!.fullLabel,
        startedAt,
        updatedAt: nowIso,
        wallTimeMs: activeWallTimeMs,
        activeWallTimeMs,
        calendarSpanMs: activeWallTimeMs,
        pausedTimeMs: 0,
        totalComputeMs: 0,
        totalGateMs: 0,
        sessionCount: 0,
        sessions: [],
        activeAgents: [],
        stages: buildStageSummaries({
          currentStage: 0,
          runStatus: 'running',
          invocations: [],
          gates: [],
          spans: [],
          sessions: [],
          nowMs,
          lockActive: true,
        }),
        activeWorkers: 0,
        tasksTotal: 0,
        tasksCompleted: 0,
        tasksPublished: 0,
        tasksWipCompleted: 0,
        tasksFailed: 0,
        tasksRunning: 0,
        unitsTotal: 0,
        unitsCertified: 0,
        unitsProvisional: 0,
        effectiveParallelWidth: 0,
        serializationRatio: 0,
        invocations: 0,
        ...normalizeSnapshotMetering({ invocations: 0 }),
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        cacheHitRate: 0,
        costUsd: 0,
        mergeQueueWaitMs: 0,
        rebaseRetries: 0,
        discardedCandidates: 0,
        safePoints: [],
        units: [],
        tasks: [],
      },
      ledger,
      lock,
      nowMs,
    };
  }

  return { ledger, lock, nowMs };
}

