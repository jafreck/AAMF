import { describe, expect, it } from 'vitest';
import {
  attemptDurationMs,
  formatAttemptHighlights,
  formatAttemptKind,
  formatAttemptLabel,
  formatAttemptTarget,
  formatCompactCount,
  formatDuration,
  formatOracleStatus,
  formatStepStatus,
  isBlockingFinding,
  latestReviewFindings,
  shortCommit,
} from '../../../src/observability/client/format.ts';
import {
  attemptBarColor,
  attemptBarMetrics,
  attemptBarSegments,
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
    scope: overrides.unitId ? 'unit' : 'finalization',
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
  it('formats targets, kinds, labels, and durations consistently', () => {
    expect(formatAttemptKind('task')).toBe('Implement');
    expect(formatAttemptKind('conflict')).toBe('Conflict Resolution');
    expect(formatAttemptKind('custom')).toBe('custom');

    expect(formatAttemptTarget({ unitId: 'invoice', taskId: 'invoice-cli' })).toBe('invoice/invoice-cli');
    expect(formatAttemptTarget({ unitId: null, taskId: 'orphan-task' })).toBe('orphan-task');
    expect(formatAttemptTarget({ unitId: 'invoice', taskId: null })).toBe('invoice');
    expect(formatAttemptTarget({ unitId: null, taskId: null })).toBe('workspace');
    expect(formatAttemptTarget({ unitId: null, taskId: null }, 'plan')).toBe('plan');

    expect(formatAttemptLabel({ kind: 'task', unitId: 'invoice', taskId: 'invoice-cli' })).toBe(
      'invoice/invoice-cli · Implement',
    );

    expect(attemptDurationMs({ startedAt: 1000, endedAt: 1120, durationMs: null })).toBe(120);
    expect(attemptDurationMs({ startedAt: 1000, endedAt: null, durationMs: 250 })).toBe(250);
    expect(attemptDurationMs({ startedAt: 1000, endedAt: null, durationMs: null })).toBeNull();
    expect(formatDuration(120)).toBe('0.1s');
    expect(formatDuration(null)).toBe('-');
    expect(shortCommit('0123456789abcdef')).toBe('01234567');
    expect(shortCommit('0123456789abcdef', 12)).toBe('0123456789ab');
    expect(shortCommit(null)).toBe('-');
    expect(shortCommit(undefined)).toBe('-');

    expect(formatOracleStatus('done')).toBe('pass');
    expect(formatOracleStatus('failed')).toBe('fail');
    expect(formatOracleStatus('running')).toBe('running');
    expect(formatOracleStatus(null)).toBe('pending');
    expect(formatStepStatus('failed')).toBe('fail');
    expect(formatStepStatus('done')).toBe('done');
    expect(formatCompactCount(840)).toBe('840');
    expect(formatCompactCount(227_400)).toBe('227.4k');
    expect(formatCompactCount(1_250_000)).toBe('1.3M');

    expect(isBlockingFinding({ severity: 'major' })).toBe(true);
    expect(isBlockingFinding({ severity: 'minor' })).toBe(false);
    expect(isBlockingFinding({ severity: 'info' })).toBe(false);

    const review1 = makeAttempt({
      id: 10,
      kind: 'review',
      findings: [{ id: 'f1', severity: 'major', paths: ['src/a.ts'], message: 'Fix me' }],
    });
    const fix1 = makeAttempt({ id: 11, kind: 'repair' });
    const review2Clean = makeAttempt({ id: 12, kind: 'review', findings: [] });
    expect(latestReviewFindings([review1, fix1])).toEqual(review1.findings);
    expect(latestReviewFindings([review1, fix1, review2Clean])).toEqual([]);
  });
});

