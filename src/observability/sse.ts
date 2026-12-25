import type { MigrationPhase, SessionLiveness } from '../policy/observations.ts';
import type { RunAvailability, RunMarker } from '../state/read-model.ts';
import type { RunInvalidation } from './model.ts';

export type { RunInvalidation } from './model.ts';

export interface InvalidationLive {
  liveness?: SessionLiveness;
  phase?: MigrationPhase | null;
  stage?: number | null;
}

export function invalidation(availability: RunAvailability, marker?: RunMarker, live?: InvalidationLive): RunInvalidation {
  const base: RunInvalidation = { availability, runId: marker?.runId ?? null, revision: marker?.revision ?? null };
  if (!live || live.liveness === undefined) return base;
  return {
    ...base,
    liveness: live.liveness,
    phase: live.phase ?? null,
    stage: live.stage ?? null,
  };
}

function payload(value: RunInvalidation): RunInvalidation {
  const base: RunInvalidation = { availability: value.availability, runId: value.runId, revision: value.revision };
  if (value.liveness === undefined) return base;
  return {
    ...base,
    liveness: value.liveness,
    phase: value.phase ?? null,
    stage: value.stage ?? null,
  };
}

export function event(value: RunInvalidation): string {
  const { availability, revision } = value;
  return `id: ${revision ?? availability}\ndata: ${JSON.stringify(payload(value))}\n\n`;
}

export class SseRevisions {
  private current: RunInvalidation | undefined;

  next(value: RunInvalidation): string | null {
    if (this.current?.availability === value.availability
      && this.current.runId === value.runId
      && this.current.revision === value.revision
      && this.current.liveness === value.liveness
      && (this.current.phase ?? null) === (value.phase ?? null)
      && (this.current.stage ?? null) === (value.stage ?? null)) return null;
    this.current = payload(value);
    return event(this.current);
  }

  currentEvent(): string | null {
    return this.current ? event(this.current) : null;
  }
}
