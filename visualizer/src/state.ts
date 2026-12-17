/**
 * Explicit typed UI state store and pure derivation helpers for the visualizer.
 *
 * @module visualizer/state
 */

import type {
  GraphScope,
  ProgressSnapshot,
  RunProcessStatus,
  Stage4ProgressView,
  TaskGraphLayout,
  TaskVisualState,
  UnitGraphLayout,
  VisualizerConfig,
  VisualizerPayload,
  VisualizerState,
} from './types.js';

export function resolveClientRunStatus(snap?: ProgressSnapshot | null): RunProcessStatus {
  if (snap?.runStatus) return snap.runStatus;
  if (!snap || snap.runId === 'waiting') return 'waiting';
  if (snap.runId === 'plan-preview') return 'plan-preview';
  return 'unknown';
}

export function receiptDataKey(s: ProgressSnapshot): string {
  return [
    s.invocations,
    s.costUsd,
    s.inputTokens,
    s.cachedTokens,
    s.cacheWriteTokens,
    s.outputTokens,
    JSON.stringify(s.usageCoverage),
    (s.activeAgents ?? []).map((a) => a.id ?? '').join(','),
  ].join('|');
}

export function snapshotDataKey(s?: ProgressSnapshot | null): string {
  if (!s) return '';
  const s4 = s.stage4;
  const s5 = s.stage5;
  const spLen = Array.isArray(s.safePoints) ? s.safePoints.length : 0;
  const s4ActiveLen = Array.isArray(s4?.activeInvocations)
    ? s4.activeInvocations.length
    : s4?.activeInvocation
      ? 1
      : 0;
  const s5ActiveLen = Array.isArray(s5?.activeInvocations)
    ? s5.activeInvocations.length
    : s5?.activeInvocation
      ? 1
      : 0;
  const lastRound =
    Array.isArray(s4?.rounds) && s4.rounds.length > 0 ? s4.rounds[s4.rounds.length - 1] : null;
  const lastWaveSig = lastRound?.wave
    ? `${lastRound.wave.mergeStatus}:${lastRound.wave.runningCount}:${lastRound.wave.promotedCount}:${lastRound.wave.skippedCount}:${(lastRound.wave.workers ?? []).map((w: { readonly status: string }) => w.status).join(',')}`
    : '';
  return [
    s.runStatus ?? '',
    s.ledgerDegradation ? `${s.ledgerDegradation.state}:${s.ledgerDegradation.message}` : '',
    s.currentStage ?? '',
    s.tasksCompleted || 0,
    s.tasksRunning || 0,
    s.tasksFailed || 0,
    s.unitsCertified || 0,
    s.unitsProvisional || 0,
    receiptDataKey(s),
    s.activeWorkers || 0,
    spLen,
    s4?.currentRound ?? '',
    s4?.status ?? '',
    s4?.updatedAt ?? '',
    s4ActiveLen,
    s5?.currentRound ?? '',
    s5?.status ?? '',
    s5?.updatedAt ?? '',
    s5ActiveLen,
    lastWaveSig,
  ].join('|');
}

export function deriveInitialFocusedStage(
  snap: ProgressSnapshot | undefined,
  payload: Pick<VisualizerPayload, 'unitLayout' | 'taskLayout'>,
): number {
  if (!snap || snap.runId === 'waiting') return 3;
  const st = Number(snap.currentStage ?? 0);
  if (st >= 5 || snap.stage5) return 5;
  if (st >= 4 || snap.stage4) return 4;
  if (st >= 3) return 3;
  if (
    (payload.unitLayout && payload.unitLayout.nodes.length > 0)
    || (payload.taskLayout && payload.taskLayout.nodes.length > 0)
  ) {
    return 3;
  }
  return Math.max(0, Math.min(5, st));
}

export function deriveInitialGraphScope(
  payload: Pick<VisualizerPayload, 'unitLayout' | 'taskLayout'>,
): 'units' | 'tasks' {
  if (payload.unitLayout && payload.unitLayout.nodes.length > 0) return 'units';
  if (payload.taskLayout && payload.taskLayout.nodes.length > 0) return 'tasks';
  return 'units';
}

