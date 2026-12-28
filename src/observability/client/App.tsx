import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { FlowGraph } from './FlowGraph.tsx';
import { formatCompactCount, formatOracleStatus } from './format.ts';
import {
  createContainerExpansionState,
  expandableContainerIds,
  hasVisibleFinalization,
  reconcileContainerExpansion,
} from './graph-model.ts';
import { Inspector } from './Inspector.tsx';
import { Ledger } from './Ledger.tsx';
import { LoreGraph, type LoreViewMode } from './LoreGraph.tsx';
import type { GraphSelection, Selection } from './selection.ts';
import { TimelineView } from './TimelineView.tsx';
import { isDashboardSnapshot, isSourceOverview } from './validation.ts';

export { isDashboardSnapshot, isSourceOverview };

type View = 'graph' | 'lore' | 'timeline' | 'ledger';

export interface AppProps {
  readonly initialRun: DashboardSnapshot;
  readonly initialLore: SourceOverview | null;
  readonly live: boolean;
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

const searchPlaceholders: Record<View, string> = {
  graph: 'Filter stages, units, tasks, oracle...',
  lore: 'Filter modules, files, units...',
  timeline: 'Filter timeline lanes, kinds, checks...',
  ledger: 'Filter attempts, events, guidance...',
};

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

export function App({ initialRun, initialLore, live }: AppProps) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(initialRun);
  const [lore, setLore] = useState<SourceOverview | null>(initialLore);
  const hasLoreRef = useRef(Boolean(initialLore));
  const refreshSeqRef = useRef(0);
  const [sseError, setSseError] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [view, setView] = useState<View>('graph');
  const [loreMode, setLoreMode] = useState<LoreViewMode>('modules');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<ReadonlySet<string>>(new Set());
  const [selection, setSelection] = useState<Selection>(null);
  const [expansion, setExpansion] = useState(() => createContainerExpansionState(initialRun));

