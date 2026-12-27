import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { FlowGraph, type GraphSelection } from './FlowGraph.tsx';
import { formatOracleStatus } from './format.ts';
import {
  defaultExpandedContainers,
  expandableContainerIds,
  FINALIZATION_NODE_ID,
  SETUP_NODE_ID,
} from './graph-model.ts';
import { Inspector, type Selection } from './Inspector.tsx';
import { Ledger } from './Ledger.tsx';
import { LoreGraph, type LoreViewMode } from './LoreGraph.tsx';
import { TimelineView } from './TimelineView.tsx';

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
    && (value.live.check === undefined || value.live.check === null || typeof value.live.check === 'string')
    && isRecord(value.setup)
    && Array.isArray(value.setup.steps)
    && isRecord(value.finalization)
    && Array.isArray(value.finalization.steps)
    && isRecord(value.attemptScopes)
    && Array.isArray(value.units)
    && Array.isArray(value.tasks)
    && Array.isArray(value.guidance)
    && Array.isArray(value.attempts)
    && Array.isArray(value.checkpoints)
    && Array.isArray(value.events)
    && isRecord(value.totals);
}

export function isSourceOverview(value: unknown): value is SourceOverview {
  return isRecord(value)
    && isRecord(value.files)
    && Array.isArray(value.entryPoints)
    && isRecord(value.declarations)
    && Array.isArray(value.modules)
    && Array.isArray(value.cycles)
    && Array.isArray(value.seams)
    && Array.isArray(value.unresolved);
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
  const [expandedContainers, setExpandedContainers] = useState<ReadonlySet<string>>(
    () => defaultExpandedContainers(initialRun),
  );
  const expandedInitRef = useRef(initialRun.tasks.length > 0);
  const setupWasActiveRef = useRef(initialRun.setup.status !== 'done');
  const finAutoExpandedRef = useRef(initialRun.finalization.status !== 'pending');

  useEffect(() => {
    if (!snapshot.tasks.length) {
      if (expandedInitRef.current) {
        expandedInitRef.current = false;
        setExpandedContainers(defaultExpandedContainers(snapshot));
      }
      return;
    }
    if (expandedInitRef.current) return;
    expandedInitRef.current = true;
    setExpandedContainers(defaultExpandedContainers(snapshot));
  }, [snapshot]);

  useEffect(() => {
    if (snapshot.setup.status !== 'done') {
      setupWasActiveRef.current = true;
      return;
    }
    if (setupWasActiveRef.current && snapshot.units.length > 0) {
      setupWasActiveRef.current = false;
      setExpandedContainers(prev => {
        if (!prev.has(SETUP_NODE_ID)) return prev;
        const next = new Set(prev);
        next.delete(SETUP_NODE_ID);
        return next;
      });
    }
  }, [snapshot.setup.status, snapshot.units.length]);

  useEffect(() => {
    if (snapshot.finalization.status === 'pending') {
      finAutoExpandedRef.current = false;
      return;
    }
    if (!finAutoExpandedRef.current) {
      finAutoExpandedRef.current = true;
      setExpandedContainers(prev => {
        if (prev.has(FINALIZATION_NODE_ID)) return prev;
        const next = new Set(prev);
        next.add(FINALIZATION_NODE_ID);
        return next;
      });
    }
  }, [snapshot.finalization.status]);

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
  const expandableIds = useMemo(() => expandableContainerIds(snapshot), [snapshot]);
  const expandedCount = expandableIds.filter(id => expandedContainers.has(id)).length;
  const allCollapsed = expandableIds.length === 0 || expandedCount === 0;
  const allExpanded = expandableIds.length > 0 && expandedCount === expandableIds.length;
  const toggleContainerExpanded = useCallback((containerId: string) => {
    setExpandedContainers(prev => toggleSetItem(prev, containerId));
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
          <span>{snapshot.run?.name ?? 'Waiting for run'}</span>
          <span className={`live-dot ${snapshot.live.active ? 'on' : ''}`}>
            {snapshot.live.active ? (snapshot.live.phase ?? 'running') : (snapshot.run?.status ?? snapshot.availability)}
          </span>
        </div>
        <div className="metrics">
          <span>Units {unitsDone}/{snapshot.units.length}</span>
          <span>Tasks {tasksDone}/{snapshot.tasks.length}</span>
          <span>
            Final{' '}
            <button type="button" className="link-btn" onClick={() => setSelection({ kind: 'finalization' })}>
              <span className={`pill pill-${snapshot.finalization.status}`}>{snapshot.finalization.status}</span>
            </button>
          </span>
          {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
            <span>
              <button type="button" className="link-btn" onClick={() => setSelection({ kind: 'finalization' })}>
                <span className={`pill pill-${snapshot.finalization.oracleStatus}`}>
                  ◆ oracle {formatOracleStatus(snapshot.finalization.oracleStatus)}
                </span>
              </button>
            </span>
          ) : null}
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
              className={allCollapsed ? 'on' : ''}
              onClick={() => setExpandedContainers(new Set())}
            >
              Overview
            </button>
            <button
              type="button"
              className={allExpanded ? 'on' : ''}
              onClick={() => setExpandedContainers(new Set(expandableIds))}
            >
              Detailed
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
            placeholder="Filter stages, units, tasks, oracle..."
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
              expandedContainers={expandedContainers}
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
              attemptScopes={snapshot.attemptScopes}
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
