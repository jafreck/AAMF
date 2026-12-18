/**
 * Entity persistence and query operations for run metadata, units, tasks,
 * attempts, safe points, and obligations.
 *
 * @module workspace/ledger/entities
 */

import { createHash } from 'node:crypto';
import { HEAD_PIN_HOLDER, recordUnitVersionOp, retainObjectsOp } from './objects.js';
import type { SQLInputValue } from 'node:sqlite';
import { namedMutation, type LedgerSql } from './sql.js';
import {
  UnitCertificateSchema,
  type ObligationRecord,
  type ObligationStatus,
  type SafePointRecord,
  type UnitCertificate,
} from '../../spec/contracts.js';
import { asRunId, asTaskId, asTreeOid, asUnitId, type RunId } from '../../spec/ids.js';
import {
  mapAttempt,
  mapObligation,
  mapRunMeta,
  mapSafePoint,
  mapTask,
  mapUnit,
  serializeObligationEvidence,
  type RawRow,
} from './mappers.js';
import type {
  AttemptRow,
  ListSafePointsFilter,
  RecordAttemptInput,
  ListAttemptsFilter,
  LedgerPage,
  RunMetaRow,
  TaskRow,
  UnitRow,
  UpsertTaskInput,
  UpsertUnitInput,
} from './types.js';

export function readRunMetaRow(db: LedgerSql): RunMetaRow | undefined {
  const row = db
    .prepare(`SELECT m.run_id, m.generation, m.plan_hash, m.status, m.status_reason, m.active_commit, m.created_at, m.updated_at
      FROM run_control c JOIN run_meta m ON m.run_id = c.run_id WHERE c.singleton = 1`)
    .get() as RawRow | undefined;
  return row ? mapRunMeta(row) : undefined;
}

