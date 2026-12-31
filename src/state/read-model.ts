import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isSqliteBusyError, sqliteErrorCode } from '../advisory-lock.ts';
import { sourceRange, type FileUnitOwnership, type GuidanceRecord, type SourceRange } from '../contracts.ts';
import { readLiveObservation, type LiveObservation } from './live.ts';
import { open, SCHEMA_VERSION, snapshot } from './schema.ts';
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

export interface StatusCounts {
  readonly total: number;
  readonly done: number;
  readonly inProgress: number;
  readonly paused: number;
  readonly failed: number;
  readonly pending: number;
}

export interface OracleTraceabilitySummary {
  readonly mappedCommunities: number;
  readonly totalCommunities: number;
  readonly mappedEntryPoints: number;
  readonly totalEntryPoints: number;
  readonly unmappedCommunities: readonly string[];
}

export interface OracleRunSummary {
  readonly action: 'reused' | 'built' | 'recertified' | null;
  readonly digest: string | null;
  readonly headCommit: string | null;
  readonly suites: StatusCounts;
  readonly totals: CostTotals;
  readonly negativeControlExitCode: number | null;
  readonly traceability: OracleTraceabilitySummary | null;
}

export interface RunSummary {
  readonly marker: RunMarker;
  readonly run: RunRecord;
  readonly units: StatusCounts;
  readonly tasks: StatusCounts;
  readonly totals: CostTotals;
  readonly activeCount: number;
  readonly oracle: OracleRunSummary | null;
  readonly checkpoints: readonly CheckpointRecord[];
  readonly activeGuidance: readonly GuidanceRecord[];
  readonly recentEvents: readonly EventRecord[];
}

export interface AttemptSummaryRecord {
  readonly id: number;
  readonly sessionId: string;
  readonly unitId: string | null;
  readonly taskId: string | null;
  readonly scope: AttemptRecord['scope'];
  readonly kind: AttemptRecord['kind'];
  readonly role: AttemptRecord['role'];
  readonly model: string | null;
  readonly promptHash: string | null;
  readonly baseCommit: string | null;
  readonly resultCommit: string | null;
  readonly status: AttemptRecord['status'];
  readonly summary: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly cost: number | null;
  readonly durationMs: number | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
}