  useEffect(() => {
    setExpansion(prev => reconcileContainerExpansion(prev, snapshot));
  }, [snapshot]);

  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    const refresh = async () => {
      const seq = ++refreshSeqRef.current;
      try {
        const res = await fetch('/api/snapshot');
        if (cancelled || seq !== refreshSeqRef.current) return;
        if (!res.ok) {
          setFetchError(`Failed to refresh snapshot (HTTP ${res.status})`);
          return;
        }
        const parsed: unknown = await res.json();
        if (cancelled || seq !== refreshSeqRef.current) return;
        if (!isDashboardSnapshot(parsed)) {
          setFetchError('Failed to refresh snapshot: invalid payload');
          return;
        }
        setSnapshot(parsed);
        setFetchError(null);
      } catch (error) {
        if (!cancelled && seq === refreshSeqRef.current) {
          setFetchError(`Failed to refresh snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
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
      void refresh();
      if (!hasLoreRef.current) void loadLore();
    });
    return () => {
      cancelled = true;
      events.close();
    };
  }, [live]);

  const toggleStatus = (status: string) => {
    setStatusFilter(prev => toggleSetItem(prev, status));
  };

  const unitsDone = snapshot.units.filter(u => u.status === 'done').length;
  const tasksDone = snapshot.tasks.filter(t => t.status === 'done').length;
  const activeGuidanceCount = snapshot.guidance.filter(g => g.active).length;
  const totalTokens = snapshot.totals.inputTokens + snapshot.totals.outputTokens;
  const statusCounts = useMemo(() => countGraphStatuses(snapshot), [snapshot]);
  const expandableIds = useMemo(() => expandableContainerIds(snapshot), [snapshot]);
  const expandedCount = expandableIds.filter(id => expansion.expanded.has(id)).length;
  const allCollapsed = expandableIds.length === 0 || expandedCount === 0;
  const allExpanded = expandableIds.length > 0 && expandedCount === expandableIds.length;
  const hasActiveFilters = statusFilter.size > 0 || search.trim().length > 0;

  const setExpandedSet = useCallback((next: ReadonlySet<string>) => {
    setExpansion(prev => ({ ...prev, expanded: next }));
  }, []);
  const toggleContainerExpanded = useCallback((containerId: string) => {
    setExpansion(prev => ({ ...prev, expanded: toggleSetItem(prev.expanded, containerId) }));
  }, []);
  const handleGraphSelect = useCallback((next: GraphSelection) => {
    setSelection(next);
  }, []);
  const bannerError = fetchError ?? sseError;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <strong>AAMF</strong>
          <span className="brand-name">{snapshot.run?.name ?? 'Waiting for run'}</span>
          <span className={`live-dot ${snapshot.live.active ? 'on' : ''}`}>
            {snapshot.live.active ? <span className="status-dot" aria-hidden="true" /> : null}
            {snapshot.live.active ? (snapshot.live.phase ?? 'running') : (snapshot.run?.status ?? snapshot.availability)}
          </span>
          {snapshot.live.active && snapshot.live.detail ? (
            <span className="live-detail" title={snapshot.live.detail}>{snapshot.live.detail}</span>
          ) : null}
        </div>
        <div className="metrics tabular-nums">
          <span>Units <strong>{unitsDone}/{snapshot.units.length}</strong></span>
          <span>Tasks <strong>{tasksDone}/{snapshot.tasks.length}</strong></span>
          <span className="metric-group">
            <span>Final</span>
            <button type="button" className="pill-btn" onClick={() => setSelection({ kind: 'finalization' })}>
              <span className="pill" data-status={snapshot.finalization.status}>
                {snapshot.finalization.status}
              </span>
            </button>
          </span>
          {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
            <button type="button" className="pill-btn" onClick={() => setSelection({ kind: 'finalization' })}>
              <span className="pill" data-status={snapshot.finalization.oracleStatus}>
                ◆ oracle {formatOracleStatus(snapshot.finalization.oracleStatus)}
              </span>
            </button>
          ) : null}
          <span>Guidance <strong>{activeGuidanceCount}</strong></span>
          <span>Calls <strong>{snapshot.totals.calls}</strong></span>
          <span
            title={`Input ${snapshot.totals.inputTokens.toLocaleString()} · Output ${snapshot.totals.outputTokens.toLocaleString()} · Cache R ${snapshot.totals.cacheRead.toLocaleString()} / W ${snapshot.totals.cacheWrite.toLocaleString()}`}
          >
            Tokens <strong>{formatCompactCount(totalTokens)}</strong>
          </span>
          <span><strong>${snapshot.totals.cost.toFixed(4)}</strong></span>
        </div>
      </header>

      {bannerError ? (
        <div className="error-banner" role="alert">
          <span>{bannerError}</span>
          <button
            type="button"
            onClick={() => {
              if (fetchError) setFetchError(null);
              else setSseError(null);
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <nav className="toolbar">
        <div className="seg">
          {(['graph', 'lore', 'timeline', 'ledger'] as const).map(item => (
            <button key={item} type="button" className={view === item ? 'on' : ''} onClick={() => setView(item)}>
              {item[0].toUpperCase() + item.slice(1)}
            </button>
          ))}
        </div>

        {view === 'graph' ? (
          <div className="seg">
            <button
              type="button"
              className={allCollapsed ? 'on' : ''}
              onClick={() => setExpandedSet(new Set())}
            >
              Overview
            </button>
            <button
              type="button"
              className={allExpanded ? 'on' : ''}
              onClick={() => setExpandedSet(new Set(expandableIds))}
            >
              Detailed
            </button>
          </div>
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
            {statusOptions.map(st => {
              const count = statusCounts.get(st) ?? 0;
              const active = statusFilter.has(st);
              return (
                <button
                  key={st}
                  type="button"
                  className={`chip${active ? ' on' : ''}${!active && count === 0 ? ' muted' : ''}`}
                  data-status={active ? st : undefined}
                  onClick={() => toggleStatus(st)}
                >
                  {st}
                  {count > 0 ? <span className="chip-count tabular-nums">{count}</span> : null}
                </button>
              );
            })}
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

      <div className="workspace">
        <main className="main-pane">
          {view === 'graph' ? (
            <FlowGraph
              snapshot={snapshot}
              statusFilter={statusFilter}
              search={search}
              selected={selection && selection.kind !== 'attempt' ? selection : null}
              expandedContainers={expansion.expanded}
              onToggleContainer={toggleContainerExpanded}
              onSelect={handleGraphSelect}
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
        </main>
        <Inspector snapshot={snapshot} selection={selection} onSelect={setSelection} />
      </div>
    </div>
  );
}
