import { stringifyStructuredFacts } from './structured-json.js';
/**
 * Sessions, activity spans, invocation metering, merge metrics, and failure queries.
 *
 * @module workspace/ledger/telemetry
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import type { LedgerSql } from './sql.js';
import { JsonRecordSchema, parseJsonWithSchema } from '../ledger-schemas.js';
import { listAttemptRows, listTaskRows, updateRunStatusOp } from './entities.js';
import { listGateResultRows } from './gates-and-flows.js';
import {
  computeDurationMs,
  mapInvocation,
  mapSession,
  mapSpan,
  num,
  optStr,
  str,
  type RawRow,
} from './mappers.js';
import type {
  ActivitySpanRow,
  EndSessionInput,
  EndSpanInput,
  FailureSummary,
  InvocationLedgerRow,
  ListSpansFilter,
  ListInvocationsFilter,
  MergeMetricsSnapshot,
  RecordInvocationInput,
  RunSessionRow,
  RunMetaRow,
  StartSessionInput,
  StartSpanInput,
} from './types.js';

export function writeInvocationOp(
  db: LedgerSql,
  input: RecordInvocationInput,
  pending: boolean,
): void {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const dispatchedAt = input.dispatchedAt ?? (pending ? createdAt : null);
  const { changes } = db
    .prepare(
      `INSERT INTO invocations (
         id, generation, stage, role, task_id, unit_id, model, attempt,
         input_tokens, cached_tokens, output_tokens, cost_usd, duration_ms,
         transport_retries, status, error, session_id, dispatched_at, started_at, registered_at, created_at, requested_model,
         cache_write_tokens, usage_status, usage_by_model_json, transcript_path, span_id, attempt_id, dispatch_json, measurement_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         model = excluded.model, requested_model = COALESCE(excluded.requested_model, invocations.requested_model),
         input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens,
         cache_write_tokens = excluded.cache_write_tokens, output_tokens = excluded.output_tokens,
         cost_usd = excluded.cost_usd, duration_ms = excluded.duration_ms, transport_retries = excluded.transport_retries,
         usage_status = excluded.usage_status, usage_by_model_json = excluded.usage_by_model_json,
         measurement_json = excluded.measurement_json,
         status = excluded.status, error = excluded.error,
         started_at = COALESCE(excluded.started_at, invocations.started_at), created_at = excluded.created_at
       WHERE invocations.status = 'pending' AND excluded.status <> 'pending'
         AND invocations.generation = excluded.generation
         AND invocations.session_id IS excluded.session_id
         AND invocations.stage = excluded.stage AND invocations.role = excluded.role
         AND invocations.task_id IS excluded.task_id AND invocations.unit_id IS excluded.unit_id
         AND invocations.span_id IS excluded.span_id
         AND invocations.attempt_id IS excluded.attempt_id
         AND invocations.dispatch_json IS excluded.dispatch_json
         AND invocations.attempt = excluded.attempt`,
    )
    .run(
      input.id,
      input.generation,
      input.stage,
      input.role,
      input.taskId ?? null,
      input.unitId ?? null,
      input.model,
      input.attempt,
      input.inputTokens,
      input.cachedTokens,
      input.outputTokens,
      input.costUsd,
      pending ? null : input.durationMs,
      input.transportRetries,
      pending ? 'pending' : input.status,
      pending ? null : input.error ?? null,
      input.sessionId ?? null,
      dispatchedAt,
      input.startedAt ?? null,
      createdAt,
      createdAt,
      input.requestedModel ?? null,
      input.cacheWriteTokens ?? null,
      input.usageStatus ?? null,
      input.usageByModel === undefined ? null : JSON.stringify(input.usageByModel),
      input.transcriptPath ?? null,
      input.spanId ?? null,
      input.attemptId ?? null,
      input.dispatch ? JSON.stringify(input.dispatch) : null,
      input.measurement ? JSON.stringify(input.measurement) : null,
    );
  if (changes === 0) throw new LedgerFactError(`Duplicate or mismatched invocation receipt: ${input.id}`);
}

export function listInvocationRows(db: LedgerSql, filter: ListInvocationsFilter = {}): InvocationLedgerRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  for (const [column, value] of [
    ['id', filter.id], ['generation', filter.generation], ['stage', filter.stage], ['unit_id', filter.unitId],
    ['task_id', filter.taskId], ['session_id', filter.sessionId], ['span_id', filter.spanId],
  ] as const) {
    if (value !== undefined) {
      clauses.push(`${column} = ?`);
      params.push(value);
    }
    if (filter.lifecycle) {
      clauses.push('span_id IN (SELECT span_id FROM activity_spans WHERE kind = ? AND unit_id = ? AND task_id IS NULL)');
      params.push(filter.lifecycle.kind, filter.lifecycle.unitId);
    }
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const order = filter.chronological ? 'created_at DESC, id DESC' : filter.page ? 'rowid DESC' : 'rowid ASC';
  if (filter.page) params.push(filter.page.limit, filter.page.offset);
  const rows = db.prepare(`SELECT * FROM invocations ${where} ORDER BY ${order}
    ${filter.page ? 'LIMIT ? OFFSET ?' : ''}`).all(...params);
  return rows.map((row) => mapInvocation(row));
}

export function getTokenBudgetUsageRow(
  db: LedgerSql,
): { totalTokens: number; incompleteInvocations: number } {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
              COUNT(*) FILTER (WHERE usage_status IS NOT 'complete') AS incomplete_invocations
       FROM invocations`,
    )
    .get()!;
  return {
    totalTokens: num(row['total_tokens']),
    incompleteInvocations: num(row['incomplete_invocations']),
  };
}

export function claimSessionOp(db: LedgerSql, runId: string, meta: RunMetaRow | undefined, input: StartSessionInput): RunSessionRow {
  const control = db.prepare('SELECT run_id, owner_session_id FROM run_control WHERE singleton = 1').get();
  const identity = optStr(control?.['run_id']);
  if (identity !== undefined && identity !== runId) throw new Error(`Ledger belongs to run ${identity}, not ${runId}`);
  const generation = meta?.generation ?? 0;
  if (input.generation !== generation) throw new StaleGenerationError(input.generation, generation);
  const row = startSessionOp(db, input, optStr(control?.['owner_session_id']));
  db.prepare('UPDATE run_control SET run_id = ?, owner_session_id = ? WHERE singleton = 1').run(runId, input.sessionId);
  if (meta && (input.command === 'run' || input.command === 'resume')) updateRunStatusOp(db, meta.runId, 'running');
  return row;
}

function startSessionOp(
  db: LedgerSql,
  input: StartSessionInput,
  previousSessionId?: string,
): RunSessionRow {
  const startedAt = input.startedAt ?? new Date().toISOString();
  let pauseBeforeMs: number | undefined;
  if (previousSessionId !== undefined) {
    const previousEnd = optStr(db.prepare('SELECT ended_at FROM run_sessions WHERE session_id = ?').get(previousSessionId)?.['ended_at']);
    if (previousEnd !== undefined) pauseBeforeMs = computeDurationMs(previousEnd, startedAt) || undefined;
    db.prepare(
      `UPDATE run_sessions SET exit_status = 'interrupted', interrupted_at = ?,
       exit_reason = 'Ownership handed off before terminal persistence'
       WHERE session_id = ? AND exit_status = 'running'`,
    ).run(startedAt, previousSessionId);
    interruptExecutionOp(db, 'session_id = ?', previousSessionId, startedAt);
  }
  db.prepare(
    `INSERT INTO run_sessions (
       session_id, generation, pid, hostname, command, from_safe_point,
       started_at, ended_at, exit_status, exit_reason, previous_session_id, pause_before_ms, configuration_json,
       merge_wait_ms, rebase_retries, discarded_candidates
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'running', NULL, ?, ?, ?, 0, 0, 0)`,
  ).run(
    input.sessionId,
    input.generation,
    input.pid,
    input.hostname,
    input.command,
    input.fromSafePoint ?? null,
    startedAt,
    previousSessionId ?? null,
    pauseBeforeMs ?? null,
    input.configuration === undefined ? null : JSON.stringify(input.configuration),
  );
  return {
    sessionId: input.sessionId,
    generation: input.generation,
    pid: input.pid,
    hostname: input.hostname,
    command: input.command,
    ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
    startedAt,
    ...(pauseBeforeMs !== undefined ? { pauseBeforeMs } : {}),
    ...(previousSessionId !== undefined ? { previousSessionId } : {}),
    ...(input.configuration !== undefined ? { configuration: input.configuration } : {}),
    exitStatus: 'running',
    mergeWaitMs: 0,
    rebaseRetries: 0,
    discardedCandidates: 0,
  };
}

export function recordSessionMergeMetricsOp(
  db: LedgerSql,
  sessionId: string,
  metrics: MergeMetricsSnapshot,
): void {
  db.prepare(`UPDATE run_sessions SET merge_wait_ms = ?1, rebase_retries = ?2, discarded_candidates = ?3
    WHERE session_id = ?4 AND exit_status = 'running'
      AND (merge_wait_ms, rebase_retries, discarded_candidates) IS NOT (?1, ?2, ?3)`)
    .run(Math.round(metrics.mergeQueueWaitMs), metrics.rebaseRetries, metrics.discardedCandidates, sessionId);
}

export function interruptExecutionOp(
  db: LedgerSql,
  filter: 'session_id = ?' | 'generation < ?',
  value: string | number,
  recordedAt: string,
): void {
  db.prepare(
    `UPDATE activity_spans SET status = 'interrupted', interrupted_at = ? WHERE status = 'running' AND ${filter}`,
  ).run(recordedAt, value);
  db.prepare(
    `UPDATE invocations SET status = 'interrupted', interrupted_at = ?, usage_status = 'unavailable' WHERE status = 'pending' AND ${filter}`,
  ).run(recordedAt, value);
  db.prepare(
    `UPDATE verification_runs SET status = 'interrupted', interrupted_at = ? WHERE status = 'started' AND ${filter}`,
  ).run(recordedAt, value);
  db.prepare(
    `UPDATE attempts SET status = 'interrupted', interrupted_at = ? WHERE status = 'started' AND ${filter}`,
  ).run(recordedAt, value);
}

export function endSessionOp(db: LedgerSql, sessionId: string, input: EndSessionInput): void {
  const endedAt = input.endedAt ?? new Date().toISOString();
  const row = db.prepare('SELECT started_at FROM run_sessions WHERE session_id = ?').get(sessionId);
  if (!row) throw new LedgerFactError(`Cannot end unknown session ${sessionId}`);
  const { mergeMetrics } = input;
  db.prepare(`UPDATE run_sessions SET exit_status = ?, exit_reason = ?, ended_at = ?, duration_ms = ?,
    merge_wait_ms = COALESCE(?, merge_wait_ms), rebase_retries = COALESCE(?, rebase_retries),
    discarded_candidates = COALESCE(?, discarded_candidates)
    WHERE session_id = ?`).run(
    input.status, input.reason ?? null, endedAt, computeDurationMs(str(row['started_at']), endedAt),
    mergeMetrics ? Math.max(0, Math.round(mergeMetrics.mergeQueueWaitMs)) : null,
    mergeMetrics ? Math.max(0, Math.round(mergeMetrics.rebaseRetries)) : null,
    mergeMetrics ? Math.max(0, Math.round(mergeMetrics.discardedCandidates)) : null,
    sessionId,
  );
  interruptExecutionOp(db, 'session_id = ?', sessionId, endedAt);
}

export function listSessionRows(db: LedgerSql): RunSessionRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM run_sessions
       ORDER BY rowid ASC`,
    )
    .all() as RawRow[];
  return rows.map((row) => mapSession(row));
}

export function getCumulativeMergeMetricsRow(db: LedgerSql): MergeMetricsSnapshot {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(merge_wait_ms), 0) AS merge_wait_ms,
              COALESCE(SUM(rebase_retries), 0) AS rebase_retries,
              COALESCE(SUM(discarded_candidates), 0) AS discarded_candidates
       FROM run_sessions`,
    )
    .get() as RawRow | undefined;
  if (!row) {
    return { mergeQueueWaitMs: 0, rebaseRetries: 0, discardedCandidates: 0 };
  }
  return {
    mergeQueueWaitMs: num(row['merge_wait_ms'] ?? 0),
    rebaseRetries: num(row['rebase_retries'] ?? 0),
    discardedCandidates: num(row['discarded_candidates'] ?? 0),
  };
}

export function startSpanOp(db: LedgerSql, input: StartSpanInput): string {
  const parent = input.parentSpanId === undefined ? undefined : db.prepare(
    `SELECT round_span_id FROM activity_spans
     WHERE span_id = ? AND session_id IS ? AND generation = ? AND stage = ? AND status = 'running'`,
  ).get(input.parentSpanId, input.sessionId ?? null, input.generation, input.stage);
  if (input.parentSpanId !== undefined && parent === undefined) {
    throw new LedgerFactError(`Unknown or mismatched parent span: ${input.parentSpanId}`);
  }
  const previous = input.previousSpanId === undefined ? undefined : db.prepare(
    `SELECT round_span_id FROM activity_spans WHERE span_id = ? AND stage = ? AND kind = ? AND generation = ? AND status <> 'running'`,
  ).get(input.previousSpanId, input.stage, input.kind, input.generation);
  if (input.previousSpanId !== undefined && previous === undefined) {
    throw new LedgerFactError(`Unknown or incompatible previous execution: ${input.previousSpanId}`);
  }
  const spanId = input.spanId ?? randomUUID();
  const roundSpanId = (input.stage === 4 || input.stage === 5) && input.kind === `stage${input.stage}-round`
    ? spanId : optStr(parent?.['round_span_id']) ?? optStr(previous?.['round_span_id']);
  const startedAt = input.startedAt ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO activity_spans (
       span_id, session_id, generation, plan_id, parent_span_id, previous_span_id, round_span_id, stage, kind, label,
       unit_id, task_id, status, started_at, ended_at, duration_ms, meta_json
     ) VALUES (?, ?, ?, (SELECT active_plan_id FROM run_control WHERE singleton = 1), ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, ?)`,
  ).run(
    spanId,
    input.sessionId ?? null,
    input.generation,
    input.parentSpanId ?? null,
    input.previousSpanId ?? null,
    roundSpanId ?? null,
    input.stage,
    input.kind,
    input.label ?? null,
    input.unitId ?? null,
    input.taskId ?? null,
    startedAt,
    input.meta !== undefined ? stringifyStructuredFacts(input.meta) : null,
  );
  return spanId;
}

export function endSpanOp(
  db: LedgerSql,
  spanId: string,
  input: EndSpanInput,
  sessionId?: string,
  generation?: number,
): void {
  const endedAt = input.endedAt ?? new Date().toISOString();
  const existing = db
    .prepare(`SELECT started_at, meta_json FROM activity_spans
      WHERE span_id = ? AND session_id IS ? AND (? IS NULL OR generation = ?) AND status = 'running'`)
    .get(spanId, sessionId ?? null, generation ?? null, generation ?? null) as RawRow | undefined;
  if (!existing) throw new LedgerFactError(`No matching open span: ${spanId}`);

  const startedAt = str(existing['started_at']);
  const durationMs = computeDurationMs(startedAt, endedAt);

  let nextMetaJson = optStr(existing['meta_json']) ?? null;
  if (input.meta !== undefined) {
    const prevMeta =
      nextMetaJson !== null
        ? parseJsonWithSchema(nextMetaJson, JsonRecordSchema, `activity_spans.meta_json (${spanId})`)
        : {};
    nextMetaJson = stringifyStructuredFacts({ ...prevMeta, ...input.meta });
  }

  db.prepare(
    `UPDATE activity_spans
     SET status = ?, ended_at = ?, duration_ms = ?, meta_json = ?
     WHERE span_id = ?`,
  ).run(input.status, endedAt, durationMs, nextMetaJson, spanId);
  db.prepare(`UPDATE attempts SET status = ?, ended_at = ?
    WHERE attempt_id = ? AND status = 'started'`)
    .run(input.status === 'ok' ? 'not-accepted' : input.status, endedAt, spanId);
}

export function listSpanRows(db: LedgerSql, filter?: ListSpansFilter): ActivitySpanRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter?.spanId !== undefined) {
    clauses.push('span_id = ?');
    params.push(filter.spanId);
  }
  if (filter?.kind !== undefined) {
    clauses.push('kind = ?');
    params.push(filter.kind);
  }
  if (filter?.generation !== undefined) {
    clauses.push('generation = ?');
    params.push(filter.generation);
  }
  if (filter?.stage !== undefined) {
    clauses.push('stage = ?');
    params.push(filter.stage);
  }
  if (filter?.unitId !== undefined) {
    clauses.push('unit_id = ?');
    params.push(filter.unitId);
  }
  if (filter?.taskId !== undefined) {
    clauses.push('task_id = ?');
    params.push(filter.taskId);
  }
  if (filter?.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter?.sessionId !== undefined) {
    clauses.push('session_id = ?');
    params.push(filter.sessionId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  if (filter?.page) params.push(filter.page.limit, filter.page.offset);
  const rows = db
    .prepare(
      `SELECT *
       FROM activity_spans ${where}
       ORDER BY rowid ${filter?.page && !filter.ascending ? 'DESC' : 'ASC'} ${filter?.page ? 'LIMIT ? OFFSET ?' : ''}`,
    )
    .all(...params) as RawRow[];
  return rows.map((row) => mapSpan(row));
}

export function getFailureSummary(db: LedgerSql, generation?: number): FailureSummary {
  const failedTasks = listTaskRows(db, { status: 'failed' }).filter(
    (t) => generation === undefined || t.generation === generation,
  );
  const failedAttempts = listAttemptRows(db).filter(
    (a) => a.status === 'failed' && (generation === undefined || a.generation === generation),
  );
  const failedGates = listGateResultRows(db, { generation }).filter((g) => !g.passed);
  const failedInvocations: InvocationLedgerRow[] = [];
  const unsettledInvocations: FailureSummary['unsettledInvocations'] = [];
  for (const inv of listInvocationRows(db)) {
    if (generation !== undefined && inv.generation !== generation) continue;
    if (inv.pending) {
      const { error: _provisionalError, ...receipt } = inv;
      unsettledInvocations.push({ ...receipt, status: 'unsettled' });
    } else if (inv.status !== 'ok') {
      failedInvocations.push(inv);
    }
  }
  return { failedTasks, failedAttempts, failedGates, failedInvocations, unsettledInvocations };
}
import { LedgerFactError, StaleGenerationError } from './types.js';
