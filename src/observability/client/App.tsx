import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GuidanceScope, SourceOverview, Stop } from '../../contracts.ts';
import type { ControlStateResponse, DashboardSnapshot, RetryPreview } from '../model.ts';
import { createControlClient } from './api.ts';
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
import { LoreGraph } from './LoreGraph.tsx';
import type { LoreViewMode } from './lore-model.ts';
import type { GraphSelection, Selection } from './selection.ts';
import { SetupView } from './SetupView.tsx';
import { activeWorkers, computeRunTelemetry, formatElapsed } from './stages.ts';
import { StatusFilter } from './StatusFilter.tsx';
import { TaskCodeModal } from './TaskCodeModal.tsx';
import { TimelineView } from './TimelineView.tsx';
import {
  isControlStateResponse,
  isDashboardSnapshot,
  isSourceOverview,
  type ControlBootstrap,
} from './validation.ts';

type View = 'graph' | 'lore' | 'timeline' | 'ledger';

export interface AppProps {
  readonly initialRun: DashboardSnapshot;
  readonly initialLore: SourceOverview | null;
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

const resumableRunStatuses = new Set(['init', 'planned', 'scaffolded', 'paused', 'failed', 'cancelled']);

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

export function App({ initialRun, initialLore, initialControl }: AppProps) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(initialRun);
  const [lore, setLore] = useState<SourceOverview | null>(initialLore);
  const [control, setControl] = useState<ControlStateResponse>({
    config: initialControl.config,
    status: initialControl.status,
  });
  const client = useMemo(() => createControlClient(initialControl.token), [initialControl.token]);
  const hasLoreRef = useRef(Boolean(initialLore));
  const refreshSeqRef = useRef(0);
  const [sseError, setSseError] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [view, setView] = useState<View>('graph');
  const [loreMode, setLoreMode] = useState<LoreViewMode>('modules');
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
  const [retryState, setRetryState] = useState<{
    readonly target: string | null;
    readonly preview: RetryPreview | null;
    readonly loading: boolean;
    readonly error: string | null;
  }>({ target: null, preview: null, loading: false, error: null });

