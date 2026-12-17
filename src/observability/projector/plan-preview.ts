import { isSyntheticLifecycleTaskId, normalizeSnapshotMetering, type ProgressSnapshot, type TaskProgressEntry, type UnitProgressEntry } from '../progress-types.js';
import type { PlanPreviewFile, PlanWideUnitOptions } from './types.js';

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
  };
}
