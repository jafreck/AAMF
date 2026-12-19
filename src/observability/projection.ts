import { assertExportRevision, sessionLiveness } from '../policy/observations.ts';
import { openRunReader, type DashboardFacts, type RunQueries } from '../state/read-model.ts';
import { flow } from './flow.ts';

export function project(facts: DashboardFacts) {
  const latest = facts.sessions.at(-1);
  return {
    ...facts,
    liveness: sessionLiveness(latest),
    flow: flow({ ...facts, packages: facts.resolutions }),
  };
}

export function projectQueries(queries: RunQueries) {
  const facts = queries.dashboard.bootstrap();
  assertExportRevision(queries.marker, facts.marker);
  return project(facts);
}

export function inspect(file: string) {
  return openRunReader(file).snapshot(projectQueries);
}

export function changed(file: string, previous: { id: string; revision: number }) {
  const queries = openRunReader(file).changed(previous);
  return queries ? projectQueries(queries) : null;
}

export type Snapshot = ReturnType<typeof project>;
