import { describe, expect, it } from 'vitest';
import {
  attemptDurationMs,
  formatAttemptKind,
  formatAttemptLabel,
  formatAttemptLane,
  formatAttemptTarget,
  formatDuration,
} from '../../../src/observability/client/format.ts';
import {
  attemptBarMetrics,
  buildTimelineModel,
  buildTimelineTicks,
  clampZoom,
  computeAnchoredScrollLeft,
  MAX_ZOOM,
  MIN_BAR_WIDTH,
  MIN_ZOOM,
} from '../../../src/observability/client/timeline-model.ts';
import type { AttemptRecord } from '../../../src/state/store.ts';

function makeAttempt(overrides: Partial<AttemptRecord> & { readonly id: number }): AttemptRecord {
  return {
    sessionId: 'sess-1',
    unitId: null,
    taskId: null,
    kind: 'task',
    role: 'worker',
    status: 'passed',
    baseCommit: null,
    resultCommit: null,
    model: 'test-model',
    promptHash: null,
    inputTokens: 100,
    outputTokens: 50,
    cacheRead: null,
    cacheWrite: null,
    cost: 0.001,
    startedAt: 1000,
    endedAt: 2000,
    durationMs: 1000,
    summary: null,
    diagnostics: null,
    checks: [],
    findings: [],
    ...overrides,
  };
}

describe('observability attempt formatting', () => {
  it('formats targets, kinds, labels, lanes, and durations consistently', () => {
    expect(formatAttemptKind('task')).toBe('Implement');
    expect(formatAttemptKind('conflict')).toBe('Conflict Resolution');
    expect(formatAttemptKind('custom')).toBe('custom');

    expect(formatAttemptTarget({ unitId: 'invoice', taskId: 'invoice-cli' })).toBe('invoice/invoice-cli');
    expect(formatAttemptTarget({ unitId: null, taskId: 'orphan-task' })).toBe('orphan-task');
    expect(formatAttemptTarget({ unitId: 'invoice', taskId: null })).toBe('invoice');
    expect(formatAttemptTarget({ unitId: null, taskId: null })).toBe('workspace');

    expect(formatAttemptLabel({ kind: 'task', unitId: 'invoice', taskId: 'invoice-cli' })).toBe(
      'invoice/invoice-cli · Implement',
    );
    expect(formatAttemptLane({ kind: 'plan', unitId: null, taskId: null })).toBe('plan');
    expect(formatAttemptLane({ kind: 'task', unitId: null, taskId: 'orphan-task' })).toBe('orphan-task');

    expect(attemptDurationMs({ startedAt: 1000, endedAt: 1120, durationMs: null })).toBe(120);
    expect(attemptDurationMs({ startedAt: 1000, endedAt: null, durationMs: 250 })).toBe(250);
    expect(formatDuration(120)).toBe('0.1s');
    expect(formatDuration(null)).toBe('-');
  });
});

describe('observability timeline model', () => {
  it('groups attempts into lanes and preserves exact sub-500ms durations while clamping visual bar width', () => {
    const attempts = [
      makeAttempt({ id: 1, kind: 'plan', startedAt: 1000, endedAt: 1120, durationMs: null }),
      makeAttempt({ id: 2, unitId: 'money', taskId: 'money-core', startedAt: 1120, endedAt: 3120, durationMs: 2000 }),
      makeAttempt({ id: 3, unitId: 'money', taskId: 'money-core', startedAt: 3120, endedAt: 5000, durationMs: 1880 }),
    ];

    const model = buildTimelineModel(attempts);
    expect(model.lanes).toEqual(['plan', 'money/money-core']);
    expect(model.minT).toBe(1000);
    expect(model.maxT).toBe(5000);
    expect(model.span).toBe(4000);

    const shortBar = attemptBarMetrics(attempts[0]!, model.minT, model.span, 100);
    expect(shortBar.durationMs).toBe(120);
    expect(shortBar.left).toBe(0);
    expect(shortBar.width).toBe(MIN_BAR_WIDTH);

    const longBar = attemptBarMetrics(attempts[1]!, model.minT, model.span, 400);
    expect(longBar.left).toBeCloseTo(12, 5);
    expect(longBar.width).toBeCloseTo(200, 5);
  });

  it('computes ticks, clamps zoom, and preserves cursor anchor position on zoom', () => {
    const ticks = buildTimelineTicks(700, 10_000);
    expect(ticks.length).toBeGreaterThanOrEqual(5);
    expect(ticks[0]).toEqual({ x: 0, label: '0.0s' });
    expect(ticks.at(-1)).toEqual({ x: 700, label: '10.0s' });

    expect(clampZoom(0.1)).toBe(MIN_ZOOM);
    expect(clampZoom(99)).toBe(MAX_ZOOM);

    const nextScroll = computeAnchoredScrollLeft({
      currentScrollLeft: 100,
      anchorOffsetX: 200,
      currentChartWidth: 600,
      nextChartWidth: 1200,
    });
    expect(nextScroll).toBe(400);
  });
});
