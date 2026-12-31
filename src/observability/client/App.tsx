import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ControlBootstrap, DashboardLoreGraph, DashboardSnapshot } from '../model.ts';
import { ConfigModal } from './ConfigModal.tsx';
import { ExportModal } from './ExportModal.tsx';
import { FlowGraph } from './FlowGraph.tsx';
import { Inspector, type InspectorActions } from './Inspector.tsx';
import { Ledger } from './Ledger.tsx';
import { LiveWorkersBar } from './LiveWorkersBar.tsx';
import { LoreCoverageView } from './LoreCoverageView.tsx';
import { LoreGraph } from './LoreGraph.tsx';
import type { LoreViewMode } from './lore-model.ts';
import type { GraphSelection, Selection } from './selection.ts';
import { SetupView } from './SetupView.tsx';
import { activeWorkers } from './stages.ts';
import { TaskCodeModal } from './TaskCodeModal.tsx';
import { TimelineView } from './TimelineView.tsx';
import { type DashboardView, Toolbar } from './Toolbar.tsx';
import { Topbar } from './Topbar.tsx';
import { useControlActions } from './useControlActions.ts';
import { useLoreNavigation } from './useLoreNavigation.ts';
import { useSnapshotStream } from './useSnapshotStream.ts';

export interface AppProps {
  readonly initialRun: DashboardSnapshot;
  readonly initialLore: DashboardLoreGraph | null;
  readonly initialControl: ControlBootstrap;
}

const resumableRunStatuses = new Set(['init', 'planned', 'scaffolded', 'paused', 'failed', 'cancelled']);

function selectionMatchesRetryTarget(selection: Selection, target: string): boolean {
  if (!selection) return false;
  if (selection.kind === 'unit') return target === `unit:${selection.id}` || target === selection.id;
  if (selection.kind === 'task') return target === `task:${selection.id}` || target === selection.id;
  return false;
}

