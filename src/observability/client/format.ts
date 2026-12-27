import type { Issue } from '../../contracts.ts';
import type { AttemptRecord } from '../../state/store.ts';
import type { AttemptScope, StageStepStatus } from '../model.ts';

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

export function isBlockingFinding(finding: Pick<Issue, 'severity'>): boolean {
  return finding.severity !== 'minor' && finding.severity !== 'info';
}

export function formatOracleStatus(status: StageStepStatus | null): string {
  if (status === 'done') return 'pass';
  if (status === 'failed') return 'fail';
  return status ?? 'pending';
}

export function formatStepStatus(status: StageStepStatus): string {
  return status === 'failed' ? 'fail' : status;
}

export function latestReviewFindings(
  attempts: readonly Pick<AttemptRecord, 'kind' | 'findings'>[],
): readonly Issue[] {
  for (let i = attempts.length - 1; i >= 0; i--) {
    const attempt = attempts[i]!;
    if (attempt.kind === 'review') return attempt.findings;
  }
  return [];
}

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

export function formatScopedAttemptTarget(
  attempt: Pick<AttemptRecord, 'id' | 'unitId' | 'taskId'>,
  scopes?: Readonly<Record<number, AttemptScope>>,
  fallback = 'workspace',
): string {
  if (attempt.taskId && attempt.unitId) return `${attempt.unitId}/${attempt.taskId}`;
  if (attempt.taskId) return attempt.taskId;
  if (attempt.unitId) return attempt.unitId;
  const scope = scopes?.[attempt.id];
  if (scope === 'setup') return 'setup';
  if (scope === 'finalization') return 'finalization';
  return fallback;
}

export function formatAttemptLabel(
  attempt: Pick<AttemptRecord, 'id' | 'kind' | 'unitId' | 'taskId'> | Pick<AttemptRecord, 'kind' | 'unitId' | 'taskId'>,
  scopes?: Readonly<Record<number, AttemptScope>>,
): string {
  const target = 'id' in attempt && scopes
    ? formatScopedAttemptTarget(attempt, scopes)
    : formatAttemptTarget(attempt);
  return `${target} · ${formatAttemptKind(attempt.kind)}`;
}

export function formatAttemptHighlights(
  attempt: Pick<AttemptRecord, 'checks' | 'findings'>,
): readonly { readonly label: string; readonly status: 'passed' | 'failed' | 'pending' }[] {
  const tags: { readonly label: string; readonly status: 'passed' | 'failed' | 'pending' }[] = [];
  const oracle = attempt.checks.find(c => c.name === 'oracle');
  if (oracle) {
    tags.push({
      label: oracle.passed ? '◆ oracle pass' : '◆ oracle fail',
      status: oracle.passed ? 'passed' : 'failed',
    });
  }
  if (attempt.findings.length) {
    const blocking = attempt.findings.filter(isBlockingFinding).length;
    if (blocking > 0) {
      tags.push({ label: `${blocking} blocking`, status: 'failed' });
    } else {
      tags.push({ label: `${attempt.findings.length} minor`, status: 'pending' });
    }
  }
  return tags;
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
