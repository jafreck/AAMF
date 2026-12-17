import { randomUUID } from 'node:crypto';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  buildVisualizerPayload,
  createWaitingSnapshot,
  type ProgressSnapshot,
} from '../../src/observability/index.js';
import {
  escapeInlineScript,
  isPrebuiltFresh,
  newestSourceMtimeMs,
  renderVisualizerClientScript,
  resetVisualizerClientScriptCache,
  resolveClientScriptPaths,
} from '../../src/observability/visualizer-ui/client.js';
import { DEFAULT_STAGES, RUN_STATUS_META } from '../../src/observability/visualizer-ui/html/header.js';
import { EDGE_COLORS } from '../../src/observability/visualizer-ui/svg.js';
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
import { applyIncomingPayload } from '../../visualizer/src/live.js';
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
    ...createWaitingSnapshot('demo-migration', () => Date.parse('2026-12-17T00:00:00.000Z')),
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
    expect(resolveClientRunStatus(rewoundFinal)).toBe('running');

    const activeFinal = makeSnapshot({
      runStatus: undefined,
      safePoints: [{ name: 'final', kind: 'stage', recordedAt: '2026-12-17T00:00:00.000Z', activeLine: true }],
    });
    expect(resolveClientRunStatus(activeFinal)).toBe('completed');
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
    expect(offlineDetail.title).toBe('Network Layer');
    expect(offlineDetail.tasks?.map((t) => t.taskId)).toEqual(['net-t1', 'net-t2']);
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
        kind: 'unit', id: 'net', title: 'Network Layer', invocations: [],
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
    expect(escapeInlineScript('alert("</SCRIPT>")')).toBe('alert("<\\/SCRIPT>")');
  });

  it('emits parseable, script-safe JavaScript via both prebuilt and on-demand esbuild paths and bootstraps cleanly in a minimal DOM harness', async () => {
    resetVisualizerClientScriptCache();
    const defaultPaths = resolveClientScriptPaths();
    // Force on-demand esbuild compilation path (nonexistent bundlePath)
    const onDemandJs = renderVisualizerClientScript({
      bundlePath: resolve(defaultPaths.entryPath, '../__nonexistent__.bundle.js'),
      entryPath: defaultPaths.entryPath,
    });
    expect(() => new Script(onDemandJs)).not.toThrow();
    expect(onDemandJs).not.toMatch(/<\/script/i);

    // Default cached call
    const cachedJs = renderVisualizerClientScript();
    expect(() => new Script(cachedJs)).not.toThrow();
    expect(cachedJs).not.toMatch(/<\/script/i);

    // Execute bundled IIFE inside a minimal DOM harness with #aamf-config
    const config = await makeConfig(makeSnapshot());
    const elements = new Map<string, Record<string, unknown>>();
    const makeEl = (id: string) => {
      const classes = new Set<string>();
      const el: Record<string, unknown> = {
        id,
        textContent: id === 'aamf-config' ? JSON.stringify(config) : '',
        innerHTML: '',
        className: '',
        title: '',
        dataset: {},
        style: {},
        clientWidth: 1000,
        clientHeight: 700,
        scrollTop: 0,
        scrollHeight: 0,
        classList: {
          add: (...c: string[]) => c.forEach((x) => classes.add(x)),
          remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
          toggle: (x: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(x)) { classes.delete(x); return false; }
              classes.add(x); return true;
            }
            if (force) classes.add(x); else classes.delete(x);
            return force;
          },
          contains: (x: string) => classes.has(x),
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        setAttribute: () => {},
        removeAttribute: () => {},
        getAttribute: () => null,
        hasAttribute: () => false,
      };
      elements.set(id, el);
      return el;
    };

    for (const id of [
      'aamf-config',
      'project-name',
      'run-status-pill',
      'session-gen-pill',
      'kpi-progress-pill',
      'kpi-time-pill',
      'kpi-active-time',
      'kpi-spend-pill',
      'active-agents-pill',
      'ledger-degradation-banner',
      'ledger-degradation-message',
      'run-status-banner',
      'run-banner-headline',
      'run-banner-reason',
      'run-banner-time',
      'jump-to-failure-btn',
      'stages-strip',
      'view-graph',
      'view-timeline',
      'view-history',
      'stage-early-workspace',
      'stage3-workspace',
      'stage4-panel',
      'canvas-viewport',
      'canvas-stage',
      'legend-bar',
      'minimap-box',
      'zoom-label',
      'inspector',
      'inspector-head',
      'inspector-tabs',
      'inspector-body',
      'active-now-drawer',
      'active-now-list',
    ]) {
      makeEl(id);
    }

    const doc = {
      title: '',
      activeElement: null,
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    const win = {
      innerWidth: 1280,
      addEventListener: () => {},
    };

    expect(() =>
      new Script(cachedJs).runInNewContext({
        document: doc,
        window: win,
        Element: class {},
        HTMLElement: class {},
        HTMLInputElement: class {},
        HTMLSelectElement: class {},
        localStorage: { getItem: () => null, setItem: () => {} },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Date,
        Math,
        JSON,
        URLSearchParams,
      }),
    ).not.toThrow();

    expect(doc.title).toContain('demo-migration');
    expect(String(elements.get('canvas-stage')?.innerHTML)).toContain('<svg');
    expect(String(elements.get('stages-strip')?.innerHTML)).toContain('Unit Build &amp; Certify');
    expect(String(elements.get('inspector-head')?.innerHTML)).toContain('Inspector');
  });

  it('detects staleness when any sibling visualizer/src module or shared visualizer-ui source is newer than the prebuilt bundle', async () => {
    const tempRoot = join(process.cwd(), `.visualizer-fresh-test-${randomUUID().slice(0, 8)}`);
    await mkdir(tempRoot, { recursive: true });
    try {
      const srcDir = join(tempRoot, 'visualizer', 'src');
      const nestedDir = join(srcDir, 'nested');
      const sharedDir = join(tempRoot, 'shared');
      await mkdir(nestedDir, { recursive: true });
      await mkdir(sharedDir, { recursive: true });

      const entryPath = join(srcDir, 'main.ts');
      const siblingPath = join(nestedDir, 'helper.ts');
      const sharedPath = join(sharedDir, 'format.ts');
      const bundlePath = join(tempRoot, 'client.bundle.js');

      await writeFile(siblingPath, 'export const MARKER = "v1";\n');
      await writeFile(sharedPath, 'export const SHARED = "s1";\n');
      await writeFile(
        entryPath,
        'import { MARKER } from "./nested/helper.js";\nimport { SHARED } from "../../shared/format.js";\nglobalThis.__VIS_MARKER = MARKER + ":" + SHARED;\n',
      );
      await writeFile(bundlePath, 'globalThis.__VIS_MARKER = "stale-prebuilt";\n');

      const t1 = new Date('2026-12-17T00:00:10.000Z');
      const t2 = new Date('2026-12-17T00:00:20.000Z');
      const t3 = new Date('2026-12-17T00:00:30.000Z');
      await utimes(entryPath, t1, t1);
      await utimes(siblingPath, t1, t1);
      await utimes(sharedPath, t1, t1);
      await utimes(bundlePath, t2, t2);

      const sourceInputs = [srcDir, sharedPath];
      expect(isPrebuiltFresh(bundlePath, entryPath, sourceInputs)).toBe(true);
      expect(renderVisualizerClientScript({ bundlePath, entryPath, sourceInputs })).toContain('stale-prebuilt');

      // Touch ONLY a nested sibling module (main.ts stays older than bundlePath)
      await writeFile(siblingPath, 'export const MARKER = "v2-sibling";\n');
      await utimes(siblingPath, t3, t3);

      expect(newestSourceMtimeMs(sourceInputs)).toBeGreaterThanOrEqual(t3.getTime());
      expect(isPrebuiltFresh(bundlePath, entryPath, sourceInputs)).toBe(false);
      const rebuiltAfterSibling = renderVisualizerClientScript({ bundlePath, entryPath, sourceInputs });
      expect(rebuiltAfterSibling).toContain('v2-sibling');
      expect(rebuiltAfterSibling).not.toContain('stale-prebuilt');

      // Bump bundle past sibling, then touch ONLY the shared visualizer-ui source file
      const t4 = new Date('2026-12-17T00:00:40.000Z');
      const t5 = new Date('2026-12-17T00:00:50.000Z');
      await utimes(bundlePath, t4, t4);
      expect(isPrebuiltFresh(bundlePath, entryPath, sourceInputs)).toBe(true);

      await writeFile(sharedPath, 'export const SHARED = "s2-shared";\n');
      await utimes(sharedPath, t5, t5);
      expect(isPrebuiltFresh(bundlePath, entryPath, sourceInputs)).toBe(false);
      expect(renderVisualizerClientScript({ bundlePath, entryPath, sourceInputs })).toContain('s2-shared');
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
