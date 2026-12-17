import type { TaskNodeTelemetry, UnitNodeTelemetry } from '../layout/types.js';
import type { ActivitySpanRow, TaskRow } from '../../workspace/ledger/types.js';
import type { TaskProgressEntry, TaskProgressStatus } from '../progress-types.js';
import type { RunLedger } from '../../workspace/run-ledger.js';
import { roundNum } from './ledger-health.js';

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

export function projectLifecycleTaskStatuses(spans: readonly ActivitySpanRow[]): Readonly<Record<string, TaskProgressStatus>> {
  const rows: Record<string, TaskProgressStatus> = Object.create(null);
  for (const span of spans) {
    if (span.unitId && (span.kind === 'spine' || span.kind === 'integrate')) {
      rows[`${span.kind}:${span.unitId}`] = lifecycleStatus(span);
    }
  }
  return rows;
}

export function buildNodeTelemetry(
  activity: ReturnType<RunLedger['getGraphActivity']>,
  obligations: ReturnType<RunLedger['getOpenObligationCounts']>,
  tasks: readonly TaskProgressEntry[],
): {
  readonly unitTelemetry: Record<string, UnitNodeTelemetry>;
  readonly taskTelemetry: Record<string, TaskNodeTelemetry>;
} {
  const unitTelemetry: Record<string, UnitNodeTelemetry> = Object.create(null);
  const taskTelemetry: Record<string, TaskNodeTelemetry> = Object.create(null);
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
  for (const { id, ...compute } of activity.unitCompute) addUnit(id, compute);
  for (const { id, ...compute } of activity.taskCompute) {
    taskTelemetry[id] = { ...taskTelemetry[id], ...compute, costUsd: roundNum(compute.costUsd) };
  }
  for (const { id, count } of activity.attempts) taskTelemetry[id] = { ...taskTelemetry[id], attempts: count };
  for (const { id, kind, ms } of activity.spans) {
    if (kind === 'unit') addUnit(id, { activeWallMs: ms });
    else taskTelemetry[id] = { ...taskTelemetry[id], durationMs: ms };
  }
  for (const { id, ms } of activity.gates) addUnit(id, { gateMs: ms });
  for (const row of obligations) {
    if (row.unitId !== undefined) addUnit(row.unitId, { openObligationsCount: row.count, openDebtCount: row.kind === 'audit-debt' ? row.count : 0 });
  }
  return { unitTelemetry, taskTelemetry };
}