export function computeLiveActiveWallMs(state: VisualizerState, nowMs = Date.now()): number {
  const snap = state.current.snapshot;
  const base = snap.activeWallTimeMs ?? snap.wallTimeMs ?? 0;
  if (resolveClientRunStatus(snap) !== 'running') return base;
  return base + Math.max(0, nowMs - state.snapshotReceivedAtMs);
}

export function computeLiveStage4Elapsed(
  state: VisualizerState,
  s4: Stage4ProgressView | undefined,
  runStatus: RunProcessStatus,
  nowMs = Date.now(),
): number {
  if (!s4) return 0;
  const base = s4.activeElapsedMs ?? s4.elapsedMs ?? 0;
  if (runStatus !== 'running') return base;
  return base + Math.max(0, nowMs - state.snapshotReceivedAtMs);
}

export function buildOfflineUnitScopedLayout(
  taskLayout: TaskGraphLayout | undefined,
  unitId: string | null,
): TaskGraphLayout {
  const all = taskLayout ?? {
    nodes: [],
    edges: [],
    groups: [],
    width: 400,
    height: 200,
    columnCount: 0,
    stateCounts: { integrated: 0, running: 0, ready: 0, pending: 0, blocked: 0, failed: 0 },
    plannedStateCounts: { integrated: 0, running: 0, ready: 0, pending: 0, blocked: 0, failed: 0 },
    lifecycleCount: 0,
  };
  const nodes = unitId ? all.nodes.filter((n) => n.unitId === unitId) : [];
  const idSet = new Set(nodes.map((n) => n.id));
  const edges = all.edges.filter((e) => idSet.has(e.from) && idSet.has(e.to));
  const counts: Record<TaskVisualState, number> = {
    integrated: 0,
    prepared: 0,
    running: 0,
    unknown: 0,
    interrupted: 0,
    ready: 0,
    pending: 0,
    blocked: 0,
    failed: 0,
  };
  const planned: Record<TaskVisualState, number> = {
    integrated: 0,
    prepared: 0,
    running: 0,
    unknown: 0,
    interrupted: 0,
    ready: 0,
    pending: 0,
    blocked: 0,
    failed: 0,
  };
  let lifecycleCount = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = 0;
  let maxY = 0;
  for (const n of nodes) {
    counts[n.state] = (counts[n.state] ?? 0) + 1;
    if (n.taskKind === 'spine' || n.taskKind === 'integrate') lifecycleCount += 1;
    else planned[n.state] = (planned[n.state] ?? 0) + 1;
    if (n.x < minX) minX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.x + n.width > maxX) maxX = n.x + n.width;
    if (n.y + n.height > maxY) maxY = n.y + n.height;
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 360;
    maxY = 160;
  }
  const pad = 28;
  const dx = minX - pad;
  const dy = minY - pad;
  const shiftedNodes = nodes.map((n) => ({
    ...n,
    x: n.x - dx,
    y: n.y - dy,
    dependsOn: (n.dependsOn ?? []).filter((d) => idSet.has(d)),
    dependents: (n.dependents ?? []).filter((d) => idSet.has(d)),
    externalDependsOn: (n.dependsOn ?? []).filter((d) => !idSet.has(d)),
    externalDependents: (n.dependents ?? []).filter((d) => !idSet.has(d)),
  }));
  const nodeMap = new Map(shiftedNodes.map((n) => [n.id, n]));
  const shiftedEdges = edges.map((e) => {
    const a = nodeMap.get(e.from);
    const b = nodeMap.get(e.to);
    const x1 = a ? a.x + a.width : e.x1 - dx;
    const y1 = a ? a.y + a.height / 2 : e.y1 - dy;
    const x2 = b ? b.x : e.x2 - dx;
    const y2 = b ? b.y + b.height / 2 : e.y2 - dy;
    const mx = (x1 + x2) / 2;
    return {
      ...e,
      x1,
      y1,
      x2,
      y2,
      path: `M ${x1} ${y1} L ${mx} ${y1} L ${mx} ${y2} L ${x2} ${y2}`,
    };
  });
  return {
    width: Math.max(360, maxX - minX + pad * 2),
    height: Math.max(160, maxY - minY + pad * 2),
    columnCount: 1,
    nodes: shiftedNodes,
    edges: shiftedEdges,
    groups: [],
    stateCounts: counts,
    plannedStateCounts: planned,
    lifecycleCount,
  };
}

