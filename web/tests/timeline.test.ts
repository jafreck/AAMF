import { describe, expect, it } from 'vitest';
import {
  attemptDurationMs,
  formatAttemptHighlights,
  formatAttemptKind,
  formatAttemptLabel,
  formatAttemptTarget,
  formatCompactCount,
  formatCost,
  formatDuration,
  formatOracleStatus,
  formatStepStatus,
  isBlockingFinding,
  latestReviewFindings,
  shortCommit,
} from '../src/client/format.ts';
import { activeWorkers, computeRunTelemetry, formatElapsed } from '../src/client/stages.ts';
import {
  attemptBarColor,
  attemptBarMetrics,
  attemptBarSegments,
  buildTimelineModel,
  buildTimelineTicks,
  clampZoom,
  computeAnchoredScrollLeft,
  isAttemptRunning,
  MAX_ZOOM,
  MIN_BAR_WIDTH,
  MIN_ZOOM,
  timelineNowX,
} from '../src/client/timeline-model.ts';
import type { AttemptRecord, DashboardSnapshot } from '../src/model.ts';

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

describe('run telemetry', () => {
  const snapshot: DashboardSnapshot = {
    availability: 'ready',
    marker: { runId: 'run-a', revision: 2 },
    run: {
      id: 'run-a', name: 'sample', status: 'running', headCommit: null, architecture: null,
      sourceFingerprint: null, skippedSources: [], error: null, createdAt: 1000, updatedAt: 3000,
    },
    live: { active: true, phase: 'executing', detail: null, check: null },
    setup: { status: 'done', doneCount: 3, totalCount: 3, repairCount: 0, cost: null, steps: [], attemptIds: [] },
    finalization: {
      status: 'pending', oracleConfigured: false, reviewConfigured: false, oracleStatus: null, latestChecks: [],
      repairCount: 0, reviewCount: 0, cost: null, checkpointCommit: null, steps: [], attemptIds: [],
    },
    units: [], tasks: [], guidance: [], checkpoints: [], events: [],
    attempts: [
      makeAttempt({ id: 1, unitId: 'alpha', cost: 0.12 }),
      makeAttempt({ id: 2, unitId: 'beta', startedAt: 3000, status: 'running', endedAt: null, durationMs: null, cost: null }),
    ],
    totals: { calls: 1, inputTokens: 100, outputTokens: 50, cacheRead: 0, cacheWrite: 0, cost: 0.12 },
  };

  it('projects only live workers and derives elapsed time and cost per minute', () => {
    expect(activeWorkers(snapshot).map(worker => worker.id)).toEqual([2]);
    const telemetry = computeRunTelemetry(snapshot, 121_000);
    expect(telemetry).toEqual({ elapsedMs: 120_000, burnRatePerMin: 0.06 });
    expect(formatElapsed(telemetry.elapsedMs)).toBe('2m 00s');
  });

  it('keeps unpriced totals and burn rate distinct from zero', () => {
    const unpriced = { ...snapshot, totals: { ...snapshot.totals, cost: null } };
    expect(formatCost(unpriced.totals.cost)).toBe('-');
    expect(computeRunTelemetry(unpriced, 61_000).burnRatePerMin).toBeNull();
  });

  it('ignores stale workers and freezes elapsed time without a live session', () => {
    const stale = { ...snapshot, live: { ...snapshot.live, active: false } };
    expect(activeWorkers(stale)).toEqual([]);
    expect(computeRunTelemetry(stale, 61_000).elapsedMs).toBe(2000);
    expect(computeRunTelemetry(stale, 601_000).elapsedMs).toBe(2000);
  });
});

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

    expect(attemptBarColor({ kind: 'task', status: 'running' })).toBe('var(--status-running-border)');
    expect(attemptBarColor({ kind: 'task', status: 'paused' })).toBe('var(--status-paused-border)');
    expect(attemptBarColor({ kind: 'task', status: 'cancelled' })).toBe('var(--status-cancelled-border)');
    expect(attemptBarColor({ kind: 'task', status: 'interrupted' })).toBe('var(--status-interrupted-border)');
    expect(attemptBarColor({ kind: 'task', status: 'passed' })).toBe('var(--status-done-border)');
  });

  it('advances running agent bars and timeline span with nowMs until the run completes', () => {
    const done = makeAttempt({
      id: 1,
      unitId: 'money',
      taskId: 'money-types',
      startedAt: 1000,
      endedAt: 3000,
      durationMs: 2000,
      status: 'passed',
    });
    const running = makeAttempt({
      id: 2,
      unitId: 'money',
      taskId: 'money-ops',
      model: 'gemini-3-pro',
      startedAt: 3000,
      endedAt: null,
      durationMs: null,
      status: 'running',
    });

    expect(isAttemptRunning(done)).toBe(false);
    expect(isAttemptRunning(running)).toBe(true);
    expect(attemptDurationMs(running, 7000)).toBe(4000);
    expect(attemptDurationMs(done, 7000)).toBe(2000);

    const liveModel = buildTimelineModel([done, running], '', { nowMs: 7000, isRunning: true });
    expect(liveModel.isLive).toBe(true);
    expect(liveModel.runningCount).toBe(1);
    expect([...liveModel.runningLanes]).toEqual(['money/money-ops']);
    expect(liveModel.minT).toBe(1000);
    expect(liveModel.maxT).toBe(7000);
    expect(liveModel.span).toBe(6000);
    expect(timelineNowX(liveModel, 600)).toBeCloseTo(600, 5);

    const runningMetrics = attemptBarMetrics(running, liveModel, 600);
    expect(runningMetrics.durationMs).toBe(4000);
    expect(runningMetrics.left).toBeCloseTo(200, 5);
    expect(runningMetrics.width).toBeCloseTo(400, 5);

    const laterModel = buildTimelineModel([done, running], '', { nowMs: 11_000, isRunning: true });
    expect(laterModel.maxT).toBe(11_000);
    const laterRunning = attemptBarMetrics(running, laterModel, 1000);
    expect(laterRunning.durationMs).toBe(8000);
    expect(laterRunning.width).toBeCloseTo(800, 5);

    const betweenAttempts = buildTimelineModel([done], '', { nowMs: 9000, isRunning: true });
    expect(betweenAttempts.isLive).toBe(true);
    expect(betweenAttempts.runningCount).toBe(0);
    expect(betweenAttempts.maxT).toBe(9000);
    expect(timelineNowX(betweenAttempts, 800)).toBeCloseTo(800, 5);

    const completed = buildTimelineModel([done], '', { nowMs: 9000, isRunning: false });
    expect(completed.isLive).toBe(false);
    expect(completed.maxT).toBe(3000);
    expect(timelineNowX(completed, 800)).toBeNull();

    const statusFiltered = buildTimelineModel([done, running], 'running', { nowMs: 7000, isRunning: true });
    expect(statusFiltered.lanes).toEqual(['money/money-ops']);
    expect(statusFiltered.runningCount).toBe(1);
  });
});
