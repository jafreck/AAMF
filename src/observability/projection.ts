import { assertExportRevision, sessionLiveness, type LiveObservation } from '../policy/observations.ts';
import { openRunReader, readLiveObservation, type DashboardFacts, type RunQueries } from '../state/read-model.ts';
import { flow } from './flow.ts';

export function project(facts: DashboardFacts, live?: LiveObservation) {
  const latest = facts.sessions.at(-1);
  const liveness = sessionLiveness(latest, live?.active);
  const status = liveness === 'running' && live?.status && live.status.runId === facts.id && live.status.session === facts.owner
    ? live.status : null;
  return {
    ...facts,
    liveness,
    live: status,
    flow: flow({ ...facts, packages: facts.resolutions }),
  };
}

export function projectQueries(queries: RunQueries, live?: LiveObservation) {
  const facts = queries.dashboard.bootstrap();
  assertExportRevision(queries.marker, facts.marker);
  return project(facts, live);
}

export function inspect(file: string) {
  return openRunReader(file).snapshot(queries => {
    const facts = queries.dashboard.bootstrap();
    assertExportRevision(queries.marker, facts.marker);
    return project(facts, readLiveObservation(file, { runId: facts.id, owner: facts.owner }));
  });
}

export function changed(file: string, previous: { id: string; revision: number }) {
  const queries = openRunReader(file).changed(previous);
  if (!queries) return null;
  const facts = queries.dashboard.bootstrap();
  assertExportRevision(queries.marker, facts.marker);
  return project(facts, readLiveObservation(file, { runId: facts.id, owner: facts.owner }));
}

export type Snapshot = ReturnType<typeof project>;
