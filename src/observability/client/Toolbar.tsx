import { type Dispatch, type SetStateAction, useMemo } from 'react';
import type { DashboardSnapshot } from '../model.ts';
import { expandableContainerIds, hasVisibleFinalization } from './graph-model.ts';
import type { LoreViewMode } from './lore-model.ts';
import { StatusFilter } from './StatusFilter.tsx';

export type DashboardView = 'graph' | 'lore' | 'timeline' | 'ledger';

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

const viewLabels: Record<DashboardView, string> = {
  graph: 'Graph',
  lore: 'Index',
  timeline: 'Timeline',
  ledger: 'Ledger',
};

const searchPlaceholders: Record<DashboardView, string> = {
  graph: 'Search graph (highlights)',
  lore: 'Filter index',
  timeline: 'Filter timeline',
  ledger: 'Filter ledger',
};

const MAX_EXPAND_ALL_TASKS = 500;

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

export interface ToolbarProps {
  readonly snapshot: DashboardSnapshot;
  readonly view: DashboardView;
  readonly loreMode: LoreViewMode;
  readonly search: string;
  readonly statusFilter: ReadonlySet<string>;
  readonly expandedContainers: ReadonlySet<string>;
  readonly onViewChange: (view: DashboardView) => void;
  readonly onLoreModeChange: (mode: LoreViewMode) => void;
  readonly onSearchChange: (search: string) => void;
  readonly onStatusFilterChange: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly onSetExpandedContainers: (next: ReadonlySet<string>) => void;
}

export function Toolbar({
  snapshot,
  view,
  loreMode,
  search,
  statusFilter,
  expandedContainers,
  onViewChange,
  onLoreModeChange,
  onSearchChange,
  onStatusFilterChange,
  onSetExpandedContainers,
}: ToolbarProps) {
  const statusCounts = useMemo(() => countGraphStatuses(snapshot), [snapshot]);
  const expandableIds = useMemo(() => expandableContainerIds(snapshot), [snapshot]);
  const expandedCount = expandableIds.filter(id => expandedContainers.has(id)).length;
  const allExpanded = expandableIds.length > 0 && expandedCount === expandableIds.length;
  const collapseDetails = allExpanded || (expandedCount > 0 && snapshot.tasks.length > MAX_EXPAND_ALL_TASKS);
  const canToggleDetails = expandableIds.length > 0 && (expandedCount > 0 || snapshot.tasks.length <= MAX_EXPAND_ALL_TASKS);
  const hasActiveFilters = statusFilter.size > 0 || search.trim().length > 0;

  return (
    <nav className="toolbar">
      <div className="seg">
        {(['graph', 'lore', 'timeline', 'ledger'] as const).map(item => (
          <button key={item} type="button" className={view === item ? 'on' : ''} onClick={() => onViewChange(item)}>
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
          onClick={() => onSetExpandedContainers(collapseDetails ? new Set() : new Set(expandableIds))}
        >
          <span className="view-toggle-label">Details</span>
          <span className="view-toggle-track" aria-hidden="true">
            <span className="view-toggle-thumb" />
          </span>
        </button>
      ) : null}

      {view === 'lore' ? (
        <div className="seg">
          <button type="button" className={loreMode === 'architecture' ? 'on' : ''} onClick={() => onLoreModeChange('architecture')}>
            Architecture
          </button>
          <button type="button" className={loreMode === 'coverage' ? 'on' : ''} onClick={() => onLoreModeChange('coverage')}>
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
            onToggle={status => {
              onStatusFilterChange(prev => {
                const next = new Set(prev);
                if (next.has(status)) next.delete(status);
                else next.add(status);
                return next;
              });
            }}
            onClear={() => onStatusFilterChange(new Set())}
          />
          {hasActiveFilters ? (
            <button
              type="button"
              className="chip chip-reset"
              onClick={() => {
                onStatusFilterChange(new Set());
                onSearchChange('');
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
        onChange={e => onSearchChange(e.target.value)}
      />
    </nav>
  );
}
