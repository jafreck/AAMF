import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClusterGraph } from '../../contracts.ts';
import { isClusterGraph, type DashboardSnapshot } from '../model.ts';
import { FlowGraph } from './FlowGraph.tsx';
import { defaultExpandedUnits, expandableUnitIds } from './graph-model.ts';
import { Inspector, type Selection } from './Inspector.tsx';
import { Ledger } from './Ledger.tsx';
import { LoreGraph, type LoreViewMode } from './LoreGraph.tsx';
import { TimelineView } from './TimelineView.tsx';

type View = 'graph' | 'lore' | 'timeline' | 'ledger';

export interface AppProps {
  readonly initialRun: DashboardSnapshot;
  readonly initialLore: ClusterGraph | null;
  readonly live: boolean;
}

const statusOptions = ['running', 'verifying', 'reviewing', 'done', 'paused', 'failed', 'pending'] as const;

function toggleSetItem<T>(prev: ReadonlySet<T>, item: T): ReadonlySet<T> {
  const next = new Set(prev);
  if (next.has(item)) next.delete(item);
  else next.add(item);
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isDashboardSnapshot(value: unknown): value is DashboardSnapshot {
  return isRecord(value)
    && typeof value.availability === 'string'
    && isRecord(value.live)
    && typeof value.live.active === 'boolean'
    && Array.isArray(value.units)
    && Array.isArray(value.tasks)
    && Array.isArray(value.guidance)
    && Array.isArray(value.attempts)
    && Array.isArray(value.checkpoints)
    && Array.isArray(value.events)
    && isRecord(value.totals);
}

export function App({ initialRun, initialLore, live }: AppProps) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(initialRun);
  const [lore, setLore] = useState<ClusterGraph | null>(initialLore);
  const lorePrefixRef = useRef(initialLore?.prefix ?? '');
  const loreSeqRef = useRef(0);
  const hasLoreRef = useRef(Boolean(initialLore));
  const refreshSeqRef = useRef(0);
  const [sseError, setSseError] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [view, setView] = useState<View>('graph');
  const [loreMode, setLoreMode] = useState<LoreViewMode>('modules');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<ReadonlySet<string>>(new Set());
  const [selection, setSelection] = useState<Selection>(null);
  const [expandedUnits, setExpandedUnits] = useState<ReadonlySet<string>>(() => defaultExpandedUnits(initialRun));
  const expandedInitRef = useRef(initialRun.tasks.length > 0);

  const loadLoreForPrefix = useCallback(async (prefix: string) => {
    const seq = ++loreSeqRef.current;
    lorePrefixRef.current = prefix;
    try {
      const url = prefix ? `/api/lore?prefix=${encodeURIComponent(prefix)}` : '/api/lore';
      const res = await fetch(url);
      if (seq !== loreSeqRef.current) return;
      if (!res.ok) {
        setFetchError(`Failed to load Lore cluster graph (HTTP ${res.status})`);
        return;
      }
      const parsed: unknown = await res.json();
      if (seq !== loreSeqRef.current || parsed === null) return;
      if (!isClusterGraph(parsed)) {
        setFetchError('Failed to load Lore cluster graph: invalid payload');
        return;
      }
      hasLoreRef.current = true;
      setLore(parsed);
      setFetchError(null);
    } catch (error) {
      if (seq === loreSeqRef.current) {
        setFetchError(`Failed to load Lore cluster graph: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }, []);

  useEffect(() => {
    if (!snapshot.tasks.length) {
      if (expandedInitRef.current) {
        expandedInitRef.current = false;
        setExpandedUnits(new Set());
      }
      return;
    }
    if (expandedInitRef.current) return;
    expandedInitRef.current = true;
    setExpandedUnits(defaultExpandedUnits(snapshot));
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
    if (!hasLoreRef.current) void loadLoreForPrefix(lorePrefixRef.current);
    const events = new EventSource('/api/events');
    events.onopen = () => {
      if (!cancelled) setSseError(null);
    };
    events.onerror = () => {
      if (!cancelled) setSseError('Live updates disconnected; retrying...');
    };
    events.addEventListener('invalidation', () => {
      void refresh();
      if (!hasLoreRef.current) void loadLoreForPrefix(lorePrefixRef.current);
    });
    return () => {
      cancelled = true;
      events.close();
    };
  }, [live, loadLoreForPrefix]);

  const toggleStatus = (status: string) => {
    setStatusFilter(prev => toggleSetItem(prev, status));
  };

  const unitsDone = snapshot.units.filter(u => u.status === 'done').length;
  const tasksDone = snapshot.tasks.filter(t => t.status === 'done').length;
  const activeGuidanceCount = snapshot.guidance.filter(g => g.active).length;
  const expandableIds = useMemo(() => expandableUnitIds(snapshot), [snapshot]);
  const expandedCount = expandableIds.filter(id => expandedUnits.has(id)).length;
  const allUnitsCollapsed = expandableIds.length === 0 || expandedCount === 0;
  const allUnitsExpanded = expandableIds.length > 0 && expandedCount === expandableIds.length;
  const toggleUnitExpanded = useCallback((unitId: string) => {
    setExpandedUnits(prev => toggleSetItem(prev, unitId));
  }, []);
  const handleGraphSelect = useCallback((kind: 'unit' | 'task', id: string) => {
    setSelection({ kind, id });
  }, []);
  const handleDrillDown = useCallback((prefix: string) => {
    if (!live) return;
    void loadLoreForPrefix(prefix);
  }, [live, loadLoreForPrefix]);
  const bannerError = fetchError ?? sseError;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <strong>RAA</strong>
          <span>{snapshot.run?.name ?? 'Waiting for run'}</span>
          <span className={`live-dot ${snapshot.live.active ? 'on' : ''}`}>
            {snapshot.live.active ? (snapshot.live.phase ?? 'running') : (snapshot.run?.status ?? snapshot.availability)}
          </span>
        </div>
        <div className="metrics">
          <span>Units {unitsDone}/{snapshot.units.length}</span>
          <span>Tasks {tasksDone}/{snapshot.tasks.length}</span>
          <span>Guidance {activeGuidanceCount}</span>
          <span>Calls {snapshot.totals.calls}</span>
          <span>Tokens {snapshot.totals.inputTokens + snapshot.totals.outputTokens}</span>
          <span>${snapshot.totals.cost.toFixed(4)}</span>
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
              className={allUnitsCollapsed ? 'on' : ''}
              onClick={() => setExpandedUnits(new Set())}
            >
              Units
            </button>
            <button
              type="button"
              className={allUnitsExpanded ? 'on' : ''}
              onClick={() => setExpandedUnits(new Set(expandableIds))}
            >
              Tasks
            </button>
          </div>
        ) : null}

        {view === 'lore' ? (
          <div className="seg">
            <button type="button" className={loreMode === 'modules' ? 'on' : ''} onClick={() => setLoreMode('modules')}>Modules</button>
            <button type="button" className={loreMode === 'mapping' ? 'on' : ''} onClick={() => setLoreMode('mapping')}>Mapping</button>
          </div>
        ) : null}

        {view === 'graph' ? (
          <div className="filters">
            {statusOptions.map(st => (
              <button
                key={st}
                type="button"
                className={statusFilter.has(st) ? 'chip on' : 'chip'}
                onClick={() => toggleStatus(st)}
              >
                {st}
              </button>
            ))}
          </div>
        ) : null}

        {view !== 'timeline' ? (
          <input
            className="search"
            type="search"
            placeholder="Filter units, tasks, files..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        ) : null}
      </nav>

      <div className="workspace">
        <main className="main-pane">
          {view === 'graph' ? (
            <FlowGraph
              snapshot={snapshot}
              statusFilter={statusFilter}
              search={search}
              selected={selection && selection.kind !== 'attempt' ? selection : null}
              expandedUnits={expandedUnits}
              onToggleUnit={toggleUnitExpanded}
              onSelect={handleGraphSelect}
            />
          ) : null}
          {view === 'lore' ? (
            <LoreGraph
              lore={lore}
              snapshot={snapshot}
              mode={loreMode}
              search={search}
              canDrillDown={live}
              onDrillDown={handleDrillDown}
              onSelectUnit={id => setSelection({ kind: 'unit', id })}
            />
          ) : null}
          {view === 'timeline' ? (
            <TimelineView
              attempts={snapshot.attempts}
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
