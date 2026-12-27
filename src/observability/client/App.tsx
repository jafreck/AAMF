import { useEffect, useRef, useState } from 'react';
import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { FlowGraph } from './FlowGraph.tsx';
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

const statusOptions = ['running', 'verifying', 'reviewing', 'done', 'paused', 'failed', 'pending'] as const;
const ACTIVE_UNIT_STATES = new Set(['running', 'verifying', 'reviewing', 'paused', 'failed']);
const AUTO_EXPAND_TASK_LIMIT = 20;

export function App({ initialRun, initialLore, live }: AppProps) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(initialRun);
  const [lore, setLore] = useState<SourceOverview | null>(initialLore);
  const hasLore = useRef(Boolean(initialLore));
  hasLore.current = Boolean(lore);
  const [connected, setConnected] = useState(false);
  const [view, setView] = useState<View>('graph');
  const [loreMode, setLoreMode] = useState<LoreViewMode>('modules');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<ReadonlySet<string>>(new Set());
  const [selection, setSelection] = useState<Selection>(null);
  const [expandedUnits, setExpandedUnits] = useState<ReadonlySet<string>>(new Set());
  const expandedInitRef = useRef(false);

  useEffect(() => {
    if (expandedInitRef.current || !snapshot.units.length) return;
    expandedInitRef.current = true;
    const expandAll = snapshot.tasks.length <= AUTO_EXPAND_TASK_LIMIT;
    const initial = new Set<string>();
    for (const unit of snapshot.units) {
      if (unit.taskTotal > 0 && (expandAll || ACTIVE_UNIT_STATES.has(unit.status))) {
        initial.add(unit.id);
      }
    }
    setExpandedUnits(initial);
  }, [snapshot.units, snapshot.tasks.length]);

  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const res = await fetch('/api/snapshot');
        if (!res.ok || cancelled) return;
        const next = await res.json() as DashboardSnapshot;
        if (!cancelled) setSnapshot(next);
      } catch {
        return;
      }
    };
    const loadLore = async () => {
      try {
        const res = await fetch('/api/lore');
        if (!res.ok || cancelled) return;
        const data = await res.json() as SourceOverview | null;
        if (!cancelled && data) setLore(data);
      } catch {
        return;
      }
    };
    if (!hasLore.current) void loadLore();
    const events = new EventSource('/api/events');
    events.onopen = () => { if (!cancelled) setConnected(true); };
    events.onerror = () => { if (!cancelled) setConnected(false); };
    events.addEventListener('invalidation', () => {
      void refresh();
      if (!hasLore.current) void loadLore();
    });
    return () => {
      cancelled = true;
      events.close();
    };
  }, [live]);

  const toggleStatus = (status: string) => {
    setStatusFilter(prev => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  };

  const unitsDone = snapshot.units.filter(u => u.status === 'done').length;
  const tasksDone = snapshot.tasks.filter(t => t.status === 'done').length;
  const activeGuidanceCount = snapshot.guidance.filter(g => g.active).length;
  const expandableUnitIds = snapshot.units.filter(u => u.taskTotal > 0).map(u => u.id);
  const expandedCount = expandableUnitIds.filter(id => expandedUnits.has(id)).length;
  const allUnitsCollapsed = expandableUnitIds.length > 0 && expandedCount === 0;
  const allUnitsExpanded = expandableUnitIds.length > 0 && expandedCount === expandableUnitIds.length;
  const toggleUnitExpanded = (unitId: string) => {
    setExpandedUnits(prev => {
      const next = new Set(prev);
      if (next.has(unitId)) next.delete(unitId);
      else next.add(unitId);
      return next;
    });
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <strong>AAMF</strong>
          <span>{snapshot.run?.name ?? 'Waiting for run'}</span>
          <span className={`live-dot ${live && connected ? 'on' : ''}`}>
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
              onClick={() => setExpandedUnits(new Set(expandableUnitIds))}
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

        <input
          className="search"
          type="search"
          placeholder="Filter units, tasks, files..."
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
              selectedId={selection && selection.kind !== 'attempt' ? selection.id : null}
              expandedUnits={expandedUnits}
              onToggleUnit={toggleUnitExpanded}
              onSelect={(kind, id) => setSelection({ kind, id })}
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
