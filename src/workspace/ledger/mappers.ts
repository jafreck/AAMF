/**
 * Zod-validated SQLite row-to-domain mappers and scalar coercion helpers.
 *
 * @module workspace/ledger/mappers
 */

import { z } from 'zod';
import {
  InvocationDispatchSchema,
  InvocationMeasurementSchema,
  InvocationUsageByModelSchema,
  InvocationUsageStatusSchema,
  ObligationWitnessSchema,
  PromotionKindSchema,
  PromotionReceiptSchema,
  SafePointKindSchema,
  UnitCertificateSchema,
  type AgentRole,
  type ObligationKind,
  type ObligationRecord,
  type ObligationStatus,
  type ObligationWitness,
  type SafePointRecord,
} from '../../spec/contracts.js';
import { RunIdSchema, TaskIdSchema, TreeOidSchema, UnitIdSchema } from '../../spec/ids.js';
import {
  GateFindingListSchema,
  JsonRecordSchema,
  PersistedObligationEvidenceSchema,
  StringArraySchema,
  LedgerValidationError,
  RecoveryIntentSchema,
  parseJsonWithSchema,
  parseScalarWithSchema,
} from '../ledger-schemas.js';
import type { LedgerSql } from './sql.js';
import type {
  ActivitySpanRow,
  AttemptRow,
  GateResultRow,
  GateResultSummaryRow,
  IntentRow,
  InvocationLedgerRow,
  InvocationMetering,
  RunMetaRow,
  RunSessionRow,
  SessionCommand,
  SessionExitStatus,
  SpanStatus,
  TaskRow,
  UnitRow,
  VerificationExecution,
} from './types.js';

export type RawRow = Record<string, unknown>;

const RecordedConfigurationSchema = z.object({
  projectName: z.string(),
  maxWorkers: z.number().int().positive(),
  maxConvergenceRounds: z.number().int().nonnegative(),
  wideUnit: z.object({ minParallelWidth: z.number(), minEstimatedLines: z.number() }),
  agentRuntime: z.string().optional(),
  until: z.string().optional(),
  verificationProfileId: z.string().optional(),
});

export function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

export function optStr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function num(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

export function optNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return undefined;
}

export function computeDurationMs(startedAt: string, endedAt: string): number {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return 0;
  }
  return Math.max(0, Math.round(endMs - startMs));
}

export function decodeInvocationMetering(row: RawRow): InvocationMetering {
  return {
    ...(row['dispatch_json'] != null ? {
      dispatch: parseJsonWithSchema(str(row['dispatch_json']), InvocationDispatchSchema, 'invocations.dispatch_json'),
    } : {}),
    ...(row['measurement_json'] != null ? {
      measurement: parseJsonWithSchema(str(row['measurement_json']), InvocationMeasurementSchema, 'invocations.measurement_json'),
    } : {}),
    ...(row['status'] === 'pending' ? { pending: true } : {}),
    ...(row['requested_model'] != null ? { requestedModel: str(row['requested_model']) } : {}),
    ...(row['cache_write_tokens'] != null ? { cacheWriteTokens: num(row['cache_write_tokens']) } : {}),
    ...(row['usage_status'] != null ? {
      usageStatus: parseScalarWithSchema(
        row['usage_status'],
        InvocationUsageStatusSchema,
        'invocations.usage_status',
      ),
    } : {}),
    ...(row['usage_by_model_json'] != null ? {
      usageByModel: parseJsonWithSchema(
        str(row['usage_by_model_json']),
        InvocationUsageByModelSchema,
        'invocations.usage_by_model_json',
      ),
    } : {}),
  };
}

export function serializeObligationEvidence(
  evidence: string | undefined,
  witness: ObligationWitness | undefined,
): string | null {
  if (witness !== undefined) {
    const validated = ObligationWitnessSchema.parse(witness);
    return JSON.stringify({
      ...(evidence !== undefined ? { text: evidence } : {}),
      witness: validated,
    });
  }
  return evidence !== undefined ? JSON.stringify(evidence) : null;
}

export function deserializeObligationEvidence(raw: string | undefined): {
  readonly evidence?: string;
  readonly witness?: ObligationWitness;
} {
  if (raw === undefined) return {};
  const parsed = parseJsonWithSchema(
    raw,
    PersistedObligationEvidenceSchema,
    'obligations.evidence_json',
  );
  if (typeof parsed === 'string') {
    return { evidence: parsed };
  }
  if ('witness' in parsed) {
    return { evidence: parsed.text ?? parsed.witness.summary, witness: parsed.witness };
  }
  return { evidence: parsed.summary, witness: parsed };
}

