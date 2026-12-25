import { statSync } from 'node:fs';
import type { SourceOverview } from '../contracts.ts';
import { lorePathForRun, readLoreOverview } from '../knowledge/index.ts';
import { CursorError, openRunReader, readLiveObservation, runCursor, validateCursor, type RunCursor, type RunMarker, type RunQueries, type RunReader } from '../state/read-model.ts';
import { assertExportRevision, validAttemptSelection, type LiveObservation } from '../policy/observations.ts';
import { ReportGenerator, type ReportJson } from '../reporting/index.ts';
import { observationsEvidence, type EvidenceLocator, type EvidenceOptions, type EvidenceReader, type EvidenceResult } from './evidence.ts';
import { offline } from './export.ts';
import type { AttemptDetail } from './model.ts';
import { offlinePage } from './page.ts';
import { project, projectQueries } from './projection.ts';
import { invalidation } from './sse.ts';

type Operational = RunQueries['operational'];

export interface InspectResultByView {
  overview: ReturnType<Operational['overview']>;
  status: ReturnType<Operational['overview']>;
  units: ReturnType<Operational['units']>;
  tasks: ReturnType<Operational['tasks']>;
  obligations: ReturnType<Operational['obligations']>;
  'safe-points': ReturnType<Operational['safePoints']>;
  safePoints: ReturnType<Operational['safePoints']>;
  cost: ReturnType<Operational['cost']>;
  failures: ReturnType<Operational['failures']>;
  diagnostics: ReturnType<Operational['diagnostics']>;
}

export type InspectView = keyof InspectResultByView;
export const inspectViews = ['overview', 'status', 'units', 'tasks', 'obligations', 'safe-points', 'safePoints', 'cost', 'failures', 'diagnostics'] as const;

const queryView = (view: string) => view === 'safe-points' ? 'safePoints' : view;

function inspection<V extends InspectView>(queries: RunQueries, view: V, cursor?: RunCursor): InspectResultByView[V] {
  const operational = queries.operational;
  if (cursor !== undefined && (view === 'overview' || view === 'status' || view === 'cost' || view === 'diagnostics')) {
    validateCursor(cursor, queries.marker, view);
  }
  const result: { [V in InspectView]: () => InspectResultByView[V] } = {
    overview: () => operational.overview(), status: () => operational.overview(),
    units: () => operational.units(cursor), tasks: () => operational.tasks(cursor), obligations: () => operational.obligations(cursor),
    'safe-points': () => operational.safePoints(cursor), safePoints: () => operational.safePoints(cursor),
    cost: () => operational.cost(), failures: () => operational.failures(cursor),
    diagnostics: () => operational.diagnostics(),
  };
  return result[view]();
}

export class RunObservations {
  private readonly reader: RunReader;
  private readonly evidenceReader: EvidenceReader;
  private readonly loreReader: () => SourceOverview | null;
  private readonly liveReader: (expected: { runId: string; owner: string | null }) => LiveObservation;

  constructor(
    reader: RunReader,
    evidenceReader: EvidenceReader,
    loreReader: () => SourceOverview | null = () => null,
    liveReader: (expected: { runId: string; owner: string | null }) => LiveObservation = () => ({}),
  ) {
    this.reader = reader;
    this.evidenceReader = evidenceReader;
    this.loreReader = loreReader;
    this.liveReader = liveReader;
  }

  live(expected: { runId: string; owner: string | null }): LiveObservation {
    return this.liveReader(expected);
  }

  lore(): SourceOverview | null {
    return this.loreReader();
  }

  availability() {
    return this.reader.availability();
  }

  marker(): RunMarker {
    return this.reader.marker();
  }

  maybeMarker(): RunMarker | null {
    return this.reader.maybeMarker();
  }

  inspect(): InspectResultByView['overview'];
  inspect<V extends InspectView>(view: V, cursor?: RunCursor): InspectResultByView[V];
  inspect(view: InspectView = 'overview', cursor?: RunCursor) {
    return this.reader.snapshot(queries => inspection(queries, view, cursor));
  }

  observe(previous?: { id: string; revision: number } | RunMarker) {
    const projectWithLive = (queries: RunQueries) => {
      const facts = queries.dashboard.bootstrap();
      assertExportRevision(queries.marker, facts.marker);
      const live = this.liveReader({ runId: facts.id, owner: facts.owner });
      return {
        snapshot: project(facts, live),
        observedLive: live.active !== undefined || live.status !== null,
      };
    };
    if (previous) {
      const queries = this.reader.changed(previous);
      return queries ? projectWithLive(queries) : null;
    }
    return this.reader.snapshot(projectWithLive);
  }

