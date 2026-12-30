import type { Issue } from '../../contracts.ts';
import type { AttemptRecord } from '../../state/store.ts';
import {
  formatCost,
  formatDuration,
  isBlockingFinding,
  shortCommit,
  type StageStepStatus,
} from '../model.ts';

export { formatCost, formatDuration, isBlockingFinding, shortCommit };

const kindLabels: Record<string, string> = {
  plan: 'Plan',
  'split-unit': 'Split Unit',
  'plan-unit': 'Plan Unit',
  replan: 'Replan',
  scaffold: 'Scaffold',
  task: 'Implement',
  check: 'Check',
  repair: 'Repair',
  review: 'Review',
  conflict: 'Conflict Resolution',
  merge: 'Merge',
};

export function formatOracleStatus(status: StageStepStatus | null): string {
  if (status === 'done') return 'pass';
  if (status === 'failed') return 'fail';
  return status ?? 'pending';
}

export function formatStepStatus(status: StageStepStatus): string {
  return status === 'failed' ? 'fail' : status;
}

export function formatCompactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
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
  attempt: Pick<AttemptRecord, 'unitId' | 'taskId'> & Partial<Pick<AttemptRecord, 'scope'>>,
  fallback = 'workspace',
): string {
  if (attempt.taskId && attempt.unitId) return `${attempt.unitId}/${attempt.taskId}`;
  if (attempt.taskId) return attempt.taskId;
  if (attempt.unitId) return attempt.unitId;
  if (attempt.scope === 'setup') return 'setup';
  if (attempt.scope === 'finalization') return 'finalization';
  return fallback;
}

export function formatAttemptLabel(
  attempt: Pick<AttemptRecord, 'kind' | 'unitId' | 'taskId'> & Partial<Pick<AttemptRecord, 'scope'>>,
): string {
  return `${formatAttemptTarget(attempt)} · ${formatAttemptKind(attempt.kind)}`;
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

export function attemptDurationMs(
  attempt: Pick<AttemptRecord, 'startedAt' | 'endedAt' | 'durationMs'> & Partial<Pick<AttemptRecord, 'status'>>,
  nowMs?: number,
): number | null {
  if (attempt.endedAt !== null) return Math.max(0, attempt.endedAt - attempt.startedAt);
  if (attempt.durationMs !== null) return Math.max(0, attempt.durationMs);
  if (nowMs !== undefined && attempt.status === 'running') {
    return Math.max(0, nowMs - attempt.startedAt);
  }
  return null;
}
