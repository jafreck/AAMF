import { join, resolve } from 'node:path';
import type { LedgerPage } from '../../workspace/ledger/types.js';
import { readOwnedLedger, throwIfLedgerFailed } from '../ledger-availability.js';
import { createWaitingSnapshot } from './plan-preview.js';
import type { RunProcessStatus, TaskProgressEntry, UnitProgressEntry } from '../progress-types.js';
import {
  STAGE_META,
  mapLedgerUnitStatus,
  readLedgerDataset,
  roundNum,
  type InternalProjectRunStateResult,
  type ProjectRunStateOptions,
  type ProjectRunStateResult,
} from './ledger-health.js';
import { projectSessions } from './session-projection.js';
import { buildNodeTelemetry, projectLifecycleTaskStatuses, taskStatus } from './stage-projection.js';
import { projectRecordedConvergence, projectRecordedStages } from './recorded-stages.js';

export async function projectRunStateWithAvailability(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<ProjectRunStateResult> {
  const { ledger, snapshot } = await projectRunStateInternal(stateDir, options);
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
  const result = await projectRunStateWithAvailability(stateDir, options);
  throwIfLedgerFailed(result.ledger);
  return result.snapshot;
}

export async function projectRunStateInternal(
  stateDir: string,
  options: ProjectRunStateOptions = {},
  invocationPage?: LedgerPage,
): Promise<InternalProjectRunStateResult> {
  const resolvedDir = resolve(stateDir);
  const dbPath = join(resolvedDir, 'run.db');
  const { availability: ledger, dataset } = readLedgerDataset(dbPath, invocationPage);
  if (!dataset) {
    if (ledger.state !== 'ready') return { ledger };
    const opening = readOwnedLedger(dbPath, (reader, marker) => {
      const ownerId = reader.getOwnerSessionId();
      const owner = ownerId === undefined ? undefined : reader.getSession(ownerId);
      return owner && { owner, ...marker };
    });
    if (!opening.data) return { ledger: opening.availability };
    const { owner, runId, revision } = opening.data;
    const base = createWaitingSnapshot(owner.configuration?.projectName ?? options.fallbackProjectName, () => Date.parse(owner.startedAt));
    return { ledger: opening.availability, snapshot: {
      ...base, runId, revision, generation: owner.generation,
      runStatus: owner.exitStatus === 'failed' ? 'failed' : 'unknown',
      runStatusReason: owner.exitReason ?? 'Started; no terminal record; liveness unknown',
      stageLabel: 'Integration initialization not recorded',
    } };
  }

  const { meta, plan, cost, cumulativeMerge } = dataset;
  const currentGeneration = meta.generation;
  const owner = dataset.sessions.find(session => session.sessionId === dataset.ownerSessionId);
  const configuration = owner?.configuration;
  const projectName = configuration?.projectName ?? options.fallbackProjectName ?? 'migration';
  const lifecycle = dataset.spans.filter(span => span.kind === 'stage');
  const currentStage = dataset.currentStage ?? 0;
  const stageLabel = lifecycle.findLast(span => span.stage === currentStage)?.label
    ?? (dataset.currentStage === undefined ? 'No stage entry recorded' : STAGE_META[currentStage]!.fullLabel);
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
  const safePoints = dataset.safePointHistory.map(({ point, id, activeLine }) => ({
    id, name: point.name, kind: point.kind, recordedAt: point.createdAt, generation: point.generation,
    commitOid: point.commitOid, treeOid: point.treeOid, activeLine,
  }));
  const sessionProj = projectSessions({
    rawSessions: dataset.sessions, meta, invocations: dataset.invocations, gates: dataset.gates,
    safePoints: dataset.safePoints,
  });
  const stage4 = projectRecordedConvergence(dataset, 4);
  const stage5 = projectRecordedConvergence(dataset, 5);
  const stages = projectRecordedStages(dataset);
  const lifecycleTasks = projectLifecycleTaskStatuses(dataset);
  const { unitTelemetry, taskTelemetry } = buildNodeTelemetry(dataset, tasks);
  const tasksPublished = tasks.filter(task => task.status === 'integrated' && !task.wipCompleted).length;
  const tasksWipCompleted = tasks.filter(task => task.status === 'integrated' && task.wipCompleted).length;
  const pendingInvocations = dataset.invocations.filter(inv => inv.status === 'pending' && inv.generation === currentGeneration);

  return {
    dataset, ledger, sessionProj,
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
      totalGateMs: dataset.gates.reduce((ms, gate) => ms + gate.durationMs, 0),
      sessionCount: sessionProj.sessions.length,
      sessions: sessionProj.sessions,
      stages,
      activeWorkers: 0,
      pendingInvocations: pendingInvocations.length,
      activeAgents: pendingInvocations.slice(-32).map(inv => ({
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