  snapshot() {
    return this.observe()!.snapshot;
  }

  changed(previous: { id: string; revision: number } | RunMarker) {
    return this.observe(previous)?.snapshot ?? null;
  }

  timeline(cursor?: RunCursor) {
    return this.reader.snapshot(queries => queries.dashboard.timeline(cursor));
  }

  history(cursor?: RunCursor) {
    return this.reader.snapshot(queries => queries.dashboard.history(cursor));
  }

  convergence(cursor?: RunCursor) {
    return this.reader.snapshot(queries => queries.dashboard.convergence(cursor));
  }

  inspector(ids: readonly number[], cursor?: unknown): EvidenceResult<AttemptDetail[]> & { marker?: RunMarker } {
    if (!ids.length) return { state: 'not-included', value: [] };
    if (!validAttemptSelection(ids)) throw new Error('Invalid attempt selection');
    try {
      return this.reader.snapshot(queries => {
        if (cursor !== undefined) validateCursor(cursor, queries.marker, 'inspector', ids.join(','), 'id');
        const value = queries.dashboard.inspector(ids);
        return { state: value.length ? 'available' : 'absent', value, marker: queries.marker };
      });
    } catch (error) {
      if (error instanceof CursorError) throw error;
      const availability = this.reader.availability();
      return { state: availability === 'absent' ? 'absent' : availability === 'uninitialized' ? 'unavailable' : 'unreadable',
        reason: error instanceof Error ? error.message : String(error) };
    }
  }

  invocation(id: string) {
    return this.reader.snapshot(queries => queries.dashboard.invocation(id));
  }

  cursor(view: string, scope = '', ordering = 'id', offset = 0): RunCursor {
    return this.reader.snapshot(queries => runCursor(queries.marker, queryView(view), scope, ordering, offset));
  }

  validateCursor(cursor: unknown, view: string, scope = '', ordering = 'id'): RunCursor {
    return this.reader.snapshot(queries => {
      validateCursor(cursor, queries.marker, queryView(view), scope, ordering);
      return cursor;
    });
  }

  evidence(locator: EvidenceLocator | undefined, options?: EvidenceOptions) {
    return this.evidenceReader.read(locator, options);
  }

  reportFacts() {
    return this.reader.snapshot(queries => queries.reports.facts());
  }

  report(): string;
  report(format: 'markdown'): string;
  report(format: 'json'): ReportJson;
  report(format: 'markdown' | 'json'): string | ReportJson;
  report(format: 'markdown' | 'json' = 'markdown') {
    return this.reader.snapshot(queries => new ReportGenerator().generate(queries.reports.facts(), format));
  }

  exportOffline() {
    const lore = this.loreReader();
    return offline({
      start: () => this.reader.snapshot(queries => ({ marker: queries.marker, value: projectQueries(queries) })),
      marker: () => this.reader.marker(),
    }, (snapshot, pages, shape) => offlinePage(snapshot.marker, pages, shape, lore));
  }

  exportHtml() {
    return this.exportOffline().html;
  }

  invalidation() {
    const availability = this.reader.availability();
    if (availability !== 'ready') return invalidation(availability);
    try {
      return invalidation(availability, this.reader.marker());
    } catch (error) {
      const next = this.reader.availability();
      if (next === 'ready') throw error;
      return invalidation(next);
    }
  }
}

function cachedLoreReader(file: string): () => SourceOverview | null {
  const path = lorePathForRun(file);
  let cached: { stamp: string; value: SourceOverview | null } | null = null;
  return () => {
    let stamp = 'absent';
    try {
      const info = statSync(path);
      stamp = `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        cached = { stamp: 'absent', value: null };
        return null;
      }
      throw error;
    }
    if (cached?.stamp === stamp) return cached.value;
    const value = readLoreOverview(path);
    cached = { stamp, value };
    return value;
  };
}

export function createObservations(file: string, evidence?: EvidenceReader) {
  return new RunObservations(
    openRunReader(file),
    evidence ?? observationsEvidence(file),
    cachedLoreReader(file),
    expected => readLiveObservation(file, expected),
  );
}
