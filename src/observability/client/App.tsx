import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DashboardLoreGraph, GuidanceScope, Stop } from '../../contracts.ts';
import type { ControlBootstrap, ControlStateResponse, DashboardSnapshot, RetryPreview } from '../model.ts';
import { createControlClient } from './api.ts';
import {
  createBannerErrorState,
  dismissBannerError,
  resolveBannerError,
  setControlBannerError,
  setLoreBannerError,
} from './banner.ts';
import { ConfigModal } from './ConfigModal.tsx';
import { ExportModal } from './ExportModal.tsx';
import { FlowGraph } from './FlowGraph.tsx';
import { formatCompactCount, formatCost, formatOracleStatus } from './format.ts';
import {
  createContainerExpansionState,
  expandableContainerIds,
  hasVisibleFinalization,
  reconcileContainerExpansion,
} from './graph-model.ts';
import { Inspector, type InspectorActions } from './Inspector.tsx';
import { Ledger } from './Ledger.tsx';
import { LiveWorkersBar } from './LiveWorkersBar.tsx';
import { LoreCoverageView } from './LoreCoverageView.tsx';
import { LoreGraph } from './LoreGraph.tsx';
import type { LoreViewMode } from './lore-model.ts';
import type { GraphSelection, Selection } from './selection.ts';
import { SetupView } from './SetupView.tsx';
import { activeWorkers, computeRunTelemetry, formatElapsed } from './stages.ts';
import { StatusFilter } from './StatusFilter.tsx';
import { TaskCodeModal } from './TaskCodeModal.tsx';
import { TimelineView } from './TimelineView.tsx';

type View = 'graph' | 'lore' | 'timeline' | 'ledger';

export interface AppProps {
  readonly initialRun: DashboardSnapshot;
  readonly initialLore: DashboardLoreGraph | null;
  readonly initialControl: ControlBootstrap;
}

const statusOptions = [
  'running',
  'verifying',
  'reviewing',
  'done',
  'paused',
  'failed',
  'pending',
  'cancelled',
  'interrupted',
] as const;

const viewLabels: Record<View, string> = {
  graph: 'Graph',
  lore: 'Index',
  timeline: 'Timeline',
  ledger: 'Ledger',
};

const searchPlaceholders: Record<View, string> = {
  graph: 'Search graph (highlights)',
  lore: 'Filter index',
  timeline: 'Filter timeline',
  ledger: 'Filter ledger',
};

const MAX_EXPAND_ALL_TASKS = 500;
const resumableRunStatuses = new Set(['init', 'planned', 'scaffolded', 'paused', 'failed', 'cancelled']);
const resumeStops: readonly { readonly value: Stop; readonly label: string }[] = [
  { value: 'final', label: 'until final' },
  { value: 'skeleton', label: 'until skeleton' },
  { value: 'plan', label: 'until plan' },
];

function selectionMatchesRetryTarget(selection: Selection, target: string): boolean {
  if (!selection) return false;
  if (selection.kind === 'unit') return target === `unit:${selection.id}` || target === selection.id;
  if (selection.kind === 'task') return target === `task:${selection.id}` || target === selection.id;
  return false;
}

function toggleSetItem<T>(prev: ReadonlySet<T>, item: T): ReadonlySet<T> {
  const next = new Set(prev);
  if (next.has(item)) next.delete(item);
  else next.add(item);
  return next;
}

function countGraphStatuses(snapshot: DashboardSnapshot): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const bump = (status: string) => {
    counts.set(status, (counts.get(status) ?? 0) + 1);
  };
  if (snapshot.oracle.active) {
    bump(snapshot.oracle.status);
    for (const step of snapshot.oracle.steps) bump(step.status);
    for (const suite of snapshot.oracle.suites) bump(suite.status);
  }
  if (snapshot.setup.steps.length) {
    bump(snapshot.setup.status);
    for (const step of snapshot.setup.steps) bump(step.status);
  }
  for (const unit of snapshot.units) bump(unit.status);
  for (const task of snapshot.tasks) bump(task.status);
  if (hasVisibleFinalization(snapshot)) {
    bump(snapshot.finalization.status);
    for (const step of snapshot.finalization.steps) bump(step.status);
  }
  return counts;
}

