import { useMemo, useState } from 'react';
import type { DashboardLoreGraph } from '../../contracts.ts';
import type { DashboardSnapshot, DashboardUnit } from '../model.ts';
import { buildCoverageModel, type CoverageFilter } from './lore-model.ts';

export interface LoreCoverageViewProps {
  readonly lore: DashboardLoreGraph | null;
  readonly snapshot: DashboardSnapshot;
  readonly search: string;
  readonly selectedCommunityId: string | null;
  readonly selectedUnitId: string | null;
  readonly onSelectCommunity: (communityId: string) => void;
  readonly onSelectUnit: (unitId: string) => void;
  readonly onDrillDown: (parentId: string | null) => void;
}

export function LoreCoverageView({
  lore,
  snapshot,
  search,
  selectedCommunityId,
  selectedUnitId,
  onSelectCommunity,
  onSelectUnit,
  onDrillDown,
}: LoreCoverageViewProps) {
  const [filter, setFilter] = useState<CoverageFilter>('all');
  const unitById = useMemo(() => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])), [snapshot.units]);
  const model = useMemo(
    () => buildCoverageModel(lore, snapshot, filter, search),
    [lore, snapshot, filter, search],
  );

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;

  const filterOptions: readonly { readonly id: CoverageFilter; readonly label: string; readonly count: number }[] = [
    { id: 'all', label: 'All', count: model.summary.total },
    { id: 'split', label: 'Split', count: model.summary.split },
    { id: 'skipped', label: 'Skipped', count: model.summary.skipped },
    { id: 'unmapped', label: 'Unmapped', count: model.summary.unmapped },
  ];

  return (
    <div className="lore-pane">
      <div className="lore-header-bar">
        <nav className="lore-breadcrumbs-inline" aria-label="Community hierarchy">
          {lore.scope.length > 0 ? (
            <>
              <button type="button" className="chip" onClick={() => onDrillDown(null)}>Root</button>
              {lore.scope.map((crumb, index) => (
                <span key={crumb.id} className="lore-crumb-item">
                  <span className="lore-crumb-sep">/</span>
                  {index === lore.scope.length - 1 ? (
                    <strong>{crumb.label}</strong>
                  ) : (
                    <button type="button" className="chip" onClick={() => onDrillDown(crumb.id)}>{crumb.label}</button>
                  )}
                </span>
              ))}
            </>
          ) : (
            <span className="lore-scope-root">Root scope</span>
          )}
        </nav>
        <div className="coverage-toolbar-right tabular-nums">
          <span className="coverage-summary-text">
            {model.summary.mapped}/{model.summary.total} mapped
          </span>
          <div className="coverage-filter-chips" role="group" aria-label="Coverage filter">
            {filterOptions.map(opt => (
              <button
                key={opt.id}
                type="button"
                className={`chip${filter === opt.id ? ' on' : ''}`}
                onClick={() => setFilter(opt.id)}
              >
                {opt.label} ({opt.count})
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="coverage-split">
        <section className="coverage-col" aria-label="Source communities">
          <header className="coverage-col-head tabular-nums">
            <strong>Source Communities ({model.communities.length})</strong>
            <span>{lore.totals.files} files · {lore.totals.lines} lines</span>
          </header>
          <div className="coverage-list">
            {model.communities.length === 0 ? (
              <div className="coverage-empty">No communities match the current filter.</div>
            ) : (
              model.communities.map(row => {
                const isSelected = selectedCommunityId === row.communityId;
                const isHighlighted = !isSelected && selectedUnitId !== null && row.unitIds.includes(selectedUnitId);
                const rowClasses = [
                  'coverage-row',
                  isSelected ? 'selected' : '',
                  isHighlighted ? 'highlighted' : '',
                ].filter(Boolean).join(' ');
                return (
                  <div
                    key={row.communityId}
                    className={rowClasses}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectCommunity(row.communityId)}
                    onDoubleClick={() => {
                      if (row.canDrillDown) onDrillDown(row.communityId);
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelectCommunity(row.communityId);
                      }
                    }}
                  >
                    <div className="coverage-row-main">
                      <div className="coverage-row-top">
                        {row.canDrillDown ? (
                          <button
                            type="button"
                            className="lore-drill-btn"
                            title="Drill into child communities"
                            aria-label={`Drill into ${row.displayLabel}`}
                            onClick={event => {
                              event.stopPropagation();
                              onDrillDown(row.communityId);
                            }}
                          >
                            ▸
                          </button>
                        ) : (
                          <span className="coverage-row-spacer" aria-hidden="true">·</span>
                        )}
                        <strong className="coverage-row-title" title={row.displayLabel}>{row.displayLabel}</strong>
                        <div className="coverage-row-badges">
                          {row.hasEntryPoint ? <span className="lore-micro-badge lore-badge-entry">ENTRY</span> : null}
                          {row.hasSplitFile ? <span className="lore-micro-badge lore-badge-split">SPLIT</span> : null}
                          {row.inCycle ? <span className="lore-micro-badge lore-badge-cycle">CYCLE</span> : null}
                        </div>
                      </div>
                      <div className="coverage-row-meta tabular-nums">
                        <span>{row.fileCount} files · {row.totalLines} lines · {row.symbolCount} syms</span>
                        <div className="coverage-row-units">
                          {row.unitIds.length > 0 ? (
                            row.unitIds.map(unitId => {
                              const unit = unitById.get(unitId);
                              return (
                                <button
                                  key={unitId}
                                  type="button"
                                  className="lore-unit-chip"
                                  data-status={unit?.status ?? 'pending'}
                                  onClick={event => {
                                    event.stopPropagation();
                                    onSelectUnit(unitId);
                                  }}
                                >
                                  {unitId}
                                </button>
                              );
                            })
                          ) : (
                            <span className={`lore-coverage-tag lore-coverage-${row.coverage}`}>
                              {row.coverage === 'skipped' ? 'skipped' : 'unmapped'}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section className="coverage-col" aria-label="Target units">
          <header className="coverage-col-head tabular-nums">
            <strong>Target Units ({model.units.length})</strong>
            <span>Select a unit to highlight its communities</span>
          </header>
          <div className="coverage-list">
            {model.units.length === 0 ? (
              <div className="coverage-empty">No target units planned yet.</div>
            ) : (
              model.units.map(row => {
                const { unit } = row;
                const isSelected = selectedUnitId === unit.id;
                const isHighlighted = !isSelected && selectedCommunityId !== null && row.communityIds.includes(selectedCommunityId);
                const isOutOfScope = lore.scope.length > 0 && row.communityIds.length === 0 && !isSelected && !isHighlighted;
                const rowClasses = [
                  'coverage-row',
                  isSelected ? 'selected' : '',
                  isHighlighted ? 'highlighted' : '',
                  isOutOfScope ? 'out-of-scope' : '',
                ].filter(Boolean).join(' ');
                const statusLabel = unit.jitPending ? 'JIT pending' : unit.status;
                return (
                  <div
                    key={unit.id}
                    className={rowClasses}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectUnit(unit.id)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelectUnit(unit.id);
                      }
                    }}
                  >
                    <div className="coverage-row-main">
                      <div className="coverage-row-top">
                        <strong className="coverage-row-title">{unit.id}</strong>
                        <div className="coverage-row-badges">
                          <span className="pill" data-status={unit.status}>{statusLabel}</span>
                        </div>
                      </div>
                      <div className="coverage-row-meta tabular-nums">
                        <code className="coverage-unit-root">{unit.root}</code>
                        <span>
                          {unit.sources ? `${unit.sources.length}f` : `${unit.taskDone}/${unit.taskTotal} tasks`}
                          {unit.sourceLines !== undefined ? ` · ${unit.sourceLines}L` : ''}
                          {' · '}
                          {row.communityIds.length > 0
                            ? `${row.communityIds.length} ${row.communityIds.length === 1 ? 'cluster' : 'clusters'}`
                            : '0 in scope'}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
