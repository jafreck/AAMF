import type { RunInvalidation } from '../model.ts';
import type { Snapshot } from '../projection.ts';
import { assertExportRevision, parseExportManifest, parseExportMarker, parseExportPage, restoreExportRecords } from '../../policy/observations.ts';

export interface RevisionSnapshot { id: string; revision: number }

export function parseInvalidation(value: unknown): RunInvalidation {
  if (!value || typeof value !== 'object' || !('availability' in value) || typeof value.availability !== 'string' ||
    !('runId' in value) || (value.runId !== null && typeof value.runId !== 'string') ||
    !('revision' in value) || (value.revision !== null && (typeof value.revision !== 'number' || !Number.isInteger(value.revision) || value.revision < 0))) {
    throw new Error('Invalid run invalidation');
  }
  return { availability: value.availability, runId: value.runId, revision: value.revision };
}

export function revisionSnapshot(value: unknown): value is RevisionSnapshot {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' &&
    'revision' in value && typeof value.revision === 'number' && Number.isInteger(value.revision) && value.revision >= 0;
}

export function dashboardSnapshot(value: unknown): value is Snapshot {
  return revisionSnapshot(value) && 'flow' in value && !!value.flow && typeof value.flow === 'object' &&
    'sessions' in value && Array.isArray(value.sessions) && 'attempts' in value && Array.isArray(value.attempts) &&
    'usage' in value && !!value.usage && typeof value.usage === 'object';
}

export function offlineSnapshot(manifest: unknown, pages: readonly unknown[]): unknown {
  const data = parseExportManifest(manifest);
  if (pages.length !== data.pages) throw new Error('Invalid export page count');
  const records = pages.flatMap(value => {
    const page = parseExportPage(value);
    assertExportRevision(data.marker, page.marker);
    return page.records;
  });
  const snapshot = restoreExportRecords(records, data.shape);
  if (!dashboardSnapshot(snapshot)) throw new Error('Invalid dashboard snapshot');
  assertExportRevision(data.marker, parseExportMarker(snapshot.marker));
  assertExportRevision(data.marker, { runId: snapshot.id, revision: snapshot.revision });
  return snapshot;
}

export async function refetch<T extends RevisionSnapshot>(read: () => Promise<T>, current: T, event: RunInvalidation): Promise<T | null> {
  if (event.availability !== 'ready' || event.runId === null || event.revision === null) return null;
  if (event.runId === current.id && event.revision <= current.revision) return null;
  const next = await read();
  if (next.id === event.runId && next.revision < event.revision) throw new Error('Stale snapshot after invalidation');
  if (next.id === current.id && next.revision <= current.revision) return null;
  return next;
}