export function getActiveGraphLayout(state: VisualizerState): UnitGraphLayout | TaskGraphLayout {
  if (state.graphScope === 'units') return state.current.unitLayout;
  if (state.graphScope === 'unit-tasks') {
    if (state.scopedUnitLayout) return state.scopedUnitLayout;
    return buildOfflineUnitScopedLayout(state.current.taskLayout, state.scopedUnitId);
  }
  return state.current.taskLayout;
}

export function restoreDetailsState(state: VisualizerState, root: ParentNode | null): void {
  if (!root) return;
  root.querySelectorAll('details[data-details-key]').forEach((det) => {
    const key = det.getAttribute('data-details-key');
    if (!key) return;
    if (state.openDetailsKeys.has(key)) det.setAttribute('open', '');
    else if (state.closedDetailsKeys.has(key)) det.removeAttribute('open');
  });
}

export function recordDetailsToggle(state: VisualizerState, key: string, isOpen: boolean): void {
  if (isOpen) {
    state.openDetailsKeys.add(key);
    state.closedDetailsKeys.delete(key);
  } else {
    state.openDetailsKeys.delete(key);
    state.closedDetailsKeys.add(key);
  }
}

export function createInitialState(
  config: VisualizerConfig,
  hasInitialSvg = false,
): VisualizerState {
  const current: VisualizerPayload = {
    snapshot: config.snapshot,
    taskLayout: config.taskLayout,
    unitLayout: config.unitLayout,
    topologyHash: config.topologyHash || '',
  };
  const graphScope: GraphScope = deriveInitialGraphScope(current);
  return {
    config,
    current,
    primaryView: 'graph',
    focusedStage: deriveInitialFocusedStage(current.snapshot, current),
    graphScope,
    scopedUnitId: null,
    scopedUnitLayout: null,
    collapsedGroups: new Set<string>(),
    collapseDoneUnits: false,

    legendFilter: null,
    unitFilter: '',
    searchQuery: '',

    selectedEntity: null,
    inspectedDetail: null,
    inspectorLedgerError: '',
    inspectorTab: 'overview',
    includePriorGenerations: false,
    selectedInvocationId: null,
    outputFormatted: true,
    outputSearch: '',
    outputFollowTail: true,
    logsWarnErrorOnly: false,
    activeNowOpen: false,

    timelineData: config.offlineViews?.timeline ?? null,
    timelineLedgerError: '',
    timelineGranularity: 'units',
    timelineSort: 'start',

    historyData: config.offlineViews?.history ?? null,
    historyLedgerError: '',
    historySubTab: 'sessions',
    invSearch: '',
    invStageFilter: 'all',
    invRoleFilter: 'all',
    invStatusFilter: 'all',
    invSort: 'newest',
    obStatusFilter: 'open',

    stage4ObUnitFilter: 'all',
    stage4ObKindFilter: 'all',
    minimapDismissed: false,
    stageEarlyDetail: null,
    stageEarlyLedgerError: '',
    stageEarlyLoadedStage: null,
    stageEarlyLoadedSig: '',
    stageEarlyReqSeq: 0,

    lastRenderedTopologyHash: hasInitialSvg ? current.topologyHash : '',
    lastRenderedScope: hasInitialSvg ? (config.initialScope ?? graphScope) : '',
    lastRenderedScopedUnitId: null,
    scale: 1,
    panX: 24,
    panY: 24,
    hasFittedOnce: false,
    draggingCanvas: false,
    dragStartX: 0,
    dragStartY: 0,
    dragMoved: false,
    connectionState: config.liveEndpoint ? 'live' : 'static',
    snapshotReceivedAtMs: Date.now(),
    inspectReqSeq: 0,
    unitLayoutReqSeq: 0,
    lastInspectedDetailJson: '',
    openDetailsKeys: new Set<string>(),
    closedDetailsKeys: new Set<string>(),
    pollTimer: null,
    pollInFlight: false,
  };
}
