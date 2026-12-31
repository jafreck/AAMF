import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { DashboardLoreGraph } from '../../contracts.ts';
import type { ConfigSummary, DashboardSnapshot } from '../model.ts';
import { CommunityInspector } from './CommunityInspector.tsx';
import {
  clampInspectorWidth,
  DEFAULT_INSPECTOR_WIDTH,
  INSPECTOR_STEP_PX,
  maxInspectorWidth,
  MIN_INSPECTOR_WIDTH,
  resizeInspectorFromLeft,
} from './inspector-layout.ts';
import { MissingEntity } from './inspector-primitives.tsx';
import { AttemptInspector } from './inspectors/AttemptInspector.tsx';
import { RunOverviewInspector } from './inspectors/RunOverviewInspector.tsx';
import { FinalizationInspector, SetupInspector, StageStepInspector } from './inspectors/StageInspector.tsx';
import type { InspectorActions } from './inspectors/types.ts';
import { TaskInspector, UnitInspector } from './inspectors/WorkInspector.tsx';
import type { Selection } from './selection.ts';

export type { InspectorActions } from './inspectors/types.ts';

export interface InspectorProps {
  readonly snapshot: DashboardSnapshot;
  readonly selection: Selection;
  readonly config?: ConfigSummary | null;
  readonly lore?: DashboardLoreGraph | null;
  readonly loreRefreshKey?: string;
  readonly nowMs?: number;
  readonly actions?: InspectorActions;
  readonly onSelect: (selection: Selection) => void;
  readonly onDrillDownCommunity?: (parentId: string | null) => void;
}

function InspectorContent({
  snapshot,
  selection,
  config,
  lore,
  loreRefreshKey,
  nowMs,
  actions,
  onSelect,
  onDrillDownCommunity,
}: InspectorProps) {
  if (!selection) {
    return <RunOverviewInspector snapshot={snapshot} config={config} actions={actions} onSelect={onSelect} />;
  }
  switch (selection.kind) {
    case 'setup':
      return <SetupInspector snapshot={snapshot} onSelect={onSelect} />;
    case 'finalization':
      return <FinalizationInspector snapshot={snapshot} onSelect={onSelect} />;
    case 'stage-step': {
      const steps = selection.stage === 'setup' ? snapshot.setup.steps : snapshot.finalization.steps;
      const step = steps.find(s => s.id === selection.id);
      if (!step) {
        return (
          <MissingEntity
            title="Stage Step Not Found"
            message={`Step ${selection.id} is no longer in this run.`}
            onClose={() => onSelect({ kind: selection.stage })}
          />
        );
      }
      return <StageStepInspector step={step} stage={selection.stage} onSelect={onSelect} />;
    }
    case 'unit':
      return <UnitInspector key={selection.id} snapshot={snapshot} unitId={selection.id} actions={actions} onSelect={onSelect} />;
    case 'task':
      return <TaskInspector key={selection.id} snapshot={snapshot} taskId={selection.id} actions={actions} onSelect={onSelect} />;
    case 'attempt':
      return <AttemptInspector snapshot={snapshot} attemptId={selection.id} nowMs={nowMs} onSelect={onSelect} />;
    case 'community':
      return (
        <CommunityInspector
          key={selection.id}
          snapshot={snapshot}
          lore={lore}
          communityId={selection.id}
          refreshKey={loreRefreshKey}
          onSelect={onSelect}
          onDrillDown={onDrillDownCommunity}
        />
      );
  }
}

export function Inspector(props: InspectorProps) {
  const [width, setWidth] = useState(() =>
    clampInspectorWidth(DEFAULT_INSPECTOR_WIDTH, typeof window !== 'undefined' ? window.innerWidth : 1280),
  );
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);

  useEffect(() => {
    widthRef.current = width;
  }, [width]);

  useEffect(() => {
    const onWindowResize = () => {
      setWidth(prev => clampInspectorWidth(prev, window.innerWidth));
    };
    window.addEventListener('resize', onWindowResize);
    return () => window.removeEventListener('resize', onWindowResize);
  }, []);

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = widthRef.current;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      setWidth(resizeInspectorFromLeft(startWidth, startX, moveEvent.clientX, window.innerWidth));
    };
    const cleanup = () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }, []);

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setWidth(prev => clampInspectorWidth(prev + INSPECTOR_STEP_PX, window.innerWidth));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setWidth(prev => clampInspectorWidth(prev - INSPECTOR_STEP_PX, window.innerWidth));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setWidth(clampInspectorWidth(DEFAULT_INSPECTOR_WIDTH, window.innerWidth));
    }
  }, []);

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const maxWidth = maxInspectorWidth(viewportWidth);

  return (
    <>
      <div
        className={`inspector-resizer${resizing ? ' dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize details panel"
        aria-valuemin={Math.min(MIN_INSPECTOR_WIDTH, maxWidth)}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag to resize details panel (double-click to reset)"
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
        onDoubleClick={() => setWidth(clampInspectorWidth(DEFAULT_INSPECTOR_WIDTH, window.innerWidth))}
      />
      <aside className="inspector" style={{ width }}>
        <InspectorContent {...props} />
      </aside>
    </>
  );
}