export function mapRunMeta(row: RawRow): RunMetaRow {
  const statusReason = optStr(row['status_reason']);
  return {
    runId: parseScalarWithSchema(row['run_id'], RunIdSchema, 'run_meta.run_id'),
    generation: num(row['generation']),
    planHash: str(row['plan_hash']),
    status: str(row['status']),
    ...(statusReason !== undefined ? { statusReason } : {}),
    activeCommit: str(row['active_commit']),
    createdAt: str(row['created_at']),
    updatedAt: str(row['updated_at']),
  };
}

export function mapIntent(row: RawRow): IntentRow {
  const opId = str(row['op_id']);
  const taskId = optStr(row['task_id']);
  const unitId = optStr(row['unit_id']);
  const candidateTree = optStr(row['candidate_tree']);
  return {
    opId,
    generation: num(row['generation']),
    kind: parseScalarWithSchema(row['kind'], PromotionKindSchema, `intents.kind (${opId})`),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(unitId !== undefined ? { unitId } : {}),
    expectedParent: str(row['expected_parent']),
    ...(candidateTree !== undefined ? { candidateTree } : {}),
    resultTree: str(row['result_tree']),
    receipt: parseJsonWithSchema(
      str(row['receipt_json']),
      PromotionReceiptSchema,
      `intents.receipt_json (${opId})`,
    ),
    commitOid: str(row['commit_oid']),
    createdAt: str(row['created_at']),
    committedAt: str(row['committed_at']),
  };
}

export function mapUnit(row: RawRow): UnitRow {
  const unitId = parseScalarWithSchema(row['unit_id'], UnitIdSchema, 'units.unit_id');
  const packageName = optStr(row['package_name']);
  const unitCommit = optStr(row['unit_commit']);
  const cert = row['certificate_id'] == null ? undefined
    : parseJsonWithSchema(str(row['cert_json']), UnitCertificateSchema, `unit certificate (${unitId})`);
  if (cert && (cert.unitId !== unitId || cert.commitOid !== unitCommit || cert.unitVersion !== row['unit_version'])) {
    throw new LedgerValidationError(`unit certificate (${unitId})`, 'revision does not match current unit');
  }
  const executionMode = optStr(row['execution_mode']);
  return {
    unitId,
    generation: num(row['generation']),
    ...(packageName !== undefined ? { packageName } : {}),
    targetPath: str(row['target_path']),
    status: str(row['status']),
    unitVersion: num(row['unit_version'] ?? 0),
    ...(unitCommit !== undefined ? { unitCommit } : {}),
    ...(cert && { cert, certCommit: cert.commitOid, certTree: cert.treeOid }),
    ...(executionMode === 'stateful-unit-branch' || executionMode === 'wide-unit'
      ? { execution: {
        mode: executionMode,
        maxParallelWidth: num(row['execution_max_parallel_width']),
        zeroSpine: row['execution_zero_spine'] === 1,
      } }
      : {}),
  };
}

export function mapTask(row: RawRow): TaskRow {
  const taskId = str(row['task_id']);
  const integratedCommit = optStr(row['integrated_commit']);
  const authoredTree = optStr(row['authored_tree']);
  const lastAttemptId = optStr(row['last_attempt_id']);
  return {
    taskId,
    unitId: str(row['unit_id']),
    generation: num(row['generation']),
    ownedPaths: parseJsonWithSchema(
      str(row['owned_paths_json']),
      StringArraySchema,
      `tasks.owned_paths_json (${taskId})`,
    ),
    dependsOn: parseJsonWithSchema(
      str(row['depends_on_json']),
      StringArraySchema,
      `tasks.depends_on_json (${taskId})`,
    ),
    status: str(row['status']),
    ...(integratedCommit !== undefined ? { integratedCommit } : {}),
    ...(authoredTree !== undefined ? { authoredTree } : {}),
    ...(lastAttemptId !== undefined ? { lastAttemptId } : {}),
    wipCompleted: num(row['wip_completed'] ?? 0) === 1,
  };
}

