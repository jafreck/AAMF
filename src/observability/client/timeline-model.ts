import type { AttemptRecord } from '../../state/store.ts';
import { isHardCheckFailure } from '../model.ts';
import { attemptDurationMs, formatAttemptKind, formatAttemptTarget } from './format.ts';
import { normalizeSearchQuery } from './graph-model.ts';

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 12;
export const MIN_BAR_WIDTH = 8;

const kindColors: Readonly<Record<string, string>> = {
  plan: 'var(--status-running-border)',
  'plan-unit': 'var(--status-running-border)',
  replan: 'var(--status-reviewing-text)',
  scaffold: 'var(--status-running-border)',
  task: 'var(--status-done-border)',
  check: 'var(--status-verifying-border)',
  repair: 'var(--status-paused-border)',
  review: 'var(--status-reviewing-border)',
  conflict: 'var(--status-failed-border)',
  merge: 'var(--status-done-text)',
};

const statusBarOverrides: Readonly<Record<string, string>> = {
  running: 'var(--status-running-border)',
  failed: 'var(--status-failed-border)',
  paused: 'var(--status-paused-border)',
  cancelled: 'var(--status-cancelled-border)',
  interrupted: 'var(--status-interrupted-border)',
};

export interface TimelineLegendItem {
  readonly label: string;
  readonly color: string;
  readonly running?: boolean;
}

export const TIMELINE_LEGEND: readonly TimelineLegendItem[] = [
  { label: 'running', color: 'var(--status-running-border)', running: true },
  { label: 'setup', color: 'var(--status-running-border)' },
  { label: 'task', color: 'var(--status-done-border)' },
  { label: 'check', color: 'var(--status-verifying-border)' },
  { label: 'oracle pass', color: 'var(--status-done-border)' },
  { label: 'repair', color: 'var(--status-paused-border)' },
  { label: 'review', color: 'var(--status-reviewing-border)' },
  { label: 'failed', color: 'var(--status-failed-border)' },
];

export function attemptBarColor(attempt: Pick<AttemptRecord, 'kind' | 'status'>): string {
  return statusBarOverrides[attempt.status] ?? kindColors[attempt.kind] ?? 'var(--status-running-border)';
}

export function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

export interface AnchoredScrollParams {
  readonly currentScrollLeft: number;
  readonly anchorOffsetX: number;
  readonly currentChartWidth: number;
  readonly nextChartWidth: number;
}

export function computeAnchoredScrollLeft({
  currentScrollLeft,
  anchorOffsetX,
  currentChartWidth,
  nextChartWidth,
}: AnchoredScrollParams): number {
  const ratio = (currentScrollLeft + anchorOffsetX) / Math.max(1, currentChartWidth);
  return Math.max(0, ratio * nextChartWidth - anchorOffsetX);
}

export interface TimelineBarSegment {
  readonly label: string;
  readonly ratio: number;
  readonly color: string;
}

export function attemptBarSegments(attempt: Pick<AttemptRecord, 'checks'>): readonly TimelineBarSegment[] {
  const oracle = attempt.checks.find(c => c.name === 'oracle');
  if (!oracle) return [];
  const otherChecks = attempt.checks.filter(c => c.name !== 'oracle');
  const otherMs = otherChecks.reduce((sum, c) => sum + Math.max(0, c.durationMs), 0);
  const oracleMs = Math.max(0, oracle.durationMs);
  const total = otherMs + oracleMs;
  const oracleColor = oracle.passed ? 'var(--status-done-border)' : 'var(--status-failed-border)';
  if (total <= 0) {
    return [{ label: oracle.passed ? 'oracle pass' : 'oracle fail', ratio: 1, color: oracleColor }];
  }
  const segments: TimelineBarSegment[] = [];
  if (otherMs > 0) {
    const otherFailed = otherChecks.some(isHardCheckFailure);
    const oracleRatio = oracleMs > 0 ? oracleMs / total : 0.15;
    segments.push({
      label: 'checks',
      ratio: 1 - oracleRatio,
      color: otherFailed ? 'var(--status-failed-border)' : 'var(--status-verifying-border)',
    });
    segments.push({
      label: oracle.passed ? 'oracle pass' : 'oracle fail',
      ratio: oracleRatio,
      color: oracleColor,
    });
    return segments;
  }
  segments.push({
    label: oracle.passed ? 'oracle pass' : 'oracle fail',
    ratio: 1,
    color: oracleColor,
  });
  return segments;
}

export interface TimelineModelOptions {
  readonly nowMs?: number;
  readonly isRunning?: boolean;
}

export interface TimelineModel {
  readonly lanes: readonly string[];
  readonly minT: number;
  readonly maxT: number;
  readonly span: number;
  readonly byLane: ReadonlyMap<string, readonly AttemptRecord[]>;
  readonly isLive: boolean;
  readonly nowMs: number | null;
  readonly runningCount: number;
  readonly runningLanes: ReadonlySet<string>;
}

export function isAttemptRunning(attempt: Pick<AttemptRecord, 'status' | 'endedAt'>): boolean {
  return attempt.status === 'running' && attempt.endedAt === null;
}

