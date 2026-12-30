import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isSqliteBusyError, sqliteErrorCode } from '../advisory-lock.ts';
import { sourceRange, type FileUnitOwnership, type GuidanceRecord, type SourceRange } from '../contracts.ts';
import { readLiveObservation, type LiveObservation } from './live.ts';
import { reopen, SCHEMA_VERSION, snapshot } from './schema.ts';
import * as sql from './sql.generated.ts';
import {
  mapAttempt,
  mapCheckpoint,
  mapEvent,
  mapGuidance,
  mapRun,
  mapTask,
  mapUnit,
  readTaskDepsMap,
  readUnitDepsMap,
  type AttemptRecord,
  type CheckpointRecord,
  type EventRecord,
  type RunRecord,
  type TaskRecord,
  type UnitRecord,
} from './store.ts';
import type { Statements } from './transaction.ts';

export { readLiveObservation, type LiveObservation };

export type RunAvailability = 'absent' | 'uninitialized' | 'ready' | 'unreadable' | 'unsupported';

export interface RunMarker {
  readonly runId: string;
  readonly revision: number;
}

export interface CostTotals {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number | null;
}

export interface RunFacts {
  readonly marker: RunMarker;
  readonly run: RunRecord;
  readonly units: readonly UnitRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly guidance: readonly GuidanceRecord[];
  readonly attempts: readonly AttemptRecord[];
  readonly checkpoints: readonly CheckpointRecord[];
  readonly events: readonly EventRecord[];
  readonly totals: CostTotals;
}

const versionRow = z.object({ user_version: z.number() });
const unchangedRow = z.object({ id: z.string(), revision: z.number(), owner: z.string().nullable() });
const unreadableSqliteCodes = new Set([1, 3, 10, 11, 14, 26]);

export function readHeadMarker(db: Statements): (RunMarker & { readonly owner: string | null }) | null {
  const row = db.prepare(sql.READ_UNCHANGED).get();
  if (!row) return null;
  const parsed = unchangedRow.parse(row);
  return { runId: parsed.id, revision: parsed.revision, owner: parsed.owner };
}

export function runAvailability(file: string, busyTimeoutMs = 5000): RunAvailability {
  return readReadyRun(file, () => undefined, busyTimeoutMs).availability;
}

function summarizeCost(attempts: readonly AttemptRecord[]): CostTotals {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let priced = false;
  for (const attempt of attempts) {
    if (attempt.role) calls++;
    inputTokens += attempt.inputTokens ?? 0;
    outputTokens += attempt.outputTokens ?? 0;
    cacheRead += attempt.cacheRead ?? 0;
    cacheWrite += attempt.cacheWrite ?? 0;
    if (attempt.cost !== null) {
      cost += attempt.cost;
      priced = true;
    }
  }
  return { calls, inputTokens, outputTokens, cacheRead, cacheWrite, cost: priced ? cost : null };
}

export function readFacts(db: Statements): RunFacts | null {
  const rawRun = db.prepare(sql.READ_RUN).get();
  if (!rawRun) return null;
  const run = mapRun(rawRun);
  const unitDeps = readUnitDepsMap(db);
  const taskDeps = readTaskDepsMap(db);
  const units = db.prepare(sql.READ_UNITS).all().map(row => mapUnit(row, unitDeps));
  const tasks = db.prepare(sql.READ_TASKS).all().map(row => mapTask(row, taskDeps));
  const guidance = db.prepare(sql.READ_GUIDANCE).all().map(mapGuidance);
  const attempts = db.prepare(sql.READ_ATTEMPTS).all().map(mapAttempt);
  const checkpoints = db.prepare(sql.READ_CHECKPOINTS).all().map(mapCheckpoint);
  const events = db.prepare(sql.READ_EVENTS).all().map(mapEvent);
  return {
    marker: { runId: run.id, revision: run.revision },
    run,
    units,
    tasks,
    guidance,
    attempts,
    checkpoints,
    events,
    totals: summarizeCost(attempts),
  };
}

export function readAttemptById(db: Statements, attemptId: number): AttemptRecord | undefined {
  const row = db.prepare(sql.READ_ATTEMPT_BY_ID).get(attemptId);
  return row ? mapAttempt(row) : undefined;
}

export interface TaskCodeRecord {
  readonly id: string;
  readonly unitId: string;
  readonly description: string;
  readonly sources: readonly string[];
  readonly paths: readonly string[];
  readonly status: TaskRecord['status'];
  readonly baseCommit: string | null;
  readonly commitSha: string | null;
}

export interface TaskContext {
  readonly runId: string;
  readonly task: TaskCodeRecord;
}

