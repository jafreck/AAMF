import { statSync } from 'node:fs';
import type { SourceOverview } from '../contracts.ts';
import { lorePathForRun, readLoreOverview } from '../knowledge/index.ts';
import { liveKey, resolveLiveState, sameLiveState, sessionLiveness, validAttemptSelection, type SessionLiveness } from '../policy/observations.ts';
import { ReportGenerator, type ReportJson } from '../reporting/index.ts';
import {
  CursorError,
  openRunReader,
  readLiveObservation,
  validateCursor as validatePageCursor,
  type CheckpointRecord,
  type CostSummary,
  type FindingRecord,
  type GateRunRecord,
  type OutOfScopeEditRecord,
  type RunCursor,
  type RunMarker,
  type RunPage,
  type RunQueries,
  type RunReader,
  type StepRecord,
  type TaskStateRecord,
  type UnitStateRecord,
  type Usage,
} from '../state/read-model.ts';
import { boundStepDetail } from './detail.ts';
import { observationsEvidence, type EvidenceLocator, type EvidenceOptions, type EvidenceReader, type EvidenceResult } from './evidence.ts';
import { offline } from './export.ts';
import type { BoundedStepDetail } from './model.ts';
import { offlinePage } from './page.ts';
import { observeQueries, projectQueries, type LiveReader, type Snapshot } from './projection.ts';
import { invalidation } from './sse.ts';

export interface ScopedCursor extends RunCursor {
  readonly runId: string;
  readonly revision: number;
  readonly view: string;
  readonly scope: string;
  readonly ordering: string;
}

export interface OverviewView {
  marker: RunMarker;
  runId: string;
  generation: number;
  revision: number;
  owner: string | null;
  liveness: SessionLiveness | undefined;
  head: CheckpointRecord | null;
  activePlanId: string | null;
  counts: {
    sessions: number;
    units: number;
    completedUnits: number;
    tasks: number;
    completedTasks: number;
    steps: number;
    invocations: number;
    openFindings: number;
    deferredFindings: number;
    spillovers: number;
  };
  usage: Usage;
}

export interface ObligationView {
  id: string;
  description: string;
  openFindings: number;
  deferredFindings: number;
}

export interface DiagnosticsView {
  marker: RunMarker;
  failedSteps: StepRecord[];
  failedGates: GateRunRecord[];
  openFindings: FindingRecord[];
  spillovers: OutOfScopeEditRecord[];
  errorInvocations: { id: string; stepId: number; role: string; job: string | null; model: string; error: string }[];
}

export interface InspectResultByView {
  overview: OverviewView;
  status: OverviewView;
  units: RunPage<UnitStateRecord>;
  tasks: RunPage<TaskStateRecord>;
  obligations: RunPage<ObligationView>;
  'safe-points': RunPage<CheckpointRecord>;
  safePoints: RunPage<CheckpointRecord>;
  cost: CostSummary;
  failures: RunPage<FindingRecord>;
  diagnostics: DiagnosticsView;
}

export type InspectView = keyof InspectResultByView;
export const inspectViews = [
  'overview', 'status', 'units', 'tasks', 'obligations',
  'safe-points', 'safePoints', 'cost', 'failures', 'diagnostics',
] as const;

const queryView = (view: string) => view === 'safe-points' ? 'safePoints' : view;

function isScopedCursor(cursor: unknown): cursor is ScopedCursor {
  return !!cursor && typeof cursor === 'object'
    && 'runId' in cursor && typeof cursor.runId === 'string'
    && 'revision' in cursor && typeof cursor.revision === 'number'
    && 'view' in cursor && typeof cursor.view === 'string'
    && 'scope' in cursor && typeof cursor.scope === 'string'
    && 'ordering' in cursor && typeof cursor.ordering === 'string'
    && 'offset' in cursor && typeof cursor.offset === 'number';
}

