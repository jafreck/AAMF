export type SessionLiveness = 'running' | 'unknown' | 'stopped';
export type MigrationPhase = 'starting' | 'indexing' | 'baseline' | 'recovery' | 'executing' | 'adopting' | 'finishing';
export interface LiveStatus {
  runId: string;
  session: string;
  phase: MigrationPhase;
  stage: number | null;
  started: number;
  updated: number;
  pid: number;
}
export interface LiveObservation {
  active?: boolean;
  status?: LiveStatus | null;
}
export interface ObservationMarker { runId: string; revision: number }
export interface ExportRecord { key: string; value: unknown }
export interface ExportShape { arrays: string[]; flow: boolean }

export const exportPageRecords = 25;
export const exportPageBytes = 50 * 1024 * 1024;
export const maxAttempts = 64;

export function validAttemptSelection(ids: readonly number[]) {
  return ids.length <= maxAttempts && ids.every(id => Number.isSafeInteger(id) && id > 0);
}

const migrationPhases: ReadonlySet<string> = new Set<MigrationPhase>([
  'starting', 'indexing', 'baseline', 'recovery', 'executing', 'adopting', 'finishing',
]);

export function sessionLiveness(session: { outcome: string | null } | undefined, active?: boolean): SessionLiveness | undefined {
  if (!session) return undefined;
  if (session.outcome !== null) return 'stopped';
  if (active === true) return 'running';
  if (active === false) return 'stopped';
  return 'unknown';
}

export function isSessionLiveness(value: unknown): value is SessionLiveness {
  return value === 'running' || value === 'unknown' || value === 'stopped';
}

export function isMigrationPhase(value: unknown): value is MigrationPhase {
  return typeof value === 'string' && migrationPhases.has(value);
}

export function parseLiveStatus(value: unknown): LiveStatus | null {
  if (!object(value) || typeof value.runId !== 'string' || typeof value.session !== 'string'
    || !isMigrationPhase(value.phase)
    || (value.stage !== null && (typeof value.stage !== 'number' || !Number.isInteger(value.stage) || value.stage < 0 || value.stage > 5))
    || typeof value.started !== 'number' || !Number.isFinite(value.started)
    || typeof value.updated !== 'number' || !Number.isFinite(value.updated)
    || typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid < 1) {
    return null;
  }
  return {
    runId: value.runId,
    session: value.session,
    phase: value.phase,
    stage: value.stage,
    started: value.started,
    updated: value.updated,
    pid: value.pid,
  };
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

export function exportShape(value: object): ExportShape {
  const arrays: string[] = [];
  let flow = false;
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item)) arrays.push(key);
    else if (key === 'flow' && item && typeof item === 'object') {
      flow = true;
      for (const [name, rows] of Object.entries(item)) if (Array.isArray(rows)) arrays.push(`${key}.${name}`);
    }
  }
  return { arrays, flow };
}

export function exportRecords(value: object): ExportRecord[] {
  const records: ExportRecord[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item)) {
      for (const value of item) records.push({ key, value });
    } else if (key === 'flow' && item && typeof item === 'object') {
      for (const [name, rows] of Object.entries(item)) {
        if (Array.isArray(rows)) for (const value of rows) records.push({ key: `${key}.${name}`, value });
        else records.push({ key: `${key}.${name}`, value: rows });
      }
    } else {
      records.push({ key, value: item });
    }
  }
  return records;
}

export function restoreExportRecords(records: readonly ExportRecord[], shape: ExportShape): Record<string, unknown> {
  const fields = new Map<string, unknown>();
  const flow = new Map<string, unknown>();
  const arrays = new Set(shape.arrays);
  for (const key of arrays) {
    if (shape.flow && key.startsWith('flow.')) flow.set(key.slice(5), []);
    else fields.set(key, []);
  }
  for (const record of records) {
    const nested = shape.flow && record.key.startsWith('flow.');
    const target = nested ? flow : fields;
    const key = nested ? record.key.slice(5) : record.key;
    const value = record.value;
    if (arrays.has(record.key)) {
      const items = target.get(key);
      if (!Array.isArray(items)) throw new Error('Invalid export array');
      items.push(value === undefined ? null : value);
    } else if (value !== undefined) {
      target.set(key, value);
    }
  }
  if (shape.flow) fields.set('flow', Object.fromEntries(flow));
  return Object.fromEntries(fields);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseExportMarker(value: unknown): ObservationMarker {
  if (!object(value) || typeof value.runId !== 'string' || typeof value.revision !== 'number' ||
    !Number.isInteger(value.revision) || value.revision < 0) throw new Error('Invalid export revision');
  return { runId: value.runId, revision: value.revision };
}

export function parseExportManifest(value: unknown) {
  if (!object(value) || !object(value.shape) || !Array.isArray(value.shape.arrays) ||
    !value.shape.arrays.every((key): key is string => typeof key === 'string') || typeof value.shape.flow !== 'boolean' ||
    typeof value.pages !== 'number' || !Number.isInteger(value.pages) || value.pages < 1) throw new Error('Invalid export manifest');
  return { marker: parseExportMarker(value.marker), pages: value.pages, shape: { arrays: value.shape.arrays, flow: value.shape.flow } };
}

export function parseExportPage(value: unknown) {
  if (!object(value) || !Array.isArray(value.records) || value.records.length > exportPageRecords) throw new Error('Invalid export page');
  const records = value.records.map((record): ExportRecord => {
    if (!object(record) || typeof record.key !== 'string') throw new Error('Invalid export record');
    return { key: record.key, value: record.value };
  });
  return { marker: parseExportMarker(value.marker), records };
}
