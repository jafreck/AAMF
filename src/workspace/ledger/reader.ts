import type { DatabaseSync } from 'node:sqlite';
import type { ObligationRecord, SafePointRecord } from '../../spec/contracts.js';
import { RunLedger } from '../run-ledger.js';
import {
  readBootstrap, readControl, readConvergence, readConvergenceOverview, readHistory, readInspector, readInvocation,
  readTimeline, readTimelineSpans,
  type InspectionScope, type ReadControl,
} from './read-queries.js';
import type { ReadPage, ReadRevision } from './read-types.js';
import { openLedgerDatabase } from './schema.js';
import type { OpenLedgerConnection } from './connection-options.js';
import type { CostSummary, FailureSummary, RunMetaRow, RunSessionRow, TaskRow, UnitRow } from './types.js';

interface OperationalLedgerReads {
  getRunIdentity(): string | undefined;
  getRunMeta(): RunMetaRow | undefined;
  getRevision(): ReadRevision | undefined;
  getOwnerSessionId(): string | undefined;
  getSession(id: string): RunSessionRow | undefined;
  listUnits(): UnitRow[];
  listTasks(): TaskRow[];
  listObligations(): ObligationRecord[];
  listSafePoints(): SafePointRecord[];
  getSafePoint(name: string): SafePointRecord | undefined;
  getUnitTip(unitId: string): string | undefined;
  getUnitVersion(unitId: string, version: number): string | undefined;
  getCostSummary(): CostSummary;
  getFailures(): FailureSummary;
}

export function readOperationalLedger<T>(
  dbPath: string, read: (reader: OperationalLedgerReads) => T, openConnection?: OpenLedgerConnection,
): T {
  const ledger = new RunLedger(dbPath, { readOnly: true, openConnection });
  try {
    return ledger.readSnapshot(() => read(ledger));
  } finally {
    ledger.close();
  }
}

class DashboardReader {
  constructor(private readonly db: DatabaseSync, readonly marker: ReadControl) {}

  bootstrap(full = false) { return readBootstrap(this.db, this.marker, full); }
  timeline(page?: ReadPage, complete = false) { return readTimeline(this.db, this.marker, page, complete); }
  timelineUnitSpans(unitId: string, page: ReadPage) { return readTimelineSpans(this.db, this.marker, unitId, page); }
  history(page?: ReadPage) { return readHistory(this.db, this.marker, page); }
  convergence(stage: 4 | 5, page?: ReadPage, complete = false) { return readConvergence(this.db, this.marker, stage, page, complete); }
  convergenceOverview(stage: 4 | 5) { return readConvergenceOverview(this.db, this.marker, stage); }
  inspector(kind: string, id: string, scope: InspectionScope, includePrior: boolean, selected?: string, page?: ReadPage, complete = false, includeEvidence = true) {
    return readInspector(this.db, this.marker, kind, id, scope, includePrior, selected, page, complete, includeEvidence);
  }
  invocation(id: string) { return readInvocation(this.db, id); }
}

export function readCommittedLedger<T>(
  path: string, read: (reader: DashboardReader) => T, openConnection?: OpenLedgerConnection,
)
  : { readonly marker: ReadControl; readonly data: T } | undefined {
  const db = openLedgerDatabase(path, true, openConnection);
  try {
    db.exec('PRAGMA query_only = ON; BEGIN');
    const marker = readControl(db);
    const data = marker && read(new DashboardReader(db, marker));
    if (data instanceof Promise) throw new Error('Ledger read transactions must be synchronous');
    db.exec('COMMIT');
    return marker ? { marker, data: data as T } : undefined;
  } finally {
    db.close();
  }
}

export type { DashboardReader };
