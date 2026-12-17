import type { TaskNodeTelemetry, UnitNodeTelemetry } from '../layout/types.js';
import type { ActivitySpanRow, TaskRow } from '../../workspace/ledger/types.js';
import type { TaskProgressEntry, TaskProgressStatus } from '../progress-types.js';
import { roundNum, type LedgerDataset } from './ledger-health.js';

export function taskStatus(row: TaskRow, execution?: ActivitySpanRow): TaskProgressStatus {
  if (row.status === 'integrated' || row.status === 'failed') return row.status;
  if (row.wipCompleted) return 'integrated';
  return execution?.status === 'ok' ? 'prepared' : execution ? lifecycleStatus(execution)
    : row.status === 'running' ? 'unknown' : 'pending';
}

function lifecycleStatus(span: ActivitySpanRow): TaskProgressStatus {
  return span.status === 'running' ? 'unknown' : span.status === 'ok' ? 'integrated' : span.status === 'cancelled'
    ? 'interrupted' : span.status;
}

export function projectLifecycleTaskStatuses(dataset: LedgerDataset): Readonly<Record<string, TaskProgressStatus>> {
  const rows: Record<string, TaskProgressStatus> = Object.create(null);
  for (const span of dataset.spans) {
    if (span.generation === dataset.meta.generation && span.unitId && (span.kind === 'spine' || span.kind === 'integrate')) {
      rows[`${span.kind}:${span.unitId}`] = lifecycleStatus(span);
    }
  }
  return rows;
}

export function buildNodeTelemetry(dataset: LedgerDataset, tasks: readonly TaskProgressEntry[]): {
  readonly unitTelemetry: Record<string, UnitNodeTelemetry>;
  readonly taskTelemetry: Record<string, TaskNodeTelemetry>;
} {
  const g = dataset.meta.generation;
  const unitTelemetry: Record<string, UnitNodeTelemetry> = Object.create(null);
  const taskTelemetry: Record<string, TaskNodeTelemetry> = Object.create(null);
  const taskById = new Map(tasks.map(task => [task.taskId, task]));
  const spans = new Map(dataset.spans.map(span => [span.spanId, span]));
  const addUnit = (id: string, values: Partial<UnitNodeTelemetry>) => {
    const before = unitTelemetry[id] ?? {};
    unitTelemetry[id] = {
      activeWallMs: (before.activeWallMs ?? 0) + (values.activeWallMs ?? 0),
      computeMs: (before.computeMs ?? 0) + (values.computeMs ?? 0),
      gateMs: (before.gateMs ?? 0) + (values.gateMs ?? 0),
      costUsd: roundNum((before.costUsd ?? 0) + (values.costUsd ?? 0)),
      invocations: (before.invocations ?? 0) + (values.invocations ?? 0),
      wipCompletedTasks: (before.wipCompletedTasks ?? 0) + (values.wipCompletedTasks ?? 0),
      publishedTasks: (before.publishedTasks ?? 0) + (values.publishedTasks ?? 0),
      openDebtCount: (before.openDebtCount ?? 0) + (values.openDebtCount ?? 0),
      openObligationsCount: (before.openObligationsCount ?? 0) + (values.openObligationsCount ?? 0),
    };
  };
  for (const task of tasks) {
    taskTelemetry[task.taskId] = { ownedPaths: task.ownedPaths, wipCompleted: task.wipCompleted };
    if (task.status === 'integrated') addUnit(task.unitId, task.wipCompleted ? { wipCompletedTasks: 1 } : { publishedTasks: 1 });
  }
  for (const inv of dataset.invocations) {
    if (inv.generation !== g) continue;
    if (inv.unitId !== undefined) addUnit(inv.unitId, { computeMs: inv.durationMs, costUsd: inv.costUsd, invocations: 1 });
    const activity = inv.spanId === undefined ? undefined : spans.get(inv.spanId);
    const taskKey = inv.taskId ?? (activity?.unitId && (activity.kind === 'spine' || activity.kind === 'integrate')
      ? `${activity.kind}:${activity.unitId}` : undefined);
    if (taskKey !== undefined) {
      const before = taskTelemetry[taskKey] ?? {};
      taskTelemetry[taskKey] = {
        ...before, computeMs: (before.computeMs ?? 0) + (inv.durationMs ?? 0),
        costUsd: roundNum((before.costUsd ?? 0) + inv.costUsd), invocations: (before.invocations ?? 0) + 1,
      };
    }
  }
  for (const attempt of dataset.attempts) {
    if (attempt.generation !== g) continue;
    const before = taskTelemetry[attempt.taskId] ?? {};
    taskTelemetry[attempt.taskId] = { ...before, attempts: (before.attempts ?? 0) + 1 };
  }
  for (const span of dataset.spans) {
    if (span.generation !== g || span.durationMs === undefined) continue;
    if (span.kind === 'unit' && span.unitId !== undefined) addUnit(span.unitId, { activeWallMs: span.durationMs });
    if (span.kind === 'task' && span.taskId !== undefined) {
      const before = taskTelemetry[span.taskId] ?? {};
      taskTelemetry[span.taskId] = { ...before, durationMs: (before.durationMs ?? 0) + span.durationMs };
    }
  }
  for (const gate of dataset.gates) {
    if (gate.generation !== g) continue;
    const unitId = gate.scopeKind === 'unit' ? gate.scopeId : gate.scopeKind === 'task' ? taskById.get(gate.scopeId)?.unitId : undefined;
    if (unitId !== undefined) addUnit(unitId, { gateMs: gate.durationMs });
  }
  for (const row of dataset.obligations) {
    if (row.unitId !== undefined && (row.status === 'open' || row.status === 'unverified')) {
      addUnit(row.unitId, { openObligationsCount: 1, openDebtCount: row.kind === 'audit-debt' ? 1 : 0 });
    }
  }
  return { unitTelemetry, taskTelemetry };
}