function assertScopedCursor(
  cursor: unknown,
  marker: RunMarker,
  view: string,
  scope = '',
  ordering = 'id',
): RunCursor {
  if (!isScopedCursor(cursor)) {
    if (cursor && typeof cursor === 'object' && 'offset' in cursor && typeof cursor.offset === 'number') {
      const limit = 'limit' in cursor && typeof cursor.limit === 'number' ? cursor.limit : 1000;
      return validatePageCursor({ offset: cursor.offset, limit });
    }
    throw new CursorError('Invalid cursor', marker);
  }
  if (cursor.runId !== marker.runId || cursor.revision !== marker.revision) {
    throw new CursorError('Stale cursor: run or revision changed', marker);
  }
  if (cursor.view !== queryView(view)) {
    throw new CursorError(`Invalid cursor view: expected ${queryView(view)}`, marker);
  }
  if (cursor.scope !== scope || cursor.ordering !== ordering) {
    throw new CursorError('Invalid cursor scope or ordering', marker);
  }
  return validatePageCursor({ offset: cursor.offset, limit: cursor.limit ?? 1000 });
}

function buildOverview(queries: RunQueries): OverviewView {
  const facts = queries.facts();
  const planUnits = facts.activePlan?.plan.units ?? [];
  const totalTasks = planUnits.reduce((sum, u) => sum + u.tasks.length, 0);
  return {
    marker: facts.marker,
    runId: facts.id,
    generation: facts.generation,
    revision: facts.revision,
    owner: facts.owner,
    liveness: sessionLiveness((facts.owner ? facts.sessions.find(s => s.id === facts.owner) : undefined) ?? facts.sessions.at(-1)),
    head: facts.head,
    activePlanId: facts.activePlan?.planId ?? null,
    counts: {
      sessions: facts.sessions.length,
      units: planUnits.length || facts.unitStates.length,
      completedUnits: facts.unitStates.filter(u => u.phase === 'done').length,
      tasks: totalTasks || facts.taskStates.length,
      completedTasks: facts.taskStates.filter(t => t.status === 'done').length,
      steps: facts.steps.length,
      invocations: facts.invocations.length,
      openFindings: facts.findings.filter(f => f.status === 'open').length,
      deferredFindings: facts.findings.filter(f => f.status === 'deferred').length,
      spillovers: facts.outOfScopeEdits.length,
    },
    usage: facts.usage,
  };
}

function buildObligations(queries: RunQueries, cursor?: RunCursor): RunPage<ObligationView> {
  const facts = queries.facts();
  const items: ObligationView[] = (facts.activePlan?.plan.obligations ?? []).map(ob => ({
    id: ob.id,
    description: ob.description,
    openFindings: facts.findings.filter(f => f.status === 'open' && f.obligations.includes(ob.id)).length,
    deferredFindings: facts.findings.filter(f => f.status === 'deferred' && f.obligations.includes(ob.id)).length,
  }));
  const { offset, limit } = validatePageCursor(cursor);
  const sliced = items.slice(offset, offset + limit);
  const nextOffset = offset + sliced.length < items.length ? offset + sliced.length : null;
  return { marker: facts.marker, items: sliced, total: items.length, offset, nextOffset };
}

function buildDiagnostics(queries: RunQueries): DiagnosticsView {
  const facts = queries.facts();
  return {
    marker: facts.marker,
    failedSteps: facts.steps.filter(s => s.outcome === 'failed' || s.outcome === 'paused' || s.outcome === 'escalated'),
    failedGates: facts.gateRuns.filter(g => !g.skipped && !g.passed),
    openFindings: facts.findings.filter(f => f.status === 'open'),
    spillovers: facts.outOfScopeEdits,
    errorInvocations: facts.invocations
      .filter((i): i is typeof i & { error: string } => i.error !== null)
      .map(i => ({ id: i.id, stepId: i.stepId, role: i.role, job: i.job, model: i.model, error: i.error })),
  };
}

function inspection<V extends InspectView>(queries: RunQueries, view: V, cursor?: RunCursor | ScopedCursor): InspectResultByView[V] {
  const pageCursor = cursor !== undefined ? assertScopedCursor(cursor, queries.marker, view) : undefined;
  const result: { [K in InspectView]: () => InspectResultByView[K] } = {
    overview: () => buildOverview(queries),
    status: () => buildOverview(queries),
    units: () => queries.units(pageCursor),
    tasks: () => queries.tasks(pageCursor),
    obligations: () => buildObligations(queries, pageCursor),
    'safe-points': () => queries.checkpoints(pageCursor),
    safePoints: () => queries.checkpoints(pageCursor),
    cost: () => queries.cost(),
    failures: () => queries.findings(pageCursor),
    diagnostics: () => buildDiagnostics(queries),
  };
  return result[view]();
}

