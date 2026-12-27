import type { AttemptRecord } from '../../state/store.ts';

const kindLabels: Record<string, string> = {
  plan: 'Plan',
  replan: 'Replan',
  scaffold: 'Scaffold',
  task: 'Implement',
  check: 'Check',
  repair: 'Repair',
  review: 'Review',
  conflict: 'Conflict Resolution',
  merge: 'Merge',
  finalize: 'Finalize',
};

export function formatAttemptKind(kind: string): string {
  return kindLabels[kind] ?? kind;
}

export function formatAttemptTarget(attempt: Pick<AttemptRecord, 'unitId' | 'taskId'>): string {
  if (attempt.taskId && attempt.unitId) return `${attempt.unitId}/${attempt.taskId}`;
  if (attempt.taskId) return attempt.taskId;
  if (attempt.unitId) return attempt.unitId;
  return 'workspace';
}

export function formatAttemptLabel(attempt: Pick<AttemptRecord, 'kind' | 'unitId' | 'taskId'>): string {
  return `${formatAttemptTarget(attempt)} · ${formatAttemptKind(attempt.kind)}`;
}

export function formatAttemptLane(attempt: Pick<AttemptRecord, 'kind' | 'unitId' | 'taskId'>): string {
  if (attempt.taskId && attempt.unitId) return `${attempt.unitId}/${attempt.taskId}`;
  if (attempt.taskId) return attempt.taskId;
  if (attempt.unitId) return attempt.unitId;
  return attempt.kind;
}

export function attemptDurationMs(attempt: Pick<AttemptRecord, 'startedAt' | 'endedAt' | 'durationMs'>): number {
  if (attempt.endedAt !== null) return Math.max(0, attempt.endedAt - attempt.startedAt);
  return Math.max(0, attempt.durationMs ?? 0);
}

export function formatDuration(durationMs: number | null): string {
  return durationMs !== null ? `${(durationMs / 1000).toFixed(1)}s` : '-';
}
