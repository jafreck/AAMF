import { join, resolve } from 'node:path';
import { throwIfLedgerFailed, type LedgerAvailability } from '../ledger-availability.js';
import { createWaitingSnapshot } from './plan-preview.js';
import type { ProgressSnapshot, RunProcessStatus, TaskProgressEntry, UnitProgressEntry } from '../progress-types.js';
import {
  STAGE_META,
  mapLedgerUnitStatus,
  readLedgerSummary,
  projectSafePoints,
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
  const { ledger, snapshot } = projectRunStateInternal(stateDir, options, bootstrap);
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

function projectRunStateInternal(
  stateDir: string,
  options: ProjectRunStateOptions = {},
  bootstrap = true,
): { ledger: LedgerAvailability; snapshot?: ProgressSnapshot } {
  const resolvedDir = resolve(stateDir);
  const dbPath = join(resolvedDir, 'run.db');
  const { availability: ledger, dataset, opening } = readLedgerSummary(dbPath, bootstrap);
  if (!dataset) {
    if (!opening) return { ledger };
    const { owner, runId, revision } = opening;
    const base = createWaitingSnapshot(owner.configuration?.projectName ?? options.fallbackProjectName, () => Date.parse(owner.startedAt));
    return { ledger, snapshot: {
      ...base, runId, revision, generation: owner.generation,
      runStatus: owner.exitStatus === 'failed' ? 'failed' : 'unknown',
      runStatusReason: owner.exitReason ?? 'Started; no terminal record; liveness unknown',
      stageLabel: 'Integration initialization not recorded',
    } };
  }

  const { meta, plan, cost, cumulativeMerge, activity, owner } = dataset;
  const currentGeneration = meta.generation;
  const configuration = owner?.configuration;
  const projectName = configuration?.projectName ?? options.fallbackProjectName ?? 'migration';
  const currentStage = dataset.currentStage ?? 0;
  const label = dataset.stage.latestEntries.find(span => span['stage'] === currentStage)?.['label'];
  const stageLabel = typeof label === 'string' ? label
    : dataset.currentStage === undefined ? 'No stage entry recorded' : STAGE_META[currentStage]!.fullLabel;
  const runStatus: RunProcessStatus = owner?.exitStatus === 'running' ? 'unknown'
    : meta.status === 'completed' || meta.status === 'failed' || meta.status === 'stopped'
      ? meta.status : meta.status === 'cancelled' ? 'stopped' : 'unknown';
  const runStatusReason = runStatus === 'unknown' ? 'Started; no terminal record; liveness unknown' : meta.statusReason;

  const unitBindings = new Map((plan?.units ?? dataset.proposedUnits)?.map(unit => [unit.id, unit]));
  const taskBindings = new Map(plan?.tasks.map(task => [task.id, task]));
  const latestAttempts = new Map<string, typeof activity.latestAttempts[number]>(activity.latestAttempts.map(attempt => [attempt.taskId, attempt]));
  const taskExecutions = new Map(activity.latestSpans.flatMap(span => span.kind === 'task' && span.taskId !== undefined
    ? [[span.taskId, span] as const] : []));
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
  const safePoints = projectSafePoints(dataset.safePointHistory);
  const sessionProj = projectSessions(meta, dataset.sessions);
  const convergence = (stage: 4 | 5, facts: typeof dataset.stage4) => projectRecordedConvergence(
    stage, currentGeneration, dataset.stage.entries.find(entry => entry.stage === stage), cost.byStage[stage],
    facts.summary, facts.rounds, dataset.openObligations, dataset.obligationItems,
  );
  const stage4 = convergence(4, dataset.stage4);
  const stage5 = convergence(5, dataset.stage5);
  const stages = projectRecordedStages(dataset.stage, cost.byStage);
  const lifecycleTasks = projectLifecycleTaskStatuses(activity.latestSpans);
  const { unitTelemetry, taskTelemetry } = buildNodeTelemetry(activity, dataset.openObligations, tasks);
  const tasksPublished = tasks.filter(task => task.status === 'integrated' && !task.wipCompleted).length;
  const tasksWipCompleted = tasks.filter(task => task.status === 'integrated' && task.wipCompleted).length;

  return {
    ledger,
    snapshot: {
      projectName,
      runId: meta.runId,
      revision: dataset.revision,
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
      totalGateMs: dataset.stage.totalGateMs,
      sessionCount: dataset.sessions.count,
      sessions: sessionProj.sessions,
      stages,
      activeWorkers: 0,
      pendingInvocations: activity.pendingCount,
      activeAgents: activity.pending.map(inv => ({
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
      safePoints,
      units,
      tasks,
      lifecycleTasks,
      stage4,
      stage5,
      unitTelemetry,
      taskTelemetry,
    },
  };
}
