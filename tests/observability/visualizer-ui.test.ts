import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  buildVisualizerPayload,
  computeTaskGraphLayout,
  computeTopologyHash,
  computeUnitGraphLayout,
  createEmptyVisualizerPayload,
  createWaitingSnapshot,
  renderGraphSvg,
  renderMigrationVisualizerHtml,
  renderVisualizerPayloadHtml,
  type ProgressSnapshot,
} from '../../src/observability/index.js';
import { renderVisualizerClientScript } from '../../src/observability/visualizer-ui/client.js';
import { renderVisualizerStyles } from '../../src/observability/visualizer-ui/styles.js';
import {
  escapeHtml,
  formatCompactDuration,
  formatDuration,
  truncateText,
} from '../../src/observability/visualizer-ui/svg.js';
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
        lastHeartbeatAt: '2026-12-14T11:00:00.000Z',
        endedAt: '2026-12-14T11:00:00.000Z',
        durationMs: 3_600_000,
        exitStatus: 'crashed',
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
        lastHeartbeatAt: '2026-12-14T18:00:00.000Z',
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
    expect(html).toContain('Run ledger unreadable');
    expect(html).toContain('broken &lt;ledger&gt; &amp; path');
    expect(html).not.toContain('broken <ledger>');
    const js = renderVisualizerClientScript();
    expect(() => new Script(js)).not.toThrow();
    expect(js).not.toMatch(/<\/script/i);
    expect(js).toContain('res.status !== 503');
    expect(js).toContain('renderLedgerDetailError(state.inspectorLedgerError)');
    expect(js).toContain('renderLedgerDetailError(state.timelineLedgerError)');
    expect(js).toContain('renderLedgerDetailError(state.historyLedgerError)');
    expect(js).toContain('renderLedgerDetailError(state.stageEarlyLedgerError)');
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

  it('renders rich Unit and Task ELK SVG cards with segmented bars, debt/WIP badges, telemetry footers, and collapsible group headers', async () => {
    const snap = makeRichSnapshot();
    const payload = await buildVisualizerPayload(snap);

    // Unit SVG (96px tall cards in payload)
    const unitSvg = renderGraphSvg(payload.unitLayout, 'units', true);
    expect(unitSvg).toContain('data-node-id="vdbe"');
    expect(unitSvg).toContain('dag-bar-pub');
    expect(unitSvg).toContain('dag-bar-wip');
    expect(unitSvg).toContain('dag-bar-run');
    expect(unitSvg).toContain('dag-bar-fail');
    expect(unitSvg).toContain('▲ 4 debt');
    expect(unitSvg).toContain('4 open Stage 3 audit-debt findings tracked for Stage 4 verification/oracle closure');
    expect(unitSvg).not.toContain('▲ 2 debt');
    expect(unitSvg).toContain('● Audit 8/22');
    expect(unitSvg).toContain('+1 WIP');
    expect(unitSvg).toContain('15m · $4.50');

    // Standard 84px unit layout also renders cleanly without overflow
    const compactUnitLayout = await computeUnitGraphLayout(snap, {
      telemetry: { units: snap.unitTelemetry! },
    });
    const compactUnitSvg = renderGraphSvg(compactUnitLayout, 'units', true);
    expect(compactUnitSvg).toContain('dag-unit-progress-text');
    expect(compactUnitSvg).toContain('▲ 4 debt');

    // Task SVG with disambiguated displayName, WIP badge, duration/attempts/cost telemetry, and collapsible groups
    const taskSvg = renderGraphSvg(payload.taskLayout, 'tasks', true);
    expect(taskSvg).toContain('Page Codec');
    expect(taskSvg).toContain('Opcode Table');
    expect(taskSvg).toContain('3m 5s · 1x · $1.42');
    expect(taskSvg).toContain('7m · 2x · $3.15');
    expect(taskSvg).toContain('>WIP<');
    expect(taskSvg).toContain('data-collapse-unit="vdbe"');
    expect(taskSvg).toContain('data-full-height=');
    expect(taskSvg).toContain('+1 WIP');
    expect(taskSvg).toContain('dag-edge-active');
  });

  it('assembles slim operator shell, KPI tooltips, stage rail timings, Stage 4 substeps/session dividers, and valid client script', async () => {
    const snap = makeRichSnapshot();
    const html = await renderMigrationVisualizerHtml(snap, {
      liveEndpoint: '/api/events',
      pollEndpoint: '/api/snapshot',
    });

    // Slim header & KPI tooltips
    expect(html).toContain('Session #3 · Gen 2');
    expect(html).toContain('1 published + 1 in unit WIP');
    expect(html).toContain('Active 2h 6m 0s');
    expect(html).toContain('Calendar 3h 30m 0s');
    expect(html).toContain('Paused 1h 24m 0s');
    expect(html).toContain('Agent compute 12h 30m');
    expect(html).toContain('Gates 20m');
    expect(html).toContain('$21.25');
    expect(html).toContain('>Estimated cost<');
    expect(html).toContain('32/35 calls fully metered');
    expect(html).toContain('32 complete, 1 partial, 2 unavailable, 0 unknown');
    expect(html).toContain('1,234 cache writes');
    expect(html).toContain('1 / 8');

    // Stage rail durations & costs
    expect(html).toContain('30m · $3.95');
    expect(html).toContain('1h 29m · $17.30');

    // Default Stage 3 scope is Unit ELK Graph with Active Now drawer + Timeline/History views + Inspector
    expect(html).toContain('data-view="graph"');
    expect(html).toContain('data-view="timeline"');
    expect(html).toContain('data-view="history"');
    expect(html).toContain('id="active-now-drawer"');
    expect(html).toContain('id="minimap-box"');
    expect(html).toContain('id="unit-breadcrumb-bar"');
    expect(html).toContain('id="toggle-collapse-done"');

    // CSS design system tokens and behaviors
    const css = renderVisualizerStyles();
    expect(css).toContain('.is-upstream');
    expect(css).toContain('.is-downstream');
    expect(css).toContain('.pause-gap-banner');
    expect(css).toContain('overscroll-behavior: contain');
    expect(css).toContain('.trace-task-chip');
    expect(css).toContain('.stage4-stepper');
    expect(css).toContain('flex-wrap: wrap;');
    expect(css).toContain('.stage-step[data-stage="4"]');
    expect(css).toContain('width: 156px;');
    expect(css).toContain('height: 96px;');
    expect(css).toContain('td.nowrap, th.nowrap');
    expect(css).toContain('.metric-box-label.artifact-name');
    expect(css).toContain('.panel-card-head .card-meta');
    expect(css).toContain('text-transform: none;');
    expect(css).toContain('.stage4-fanout-grid');
    expect(css).toContain('.stage4-worker-card');
    expect(css).toContain('.wave-badge');
    expect(css).toContain('.stage4-wave-lanes');
    expect(css).toContain('.stage4-wave-merge-bar');
    expect(css).toContain('.trace-item.trace-item-child');

    // Client script parses cleanly with zero syntax errors and exposes key capabilities
    const js = renderVisualizerClientScript();
    expect(() => new Script(js)).not.toThrow();
    expect(js).not.toMatch(/<\/script/i);
    expect(js).toContain('patchGraphSvgInPlace');
    expect(js).toContain('renderStage4ActiveBannerHtml');
    expect(js).toContain('renderStage4FanoutPanelHtml');
    expect(js).toContain('renderStage4WaveDetailsRowHtml');
    expect(js).toContain('data-details-key="s4-wave:r');
    expect(js).not.toContain('data-collapse-key');
    expect(js).toContain('appendWithChildren');
    expect(js).toContain('STAGE4_WAVE_OUTCOME_META');
    expect(js).toContain('prevScrollTop');
    expect(js).toContain('trace-item-child');
    expect(js).toContain('/api/layout/unit/');
    expect(js).toContain('/api/inspect/');
    expect(js).toContain('/api/timeline');
    expect(js).toContain('/api/history');
    expect(js).toContain('Include Prior Generations');
    expect(js).toContain('function snapshotDataKey(');
    expect(js).toContain('lastInspectedDetailJson');
    expect(js).toContain('stageEarlyReqSeq');
    expect(js).toContain('unitLayoutReqSeq');
    expect(js).toContain('restoreDetailsState');
    expect(js).toContain('startFallbackPolling');
    expect(js).toContain('stopFallbackPolling');
    expect(js).toContain('["ok", "failed", "running", "unsettled", "cancelled"]');
    expect(js).toContain('esc(kindTag[it.kind] ?? it.kind)');
    expect(js).toContain('? "Collapse" : "Expand"');
    expect(js).toContain('sp.name === "final" && sp.activeLine !== false');
    // Bug #2: clickable taskId badge in trace cards
    expect(js).toContain('trace-task-chip');
    expect(js).toContain('!(d.kind === "task" && d.id === it.taskId)');
    // Bug #4 & #9: no leftover Hide Details toggle
    expect(js).not.toContain('stage4-toggle');
    expect(html).not.toContain('stage4-toggle');
    expect(html).not.toContain('Hide Details');
    // Bug #5: unclamped fit + smart initialGraphFit + activeGroups focus
    expect(js).toContain('function initialGraphFit(');
    expect(js).toContain('Math.max(0.03, Math.min(1.15');
    expect(js).toContain('fullFitScale < 0.25');
    expect(js).toContain('activeGroups');
    // Bug #6: compact toolbar + dismissible minimap
    expect(js).toContain('minimapDismissed');
    expect(js).toContain('minimap-toggle');
    expect(html).toContain('>Collapse Done<');
    // Bug #7: proportional timeline session bars
    expect(js).toContain('maxSessionDur');
    expect(js).toContain('session-bar-track');
    // Bug #8: compact nowrap History timestamps
    expect(js).toContain('function fmtTimeCompact(');
    expect(js).toContain('class="mono nowrap"');
    // Bug #10: natural-case artifact filenames + invocations above artifacts + omit empty substeps/gates
    expect(js).toContain('artifact-name');
    expect(js.indexOf('Invocations</span></div>${invsHtml}')).toBeLessThan(
      js.indexOf('Stage Artifacts</span></div>${artifactsHtml}'),
    );
    expect(js).not.toContain('No recorded substeps yet for Stage');
    expect(js).not.toContain('No stage gates recorded yet for Stage');

    // Fallback when unitLayout is empty but taskLayout has tasks (wide-unit milestone legend note!)
    const taskOnlyPayload = {
      ...createEmptyVisualizerPayload(snap),
      taskLayout: await computeTaskGraphLayout({
        ...snap,
        units: [{ unitId: 'wide', name: 'Wide', dependsOn: [], status: 'in-progress', totalTasks: 3, completedTasks: 0 }],
        tasks: [
          { taskId: 'w1', unitId: 'wide', name: 'W1', dependsOn: [], estimatedLines: 4000, status: 'pending' },
          { taskId: 'w2', unitId: 'wide', name: 'W2', dependsOn: [], estimatedLines: 4000, status: 'pending' },
          { taskId: 'w3', unitId: 'wide', name: 'W3', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        ],
      }),
    };
    const taskOnlyHtml = renderVisualizerPayloadHtml(taskOnlyPayload);
    expect(taskOnlyHtml).toContain('(+2 milestones)');
    expect(computeTopologyHash(snap)).toMatch(/^[a-f0-9]{16}$/);
  });

  it('renders Stage 4 sub-stepper, session dividers, findings deltas, finalization invocations, and Jump to Failure button', async () => {
    const snap: ProgressSnapshot = {
      ...makeRichSnapshot(),
      runStatus: 'failed',
      runStatusReason: 'Stage 4 oracle verification failed',
      currentStage: 4,
      stageLabel: 'Stage 4: Finalize & Certify',
      stage4: {
        status: 'failed',
        currentRound: 3,
        maxRounds: 6,
        totalCostUsd: 3.01,
        totalDurationMs: 600_000,
        elapsedMs: 3_060_000,
        activeElapsedMs: 3_060_000,
        calendarElapsedMs: 7_200_000,
        latestGates: [],
        substeps: [
          { key: 'verify', label: 'Verify & Converge', status: 'done', durationMs: 120_000 },
          { key: 'cross-unit-audit', label: 'Cross-Unit Audit', status: 'active', durationMs: 45_000 },
          { key: 'e2e', label: 'E2E Tests', status: 'failed', durationMs: 0 },
          { key: 'final', label: 'Safe/Final', status: 'pending', durationMs: 0 },
        ],
        rounds: [
          {
            round: 1,
            scopeId: 'verified',
            treeOid: '11111111aaaa',
            startedAt: '2026-12-14T15:00:00.000Z',
            passed: false,
            findingCount: 5,
            gates: [],
            sessionIndex: 1,
            resolver: {
              id: 'interrupted', role: 'resolver', attempt: 1, status: 'unsettled', createdAt: '2026-12-14T15:00:00.000Z',
            },
          },
          {
            round: 2,
            scopeId: 'verified',
            treeOid: '22222222bbbb',
            startedAt: '2026-12-14T16:00:00.000Z',
            passed: false,
            findingCount: 2,
            findingsDelta: -3,
            gates: [],
            sessionIndex: 2,
          },
          {
            round: 3,
            scopeId: 'verified',
            treeOid: '33333333cccc',
            startedAt: '2026-12-14T16:30:00.000Z',
            passed: false,
            findingCount: 4,
            findingsDelta: 2,
            gates: [],
            sessionIndex: 2,
            resolver: {
              id: 'inv-s4-r3',
              role: 'resolver',
              attempt: 3,
              status: 'failed',
              model: 'sonnet',
              durationMs: 90_000,
              costUsd: 0.45,
              createdAt: '2026-12-14T16:32:00.000Z',
            },
          },
        ],
        finalizationInvocations: [
          { id: 'inv-aud-1', role: 'auditor', attempt: 1, status: 'ok', model: 'sonnet', durationMs: 60_000, costUsd: 0.3, createdAt: '2026-12-14T16:35:00.000Z' },
          { id: 'inv-e2e-1', role: 'e2e-tester', attempt: 1, status: 'running', model: 'sonnet', createdAt: '2026-12-14T16:36:00.000Z' },
          { role: 'doc-writer', attempt: 1, status: 'failed', createdAt: '2026-12-14T16:37:00.000Z' },
        ],
        openObligations: { total: 0, byUnit: [], byKind: {} },
        activeInvocations: [],
      },
    };

    const html = await renderMigrationVisualizerHtml(snap);
    expect(html).toContain('Jump to Failure →');
    expect(html).toContain('Verify &amp; Converge');
    expect(html).toContain('Cross-Unit Audit');
    expect(html).toContain('— Session #2 (Resumed) —');
    expect(html).toContain('— Session #1 —');
    expect(html).toContain('delta-good">-3<');
    expect(html).toContain('delta-bad">+2<');
    expect(html).toContain('data-open-output="inv-s4-r3"');
    expect(html).toContain('Finalization &amp; Audit Invocations (3)');
    expect(html).toContain('data-open-output="inv-aud-1"');
    expect(html).toContain('R3 · 51m · $3.01');
    expect(html).not.toContain('R3/6 · 51m · $3.01');
    expect(html).toContain('Stage 4 estimate: $3.01');
    expect(html).toContain('>Unsettled</span>');
    expect(html).toContain('No final invocation receipt</span>');
  });

  it('guards final safe-point completion with activeLine !== false and emits exact SVG patching classes', async () => {
    const base = makeRichSnapshot();
    const { runStatus: _omitted, ...withoutExplicitStatus } = base;

    // Rewound final safe point (activeLine: false) must NOT mark the run completed
    const rewoundHtml = await renderMigrationVisualizerHtml({
      ...withoutExplicitStatus,
      safePoints: [
        {
          name: 'final',
          kind: 'stage',
          generation: 1,
          commitOid: 'aaaa1111bbbb',
          treeOid: 'cccc2222dddd',
          recordedAt: '2026-12-14T16:00:00.000Z',
          activeLine: false,
        },
      ],
    });
    expect(rewoundHtml).toContain('data-run-status="running"');
    expect(rewoundHtml).not.toContain('data-run-status="completed"');

    // Active final safe point (activeLine: true) marks the run completed
    const completedHtml = await renderMigrationVisualizerHtml({
      ...withoutExplicitStatus,
      safePoints: [
        {
          name: 'final',
          kind: 'stage',
          generation: 2,
          commitOid: 'eeee3333ffff',
          treeOid: '111144442222',
          recordedAt: '2026-12-14T18:00:00.000Z',
          activeLine: true,
        },
      ],
    });
    expect(completedHtml).toContain('data-run-status="completed"');

    // SVG emits clean class names and dashed strokes for blocked nodes + group toggle/divider patching
    const blockedSnap: ProgressSnapshot = {
      ...base,
      units: [
        { unitId: 'u1', name: 'Unit One', targetPath: 'crates/u1', dependsOn: [], status: 'failed', totalTasks: 1, completedTasks: 0 },
        { unitId: 'u2', name: 'Unit Two', targetPath: 'crates/u2', dependsOn: ['u1'], status: 'pending', totalTasks: 2, completedTasks: 0 },
      ],
      tasks: [
        { taskId: 'u1-t1', unitId: 'u1', name: 'U1 Task', dependsOn: [], status: 'failed' },
        { taskId: 'u2-t1', unitId: 'u2', name: 'U2 Blocked Task', dependsOn: ['u1-t1'], status: 'pending' },
        { taskId: 'u2-t2', unitId: 'u2', name: 'U2 Downstream Task', dependsOn: ['u2-t1'], status: 'pending' },
      ],
    };
    const payload = await buildVisualizerPayload(blockedSnap);
    const taskSvg = renderGraphSvg(payload.taskLayout, 'tasks', true);
    expect(taskSvg).toContain('class="dag-group-divider"');
    expect(taskSvg).toContain('class="dag-group-toggle-bg"');
    expect(taskSvg).toContain('stroke-dasharray="5 3"');
    expect(taskSvg).toContain('data-edge-kind="unit"');
    expect(taskSvg).toContain('data-edge-kind="task"');

    const unitSvg = renderGraphSvg(payload.unitLayout, 'units', true);
    expect(unitSvg).toContain('data-edge-kind="unit"');
    expect(unitSvg).toContain('class="dag-node-sub"');
    expect(unitSvg).toContain('class="dag-debt-badge"');
  });
});
