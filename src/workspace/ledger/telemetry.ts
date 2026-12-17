/**
 * Sessions, activity spans, invocation metering, merge metrics, and failure queries.
 *
 * @module workspace/ledger/telemetry
 */

import { randomUUID } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { JsonRecordSchema, parseJsonWithSchema } from '../ledger-schemas.js';
import { isPidAlive } from '../run-lock.js';
import { listAttemptRows, listTaskRows } from './entities.js';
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
  HeartbeatSessionOptions,
  InvocationLedgerRow,
  ListSpansFilter,
  MergeMetricsSnapshot,
  ReconcileDeadSessionsOptions,
  RecordInvocationInput,
  RunSessionRow,
  StartSessionInput,
  StartSpanInput,
} from './types.js';

export function writeInvocationOp(
  db: DatabaseSync,
  input: RecordInvocationInput,
  pending: boolean,
): void {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const createdMs = Date.parse(createdAt);
  const startedAt =
    input.startedAt
    ?? (!pending && Number.isFinite(createdMs)
      ? new Date(createdMs - Math.max(0, input.durationMs)).toISOString()
      : createdAt);
  const { changes } = db
    .prepare(
      `INSERT INTO invocations (
         id, generation, stage, role, task_id, unit_id, model, attempt,
         input_tokens, cached_tokens, output_tokens, cost_usd, duration_ms,
         transport_retries, status, error, session_id, started_at, created_at, requested_model,
         cache_write_tokens, usage_status, usage_by_model_json, pending
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         model = excluded.model, requested_model = COALESCE(excluded.requested_model, invocations.requested_model),
         input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens,
         cache_write_tokens = excluded.cache_write_tokens, output_tokens = excluded.output_tokens,
         cost_usd = excluded.cost_usd, duration_ms = excluded.duration_ms, transport_retries = excluded.transport_retries,
         usage_status = excluded.usage_status, usage_by_model_json = excluded.usage_by_model_json,
         status = excluded.status, error = excluded.error,
         session_id = COALESCE(invocations.session_id, excluded.session_id),
         started_at = COALESCE(invocations.started_at, invocations.created_at),
         created_at = excluded.created_at, pending = 0
       WHERE invocations.pending = 1 AND excluded.pending = 0 AND invocations.generation = excluded.generation`,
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
      input.durationMs,
      input.transportRetries,
      input.status,
      input.error ?? null,
      input.sessionId ?? null,
      startedAt,
      createdAt,
      input.requestedModel ?? null,
      input.cacheWriteTokens ?? null,
      input.usageStatus ?? null,
      input.usageByModel === undefined ? null : JSON.stringify(input.usageByModel),
      pending ? 1 : 0,
    );
  if (changes === 0) throw new Error(`Duplicate or mismatched invocation receipt: ${input.id}`);
}

export function listInvocationRows(db: DatabaseSync): InvocationLedgerRow[] {
  const rows = db.prepare('SELECT * FROM invocations ORDER BY created_at ASC').all() as RawRow[];
  return rows.map((row) => mapInvocation(row));
}

