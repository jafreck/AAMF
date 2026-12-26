import type { RunInvalidation } from '../model.ts';
import type { Snapshot } from '../projection.ts';
import { isMigrationPhase, isSessionLiveness, isStageIndex, liveKey, sameLiveState,
  type LiveActivity, type SessionLiveness } from '../../policy/observations.ts';

export interface RevisionSnapshot {
  id: string;
  revision: number;
  liveness?: SessionLiveness;
  live?: LiveActivity | null;
}

export function parseInvalidation(value: unknown): RunInvalidation {
  if (!value || typeof value !== 'object' || !('availability' in value) || typeof value.availability !== 'string' ||
    !('runId' in value) || (value.runId !== null && typeof value.runId !== 'string') ||
    !('revision' in value) || (value.revision !== null && (typeof value.revision !== 'number' || !Number.isInteger(value.revision) || value.revision < 0))) {
    throw new Error('Invalid run invalidation');
  }
  const result: RunInvalidation = { availability: value.availability, runId: value.runId, revision: value.revision };
  if ('liveness' in value && value.liveness !== undefined) {
    if (!isSessionLiveness(value.liveness)) throw new Error('Invalid run invalidation');
    result.liveness = value.liveness;
  }
  if ('phase' in value && value.phase !== undefined) {
    if (value.phase !== null && !isMigrationPhase(value.phase)) throw new Error('Invalid run invalidation');
    result.phase = value.phase;
  }
  if ('stage' in value && value.stage !== undefined) {
    if (value.stage !== null && !isStageIndex(value.stage)) throw new Error('Invalid run invalidation');
    result.stage = value.stage;
  }
  return result;
}

export function revisionSnapshot(value: unknown): value is RevisionSnapshot {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' &&
    'revision' in value && typeof value.revision === 'number' && Number.isInteger(value.revision) && value.revision >= 0;
}

export function dashboardSnapshot(value: unknown): value is Snapshot {
  return revisionSnapshot(value) && 'flow' in value && !!value.flow && typeof value.flow === 'object' &&
    'sessions' in value && Array.isArray(value.sessions) && 'steps' in value && Array.isArray(value.steps) &&
    'usage' in value && !!value.usage && typeof value.usage === 'object';
}

export async function refetch<T extends RevisionSnapshot>(read: () => Promise<T>, current: T, event: RunInvalidation): Promise<T | null> {
  if (event.availability !== 'ready' || event.runId === null || event.revision === null) return null;
  if (event.runId === current.id && event.revision < current.revision) return null;
  if (event.runId === current.id && event.revision === current.revision && sameLiveState(liveKey(current), event)) return null;
  const next = await read();
  if (next.id !== event.runId || next.revision < event.revision) throw new Error('Stale snapshot after invalidation');
  if (next.id === current.id && next.revision < current.revision) return null;
  if (next.id === current.id && next.revision === current.revision && sameLiveState(liveKey(current), liveKey(next))) return null;
  return next;
}
