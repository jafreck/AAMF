import { sameLiveState, type LiveKey } from '../policy/observations.ts';
import type { RunAvailability, RunMarker } from '../state/read-model.ts';
import type { RunInvalidation } from './model.ts';

export type { RunInvalidation } from './model.ts';

function normalize(value: RunInvalidation): RunInvalidation {
  const base: RunInvalidation = { availability: value.availability, runId: value.runId, revision: value.revision };
  if (value.liveness === undefined) return base;
  return { ...base, liveness: value.liveness, phase: value.phase ?? null, stage: value.stage ?? null };
}

export function invalidation(availability: RunAvailability, marker?: RunMarker, live?: LiveKey): RunInvalidation {
  return normalize({ availability, runId: marker?.runId ?? null, revision: marker?.revision ?? null, ...live });
}

export function event(value: RunInvalidation): string {
  return `id: ${value.revision ?? value.availability}\ndata: ${JSON.stringify(normalize(value))}\n\n`;
}

export class SseRevisions {
  private current: RunInvalidation | undefined;

  next(value: RunInvalidation): string | null {
    if (this.current?.availability === value.availability
      && this.current.runId === value.runId
      && this.current.revision === value.revision
      && sameLiveState(this.current, value)) return null;
    this.current = normalize(value);
    return event(this.current);
  }

  currentEvent(): string | null {
    return this.current ? event(this.current) : null;
  }
}