export function initRunOp(
  db: LedgerSql,
  input: {
    readonly runId: RunId | string;
    readonly planHash: string;
    readonly activeCommit: string;
    readonly status?: string;
    readonly generation?: number;
  },
): RunMetaRow {
  const runId = asRunId(input.runId);
  const existing = readRunMetaRow(db);
  if (existing) {
    if (existing.runId !== runId) {
      throw new Error(`Ledger already initialized for runId=${existing.runId}, cannot open for runId=${runId}`);
    }
    return existing;
  }
  const now = new Date().toISOString();
  const generation = input.generation ?? 0;
  const status = input.status ?? 'running';
  db.prepare(
    `INSERT INTO run_meta (run_id, generation, plan_hash, status, active_commit, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(runId, generation, input.planHash, status, input.activeCommit, now, now);
  retainObjectsOp(db, HEAD_PIN_HOLDER, [input.activeCommit]);
  return {
    runId,
    generation,
    planHash: input.planHash,
    status,
    activeCommit: input.activeCommit,
    createdAt: now,
    updatedAt: now,
  };
}

const setRunStatus = namedMutation<{ runId: string; status: string; reason: string | null; recordedAt: string }>(
  `UPDATE run_meta SET status = $status, status_reason = $reason, updated_at = $recordedAt
    WHERE run_id = $runId AND (status IS NOT $status OR status_reason IS NOT $reason)`,
);

export function updateRunStatusOp(db: LedgerSql, runId: string, status: string, reason?: string): void {
  setRunStatus(db, { runId, status, reason: reason ?? null, recordedAt: new Date().toISOString() });
}

export function upsertUnitOp(db: LedgerSql, expectedGeneration: number, input: UpsertUnitInput): void {
  const unitId = asUnitId(input.unitId);
  const execution = input.execution;
  db.prepare(
    `INSERT INTO units (unit_id, generation, package_name, target_path, status, unit_version, unit_commit,
       execution_mode, execution_max_parallel_width, execution_zero_spine)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(unit_id) DO UPDATE SET
       generation = excluded.generation,
       package_name = excluded.package_name,
       target_path = excluded.target_path,
       status = excluded.status,
       unit_version = excluded.unit_version,
       unit_commit = excluded.unit_commit,
       certificate_id = NULL,
       execution_mode = CASE WHEN excluded.execution_mode IS NULL THEN units.execution_mode ELSE excluded.execution_mode END,
       execution_max_parallel_width = CASE WHEN excluded.execution_mode IS NULL
         THEN units.execution_max_parallel_width ELSE excluded.execution_max_parallel_width END,
       execution_zero_spine = CASE WHEN excluded.execution_mode IS NULL
         THEN units.execution_zero_spine ELSE excluded.execution_zero_spine END`,
  ).run(
    unitId,
    expectedGeneration,
    input.packageName ?? null,
    input.targetPath,
    input.status,
    input.unitVersion ?? 0,
    input.unitCommit ?? null,
    execution?.mode ?? null,
    execution ? Math.max(0, Math.round(execution.maxParallelWidth)) : null,
    execution?.zeroSpine ? 1 : 0,
  );
}

// Revalidating dependencies can change the certificate without changing the unit's commit or version.
function retainCertificate(db: LedgerSql, cert: UnitCertificate): number | bigint {
  const json = stringifyStructuredFacts(cert);
  const digest = createHash('sha256').update(json).digest('hex');
  const existing = db.prepare('SELECT id FROM certificate_revisions WHERE digest = ?').get(digest);
  if (existing) return Number(existing['id']);
  return db.prepare('INSERT INTO certificate_revisions(digest, cert_json) VALUES (?, ?)').run(digest, json).lastInsertRowid;
}

const setUnitCertificate = namedMutation<{
  unitId: string; generation: number; status: string; version: number; commitOid: string; certificate: number | bigint;
}>(`INSERT INTO units (unit_id, generation, target_path, status, unit_version, unit_commit, certificate_id)
    VALUES ($unitId, $generation, $unitId, $status, $version, $commitOid, $certificate)
    ON CONFLICT(unit_id) DO UPDATE SET generation = $generation, status = $status, unit_version = $version,
      unit_commit = $commitOid, certificate_id = $certificate
    WHERE (units.generation, units.certificate_id) IS NOT ($generation, $certificate)`);

export function recordUnitCertificateOp(db: LedgerSql, expectedGeneration: number, cert: UnitCertificate): void {
  const parsed = UnitCertificateSchema.parse(cert);
  recordUnitVersionOp(db, { unitId: parsed.unitId, version: parsed.unitVersion, commitOid: parsed.commitOid });
  setUnitCertificate(db, {
    unitId: parsed.unitId, generation: expectedGeneration, status: parsed.status, version: parsed.unitVersion,
    commitOid: parsed.commitOid, certificate: retainCertificate(db, parsed),
  });
}

export function upsertTaskOp(db: LedgerSql, expectedGeneration: number, input: UpsertTaskInput): void {
  const explicitWip =
    input.wipCompleted !== undefined
      ? (input.wipCompleted ? 1 : 0)
      : input.status === 'integrated'
        ? 0
        : null;
  db.prepare(
    `INSERT INTO tasks (
       task_id, unit_id, generation, owned_paths_json, depends_on_json,
       status, integrated_commit, authored_tree, last_attempt_id, wip_completed
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(task_id) DO UPDATE SET
       unit_id = excluded.unit_id,
       generation = excluded.generation,
       owned_paths_json = excluded.owned_paths_json,
       depends_on_json = excluded.depends_on_json,
       status = excluded.status,
       integrated_commit = excluded.integrated_commit,
       authored_tree = excluded.authored_tree,
       last_attempt_id = excluded.last_attempt_id,
       wip_completed = CASE WHEN ? IS NOT NULL THEN ? ELSE tasks.wip_completed END`,
  ).run(
    input.taskId,
    input.unitId,
    expectedGeneration,
    JSON.stringify([...input.ownedPaths]),
    JSON.stringify([...input.dependsOn]),
    input.status,
    input.integratedCommit ?? null,
    input.authoredTree ?? null,
    input.lastAttemptId ?? null,
    explicitWip ?? 0,
    explicitWip,
    explicitWip,
  );
}

export function markTaskWipCompletedOp(
  db: LedgerSql,
  taskId: string,
  unitId: string,
  completed = true,
): void {
  db.prepare(`UPDATE tasks SET wip_completed = ?1 WHERE task_id = ?2 AND unit_id = ?3 AND wip_completed <> ?1`).run(
    completed ? 1 : 0,
    taskId,
    unitId,
  );
}

export function recordAttemptOp(db: LedgerSql, expectedGeneration: number, input: RecordAttemptInput, sessionId?: string): void {
  const taskId = asTaskId(input.taskId);
  const baseTreeOid = asTreeOid(input.baseTreeOid);
  const authoredTree = input.authoredTree !== undefined ? asTreeOid(input.authoredTree) : null;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const diagnostic = input.diagnostic ? stringifyStructuredFacts(input.diagnostic) : null;
  if (sessionId === undefined || input.status === 'started') {
    const unitId = db.prepare('SELECT unit_id FROM tasks WHERE task_id = ?').get(taskId)?.['unit_id'];
    db.prepare(`INSERT INTO attempts
      (attempt_id, task_id, unit_id, generation, plan_id, base_commit, authored_tree, status, diagnostic_json, diagnostic_path, created_at, session_id)
      VALUES (?, ?, ?, ?, (SELECT active_plan_id FROM run_control WHERE singleton = 1), ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.attemptId, taskId, unitId ?? null, expectedGeneration, baseTreeOid, authoredTree,
        input.status, diagnostic, input.diagnosticPath ?? null, createdAt, sessionId ?? null);
  } else {
    const result = db.prepare(`UPDATE attempts SET authored_tree = ?, status = ?, diagnostic_json = ?, diagnostic_path = ?, ended_at = ?
      WHERE attempt_id = ? AND task_id = ? AND generation = ? AND session_id = ? AND status = 'started'`)
      .run(authoredTree, input.status, diagnostic, input.diagnosticPath ?? null, createdAt, input.attemptId, taskId, expectedGeneration, sessionId);
    if (result.changes !== 1) throw new Error(`No matching active task attempt ${input.attemptId}`);
  }
  db.prepare('UPDATE tasks SET last_attempt_id = ? WHERE task_id = ?').run(input.attemptId, taskId);
}

export function retainCertificateSet(db: LedgerSql, certs: readonly UnitCertificate[] | 'current'): number | bigint {
  const { lastInsertRowid: id } = certs === 'current'
    ? db.prepare('INSERT INTO certificate_sets(member_count) SELECT COUNT(certificate_id) FROM units').run()
    : db.prepare('INSERT INTO certificate_sets(member_count) VALUES (?)').run(certs.length);
  if (certs === 'current') {
    db.prepare(`INSERT INTO certificate_members(set_id, ordinal, certificate_id)
      SELECT ?, row_number() OVER (ORDER BY unit_id) - 1, certificate_id FROM units WHERE certificate_id IS NOT NULL`).run(id);
  } else {
    const link = db.prepare('INSERT INTO certificate_members(set_id, ordinal, certificate_id) VALUES (?, ?, ?)');
    certs.forEach((cert, index) => link.run(id, index, retainCertificate(db, UnitCertificateSchema.parse(cert))));
  }
  return id;
}

export function recordSafePointOp(
  db: LedgerSql, expectedGeneration: number, safePoint: Omit<SafePointRecord, 'unitCerts'> & { unitCerts: readonly UnitCertificate[] | 'current' },
): void {
  db.prepare('UPDATE safe_points SET active_line = 0, current_record = 0 WHERE name = ? AND current_record = 1')
    .run(safePoint.name);
  db.prepare(
    `INSERT INTO safe_points (name, generation, kind, commit_oid, tree_oid, certificate_set_id, created_at, active_line, current_record)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
  ).run(
    safePoint.name,
    expectedGeneration,
    safePoint.kind,
    safePoint.commitOid,
    safePoint.treeOid,
    retainCertificateSet(db, safePoint.unitCerts),
    safePoint.createdAt,
  );
}

export function clearPlanProjectionsOp(db: LedgerSql): void {
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM units').run();
  db.prepare(`DELETE FROM obligations WHERE kind = 'skeleton-placeholder'`).run();
}

export function upsertObligationOp(
  db: LedgerSql,
  expectedGeneration: number,
  obligation: ObligationRecord,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO obligations (
       obligation_id, kind, subject, target_path, owner_task_id, unit_id,
       status, evidence_tree, evidence_json, waiver_reason, generation, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(obligation_id) DO UPDATE SET
       kind = excluded.kind,
       subject = excluded.subject,
       target_path = excluded.target_path,
       owner_task_id = excluded.owner_task_id,
       unit_id = excluded.unit_id,
       status = excluded.status,
       evidence_tree = excluded.evidence_tree,
       evidence_json = excluded.evidence_json,
       waiver_reason = excluded.waiver_reason,
       generation = excluded.generation,
       updated_at = excluded.updated_at`,
  ).run(
    obligation.id,
    obligation.kind,
    obligation.subject,
    obligation.targetPath ?? null,
    obligation.ownerTaskId ?? null,
    obligation.unitId ?? null,
    obligation.status,
    obligation.evidenceTreeOid ?? null,
    serializeObligationEvidence(obligation.evidence, obligation.witness),
    obligation.waiverReason ?? null,
    expectedGeneration,
    now,
  );
}

export function deleteObligationOp(db: LedgerSql, obligationId: string): void {
  db.prepare('DELETE FROM obligations WHERE obligation_id = ?').run(obligationId);
}

export function getObligationRow(db: LedgerSql, obligationId: string): ObligationRecord | undefined {
  const row = db.prepare(`SELECT obligation_id, kind, subject, target_path, owner_task_id, unit_id, status,
    evidence_tree, evidence_json, waiver_reason FROM obligations WHERE obligation_id = ?`).get(obligationId);
  return row && mapObligation(row);
}

export function listSafePointRows(db: LedgerSql, filter?: ListSafePointsFilter): SafePointRecord[] {
  const clauses: string[] = ['current_record = 1'];
  const params: SQLInputValue[] = [];
  if (filter?.generation !== undefined) {
    clauses.push('generation = ?');
    params.push(filter.generation);
  }
  if (filter?.maxGeneration !== undefined) {
    clauses.push('generation <= ?');
    params.push(filter.maxGeneration);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT * FROM safe_points ${where} ORDER BY created_at ASC`,
    )
    .all(...params) as RawRow[];
  return rows.map((row) => mapSafePoint(db, row));
}

export function getSafePointRow(db: LedgerSql, name: string): SafePointRecord | undefined {
  const row = db
    .prepare('SELECT * FROM safe_points WHERE name = ? AND current_record = 1')
    .get(name) as RawRow | undefined;
  return row ? mapSafePoint(db, row) : undefined;
}

export function listUnitRows(db: LedgerSql, page?: LedgerPage): UnitRow[] {
  const rows = db
    .prepare(`SELECT * FROM current_units ORDER BY unit_id ASC ${page ? 'LIMIT ? OFFSET ?' : ''}`)
    .all(...(page ? [page.limit, page.offset] : [])) as RawRow[];
  return rows.map((row) => mapUnit(row));
}

export function getUnitRow(db: LedgerSql, unitId: string): UnitRow | undefined {
  const row = db
    .prepare('SELECT * FROM current_units WHERE unit_id = ?')
    .get(unitId) as RawRow | undefined;
  return row ? mapUnit(row) : undefined;
}

export function listTaskRows(
  db: LedgerSql,
  filter?: { readonly unitId?: string; readonly status?: string },
): TaskRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter?.unitId !== undefined) {
    clauses.push('unit_id = ?');
    params.push(filter.unitId);
  }
  if (filter?.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT task_id, unit_id, generation, owned_paths_json, depends_on_json,
              status, integrated_commit, authored_tree, last_attempt_id, wip_completed
       FROM tasks ${where} ORDER BY task_id ASC`,
    )
    .all(...params) as RawRow[];
  return rows.map((row) => mapTask(row));
}

export function getTaskRow(db: LedgerSql, taskId: string): TaskRow | undefined {
  const row = db
    .prepare(
      `SELECT task_id, unit_id, generation, owned_paths_json, depends_on_json,
              status, integrated_commit, authored_tree, last_attempt_id, wip_completed
       FROM tasks WHERE task_id = ?`,
    )
    .get(taskId) as RawRow | undefined;
  return row ? mapTask(row) : undefined;
}

export function listAttemptRows(db: LedgerSql, filter: ListAttemptsFilter = {}): AttemptRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  for (const [column, value] of [
    ['task_id', filter.taskId], ['unit_id', filter.unitId], ['session_id', filter.sessionId], ['generation', filter.generation],
  ] as const) {
    if (value !== undefined) {
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  if (filter.page) params.push(filter.page.limit, filter.page.offset);
  const rows = db.prepare(`SELECT * FROM attempts ${where} ORDER BY rowid ${filter.page ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`)
    .all(...params);
  return rows.map((row) => mapAttempt(row));
}

export function getLatestAttemptRow(db: LedgerSql, taskId: string, generation: number): AttemptRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM attempts
       WHERE task_id = ? AND generation = ? AND authored_tree IS NOT NULL AND status IN ('failed', 'passed')
       ORDER BY rowid DESC
       LIMIT 1`,
    )
    .get(taskId, generation) as RawRow | undefined;
  return row ? mapAttempt(row) : undefined;
}

export function listObligationRows(
  db: LedgerSql,
  filter?: { readonly status?: ObligationStatus; readonly unitId?: string; readonly page?: LedgerPage },
): ObligationRecord[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter?.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter?.unitId !== undefined) {
    clauses.push('unit_id = ?');
    params.push(filter.unitId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  if (filter?.page) params.push(filter.page.limit, filter.page.offset);
  const rows = db
    .prepare(
      `SELECT obligation_id, kind, subject, target_path, owner_task_id, unit_id, status,
              evidence_tree, evidence_json, waiver_reason
       FROM obligations ${where} ORDER BY obligation_id ASC ${filter?.page ? 'LIMIT ? OFFSET ?' : ''}`,
    )
    .all(...params) as RawRow[];
  return rows.map((row) => mapObligation(row));
}
import { stringifyStructuredFacts } from './structured-json.js';
