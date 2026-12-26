import { useMemo, useRef, useState } from 'react';
import type { Snapshot } from '../projection.ts';

type Rows = readonly Record<string, unknown>[];
interface TableDef { title: string; rows: Rows; details?: (row: Record<string, unknown>) => unknown }

const pageSize = 200;
const flags = new Set(['applicable', 'passed', 'skipped', 'hasError', 'hasBaseline', 'witnessed', 'atHead']);

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.join(', ') || '—';
  if (typeof value === 'object' && 'total' in value && 'samples' in value && typeof value.samples === 'number') {
    return `${formatValue(value.total)} (${value.samples})`;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

const cellText = (key: string, value: unknown) => flags.has(key) ? (value ? 'yes' : 'no') : formatValue(value);
const isBad = (key: string, value: unknown) => (key === 'passed' && !value) || (key === 'hasError' && Boolean(value)) || value === 'failed';

function asRows(rows: readonly object[]): Rows {
  return rows.map(row => ({ ...row }));
}

function buildTables(run: Snapshot): Record<string, TableDef[]> {
  return {
    Activity: [
      { title: 'Sessions', rows: asRows(run.sessions), details: s => ({ session: s, attempts: run.attempts.filter(a => a.session === s.id), usage: run.bySession.find(u => u.key === s.id) }) },
      { title: 'Attempts', rows: asRows(run.attempts), details: a => ({ attempt: a,
        work: run.work.find(x => x.id === a.work),
        dependencies: run.dependencies.filter(d => d.work === a.work),
        assignments: run.assignments.filter(x => x.attempt === a.id),
        invocations: run.invocations.filter(x => x.attempt === a.id),
        verifications: run.verifications.filter(v => v.attempt === a.id),
        gates: run.gates.filter(g => g.attempt === a.id),
        findings: run.findings.filter(f => f.attempt === a.id),
        decision: run.decisions.find(d => d.attempt === a.id) }) },
      { title: 'Assignments', rows: asRows(run.assignments) },
      { title: 'Work', rows: asRows(run.work) },
    ],
    Usage: [
      { title: 'All sessions', rows: asRows([run.usage]) },
      { title: 'Usage coverage', rows: asRows([{ ...run.coverage, simulatedCalls: run.simulatedCalls, unknownCostCount: run.unknownCostInvocations.length }]) },
      { title: 'Invocations with unknown cost', rows: asRows(run.unknownCostInvocations) },
      { title: 'By routed model', rows: asRows(run.byModel) },
      { title: 'By observed model', rows: asRows(run.byObservedModel) },
      { title: 'By role', rows: asRows(run.byRole) },
      { title: 'By session', rows: asRows(run.bySession) },
      { title: 'Invocations', rows: asRows(run.invocations) },
    ],
    Assurance: [
      { title: 'Current obligations', rows: asRows(run.assurance) },
      { title: 'Assurance settlements', rows: asRows(run.settlements) },
      { title: 'Verification trees · subject vs actual', rows: asRows(run.verifications) },
      { title: 'Gates', rows: asRows(run.gates) },
      { title: 'Witnesses', rows: asRows(run.witnesses) },
      { title: 'All obligations', rows: asRows(run.obligations) },
    ],
    Convergence: [
      { title: 'Oracle and verification attempts', rows: asRows(run.convergence) },
      { title: 'Findings', rows: asRows(run.findings) },
      { title: 'Finding disposition', rows: asRows(run.repairs) },
      { title: 'Repair packages', rows: asRows(run.packages) },
      { title: 'Independent confirmations', rows: asRows(run.confirmations) },
      { title: 'Boundaries', rows: asRows(run.boundaries) },
      { title: 'Invalidations', rows: asRows(run.invalidations) },
      { title: 'Retained units', rows: asRows(run.retained) },
      { title: 'Retained tasks', rows: asRows(run.retainedTasks) },
    ],
    History: [
      { title: 'Exports', rows: asRows(run.exports) },
      { title: 'Decisions', rows: asRows(run.decisions) },
      { title: 'Stream effects', rows: asRows(run.effects) },
      { title: 'Boundary members', rows: asRows(run.members) },
      { title: 'Plans', rows: asRows(run.plans) },
      { title: 'Sources', rows: asRows(run.sources) },
      { title: 'Objects', rows: asRows(run.objects) },
      { title: 'Stream tips', rows: asRows(run.tips) },
      { title: 'Versioned dependencies', rows: asRows(run.dependencies) },
      { title: 'Composition inputs', rows: asRows(run.compositions) },
    ],
  };
}

export function Ledger({ run, hidden }: { run: Snapshot; hidden: boolean }) {
  const [tab, setTab] = useState('Activity');
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [modal, setModal] = useState<{ title: string; content: string } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const sets = useMemo(() => buildTables(run), [run]);
  const lowered = query.toLowerCase();

  function openRecord(title: string, value: unknown) {
    setModal({ title: `${title} · revision ${run.revision}`, content: JSON.stringify(value, null, 2) });
    dialogRef.current?.showModal();
  }

  return (
    <div className="ledger" hidden={hidden}>
      <div className="ledger-bar">
        <nav className="ledger-tabs">
          {Object.keys(sets).map(key => (
            <button
              key={key}
              className={key === tab ? 'on' : undefined}
              aria-pressed={key === tab}
              onClick={() => {
                setTab(key);
                setQuery('');
                setShown(new Map());
              }}
            >
              {key}
            </button>
          ))}
        </nav>
        <input
          type="search"
          className="ledger-search"
          placeholder="Filter tables in this tab"
          aria-label="Filter tables"
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setShown(new Map());
          }}
        />
      </div>
      <p className="muted ledger-note">
        Times in Unix milliseconds · — not recorded · View opens the complete record at this revision. Free-form text is not part of this snapshot.
      </p>
      <div className="ledger-panel">
        {(sets[tab] ?? []).map(table => {
          const filtered = lowered ? table.rows.filter(row => JSON.stringify(row).toLowerCase().includes(lowered)) : table.rows;
          const limit = shown.get(table.title) ?? pageSize;
          const columns = filtered.length ? Object.keys(filtered[0]) : [];
          const heading = `${table.title} · ${filtered.length}${filtered.length === table.rows.length ? '' : ` of ${table.rows.length}`}`;
          return (
            <section key={table.title} className="lt">
              <h3>{heading}</h3>
              {filtered.length > 0 && (
                <div className="scroll">
                  <table>
                    <thead>
                      <tr>
                        <th />
                        {columns.map(col => <th key={col}>{col}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.slice(0, limit).map((record, rowIndex) => (
                        <tr key={rowIndex}>
                          <td>
                            <button className="view" onClick={() => { openRecord(table.title, table.details ? table.details(record) : record); }}>
                              View
                            </button>
                          </td>
                          {columns.map(key => {
                            const text = cellText(key, record[key]);
                            return <td key={key} className={isBad(key, record[key]) ? 'bad' : undefined} title={text}>{text}</td>;
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {filtered.length > limit && (
                <button
                  className="btn more"
                  onClick={() => {
                    setShown(prev => {
                      const next = new Map(prev);
                      next.set(table.title, limit + pageSize);
                      return next;
                    });
                  }}
                >
                  {`Show ${Math.min(pageSize, filtered.length - limit)} more of ${filtered.length - limit}`}
                </button>
              )}
            </section>
          );
        })}
      </div>
      <dialog ref={dialogRef} className="record">
        <form method="dialog">
          <button className="btn">Close</button>
        </form>
        <h2>{modal?.title ?? ''}</h2>
        <pre>{modal?.content ?? ''}</pre>
      </dialog>
    </div>
  );
}
