export type SessionLiveness = 'unknown' | 'stopped';
export interface ObservationMarker { runId: string; revision: number }

export const exportPageRecords = 25;
export const exportPageBytes = 50 * 1024 * 1024;

export function sessionLiveness(session: { outcome: string | null } | undefined): SessionLiveness | undefined {
  if (!session) return undefined;
  return session.outcome === null ? 'unknown' : 'stopped';
}

export function assertExportRevision(expected: ObservationMarker, observed: ObservationMarker): void {
  if (expected.runId !== observed.runId || expected.revision !== observed.revision) {
    throw new Error(`Mixed export revisions: ${expected.runId}@${expected.revision} and ${observed.runId}@${observed.revision}`);
  }
}

export function exportPages<T>(records: readonly T[], limit = exportPageRecords, bytes = exportPageBytes): T[][] {
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(bytes) || bytes < 1) throw new Error('Invalid export page limits');
  const pages: T[][] = [];
  let page: T[] = [];
  let size = 2;
  for (const record of records) {
    const encoded = JSON.stringify(record);
    if (encoded === undefined) throw new Error('Export record is not JSON serializable');
    const length = new TextEncoder().encode(encoded).length;
    if (length + 2 > bytes) throw new Error('Export record exceeds the page byte limit');
    const separator = page.length ? 1 : 0;
    if (page.length === limit || size + separator + length > bytes) {
      pages.push(page);
      page = [];
      size = 2;
    }
    size += (page.length ? 1 : 0) + length;
    page.push(record);
  }
  if (page.length) pages.push(page);
  return pages;
}
