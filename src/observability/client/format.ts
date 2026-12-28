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
  'oracle-plan': 'Oracle Plan',
  'oracle-work': 'Oracle Work',
  'oracle-certify': 'Oracle Certify',
  'oracle-review': 'Oracle Review',
};

export function formatAttemptKind(kind: string): string {
  return kindLabels[kind] ?? kind;
}

export function formatAttemptTarget(
  attempt: Pick<AttemptRecord, 'unitId' | 'taskId'>,
  fallback = 'workspace',
): string {
  if (attempt.taskId && attempt.unitId) return `${attempt.unitId}/${attempt.taskId}`;
  return attempt.taskId ?? attempt.unitId ?? fallback;
}

export function formatAttemptLabel(attempt: Pick<AttemptRecord, 'kind' | 'unitId' | 'taskId'>): string {
  return `${formatAttemptTarget(attempt)} · ${formatAttemptKind(attempt.kind)}`;
}

export function attemptDurationMs(attempt: Pick<AttemptRecord, 'startedAt' | 'endedAt' | 'durationMs'>): number | null {
  if (attempt.endedAt !== null) return Math.max(0, attempt.endedAt - attempt.startedAt);
  if (attempt.durationMs !== null) return Math.max(0, attempt.durationMs);
  return null;
}

export function formatDuration(durationMs: number | null): string {
  return durationMs !== null ? `${(durationMs / 1000).toFixed(1)}s` : '-';
}

export function shortCommit(sha: string | null | undefined, length = 8): string {
  return sha ? sha.slice(0, length) : '-';
}
