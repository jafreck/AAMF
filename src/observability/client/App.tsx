import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DashboardLoreGraph } from '../../contracts.ts';
import type { ControlBootstrap, ControlStateResponse, DashboardSnapshot } from '../model.ts';
import {
  createBannerErrorState,
  dismissBannerError,
  resolveBannerError,
  setControlBannerError,
} from './banner.ts';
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
  const [control, setControl] = useState<ControlStateResponse>({
    config: initialControl.config,
    status: initialControl.status,
    canReadCode: initialControl.canReadCode,
  });
  const [bannerErrors, setBannerErrors] = useState(() => createBannerErrorState(initialControl.status.lastError));

  const applyControlState = useCallback((next: ControlStateResponse) => {
    setControl(next);
    setBannerErrors(prev => setControlBannerError(prev, next.status.lastError));
  }, []);

  const retryFailedLoreRef = useRef<() => void>(() => {});
  const onInvalidation = useCallback(() => retryFailedLoreRef.current(), []);

  const {
    snapshot,
    expansion,
    nowMs,
    isRunning,
    refreshSnapshot,
    setExpandedSet,
    collapseAllContainers,
    toggleContainerExpanded,
  } = useSnapshotStream({
    initialRun,
    managedActive: control.status.managedActive,
    onControlState: applyControlState,
    setBannerErrors,
    onInvalidation,
  });

  const controlActions = useControlActions({
    token: initialControl.token,
    applyControlState,
    setBannerErrors,
    refreshSnapshot,
  });

  const handleResetCommunitySelection = useCallback(() => {
    setSelection(prev => (prev?.kind === 'community' ? null : prev));
  }, []);

  const { lore, loreRefreshKey, setLoreParentId, retryFailedLore } = useLoreNavigation({
    initialRun,
    initialLore,
    snapshot,
    active: view === 'lore',
    setBannerErrors,
    onResetRun: handleResetCommunitySelection,
  });
  useEffect(() => {
    retryFailedLoreRef.current = retryFailedLore;
  }, [retryFailedLore]);

  const { controlBusy, retryState, closeRetry } = controlActions;
  const workers = useMemo(() => activeWorkers(snapshot), [snapshot]);
  const activeWorkerCount = workers.length + (snapshot.live.active && snapshot.live.check !== null ? 1 : 0);
  const hasRun = snapshot.availability === 'ready' && snapshot.run !== null;
  const canMutate = control.status.writable && !isRunning && !controlBusy;
  const canExport = hasRun && canMutate && snapshot.checkpoints.length > 0;
  const canReadCode = control.canReadCode;

  useEffect(() => {
    if (!retryState.target) return;
    if (!canMutate || !selectionMatchesRetryTarget(selection, retryState.target)) {
      closeRetry();
    }
  }, [canMutate, selection, retryState.target, closeRetry]);

  const handleGraphSelect = useCallback((next: GraphSelection) => setSelection(next), []);
  const handleSelectCommunity = useCallback((id: string) => setSelection({ kind: 'community', id }), []);
  const handleSelectUnit = useCallback((id: string) => setSelection({ kind: 'unit', id }), []);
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
  const handleDrillDownFromInspector = useCallback((id: string | null) => {
    setView('lore');
    setLoreParentId(id);
  }, [setLoreParentId]);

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

  const bannerError = resolveBannerError(bannerErrors);

  return (
    <div className="shell">
      <Topbar
        snapshot={snapshot}
        control={control}
        hasRun={hasRun}
        isRunning={isRunning}
        canMutate={canMutate}
        canExport={canExport}
        activeWorkerCount={activeWorkerCount}
        nowMs={nowMs}
        workersOpen={workersOpen}
        controlBusy={controlBusy}
        bannerError={bannerError}
        onSelectFinalization={() => setSelection({ kind: 'finalization' })}
        onToggleWorkers={() => setWorkersOpen(prev => !prev)}
        onCancel={controlActions.cancel}
        onResume={controlActions.resume}
        onOpenConfig={handleOpenConfig}
        onOpenExport={handleOpenExport}
        onDismissError={() => setBannerErrors(dismissBannerError)}
        onViewIndexCoverage={() => {
          setLoreMode('coverage');
          setView('lore');
        }}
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
          onStatusFilterChange={setStatusFilter}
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
