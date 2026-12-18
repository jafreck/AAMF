import { join, resolve } from 'node:path';
import { readDashboardLedger, throwIfLedgerFailed } from '../ledger-availability.js';
import type { ReadRevision } from '../../workspace/ledger/read-types.js';
import type { RunSessionRow } from '../../workspace/ledger/types.js';
import { createWaitingSnapshot } from './plan-preview.js';
import type { ProgressUnitExecution, RunProcessStatus, TaskProgressEntry, UnitProgressEntry } from '../progress-types.js';
import {
  STAGE_META,
  mapLedgerUnitStatus,
  roundNum,
  type ProjectRunStateOptions,
  type ProjectRunStateResult,
} from './ledger-health.js';
import { projectSessions } from './session-projection.js';
import { buildNodeTelemetry, projectLifecycleTaskStatuses, taskStatus } from './stage-projection.js';
import { projectRecordedConvergence, projectRecordedStages } from './recorded-stages.js';

export async function projectRunStateWithAvailability(
  stateDir: string,
  options: ProjectRunStateOptions = {},
  bootstrap = true,
): Promise<ProjectRunStateResult> {
  const { ledger, snapshot } = projectRunStateInternal(stateDir, options, !bootstrap);
  if (ledger.state === 'unreadable' || ledger.state === 'unsupported') {
    return { ledger, degradation: { state: ledger.state, message: ledger.error.message } };
  }
  if (ledger.state === 'uninitialized') {
    return {
      ledger, degradation: { state: ledger.state, message: `Run ledger at ${ledger.path} is not initialized.` },
    };
  }
  return { ledger, ...(snapshot ? { snapshot } : {}) };
}

export async function projectRunState(stateDir: string, options: ProjectRunStateOptions = {}) {
  const result = await projectRunStateWithAvailability(stateDir, options, false);
  throwIfLedgerFailed(result.ledger);
  return result.snapshot;
}

export function projectOpening(marker: ReadRevision, owner: RunSessionRow, options: ProjectRunStateOptions) {
  const { runId, revision } = marker;
  const base = createWaitingSnapshot(owner.configuration?.projectName ?? options.fallbackProjectName, () => Date.parse(owner.startedAt));
  return {
    ...base, runId, revision, generation: owner.generation,
    runStatus: owner.exitStatus === 'failed' ? 'failed' as const : 'unknown' as const,
    runStatusReason: owner.exitReason ?? 'Started; no terminal record; liveness unknown',
    stageLabel: 'Integration initialization not recorded',
  };
}

