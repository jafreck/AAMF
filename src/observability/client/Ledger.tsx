import { useState } from 'react';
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
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const query = normalizeSearchQuery(search);

  const attempts = snapshot.attempts.filter(a => {
    if (!query) return true;
    const target = formatAttemptTarget(a).toLowerCase();
    const checkNames = a.checks.map(c => c.name).join(' ').toLowerCase();
    return a.kind.toLowerCase().includes(query)
      || formatAttemptKind(a.kind).toLowerCase().includes(query)
      || target.includes(query)
      || checkNames.includes(query)
      || (a.summary ?? '').toLowerCase().includes(query);
  });

  const events = snapshot.events.filter(e =>
    !query
    || e.kind.toLowerCase().includes(query)
    || (e.target ?? '').toLowerCase().includes(query)
    || (e.archiveRef ?? '').toLowerCase().includes(query),
  );

  const guidance = snapshot.guidance.filter(g =>
    !query || g.body.toLowerCase().includes(query) || (g.targetId ?? 'global').toLowerCase().includes(query),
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
          Guidance ({guidance.filter(g => g.active).length}/{guidance.length})
        </button>
      </div>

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
            {attempts.map(a => {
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
            {events.map(e => (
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
            {guidance.map(g => (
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
