import type { LineRange } from '../../contracts.ts';
import type { CommunityScopeCrumb, DashboardUnit } from '../model.ts';
import type { CoverageStatus } from './lore-model.ts';

export function formatCommunityStats(fileCount: number, totalLines: number, symbolCount: number): string {
  return `${fileCount} files · ${totalLines} lines · ${symbolCount} syms`;
}

export function formatLineRanges(ranges: readonly LineRange[]): string {
  return ranges.map(r => (r.start === r.end ? `${r.start}` : `${r.start}–${r.end}`)).join(', ');
}

export function LoreBreadcrumbs({
  scope,
  onDrillDown,
}: {
  readonly scope: readonly CommunityScopeCrumb[];
  readonly onDrillDown: (parentId: string | null) => void;
}) {
  return (
    <nav className="lore-breadcrumbs-inline" aria-label="Community hierarchy">
      {scope.length > 0 ? (
        <>
          <button type="button" className="chip" onClick={() => onDrillDown(null)}>Root</button>
          {scope.map((crumb, index) => (
            <span key={crumb.id} className="lore-crumb-item">
              <span className="lore-crumb-sep">/</span>
              {index === scope.length - 1 ? (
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
  );
}

export function CommunityFlags({
  hasEntryPoint,
  hasSplitFile,
  inCycle,
}: {
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly inCycle: boolean;
}) {
  return (
    <>
      {hasEntryPoint ? <span className="lore-micro-badge lore-badge-entry">ENTRY</span> : null}
      {hasSplitFile ? <span className="lore-micro-badge lore-badge-split">SPLIT</span> : null}
      {inCycle ? <span className="lore-micro-badge lore-badge-cycle">CYCLE</span> : null}
    </>
  );
}

export function CommunityUnitChips({
  unitIds,
  unitById,
  coverage,
  maxVisible,
  onSelectUnit,
}: {
  readonly unitIds: readonly string[];
  readonly unitById: ReadonlyMap<string, DashboardUnit>;
  readonly coverage: CoverageStatus;
  readonly maxVisible?: number;
  readonly onSelectUnit: (unitId: string) => void;
}) {
  if (unitIds.length === 0) {
    return (
      <span className={`lore-coverage-tag lore-coverage-${coverage}`}>
        {coverage === 'skipped' ? 'skipped' : 'unmapped'}
      </span>
    );
  }
  const shown = maxVisible === undefined ? unitIds : unitIds.slice(0, maxVisible);
  const extra = unitIds.length - shown.length;
  return (
    <>
      {shown.map(unitId => {
        const unit = unitById.get(unitId);
        const status = unit?.status ?? 'pending';
        return (
          <button
            key={unitId}
            type="button"
            className="lore-unit-chip"
            data-status={status}
            title={unit?.jitPending ? `${unitId} (JIT pending)` : `${unitId} (${status})`}
            onClick={event => {
              event.stopPropagation();
              onSelectUnit(unitId);
            }}
          >
            {unitId}
          </button>
        );
      })}
      {extra > 0 ? <span className="lore-unit-more">+{extra}</span> : null}
    </>
  );
}
