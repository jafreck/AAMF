import { describe, expect, it, vi } from 'vitest';
import {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  buildVisualizerPayload,
  computeUnitScopedTaskGraphLayout,
  createWaitingSnapshot,
  type ProgressSnapshot,
} from '../../src/observability/index.js';
import { DEFAULT_STAGES, RUN_STATUS_META } from '../../src/observability/visualizer-ui/html/header.js';
import { EDGE_COLORS } from '../../src/observability/layout/types.js';
import {
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
  renderStage4PanelContentHtml,
} from '../../visualizer/src/convergence.js';
import {
  esc,
  fmtCompact,
  fmtCost,
  fmtDuration,
  fmtInvocationCost,
  fmtInvocationUsage,
  ledgerRequestError,
  renderLedgerDetailError,
  statusBadgeClass,
  trunc,
} from '../../visualizer/src/dom.js';
import { computeFilteredNodeIds } from '../../visualizer/src/graph.js';
import {
  buildBreadcrumbs,
  buildOfflineEntityDetail,
  computeDisplayedOutput,
  inspectEntity,
} from '../../visualizer/src/inspector.js';
import { applyIncomingPayload, connectLiveUpdates, stopFallbackPolling } from '../../visualizer/src/live.js';
import {
  buildOfflineUnitScopedLayout,
  createInitialState,
  deriveInitialFocusedStage,
  deriveInitialGraphScope,
  getActiveGraphLayout,
  recordDetailsToggle,
  resolveClientRunStatus,
  snapshotDataKey,
} from '../../visualizer/src/state.js';
import type { VisualizerConfig, VisualizerPayload } from '../../visualizer/src/types.js';

