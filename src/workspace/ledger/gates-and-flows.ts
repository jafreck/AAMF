/**
 * Gate results, flow checkpoints, stage outputs, and Stage 4 pending handoffs.
 *
 * @module workspace/ledger/gates-and-flows
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  GateFindingSchema,
  Stage4PendingSerialHandoffSchema,
  type Stage4PendingSerialHandoff,
} from '../../spec/contracts.js';
import {
  FlowSnapshotPayloadSchema,
  StageOutputPayloadSchema,
  parseJsonWithSchema,
} from '../ledger-schemas.js';
import {
  mapGateResult,
  mapGateResultSummary,
  num,
  optStr,
  str,
  type RawRow,
} from './mappers.js';
import type {
  FlowSnapshotRow,
  FlowStatusSummary,
  GateResultRow,
  GateResultSummaryRow,
  RecordGateResultInput,
  ListGateResultsFilter,
} from './types.js';

export function recordGateResultOp(
  db: DatabaseSync,
  expectedGeneration: number,
  input: RecordGateResultInput,
): void {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));
  const findings = input.findings.map((f) => GateFindingSchema.parse(f));
  const evidence = input.evidence === undefined ? undefined
    : Object.fromEntries(Object.entries(input.evidence).filter(([key]) =>
      key !== 'verificationRunId' && key !== 'verificationProfileId' && key !== 'runPassed' && key !== 'coldCertified'));
  db.prepare(
    `INSERT INTO gate_results (
       id, generation, stage, span_id, verification_id, scope_kind, scope_id, unit_id, gate_name, tree_oid,
       passed, findings_json, evidence_json, deferred, deferral_reason,
       duration_ms, session_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    expectedGeneration,
    input.stage ?? null,
    input.spanId ?? null,
    input.verificationId ?? null,
    input.scopeKind,
    input.scopeId,
    input.unitId ?? null,
    input.gateName,
    input.treeOid,
    input.passed ? 1 : 0,
    JSON.stringify(findings),
    evidence ? stringifyStructuredFacts(evidence) : null,
    input.deferred ? 1 : 0,
    input.deferralReason ?? null,
    durationMs,
    input.sessionId ?? null,
    createdAt,
  );
}

export function listGateResultRows(
  db: DatabaseSync,
  filter: ListGateResultsFilter = {},
): GateResultRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  for (const [column, value] of [
    ['scope_kind', filter.scopeKind], ['scope_id', filter.scopeId], ['generation', filter.generation],
    ['tree_oid', filter.treeOid], ['stage', filter.stage], ['session_id', filter.sessionId], ['span_id', filter.spanId], ['unit_id', filter.unitId],
  ] as const) {
    if (value !== undefined) {
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  if (filter.page) params.push(filter.page.limit, filter.page.offset);
  const rows = db
    .prepare(
      `SELECT gate_results.*,
        (SELECT profile_id FROM verification_runs WHERE id = gate_results.verification_id) AS execution_profile_id,
        (SELECT status FROM verification_runs WHERE id = gate_results.verification_id) AS execution_status
       FROM gate_results ${where} ORDER BY rowid ${filter.page ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`,
    )
    .all(...params) as RawRow[];
  return rows.map(mapGateResult);
}

export function listGateResultSummaryRows(
  db: DatabaseSync,
  filter?: {
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly generation?: number;
  },
): GateResultSummaryRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter?.scopeKind !== undefined) {
    clauses.push('scope_kind = ?');
    params.push(filter.scopeKind);
  }
  if (filter?.scopeId !== undefined) {
    clauses.push('scope_id = ?');
    params.push(filter.scopeId);
  }
  if (filter?.generation !== undefined) {
    clauses.push('generation = ?');
    params.push(filter.generation);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, generation, stage, span_id, verification_id, scope_kind, scope_id, gate_name, tree_oid,
              passed, deferred, deferral_reason,
              duration_ms, session_id, created_at,
              CASE WHEN passed = 0 AND json_valid(findings_json)
                THEN COALESCE(json_array_length(findings_json), 0)
                ELSE 0
              END AS finding_count,
              CASE WHEN passed = 0 AND json_valid(findings_json)
                THEN json_extract(findings_json, '$[0].message')
                ELSE NULL
              END AS first_finding_message
       FROM gate_results ${where} ORDER BY rowid ASC`,
    )
    .all(...params) as RawRow[];
  return rows
    .map((row) => mapGateResultSummary(row))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function saveFlowSnapshotOp(
  db: DatabaseSync,
  expectedGeneration: number,
  flowId: string,
  snapshot: unknown,
): void {
  if (snapshot && typeof snapshot === 'object' && 'completedExecutionIds' in snapshot && Array.isArray(snapshot.completedExecutionIds)) {
    const raw = snapshot as { completedExecutionIds: readonly unknown[]; outputs?: unknown; executionOutputs?: unknown };
    const outputs = raw.outputs && typeof raw.outputs === 'object' ? raw.outputs as Record<string, unknown> : {};
    const executionOutputs = raw.executionOutputs && typeof raw.executionOutputs === 'object' ? raw.executionOutputs as Record<string, unknown> : {};
    for (const id of raw.completedExecutionIds) {
      if (typeof id !== 'string' || !id.startsWith(`${flowId}/stage`)) continue;
      const stage = id.slice(flowId.length + 1);
      const value = outputs[stage] ?? executionOutputs[id] ?? outputs[id];
      if (value === undefined) continue;
      db.prepare(`INSERT INTO stage_outputs (flow_id, stage_id, generation, output_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(flow_id, stage_id) DO UPDATE SET generation = excluded.generation, output_json = excluded.output_json`)
        .run(flowId, stage, expectedGeneration, stringifyStructuredFacts(value));
    }
  }
  db.prepare(
    `INSERT INTO flow_snapshots (flow_id, generation, snapshot_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(flow_id) DO UPDATE SET
       generation = excluded.generation,
       snapshot_json = excluded.snapshot_json,
       updated_at = excluded.updated_at`,
  ).run(flowId, expectedGeneration, stringifyStructuredFacts(snapshot), new Date().toISOString());
}

export function deleteFlowSnapshotOp(db: DatabaseSync, flowId: string): void {
  db.prepare('DELETE FROM flow_snapshots WHERE flow_id = ?').run(flowId);
}

export function saveStage4PendingHandoffOp(
  db: DatabaseSync,
  expectedGeneration: number,
  handoff: Omit<Stage4PendingSerialHandoff, 'generation' | 'updatedAt' | 'blockedFindings'> & {
    readonly blockedFindings: readonly Stage4PendingSerialHandoff['blockedFindings'][number][];
    readonly updatedAt?: string;
  },
): Stage4PendingSerialHandoff {
  const record: Stage4PendingSerialHandoff = Stage4PendingSerialHandoffSchema.parse({
    ...handoff,
    generation: expectedGeneration,
    updatedAt: handoff.updatedAt ?? new Date().toISOString(),
  });
  db.prepare(
    `INSERT INTO stage4_pending_handoffs (
       scope_label, generation, source_round, base_tree_oid, handoff_json, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_label) DO UPDATE SET
       generation = excluded.generation,
       source_round = excluded.source_round,
       base_tree_oid = excluded.base_tree_oid,
       handoff_json = excluded.handoff_json,
       updated_at = excluded.updated_at`,
  ).run(
    record.scopeLabel,
    record.generation,
    record.sourceRound,
    record.baseTreeOid,
    JSON.stringify(record),
    record.updatedAt,
  );
  return record;
}

export function clearStage4PendingHandoffOp(db: DatabaseSync, scopeLabel: string): void {
  db.prepare('DELETE FROM stage4_pending_handoffs WHERE scope_label = ?').run(scopeLabel);
}

export function getStageOutputsMap(db: DatabaseSync, flowId: string, generation: number): Record<string, unknown> {
  const rows = db
    .prepare('SELECT stage_id, output_json FROM stage_outputs WHERE flow_id = ? AND generation = ?')
    .all(flowId, generation) as RawRow[];
  return Object.fromEntries(rows.map((row) => {
    const stageId = str(row['stage_id']);
    return [
      stageId,
      parseJsonWithSchema(
        str(row['output_json']),
        StageOutputPayloadSchema,
        `stage_outputs.output_json (${flowId}/${stageId})`,
      ),
    ];
  }));
}

export function getFlowSnapshotRow(
  db: DatabaseSync,
  flowId: string,
  onWarn?: (message: string) => void,
): FlowSnapshotRow | undefined {
  const row = db
    .prepare('SELECT flow_id, generation, snapshot_json, updated_at FROM flow_snapshots WHERE flow_id = ?')
    .get(flowId) as RawRow | undefined;
  if (!row) return undefined;
  let snapshot: unknown;
  try {
    snapshot = parseJsonWithSchema(
      str(row['snapshot_json']),
      FlowSnapshotPayloadSchema,
      `flow_snapshots.snapshot_json (${flowId})`,
    );
  } catch (err) {
    onWarn?.(
      `Failed to parse flow_snapshots JSON for flow "${flowId}": ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
  return {
    flowId: str(row['flow_id']),
    generation: num(row['generation']),
    snapshot,
    updatedAt: str(row['updated_at']),
  };
}

export function loadStage4PendingHandoffRow(
  db: DatabaseSync,
  generation: number,
  scopeLabel: string,
  onWarn?: (message: string) => void,
): Stage4PendingSerialHandoff | undefined {
  const row = db
    .prepare(
      `SELECT handoff_json
       FROM stage4_pending_handoffs
       WHERE scope_label = ? AND generation = ?`,
    )
    .get(scopeLabel, generation) as RawRow | undefined;
  if (!row) return undefined;
  try {
    return parseJsonWithSchema(
      str(row['handoff_json']),
      Stage4PendingSerialHandoffSchema,
      `stage4_pending_handoffs.handoff_json (${scopeLabel})`,
    );
  } catch (err) {
    onWarn?.(
      `Failed to parse stage4_pending_handoffs JSON for scope "${scopeLabel}": ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

export function getLatestFlowStatusRow(db: DatabaseSync, generation?: number): FlowStatusSummary | undefined {
  const selectClause = `
    SELECT
      CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json, '$.status') = 'text'
        THEN json_extract(snapshot_json, '$.status')
        ELSE NULL
      END AS status,
      CASE
        WHEN NOT json_valid(snapshot_json) THEN NULL
        WHEN json_type(snapshot_json, '$.error') = 'text'
          THEN json_extract(snapshot_json, '$.error')
        WHEN json_type(snapshot_json, '$.error') = 'object'
             AND json_type(snapshot_json, '$.error.message') = 'text'
          THEN json_extract(snapshot_json, '$.error.message')
        ELSE NULL
      END AS error,
      updated_at
    FROM flow_snapshots
  `;
  const orderClause = `ORDER BY CASE WHEN instr(flow_id, '/') = 0 THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT 1`;
  let row: RawRow | undefined;
  if (generation !== undefined) {
    row = db.prepare(`${selectClause} WHERE generation = ? ${orderClause}`).get(generation) as RawRow | undefined;
  }
  if (!row) {
    row = db.prepare(`${selectClause} ${orderClause}`).get() as RawRow | undefined;
  }
  if (!row) return undefined;
  const status = optStr(row['status']);
  const rawError = optStr(row['error'])?.trim();
  const error = rawError && rawError.length > 0 ? rawError : undefined;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt: str(row['updated_at']),
  };
}

export function listFlowSnapshotRows(db: DatabaseSync): FlowSnapshotRow[] {
  const rows = db
    .prepare('SELECT flow_id, generation, snapshot_json, updated_at FROM flow_snapshots ORDER BY updated_at DESC')
    .all() as RawRow[];
  return rows.map((row) => {
    const flowId = str(row['flow_id']);
    return {
      flowId,
      generation: num(row['generation']),
      snapshot: parseJsonWithSchema(
        str(row['snapshot_json']),
        FlowSnapshotPayloadSchema,
        `flow_snapshots.snapshot_json (${flowId})`,
      ),
      updatedAt: str(row['updated_at']),
    };
  });
}
import { stringifyStructuredFacts } from './structured-json.js';
