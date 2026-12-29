import type { AttemptRecord } from '../../state/store.ts';
import type { DashboardSnapshot } from '../model.ts';
import { attemptDurationMs } from './format.ts';

export function activeWorkers(snapshot: DashboardSnapshot): readonly AttemptRecord[] {
  if (!snapshot.live.active) return [];
  return snapshot.attempts
    .filter(attempt => attempt.status === 'running')
    .sort((a, b) => a.startedAt - b.startedAt);
}

export interface RunTelemetry {
  readonly elapsedMs: number | null;
  readonly burnRatePerMin: number | null;
}

export function computeRunTelemetry(snapshot: DashboardSnapshot, nowMs: number): RunTelemetry {
  if (!snapshot.run) return { elapsedMs: null, burnRatePerMin: null };
  let firstStart = snapshot.run.createdAt;
  let lastEnd = snapshot.run.updatedAt;
  for (const attempt of snapshot.attempts) {
    if (attempt.startedAt < firstStart) firstStart = attempt.startedAt;
    const duration = attemptDurationMs(attempt);
    const end = attempt.endedAt ?? (duration !== null ? attempt.startedAt + duration : attempt.startedAt);
    if (end > lastEnd) lastEnd = end;
  }
  const active = snapshot.live.active;
  const endTime = active ? Math.max(nowMs, lastEnd) : lastEnd;
  const elapsedMs = Math.max(0, endTime - firstStart);
  const cost = snapshot.totals.cost;
  const burnRatePerMin = elapsedMs >= 5_000 && cost !== null && cost > 0
    ? cost / (elapsedMs / 60_000)
    : null;
  return { elapsedMs, burnRatePerMin };
}

export function formatElapsed(elapsedMs: number | null): string {
  if (elapsedMs === null) return '-';
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}