export class RunObservations {
  private readonly reader: RunReader;
  private readonly evidenceReader: EvidenceReader;
  private readonly loreReader: () => SourceOverview | null;
  private readonly liveReader: LiveReader;

  constructor(
    reader: RunReader,
    evidenceReader: EvidenceReader,
    loreReader: () => SourceOverview | null = () => null,
    liveReader: LiveReader = () => ({}),
  ) {
    this.reader = reader;
    this.evidenceReader = evidenceReader;
    this.loreReader = loreReader;
    this.liveReader = liveReader;
  }

  refreshLive(current: Snapshot) {
    const observation = this.liveReader({ runId: current.id, owner: current.owner });
    const next = resolveLiveState({ runId: current.id, owner: current.owner }, current.sessions.at(-1), observation);
    return {
      observedLive: observation.active !== undefined || observation.status !== null,
      changed: !sameLiveState(liveKey(current), liveKey(next)),
      snapshot: { ...current, ...next },
    };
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
  inspect<V extends InspectView>(view: V, cursor?: RunCursor | ScopedCursor): InspectResultByView[V];
  inspect(view: InspectView = 'overview', cursor?: RunCursor | ScopedCursor) {
    return this.reader.snapshot(queries => inspection(queries, view, cursor));
  }

  observeInitial() {
    return this.reader.snapshot(queries => observeQueries(queries, this.liveReader));
  }

  observeChanged(previous: { id: string; revision: number } | RunMarker) {
    const queries = this.reader.changed(previous);
    return queries ? observeQueries(queries, this.liveReader) : null;
  }

  snapshot() {
    return this.observeInitial().snapshot;
  }

  changed(previous: { id: string; revision: number } | RunMarker) {
    return this.observeChanged(previous)?.snapshot ?? null;
  }

  timeline(cursor?: RunCursor) {
    return this.reader.snapshot(queries => queries.timeline(cursor));
  }

  spillovers(cursor?: RunCursor) {
    return this.reader.snapshot(queries => queries.spillovers(cursor));
  }

  inspector(ids: readonly number[], cursor?: unknown): EvidenceResult<BoundedStepDetail[]> & { marker?: RunMarker } {
    if (!ids.length) return { state: 'not-included', value: [] };
    if (!validAttemptSelection(ids)) throw new Error('Invalid attempt selection');
    try {
      return this.reader.snapshot(queries => {
        if (cursor !== undefined) assertScopedCursor(cursor, queries.marker, 'inspector', ids.join(','), 'id');
        const value = queries.steps(ids).map(boundStepDetail);
        return { state: value.length ? 'available' : 'absent', value, marker: queries.marker };
      });
    } catch (error) {
      if (error instanceof CursorError) throw error;
      const availability = this.reader.availability();
      return {
        state: availability === 'absent' ? 'absent' : availability === 'uninitialized' ? 'unavailable' : 'unreadable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  invocation(id: string) {
    return this.reader.snapshot(queries => queries.invocation(id));
  }

  cursor(view: string, scope = '', ordering = 'id', offset = 0, limit = 100): ScopedCursor {
    return this.reader.snapshot(queries => ({
      ...queries.marker,
      view: queryView(view),
      scope,
      ordering,
      offset,
      limit,
    }));
  }

  validateCursor(cursor: unknown, view: string, scope = '', ordering = 'id'): ScopedCursor {
    return this.reader.snapshot(queries => {
      assertScopedCursor(cursor, queries.marker, view, scope, ordering);
      return cursor as ScopedCursor;
    });
  }

  evidence(locator: EvidenceLocator | undefined, options?: EvidenceOptions) {
    return this.evidenceReader.read(locator, options);
  }

  reportFacts() {
    return this.reader.snapshot(queries => queries.report());
  }

  report(): string;
  report(format: 'markdown'): string;
  report(format: 'json'): ReportJson;
  report(format: 'markdown' | 'json'): string | ReportJson;
  report(format: 'markdown' | 'json' = 'markdown') {
    return this.reader.snapshot(queries => new ReportGenerator().generate(queries.report(), format));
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
