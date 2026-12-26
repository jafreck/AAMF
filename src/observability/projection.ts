import { assertExportRevision, resolveLiveState, type LiveObservation } from '../policy/observations.ts';
import { openRunReader, readLiveObservation, type DashboardFacts, type RunQueries } from '../state/read-model.ts';
import { flow } from './flow.ts';

export type LiveReader = (expected: { runId: string; owner: string | null }) => LiveObservation;

export function project(facts: DashboardFacts, live?: LiveObservation) {
  const active = (facts.owner ? facts.sessions.find(s => s.id === facts.owner) : undefined) ?? facts.sessions.at(-1);
  const state = resolveLiveState({ runId: facts.id, owner: facts.owner }, active, live);
  return {
    ...facts,
    ...state,
    flow: flow(facts),
  };
}

export function projectQueries(queries: RunQueries, live?: LiveObservation) {
  const facts = queries.facts();
  assertExportRevision(queries.marker, facts.marker);
  return project(facts, live);
}

export function observeQueries(queries: RunQueries, readLive: LiveReader) {
  const facts = queries.facts();
  assertExportRevision(queries.marker, facts.marker);
  const live = readLive({ runId: facts.id, owner: facts.owner });
  return {
    snapshot: project(facts, live),
    observedLive: live.active !== undefined || live.status !== null,
  };
}

export function inspect(file: string) {
  return openRunReader(file).snapshot(queries =>
    observeQueries(queries, expected => readLiveObservation(file, expected)).snapshot);
}

export function changed(file: string, previous: { id: string; revision: number }) {
  const queries = openRunReader(file).changed(previous);
  return queries ? observeQueries(queries, expected => readLiveObservation(file, expected)).snapshot : null;
}

export type Snapshot = ReturnType<typeof project>;
