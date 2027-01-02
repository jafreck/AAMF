import { useEffect, useMemo, useState } from 'react';
import type { DashboardSnapshot } from '../model.ts';
import {
  attemptDurationMs,
  formatAttemptHighlights,
  formatAttemptKind,
  formatAttemptTarget,
  formatCost,
  formatDuration,
  shortCommit,
} from './format.ts';
import { normalizeSearchQuery } from './graph-model.ts';

export interface LedgerProps {
  readonly snapshot: DashboardSnapshot;
  readonly search: string;
  readonly nowMs?: number;
  readonly selectedAttemptId: number | null;
  readonly canToggleGuidance?: boolean;
  readonly onSelectAttempt: (id: number) => void;
  readonly onToggleGuidance?: (id: number, active: boolean) => Promise<void>;
}

type LedgerTab = 'attempts' | 'events' | 'guidance';

const LEDGER_PAGE_SIZE = 200;

function Pager({
  page,
  total,
  pageSize,
  onPage,
}: {
  readonly page: number;
  readonly total: number;
  readonly pageSize: number;
  readonly onPage: (next: number) => void;
}) {
  if (total <= pageSize) return null;
  const pageCount = Math.ceil(total / pageSize);
  const start = page * pageSize + 1;
  const end = Math.min(total, (page + 1) * pageSize);
  return (
    <div className="pager tabular-nums">
      <span>Showing {start}-{end} of {total}</span>
      <div className="pager-actions">
        <button type="button" className="inspector-action" disabled={page <= 0} onClick={() => onPage(page - 1)}>
          Prev
        </button>
        <span>Page {page + 1} / {pageCount}</span>
        <button type="button" className="inspector-action" disabled={page + 1 >= pageCount} onClick={() => onPage(page + 1)}>
          Next
        </button>
      </div>
    </div>
  );
}