export function mapAttempt(row: RawRow): AttemptRow {
  const attemptId = str(row['attempt_id']);
  const authoredTree = optStr(row['authored_tree']);
  const diagRaw = optStr(row['diagnostic_json']);
  return {
    attemptId,
    planId: optStr(row['plan_id']),
    diagnosticPath: optStr(row['diagnostic_path']),
    unitId: optStr(row['unit_id']),
    sessionId: optStr(row['session_id']),
    endedAt: optStr(row['ended_at']),
    interruptedAt: optStr(row['interrupted_at']),
    taskId: parseScalarWithSchema(row['task_id'], TaskIdSchema, `attempts.task_id (${attemptId})`),
    generation: num(row['generation']),
    baseTreeOid: parseScalarWithSchema(row['base_commit'], TreeOidSchema, `attempts.base_commit (${attemptId})`),
    ...(authoredTree !== undefined
      ? { authoredTree: parseScalarWithSchema(authoredTree, TreeOidSchema, `attempts.authored_tree (${attemptId})`) }
      : {}),
    status: str(row['status']),
    ...(diagRaw !== undefined
      ? { diagnostic: parseJsonWithSchema(diagRaw, JsonRecordSchema, `attempts.diagnostic_json (${attemptId})`) }
      : {}),
    createdAt: str(row['created_at']),
  };
}

function readCertificateSet(db: LedgerSql, row: RawRow) {
  const id = num(row['certificate_set_id']);
  const count = db.prepare('SELECT member_count FROM certificate_sets WHERE id = ?').get(id);
  const revisions = db.prepare(`SELECT c.cert_json FROM certificate_members m
    JOIN certificate_revisions c ON c.id = m.certificate_id WHERE m.set_id = ? ORDER BY m.ordinal`).all(id);
  if (revisions.length !== count?.['member_count']) {
    throw new LedgerValidationError(`certificate set ${id}`, 'missing certificate revisions');
  }
  return revisions.map(r => parseJsonWithSchema(str(r['cert_json']), UnitCertificateSchema, `certificate set ${id}`));
}

export function mapRecovery(db: LedgerSql, row: RawRow) {
  const recovery = parseJsonWithSchema(str(row['data_json']), RecoveryIntentSchema, 'recovery_intents.data_json');
  return { ...recovery, preservedUnitCerts: readCertificateSet(db, row) };
}

export function mapSafePoint(db: LedgerSql, row: RawRow): SafePointRecord {
  const name = str(row['name']);
  return {
    name,
    generation: num(row['generation']),
    kind: parseScalarWithSchema(row['kind'], SafePointKindSchema, `safe_points.kind (${name})`),
    commitOid: str(row['commit_oid']),
    treeOid: str(row['tree_oid']),
    unitCerts: readCertificateSet(db, row),
    createdAt: str(row['created_at']),
  };
}

export function mapObligation(row: RawRow): ObligationRecord {
  const targetPath = optStr(row['target_path']);
  const ownerTaskId = optStr(row['owner_task_id']);
  const unitId = optStr(row['unit_id']);
  const evidenceTreeOid = optStr(row['evidence_tree']);
  const evidenceRaw = optStr(row['evidence_json']);
  const waiverReason = optStr(row['waiver_reason']);
  const decoded = deserializeObligationEvidence(evidenceRaw);
  return {
    id: str(row['obligation_id']),
    kind: str(row['kind']) as ObligationKind,
    subject: str(row['subject']),
    ...(targetPath !== undefined ? { targetPath } : {}),
    ...(ownerTaskId !== undefined ? { ownerTaskId } : {}),
    ...(unitId !== undefined ? { unitId } : {}),
    status: str(row['status']) as ObligationStatus,
    ...(evidenceTreeOid !== undefined ? { evidenceTreeOid } : {}),
    ...(decoded.evidence !== undefined ? { evidence: decoded.evidence } : {}),
    ...(decoded.witness !== undefined ? { witness: decoded.witness } : {}),
    ...(waiverReason !== undefined ? { waiverReason } : {}),
  };
}

