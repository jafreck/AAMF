import type { RunAvailability, RunMarker } from '../state/read-model.ts';
import type { RunInvalidation } from './model.ts';

export type { RunInvalidation } from './model.ts';

export function invalidation(availability: RunAvailability, marker?: RunMarker): RunInvalidation {
  return { availability, runId: marker?.runId ?? null, revision: marker?.revision ?? null };
}

export function event({ availability, runId, revision }: RunInvalidation): string {
  return `id: ${revision ?? availability}\ndata: ${JSON.stringify({ availability, runId, revision })}\n\n`;
}

export class SseRevisions {
  private current: RunInvalidation | undefined;

  next(value: RunInvalidation): string | null {
    if (this.current?.availability === value.availability && this.current.runId === value.runId && this.current.revision === value.revision) return null;
    this.current = value;
    return event(value);
  }

  currentEvent(): string | null {
    return this.current ? event(this.current) : null;
  }
}
