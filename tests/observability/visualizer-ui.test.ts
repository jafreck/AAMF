import { describe, expect, it } from 'vitest';
import {
  createEmptyVisualizerPayload, createWaitingSnapshot, renderMigrationVisualizerHtml, type ProgressSnapshot,
} from '../../src/observability/index.js';
import { escapeHtml, formatCompactDuration, formatDuration, truncateText } from '../../src/observability/visualizer-ui/format.js';
import { inspectEntity } from '../../visualizer/src/inspector.js';
import { createInitialState } from '../../visualizer/src/state.js';
import type { VisualizerConfig } from '../../visualizer/src/types.js';

function makeRichSnapshot(): ProgressSnapshot {
  return {
    ...createWaitingSnapshot('sqlite-rust', () => Date.parse('2026-12-14T18:00:00.000Z')),
    runId: 'run-rich-1',
    generation: 2,
    runStatus: 'running',
    runPid: 42424,
    currentStage: 3,
    stageLabel: 'Stage 3: Unit-Scoped DAG Build & Certification',
    wallTimeMs: 9_000_000,
    activeWallTimeMs: 7_560_000,
    calendarSpanMs: 12_600_000,
    pausedTimeMs: 5_040_000,
    totalComputeMs: 45_000_000,
    totalGateMs: 1_200_000,
    sessionCount: 3,
    sessions: [
      {
        sessionId: 'ses-1',
        index: 1,
        generation: 0,
        pid: 1001,
        hostname: 'h1',
        command: 'run',
        startedAt: '2026-12-14T10:00:00.000Z',
        endedAt: '2026-12-14T11:00:00.000Z',
        durationMs: 3_600_000,
        exitStatus: 'failed',
        invocations: 20,
        costUsd: 12.5,
      },
      {
        sessionId: 'ses-3',
        index: 3,
        generation: 2,
        pid: 42424,
        hostname: 'h1',
        command: 'resume',
        startedAt: '2026-12-14T17:00:00.000Z',
        durationMs: 3_960_000,
        exitStatus: 'running',
        pauseBeforeMs: 5_040_000,
        invocations: 15,
        costUsd: 8.75,
      },
    ],
    activeAgents: [
      {
        id: 'inv-live-1',
        stage: 3,
        role: 'implementer',
        unitId: 'vdbe',
        taskId: 'vdbe-t2',
        attempt: 1,
        model: 'claude-sonnet-4.5',
        startedAt: '2026-12-14T17:58:00.000Z',
        elapsedMs: 120_000,
        label: 'vdbe-t2',
        hasLogFile: true,
        sessionId: 'ses-3',
      },
    ],
    stages: [
      { stage: 0, shortLabel: 'Stage 0', title: 'Index & Baseline', status: 'done', activeDurationMs: 120_000, computeMs: 0, gateMs: 60_000, costUsd: 0, invocations: 0, substeps: [] },
      { stage: 1, shortLabel: 'Stage 1', title: 'Architect', status: 'done', activeDurationMs: 1_800_000, computeMs: 1_500_000, gateMs: 0, costUsd: 3.95, invocations: 4, substeps: [] },
      { stage: 2, shortLabel: 'Stage 2', title: 'Scaffold & Freeze', status: 'done', activeDurationMs: 300_000, computeMs: 0, gateMs: 120_000, costUsd: 0, invocations: 0, substeps: [] },
      { stage: 3, shortLabel: 'Stage 3', title: 'Unit Build & Certify', status: 'active', activeDurationMs: 5_340_000, computeMs: 43_500_000, gateMs: 1_020_000, costUsd: 17.3, invocations: 31, substeps: [] },
      { stage: 4, shortLabel: 'Stage 4', title: 'Finalize & Certify', status: 'pending', activeDurationMs: 0, computeMs: 0, gateMs: 0, costUsd: 0, invocations: 0, substeps: [] },
    ],
    activeWorkers: 1,
    maxWorkers: 8,
    tasksTotal: 4,
    tasksCompleted: 2,
    tasksPublished: 1,
    tasksWipCompleted: 1,
    tasksFailed: 1,
    tasksRunning: 1,
    unitsTotal: 3,
    unitsCertified: 1,
    unitsProvisional: 0,
    invocations: 35,
    usageCoverage: { complete: 32, partial: 1, unavailable: 2, unknown: 0 },
    cacheWriteTokens: 1234,
    cacheHitRate: 0.94,
    costUsd: 21.25,
    units: [
      { unitId: 'btree', name: 'B-Tree Engine', targetPath: 'crates/btree', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
      { unitId: 'vdbe', name: 'VDBE Engine', targetPath: 'crates/vdbe', dependsOn: ['btree'], status: 'in-progress', totalTasks: 2, completedTasks: 1 },
      { unitId: 'pager', name: 'Pager Core', targetPath: 'crates/pager', dependsOn: ['btree'], status: 'failed', totalTasks: 1, completedTasks: 0 },
    ],
    tasks: [
      { taskId: 'btree-t1', unitId: 'btree', name: 'B-Tree Engine: Page Codec', dependsOn: [], difficulty: 'low', estimatedLines: 180, status: 'integrated' },
      { taskId: 'vdbe-t1', unitId: 'vdbe', name: 'VDBE Engine: Opcode Table', dependsOn: ['btree-t1'], difficulty: 'medium', estimatedLines: 450, status: 'integrated', wipCompleted: true },
      { taskId: 'vdbe-t2', unitId: 'vdbe', name: 'VDBE Engine: Step Executor', dependsOn: ['vdbe-t1'], difficulty: 'high', estimatedLines: 900, status: 'running' },
      { taskId: 'pager-t1', unitId: 'pager', name: 'Pager Core: WAL Index', dependsOn: ['btree-t1'], difficulty: 'high', estimatedLines: 750, status: 'failed', lastError: 'link error' },
    ],
    unitTelemetry: {
      btree: { activeWallMs: 900_000, computeMs: 800_000, gateMs: 100_000, costUsd: 4.5, invocations: 5, publishedTasks: 1, wipCompletedTasks: 0, openDebtCount: 0 },
      vdbe: { activeWallMs: 3_600_000, computeMs: 3_000_000, gateMs: 200_000, costUsd: 12.1, invocations: 18, activePhase: 'Audit 8/22', activeAgentCount: 1, publishedTasks: 0, wipCompletedTasks: 1, openDebtCount: 4 },
      pager: { activeWallMs: 840_000, computeMs: 700_000, gateMs: 140_000, costUsd: 0.7, invocations: 3, publishedTasks: 0, wipCompletedTasks: 0, openObligationsCount: 2 },
    },
    taskTelemetry: {
      'btree-t1': { durationMs: 185_000, computeMs: 160_000, costUsd: 1.42, attempts: 1, invocations: 2 },
      'vdbe-t1': { durationMs: 420_000, computeMs: 390_000, costUsd: 3.15, attempts: 2, invocations: 4, wipCompleted: true },
    },
  };
}

describe('observability/visualizer-ui modular renderer', () => {
  it('formats durations, compact durations, truncation, and HTML escaping cleanly', () => {
    expect(formatDuration(0)).toBe('0.0s');
    expect(formatDuration(-50)).toBe('0.0s');
    expect(formatDuration(4500)).toBe('4.5s');
    expect(formatDuration(125_000)).toBe('2m 5s');
    expect(formatDuration(3_725_000)).toBe('1h 2m 5s');

    expect(formatCompactDuration(0)).toBe('0s');
    expect(formatCompactDuration(45_000)).toBe('45s');
    expect(formatCompactDuration(120_000)).toBe('2m');
    expect(formatCompactDuration(125_000)).toBe('2m 5s');
    expect(formatCompactDuration(3_600_000)).toBe('1h');
    expect(formatCompactDuration(3_720_000)).toBe('1h 2m');

    expect(truncateText('short', 10)).toBe('short');
    expect(truncateText('very-long-identifier', 8)).toBe('very-lo…');
    expect(escapeHtml(`"<'&'>`)).toBe('&quot;&lt;&#39;&amp;&#39;&gt;');
  });

  it('renders and escapes ledger warnings and handles unavailable detail requests in the live client', async () => {
    const snapshot = {
      ...makeRichSnapshot(),
      ledgerDegradation: { state: 'unreadable' as const, message: 'broken <ledger> & path' },
    };
    const html = await renderMigrationVisualizerHtml(snapshot, { liveEndpoint: '/api/events' });
    expect(html).toContain('ledger-degradation-banner');
    expect(html).toContain('broken \u003cledger\u003e \u0026 path'.replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026'));
    expect(html).not.toContain('broken <ledger>');
  });

  it('re-renders an open inspector when ledger recovery returns identical detail', async () => {
    const snap = makeRichSnapshot();
    const payload = createEmptyVisualizerPayload(snap);
    const config: VisualizerConfig = {
      ...payload,
      liveEndpoint: '/api/events',
      taskStyles: {},
      unitStyles: {},
      taskOrder: [],
      unitOrder: [],
      edgeColors: {},
      defaultStages: [],
    };
    const state = createInitialState(config);
    state.selectedEntity = { kind: 'stage', id: '5', title: 'Stage 5', crumbs: [] };

    const detail = JSON.stringify({
      kind: 'stage',
      id: '5',
      title: 'Stage 5',
      runId: snap.runId,
      invocations: [],
      attempts: [],
      gates: [],
      spans: [],
      trace: [],
      logs: [],
      outputFormatted: '',
      outputRaw: '',
      outputTruncated: false,
    });
    const responses = [
      new Response(detail),
      new Response(JSON.stringify({ error: 'Unreadable ledger' }), { status: 503 }),
      new Response(detail),
    ];
    const rendered: string[] = [];
    const mockFetch = (() => Promise.resolve(responses.shift()!)) as unknown as typeof fetch;
    for (let i = 0; i < 3; i += 1) {
      await inspectEntity(
        state,
        'stage',
        '5',
        { silent: true },
        mockFetch,
        (s) => rendered.push(s.inspectorLedgerError || s.inspectedDetail?.title || ''),
      );
    }
    expect(rendered).toEqual(['Stage 5', 'Unreadable ledger', 'Stage 5']);
  });
});
