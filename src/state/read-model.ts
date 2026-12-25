import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { validAttemptSelection } from '../policy/observations.ts';
import { readAttemptDetails as attemptDetails, readDiagnostics, readFacts, readInvocation, readMarker, type AttemptDetailRows,
  type DiagnosticsFacts, type InvocationDetailRow, type LedgerFacts } from './read-facts.ts';
import { costSummary, operationalFailures, operationalObligations, operationalOverview, operationalTasks, operationalUnits,
  page, projectAttemptDetails, projectFacts, projectInvocation, safePoints, type AttemptDetail, type CostSummary, type DashboardFacts,
  type InvocationDetail, type OperationalFailure, type OperationalObligation, type OperationalOverview, type OperationalTask,
  type OperationalUnit, type ReportFacts, type RunCursor, type RunMarker, type RunPage, type SafePoint } from './query-projections.ts';
import { open, reopen, snapshot, validateIntegrity, validateSchema } from './schema.ts';
import * as sql from './sql.generated.ts';
import type { Statements } from './transaction.ts';

export { maxAttemptDetailRows } from './read-facts.ts';
export { readLiveObservation } from './live.ts';
export type { AdmissionRecord, AttemptDetailRows, AttemptRecord, DecisionRecord, DiagnosticsFacts, FailureRecord, LedgerFacts, LimitRecord,
  MeteredRecord, PackageRecord, ReviewRecord, RoundRecord, SettlementRecord, ShardRecord } from './read-facts.ts';
export { CursorError, runCursor, usage, validateCursor } from './query-projections.ts';
export type { Assurance, AttemptDetail, Attribution, ConvergenceSummary, CostCoverage, CostSummary, DashboardFacts,
  InvocationDetail, OperationalFailure, OperationalObligation, OperationalOverview, OperationalTask, OperationalUnit,
  PlanGraph, ReportFacts, RunCursor, RunMarker, RunPage, SafePoint, Sum, Usage, UsageCall } from './query-projections.ts';

export type RunAvailability = 'absent' | 'uninitialized' | 'ready' | 'unreadable' | 'unsupported';
export type RunReference = RunMarker | { id: string; revision: number };

export interface OperationalQueries {
  overview(): OperationalOverview;
  units(cursor?: RunCursor): RunPage<OperationalUnit>;
  tasks(cursor?: RunCursor): RunPage<OperationalTask>;
  obligations(cursor?: RunCursor): RunPage<OperationalObligation>;
  safePoints(cursor?: RunCursor): RunPage<SafePoint>;
  cost(): CostSummary;
  failures(cursor?: RunCursor): RunPage<OperationalFailure>;
  diagnostics(): DiagnosticsFacts & { marker: RunMarker };
}

export interface DashboardQueries {
  bootstrap(): DashboardFacts;
  timeline(cursor?: RunCursor): RunPage<LedgerFacts['attempts'][number]>;
  history(cursor?: RunCursor): RunPage<LedgerFacts['decisions'][number]>;
  convergence(cursor?: RunCursor): RunPage<DashboardFacts['convergence'][number]>;
  inspector(ids: readonly number[]): AttemptDetail[];
  invocation(id: string): InvocationDetail | undefined;
}

export interface ReportQueries { facts(): ReportFacts }

export interface RunQueries {
  readonly marker: RunMarker;
  readonly operational: OperationalQueries;
  readonly dashboard: DashboardQueries;
  readonly reports: ReportQueries;
}

export interface RunReader {
  snapshot<T>(read: (queries: RunQueries) => T): T;
  changed(previous: RunReference): RunQueries | null;
  marker(): RunMarker;
  maybeMarker(): RunMarker | null;
  availability(): RunAvailability;
}

function markerReference(previous: RunReference): RunMarker {
  return 'runId' in previous ? previous : { runId: previous.id, revision: previous.revision };
}

function queries(facts: LedgerFacts, details: (ids: readonly number[]) => AttemptDetailRows,
  invocation: (attempt: number, id: string) => InvocationDetailRow | undefined,
  diagnostics: () => DiagnosticsFacts): RunQueries {
  const projected = projectFacts(facts);
  const marker = projected.marker;
  function inspector(ids: readonly number[]) {
    if (!validAttemptSelection(ids)) throw new Error('Invalid attempt detail selection');
    return projectAttemptDetails(details(ids));
  }
  return {
    marker,
    operational: {
      overview: () => operationalOverview(facts, projected),
      units: cursor => page(marker, 'units', operationalUnits(facts, projected), cursor),
      tasks: cursor => page(marker, 'tasks', operationalTasks(facts, projected), cursor),
      obligations: cursor => page(marker, 'obligations', operationalObligations(facts, projected), cursor),
      safePoints: cursor => page(marker, 'safePoints', safePoints(facts), cursor),
      cost: () => costSummary(projected),
      failures: cursor => page(marker, 'failures', operationalFailures(facts), cursor),
      diagnostics: () => ({ marker, ...diagnostics() }),
    },
    dashboard: {
      bootstrap: () => projected,
      timeline: cursor => page(marker, 'timeline', facts.attempts, cursor),
      history: cursor => page(marker, 'history', facts.decisions, cursor),
      convergence: cursor => page(marker, 'convergence', projected.convergence, cursor),
      inspector,
      invocation(id) {
        const call = facts.invocations.find(i => i.id === id);
        if (!call) return undefined;
        const detail = invocation(call.attempt, id);
        if (!detail) return undefined;
        return projectInvocation(marker, call, detail);
      },
    },
    reports: { facts: () => projected },
  };
}