export interface TimelineGroups {
  readonly count: number;
  readonly lanes: readonly string[];
  readonly minT: number;
  readonly staticMaxT: number;
  readonly byLane: ReadonlyMap<string, readonly AttemptRecord[]>;
  readonly runningCount: number;
  readonly runningLanes: ReadonlySet<string>;
}

export function groupTimelineAttempts(
  attempts: readonly AttemptRecord[],
  search = '',
): TimelineGroups {
  const query = normalizeSearchQuery(search);
  const filtered = query
    ? attempts.filter(attempt => {
        const lane = formatAttemptTarget(attempt, attempt.kind).toLowerCase();
        const kind = formatAttemptKind(attempt.kind).toLowerCase();
        return lane.includes(query)
          || kind.includes(query)
          || attempt.kind.toLowerCase().includes(query)
          || attempt.status.toLowerCase().includes(query)
          || (attempt.model ?? '').toLowerCase().includes(query)
          || attempt.checks.some(c => c.name.toLowerCase().includes(query));
      })
    : attempts;

  if (!filtered.length) {
    return {
      count: 0,
      lanes: [],
      minT: 0,
      staticMaxT: 1,
      byLane: new Map(),
      runningCount: 0,
      runningLanes: new Set(),
    };
  }

  const lanes: string[] = [];
  const byLane = new Map<string, AttemptRecord[]>();
  const runningLanes = new Set<string>();
  let runningCount = 0;
  let minT = Number.POSITIVE_INFINITY;
  let staticMaxT = Number.NEGATIVE_INFINITY;

  for (const attempt of filtered) {
    const lane = formatAttemptTarget(attempt, attempt.kind);
    const bucket = byLane.get(lane);
    if (bucket) bucket.push(attempt);
    else {
      lanes.push(lane);
      byLane.set(lane, [attempt]);
    }
    if (isAttemptRunning(attempt)) {
      runningCount++;
      runningLanes.add(lane);
    }
    if (attempt.startedAt < minT) minT = attempt.startedAt;
    const end = attempt.startedAt + (attemptDurationMs(attempt) ?? 0);
    if (end > staticMaxT) staticMaxT = end;
  }

  return {
    count: filtered.length,
    lanes,
    minT,
    staticMaxT,
    byLane,
    runningCount,
    runningLanes,
  };
}

export function resolveTimelineModel(
  groups: TimelineGroups,
  options: TimelineModelOptions = {},
): TimelineModel {
  if (!groups.count) {
    return {
      lanes: groups.lanes,
      minT: 0,
      maxT: 1,
      span: 1,
      byLane: groups.byLane,
      isLive: false,
      nowMs: null,
      runningCount: 0,
      runningLanes: groups.runningLanes,
    };
  }
  const isLive = options.nowMs !== undefined && (Boolean(options.isRunning) || groups.runningCount > 0);
  const effectiveNow = isLive ? options.nowMs! : null;
  const maxT = effectiveNow !== null && effectiveNow > groups.staticMaxT ? effectiveNow : groups.staticMaxT;
  const clampedMaxT = Math.max(maxT, groups.minT + 1000);
  return {
    lanes: groups.lanes,
    minT: groups.minT,
    maxT: clampedMaxT,
    span: Math.max(1, clampedMaxT - groups.minT),
    byLane: groups.byLane,
    isLive,
    nowMs: effectiveNow,
    runningCount: groups.runningCount,
    runningLanes: groups.runningLanes,
  };
}

export function buildTimelineModel(
  attempts: readonly AttemptRecord[],
  search = '',
  options: TimelineModelOptions = {},
): TimelineModel {
  return resolveTimelineModel(groupTimelineAttempts(attempts, search), options);
}

export function timelineNowX(
  model: Pick<TimelineModel, 'isLive' | 'nowMs' | 'minT' | 'span'>,
  chartWidth: number,
): number | null {
  if (!model.isLive || model.nowMs === null) return null;
  return Math.min(chartWidth, Math.max(0, ((model.nowMs - model.minT) / model.span) * chartWidth));
}

export interface TimelineTick {
  readonly x: number;
  readonly label: string;
}

export function buildTimelineTicks(chartWidth: number, span: number): readonly TimelineTick[] {
  const count = Math.max(4, Math.min(12, Math.round(chartWidth / 140)));
  return Array.from({ length: count + 1 }, (_, index) => {
    const ratio = index / count;
    return {
      x: ratio * chartWidth,
      label: `${((span * ratio) / 1000).toFixed(1)}s`,
    };
  });
}

export interface AttemptBarMetrics {
  readonly left: number;
  readonly width: number;
  readonly durationMs: number | null;
}

export function attemptBarMetrics(
  attempt: Pick<AttemptRecord, 'startedAt' | 'endedAt' | 'durationMs'> & Partial<Pick<AttemptRecord, 'status'>>,
  model: Pick<TimelineModel, 'minT' | 'span'> & Partial<Pick<TimelineModel, 'nowMs'>>,
  chartWidth: number,
): AttemptBarMetrics {
  const durationMs = attemptDurationMs(attempt, model.nowMs ?? undefined);
  const left = ((attempt.startedAt - model.minT) / model.span) * chartWidth;
  const rawWidth = ((durationMs ?? 0) / model.span) * chartWidth;
  return { left, width: Math.max(MIN_BAR_WIDTH, rawWidth), durationMs };
}