describe('observability timeline model', () => {
  it('groups attempts into lanes and preserves exact durations while clamping visual bar width', () => {
    const attempts = [
      makeAttempt({ id: 1, scope: 'setup', kind: 'plan', startedAt: 1000, endedAt: 1120, durationMs: null }),
      makeAttempt({ id: 2, unitId: 'money', taskId: 'money-core', startedAt: 1120, endedAt: 3120, durationMs: 2000 }),
      makeAttempt({ id: 3, unitId: 'money', taskId: 'money-core', startedAt: 3120, endedAt: null, durationMs: null, status: 'running' }),
    ];

    const model = buildTimelineModel(attempts);
    expect(model.lanes).toEqual(['setup', 'money/money-core']);
    expect(model.minT).toBe(1000);
    expect(model.maxT).toBe(3120);
    expect(model.span).toBe(2120);

    const shortBar = attemptBarMetrics(attempts[0]!, model, 100);
    expect(shortBar.durationMs).toBe(120);
    expect(shortBar.left).toBe(0);
    expect(shortBar.width).toBe(MIN_BAR_WIDTH);

    const longBar = attemptBarMetrics(attempts[1]!, model, 212);
    expect(longBar.left).toBeCloseTo(12, 5);
    expect(longBar.width).toBeCloseTo(200, 5);

    const runningBar = attemptBarMetrics(attempts[2]!, model, 212);
    expect(runningBar.durationMs).toBeNull();
    expect(runningBar.width).toBe(MIN_BAR_WIDTH);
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

  it('groups setup vs finalization lanes via attempt.scope and splits oracle check bar segments', () => {
    const attempts = [
      makeAttempt({ id: 1, scope: 'setup', kind: 'scaffold', startedAt: 1000, endedAt: 2000, durationMs: 1000 }),
      makeAttempt({ id: 2, scope: 'setup', kind: 'check', startedAt: 2000, endedAt: 3000, durationMs: 1000 }),
      makeAttempt({
        id: 3,
        scope: 'finalization',
        kind: 'check',
        status: 'failed',
        startedAt: 4000,
        endedAt: 9000,
        durationMs: 5000,
        checks: [
          { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1000, output: 'ok' },
          { name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 4000, output: 'fail' },
        ],
      }),
    ];

    expect(formatAttemptTarget(attempts[1]!)).toBe('setup');
    expect(formatAttemptTarget(attempts[2]!)).toBe('finalization');
    expect(formatAttemptHighlights(attempts[2]!)).toEqual([
      { label: '◆ oracle fail', status: 'failed' },
    ]);

    const model = buildTimelineModel(attempts);
    expect(model.lanes).toEqual(['setup', 'finalization']);

    const segments = attemptBarSegments(attempts[2]!);
    expect(segments).toHaveLength(2);
    expect(segments[0]?.ratio).toBeCloseTo(0.2, 5);
    expect(segments[1]?.ratio).toBeCloseTo(0.8, 5);

    const zeroMsOracleSegments = attemptBarSegments(makeAttempt({
      id: 4,
      scope: 'finalization',
      kind: 'check',
      status: 'failed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1000, output: 'ok' },
        { name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 0, output: 'instant fail' },
      ],
    }));
    expect(zeroMsOracleSegments).toHaveLength(2);
    expect(zeroMsOracleSegments[1]?.ratio).toBeGreaterThan(0);
    expect(zeroMsOracleSegments[0]!.ratio + zeroMsOracleSegments[1]!.ratio).toBeCloseTo(1, 5);

    const oracleFiltered = buildTimelineModel(attempts, 'oracle');
    expect(oracleFiltered.lanes).toEqual(['finalization']);

    expect(attemptBarColor({ kind: 'task', status: 'paused' })).toBe('var(--status-paused-border)');
    expect(attemptBarColor({ kind: 'task', status: 'cancelled' })).toBe('var(--status-cancelled-border)');
    expect(attemptBarColor({ kind: 'task', status: 'interrupted' })).toBe('var(--status-interrupted-border)');
    expect(attemptBarColor({ kind: 'task', status: 'passed' })).toBe('var(--status-done-border)');
  });
});