export function Ledger({
  snapshot,
  search,
  nowMs,
  selectedAttemptId,
  canToggleGuidance,
  onSelectAttempt,
  onToggleGuidance,
}: LedgerProps) {
  const [tab, setTab] = useState<LedgerTab>('attempts');
  const [page, setPage] = useState(0);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const query = normalizeSearchQuery(search);

  useEffect(() => {
    setPage(0);
  }, [tab, query]);

  const attempts = useMemo(
    () => (query
      ? snapshot.attempts.filter(a => {
          const target = formatAttemptTarget(a).toLowerCase();
          const checkNames = a.checks.map(c => c.name).join(' ').toLowerCase();
          return a.kind.toLowerCase().includes(query)
            || formatAttemptKind(a.kind).toLowerCase().includes(query)
            || target.includes(query)
            || checkNames.includes(query)
            || (a.summary ?? '').toLowerCase().includes(query);
        })
      : snapshot.attempts),
    [snapshot.attempts, query],
  );

  const events = useMemo(
    () => (query
      ? snapshot.events.filter(e =>
          e.kind.toLowerCase().includes(query)
          || (e.target ?? '').toLowerCase().includes(query)
          || (e.archiveRef ?? '').toLowerCase().includes(query),
        )
      : snapshot.events),
    [snapshot.events, query],
  );

  const guidance = useMemo(
    () => (query
      ? snapshot.guidance.filter(g =>
          g.body.toLowerCase().includes(query) || (g.targetId ?? 'global').toLowerCase().includes(query),
        )
      : snapshot.guidance),
    [snapshot.guidance, query],
  );

  const activeGuidanceCount = useMemo(() => guidance.filter(g => g.active).length, [guidance]);

  const activeTotal = tab === 'attempts' ? attempts.length : tab === 'events' ? events.length : guidance.length;
  const maxPage = Math.max(0, Math.ceil(activeTotal / LEDGER_PAGE_SIZE) - 1);
  const safePage = Math.min(page, maxPage);
  const pageStart = safePage * LEDGER_PAGE_SIZE;
  const pageEnd = pageStart + LEDGER_PAGE_SIZE;

  const visibleAttempts = useMemo(
    () => (tab === 'attempts' ? attempts.slice(pageStart, pageEnd) : []),
    [tab, attempts, pageStart, pageEnd],
  );
  const visibleEvents = useMemo(
    () => (tab === 'events' ? events.slice(pageStart, pageEnd) : []),
    [tab, events, pageStart, pageEnd],
  );
  const visibleGuidance = useMemo(
    () => (tab === 'guidance' ? guidance.slice(pageStart, pageEnd) : []),
    [tab, guidance, pageStart, pageEnd],
  );

  return (
    <div className="ledger-pane">
      <div className="ledger-tabs">
        <button type="button" className={tab === 'attempts' ? 'on' : ''} onClick={() => setTab('attempts')}>
          Attempts ({attempts.length})
        </button>
        <button type="button" className={tab === 'events' ? 'on' : ''} onClick={() => setTab('events')}>
          Events &amp; Undo History ({events.length})
        </button>
        <button type="button" className={tab === 'guidance' ? 'on' : ''} onClick={() => setTab('guidance')}>
          Guidance ({activeGuidanceCount}/{guidance.length})
        </button>
      </div>

      <Pager page={safePage} total={activeTotal} pageSize={LEDGER_PAGE_SIZE} onPage={setPage} />

      {tab === 'attempts' ? (
        <table className="ledger-table tabular-nums">
          <thead>
            <tr>
              <th>#</th>
              <th>Kind</th>
              <th>Target</th>
              <th>Status</th>
              <th>Model</th>
              <th>Duration</th>
              <th>Cost</th>
              <th>Commit</th>
              <th>Summary</th>
            </tr>
          </thead>
          <tbody>
            {visibleAttempts.map(a => {
              const highlights = formatAttemptHighlights(a);
              return (
                <tr
                  key={a.id}
                  className={`clickable${selectedAttemptId === a.id ? ' selected' : ''}`}
                  onClick={() => onSelectAttempt(a.id)}
                >
                  <td>{a.id}</td>
                  <td>{formatAttemptKind(a.kind)}</td>
                  <td>{formatAttemptTarget(a)}</td>
                  <td><span className="pill" data-status={a.status}>{a.status}</span></td>
                  <td>{a.model ?? '-'}</td>
                  <td>{formatDuration(attemptDurationMs(a, nowMs))}</td>
                  <td>{formatCost(a.cost)}</td>
                  <td><code>{shortCommit(a.resultCommit)}</code></td>
                  <td className="truncate">
                    {highlights.length ? (
                      <span className="pill-row">
                        {highlights.map((tag, idx) => (
                          <span key={`${tag.label}-${idx}`} className="pill" data-status={tag.status}>
                            {tag.label}
                          </span>
                        ))}
                      </span>
                    ) : null}
                    {a.summary ?? a.diagnostics ?? ''}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}

      {tab === 'events' ? (
        <table className="ledger-table tabular-nums">
          <thead>
            <tr>
              <th>#</th>
              <th>Kind</th>
              <th>Target</th>
              <th>From</th>
              <th>To</th>
              <th>Archive Ref</th>
            </tr>
          </thead>
          <tbody>
            {visibleEvents.map(e => (
              <tr key={e.id}>
                <td>{e.id}</td>
                <td><span className="pill">{e.kind}</span></td>
                <td>{e.target ?? '-'}</td>
                <td><code>{shortCommit(e.fromCommit)}</code></td>
                <td><code>{shortCommit(e.toCommit)}</code></td>
                <td><code>{e.archiveRef ?? '-'}</code></td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {tab === 'guidance' ? (
        <table className="ledger-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Scope</th>
              <th>Target</th>
              <th>Origin</th>
              <th>Status</th>
              <th>Guidance</th>
              {canToggleGuidance && onToggleGuidance ? <th>Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {visibleGuidance.map(g => (
              <tr key={g.id}>
                <td>{g.id}</td>
                <td>{g.scope}</td>
                <td>{g.targetId ?? 'global'}</td>
                <td>{g.origin}</td>
                <td>
                  <span className="pill" data-status={g.active ? 'done' : 'paused'}>
                    {g.active ? 'active' : 'disabled'}
                  </span>
                </td>
                <td>{g.body}</td>
                {canToggleGuidance && onToggleGuidance ? (
                  <td>
                    <button
                      type="button"
                      className="inspector-action"
                      disabled={togglingId === g.id}
                      onClick={() => {
                        setTogglingId(g.id);
                        void onToggleGuidance(g.id, !g.active).finally(() => {
                          setTogglingId(prev => (prev === g.id ? null : prev));
                        });
                      }}
                    >
                      {g.active ? 'Disable' : 'Enable'}
                    </button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