function sameMarker(db: Statements, marker: RunMarker) {
  const current = readMarker(db);
  if (current.runId !== marker.runId || current.revision !== marker.revision) throw new Error('Stale query revision');
}

function fileQueries(file: string, db: DatabaseSync) {
  let connected = true;
  const facts = readFacts(db);
  const value = queries(facts, ids => {
    if (connected) return attemptDetails(db, ids);
    const reader = open(file, true);
    try {
      return snapshot(reader, () => {
        sameMarker(reader, value.marker);
        return attemptDetails(reader, ids);
      });
    } finally {
      reader.close();
    }
  }, (attempt, id) => {
    if (connected) return readInvocation(db, attempt, id);
    const reader = open(file, true);
    try {
      return snapshot(reader, () => {
        sameMarker(reader, value.marker);
        return readInvocation(reader, attempt, id);
      });
    } finally {
      reader.close();
    }
  }, () => {
    if (connected) return readDiagnostics(db);
    const reader = open(file, true);
    try {
      return snapshot(reader, () => {
        sameMarker(reader, value.marker);
        return readDiagnostics(reader);
      });
    } finally {
      reader.close();
    }
  });
  return { value, close: () => { connected = false; } };
}

function inSnapshot<T>(db: DatabaseSync, body: () => T): T {
  return db.isTransaction ? body() : snapshot(db, body);
}

export function queryRun(db: DatabaseSync): RunQueries {
  return inSnapshot(db, () => {
    requireRun(db);
    const facts = readFacts(db);
    return queries(facts, ids => inSnapshot(db, () => {
      sameMarker(db, { runId: facts.id, revision: facts.revision });
      return attemptDetails(db, ids);
    }), (attempt, id) => inSnapshot(db, () => {
      sameMarker(db, { runId: facts.id, revision: facts.revision });
      return readInvocation(db, attempt, id);
    }), () => inSnapshot(db, () => {
      sameMarker(db, { runId: facts.id, revision: facts.revision });
      return readDiagnostics(db);
    }));
  });
}

function empty(db: Statements) {
  return db.prepare(sql.READ_VERSION).get()?.user_version === 0 && !db.prepare(sql.READ_SCHEMA_PRESENT).get();
}

export function runAvailability(file: string): RunAvailability {
  try {
    statSync(file);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    return code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  try {
    const db = open(file, true);
    try {
      return db.prepare(sql.READ_RUN).get() ? 'ready' : 'uninitialized';
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Incompatible run.db')) {
      try {
        const db = new DatabaseSync(file, { readOnly: true });
        try { return empty(db) ? 'uninitialized' : 'unsupported'; }
        finally { db.close(); }
      } catch {
        return 'unreadable';
      }
    }
    return 'unreadable';
  }
}

function openAvailable(file: string) {
  try { return open(file, true); }
  catch (error) {
    const status = runAvailability(file);
    if (status === 'ready') throw error;
    throw unavailable(status, error);
  }
}

function unavailable(status: RunAvailability, error: unknown) {
  const detail = (status === 'unreadable' || status === 'unsupported') && error instanceof Error ? `: ${error.message}` : '';
  return new Error(`Run state ${status}${detail}`, { cause: error });
}

function requireRun(db: Statements) {
  if (!db.prepare(sql.READ_RUN).get()) throw new Error('Run state uninitialized');
}

export function openRunReader(file: string): RunReader {
  return {
    snapshot<T>(read: (queries: RunQueries) => T): T {
      const db = openAvailable(file);
      let close: (() => void) | undefined;
      try {
        return snapshot(db, () => {
          requireRun(db);
          const loaded = fileQueries(file, db);
          close = loaded.close;
          return read(loaded.value);
        });
      } finally {
        close?.();
        db.close();
      }
    },
    changed(previous) {
      let db: DatabaseSync;
      try { db = reopen(file); }
      catch (error) {
        const status = runAvailability(file);
        if (status === 'absent' || status === 'uninitialized') return null;
        if (status === 'ready') throw error;
        throw unavailable(status, error);
      }
      let close: (() => void) | undefined;
      try {
        return snapshot(db, () => {
          validateSchema(db);
          const marker = markerReference(previous);
          if (db.prepare(sql.READ_UNCHANGED).get(marker.runId, marker.revision)) return null;
          if (!db.prepare(sql.READ_RUN).get()) return null;
          validateIntegrity(db);
          const loaded = fileQueries(file, db);
          close = loaded.close;
          return loaded.value;
        });
      } finally {
        close?.();
        db.close();
      }
    },
    marker() {
      const db = openAvailable(file);
      try { return snapshot(db, () => { requireRun(db); return readMarker(db); }); }
      finally { db.close(); }
    },
    maybeMarker() {
      let db: DatabaseSync;
      try { db = openAvailable(file); }
      catch (error) {
        if (error instanceof Error && (error.message === 'Run state absent' || error.message === 'Run state uninitialized')) return null;
        throw error;
      }
      try { return snapshot(db, () => db.prepare(sql.READ_RUN).get() ? readMarker(db) : null); }
      finally { db.close(); }
    },
    availability: () => runAvailability(file),
  };
}

export function readRunQueries(file: string): RunQueries {
  return openRunReader(file).snapshot(queries => queries);
}

export function readReportFacts(db: DatabaseSync): ReportFacts {
  return queryRun(db).reports.facts();
}
