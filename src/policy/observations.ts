export type SessionLiveness = 'running' | 'unknown' | 'stopped';
export type StageIndex = 0 | 1 | 2 | 3 | 4 | 5;
export type ExecutionStage = 'init' | 'plan' | 'skeleton' | 'units' | 'oracle' | 'verified' | 'final';
export type NonExecutingPhase = 'starting' | 'indexing' | 'baseline' | 'recovery' | 'adopting' | 'finishing';
export type MigrationPhase = NonExecutingPhase | 'executing';
export type LiveActivity =
  | { phase: NonExecutingPhase; stage: null }
  | { phase: 'executing'; stage: StageIndex };
export type LiveStatus = LiveActivity & {
  runId: string;
  session: string;
  started: number;
  updated: number;
  pid: number;
};
export interface LiveObservation {
  active?: boolean;
  status?: LiveStatus | null;
}
export interface LiveKey {
  liveness?: SessionLiveness;
  phase?: MigrationPhase | null;
  stage?: StageIndex | null;
}
export const stageIndexByExecution: Readonly<Record<ExecutionStage, StageIndex>> = {
  init: 0,
  plan: 1,
  skeleton: 2,
  units: 3,
  oracle: 4,
  verified: 5,
  final: 5,
};
export interface ObservationMarker { runId: string; revision: number }
export interface ExportRecord { key: string; value: unknown }
export interface ExportShape { arrays: string[]; flow: boolean }

export const exportPageRecords = 25;
export const exportPageBytes = 50 * 1024 * 1024;
export const maxAttempts = 64;

export function validAttemptSelection(ids: readonly number[]) {
  return ids.length <= maxAttempts && ids.every(id => Number.isSafeInteger(id) && id > 0);
}

const nonExecutingPhases: ReadonlySet<string> = new Set<NonExecutingPhase>([
  'starting', 'indexing', 'baseline', 'recovery', 'adopting', 'finishing',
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

export function isStageIndex(value: unknown): value is StageIndex {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4 || value === 5;
}

export function isNonExecutingPhase(value: unknown): value is NonExecutingPhase {
  return typeof value === 'string' && nonExecutingPhases.has(value);
}

export function isMigrationPhase(value: unknown): value is MigrationPhase {
  return value === 'executing' || isNonExecutingPhase(value);
}

export function parseLiveActivity(phase: unknown, stage: unknown): LiveActivity | null {
  if (phase === 'executing') return isStageIndex(stage) ? { phase, stage } : null;
  if (isNonExecutingPhase(phase) && stage === null) return { phase, stage: null };
  return null;
}

export function parseLiveStatus(value: unknown): LiveStatus | null {
  if (!object(value) || typeof value.runId !== 'string' || typeof value.session !== 'string'
    || typeof value.started !== 'number' || !Number.isFinite(value.started)
    || typeof value.updated !== 'number' || !Number.isFinite(value.updated)
    || typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid < 1) {
    return null;
  }
  const activity = parseLiveActivity(value.phase, value.stage);
  if (!activity) return null;
  return {
    ...activity,
    runId: value.runId,
    session: value.session,
    started: value.started,
    updated: value.updated,
    pid: value.pid,
  };
}

export function matchingLiveStatus(
  expected: { runId: string; owner: string | null },
  status: LiveStatus | null | undefined,
): LiveStatus | null {
  if (!status || expected.owner === null) return null;
  return status.runId === expected.runId && status.session === expected.owner ? status : null;
}

export function resolveLiveState(
  expected: { runId: string; owner: string | null },
  latestSession: { outcome: string | null } | undefined,
  observation?: LiveObservation,
): { liveness: SessionLiveness | undefined; live: LiveStatus | null } {
  const liveness = sessionLiveness(latestSession, observation?.active);
  const live = liveness === 'running' ? matchingLiveStatus(expected, observation?.status) : null;
  return { liveness, live };
}

export function liveKey(value: { liveness?: SessionLiveness; live?: LiveActivity | null }): LiveKey {
  return {
    liveness: value.liveness,
    phase: value.live?.phase ?? null,
    stage: value.live?.stage ?? null,
  };
}

export function sameLiveState(a: LiveKey, b: LiveKey): boolean {
  return (a.liveness ?? null) === (b.liveness ?? null)
    && (a.phase ?? null) === (b.phase ?? null)
    && (a.stage ?? null) === (b.stage ?? null);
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

export type StepKind = 'agent' | 'deterministic';

export interface StepInfo {
  readonly kind: StepKind;
  readonly label: string;
  readonly detail: string | null;
}

export function parseInputComposition(name: string): { task: string; anchor: string } | null {
  const match = /^inputs:(.+):(\d+)$/.exec(name);
  return match ? { task: match[1], anchor: match[2] } : null;
}

export function classifyStep(
  attempt: { readonly name: string; readonly outcome: string | null; readonly kind?: string },
  hasAgent: boolean,
): StepInfo {
  const input = parseInputComposition(attempt.name);
  if (input) {
    return hasAgent
      ? { kind: 'agent', label: 'Attempt', detail: `input composition · anchor #${input.anchor}` }
      : { kind: 'deterministic', label: 'Input composition', detail: `anchor #${input.anchor}` };
  }
  if (!hasAgent && (attempt.kind === 'init' || attempt.name === 'init')) {
    return { kind: 'deterministic', label: 'Source index', detail: null };
  }
  if (!hasAgent && (attempt.kind === 'merge' || attempt.name.startsWith('merge:') || attempt.name.startsWith('publish:'))) {
    return { kind: 'deterministic', label: 'Merge', detail: null };
  }
  if (!hasAgent && (attempt.kind === 'verify' || attempt.kind === 'reverify' || attempt.name.endsWith(':verify'))) {
    return { kind: 'deterministic', label: 'Verify', detail: null };
  }
  if (!hasAgent && attempt.kind === 'adopt') {
    return { kind: 'deterministic', label: 'Adopt', detail: null };
  }
  return { kind: 'agent', label: 'Attempt', detail: null };
}

export function parseExportPage(value: unknown) {
  if (!object(value) || !Array.isArray(value.records) || value.records.length > exportPageRecords) throw new Error('Invalid export page');
  const records = value.records.map((record): ExportRecord => {
    if (!object(record) || typeof record.key !== 'string') throw new Error('Invalid export record');
    return { key: record.key, value: record.value };
  });
  return { marker: parseExportMarker(value.marker), records };
}