export interface PageResult<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly hasMore: boolean;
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
const statusCountRow = z.object({ status: z.string(), count: z.number() });
const totalCountRow = z.object({ total: z.number() });
const unitIdRow = z.object({ id: z.string() });
const unitDepRow = z.object({ unit_id: z.string(), depends_on: z.string() });
const oracleAttemptTotalsRow = z.object({
  calls: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read: z.number(),
  cache_write: z.number(),
  cost: z.number().nullable(),
});
const oracleEventDetailSchema = z.object({
  action: z.enum(['reused', 'built', 'recertified']).optional(),
  oracleDigest: z.string().nullable().optional(),
  suites: z.number().int().nonnegative().optional(),
  negativeControlExitCode: z.number().int().nullable().optional(),
  traceability: z.object({
    mappedCommunities: z.number().int().nonnegative(),
    totalCommunities: z.number().int().nonnegative(),
    mappedEntryPoints: z.number().int().nonnegative(),
    totalEntryPoints: z.number().int().nonnegative(),
    unmappedCommunities: z.array(z.string()).default([]),
  }).nullable().optional(),
});
const costTotalsRow = z.object({
  calls: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read: z.number(),
  cache_write: z.number(),
  cost: z.number().nullable(),
  active_count: z.number(),
});
const attemptSummaryRow = z.object({
  id: z.number(),
  session_id: z.string(),
  unit_id: z.string().nullable(),
  task_id: z.string().nullable(),
  scope: z.enum(['setup', 'oracle', 'oracle-unit', 'unit', 'finalization']),
  kind: z.enum(['plan', 'plan-unit', 'replan', 'scaffold', 'task', 'check', 'repair', 'review', 'conflict', 'merge']),
  role: z.enum(['planner', 'worker', 'reviewer']).nullable(),
  model: z.string().nullable(),
  prompt_hash: z.string().nullable(),
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  status: z.enum(['running', 'passed', 'failed', 'paused', 'cancelled', 'interrupted']),
  summary: z.string().nullable(),
  input_tokens: z.number().nullable(),
  output_tokens: z.number().nullable(),
  cache_read: z.number().nullable(),
  cache_write: z.number().nullable(),
  cost: z.number().nullable(),
  duration_ms: z.number().nullable(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
});
const unreadableSqliteCodes = new Set([1, 3, 10, 11, 14, 26]);

function aggregateStatusCounts(rows: readonly unknown[]): StatusCounts {
  let total = 0;
  let done = 0;
  let inProgress = 0;
  let paused = 0;
  let failed = 0;
  let pending = 0;
  for (const raw of rows) {
    const { status, count } = statusCountRow.parse(raw);
    total += count;
    switch (status) {
      case 'done':
        done += count;
        break;
      case 'running':
      case 'verifying':
      case 'reviewing':
        inProgress += count;
        break;
      case 'paused':
        paused += count;
        break;
      case 'failed':
        failed += count;
        break;
      default:
        pending += count;
        break;
    }
  }
  return { total, done, inProgress, paused, failed, pending };
}

export function readCostTotals(db: Statements): CostTotals & { readonly activeCount: number } {
  const row = costTotalsRow.parse(db.prepare(sql.READ_COST_TOTALS).get());
  return {
    calls: row.calls,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheRead: row.cache_read,
    cacheWrite: row.cache_write,
    cost: row.cost,
    activeCount: row.active_count,
  };
}

export function parseOracleEventDetail(detail: unknown) {
  const parsed = oracleEventDetailSchema.safeParse(detail);
  return parsed.success ? parsed.data : null;
}

export function readRunSummary(db: Statements, recentEventLimit = 20): RunSummary | null {
  const rawRun = db.prepare(sql.READ_RUN).get();
  if (!rawRun) return null;
  const run = mapRun(rawRun);
  const units = aggregateStatusCounts(db.prepare(sql.READ_UNIT_STATUS_COUNTS).all());
  const tasks = aggregateStatusCounts(db.prepare(sql.READ_TASK_STATUS_COUNTS).all());
  const oracleSuites = aggregateStatusCounts(db.prepare(sql.READ_ORACLE_UNIT_STATUS_COUNTS).all());
  const oracleTotalsRow = oracleAttemptTotalsRow.parse(db.prepare(sql.READ_ORACLE_ATTEMPT_TOTALS).get());
  const rawOracleEvent = db.prepare(sql.READ_LATEST_ORACLE_EVENT).get();
  const oracleEvent = rawOracleEvent ? mapEvent(rawOracleEvent) : null;
  const oracleDetail = oracleEvent ? parseOracleEventDetail(oracleEvent.detail) : null;
  const hasOracleState = Boolean(
    run.oracleDigest
    || run.oracleHeadCommit
    || oracleSuites.total > 0
    || oracleTotalsRow.calls > 0
    || oracleEvent,
  );
  const oracle: OracleRunSummary | null = hasOracleState
    ? {
        action: oracleDetail?.action ?? null,
        digest: run.oracleDigest ?? oracleDetail?.oracleDigest ?? null,
        headCommit: run.oracleHeadCommit,
        suites: oracleSuites,
        totals: {
          calls: oracleTotalsRow.calls,
          inputTokens: oracleTotalsRow.input_tokens,
          outputTokens: oracleTotalsRow.output_tokens,
          cacheRead: oracleTotalsRow.cache_read,
          cacheWrite: oracleTotalsRow.cache_write,
          cost: oracleTotalsRow.cost,
        },
        negativeControlExitCode: oracleDetail?.negativeControlExitCode ?? null,
        traceability: oracleDetail?.traceability ?? null,
      }
    : null;
  const costRow = readCostTotals(db);
  const checkpoints = db.prepare(sql.READ_CHECKPOINTS).all().map(mapCheckpoint);
  const activeGuidance = db.prepare(sql.READ_ACTIVE_GUIDANCE_LIST).all().map(mapGuidance);
  const recentEvents = db.prepare(sql.READ_RECENT_EVENTS).all(recentEventLimit).reverse().map(mapEvent);
  return {
    marker: { runId: run.id, revision: run.revision },
    run,
    units,
    tasks,
    totals: {
      calls: costRow.calls,
      inputTokens: costRow.inputTokens,
      outputTokens: costRow.outputTokens,
      cacheRead: costRow.cacheRead,
      cacheWrite: costRow.cacheWrite,
      cost: costRow.cost,
    },
    activeCount: costRow.activeCount,
    oracle,
    checkpoints,
    activeGuidance,
    recentEvents,
  };
}

export function readUnitsList(db: Statements): UnitRecord[] {
  const deps = readUnitDepsMap(db);
  return db.prepare(sql.READ_UNITS).all().map(row => mapUnit(row, deps));
}

export function readTasksList(db: Statements): TaskRecord[] {
  const deps = readTaskDepsMap(db);
  return db.prepare(sql.READ_TASKS).all().map(row => mapTask(row, deps));
}

export function readGuidanceList(db: Statements): GuidanceRecord[] {
  return db.prepare(sql.READ_GUIDANCE).all().map(mapGuidance);
}

export function readCheckpointsList(db: Statements): CheckpointRecord[] {
  return db.prepare(sql.READ_CHECKPOINTS).all().map(mapCheckpoint);
}

export function readEventsList(db: Statements): EventRecord[] {
  return db.prepare(sql.READ_EVENTS).all().map(mapEvent);
}

export function readAttemptsList(db: Statements): AttemptRecord[] {
  return db.prepare(sql.READ_ATTEMPTS).all().map(mapAttempt);
}

export function readFailedAttempts(db: Statements): AttemptRecord[] {
  return db.prepare(sql.READ_FAILED_ATTEMPTS).all().map(mapAttempt);
}

function readUnitDepsForIds(db: Statements, unitIds: readonly string[]): Map<string, string[]> {
  const deps = new Map<string, string[]>();
  if (!unitIds.length) return deps;
  for (const raw of db.prepare(sql.READ_UNIT_DEPS_FOR_IDS).all(JSON.stringify(unitIds))) {
    const row = unitDepRow.parse(raw);
    const list = deps.get(row.unit_id);
    if (list) list.push(row.depends_on);
    else deps.set(row.unit_id, [row.depends_on]);
  }
  return deps;
}

export function readUnitsPage(
  db: Statements,
  options: { readonly status?: string; readonly limit?: number; readonly offset?: number } = {},
): PageResult<UnitRecord> {
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const status = options.status ?? null;
  const { total } = totalCountRow.parse(db.prepare(sql.READ_UNITS_COUNT).get(status, status));
  const rawRows = db.prepare(sql.READ_UNITS_PAGE).all(status, status, limit, offset);
  const deps = readUnitDepsForIds(db, rawRows.map(raw => unitIdRow.parse(raw).id));
  const items = rawRows.map(row => mapUnit(row, deps));
  return { items, total, hasMore: offset + items.length < total };
}

export function readAttemptsPage(
  db: Statements,
  options: {
    readonly unitId?: string;
    readonly taskId?: string;
    readonly status?: string;
    readonly limit?: number;
    readonly offset?: number;
  } = {},
): PageResult<AttemptSummaryRecord> {
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const unitId = options.unitId ?? null;
  const taskId = options.taskId ?? null;
  const status = options.status ?? null;
  const { total } = totalCountRow.parse(
    db.prepare(sql.READ_ATTEMPTS_COUNT).get(unitId, unitId, taskId, taskId, status, status),
  );
  const items = db.prepare(sql.READ_ATTEMPTS_PAGE)
    .all(unitId, unitId, taskId, taskId, status, status, limit, offset)
    .map(raw => {
      const row = attemptSummaryRow.parse(raw);
      return {
        id: row.id,
        sessionId: row.session_id,
        unitId: row.unit_id,
        taskId: row.task_id,
        scope: row.scope,
        kind: row.kind,
        role: row.role,
        model: row.model,
        promptHash: row.prompt_hash,
        baseCommit: row.base_commit,
        resultCommit: row.result_commit,
        status: row.status,
        summary: row.summary,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheRead: row.cache_read,
        cacheWrite: row.cache_write,
        cost: row.cost,
        durationMs: row.duration_ms,
        startedAt: row.started_at,
        endedAt: row.ended_at,
      };
    });
  return { items, total, hasMore: offset + items.length < total };
}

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
  const ownership: FileUnitOwnership[] = [];
  for (const raw of db.prepare(sql.READ_UNIT_SOURCES).all()) {
    const row = unitSourceRow.parse(raw);
    const sources = stringArraySchema.parse(JSON.parse(row.sources_json));
    const ranges: SourceRange[] = row.ranges_json
      ? sourceRangeArraySchema.parse(JSON.parse(row.ranges_json))
      : [];
    const rangesByFile = ranges.length ? Map.groupBy(ranges, range => range.path) : undefined;
    for (const file of sources) {
      const fileRanges = rangesByFile?.get(file);
      ownership.push({
        unitId: row.unit_id,
        file,
        ranges: fileRanges?.length ? fileRanges.map(r => ({ start: r.start, end: r.end })) : null,
      });
    }
  }
  return ownership;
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
  using db = open(file, true);
  return snapshot(db, body);
}