function makeSnapshot(overrides: Partial<ProgressSnapshot> = {}): ProgressSnapshot {
  return {
    ...createWaitingSnapshot('demo-migration', '2026-12-17T00:00:00.000Z'),
    runId: 'run-client-1',
    generation: 1,
    runStatus: 'running',
    currentStage: 3,
    stageLabel: 'Stage 3: Unit-Scoped DAG Build & Certification',
    unitsTotal: 2,
    unitsCertified: 1,
    tasksTotal: 3,
    tasksCompleted: 1,
    tasksRunning: 1,
    tasksFailed: 0,
    units: [
      { unitId: 'core', name: 'Core Runtime', targetPath: 'src/core', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
      { unitId: 'net', name: 'Network Layer', targetPath: 'src/net', dependsOn: ['core'], status: 'in-progress', totalTasks: 2, completedTasks: 0 },
    ],
    tasks: [
      { taskId: 'core-t1', unitId: 'core', name: 'Core Runtime: Arena', dependsOn: [], status: 'integrated' },
      { taskId: 'net-t1', unitId: 'net', name: 'Network Layer: Socket', dependsOn: ['core-t1'], status: 'running' },
      { taskId: 'net-t2', unitId: 'net', name: 'Network Layer: TLS Handshake', dependsOn: ['net-t1'], status: 'pending' },
    ],
    ...overrides,
  };
}

async function makeConfig(
  snap: ProgressSnapshot,
  opts: { readonly liveEndpoint?: string | null; readonly pollEndpoint?: string | null } = {},
): Promise<VisualizerConfig> {
  const payload = await buildVisualizerPayload(snap);
  return {
    ...payload,
    initialScope: 'units',
    liveEndpoint: opts.liveEndpoint ?? null,
    pollEndpoint: opts.pollEndpoint ?? null,
    taskStyles: TASK_STATE_STYLES,
    unitStyles: UNIT_STATE_STYLES,
    taskOrder: TASK_STATE_ORDER,
    unitOrder: UNIT_STATE_ORDER,
    edgeColors: EDGE_COLORS,
    runStatusMeta: RUN_STATUS_META,
    defaultStages: DEFAULT_STAGES,
  };
}

describe('visualizer/src typed browser client', () => {
  it('retries failed and stale snapshot responses until the advertised revision is applied', async () => {
    const snapshot = makeSnapshot({ revision: 5 });
    const config = await makeConfig(snapshot, { liveEndpoint: '/api/events', pollEndpoint: '/api/snapshot' });
    const state = createInitialState(config);
    const stream = new EventTarget();
    const readSnapshot = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(config))
      .mockResolvedValueOnce(Response.json({ ...config, snapshot: { ...snapshot, revision: 6 } }));
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', function () { return stream; });
    vi.stubGlobal('fetch', readSnapshot);
    vi.stubGlobal('document', { getElementById: () => null, querySelectorAll: () => [] });
    try {
      connectLiveUpdates(state);
      stream.dispatchEvent(new MessageEvent('revision', {
        data: JSON.stringify({ state: 'ready', runId: snapshot.runId, revision: 6 }),
      }));
      await vi.advanceTimersByTimeAsync(3000);
      expect(state.current.snapshot.revision).toBe(5);
      await vi.advanceTimersByTimeAsync(6000);
      expect(state.current.snapshot.revision).toBe(6);
      expect(readSnapshot).toHaveBeenCalledTimes(3);
    } finally {
      stopFallbackPolling(state);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('discards older and out-of-order details and requests a snapshot for a newer revision', async () => {
    const snapshot = makeSnapshot({ revision: 5 });
    const state = createInitialState(await makeConfig(snapshot, { liveEndpoint: '/api/events' }));
    let requestRefresh = 0;
    state.requestSnapshot = () => { requestRefresh++; };
    const response = (revision: number, title: string) => new Response(JSON.stringify({
      runId: snapshot.runId, revision, kind: 'unit', id: 'net', title, invocations: [], attempts: [], gates: [],
      logs: [], spans: [], trace: [], outputFormatted: '', outputRaw: '', outputTruncated: false,
    }));
    const delayed = Promise.withResolvers<Response>();
    const discard = inspectEntity(state, 'unit', 'net', {}, () => delayed.promise, () => undefined);
    await inspectEntity(state, 'unit', 'net', { silent: true }, async () => response(5, 'Current'), () => undefined);
    delayed.resolve(response(4, 'Out of order'));
    await discard;
    expect(state.inspectedDetail?.title).toBe('Current');
    await inspectEntity(state, 'unit', 'net', { silent: true }, async () => response(6, 'Newer'), () => undefined);
    expect(requestRefresh).toBe(1);
    expect(state.inspectedDetail?.title).toBe('Current');
    expect(state.inspectorLedgerError).toContain('not at the displayed revision');
  });
  it('only appends the expected inspector cursor for the displayed revision', async () => {
    const snapshot = makeSnapshot({ revision: 5 });
    const state = createInitialState(await makeConfig(snapshot, { liveEndpoint: '/api/events' }));
    let refreshes = 0;
    state.requestSnapshot = () => { refreshes++; };
    const response = (id: string, nextCursor?: string) => new Response(JSON.stringify({
      runId: snapshot.runId, revision: 5, kind: 'unit', id: 'net', title: 'Network Layer', nextCursor,
      invocations: [{ id }], attempts: [], gates: [], spans: [], trace: [],
    }));
    const noRender = () => undefined;
    await inspectEntity(state, 'unit', 'net', {}, async () => response('one', 'page-two'), noRender);
    const slow = Promise.withResolvers<Response>();
    const pending = inspectEntity(state, 'unit', 'net', { silent: true, cursor: 'page-two' }, () => slow.promise, noRender);
    await inspectEntity(state, 'unit', 'net', { silent: true, cursor: 'page-two' }, async () => response('two', 'page-three'), noRender);
    slow.resolve(response('two', 'page-three'));
    await pending;
    await inspectEntity(state, 'unit', 'net', { silent: true, cursor: 'page-two' },
      async () => { throw new Error('Already consumed cursor'); }, noRender);
    await inspectEntity(state, 'unit', 'net', { silent: true, cursor: 'page-three' },
      async () => new Response('', { status: 409 }), noRender);
    expect(state.inspectedDetail?.invocations.map(row => row.id)).toEqual(['one', 'two']);
    expect(refreshes).toBe(1);
  });
  it('appends findings to the same inspected gate without duplicating its trace', async () => {
    const snapshot = makeSnapshot({ revision: 5 });
    const state = createInitialState(await makeConfig(snapshot, { liveEndpoint: '/api/events' }));
    const response = (findingId: string, nextCursor?: string) => new Response(JSON.stringify({
      runId: snapshot.runId, revision: 5, kind: 'gate', id: 'check', title: 'Build', nextCursor,
      invocations: [], attempts: [], spans: [], gates: [{ id: 'check', findings: [{ id: findingId }] }],
      trace: [{ id: 'check', kind: 'gate' }],
    }));
    const noRender = () => undefined;
    await inspectEntity(state, 'gate', 'check', {}, async () => response('one', 'page-two'), noRender);
    await inspectEntity(state, 'gate', 'check', { silent: true, cursor: 'page-two' }, async () => response('two'), noRender);
    expect(state.inspectedDetail?.gates.map(gate => gate.findings.map(finding => finding.id))).toEqual([['one', 'two']]);
    expect(state.inspectedDetail?.trace).toHaveLength(1);
    expect(state.inspectedDetail?.nextCursor).toBeUndefined();
  });

  it('derives initial focused stage, graph scope, and run status accurately', async () => {
    const stage3Snap = makeSnapshot({ currentStage: 3 });
    const stage3Config = await makeConfig(stage3Snap);
    const s3State = createInitialState(stage3Config);
    expect(s3State.focusedStage).toBe(3);
    expect(s3State.graphScope).toBe('units');
    expect(resolveClientRunStatus(stage3Snap)).toBe('running');

    const waitingSnap = createWaitingSnapshot('wait-demo');
    expect(deriveInitialFocusedStage(waitingSnap, stage3Config)).toBe(3);
    expect(resolveClientRunStatus(waitingSnap)).toBe('waiting');

    const stage5Snap = makeSnapshot({ currentStage: 5 });
    expect(deriveInitialFocusedStage(stage5Snap, stage3Config)).toBe(5);

    expect(
      deriveInitialGraphScope({
        unitLayout: { ...stage3Config.unitLayout, nodes: [] },
        taskLayout: stage3Config.taskLayout,
      }),
    ).toBe('tasks');

    const rewoundFinal = makeSnapshot({
      runStatus: undefined,
      safePoints: [{ name: 'final', kind: 'stage', recordedAt: '2026-12-17T00:00:00.000Z', activeLine: false }],
    });
    expect(resolveClientRunStatus(rewoundFinal)).toBe('unknown');

    const activeFinal = makeSnapshot({
      runStatus: undefined,
      safePoints: [{ name: 'final', kind: 'stage', recordedAt: '2026-12-17T00:00:00.000Z', activeLine: true }],
    });
    expect(resolveClientRunStatus(activeFinal)).toBe('unknown');
  });

  it('filters nodes by legend state, unit, and search query', async () => {
    const config = await makeConfig(makeSnapshot());
    const taskLayout = config.taskLayout;

    expect([...computeFilteredNodeIds(taskLayout, { legendFilter: 'running', unitFilter: '', searchQuery: '' })]).toEqual(['net-t1']);
    expect([...computeFilteredNodeIds(taskLayout, { legendFilter: null, unitFilter: 'core', searchQuery: '' })]).toEqual(['core-t1']);
    expect([...computeFilteredNodeIds(taskLayout, { legendFilter: null, unitFilter: '', searchQuery: 'tls' })]).toEqual(['net-t2']);
  });

  it('builds offline unit-scoped task layout and tracks external dependencies on scope transitions', async () => {
    const config = await makeConfig(makeSnapshot());
    const state = createInitialState(config);
    expect(getActiveGraphLayout(state)).toBe(state.current.unitLayout);

    state.graphScope = 'unit-tasks';
    state.scopedUnitId = 'net';
    const scoped = buildOfflineUnitScopedLayout(config.taskLayout, 'net');
    expect(scoped.nodes.map((n) => n.id)).toEqual(['net-t1', 'net-t2']);
    const socketNode = scoped.nodes.find((n) => n.id === 'net-t1')!;
    expect(socketNode.externalDependsOn).toEqual(['core-t1']);
    expect(socketNode.dependsOn).toEqual([]);
    expect(scoped.edges).toHaveLength(1);
    expect(scoped.edges[0]?.from).toBe('net-t1');
    expect(scoped.edges[0]?.to).toBe('net-t2');
    expect(getActiveGraphLayout(state).nodes.map((n) => n.id)).toEqual(['net-t1', 'net-t2']);
  });

  it('keeps recorded task facts and routes identical across drill-downs when task and unit IDs overlap', async () => {
    const snapshot = makeSnapshot({
      unitExecutions: { net: { mode: 'wide-unit', maxParallelWidth: 2 } },
      lifecycleTasks: { 'spine:net': 'integrated' },
      tasks: [
        { taskId: 'a', unitId: 'core', name: 'Arena', dependsOn: [], status: 'integrated' },
        { taskId: 'core', unitId: 'net', name: 'Socket', dependsOn: ['a'], status: 'pending' },
        { taskId: 'net', unitId: 'net', name: 'TLS', dependsOn: ['core'], status: 'pending' },
      ],
    });
    const { taskLayout } = await buildVisualizerPayload(snapshot);
    const offline = buildOfflineUnitScopedLayout(taskLayout, 'net');
    const live = await computeUnitScopedTaskGraphLayout(snapshot, 'net');
    expect(offline.edges.map(edge => edge.id)).toEqual(live.edges.map(edge => edge.id));
    expect(offline.stateCounts).toEqual(live.stateCounts);
    expect(offline.plannedStateCounts).toEqual(live.plannedStateCounts);
    expect(offline.lifecycleCount).toBe(2);
    for (const { id, state, waitReason, dependsOn, dependents, externalDependsOn, externalDependents } of live.nodes) {
      const node = offline.nodes.find(n => n.id === id)!;
      expect(node).toMatchObject({ state, dependsOn, dependents });
      expect(node.waitReason).toBe(waitReason);
      expect(node.externalDependsOn).toEqual(externalDependsOn);
      expect(node.externalDependents).toEqual(externalDependents);
    }
    expect(offline.nodes.find(n => n.id === 'core')?.waitReason).toContain('scheduler readiness is not recorded');
  });

  it('formats Stage 4/5 convergence round pills/steppers and escapes HTML in shared convergence renderer', () => {
    expect(formatStage4StepperRoundLabel({ currentRound: 0, maxRounds: 10, rounds: [] })).toBe('init');
    expect(formatStage4StepperRoundLabel({ currentRound: 7, currentSessionRound: 2, maxRounds: 10, rounds: [] })).toBe('R7 · S2/10');
    expect(formatStage4RoundPillLabel({ currentRound: 7, currentSessionRound: 2, maxRounds: 10, rounds: [] })).toBe('Round 7 · session 2/10');

    const html = renderStage4PanelContentHtml(
      {
        status: 'resolving',
        currentRound: 2,
        maxRounds: 8,
        totalCostUsd: 1.25,
        totalDurationMs: 12_000,
        elapsedMs: 12_000,
        latestGates: [
          {
            gateName: 'unit-test<x>',
            scopeId: 'oracle',
            passed: false,
            findingCount: 1,
            findings: [{ id: 'f1', severity: 'error', category: 'test', message: '<img src=x onerror=alert(1)>' }],
            treeOid: 'abcdef1234',
            createdAt: '2026-12-17T00:00:00.000Z',
          },
        ],
        rounds: [],
        activeInvocations: [],
        openObligations: { total: 0, byUnit: [], byKind: {} },
      },
      4,
    );
    expect(html).toContain('Resolving (Round 2)');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
  });

  it('applies incoming SSE payloads, detects data changes, auto-advances focused stage, and refreshes selected inspector', async () => {
    const initialSnap = makeSnapshot({ currentStage: 3 });
    const config = await makeConfig(initialSnap, { liveEndpoint: '/api/events' });
    const state = createInitialState(config);
    expect(snapshotDataKey(initialSnap)).toBeTruthy();

    const stage4Snap = makeSnapshot({ currentStage: 4, tasksCompleted: 2 });
    const nextPayload: VisualizerPayload = await buildVisualizerPayload(stage4Snap);

    let headerCalls = 0;
    let workspaceCalls = 0;
    const inspected: string[] = [];

    const changed = applyIncomingPayload(state, nextPayload, false, {
      renderHeader: () => { headerCalls += 1; },
      renderWorkspaces: () => { workspaceCalls += 1; },
      inspect: async (_s, kind, id) => { inspected.push(`${kind}:${id}`); },
    });
    expect(changed).toBe(true);
    expect(state.focusedStage).toBe(4);
    expect(headerCalls).toBe(1);
    expect(workspaceCalls).toBe(1);
    expect(inspected).toEqual([]);

    // With an entity selected, incoming change triggers silent inspect without hijacking focusedStage
    state.selectedEntity = { kind: 'unit', id: 'net', title: 'Network Layer', crumbs: [] };
    const stage5Snap = makeSnapshot({ currentStage: 5, tasksCompleted: 3 });
    const stage5Payload = await buildVisualizerPayload(stage5Snap);
    const changed2 = applyIncomingPayload(state, stage5Payload, false, {
      renderHeader: () => {},
      renderWorkspaces: () => {},
      inspect: async (_s, kind, id) => { inspected.push(`${kind}:${id}`); },
    });
    expect(changed2).toBe(true);
    expect(state.focusedStage).toBe(4);
    expect(inspected).toEqual(['unit:net']);
  });

  it('handles offline inspection, output filtering, ledger 503 degradation, and recovery', async () => {
    const snap = makeSnapshot({
      ledgerDegradation: { state: 'unreadable', message: 'SQLITE_CORRUPT <db>' },
    });
    const offlineConfig = await makeConfig(snap);
    const offlineState = createInitialState(offlineConfig);

    const offlineDetail = buildOfflineEntityDetail(offlineState, 'unit', 'net');
    expect(offlineDetail.evidenceState).toBe('not-included');
    expect(offlineDetail.tasks).toBeUndefined();
    expect(buildBreadcrumbs(offlineState, 'task', 'net-t1', null).map((c) => c.label)).toEqual([
      'Stage 3',
      'net',
      'net-t1',
    ]);

    expect(
      computeDisplayedOutput(
        offlineState,
        { outputFormatted: 'line one\nERROR: boom\nline three', outputRaw: 'raw' },
        'error',
      ),
    ).toBe('ERROR: boom');

    recordDetailsToggle(offlineState, 's4-wave:r1', true);
    expect(offlineState.openDetailsKeys.has('s4-wave:r1')).toBe(true);
    recordDetailsToggle(offlineState, 's4-wave:r1', false);
    expect(offlineState.closedDetailsKeys.has('s4-wave:r1')).toBe(true);

    // Ledger 503 degradation & error formatting
    const errRes = new Response(JSON.stringify({ error: 'Ledger <corrupt>' }), { status: 503 });
    const msg = await ledgerRequestError(errRes);
    expect(msg).toBe('Ledger <corrupt>');
    expect(renderLedgerDetailError(msg)).toContain('Ledger &lt;corrupt&gt;');
    expect(await ledgerRequestError(new Response('ok', { status: 200 }))).toBe('');

    // Live inspectEntity handles 503 degradation and recovers cleanly
    const liveConfig = await makeConfig(snap, { liveEndpoint: '/api/events' });
    const liveState = createInitialState(liveConfig);
    const events: string[] = [];
    const responses = [
      new Response(JSON.stringify({ error: 'Ledger locked' }), { status: 503 }),
      new Response(JSON.stringify({
        kind: 'unit', id: 'net', runId: snap.runId, title: 'Network Layer', invocations: [],
        attempts: [], gates: [], spans: [], trace: [], logs: [],
        outputFormatted: '', outputRaw: '', outputTruncated: false,
      })),
    ];
    const mockFetch = (() => Promise.resolve(responses.shift()!)) as unknown as typeof fetch;
    await inspectEntity(liveState, 'unit', 'net', {}, mockFetch, (s) => {
      if (s.inspectorLedgerError) events.push(`err:${s.inspectorLedgerError}`);
      else if (s.inspectedDetail) events.push(`ok:${s.inspectedDetail.title}`);
    });
    await inspectEntity(liveState, 'unit', 'net', { silent: true }, mockFetch, (s) => {
      if (s.inspectorLedgerError) events.push(`err:${s.inspectorLedgerError}`);
      else if (s.inspectedDetail) events.push(`ok:${s.inspectedDetail.title}`);
    });
    expect(events).toEqual(['err:Ledger locked', 'ok:Network Layer']);
  });

  it('escapes HTML and formats durations, costs, usage, and badge classes safely', () => {
    expect(esc(`<script>"&'</script>`)).toBe('&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;');
    expect(trunc('abcdef', 4)).toBe('abc…');
    expect(fmtDuration(65_000)).toBe('1m 5s');
    expect(fmtCompact(3_660_000)).toBe('1h 1m');
    expect(fmtCost(1.239)).toBe('$1.23');
    expect(fmtInvocationCost({ status: 'running', costUsd: 0.5 })).toBe('—');
    expect(fmtInvocationCost({ status: 'ok', costUsd: 0.5 })).toBe('$0.50');
    expect(fmtInvocationUsage({ status: 'running' })).toBe('Usage pending');
    expect(fmtInvocationUsage({ status: 'unsettled' })).toContain('Unsettled');
    expect(fmtInvocationUsage({ status: 'ok', usageStatus: 'unavailable' })).toBe('Usage unavailable');
    expect(fmtInvocationUsage({ status: 'ok', usageStatus: 'complete', inputTokens: 100, cachedTokens: 40, cacheWriteTokens: 10, outputTokens: 20 })).toContain('10 cache writes');
    expect(statusBadgeClass('certified')).toBe('mini-ok');
    expect(statusBadgeClass('failed')).toBe('mini-fail');
    expect(statusBadgeClass('running')).toBe('mini-run');
    expect(statusBadgeClass('provisional')).toBe('mini-warn');
    expect(statusBadgeClass('pending')).toBe('mini-neutral');
  });
});