export function mapGateResult(row: RawRow): GateResultRow {
  const id = str(row['id']);
  const evidenceRaw = optStr(row['evidence_json']);
  const deferralReason = optStr(row['deferral_reason']);
  const sessionId = optStr(row['session_id']);
  const profileId = optStr(row['execution_profile_id']);
  const verificationStatus = optStr(row['execution_status']);
  const verificationTree = optStr(row['execution_tree_oid']);
  const evidence = {
    ...(evidenceRaw !== undefined ? parseJsonWithSchema(evidenceRaw, JsonRecordSchema, `gate_results.evidence_json (${id})`) : {}),
    ...(profileId !== undefined ? { verificationProfileId: profileId } : {}),
    ...(verificationStatus !== undefined ? { runPassed: verificationStatus === 'passed' } : {}),
    ...(verificationTree !== undefined && verificationTree !== row['tree_oid'] ? { verificationTreeOid: verificationTree } : {}),
  };
  return {
    id,
    generation: num(row['generation']),
    stage: optNum(row['stage']),
    spanId: optStr(row['execution_span_id']),
    verificationId: optStr(row['verification_id']),
    verificationTreeOid: verificationTree,
    roundSpanId: optStr(row['round_span_id']),
    sourceGateId: optStr(row['source_gate_id']),
    decisionKind: row['decision_kind'] === 'deferral' || row['decision_kind'] === 'assurance' ? row['decision_kind'] : undefined,
    scopeKind: str(row['scope_kind']),
    scopeId: str(row['scope_id']),
    gateName: str(row['gate_name']),
    treeOid: str(row['tree_oid']),
    passed: num(row['passed']) === 1,
    findings: parseJsonWithSchema(
      str(row['findings_json']),
      GateFindingListSchema,
      `gate_results.findings_json (${id})`,
    ),
    ...(Object.keys(evidence).length > 0 ? { evidence } : {}),
    deferred: num(row['deferred']) === 1,
    ...(deferralReason !== undefined ? { deferralReason } : {}),
    durationMs: num(row['duration_ms'] ?? 0),
    ...(sessionId !== undefined ? { sessionId } : {}),
    createdAt: str(row['created_at']),
  };
}

const VerificationStatusSchema = z.enum(['started', 'passed', 'failed', 'interrupted']);

export function mapVerification(row: RawRow): VerificationExecution {
  return {
    id: str(row['id']),
    generation: num(row['generation']),
    sessionId: optStr(row['session_id']),
    spanId: optStr(row['span_id']),
    roundSpanId: optStr(row['round_span_id']),
    stage: optNum(row['stage']),
    scopeKind: str(row['scope_kind']),
    scopeId: str(row['scope_id']),
    treeOid: str(row['tree_oid']),
    verificationTreeOid: str(row['verification_tree_oid']),
    profileId: optStr(row['profile_id']),
    cold: row['cold'] === 1,
    status: VerificationStatusSchema.parse(row['status']),
    startedAt: str(row['started_at']),
    endedAt: optStr(row['ended_at']),
    interruptedAt: optStr(row['interrupted_at']),
  };
}

export function mapGateResultSummary(row: RawRow): GateResultSummaryRow {
  const deferralReason = optStr(row['deferral_reason']);
  const sessionId = optStr(row['session_id']);
  const firstFindingMessage = optStr(row['first_finding_message']);
  return {
    id: str(row['id']),
    generation: num(row['generation']),
    stage: optNum(row['stage']),
    spanId: optStr(row['span_id']),
    verificationId: optStr(row['verification_id']),
    roundSpanId: optStr(row['round_span_id']),
    sourceGateId: optStr(row['source_gate_id']),
    decisionKind: row['decision_kind'] === 'deferral' || row['decision_kind'] === 'assurance' ? row['decision_kind'] : undefined,
    scopeKind: str(row['scope_kind']),
    scopeId: str(row['scope_id']),
    gateName: str(row['gate_name']),
    treeOid: str(row['tree_oid']),
    passed: num(row['passed']) === 1,
    findingCount: num(row['finding_count']),
    ...(firstFindingMessage !== undefined ? { firstFindingMessage } : {}),
    deferred: num(row['deferred']) === 1,
    ...(deferralReason !== undefined ? { deferralReason } : {}),
    durationMs: num(row['duration_ms'] ?? 0),
    ...(sessionId !== undefined ? { sessionId } : {}),
    createdAt: str(row['created_at']),
  };
}

