/**
 * Gate results, flow checkpoints, stage outputs, and Stage 4 pending handoffs.
 *
 * @module workspace/ledger/gates-and-flows
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import type { LedgerSql } from './sql.js';
import { STAGE_NODE_IDS } from '../../spec/stage-ids.js';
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
  mapVerification,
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
  RecordGateDispositionInput,
  RecordGateResultInput,
  ListGateResultsFilter,
} from './types.js';
import { LedgerFactError } from './types.js';
import { getTaskRow } from './entities.js';

interface VerificationStart {
  readonly stage: number | null;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly treeOid: string;
  readonly spanId: string | null;
  readonly verificationTreeOid?: string;
  readonly profileId?: string;
  readonly cold?: boolean;
}

function assertVerificationScope(
  db: LedgerSql, generation: number, sessionId: string | undefined, stage: number | undefined, spanId: string | null,
  kind: string, id: string, requireOpen: boolean,
): string | undefined {
  if (spanId === null) {
    if (sessionId !== undefined && (stage !== undefined || kind !== 'adopt')) {
      throw new LedgerFactError('Staged verification requires an activity span');
    }
    return;
  }
  const span = db.prepare(`SELECT task_id, unit_id, status, round_span_id FROM activity_spans
    WHERE span_id = ? AND generation = ? AND stage IS ? AND session_id IS ?`)
    .get(spanId, generation, stage ?? null, sessionId ?? null);
  if (!span) throw new LedgerFactError(`Mismatched activity span: ${spanId}`);
  if ((kind === 'task' && span['task_id'] !== id)
    || ((kind === 'unit' || kind === 'spine' || kind === 'integrate') && span['unit_id'] !== id)
    || ((kind === 'spine' || kind === 'integrate') && span['task_id'] !== null)) {
    throw new LedgerFactError(`Activity span ${spanId} does not match ${kind} scope ${id}`);
  }
  if (requireOpen && span['status'] !== 'running') {
    throw new LedgerFactError(`Verification requires an open span: ${spanId}`);
  }
  return optStr(span['round_span_id']);
}

function gateUnitId(db: LedgerSql, input: RecordGateResultInput): string | undefined {
  return input.scopeKind === 'unit' || input.scopeKind === 'spine' || input.scopeKind === 'integrate' ? input.scopeId
    : input.scopeKind === 'task' ? getTaskRow(db, input.scopeId)?.unitId : input.unitId;
}

export function getGateResultRow(db: LedgerSql, id: string): GateResultRow | undefined {
  const row = db.prepare(`SELECT ${gateProjectionSql} FROM gate_results WHERE id = ?`).get(id);
  return row && mapGateResult(row);
}

export function recordGateDispositionOp(db: LedgerSql, generation: number, input: RecordGateDispositionInput): void {
  const roundSpanId = assertVerificationScope(db, generation, input.sessionId, input.stage, input.spanId ?? null,
    input.scopeKind, input.scopeId, false);
  if (input.sourceGateId !== null) {
    const source = getGateResultRow(db, input.sourceGateId);
    if (!source?.verificationId || source.generation !== generation || source.sessionId !== input.sessionId
      || source.stage !== input.stage || source.scopeKind !== input.scopeKind || source.scopeId !== input.scopeId
      || source.treeOid !== input.treeOid || source.gateName !== input.gateName) {
      throw new LedgerFactError(`Disposition ${input.id} has a mismatched source gate: ${input.sourceGateId}`);
    }
  } else if (typeof input.evidence?.['decisionContext'] !== 'string' || !input.evidence['decisionContext']) {
    throw new LedgerFactError(`Disposition ${input.id} requires a recorded decision context`);
  }
  if (input.decisionKind === 'deferral' && !input.deferred) {
    throw new LedgerFactError(`Disposition ${input.id} is not deferred`);
  }
  recordGateResultOp(db, generation, { ...input, roundSpanId, unitId: gateUnitId(db, input), durationMs: 0 });
}

export function beginVerificationOp(
  db: LedgerSql, generation: number, sessionId: string | undefined, input: VerificationStart,
): string {
  const roundSpanId = assertVerificationScope(db, generation, sessionId, input.stage ?? undefined, input.spanId,
    input.scopeKind, input.scopeId, true);
  const id = randomUUID();
  db.prepare(`INSERT INTO verification_runs
    (id, generation, session_id, span_id, round_span_id, stage, scope_kind, scope_id, tree_oid, verification_tree_oid, profile_id, cold, status, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?)`)
    .run(id, generation, sessionId ?? null, input.spanId, roundSpanId ?? null, input.stage, input.scopeKind, input.scopeId,
      input.treeOid, input.verificationTreeOid ?? input.treeOid, input.profileId ?? null, input.cold === true ? 1 : 0, new Date().toISOString());
  return id;
}

export function endVerificationOp(
  db: LedgerSql, generation: number, sessionId: string | undefined, id: string, passed: boolean, gates: readonly RecordGateResultInput[],
): void {
  const row = db.prepare(`SELECT * FROM verification_runs
    WHERE id = ? AND session_id IS ? AND generation = ? AND status = 'started'`)
    .get(id, sessionId ?? null, generation);
  if (!row) throw new LedgerFactError(`No matching open verification execution: ${id}`);
  const execution = mapVerification(row);
  for (const gate of gates) {
    if (execution.sessionId !== gate.sessionId || execution.stage !== gate.stage || execution.spanId !== gate.spanId
      || execution.scopeKind !== gate.scopeKind || execution.scopeId !== gate.scopeId || execution.treeOid !== gate.treeOid
      || (gate.evidence?.['verificationTreeOid'] !== undefined && gate.evidence['verificationTreeOid'] !== execution.verificationTreeOid)
      || gate.deferred || (passed && !gate.passed)) {
      throw new LedgerFactError(`Gate ${gate.id} has a mismatched verification execution: ${id}`);
    }
    recordGateResultOp(db, generation, { ...gate, verificationId: id, roundSpanId: execution.roundSpanId, unitId: gateUnitId(db, gate) });
  }
  db.prepare('UPDATE verification_runs SET status = ?, ended_at = ? WHERE id = ?')
    .run(passed ? 'passed' : 'failed', new Date().toISOString(), id);
}

function recordGateResultOp(
  db: LedgerSql,
  expectedGeneration: number,
  input: RecordGateResultInput & { readonly roundSpanId?: string } & (
    { readonly verificationId: string }
    | { readonly decisionKind: 'deferral' | 'assurance'; readonly sourceGateId: string | null }
  ),
): void {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));
  const findings = input.findings.map((f) => GateFindingSchema.parse(f));
  const evidence = input.evidence === undefined ? undefined
    : Object.fromEntries(Object.entries(input.evidence).filter(([key]) =>
      key !== 'verificationRunId' && key !== 'verificationProfileId' && key !== 'runPassed' && key !== 'coldCertified'
        && (key !== 'verificationTreeOid' || !('verificationId' in input))));
  db.prepare(
    `INSERT INTO gate_results (
       id, generation, stage, span_id, round_span_id, verification_id, source_gate_id, decision_kind, scope_kind, scope_id, unit_id, gate_name, tree_oid,
       passed, findings_json, evidence_json, deferred, deferral_reason,
       duration_ms, session_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    expectedGeneration,
    input.stage ?? null,
    'verificationId' in input ? null : input.spanId ?? null,
    input.roundSpanId ?? null,
    'verificationId' in input ? input.verificationId : null,
    'sourceGateId' in input ? input.sourceGateId : null,
    'decisionKind' in input ? input.decisionKind : null,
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
  db: LedgerSql,
  filter: ListGateResultsFilter = {},
): GateResultRow[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  for (const [column, value] of [
    ['scope_kind', filter.scopeKind], ['scope_id', filter.scopeId], ['generation', filter.generation],
    ['tree_oid', filter.treeOid], ['stage', filter.stage], ['session_id', filter.sessionId],
    [gateSpanSql, filter.spanId], ['unit_id', filter.unitId], ['passed', filter.passed === undefined ? undefined : Number(filter.passed)],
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
      `SELECT ${gateProjectionSql}
       FROM gate_results ${where} ORDER BY rowid ${filter.page ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`,
    )
    .all(...params) as RawRow[];
  return rows.map(mapGateResult);
}

const gateSpanSql = 'COALESCE(gate_results.span_id, (SELECT span_id FROM verification_runs WHERE id = gate_results.verification_id))';
export const gateProjectionSql = `gate_results.*, ${gateSpanSql} AS execution_span_id,
  (SELECT verification_tree_oid FROM verification_runs WHERE id = gate_results.verification_id) AS execution_tree_oid,
  (SELECT profile_id FROM verification_runs WHERE id = gate_results.verification_id) AS execution_profile_id,
  (SELECT status FROM verification_runs WHERE id = gate_results.verification_id) AS execution_status`;

export function listGateResultSummaryRows(
  db: LedgerSql,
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
      `SELECT id, generation, stage, ${gateSpanSql} AS span_id, verification_id, round_span_id,
              decision_kind, source_gate_id, scope_kind, scope_id, gate_name, tree_oid,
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
  db: LedgerSql,
  expectedGeneration: number,
  flowId: string,
  snapshot: unknown,
): void {
  const raw = FlowSnapshotPayloadSchema.parse(snapshot);
  if (raw.completedExecutionIds) {
    const outputs = { ...raw.outputs };
    const executionOutputs = { ...raw.executionOutputs };
    for (const id of raw.completedExecutionIds) {
      if (!isStageExecution(flowId, id)) continue;
      const stage = id.slice(flowId.length + 1);
      const value = executionOutputs[id] ?? outputs[stage];
      if (value === undefined) throw new Error(`Missing output for completed stage ${id}`);
      db.prepare(`INSERT INTO stage_outputs (flow_id, stage_id, generation, output_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(flow_id, stage_id) DO UPDATE SET generation = excluded.generation, output_json = excluded.output_json
        WHERE stage_outputs.generation != excluded.generation OR stage_outputs.output_json != excluded.output_json`)
        .run(flowId, stage, expectedGeneration, stringifyStructuredFacts(value));
      delete outputs[stage];
      delete executionOutputs[id];
    }
    // Cadre will retain outputs for invalidated executions unless the adapter strips them.
    for (const stage of Object.keys(outputs)) if (isStageExecution(flowId, `${flowId}/${stage}`)) delete outputs[stage];
    for (const id of Object.keys(executionOutputs)) {
      if (isStageExecution(flowId, id)) delete executionOutputs[id];
    }
    raw.outputs = outputs;
    raw.executionOutputs = executionOutputs;
  }
  db.prepare(
    `INSERT INTO flow_snapshots (flow_id, generation, snapshot_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(flow_id) DO UPDATE SET
       generation = excluded.generation,
       snapshot_json = excluded.snapshot_json,
       updated_at = excluded.updated_at`,
  ).run(flowId, expectedGeneration, stringifyStructuredFacts(raw), new Date().toISOString());
}

export function deleteFlowSnapshotOp(db: LedgerSql, flowId: string): void {
  db.prepare('DELETE FROM flow_snapshots WHERE flow_id = ?').run(flowId);
}

export function saveStage4PendingHandoffOp(
  db: LedgerSql,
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

export function clearStage4PendingHandoffOp(db: LedgerSql, scopeLabel: string): void {
  db.prepare('DELETE FROM stage4_pending_handoffs WHERE scope_label = ?').run(scopeLabel);
}

export function getStageOutputsMap(db: LedgerSql, flowId: string, generation: number): Record<string, unknown> {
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

function isStageExecution(flowId: string, id: string): boolean {
  return id.startsWith(`${flowId}/`) && Object.values(STAGE_NODE_IDS).some(stage => id === `${flowId}/${stage}`);
}

export function getFlowSnapshotRow(
  db: LedgerSql,
  flowId: string,
): FlowSnapshotRow | undefined {
  const row = db
    .prepare('SELECT flow_id, generation, snapshot_json, updated_at FROM flow_snapshots WHERE flow_id = ?')
    .get(flowId) as RawRow | undefined;
  if (!row) return undefined;
  const snapshot = parseJsonWithSchema(str(row['snapshot_json']), FlowSnapshotPayloadSchema, `flow_snapshots.snapshot_json (${flowId})`);
  if (snapshot.flowId !== undefined && snapshot.flowId !== flowId) {
    throw new Error(`Checkpoint row ${flowId} contains cursor for ${snapshot.flowId}`);
  }
  const generation = num(row['generation']);
  const stageIds = snapshot.completedExecutionIds?.filter(id => isStageExecution(flowId, id)) ?? [];
  if (stageIds.length > 0) {
    const stageOutputs = getStageOutputsMap(db, flowId, generation);
    snapshot.outputs ??= {};
    snapshot.executionOutputs ??= {};
    for (const id of stageIds) {
      const stage = id.slice(flowId.length + 1);
      if (stageOutputs[stage] === undefined) throw new Error(`Missing durable output for completed stage ${id}`);
      snapshot.outputs[stage] = stageOutputs[stage];
      snapshot.executionOutputs[id] = stageOutputs[stage];
    }
  }
  return {
    flowId: str(row['flow_id']),
    generation,
    snapshot,
    updatedAt: str(row['updated_at']),
  };
}

export function loadStage4PendingHandoffRow(
  db: LedgerSql,
  generation: number,
  scopeLabel: string,
): Stage4PendingSerialHandoff | undefined {
  const row = db
    .prepare(
      `SELECT handoff_json
       FROM stage4_pending_handoffs
       WHERE scope_label = ? AND generation = ?`,
    )
    .get(scopeLabel, generation) as RawRow | undefined;
  if (!row) return undefined;
  const handoff = parseJsonWithSchema(
    str(row['handoff_json']),
    Stage4PendingSerialHandoffSchema,
    `stage4_pending_handoffs.handoff_json (${scopeLabel})`,
  );
  if (handoff.scopeLabel !== scopeLabel || handoff.generation !== generation) {
    throw new Error(`Handoff identity mismatch for ${scopeLabel} in generation ${generation}`);
  }
  return handoff;
}

export function getLatestFlowStatusRow(db: LedgerSql, generation?: number): FlowStatusSummary | undefined {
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

export function listFlowSnapshotRows(db: LedgerSql): FlowSnapshotRow[] {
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