function loreScopeMembershipKey(snapshot: DashboardSnapshot): string {
  const runId = snapshot.run?.id ?? '';
  const sourceFingerprint = snapshot.run?.sourceFingerprint ?? '';
  const unitKey = snapshot.units
    .map(u => `${u.id}:${u.root}:${u.sources.length}:${u.sourceLines}`)
    .join(',');
  const passedReplans = snapshot.attempts.filter(a => a.kind === 'replan' && a.status === 'passed').length;
  const skippedCount = snapshot.run?.skippedSources.length ?? 0;
  return `${runId}|${sourceFingerprint}|${unitKey}|r${passedReplans}|s${skippedCount}`;
}

export function App({ initialRun, initialLore, initialControl }: AppProps) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(initialRun);
  const [lore, setLore] = useState<DashboardLoreGraph | null>(initialLore);
  const [loreParentId, setLoreParentId] = useState<string | null>(null);
  const [loreRetryTick, setLoreRetryTick] = useState(0);
  const [control, setControl] = useState<ControlStateResponse>({
    config: initialControl.config,
    status: initialControl.status,
    canReadCode: initialControl.canReadCode,
  });
  const client = useMemo(() => createControlClient(initialControl.token), [initialControl.token]);
  const initialLoreKey = initialLore ? `${loreScopeMembershipKey(initialRun)}|root` : null;
  const loadedLoreKeyRef = useRef<string | null>(initialLoreKey);
  const displayedLoreParentRef = useRef<string | null>(initialLore?.parentId ?? null);
  const loreLoadFailedRef = useRef(false);
  const prevRunIdRef = useRef<string | null>(initialRun.run?.id ?? null);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const retryPreviewSeqRef = useRef(0);
  const [bannerErrors, setBannerErrors] = useState(() => createBannerErrorState(initialControl.status.lastError));
  const [view, setView] = useState<View>('graph');
  const [loreMode, setLoreMode] = useState<LoreViewMode>('architecture');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<ReadonlySet<string>>(new Set());
  const [selection, setSelection] = useState<Selection>(null);
  const [expansion, setExpansion] = useState(() => createContainerExpansionState(initialRun));
  const [workersOpen, setWorkersOpen] = useState(false);
  const [resumeUntil, setResumeUntil] = useState<Stop>('final');
  const [controlBusy, setControlBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [taskCodeState, setTaskCodeState] = useState<{ readonly taskId: string; readonly initialFile: string | null } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [retryState, setRetryState] = useState<{
    readonly target: string | null;
    readonly preview: RetryPreview | null;
    readonly loading: boolean;
    readonly error: string | null;
  }>({ target: null, preview: null, loading: false, error: null });

  const applyControlState = useCallback((next: ControlStateResponse) => {
    setControl(next);
    setBannerErrors(prev => setControlBannerError(prev, next.status.lastError));
  }, []);

  const refreshSnapshot = useCallback(async (): Promise<string | null> => {
    const seq = ++refreshSeqRef.current;
    try {
      const res = await fetch('/api/snapshot');
      if (!mountedRef.current || seq !== refreshSeqRef.current) return null;
      if (!res.ok) {
        setBannerErrors(prev => ({ ...prev, snapshotError: `Failed to refresh snapshot (HTTP ${res.status})` }));
        return null;
      }
      const parsed: DashboardSnapshot = await res.json();
      if (!mountedRef.current || seq !== refreshSeqRef.current) return null;
      setSnapshot(parsed);
      setExpansion(prev => reconcileContainerExpansion(prev, parsed));
      setBannerErrors(prev => (prev.snapshotError === null ? prev : { ...prev, snapshotError: null }));
      return parsed.run?.id ?? null;
    } catch (error) {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setBannerErrors(prev => ({
          ...prev,
          snapshotError: `Failed to refresh snapshot: ${error instanceof Error ? error.message : String(error)}`,
        }));
      }
      return null;
    }
  }, []);

  const loreScopeKey = useMemo(() => loreScopeMembershipKey(snapshot), [snapshot]);

  useEffect(() => {
    const currentRunId = snapshot.run?.id ?? null;
    if (prevRunIdRef.current !== currentRunId) {
      prevRunIdRef.current = currentRunId;
      displayedLoreParentRef.current = null;
      loreLoadFailedRef.current = false;
      setSelection(prev => (prev?.kind === 'community' ? null : prev));
      if (loreParentId !== null) {
        setLoreParentId(null);
        return;
      }
    }
    const requestKey = `${loreScopeKey}|${loreParentId ?? 'root'}`;
    if (view !== 'lore') return;
    if (loadedLoreKeyRef.current === requestKey) return;
    const controller = new AbortController();
    const endpoint = loreParentId ? `/api/lore?parent=${encodeURIComponent(loreParentId)}` : '/api/lore';
    void (async () => {
      try {
        const res = await fetch(endpoint, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (res.status === 404 && loreParentId !== null) {
          setLoreParentId(null);
          return;
        }
        if (!res.ok) {
          loreLoadFailedRef.current = true;
          if (loreParentId !== displayedLoreParentRef.current) {
            setLoreParentId(displayedLoreParentRef.current);
          }
          setBannerErrors(prev => setLoreBannerError(prev, `Failed to load Lore communities (HTTP ${res.status})`));
          return;
        }
        const parsed: DashboardLoreGraph | null = await res.json();
        if (controller.signal.aborted) return;
        setLore(parsed);
        displayedLoreParentRef.current = parsed?.parentId ?? null;
        loreLoadFailedRef.current = false;
        loadedLoreKeyRef.current = requestKey;
        setBannerErrors(prev => setLoreBannerError(prev, null));
      } catch (error) {
        if (controller.signal.aborted) return;
        loreLoadFailedRef.current = true;
        if (loreParentId !== displayedLoreParentRef.current) {
          setLoreParentId(displayedLoreParentRef.current);
        }
        setBannerErrors(prev => setLoreBannerError(
          prev,
          `Failed to load Lore communities: ${error instanceof Error ? error.message : String(error)}`,
        ));
      }
    })();
    return () => {
      controller.abort();
    };
  }, [view, loreScopeKey, loreParentId, loreRetryTick, snapshot.run?.id]);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    let hadDisconnect = false;
    const loadControl = async () => {
      try {
        const res = await fetch('/api/control');
        if (cancelled || !res.ok) return;
        const parsed: ControlStateResponse = await res.json();
        if (!cancelled) applyControlState(parsed);
      } catch (error) {
        if (!cancelled) {
          setBannerErrors(prev => ({
            ...prev,
            snapshotError: `Failed to refresh control state: ${error instanceof Error ? error.message : String(error)}`,
          }));
        }
      }
    };
    const events = new EventSource('/api/events');
    events.onopen = () => {
      if (cancelled) return;
      setBannerErrors(prev => (prev.sseError === null ? prev : { ...prev, sseError: null }));
      if (hadDisconnect) {
        hadDisconnect = false;
        void loadControl();
      }
    };
    events.onerror = () => {
      if (cancelled) return;
      hadDisconnect = true;
      setBannerErrors(prev => ({ ...prev, sseError: 'Live updates disconnected; retrying...' }));
    };
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (!cancelled) void refreshSnapshot();
      }, 250);
    };
    events.addEventListener('invalidation', () => {
      scheduleRefresh();
      if (loreLoadFailedRef.current) {
        setLoreRetryTick(prev => prev + 1);
      }
    });
    events.addEventListener('control', event => {
      if (cancelled || !(event instanceof MessageEvent)) return;
      try {
        const parsed: ControlStateResponse = JSON.parse(String(event.data));
        applyControlState(parsed);
      } catch (error) {
        setBannerErrors(prev => ({
          ...prev,
          snapshotError: `Failed to parse live control update: ${error instanceof Error ? error.message : String(error)}`,
        }));
      }
    });
    return () => {
      mountedRef.current = false;
      cancelled = true;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      events.close();
    };
  }, [applyControlState, refreshSnapshot]);

  const workers = useMemo(() => activeWorkers(snapshot), [snapshot]);
  const hasActiveCheck = snapshot.live.active && snapshot.live.check !== null;
  const activeWorkerCount = workers.length + (hasActiveCheck ? 1 : 0);
  const isRunning = snapshot.live.active || control.status.managedActive;

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const hasRun = snapshot.availability === 'ready' && snapshot.run !== null;
  const telemetry = useMemo(() => computeRunTelemetry(snapshot, nowMs), [snapshot, nowMs]);
  const unitsDone = useMemo(() => snapshot.units.filter(u => u.status === 'done').length, [snapshot.units]);
  const tasksDone = useMemo(() => snapshot.tasks.filter(t => t.status === 'done').length, [snapshot.tasks]);
  const jitPendingUnits = useMemo(() => snapshot.units.filter(u => u.jitPending).length, [snapshot.units]);
  const totalTokens = snapshot.totals.inputTokens + snapshot.totals.outputTokens;
  const statusCounts = useMemo(() => countGraphStatuses(snapshot), [snapshot]);
  const expandableIds = useMemo(() => expandableContainerIds(snapshot), [snapshot]);
  const expandedCount = expandableIds.filter(id => expansion.expanded.has(id)).length;
  const allExpanded = expandableIds.length > 0 && expandedCount === expandableIds.length;
  const collapseDetails = allExpanded || (expandedCount > 0 && snapshot.tasks.length > MAX_EXPAND_ALL_TASKS);
  const canToggleDetails = expandableIds.length > 0 && (expandedCount > 0 || snapshot.tasks.length <= MAX_EXPAND_ALL_TASKS);
  const hasActiveFilters = statusFilter.size > 0 || search.trim().length > 0;

  const canMutate = control.status.writable && !isRunning && !controlBusy;
  const canResume = hasRun && canMutate && resumableRunStatuses.has(snapshot.run?.status ?? '');
  const canExport = hasRun && canMutate && snapshot.checkpoints.length > 0;
  const canReadCode = control.canReadCode;
  const externalCliRunning = snapshot.live.active && !control.status.managedActive;

  const toggleStatus = (status: string) => {
    setStatusFilter(prev => toggleSetItem(prev, status));
  };

  const setExpandedSet = useCallback((next: ReadonlySet<string>) => {
    setExpansion(prev => ({ ...prev, expanded: next }));
  }, []);
  const handleCollapseAllContainers = useCallback(() => {
    setExpandedSet(new Set());
  }, [setExpandedSet]);
  const toggleContainerExpanded = useCallback((containerId: string) => {
    setExpansion(prev => ({ ...prev, expanded: toggleSetItem(prev.expanded, containerId) }));
  }, []);
  const handleGraphSelect = useCallback((next: GraphSelection) => {
    setSelection(next);
  }, []);
  const handleSelectCommunity = useCallback((id: string) => {
    setSelection({ kind: 'community', id });
  }, []);
  const handleSelectUnit = useCallback((id: string) => {
    setSelection({ kind: 'unit', id });
  }, []);
  const handleDrillDownFromInspector = useCallback((id: string | null) => {
    setView('lore');
    setLoreParentId(id);
  }, []);

  const handleCloseRetry = useCallback(() => {
    retryPreviewSeqRef.current++;
    setRetryState({ target: null, preview: null, loading: false, error: null });
  }, []);

  const handleOpenRetry = useCallback((target: string) => {
    const seq = ++retryPreviewSeqRef.current;
    setRetryState({ target, preview: null, loading: true, error: null });
    void client.previewRetry(target).then(
      preview => {
        if (!mountedRef.current || seq !== retryPreviewSeqRef.current) return;
        setRetryState({ target, preview, loading: false, error: null });
      },
      err => {
        if (!mountedRef.current || seq !== retryPreviewSeqRef.current) return;
        setRetryState({
          target,
          preview: null,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
  }, [client]);

  useEffect(() => {
    if (!retryState.target) return;
    if (!canMutate || !selectionMatchesRetryTarget(selection, retryState.target)) {
      handleCloseRetry();
    }
  }, [canMutate, selection, retryState.target, handleCloseRetry]);

  const handleConfirmRetry = useCallback(async (
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.retry(target, options);
      applyControlState(next);
      handleCloseRetry();
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, handleCloseRetry, refreshSnapshot]);

  const handleReplanUnit = useCallback(async (
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.replan(unitId, options);
      applyControlState(next);
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, refreshSnapshot]);

  const handleAddGuidance = useCallback(async (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => {
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    await client.addGuidance(input);
    await refreshSnapshot();
  }, [client, refreshSnapshot]);

  const handleToggleGuidance = useCallback(async (id: number, active: boolean) => {
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      await client.toggleGuidance(id, active);
      await refreshSnapshot();
    } catch (err) {
      setBannerErrors(prev => ({ ...prev, actionError: err instanceof Error ? err.message : String(err) }));
    }
  }, [client, refreshSnapshot]);

  const handleStart = useCallback(async (until: Stop) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.start(until);
      applyControlState(next);
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, refreshSnapshot]);

  const handleResume = useCallback(async (until: Stop) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.resume(until);
      applyControlState(next);
      void refreshSnapshot();
    } catch (err) {
      setBannerErrors(prev => ({ ...prev, actionError: err instanceof Error ? err.message : String(err) }));
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, refreshSnapshot]);

  const handleCancel = useCallback(async () => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.cancel();
      applyControlState(next);
    } catch (err) {
      setBannerErrors(prev => ({ ...prev, actionError: err instanceof Error ? err.message : String(err) }));
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client]);

  const handleOpenTaskCode = useCallback((taskId: string, initialFile?: string) => {
    setTaskCodeState({ taskId, initialFile: initialFile ?? null });
  }, []);
  const handleOpenTaskCodeSimple = useCallback((taskId: string) => {
    setTaskCodeState({ taskId, initialFile: null });
  }, []);
  const handleCloseTaskCode = useCallback(() => setTaskCodeState(null), []);
  const handleOpenExport = useCallback(() => setExportOpen(true), []);
  const handleCloseExport = useCallback(() => setExportOpen(false), []);
  const handleOpenConfig = useCallback(() => setConfigOpen(true), []);
  const handleCloseConfig = useCallback(() => setConfigOpen(false), []);
  const handleRetryTaskFromModal = useCallback((taskId: string) => {
    setSelection({ kind: 'task', id: taskId });
    handleOpenRetry(`task:${taskId}`);
  }, [handleOpenRetry]);

  const loadTaskCode = useCallback((taskId: string) => client.taskCode(taskId), [client]);
  const loadTaskCodeFile = useCallback(
    (taskId: string, side: 'source' | 'target', filePath: string) => client.taskCodeFile(taskId, side, filePath),
    [client],
  );
  const loadConfig = useCallback(() => client.config(), [client]);

  const inspectorActions: InspectorActions = useMemo(() => ({
    canMutate,
    canExport,
    canReadCode,
    canWriteGuidance: control.status.writable,
    retryTarget: retryState.target,
    retryPreview: retryState.preview,
    retryPreviewLoading: retryState.loading,
    retryPreviewError: retryState.error,
    onOpenRetry: handleOpenRetry,
    onCloseRetry: handleCloseRetry,
    onConfirmRetry: handleConfirmRetry,
    onReplanUnit: handleReplanUnit,
    onAddGuidance: handleAddGuidance,
    onOpenTaskCode: handleOpenTaskCode,
    onOpenExport: handleOpenExport,
    onOpenConfig: control.config ? handleOpenConfig : undefined,
  }), [
    canMutate,
    canExport,
    canReadCode,
    control.config,
    control.status.writable,
    retryState,
    handleOpenRetry,
    handleCloseRetry,
    handleConfirmRetry,
    handleReplanUnit,
    handleAddGuidance,
    handleOpenTaskCode,
    handleOpenExport,
    handleOpenConfig,
  ]);

  const bannerError = resolveBannerError(bannerErrors);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-row">
          <div className="brand">
            <strong>RewriteAlmostAnything</strong>
            <span className="brand-name">{snapshot.run?.name ?? control.config?.name ?? 'Migration'}</span>
            <span className={`live-dot ${isRunning ? 'on' : ''}`}>
              {isRunning ? <span className="status-dot" aria-hidden="true" /> : null}
              {snapshot.live.active
                ? (snapshot.live.phase ?? 'running')
                : control.status.managedActive
                  ? (control.status.activeAction ?? 'running')
                  : (snapshot.run?.status ?? (control.config && control.status.writable ? 'ready' : snapshot.availability))}
            </span>
            {snapshot.live.active && snapshot.live.detail ? (
              <span className="live-detail" title={snapshot.live.detail}>{snapshot.live.detail}</span>
            ) : null}
          </div>

          <div className="metrics tabular-nums">
            {hasRun ? (
              <>
                <span>Units <strong>{unitsDone}/{snapshot.units.length}</strong></span>
                <span>Tasks <strong>{tasksDone}/{snapshot.tasks.length}</strong></span>
                {snapshot.oracle.active ? (
                  <button type="button" className="pill-btn" onClick={() => setSelection({ kind: 'oracle' })}>
                    <span className="pill" data-status={snapshot.oracle.status}>
                      ◆ oracle stage {snapshot.oracle.action ?? snapshot.oracle.status}
                    </span>
                  </button>
                ) : null}
                {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
                  <button type="button" className="pill-btn" onClick={() => setSelection({ kind: 'finalization' })}>
                    <span className="pill" data-status={snapshot.finalization.oracleStatus}>
                      ◆ oracle {formatOracleStatus(snapshot.finalization.oracleStatus)}
                    </span>
                  </button>
                ) : null}
                {activeWorkerCount > 0 ? (
                  <button
                    type="button"
                    className={`pill-btn workers-toggle${workersOpen ? ' on' : ''}`}
                    onClick={() => setWorkersOpen(prev => !prev)}
                  >
                    <span className="pill" data-status="running">
                      <span className="status-dot" aria-hidden="true" /> Workers {activeWorkerCount}
                    </span>
                  </button>
                ) : null}
                <span title="Total run elapsed time">
                  Elapsed <strong>{formatElapsed(telemetry.elapsedMs)}</strong>
                </span>
                <span
                  title={`Input ${snapshot.totals.inputTokens.toLocaleString()} · Output ${snapshot.totals.outputTokens.toLocaleString()} · Cache R ${snapshot.totals.cacheRead.toLocaleString()} / W ${snapshot.totals.cacheWrite.toLocaleString()}`}
                >
                  Tokens <strong>{formatCompactCount(totalTokens)}</strong>
                </span>
                <span>
                  Cost <strong>{formatCost(snapshot.totals.cost)}</strong>
                  {telemetry.burnRatePerMin !== null ? (
                    <span className="burn-rate"> (${telemetry.burnRatePerMin.toFixed(3)}/m)</span>
                  ) : null}
                </span>
              </>
            ) : null}

            <div className="topbar-controls">
              {control.status.managedActive ? (
                <button
                  type="button"
                  className="btn-danger"
                  disabled={controlBusy}
                  onClick={() => void handleCancel()}
                >
                  Stop
                </button>
              ) : externalCliRunning ? (
                <span className="pill" data-status="running">CLI session active</span>
              ) : null}

              {canResume ? (
                <div className="resume-group">
                  <select
                    className="control-select control-select-compact"
                    aria-label="Resume until"
                    value={resumeUntil}
                    onChange={e => {
                      const matched = resumeStops.find(opt => opt.value === e.target.value);
                      if (matched) setResumeUntil(matched.value);
                    }}
                  >
                    {resumeStops.map(opt => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={controlBusy}
                    onClick={() => void handleResume(resumeUntil)}
                  >
                    Resume
                  </button>
                </div>
              ) : null}

              {control.config ? (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setConfigOpen(true)}
                >
                  Config
                </button>
              ) : null}

              {canExport ? (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setExportOpen(true)}
                >
                  Export
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </header>

      {bannerError ? (
        <div className="error-banner" role="alert">
          <span>{bannerError.message}</span>
          <button
            type="button"
            onClick={() => setBannerErrors(dismissBannerError)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {hasRun && snapshot.run?.status === 'planned' && canResume ? (
        <div className="plan-banner">
          <span>
            Plan complete ({snapshot.units.length} units, {snapshot.tasks.length} tasks{jitPendingUnits > 0 ? `, ${jitPendingUnits} JIT pending` : ''}). Inspect the DAG or Index coverage, then continue.
          </span>
          <div className="plan-banner-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setLoreMode('coverage');
                setView('lore');
              }}
            >
              View Index Coverage
            </button>
            <button type="button" className="btn-secondary" onClick={() => void handleResume('skeleton')}>Continue to Scaffold</button>
            <button type="button" className="btn-primary" onClick={() => void handleResume('final')}>Approve &amp; Run to Final</button>
          </div>
        </div>
      ) : null}

      {hasRun ? (
        <nav className="toolbar">
          <div className="seg">
            {(['graph', 'lore', 'timeline', 'ledger'] as const).map(item => (
              <button key={item} type="button" className={view === item ? 'on' : ''} onClick={() => setView(item)}>
                {viewLabels[item]}
              </button>
            ))}
          </div>

          {view === 'graph' ? (
            <button
              type="button"
              role="switch"
              aria-checked={collapseDetails}
              className={`view-toggle${collapseDetails ? ' on' : ''}`}
              disabled={!canToggleDetails}
              title={!canToggleDetails && expandableIds.length > 0
                ? `Too many tasks (${snapshot.tasks.length}) to expand all at once; expand individual units instead`
                : collapseDetails && !allExpanded
                  ? 'Collapse all expanded units'
                  : undefined}
              onClick={() => setExpandedSet(collapseDetails ? new Set() : new Set(expandableIds))}
            >
              <span className="view-toggle-label">Details</span>
              <span className="view-toggle-track" aria-hidden="true">
                <span className="view-toggle-thumb" />
              </span>
            </button>
          ) : null}

          {view === 'lore' ? (
            <div className="seg">
              <button type="button" className={loreMode === 'architecture' ? 'on' : ''} onClick={() => setLoreMode('architecture')}>
                Architecture
              </button>
              <button type="button" className={loreMode === 'coverage' ? 'on' : ''} onClick={() => setLoreMode('coverage')}>
                Coverage
              </button>
            </div>
          ) : null}

          {view === 'graph' ? (
            <div className="filters">
              <StatusFilter
                options={statusOptions}
                selected={statusFilter}
                counts={statusCounts}
                onToggle={toggleStatus}
                onClear={() => setStatusFilter(new Set())}
              />
              {hasActiveFilters ? (
                <button
                  type="button"
                  className="chip chip-reset"
                  onClick={() => {
                    setStatusFilter(new Set());
                    setSearch('');
                  }}
                >
                  Reset
                </button>
              ) : null}
            </div>
          ) : null}

          <input
            className="search"
            type="search"
            placeholder={searchPlaceholders[view]}
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </nav>
      ) : null}

      <div className="workspace">
        {!hasRun ? (
          <main className="main-pane">
            <SetupView
              config={control.config}
              controlStatus={control.status}
              onPreflight={() => client.preflight()}
              onStart={handleStart}
              onViewConfig={() => setConfigOpen(true)}
            />
          </main>
        ) : (
          <>
            <main className="main-pane main-pane-column">
              {workersOpen ? (
                <LiveWorkersBar
                  snapshot={snapshot}
                  workers={workers}
                  nowMs={nowMs}
                  onSelect={setSelection}
                  onClose={() => setWorkersOpen(false)}
                />
              ) : null}
              <div className="main-pane-body">
                {view === 'graph' ? (
                  <FlowGraph
                    snapshot={snapshot}
                    statusFilter={statusFilter}
                    search={search}
                    selected={selection && selection.kind !== 'attempt' && selection.kind !== 'community' ? selection : null}
                    expandedContainers={expansion.expanded}
                    retryPreview={retryState.preview}
                    onToggleContainer={toggleContainerExpanded}
                    onCollapseAll={handleCollapseAllContainers}
                    onSelect={handleGraphSelect}
                    onOpenTaskCode={canReadCode ? handleOpenTaskCodeSimple : undefined}
                  />
                ) : null}
                {view === 'lore' && loreMode === 'architecture' ? (
                  <LoreGraph
                    lore={lore}
                    snapshot={snapshot}
                    search={search}
                    selectedCommunityId={selection?.kind === 'community' ? selection.id : null}
                    selectedUnitId={selection?.kind === 'unit' ? selection.id : null}
                    onSelectCommunity={handleSelectCommunity}
                    onSelectUnit={handleSelectUnit}
                    onDrillDown={setLoreParentId}
                  />
                ) : null}
                {view === 'lore' && loreMode === 'coverage' ? (
                  <LoreCoverageView
                    lore={lore}
                    snapshot={snapshot}
                    search={search}
                    selectedCommunityId={selection?.kind === 'community' ? selection.id : null}
                    selectedUnitId={selection?.kind === 'unit' ? selection.id : null}
                    onSelectCommunity={handleSelectCommunity}
                    onSelectUnit={handleSelectUnit}
                    onDrillDown={setLoreParentId}
                  />
                ) : null}
                {view === 'timeline' ? (
                  <TimelineView
                    attempts={snapshot.attempts}
                    search={search}
                    nowMs={isRunning ? nowMs : undefined}
                    isRunning={isRunning}
                    livePhase={snapshot.live.phase}
                    liveDetail={snapshot.live.detail}
                    selectedAttemptId={selection?.kind === 'attempt' ? selection.id : null}
                    onSelectAttempt={id => setSelection({ kind: 'attempt', id })}
                  />
                ) : null}
                {view === 'ledger' ? (
                  <Ledger
                    snapshot={snapshot}
                    search={search}
                    nowMs={isRunning ? nowMs : undefined}
                    selectedAttemptId={selection?.kind === 'attempt' ? selection.id : null}
                    canToggleGuidance={control.status.writable}
                    onSelectAttempt={id => setSelection({ kind: 'attempt', id })}
                    onToggleGuidance={handleToggleGuidance}
                  />
                ) : null}
              </div>
            </main>
            <Inspector
              snapshot={snapshot}
              selection={selection}
              config={control.config}
              lore={lore}
              loreRefreshKey={`${loreScopeKey}|${loreRetryTick}`}
              nowMs={isRunning ? nowMs : undefined}
              actions={inspectorActions}
              onSelect={setSelection}
              onDrillDownCommunity={handleDrillDownFromInspector}
            />
          </>
        )}
      </div>

      {taskCodeState ? (
        <TaskCodeModal
          key={taskCodeState.taskId}
          taskId={taskCodeState.taskId}
          initialFile={taskCodeState.initialFile}
          loadCode={loadTaskCode}
          loadFile={loadTaskCodeFile}
          onClose={handleCloseTaskCode}
          onRetryTask={canMutate ? handleRetryTaskFromModal : undefined}
        />
      ) : null}

      {exportOpen ? (
        <ExportModal
          checkpoints={snapshot.checkpoints}
          defaultBranchName={snapshot.run?.name ?? control.config?.name ?? 'raa'}
          onExport={(source, ref, expected) => client.exportRef(source, ref, expected)}
          onClose={handleCloseExport}
        />
      ) : null}

      {configOpen ? (
        <ConfigModal
          summary={control.config}
          loadConfig={loadConfig}
          onClose={handleCloseConfig}
        />
      ) : null}
    </div>
  );
}