export function App({ initialRun, initialLore, initialControl }: AppProps) {
  const [view, setView] = useState<DashboardView>('graph');
  const [loreMode, setLoreMode] = useState<LoreViewMode>('architecture');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<ReadonlySet<string>>(new Set());
  const [selection, setSelection] = useState<Selection>(null);
  const [workersOpen, setWorkersOpen] = useState(false);
  const [taskCodeState, setTaskCodeState] = useState<{ readonly taskId: string; readonly initialFile: string | null } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);

  const refreshSnapshotRef = useRef<() => Promise<string | null>>(() => Promise.resolve(null));
  const invokeRefreshSnapshot = useCallback(() => refreshSnapshotRef.current(), []);

  const controlActions = useControlActions({
    initialControl,
    refreshSnapshot: invokeRefreshSnapshot,
  });

  const {
    snapshot,
    expansion,
    nowMs,
    isRunning,
    invalidationTick,
    refreshSnapshot,
    setExpandedSet,
    collapseAllContainers,
    toggleContainerExpanded,
  } = useSnapshotStream({
    initialRun,
    managedActive: controlActions.control.status.managedActive,
    onControlState: controlActions.applyControlState,
    setBannerErrors: controlActions.setBannerErrors,
  });

  useLayoutEffect(() => {
    refreshSnapshotRef.current = refreshSnapshot;
  }, [refreshSnapshot]);

  const handleResetCommunitySelection = useCallback(() => {
    setSelection(prev => (prev?.kind === 'community' ? null : prev));
  }, []);

  const { lore, loreRefreshKey, setLoreParentId } = useLoreNavigation({
    initialRun,
    initialLore,
    snapshot,
    active: view === 'lore',
    invalidationTick,
    setBannerErrors: controlActions.setBannerErrors,
    onResetRun: handleResetCommunitySelection,
  });

  const { control, controlBusy, retryState, closeRetry } = controlActions;
  const workers = useMemo(() => activeWorkers(snapshot), [snapshot]);
  const hasActiveCheck = snapshot.live.active && snapshot.live.check !== null;
  const activeWorkerCount = workers.length + (hasActiveCheck ? 1 : 0);
  const hasRun = snapshot.availability === 'ready' && snapshot.run !== null;

  const canMutate = control.status.writable && !isRunning && !controlBusy;
  const canResume = hasRun && canMutate && resumableRunStatuses.has(snapshot.run?.status ?? '');
  const canExport = hasRun && canMutate && snapshot.checkpoints.length > 0;
  const canReadCode = control.canReadCode;
  const externalCliRunning = snapshot.live.active && !control.status.managedActive;

  useEffect(() => {
    if (!retryState.target) return;
    if (!canMutate || !selectionMatchesRetryTarget(selection, retryState.target)) {
      closeRetry();
    }
  }, [canMutate, selection, retryState.target, closeRetry]);

  const handleToggleStatus = useCallback((status: string) => {
    setStatusFilter(prev => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }, []);
  const handleClearStatusFilter = useCallback(() => setStatusFilter(new Set()), []);
  const handleResetFilters = useCallback(() => {
    setStatusFilter(new Set());
    setSearch('');
  }, []);
  const handleSelectFinalization = useCallback(() => setSelection({ kind: 'finalization' }), []);
  const handleToggleWorkers = useCallback(() => setWorkersOpen(prev => !prev), []);
  const handleViewIndexCoverage = useCallback(() => {
    setLoreMode('coverage');
    setView('lore');
  }, []);
  const handleGraphSelect = useCallback((next: GraphSelection) => setSelection(next), []);
  const handleSelectCommunity = useCallback((id: string) => setSelection({ kind: 'community', id }), []);
  const handleSelectUnit = useCallback((id: string) => setSelection({ kind: 'unit', id }), []);
  const handleSelectAttempt = useCallback((id: number) => setSelection({ kind: 'attempt', id }), []);
  const handleDrillDownFromInspector = useCallback((id: string | null) => {
    setView('lore');
    setLoreParentId(id);
  }, [setLoreParentId]);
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
    controlActions.openRetry(`task:${taskId}`);
  }, [controlActions.openRetry]);

  const inspectorActions: InspectorActions = useMemo(() => ({
    canMutate,
    canExport,
    canReadCode,
    canWriteGuidance: control.status.writable,
    retryTarget: retryState.target,
    retryPreview: retryState.preview,
    retryPreviewLoading: retryState.loading,
    retryPreviewError: retryState.error,
    onOpenRetry: controlActions.openRetry,
    onCloseRetry: closeRetry,
    onConfirmRetry: controlActions.confirmRetry,
    onReplanUnit: controlActions.replanUnit,
    onAddGuidance: controlActions.addGuidance,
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
    controlActions.openRetry,
    closeRetry,
    controlActions.confirmRetry,
    controlActions.replanUnit,
    controlActions.addGuidance,
    handleOpenTaskCode,
    handleOpenExport,
    handleOpenConfig,
  ]);

  return (
    <div className="shell">
      <Topbar
        snapshot={snapshot}
        control={control}
        hasRun={hasRun}
        isRunning={isRunning}
        nowMs={nowMs}
        activeWorkerCount={activeWorkerCount}
        workersOpen={workersOpen}
        controlBusy={controlBusy}
        canResume={canResume}
        canExport={canExport}
        externalCliRunning={externalCliRunning}
        bannerError={controlActions.bannerError}
        onSelectFinalization={handleSelectFinalization}
        onToggleWorkers={handleToggleWorkers}
        onCancel={controlActions.cancel}
        onResume={controlActions.resume}
        onOpenConfig={handleOpenConfig}
        onOpenExport={handleOpenExport}
        onDismissError={controlActions.dismissError}
        onViewIndexCoverage={handleViewIndexCoverage}
      />

      {hasRun ? (
        <Toolbar
          snapshot={snapshot}
          view={view}
          loreMode={loreMode}
          search={search}
          statusFilter={statusFilter}
          expandedContainers={expansion.expanded}
          onViewChange={setView}
          onLoreModeChange={setLoreMode}
          onSearchChange={setSearch}
          onToggleStatus={handleToggleStatus}
          onClearStatusFilter={handleClearStatusFilter}
          onResetFilters={handleResetFilters}
          onSetExpandedContainers={setExpandedSet}
        />
      ) : null}

      <div className="workspace">
        {!hasRun ? (
          <main className="main-pane">
            <SetupView
              config={control.config}
              controlStatus={control.status}
              onPreflight={controlActions.preflight}
              onStart={controlActions.start}
              onViewConfig={handleOpenConfig}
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
                    onCollapseAll={collapseAllContainers}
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
                    onSelectAttempt={handleSelectAttempt}
                  />
                ) : null}
                {view === 'ledger' ? (
                  <Ledger
                    snapshot={snapshot}
                    search={search}
                    nowMs={isRunning ? nowMs : undefined}
                    selectedAttemptId={selection?.kind === 'attempt' ? selection.id : null}
                    canToggleGuidance={control.status.writable}
                    onSelectAttempt={handleSelectAttempt}
                    onToggleGuidance={controlActions.toggleGuidance}
                  />
                ) : null}
              </div>
            </main>
            <Inspector
              snapshot={snapshot}
              selection={selection}
              config={control.config}
              lore={lore}
              loreRefreshKey={loreRefreshKey}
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
          loadCode={controlActions.loadTaskCode}
          loadFile={controlActions.loadTaskCodeFile}
          onClose={handleCloseTaskCode}
          onRetryTask={canMutate ? handleRetryTaskFromModal : undefined}
        />
      ) : null}

      {exportOpen ? (
        <ExportModal
          checkpoints={snapshot.checkpoints}
          defaultBranchName={snapshot.run?.name ?? control.config?.name ?? 'raa'}
          onExport={controlActions.exportRef}
          onClose={handleCloseExport}
        />
      ) : null}

      {configOpen ? (
        <ConfigModal
          summary={control.config}
          loadConfig={controlActions.loadConfig}
          onClose={handleCloseConfig}
        />
      ) : null}
    </div>
  );
}
