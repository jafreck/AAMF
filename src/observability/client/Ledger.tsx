import { useState } from 'react';
import type { DashboardSnapshot } from '../model.ts';
import { formatAttemptKind, formatAttemptTarget, formatDuration } from './format.ts';

export interface LedgerProps {
  readonly snapshot: DashboardSnapshot;
  readonly search: string;
  readonly selectedAttemptId: number | null;
  readonly onSelectAttempt: (id: number) => void;
}

type LedgerTab = 'attempts' | 'events' | 'guidance';

export function Ledger({ snapshot, search, selectedAttemptId, onSelectAttempt }: LedgerProps) {
  const [tab, setTab] = useState<LedgerTab>('attempts');
  const query = search.trim().toLowerCase();

  const attempts = snapshot.attempts.filter(a =>
    !query
    || a.kind.toLowerCase().includes(query)
    || formatAttemptKind(a.kind).toLowerCase().includes(query)
    || formatAttemptTarget(a).toLowerCase().includes(query)
    || (a.summary ?? '').toLowerCase().includes(query),
  );

  const events = snapshot.events.filter(e =>
    !query || e.kind.includes(query) || (e.target ?? '').toLowerCase().includes(query),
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
        <table className="ledger-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Kind</th>
              <th>Target</th>
              <th>Status</th>
              <th>Model</th>
              <th>Duration</th>
              <th>Commit</th>
              <th>Summary</th>
            </tr>
          </thead>
          <tbody>
            {attempts.map(a => (
              <tr
                key={a.id}
                className={selectedAttemptId === a.id ? 'selected' : ''}
                onClick={() => onSelectAttempt(a.id)}
              >
                <td>{a.id}</td>
                <td>{formatAttemptKind(a.kind)}</td>
                <td>{formatAttemptTarget(a)}</td>
                <td><span className={`pill pill-${a.status}`}>{a.status}</span></td>
                <td>{a.model ?? '-'}</td>
                <td>{formatDuration(a.durationMs)}</td>
                <td><code>{a.resultCommit ? a.resultCommit.slice(0, 8) : '-'}</code></td>
                <td className="truncate">{a.summary ?? a.diagnostics ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {tab === 'events' ? (
        <table className="ledger-table">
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
                <td><code>{e.fromCommit ? e.fromCommit.slice(0, 8) : '-'}</code></td>
                <td><code>{e.toCommit ? e.toCommit.slice(0, 8) : '-'}</code></td>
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
            </tr>
          </thead>
          <tbody>
            {guidance.map(g => (
              <tr key={g.id}>
                <td>{g.id}</td>
                <td>{g.scope}</td>
                <td>{g.targetId ?? 'global'}</td>
                <td>{g.origin}</td>
                <td><span className={`pill ${g.active ? 'pill-passed' : 'pill-paused'}`}>{g.active ? 'active' : 'disabled'}</span></td>
                <td>{g.body}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