export function readTaskContext(db: Statements, taskId: string): TaskContext | null {
  const head = readHeadMarker(db);
  if (!head) return null;
  const rawTask = db.prepare(sql.READ_TASK_BY_ID).get(taskId);
  if (!rawTask) return null;
  const task = mapTask(rawTask, new Map());
  return {
    runId: head.runId,
    task: {
      id: task.id,
      unitId: task.unitId,
      description: task.description,
      sources: task.sources,
      paths: task.paths,
      status: task.status,
      baseCommit: task.baseCommit,
      commitSha: task.commitSha,
    },
  };
}

const unitSourceRow = z.object({
  unit_id: z.string(),
  sources_json: z.string(),
  ranges_json: z.string().nullable(),
});
const stringArraySchema = z.array(z.string());
const sourceRangeArraySchema = z.array(sourceRange);

export function readUnitSourceOwnership(db: Statements): FileUnitOwnership[] {
  const byKey = new Map<string, { unitId: string; file: string; whole: boolean; ranges: { start: number; end: number }[] }>();
  for (const raw of db.prepare(sql.READ_UNIT_SOURCES).all()) {
    const row = unitSourceRow.parse(raw);
    const sources = stringArraySchema.parse(JSON.parse(row.sources_json));
    const ranges: SourceRange[] = row.ranges_json
      ? sourceRangeArraySchema.parse(JSON.parse(row.ranges_json))
      : [];
    for (const file of sources) {
      const key = `${row.unit_id}\0${file}`;
      let entry = byKey.get(key);
      if (!entry) {
        entry = { unitId: row.unit_id, file, whole: false, ranges: [] };
        byKey.set(key, entry);
      }
      const fileRanges = ranges.filter(range => range.path === file);
      if (!fileRanges.length) {
        entry.whole = true;
      } else {
        for (const r of fileRanges) entry.ranges.push({ start: r.start, end: r.end });
      }
    }
  }
  return [...byKey.values()].map(entry => ({
    unitId: entry.unitId,
    file: entry.file,
    ranges: entry.whole ? null : entry.ranges,
  }));
}

export interface LoreRunState {
  readonly ownership: readonly FileUnitOwnership[];
  readonly skippedPaths: readonly string[];
}

export interface CachedLoreRunState {
  readonly marker: RunMarker;
  readonly state: LoreRunState;
}

const EMPTY_LORE_RUN_STATE: LoreRunState = { ownership: [], skippedPaths: [] };

export function readReadyRun<T>(
  file: string,
  body: (db: DatabaseSync, marker: RunMarker & { readonly owner: string | null }) => T,
  busyTimeoutMs = 5000,
): { readonly availability: 'ready'; readonly value: T } | { readonly availability: Exclude<RunAvailability, 'ready'> } {
  if (!existsSync(file)) return { availability: 'absent' };
  try {
    using db = new DatabaseSync(file, { readOnly: true });
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.trunc(busyTimeoutMs))}`);
    const version = versionRow.parse(db.prepare(sql.READ_VERSION).get()).user_version;
    if (version === 0) {
      const present = db.prepare(sql.READ_SCHEMA_PRESENT).get();
      return { availability: present ? 'unsupported' : 'uninitialized' };
    }
    if (version !== SCHEMA_VERSION) return { availability: 'unsupported' };
    return snapshot(db, tx => {
      const marker = readHeadMarker(tx);
      if (!marker) return { availability: 'uninitialized' as const };
      return { availability: 'ready' as const, value: body(tx, marker) };
    });
  } catch (error) {
    if (isSqliteBusyError(error)) throw error;
    const code = sqliteErrorCode(error);
    if (code !== undefined && (code & 0xff) === 14 && !existsSync(file)) {
      return { availability: 'absent' };
    }
    if (error instanceof z.ZodError || (code !== undefined && unreadableSqliteCodes.has(code & 0xff))) {
      return { availability: 'unreadable' };
    }
    throw error;
  }
}

export function readLoreRunState(
  file: string,
  cached?: CachedLoreRunState | null,
  busyTimeoutMs = 5000,
): { readonly marker: RunMarker | null; readonly state: LoreRunState } {
  const res = readReadyRun(
    file,
    (tx, marker) => {
      if (cached && cached.marker.runId === marker.runId && cached.marker.revision === marker.revision) {
        return { marker: cached.marker, state: cached.state };
      }
      const rawRun = tx.prepare(sql.READ_RUN).get();
      const skippedPaths = rawRun ? mapRun(rawRun).skippedSources.map(item => item.path) : [];
      return {
        marker: { runId: marker.runId, revision: marker.revision },
        state: { ownership: readUnitSourceOwnership(tx), skippedPaths },
      };
    },
    busyTimeoutMs,
  );
  return res.availability === 'ready' ? res.value : { marker: null, state: EMPTY_LORE_RUN_STATE };
}

export function queryRun<T>(file: string, body: (db: DatabaseSync) => T): T {
  using db = reopen(file);
  return snapshot(db, body);
}