  const refreshSnapshot = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const res = await fetch('/api/snapshot');
      if (seq !== refreshSeqRef.current) return;
      if (!res.ok) {
        setFetchError(`Failed to refresh snapshot (HTTP ${res.status})`);
        return;
      }
      const parsed: unknown = await res.json();
      if (seq !== refreshSeqRef.current) return;
      if (!isDashboardSnapshot(parsed)) {
        setFetchError('Failed to refresh snapshot: invalid payload');
        return;
      }
      setSnapshot(parsed);
      setExpansion(prev => reconcileContainerExpansion(prev, parsed));
      setFetchError(null);
    } catch (error) {
      if (seq === refreshSeqRef.current) {
        setFetchError(`Failed to refresh snapshot: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadLore = async () => {
      try {
        const res = await fetch('/api/lore');
        if (cancelled) return;
        if (!res.ok) {
          setFetchError(`Failed to load Lore overview (HTTP ${res.status})`);
          return;
        }
        const parsed: unknown = await res.json();
        if (cancelled || parsed === null) return;
        if (!isSourceOverview(parsed)) {
          setFetchError('Failed to load Lore overview: invalid payload');
          return;
        }
        hasLoreRef.current = true;
        setLore(parsed);
      } catch (error) {
        if (!cancelled) {
          setFetchError(`Failed to load Lore overview: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    if (!hasLoreRef.current) void loadLore();
    const events = new EventSource('/api/events');
    events.onopen = () => {
      if (!cancelled) setSseError(null);
    };
    events.onerror = () => {
      if (!cancelled) setSseError('Live updates disconnected; retrying...');
    };
    events.addEventListener('invalidation', () => {
      void refreshSnapshot();
      if (!hasLoreRef.current) void loadLore();
    });
    events.addEventListener('control', event => {
      if (cancelled || !(event instanceof MessageEvent)) return;
      try {
        const parsed: unknown = JSON.parse(String(event.data));
        if (isControlStateResponse(parsed)) setControl(parsed);
      } catch {
        return;
      }
    });
    return () => {
      cancelled = true;
      events.close();
    };
  }, [refreshSnapshot]);

  const workers = useMemo(() => activeWorkers(snapshot), [snapshot]);
  const isRunning = snapshot.live.active || control.status.managedActive || workers.length > 0;

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const hasRun = snapshot.availability === 'ready' && snapshot.run !== null;
  const telemetry = useMemo(() => computeRunTelemetry(snapshot, nowMs), [snapshot, nowMs]);
  const unitsDone = snapshot.units.filter(u => u.status === 'done').length;
  const tasksDone = snapshot.tasks.filter(t => t.status === 'done').length;
  const totalTokens = snapshot.totals.inputTokens + snapshot.totals.outputTokens;
  const statusCounts = useMemo(() => countGraphStatuses(snapshot), [snapshot]);
  const expandableIds = useMemo(() => expandableContainerIds(snapshot), [snapshot]);
  const expandedCount = expandableIds.filter(id => expansion.expanded.has(id)).length;
  const allExpanded = expandableIds.length > 0 && expandedCount === expandableIds.length;
  const hasActiveFilters = statusFilter.size > 0 || search.trim().length > 0;

  const canMutate = control.status.writable && !isRunning && !controlBusy;
  const canResume = hasRun && canMutate && resumableRunStatuses.has(snapshot.run?.status ?? '');
  const canExport = hasRun && control.status.writable && snapshot.checkpoints.length > 0;
  const externalCliRunning = snapshot.live.active && !control.status.managedActive;

  const toggleStatus = (status: string) => {
    setStatusFilter(prev => toggleSetItem(prev, status));
  };

  const setExpandedSet = useCallback((next: ReadonlySet<string>) => {
    setExpansion(prev => ({ ...prev, expanded: next }));
  }, []);
  const toggleContainerExpanded = useCallback((containerId: string) => {
    setExpansion(prev => ({ ...prev, expanded: toggleSetItem(prev.expanded, containerId) }));
  }, []);
  const handleGraphSelect = useCallback((next: GraphSelection) => {
    setSelection(next);
  }, []);

  const handleCloseRetry = useCallback(() => {
    setRetryState({ target: null, preview: null, loading: false, error: null });
  }, []);

  const handleOpenRetry = useCallback((target: string) => {
    setRetryState({ target, preview: null, loading: true, error: null });
    void client.previewRetry(target).then(
      preview => setRetryState(prev => prev.target === target ? { target, preview, loading: false, error: null } : prev),
      err => setRetryState(prev => prev.target === target
        ? { target, preview: null, loading: false, error: err instanceof Error ? err.message : String(err) }
        : prev),
    );
  }, [client]);

  const handleConfirmRetry = useCallback(async (
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ) => {
    setControlBusy(true);
    setActionError(null);
    try {
      const next = await client.retry(target, options);
      setControl(next);
      handleCloseRetry();
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [client, handleCloseRetry, refreshSnapshot]);

  const handleReplanUnit = useCallback(async (
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ) => {
    setControlBusy(true);
    setActionError(null);
    try {
      const next = await client.replan(unitId, options);
      setControl(next);
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [client, refreshSnapshot]);

  const handleAddGuidance = useCallback(async (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => {
    setActionError(null);
    await client.addGuidance(input);
    await refreshSnapshot();
  }, [client, refreshSnapshot]);

  const handleStart = useCallback(async (until: Stop) => {
    setControlBusy(true);
    setActionError(null);
    try {
      const next = await client.start(until);
      setControl(next);
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [client, refreshSnapshot]);

  const handleResume = useCallback(async (until: Stop) => {
    setControlBusy(true);
    setActionError(null);
    try {
      const next = await client.resume(until);
      setControl(next);
      void refreshSnapshot();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setControlBusy(false);
    }
  }, [client, refreshSnapshot]);

  const handleCancel = useCallback(async () => {
    setControlBusy(true);
    setActionError(null);
    try {
      const next = await client.cancel();
      setControl(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setControlBusy(false);
    }
  }, [client]);

  const handleOpenTaskCode = useCallback((taskId: string, initialFile?: string) => {
    setTaskCodeState({ taskId, initialFile: initialFile ?? null });
  }, []);

  const loadTaskCode = useCallback((taskId: string) => client.taskCode(taskId), [client]);
  const loadTaskCodeFile = useCallback(
    (taskId: string, side: 'source' | 'target', filePath: string) => client.taskCodeFile(taskId, side, filePath),
    [client],
  );

  const inspectorActions: InspectorActions = useMemo(() => ({
    canMutate,
    canReadCode: control.status.writable,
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
    onOpenExport: () => setExportOpen(true),
  }), [
    canMutate,
    control.status.writable,
    retryState,
    handleOpenRetry,
    handleCloseRetry,
    handleConfirmRetry,
    handleReplanUnit,
    handleAddGuidance,
    handleOpenTaskCode,
  ]);

  const bannerError = actionError ?? control.status.lastError ?? fetchError ?? sseError;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-row">
          <div className="brand">
            <strong>Rewrite Almost Anything</strong>
            <span className="brand-name">{snapshot.run?.name ?? control.config?.name ?? 'Migration'}</span>
            <span className={`live-dot ${isRunning ? 'on' : ''}`}>
              {isRunning ? <span className="status-dot" aria-hidden="true" /> : null}
              {snapshot.live.active
                ? (snapshot.live.phase ?? 'running')
                : control.status.managedActive
                  ? (control.status.activeAction ?? 'running')
                  : (snapshot.run?.status ?? (control.config ? 'ready' : snapshot.availability))}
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
                {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
                  <button type="button" className="pill-btn" onClick={() => setSelection({ kind: 'finalization' })}>
                    <span className="pill" data-status={snapshot.finalization.oracleStatus}>
                      ◆ oracle {formatOracleStatus(snapshot.finalization.oracleStatus)}
                    </span>
                  </button>
                ) : null}
                {(workers.length > 0 || (snapshot.live.active && snapshot.live.check)) ? (
                  <button
                    type="button"
                    className={`pill-btn workers-toggle${workersOpen ? ' on' : ''}`}
                    onClick={() => setWorkersOpen(prev => !prev)}
                  >
                    <span className="pill" data-status="running">
                      <span className="status-dot" aria-hidden="true" /> Workers {workers.length}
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
                    onChange={e => setResumeUntil(e.target.value as Stop)}
                  >
                    <option value="final">until final</option>
                    <option value="skeleton">until skeleton</option>
                    <option value="plan">until plan</option>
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
          <span>{bannerError}</span>
          <button
            type="button"
            onClick={() => {
              setActionError(null);
              if (fetchError) setFetchError(null);
              else setSseError(null);
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {hasRun && snapshot.run?.status === 'planned' && canResume ? (
        <div className="plan-banner">
          <span>Plan complete ({snapshot.units.length} units, {snapshot.tasks.length} tasks). Inspect the DAG or Index mapping, then continue.</span>
          <div className="plan-banner-actions">
            <button type="button" className="btn-secondary" onClick={() => setView('lore')}>View Index Mapping</button>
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
              aria-checked={allExpanded}
              className={`view-toggle${allExpanded ? ' on' : ''}`}
              disabled={expandableIds.length === 0}
              onClick={() => setExpandedSet(allExpanded ? new Set() : new Set(expandableIds))}
            >
              <span className="view-toggle-label">Details</span>
              <span className="view-toggle-track" aria-hidden="true">
                <span className="view-toggle-thumb" />
              </span>
            </button>
          ) : null}

          {view === 'lore' ? (
            <div className="seg">
              <button type="button" className={loreMode === 'modules' ? 'on' : ''} onClick={() => setLoreMode('modules')}>
                Modules
              </button>
              <button type="button" className={loreMode === 'mapping' ? 'on' : ''} onClick={() => setLoreMode('mapping')}>
                Mapping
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
            placeholder="Search"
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
                    selected={selection && selection.kind !== 'attempt' ? selection : null}
                    expandedContainers={expansion.expanded}
                    retryPreview={retryState.preview}
                    onToggleContainer={toggleContainerExpanded}
                    onSelect={handleGraphSelect}
                    onOpenTaskCode={control.status.writable ? taskId => handleOpenTaskCode(taskId) : undefined}
                  />
                ) : null}
                {view === 'lore' ? (
                  <LoreGraph
                    lore={lore}
                    snapshot={snapshot}
                    mode={loreMode}
                    search={search}
                    onSelectUnit={id => setSelection({ kind: 'unit', id })}
                  />
                ) : null}
                {view === 'timeline' ? (
                  <TimelineView
                    attempts={snapshot.attempts}
                    search={search}
                    selectedAttemptId={selection?.kind === 'attempt' ? selection.id : null}
                    onSelectAttempt={id => setSelection({ kind: 'attempt', id })}
                  />
                ) : null}
                {view === 'ledger' ? (
                  <Ledger
                    snapshot={snapshot}
                    search={search}
                    selectedAttemptId={selection?.kind === 'attempt' ? selection.id : null}
                    onSelectAttempt={id => setSelection({ kind: 'attempt', id })}
                  />
                ) : null}
              </div>
            </main>
            <Inspector
              snapshot={snapshot}
              selection={selection}
              actions={inspectorActions}
              onSelect={setSelection}
            />
          </>
        )}
      </div>

      {taskCodeState ? (
        <TaskCodeModal
          taskId={taskCodeState.taskId}
          initialFile={taskCodeState.initialFile}
          loadCode={loadTaskCode}
          loadFile={loadTaskCodeFile}
          onClose={() => setTaskCodeState(null)}
          onRetryTask={canMutate ? taskId => {
            setSelection({ kind: 'task', id: taskId });
            handleOpenRetry(`task:${taskId}`);
          } : undefined}
        />
      ) : null}

      {exportOpen ? (
        <ExportModal
          checkpoints={snapshot.checkpoints}
          defaultBranchName={snapshot.run?.name ?? control.config?.name ?? 'raa'}
          onExport={(source, ref, expected) => client.exportRef(source, ref, expected)}
          onClose={() => setExportOpen(false)}
        />
      ) : null}
    </div>
  );
}