function projectRunStateInternal(
  stateDir: string,
  options: ProjectRunStateOptions,
  full: boolean,
) {
  const resolvedDir = resolve(stateDir);
  const dbPath = join(resolvedDir, 'run.db');
  const { availability: ledger, data } = readDashboardLedger(dbPath, reader => reader.bootstrap(full), options.openLedgerConnection);
  if (!data?.facts) {
    return { ledger, ...(data?.owner ? { snapshot: projectOpening(data.marker, data.owner, options) } : {}) };
  }

  const { facts: dataset, owner, marker } = data;
  const { meta, plan, cost, cumulativeMerge } = dataset;
  const currentGeneration = meta.generation;
  const configuration = owner?.configuration;
  const projectName = configuration?.projectName ?? options.fallbackProjectName ?? 'migration';
  const currentStage = marker.currentStage ?? 0;
  const stageLabel = dataset.stageLabel
    ?? (marker.currentStage === undefined ? 'No stage entry recorded' : STAGE_META[currentStage]!.fullLabel);
  const runStatus: RunProcessStatus = owner?.exitStatus === 'running' ? 'unknown'
    : meta.status === 'completed' || meta.status === 'failed' || meta.status === 'stopped'
      ? meta.status : meta.status === 'cancelled' ? 'stopped' : 'unknown';
  const runStatusReason = runStatus === 'unknown' ? 'Started; no terminal record; liveness unknown' : meta.statusReason;

  const unitBindings = new Map((plan?.units ?? dataset.proposedUnits)?.map(unit => [unit.id, unit]));
  const taskBindings = new Map(plan?.tasks.map(task => [task.id, task]));
  const latestAttempts = new Map<string, typeof dataset.attempts[number]>();
  const taskExecutions = new Map<string, typeof dataset.spans[number]>();
  for (const span of dataset.spans) {
    if (span.generation === currentGeneration && span.kind === 'task' && span.taskId !== undefined) {
      taskExecutions.set(span.taskId, span);
    }
  }
  for (const attempt of dataset.attempts) {
    if (attempt.generation === currentGeneration) latestAttempts.set(attempt.taskId, attempt);
  }
  const tasks: TaskProgressEntry[] = dataset.tasks.map(row => {
    const binding = taskBindings.get(row.taskId);
    const status = taskStatus(row, taskExecutions.get(row.taskId));
    const summary = latestAttempts.get(row.taskId)?.diagnostic?.['summary'];
    return {
      taskId: row.taskId,
      unitId: row.unitId,
      name: binding?.name ?? row.taskId,
      dependsOn: row.dependsOn,
      ownedPaths: row.ownedPaths,
      difficulty: binding?.difficulty,
      estimatedLines: binding?.estimatedLines,
      status,
      wipCompleted: row.wipCompleted,
      ...(status === 'failed' && typeof summary === 'string' ? { lastError: summary } : {}),
    };
  });
  const taskCounts = new Map<string, { total: number; completed: number }>();
  for (const task of tasks) {
    const entry = taskCounts.get(task.unitId) ?? { total: 0, completed: 0 };
    entry.total++;
    if (task.status === 'integrated') entry.completed++;
    taskCounts.set(task.unitId, entry);
  }
  const units: UnitProgressEntry[] = dataset.units.map(row => {
    const binding = unitBindings.get(row.unitId);
    const counts = taskCounts.get(row.unitId);
    return {
      unitId: row.unitId,
      name: binding?.name ?? row.packageName ?? row.unitId,
      dependsOn: binding?.dependsOn ?? [],
      targetPath: row.targetPath,
      status: mapLedgerUnitStatus(row.status, row.cert?.status),
      totalTasks: counts?.total ?? 0,
      completedTasks: counts?.completed ?? 0,
    };
  });
  if (!plan && units.length === 0) {
    for (const binding of unitBindings.values()) units.push({
      unitId: binding.id, name: binding.name, targetPath: binding.targetPath,
      dependsOn: binding.dependsOn, status: 'pending', totalTasks: 0, completedTasks: 0,
    });
  }
  const sessionProj = projectSessions({
    rawSessions: dataset.sessions, meta, activity: dataset.sessionActivity,
    indexOffset: dataset.indexOffset, precedingSessions: dataset.precedingSessions, totals: dataset.sessionTotals,
  });
  const stage4 = projectRecordedConvergence(dataset.stage4, currentGeneration, 4, dataset.cost, dataset.openObligationCounts, dataset.openObligationItems);
  const stage5 = projectRecordedConvergence(dataset.stage5, currentGeneration, 5, dataset.cost, dataset.openObligationCounts, dataset.openObligationItems);
  const stages = projectRecordedStages(dataset);
  const lifecycleTasks = projectLifecycleTaskStatuses(dataset);
  const unitExecutions: Record<string, ProgressUnitExecution> = Object.create(null);
  for (const row of dataset.units) {
    if (row.execution) {
      unitExecutions[row.unitId] = {
        mode: row.execution.mode, maxParallelWidth: row.execution.maxParallelWidth,
        ...(row.execution.zeroSpine ? { zeroSpine: true } : {}),
      };
    }
  }
  const { unitTelemetry, taskTelemetry } = buildNodeTelemetry(dataset, tasks);
  const tasksPublished = tasks.filter(task => task.status === 'integrated' && !task.wipCompleted).length;
  const tasksWipCompleted = tasks.filter(task => task.status === 'integrated' && task.wipCompleted).length;

  return {
    ledger,
    snapshot: {
      projectName,
      runId: meta.runId,
      revision: marker.revision,
      generation: currentGeneration,
      runStatus,
      runStatusReason,
      currentStage,
      stageLabel,
      startedAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      wallTimeMs: sessionProj.activeWallTimeMs,
      activeWallTimeMs: sessionProj.activeWallTimeMs,
      calendarSpanMs: sessionProj.calendarSpanMs,
      pausedTimeMs: sessionProj.pausedTimeMs,
      totalComputeMs: cost.durationMs,
      totalGateMs: dataset.stageActivity.totalGateMs,
      sessionCount: dataset.sessionTotals.sessionCount,
      sessions: sessionProj.sessions,
      stages,
      activeWorkers: 0,
      pendingInvocations: dataset.pendingCount,
      activeAgents: dataset.pending.map(inv => ({
        id: inv.id, stage: inv.stage, role: inv.role, unitId: inv.unitId, taskId: inv.taskId, attempt: inv.attempt,
        model: inv.model, startedAt: inv.dispatchedAt ?? inv.createdAt, label: `${inv.role} · no terminal record`,
        hasLogFile: inv.transcriptPath !== undefined, sessionId: inv.sessionId,
      })),
      maxWorkers: configuration?.maxWorkers,
      tasksTotal: tasks.length,
      tasksCompleted: tasksPublished + tasksWipCompleted,
      tasksPublished,
      tasksWipCompleted,
      tasksFailed: tasks.filter(task => task.status === 'failed').length,
      tasksRunning: 0,
      unitsTotal: units.length,
      unitsCertified: units.filter(unit => unit.status === 'certified').length,
      unitsProvisional: units.filter(unit => unit.status === 'provisional').length,
      effectiveParallelWidth: plan?.effectiveParallelWidth ?? 0,
      serializationRatio: plan?.serializationRatio ?? 0,
      wideUnit: configuration?.wideUnit,
      invocations: cost.invocations,
      cacheWriteTokens: cost.cacheWriteTokens,
      usageCoverage: cost.usageCoverage,
      costBasis: cost.costBasis,
      inputTokens: cost.inputTokens,
      cachedTokens: cost.cachedTokens,
      outputTokens: cost.outputTokens,
      cacheHitRate: cost.inputTokens > 0 ? roundNum(cost.cachedTokens / cost.inputTokens, 4) : 0,
      costUsd: roundNum(cost.costUsd),
      ...cumulativeMerge,
      safePoints: dataset.safePoints,
      units,
      tasks,
      lifecycleTasks,
      unitExecutions,
      stage4,
      stage5,
      unitTelemetry,
      taskTelemetry,
    } satisfies import('../progress-types.js').ProgressSnapshot,
  };
}