export function getTokenBudgetUsageRow(
  db: DatabaseSync,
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

export function startSessionOp(db: DatabaseSync, input: StartSessionInput): RunSessionRow {
  const startedAt = input.startedAt ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO run_sessions (
       session_id, generation, pid, hostname, command, from_safe_point,
       started_at, last_heartbeat_at, ended_at, exit_status, exit_reason,
       merge_wait_ms, rebase_retries, discarded_candidates
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'running', NULL, 0, 0, 0)`,
  ).run(
    input.sessionId,
    input.generation,
    input.pid,
    input.hostname,
    input.command,
    input.fromSafePoint ?? null,
    startedAt,
    startedAt,
  );
  return {
    sessionId: input.sessionId,
    generation: input.generation,
    pid: input.pid,
    hostname: input.hostname,
    command: input.command,
    ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
    startedAt,
    lastHeartbeatAt: startedAt,
    exitStatus: 'running',
    mergeWaitMs: 0,
    rebaseRetries: 0,
    discardedCandidates: 0,
  };
}

export function heartbeatSessionOp(
  db: DatabaseSync,
  sessionId: string,
  opts?: HeartbeatSessionOptions,
): void {
  const now = opts?.now ?? new Date().toISOString();
  if (opts?.mergeMetrics) {
    db.prepare(
      `UPDATE run_sessions
       SET last_heartbeat_at = ?,
           merge_wait_ms = ?,
           rebase_retries = ?,
           discarded_candidates = ?
       WHERE session_id = ? AND exit_status = 'running'`,
    ).run(
      now,
      Math.max(0, Math.round(opts.mergeMetrics.mergeQueueWaitMs)),
      Math.max(0, Math.round(opts.mergeMetrics.rebaseRetries)),
      Math.max(0, Math.round(opts.mergeMetrics.discardedCandidates)),
      sessionId,
    );
  } else {
    db.prepare(
      `UPDATE run_sessions
       SET last_heartbeat_at = ?
       WHERE session_id = ? AND exit_status = 'running'`,
    ).run(now, sessionId);
  }
}

export function interruptSpansOp(
  db: DatabaseSync,
  filter: 'session_id = ?' | 'generation < ?',
  value: string | number,
  endedAt: string,
): void {
  const spans = db
    .prepare(`SELECT span_id, started_at FROM activity_spans WHERE status = 'running' AND ${filter}`)
    .all(value);
  const interrupt = db.prepare(
    `UPDATE activity_spans SET status = 'interrupted', ended_at = ?, duration_ms = ? WHERE span_id = ?`,
  );
  for (const span of spans) {
    const start = str(span['started_at']);
    const end = endedAt >= start ? endedAt : start;
    interrupt.run(end, computeDurationMs(start, end), str(span['span_id']));
  }
}

export function endSessionOp(db: DatabaseSync, sessionId: string, input: EndSessionInput): void {
  const endedAt = input.endedAt ?? new Date().toISOString();
  if (input.mergeMetrics) {
    db.prepare(
      `UPDATE run_sessions
       SET exit_status = ?,
           exit_reason = ?,
           ended_at = ?,
           last_heartbeat_at = ?,
           merge_wait_ms = ?,
           rebase_retries = ?,
           discarded_candidates = ?
       WHERE session_id = ?`,
    ).run(
      input.status,
      input.reason ?? null,
      endedAt,
      endedAt,
      Math.max(0, Math.round(input.mergeMetrics.mergeQueueWaitMs)),
      Math.max(0, Math.round(input.mergeMetrics.rebaseRetries)),
      Math.max(0, Math.round(input.mergeMetrics.discardedCandidates)),
      sessionId,
    );
  } else {
    db.prepare(
      `UPDATE run_sessions
       SET exit_status = ?,
           exit_reason = ?,
           ended_at = ?,
           last_heartbeat_at = ?
       WHERE session_id = ?`,
    ).run(input.status, input.reason ?? null, endedAt, endedAt, sessionId);
  }
  interruptSpansOp(db, 'session_id = ?', sessionId, endedAt);
}

export function reconcileDeadSessionsOp(
  db: DatabaseSync,
  opts?: ReconcileDeadSessionsOptions,
): number {
  const localHost = opts?.localHostname ?? osHostname();
  const checkPidAlive = opts?.isPidAlive ?? isPidAlive;
  const runningRows = db
    .prepare(
      `SELECT session_id, pid, hostname, last_heartbeat_at
       FROM run_sessions
       WHERE exit_status = 'running'`,
    )
    .all() as RawRow[];

  const updateSessionStmt = db.prepare(
    `UPDATE run_sessions
     SET exit_status = 'crashed',
         ended_at = ?,
         exit_reason = 'Process exited unexpectedly'
     WHERE session_id = ?`,
  );
  let reconciled = 0;
  for (const row of runningRows) {
    const sid = str(row['session_id']);
    if (opts?.excludeSessionId !== undefined && sid === opts.excludeSessionId) {
      continue;
    }
    if (str(row['hostname']) !== localHost) {
      continue;
    }
    if (checkPidAlive(num(row['pid']))) {
      continue;
    }
    const endedAt = str(row['last_heartbeat_at']);
    updateSessionStmt.run(endedAt, sid);
    interruptSpansOp(db, 'session_id = ?', sid, endedAt);
    reconciled += 1;
  }
  return reconciled;
}

export function listSessionRows(db: DatabaseSync): RunSessionRow[] {
  const rows = db
    .prepare(
      `SELECT session_id, generation, pid, hostname, command, from_safe_point,
              started_at, last_heartbeat_at, ended_at, exit_status, exit_reason,
              merge_wait_ms, rebase_retries, discarded_candidates
       FROM run_sessions
       ORDER BY started_at ASC, rowid ASC`,
    )
    .all() as RawRow[];
  return rows.map((row) => mapSession(row));
}

export function getCumulativeMergeMetricsRow(db: DatabaseSync): MergeMetricsSnapshot {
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

export function startSpanOp(db: DatabaseSync, input: StartSpanInput): string {
  const spanId = input.spanId ?? randomUUID();
  const startedAt = input.startedAt ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO activity_spans (
       span_id, session_id, generation, parent_span_id, stage, kind, label,
       unit_id, task_id, invocation_id, status, started_at, ended_at, duration_ms, meta_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, ?)`,
  ).run(
    spanId,
    input.sessionId ?? null,
    input.generation,
    input.parentSpanId ?? null,
    input.stage,
    input.kind,
    input.label ?? null,
    input.unitId ?? null,
    input.taskId ?? null,
    input.invocationId ?? null,
    startedAt,
    input.meta !== undefined ? JSON.stringify(input.meta) : null,
  );
  return spanId;
}

export function endSpanOp(db: DatabaseSync, spanId: string, input: EndSpanInput): void {
  const endedAt = input.endedAt ?? new Date().toISOString();
  const existing = db
    .prepare('SELECT started_at, meta_json FROM activity_spans WHERE span_id = ?')
    .get(spanId) as RawRow | undefined;
  if (!existing) return;

  const startedAt = str(existing['started_at']);
  const durationMs = computeDurationMs(startedAt, endedAt);

  let nextMetaJson = optStr(existing['meta_json']) ?? null;
  if (input.meta !== undefined) {
    const prevMeta =
      nextMetaJson !== null
        ? parseJsonWithSchema(nextMetaJson, JsonRecordSchema, `activity_spans.meta_json (${spanId})`)
        : {};
    nextMetaJson = JSON.stringify({ ...prevMeta, ...input.meta });
  }

  db.prepare(
    `UPDATE activity_spans
     SET status = ?, ended_at = ?, duration_ms = ?, meta_json = ?
     WHERE span_id = ?`,
  ).run(input.status, endedAt, durationMs, nextMetaJson, spanId);
}

export function listSpanRows(db: DatabaseSync, filter?: ListSpansFilter): ActivitySpanRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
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
  const rows = db
    .prepare(
      `SELECT span_id, session_id, generation, parent_span_id, stage, kind, label,
              unit_id, task_id, invocation_id, status, started_at, ended_at, duration_ms, meta_json
       FROM activity_spans ${where}
       ORDER BY started_at ASC, rowid ASC`,
    )
    .all(...params) as RawRow[];
  return rows.map((row) => mapSpan(row));
}

export function getFailureSummary(db: DatabaseSync, generation?: number): FailureSummary {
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