export function mapInvocation(row: RawRow): InvocationLedgerRow {
  const taskId = optStr(row['task_id']);
  const unitId = optStr(row['unit_id']);
  const error = optStr(row['error']);
  const sessionId = optStr(row['session_id']);
  const startedAt = optStr(row['started_at']);
  const dispatchedAt = optStr(row['dispatched_at']);
  const interruptedAt = optStr(row['interrupted_at']);
  const transcriptPath = optStr(row['transcript_path']);
  const spanId = optStr(row['span_id']);
  const attemptId = optStr(row['attempt_id']);
  const durationMs = optNum(row['duration_ms']);
  return {
    id: str(row['id']),
    ...decodeInvocationMetering(row),
    generation: num(row['generation']),
    stage: num(row['stage']),
    role: str(row['role']) as AgentRole,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(unitId !== undefined ? { unitId } : {}),
    model: str(row['model']),
    attempt: num(row['attempt']),
    inputTokens: num(row['input_tokens']),
    cachedTokens: num(row['cached_tokens']),
    outputTokens: num(row['output_tokens']),
    costUsd: num(row['cost_usd']),
    ...(durationMs !== undefined ? { durationMs } : {}),
    transportRetries: num(row['transport_retries']),
    status: str(row['status']) as InvocationLedgerRow['status'],
    ...(error !== undefined ? { error } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(dispatchedAt !== undefined ? { dispatchedAt } : {}),
    ...(interruptedAt !== undefined ? { interruptedAt } : {}),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
    ...(spanId !== undefined ? { spanId } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    registeredAt: str(row['registered_at']),
    createdAt: str(row['created_at']),
  };
}

export function mapSession(row: RawRow): RunSessionRow {
  const fromSafePoint = optStr(row['from_safe_point']);
  const endedAt = optStr(row['ended_at']);
  const durationMs = optNum(row['duration_ms']);
  const pauseBeforeMs = optNum(row['pause_before_ms']);
  const interruptedAt = optStr(row['interrupted_at']);
  const previousSessionId = optStr(row['previous_session_id']);
  const configuration = optStr(row['configuration_json']);
  const exitReason = optStr(row['exit_reason']);
  return {
    sessionId: str(row['session_id']),
    generation: num(row['generation']),
    pid: num(row['pid']),
    hostname: str(row['hostname']),
    command: str(row['command']) as SessionCommand,
    ...(fromSafePoint !== undefined ? { fromSafePoint } : {}),
    startedAt: str(row['started_at']),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(pauseBeforeMs !== undefined ? { pauseBeforeMs } : {}),
    ...(interruptedAt !== undefined ? { interruptedAt } : {}),
    ...(previousSessionId !== undefined ? { previousSessionId } : {}),
    ...(configuration !== undefined
      ? { configuration: parseJsonWithSchema(configuration, RecordedConfigurationSchema, 'run_sessions.configuration_json') }
      : {}),
    exitStatus: str(row['exit_status']) as SessionExitStatus,
    ...(exitReason !== undefined ? { exitReason } : {}),
    mergeWaitMs: num(row['merge_wait_ms'] ?? 0),
    rebaseRetries: num(row['rebase_retries'] ?? 0),
    discardedCandidates: num(row['discarded_candidates'] ?? 0),
  };
}

export function mapSpan(row: RawRow): ActivitySpanRow {
  const sessionId = optStr(row['session_id']);
  const parentSpanId = optStr(row['parent_span_id']);
  const label = optStr(row['label']);
  const unitId = optStr(row['unit_id']);
  const taskId = optStr(row['task_id']);
  const endedAt = optStr(row['ended_at']);
  const interruptedAt = optStr(row['interrupted_at']);
  const durationMs = optNum(row['duration_ms']);
  const metaRaw = optStr(row['meta_json']);
  return {
    spanId: str(row['span_id']),
    planId: optStr(row['plan_id']),
    ...(sessionId !== undefined ? { sessionId } : {}),
    generation: num(row['generation']),
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    previousSpanId: optStr(row['previous_span_id']),
    roundSpanId: optStr(row['round_span_id']),
    stage: num(row['stage']),
    kind: str(row['kind']),
    ...(label !== undefined ? { label } : {}),
    ...(unitId !== undefined ? { unitId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    status: str(row['status']) as SpanStatus,
    startedAt: str(row['started_at']),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(interruptedAt !== undefined ? { interruptedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(metaRaw !== undefined
      ? { meta: parseJsonWithSchema(metaRaw, JsonRecordSchema, `activity_spans.meta_json (${str(row['span_id'])})`) }
      : {}),
  };
}
