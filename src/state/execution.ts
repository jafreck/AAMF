import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import {
  agentJob,
  issue,
  result,
  testIdentity,
  usageCoverage,
  type Accounting,
  type Attribution,
  type DispatchMetadata,
  type Gate,
  type GateSeverity,
  type InvocationDiagnostics,
  type Issue,
  type QualifiedAgentJob,
  type Result,
  type Revision,
  type TestIdentity,
  type Usage,
} from '../contracts.ts';
import { currentGeneration, ensureObject } from './checkpoints.ts';
import { integer } from './schema.ts';
import * as sql from './sql.generated.ts';
import { write, type Statements, type Writer } from './transaction.ts';

export type ObjectRef = Revision | string;
export type UnitPhase = 'pending' | 'tasks' | 'verifying' | 'auditing' | 'done' | 'paused' | 'escalated';
export type TaskStatus = 'pending' | 'running' | 'audited' | 'done' | 'paused' | 'escalated';
export type StepKind =
  | 'init'
  | 'plan'
  | 'scaffold'
  | 'implement'
  | 'task-audit'
  | 'task-repair'
  | 'verify'
  | 'verify-repair'
  | 'parity-audit'
  | 'parity-repair'
  | 'merge'
  | 'reverify'
  | 'replan'
  | 'finalize-test'
  | 'finalize-docs'
  | 'finalize-verify'
  | 'adopt';
export type StepOutcome = 'completed' | 'failed' | 'paused' | 'cancelled' | 'interrupted' | 'escalated';
export type AuditStatus = 'pending' | 'confirmed' | 'rejected';
export type FindingStatus = 'open' | 'repaired' | 'confirmed' | 'deferred' | 'waived';

export interface UnitStateRecord {
  generation: number;
  unitId: string;
  phase: UnitPhase;
  baseOid: string | null;
  currentOid: string | null;
  mergedOid: string | null;
  needsReverify: boolean;
  verifyRepairs: number;
  parityRounds: number;
  updatedAt: number;
}

export interface UnitStatePatch {
  phase?: UnitPhase;
  base?: ObjectRef | null;
  current?: ObjectRef | null;
  merged?: ObjectRef | null;
  needsReverify?: boolean;
  verifyRepairs?: number;
  parityRounds?: number;
}

export interface TaskStateRecord {
  generation: number;
  unitId: string;
  taskId: string;
  status: TaskStatus;
  baseOid: string | null;
  resultOid: string | null;
  auditFailures: number;
  updatedAt: number;
}

export interface TaskStatePatch {
  status?: TaskStatus;
  base?: ObjectRef | null;
  result?: ObjectRef | null;
  auditFailures?: number;
}

export interface StartStepInput {
  stage: number;
  kind: StepKind;
  name: string;
  unitId?: string | null;
  taskId?: string | null;
  base?: ObjectRef | null;
  attemptNo?: number;
}

export interface StepRecord {
  id: number;
  generation: number;
  session: string;
  stage: number;
  unitId: string | null;
  taskId: string | null;
  kind: StepKind;
  name: string;
  attemptNo: number;
  baseOid: string | null;
  resultOid: string | null;
  outcome: StepOutcome | null;
  summary: string | null;
  error: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface StepFilter {
  generation?: number;
  session?: string;
  stage?: number;
  unitId?: string;
  taskId?: string;
  kind?: StepKind;
  name?: string;
}

export interface InvocationRecord {
  id: string;
  stepId: number;
  role: string;
  job: string | null;
  model: string;
  prefixHash: string;
  promptHash: string;
  targetTree: string | null;
  input: unknown;
  output: Result | null;
  usage: Record<string, unknown> | null;
  diagnostics: InvocationDiagnostics | null;
  metadata: DispatchMetadata | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cost: number | null;
  error: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface RecordInvocationInput {
  id?: string;
  stepId: number;
  role: string;
  job?: string | null;
  model: string;
  prefixHash: string;
  promptHash: string;
  targetTree?: string | null;
  input?: unknown;
  output?: Result | null;
  usage?: Usage | null;
  diagnostics?: InvocationDiagnostics | null;
  metadata?: DispatchMetadata | null;
  error?: string | null;
  startedAt?: number;
  endedAt?: number | null;
}

export interface StepAccounting extends Accounting {
  readonly lastInvocationId: () => string | undefined;
}

export interface OutOfScopeEditInput {
  path: string;
  justification?: string | null;
}

export interface OutOfScopeEditReview {
  id?: number;
  path?: string;
  unitId?: string | null;
  taskId?: string | null;
  status: 'confirmed' | 'rejected';
  note?: string | null;
}

export interface OutOfScopeEditRecord {
  id: number;
  stepId: number;
  generation: number;
  unitId: string | null;
  taskId: string | null;
  path: string;
  justification: string | null;
  auditStatus: AuditStatus;
  auditNote: string | null;
  createdAt: number;
}

export interface GateRunRecord {
  id: number;
  stepId: number;
  scope: string;
  unitId: string | null;
  gateName: string;
  severity: GateSeverity;
  passed: boolean;
  skipped: boolean;
  exitCode: number | null;
  durationMs: number;
  diagnostics: string;
  waiver: string | null;
  findings: Issue[] | null;
  attribution: Attribution | null;
  createdAt: number;
}

export interface RecordFindingInput {
  code: string;
  severity?: Issue['severity'] | null;
  category?: string | null;
  repairGroup?: string | null;
  message: string;
  paths: readonly string[];
  obligations?: readonly string[];
  evidence?: unknown;
  test?: TestIdentity | null;
  status?: FindingStatus;
  deferredToStage?: 4 | 5 | null;
}

export interface FindingRecord {
  id: number;
  generation: number;
  unitId: string | null;
  taskId: string | null;
  originStepId: number;
  code: string;
  severity: Issue['severity'] | null;
  category: string | null;
  repairGroup: string | null;
  message: string;
  paths: string[];
  obligations: string[];
  evidence: unknown;
  test: TestIdentity | null;
  status: FindingStatus;
  deferredToStage: 4 | 5 | null;
  resolvedStepId: number | null;
  createdAt: number;
  updatedAt: number;
}

const unitPhaseSchema = z.enum(['pending', 'tasks', 'verifying', 'auditing', 'done', 'paused', 'escalated']);
const taskStatusSchema = z.enum(['pending', 'running', 'audited', 'done', 'paused', 'escalated']);
const stepKindSchema = z.enum([
  'init', 'plan', 'scaffold', 'implement', 'task-audit', 'task-repair',
  'verify', 'verify-repair', 'parity-audit', 'parity-repair', 'merge',
  'reverify', 'replan', 'finalize-test', 'finalize-docs', 'finalize-verify', 'adopt',
]);
const stepOutcomeSchema = z.enum(['completed', 'failed', 'paused', 'cancelled', 'interrupted', 'escalated']);
const auditStatusSchema = z.enum(['pending', 'confirmed', 'rejected']);
const findingStatusSchema = z.enum(['open', 'repaired', 'confirmed', 'deferred', 'waived']);
const severitySchema = z.enum(['critical', 'major', 'minor', 'info']);
const gateSeveritySchema = z.enum(['hard', 'advisory']);

const unitStateRow = z.object({
  generation: z.number(),
  unit_id: z.string(),
  phase: unitPhaseSchema,
  base_oid: z.string().nullable(),
  current_oid: z.string().nullable(),
  merged_oid: z.string().nullable(),
  needs_reverify: z.number(),
  verify_repairs: z.number(),
  parity_rounds: z.number(),
  updated_at: z.number(),
});

const taskStateRow = z.object({
  generation: z.number(),
  unit_id: z.string(),
  task_id: z.string(),
  status: taskStatusSchema,
  base_oid: z.string().nullable(),
  result_oid: z.string().nullable(),
  audit_failures: z.number(),
  updated_at: z.number(),
});

const stepRow = z.object({
  id: z.number(),
  generation: z.number(),
  session: z.string(),
  stage: z.number(),
  unit_id: z.string().nullable(),
  task_id: z.string().nullable(),
  kind: stepKindSchema,
  name: z.string(),
  attempt_no: z.number(),
  base_oid: z.string().nullable(),
  result_oid: z.string().nullable(),
  outcome: stepOutcomeSchema.nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
});

const segmentSchema = z.object({ sha256: z.string(), bytes: z.int().nonnegative() });
const countSchema = z.int().nonnegative().optional();
const rateSchema = z.number().nonnegative().optional();

export const modelUsageSchema = z.object({
  input: countSchema,
  output: countSchema,
  cacheRead: countSchema,
  cacheWrite: countSchema,
});

const qualifiedAgentJobSchema: z.ZodType<QualifiedAgentJob> = z.enum([
  'planner.proposal',
  'planner.replan',
  'implementer.scaffold',
  'implementer.task',
  'resolver.verify',
  'resolver.parity',
  'auditor.task',
  'auditor.parity',
  'finalizer.test',
  'finalizer.docs',
]);

export const invocationMetadataSchema = z.object({
  backend: z.string(),
  job: agentJob.optional(),
  jobId: qualifiedAgentJobSchema.optional(),
  effort: z.string().optional(),
  context: z.string().nullable().optional(),
  toolsHash: z.string(),
  environmentHash: z.string(),
  retry: z.enum(['initial', 'transport', 'schema']),
  parent: z.string().optional(),
  sharedPrefix: z.string().optional(),
  transportHash: z.string().optional(),
  segments: z.object({
    role: segmentSchema,
    workspace: segmentSchema,
    unit: segmentSchema,
    task: segmentSchema,
    attempt: segmentSchema,
  }).optional(),
  selected: z.array(z.string()).optional(),
  omitted: z.array(z.string()).optional(),
  locators: z.array(z.string()).optional(),
});

const meterSchema = z.object({
  input: countSchema,
  output: countSchema,
  cacheRead: countSchema,
  cacheWrite: countSchema,
  cost: rateSchema,
  durationMs: rateSchema,
  queueMs: rateSchema,
  observedModel: z.string().optional(),
  simulated: z.boolean().optional(),
  costSource: z.string().optional(),
  coverage: usageCoverage.optional(),
  byModel: z.record(z.string(), modelUsageSchema).optional(),
  pricing: z.record(z.string(), z.object({
    input: rateSchema,
    output: rateSchema,
    cacheRead: rateSchema,
    cacheWrite: rateSchema,
  })).optional(),
});

const diagnosticsSchema = z.object({
  rawResponseBytes: z.int().nonnegative().optional(),
  exitCode: z.int().nullable().optional(),
  failureKind: z.enum(['rate-limit', 'transport']).optional(),
  retryAfterMs: z.int().nonnegative().optional(),
  reasoningTokens: z.int().nonnegative().optional(),
  premiumRequests: z.int().nonnegative().optional(),
});

const invocationRow = z.object({
  id: z.string(),
  step_id: z.number(),
  role: z.string(),
  job: z.string().nullable(),
  model: z.string(),
  prefix_hash: z.string(),
  prompt_hash: z.string(),
  target_tree: z.string().nullable(),
  input_json: z.string().nullable(),
  output_json: z.string().nullable(),
  usage_json: z.string().nullable(),
  diagnostics_json: z.string().nullable(),
  metadata_json: z.string().nullable(),
  input_tokens: z.number().nullable(),
  output_tokens: z.number().nullable(),
  cache_read: z.number().nullable(),
  cache_write: z.number().nullable(),
  cost: z.number().nullable(),
  error: z.string().nullable(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
});

const outOfScopeEditRow = z.object({
  id: z.number(),
  step_id: z.number(),
  generation: z.number(),
  unit_id: z.string().nullable(),
  task_id: z.string().nullable(),
  path: z.string(),
  justification: z.string().nullable(),
  audit_status: auditStatusSchema,
  audit_note: z.string().nullable(),
  created_at: z.number(),
});

const attributionSchema: z.ZodType<Attribution> = z.union([
  z.object({ kind: z.literal('attributed'), tests: z.array(testIdentity) }),
  z.object({ kind: z.literal('unattributable'), reason: z.enum(['non-assertion', 'no-identities', 'invalid-report']) }),
  z.object({ kind: z.literal('unattributable'), reason: z.literal('duplicate-name'), test: testIdentity }),
]);

const gateRunRow = z.object({
  id: z.number(),
  step_id: z.number(),
  scope: z.string(),
  unit_id: z.string().nullable(),
  gate_name: z.string(),
  severity: gateSeveritySchema,
  passed: z.number(),
  skipped: z.number(),
  exit_code: z.number().nullable(),
  duration_ms: z.number(),
  diagnostics: z.string(),
  waiver: z.string().nullable(),
  findings_json: z.string().nullable(),
  attribution_json: z.string().nullable(),
  created_at: z.number(),
});

const findingRow = z.object({
  id: z.number(),
  generation: z.number(),
  unit_id: z.string().nullable(),
  task_id: z.string().nullable(),
  origin_step_id: z.number(),
  code: z.string(),
  severity: severitySchema.nullable(),
  category: z.string().nullable(),
  repair_group: z.string().nullable(),
  message: z.string(),
  paths_json: z.string(),
  obligations_json: z.string(),
  evidence_json: z.string().nullable(),
  test_json: z.string().nullable(),
  status: findingStatusSchema,
  deferred_to_stage: z.literal([4, 5]).nullable(),
  resolved_step_id: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const gateNameRow = z.object({ gate_name: z.string() });

function resolveOid(db: Statements, ref: ObjectRef | null | undefined): string | null {
  if (ref === null || ref === undefined) return null;
  if (typeof ref === 'string') return ref;
  ensureObject(db, ref);
  return ref.commit;
}

export function mapUnitState(raw: unknown): UnitStateRecord {
  const row = unitStateRow.parse(raw);
  return {
    generation: row.generation,
    unitId: row.unit_id,
    phase: row.phase,
    baseOid: row.base_oid,
    currentOid: row.current_oid,
    mergedOid: row.merged_oid,
    needsReverify: row.needs_reverify === 1,
    verifyRepairs: row.verify_repairs,
    parityRounds: row.parity_rounds,
    updatedAt: row.updated_at,
  };
}

export function mapTaskState(raw: unknown): TaskStateRecord {
  const row = taskStateRow.parse(raw);
  return {
    generation: row.generation,
    unitId: row.unit_id,
    taskId: row.task_id,
    status: row.status,
    baseOid: row.base_oid,
    resultOid: row.result_oid,
    auditFailures: row.audit_failures,
    updatedAt: row.updated_at,
  };
}

export function mapStep(raw: unknown): StepRecord {
  const row = stepRow.parse(raw);
  return {
    id: row.id,
    generation: row.generation,
    session: row.session,
    stage: row.stage,
    unitId: row.unit_id,
    taskId: row.task_id,
    kind: row.kind,
    name: row.name,
    attemptNo: row.attempt_no,
    baseOid: row.base_oid,
    resultOid: row.result_oid,
    outcome: row.outcome,
    summary: row.summary,
    error: row.error,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

export function mapInvocation(raw: unknown): InvocationRecord {
  const row = invocationRow.parse(raw);
  return {
    id: row.id,
    stepId: row.step_id,
    role: row.role,
    job: row.job,
    model: row.model,
    prefixHash: row.prefix_hash,
    promptHash: row.prompt_hash,
    targetTree: row.target_tree,
    input: row.input_json === null ? null : JSON.parse(row.input_json),
    output: row.output_json === null ? null : result.parse(JSON.parse(row.output_json)),
    usage: row.usage_json === null ? null : z.record(z.string(), z.unknown()).parse(JSON.parse(row.usage_json)),
    diagnostics: row.diagnostics_json === null ? null : diagnosticsSchema.parse(JSON.parse(row.diagnostics_json)),
    metadata: row.metadata_json === null ? null : invocationMetadataSchema.parse(JSON.parse(row.metadata_json)),
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheRead: row.cache_read,
    cacheWrite: row.cache_write,
    cost: row.cost,
    error: row.error,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

export function mapOutOfScopeEdit(raw: unknown): OutOfScopeEditRecord {
  const row = outOfScopeEditRow.parse(raw);
  return {
    id: row.id,
    stepId: row.step_id,
    generation: row.generation,
    unitId: row.unit_id,
    taskId: row.task_id,
    path: row.path,
    justification: row.justification,
    auditStatus: row.audit_status,
    auditNote: row.audit_note,
    createdAt: row.created_at,
  };
}

export function mapGateRun(raw: unknown): GateRunRecord {
  const row = gateRunRow.parse(raw);
  return {
    id: row.id,
    stepId: row.step_id,
    scope: row.scope,
    unitId: row.unit_id,
    gateName: row.gate_name,
    severity: row.severity,
    passed: row.passed === 1,
    skipped: row.skipped === 1,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    diagnostics: row.diagnostics,
    waiver: row.waiver,
    findings: row.findings_json === null ? null : z.array(issue).parse(JSON.parse(row.findings_json)),
    attribution: row.attribution_json === null ? null : attributionSchema.parse(JSON.parse(row.attribution_json)),
    createdAt: row.created_at,
  };
}

export function mapFinding(raw: unknown): FindingRecord {
  const row = findingRow.parse(raw);
  return {
    id: row.id,
    generation: row.generation,
    unitId: row.unit_id,
    taskId: row.task_id,
    originStepId: row.origin_step_id,
    code: row.code,
    severity: row.severity,
    category: row.category,
    repairGroup: row.repair_group,
    message: row.message,
    paths: z.array(z.string()).parse(JSON.parse(row.paths_json)),
    obligations: z.array(z.string()).parse(JSON.parse(row.obligations_json)),
    evidence: row.evidence_json === null ? null : JSON.parse(row.evidence_json),
    test: row.test_json === null ? null : testIdentity.parse(JSON.parse(row.test_json)),
    status: row.status,
    deferredToStage: row.deferred_to_stage,
    resolvedStepId: row.resolved_step_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function initUnitState(writer: Writer, unitId: string, base?: ObjectRef | null): UnitStateRecord {
  return write(writer, db => {
    const baseOid = resolveOid(db, base);
    const now = Date.now();
    db.prepare(
      'INSERT OR IGNORE INTO unit_states(generation,unit_id,phase,base_oid,current_oid,updated_at) VALUES(?,?,?,?,?,?)',
    ).run(writer.generation, unitId, 'pending', baseOid, baseOid, now);
    const row = db.prepare('SELECT * FROM unit_states WHERE generation=? AND unit_id=?').get(writer.generation, unitId);
    return mapUnitState(row);
  });
}

export function getUnitState(db: Statements, unitId: string, generation?: number): UnitStateRecord | undefined {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return undefined;
  const row = db.prepare('SELECT * FROM unit_states WHERE generation=? AND unit_id=?').get(gen, unitId);
  return row ? mapUnitState(row) : undefined;
}

export function listUnitStates(db: Statements, generation?: number): UnitStateRecord[] {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return [];
  return db.prepare('SELECT * FROM unit_states WHERE generation=? ORDER BY unit_id').all(gen).map(mapUnitState);
}

export function updateUnitState(writer: Writer, unitId: string, patch: UnitStatePatch): UnitStateRecord {
  return write(writer, db => {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.phase !== undefined) {
      sets.push('phase=?');
      params.push(patch.phase);
    }
    if (patch.base !== undefined) {
      sets.push('base_oid=?');
      params.push(resolveOid(db, patch.base));
    }
    if (patch.current !== undefined) {
      sets.push('current_oid=?');
      params.push(resolveOid(db, patch.current));
    }
    if (patch.merged !== undefined) {
      sets.push('merged_oid=?');
      params.push(resolveOid(db, patch.merged));
    }
    if (patch.needsReverify !== undefined) {
      sets.push('needs_reverify=?');
      params.push(patch.needsReverify ? 1 : 0);
    }
    if (patch.verifyRepairs !== undefined) {
      sets.push('verify_repairs=?');
      params.push(patch.verifyRepairs);
    }
    if (patch.parityRounds !== undefined) {
      sets.push('parity_rounds=?');
      params.push(patch.parityRounds);
    }
    sets.push('updated_at=?');
    params.push(Date.now(), writer.generation, unitId);
    const changed = db.prepare(`UPDATE unit_states SET ${sets.join(',')} WHERE generation=? AND unit_id=?`).run(...params).changes;
    if (!changed) throw new Error(`Unknown unit state: ${unitId}`);
    return mapUnitState(db.prepare('SELECT * FROM unit_states WHERE generation=? AND unit_id=?').get(writer.generation, unitId));
  });
}

export function markUnitNeedsReverify(writer: Writer, unitId: string, needsReverify = true): UnitStateRecord {
  return updateUnitState(writer, unitId, { needsReverify });
}

export function initTaskState(writer: Writer, unitId: string, taskId: string, base?: ObjectRef | null): TaskStateRecord {
  return write(writer, db => {
    const baseOid = resolveOid(db, base);
    const now = Date.now();
    db.prepare(
      'INSERT OR IGNORE INTO unit_states(generation,unit_id,phase,base_oid,current_oid,updated_at) VALUES(?,?,?,?,?,?)',
    ).run(writer.generation, unitId, 'pending', baseOid, baseOid, now);
    db.prepare(
      'INSERT OR IGNORE INTO task_states(generation,unit_id,task_id,status,base_oid,updated_at) VALUES(?,?,?,?,?,?)',
    ).run(writer.generation, unitId, taskId, 'pending', baseOid, now);
    const row = db.prepare('SELECT * FROM task_states WHERE generation=? AND unit_id=? AND task_id=?')
      .get(writer.generation, unitId, taskId);
    return mapTaskState(row);
  });
}

export function getTaskState(db: Statements, unitId: string, taskId: string, generation?: number): TaskStateRecord | undefined {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return undefined;
  const row = db.prepare('SELECT * FROM task_states WHERE generation=? AND unit_id=? AND task_id=?').get(gen, unitId, taskId);
  return row ? mapTaskState(row) : undefined;
}

export function listTaskStates(db: Statements, unitId?: string, generation?: number): TaskStateRecord[] {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return [];
  if (unitId !== undefined) {
    return db.prepare('SELECT * FROM task_states WHERE generation=? AND unit_id=? ORDER BY task_id').all(gen, unitId).map(mapTaskState);
  }
  return db.prepare('SELECT * FROM task_states WHERE generation=? ORDER BY unit_id,task_id').all(gen).map(mapTaskState);
}

export function updateTaskState(writer: Writer, unitId: string, taskId: string, patch: TaskStatePatch): TaskStateRecord {
  return write(writer, db => {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.status !== undefined) {
      sets.push('status=?');
      params.push(patch.status);
    }
    if (patch.base !== undefined) {
      sets.push('base_oid=?');
      params.push(resolveOid(db, patch.base));
    }
    if (patch.result !== undefined) {
      sets.push('result_oid=?');
      params.push(resolveOid(db, patch.result));
    }
    if (patch.auditFailures !== undefined) {
      sets.push('audit_failures=?');
      params.push(patch.auditFailures);
    }
    sets.push('updated_at=?');
    params.push(Date.now(), writer.generation, unitId, taskId);
    const changed = db.prepare(`UPDATE task_states SET ${sets.join(',')} WHERE generation=? AND unit_id=? AND task_id=?`)
      .run(...params).changes;
    if (!changed) throw new Error(`Unknown task state: ${unitId}/${taskId}`);
    return mapTaskState(db.prepare('SELECT * FROM task_states WHERE generation=? AND unit_id=? AND task_id=?')
      .get(writer.generation, unitId, taskId));
  });
}

export function resetUnitForReplan(writer: Writer, unitId: string, base?: ObjectRef | null): void {
  write(writer, db => {
    const baseOid = resolveOid(db, base);
    const now = Date.now();
    db.prepare('DELETE FROM task_states WHERE generation=? AND unit_id=?').run(writer.generation, unitId);
    const updated = db.prepare(
      "UPDATE unit_states SET phase='pending',base_oid=?,current_oid=?,merged_oid=NULL,needs_reverify=0,verify_repairs=0,parity_rounds=0,updated_at=? WHERE generation=? AND unit_id=?",
    ).run(baseOid, baseOid, now, writer.generation, unitId).changes;
    if (!updated) {
      db.prepare(
        'INSERT INTO unit_states(generation,unit_id,phase,base_oid,current_oid,updated_at) VALUES(?,?,?,?,?,?)',
      ).run(writer.generation, unitId, 'pending', baseOid, baseOid, now);
    }
  });
}

export function startStep(writer: Writer, input: StartStepInput): StepRecord {
  return write(writer, db => {
    const baseOid = resolveOid(db, input.base);
    const attemptNo = input.attemptNo ?? (
      integer(db, 'SELECT count(*) n FROM steps WHERE generation=? AND name=? AND kind=?', writer.generation, input.name, input.kind) + 1
    );
    const now = Date.now();
    const id = Number(db.prepare(
      'INSERT INTO steps(generation,session,stage,unit_id,task_id,kind,name,attempt_no,base_oid,started_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(
      writer.generation,
      writer.session,
      input.stage,
      input.unitId ?? null,
      input.taskId ?? null,
      input.kind,
      input.name,
      attemptNo,
      baseOid,
      now,
    ).lastInsertRowid);
    return {
      id,
      generation: writer.generation,
      session: writer.session,
      stage: input.stage,
      unitId: input.unitId ?? null,
      taskId: input.taskId ?? null,
      kind: input.kind,
      name: input.name,
      attemptNo,
      baseOid,
      resultOid: null,
      outcome: null,
      summary: null,
      error: null,
      startedAt: now,
      endedAt: null,
    };
  });
}

function finishStep(
  writer: Writer,
  stepId: number,
  outcome: StepOutcome,
  detail: { result?: ObjectRef | null; summary?: string | null; error?: string | null },
): StepRecord {
  return write(writer, db => {
    const resultOid = resolveOid(db, detail.result);
    const now = Date.now();
    const changed = db.prepare(
      'UPDATE steps SET outcome=?,result_oid=coalesce(?,result_oid),summary=?,error=?,ended_at=? WHERE id=? AND generation=? AND outcome IS NULL',
    ).run(outcome, resultOid, detail.summary ?? null, detail.error ?? null, now, stepId, writer.generation).changes;
    if (!changed) throw new Error(`Step ${stepId} is not open`);
    return mapStep(db.prepare('SELECT * FROM steps WHERE id=?').get(stepId));
  });
}

export function completeStep(
  writer: Writer,
  stepId: number,
  detail: { result?: ObjectRef | null; summary?: string | null; outcome?: 'completed' | 'escalated' } = {},
): StepRecord {
  return finishStep(writer, stepId, detail.outcome ?? 'completed', { result: detail.result, summary: detail.summary });
}

export function failStep(
  writer: Writer,
  stepId: number,
  error: string,
  detail: { result?: ObjectRef | null; summary?: string | null } = {},
): StepRecord {
  return finishStep(writer, stepId, 'failed', { result: detail.result, summary: detail.summary, error });
}

export function pauseStep(
  writer: Writer,
  stepId: number,
  detail: { result?: ObjectRef | null; summary?: string | null; error?: string | null } = {},
): StepRecord {
  return finishStep(writer, stepId, 'paused', detail);
}

export function getStep(db: Statements, stepId: number): StepRecord | undefined {
  const row = db.prepare('SELECT * FROM steps WHERE id=?').get(stepId);
  return row ? mapStep(row) : undefined;
}

function stepWhere(filter: StepFilter): { clause: string; params: SQLInputValue[] } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter.generation !== undefined) {
    clauses.push('generation=?');
    params.push(filter.generation);
  }
  if (filter.session !== undefined) {
    clauses.push('session=?');
    params.push(filter.session);
  }
  if (filter.stage !== undefined) {
    clauses.push('stage=?');
    params.push(filter.stage);
  }
  if (filter.unitId !== undefined) {
    clauses.push('unit_id=?');
    params.push(filter.unitId);
  }
  if (filter.taskId !== undefined) {
    clauses.push('task_id=?');
    params.push(filter.taskId);
  }
  if (filter.kind !== undefined) {
    clauses.push('kind=?');
    params.push(filter.kind);
  }
  if (filter.name !== undefined) {
    clauses.push('name=?');
    params.push(filter.name);
  }
  return { clause: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

export function listSteps(db: Statements, filter: StepFilter = {}): StepRecord[] {
  const { clause, params } = stepWhere(filter);
  return db.prepare(`SELECT * FROM steps${clause} ORDER BY id`).all(...params).map(mapStep);
}

export function lastStepFailure(db: Statements, filter: StepFilter): StepRecord | undefined {
  const { clause, params } = stepWhere(filter);
  const joiner = clause ? `${clause} AND outcome='failed'` : " WHERE outcome='failed'";
  const row = db.prepare(`SELECT * FROM steps${joiner} ORDER BY id DESC LIMIT 1`).get(...params);
  return row ? mapStep(row) : undefined;
}

export function stepCount(db: Statements, filter: StepFilter): number {
  const { clause, params } = stepWhere(filter);
  return integer(db, `SELECT count(*) n FROM steps${clause}`, ...params);
}

export function totalTokensUsed(db: Statements): number {
  return integer(db, 'SELECT coalesce(sum(coalesce(input_tokens,0)+coalesce(output_tokens,0)),0) n FROM invocations');
}

export function createAccounting(
  writer: Writer,
  stepId: number,
  assignment: { role: string; job?: string; target?: string } & Record<string, unknown>,
  tokenBudget?: number,
): StepAccounting {
  let latestId: string | undefined;
  return {
    lastInvocationId: () => latestId,
    start(prefixHash, model, promptHash, metadata, invocationId) {
      return write(writer, db => {
        if (!db.prepare('SELECT 1 FROM steps WHERE id=? AND session=? AND generation=? AND outcome IS NULL')
          .get(stepId, writer.session, writer.generation)) {
          throw new Error(`Step ${stepId} is not open`);
        }
        if (tokenBudget !== undefined && totalTokensUsed(db) >= tokenBudget) {
          throw new Error('Token budget exhausted');
        }
        const key = invocationId ?? randomUUID();
        const encodedMeta = metadata ? JSON.stringify(invocationMetadataSchema.parse(metadata)) : null;
        db.prepare(sql.INSERT_INVOCATION).run(
          key,
          stepId,
          assignment.role,
          assignment.job ?? metadata?.job ?? null,
          model,
          prefixHash,
          promptHash,
          assignment.target ?? null,
          JSON.stringify(assignment),
          null,
          null,
          null,
          encodedMeta,
          null,
          null,
          null,
          null,
          null,
          null,
          Date.now(),
          null,
        );
        latestId = key;
        return key;
      });
    },
    finish(invocationId, usage, error, diagnostics) {
      const parsedUsage = meterSchema.parse(usage);
      const encodedDiag = diagnostics && Object.values(diagnostics).some(v => v !== undefined)
        ? JSON.stringify(diagnosticsSchema.parse(diagnostics))
        : null;
      write(writer, db => {
        const changed = db.prepare(sql.FINISH_INVOCATION).run(
          Date.now(),
          parsedUsage.input ?? null,
          parsedUsage.output ?? null,
          parsedUsage.cacheRead ?? null,
          parsedUsage.cacheWrite ?? null,
          parsedUsage.cost ?? null,
          error ?? null,
          JSON.stringify(parsedUsage),
          encodedDiag,
          invocationId,
          stepId,
        ).changes;
        if (!changed) throw new Error('Invalid invocation receipt');
      });
    },
  };
}

export function completeInvocation(writer: Writer, invocationId: string, output: Result): Result {
  const parsed = result.parse(output);
  write(writer, db => {
    const changed = db.prepare('UPDATE invocations SET output_json=? WHERE id=?').run(JSON.stringify(parsed), invocationId).changes;
    if (!changed) throw new Error(`Unknown invocation: ${invocationId}`);
  });
  return parsed;
}

export function recordInvocation(writer: Writer, input: RecordInvocationInput): InvocationRecord {
  const parsedOutput = input.output === undefined || input.output === null ? null : result.parse(input.output);
  const parsedUsage = input.usage === undefined || input.usage === null ? null : meterSchema.parse(input.usage);
  const parsedDiag = input.diagnostics && Object.values(input.diagnostics).some(v => v !== undefined)
    ? diagnosticsSchema.parse(input.diagnostics)
    : null;
  const parsedMeta = input.metadata ? invocationMetadataSchema.parse(input.metadata) : null;
  const id = input.id ?? randomUUID();
  const startedAt = input.startedAt ?? Date.now();
  const endedAt = input.endedAt === undefined ? startedAt : input.endedAt;
  return write(writer, db => {
    db.prepare(sql.INSERT_INVOCATION).run(
      id,
      input.stepId,
      input.role,
      input.job ?? parsedMeta?.job ?? null,
      input.model,
      input.prefixHash,
      input.promptHash,
      input.targetTree ?? null,
      input.input === undefined ? null : JSON.stringify(input.input),
      parsedOutput === null ? null : JSON.stringify(parsedOutput),
      parsedUsage === null ? null : JSON.stringify(parsedUsage),
      parsedDiag === null ? null : JSON.stringify(parsedDiag),
      parsedMeta === null ? null : JSON.stringify(parsedMeta),
      parsedUsage?.input ?? null,
      parsedUsage?.output ?? null,
      parsedUsage?.cacheRead ?? null,
      parsedUsage?.cacheWrite ?? null,
      parsedUsage?.cost ?? null,
      input.error ?? null,
      startedAt,
      endedAt,
    );
    return mapInvocation(db.prepare('SELECT * FROM invocations WHERE id=?').get(id));
  });
}

export function listInvocations(
  db: Statements,
  filter: { stepId?: number; generation?: number; session?: string } = {},
): InvocationRecord[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter.stepId !== undefined) {
    clauses.push('i.step_id=?');
    params.push(filter.stepId);
  }
  if (filter.generation !== undefined) {
    clauses.push('s.generation=?');
    params.push(filter.generation);
  }
  if (filter.session !== undefined) {
    clauses.push('s.session=?');
    params.push(filter.session);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT i.* FROM invocations i JOIN steps s ON s.id=i.step_id${where} ORDER BY i.started_at,i.id`)
    .all(...params).map(mapInvocation);
}

export function recordOutOfScopeEdits(
  writer: Writer,
  stepId: number,
  context: { unitId?: string | null; taskId?: string | null },
  edits: readonly OutOfScopeEditInput[],
): OutOfScopeEditRecord[] {
  if (!edits.length) return [];
  return write(writer, db => {
    const now = Date.now();
    const stmt = db.prepare(
      'INSERT INTO out_of_scope_edits(step_id,generation,unit_id,task_id,path,justification,created_at) VALUES(?,?,?,?,?,?,?)',
    );
    const created: OutOfScopeEditRecord[] = [];
    for (const edit of edits) {
      const id = Number(stmt.run(
        stepId,
        writer.generation,
        context.unitId ?? null,
        context.taskId ?? null,
        edit.path,
        edit.justification ?? null,
        now,
      ).lastInsertRowid);
      created.push({
        id,
        stepId,
        generation: writer.generation,
        unitId: context.unitId ?? null,
        taskId: context.taskId ?? null,
        path: edit.path,
        justification: edit.justification ?? null,
        auditStatus: 'pending',
        auditNote: null,
        createdAt: now,
      });
    }
    return created;
  });
}

export function reviewOutOfScopeEdits(writer: Writer, reviews: readonly OutOfScopeEditReview[]): void {
  if (!reviews.length) return;
  write(writer, db => {
    const byId = db.prepare('UPDATE out_of_scope_edits SET audit_status=?,audit_note=? WHERE id=? AND generation=?');
    for (const review of reviews) {
      if (review.id !== undefined) {
        byId.run(review.status, review.note ?? null, review.id, writer.generation);
        continue;
      }
      if (review.path === undefined) throw new Error('Out-of-scope edit review requires id or path');
      const clauses = ['generation=?', 'path=?', "audit_status='pending'"];
      const params: SQLInputValue[] = [review.status, review.note ?? null, writer.generation, review.path];
      if (review.unitId !== undefined && review.unitId !== null) {
        clauses.push('unit_id=?');
        params.push(review.unitId);
      }
      if (review.taskId !== undefined && review.taskId !== null) {
        clauses.push('task_id=?');
        params.push(review.taskId);
      }
      db.prepare(`UPDATE out_of_scope_edits SET audit_status=?,audit_note=? WHERE ${clauses.join(' AND ')}`).run(...params);
    }
  });
}

export function listOutOfScopeEdits(
  db: Statements,
  filter: { generation?: number; stepId?: number; unitId?: string; taskId?: string; status?: AuditStatus } = {},
): OutOfScopeEditRecord[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter.generation !== undefined) {
    clauses.push('generation=?');
    params.push(filter.generation);
  }
  if (filter.stepId !== undefined) {
    clauses.push('step_id=?');
    params.push(filter.stepId);
  }
  if (filter.unitId !== undefined) {
    clauses.push('unit_id=?');
    params.push(filter.unitId);
  }
  if (filter.taskId !== undefined) {
    clauses.push('task_id=?');
    params.push(filter.taskId);
  }
  if (filter.status !== undefined) {
    clauses.push('audit_status=?');
    params.push(filter.status);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM out_of_scope_edits${where} ORDER BY id`).all(...params).map(mapOutOfScopeEdit);
}

export function recordGateRuns(
  writer: Writer,
  stepId: number,
  scope: string,
  gates: readonly Gate[],
  unitId?: string | null,
): GateRunRecord[] {
  if (!gates.length) return [];
  return write(writer, db => {
    const now = Date.now();
    const stmt = db.prepare(
      'INSERT INTO gate_runs(step_id,scope,unit_id,gate_name,severity,passed,skipped,exit_code,duration_ms,diagnostics,waiver,findings_json,attribution_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const created: GateRunRecord[] = [];
    for (const gate of gates) {
      const severity: GateSeverity = gate.severity ?? 'hard';
      const id = Number(stmt.run(
        stepId,
        scope,
        unitId ?? null,
        gate.name,
        severity,
        gate.passed ? 1 : 0,
        gate.skipped ? 1 : 0,
        gate.exitCode ?? null,
        Math.max(0, Math.round(gate.durationMs)),
        gate.diagnostics,
        gate.waiver ?? null,
        gate.findings ? JSON.stringify(gate.findings) : null,
        gate.attribution ? JSON.stringify(gate.attribution) : null,
        now,
      ).lastInsertRowid);
      created.push({
        id,
        stepId,
        scope,
        unitId: unitId ?? null,
        gateName: gate.name,
        severity,
        passed: gate.passed,
        skipped: Boolean(gate.skipped),
        exitCode: gate.exitCode ?? null,
        durationMs: Math.max(0, Math.round(gate.durationMs)),
        diagnostics: gate.diagnostics,
        waiver: gate.waiver ?? null,
        findings: gate.findings ?? null,
        attribution: gate.attribution ?? null,
        createdAt: now,
      });
    }
    return created;
  });
}

export function listGateRuns(
  db: Statements,
  filter: { stepId?: number; generation?: number; scope?: string; unitId?: string } = {},
): GateRunRecord[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter.stepId !== undefined) {
    clauses.push('g.step_id=?');
    params.push(filter.stepId);
  }
  if (filter.generation !== undefined) {
    clauses.push('s.generation=?');
    params.push(filter.generation);
  }
  if (filter.scope !== undefined) {
    clauses.push('g.scope=?');
    params.push(filter.scope);
  }
  if (filter.unitId !== undefined) {
    clauses.push('g.unit_id=?');
    params.push(filter.unitId);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT g.* FROM gate_runs g JOIN steps s ON s.id=g.step_id${where} ORDER BY g.id`)
    .all(...params).map(mapGateRun);
}

export function latestPassingGates(
  db: Statements,
  filter: { generation?: number; scope: string; unitId?: string | null },
): string[] {
  const gen = filter.generation ?? currentGeneration(db);
  if (gen === undefined) return [];
  const unitId = filter.unitId ?? null;
  return db.prepare(sql.LATEST_PASSING_GATES)
    .all(gen, filter.scope, unitId, unitId)
    .map(row => gateNameRow.parse(row).gate_name);
}

export function recordFindings(
  writer: Writer,
  stepId: number,
  context: { unitId?: string | null; taskId?: string | null },
  findings: readonly RecordFindingInput[],
): FindingRecord[] {
  if (!findings.length) return [];
  return write(writer, db => {
    const now = Date.now();
    const stmt = db.prepare(sql.INSERT_FINDING);
    const created: FindingRecord[] = [];
    for (const item of findings) {
      const status: FindingStatus = item.status ?? 'open';
      const paths = [...item.paths];
      const obligations = [...(item.obligations ?? [])];
      const id = Number(stmt.run(
        writer.generation,
        context.unitId ?? null,
        context.taskId ?? null,
        stepId,
        item.code,
        item.severity ?? null,
        item.category ?? null,
        item.repairGroup ?? null,
        item.message,
        JSON.stringify(paths),
        JSON.stringify(obligations),
        item.evidence === undefined ? null : JSON.stringify(item.evidence),
        item.test ? JSON.stringify(item.test) : null,
        status,
        item.deferredToStage ?? null,
        now,
        now,
      ).lastInsertRowid);
      created.push({
        id,
        generation: writer.generation,
        unitId: context.unitId ?? null,
        taskId: context.taskId ?? null,
        originStepId: stepId,
        code: item.code,
        severity: item.severity ?? null,
        category: item.category ?? null,
        repairGroup: item.repairGroup ?? null,
        message: item.message,
        paths,
        obligations,
        evidence: item.evidence === undefined ? null : item.evidence,
        test: item.test ?? null,
        status,
        deferredToStage: item.deferredToStage ?? null,
        resolvedStepId: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    return created;
  });
}

export function listFindings(
  db: Statements,
  filter: {
    generation?: number;
    unitId?: string | null;
    taskId?: string | null;
    status?: FindingStatus | readonly FindingStatus[];
    originStepId?: number;
  } = {},
): FindingRecord[] {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  const gen = filter.generation ?? currentGeneration(db);
  if (gen !== undefined) {
    clauses.push('generation=?');
    params.push(gen);
  }
  if (filter.unitId !== undefined) {
    if (filter.unitId === null) clauses.push('unit_id IS NULL');
    else {
      clauses.push('unit_id=?');
      params.push(filter.unitId);
    }
  }
  if (filter.taskId !== undefined) {
    if (filter.taskId === null) clauses.push('task_id IS NULL');
    else {
      clauses.push('task_id=?');
      params.push(filter.taskId);
    }
  }
  if (filter.originStepId !== undefined) {
    clauses.push('origin_step_id=?');
    params.push(filter.originStepId);
  }
  if (filter.status !== undefined) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (!statuses.length) return [];
    clauses.push(`status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM findings${where} ORDER BY id`).all(...params).map(mapFinding);
}

export function listOpenFindings(
  db: Statements,
  filter: { generation?: number; unitId?: string | null; taskId?: string | null } = {},
): FindingRecord[] {
  return listFindings(db, { ...filter, status: 'open' });
}

export function listDeferredFindings(db: Statements, stage?: 4 | 5, generation?: number): FindingRecord[] {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return [];
  if (stage === undefined) {
    return db.prepare("SELECT * FROM findings WHERE generation=? AND status='deferred' ORDER BY id").all(gen).map(mapFinding);
  }
  return db.prepare(
    "SELECT * FROM findings WHERE generation=? AND status='deferred' AND (deferred_to_stage IS NULL OR deferred_to_stage<=?) ORDER BY id",
  ).all(gen, stage).map(mapFinding);
}

export function updateFindingsStatus(
  writer: Writer,
  findingIds: readonly number[],
  status: FindingStatus,
  detail: { resolvedStepId?: number | null; deferredToStage?: 4 | 5 | null } = {},
): void {
  if (!findingIds.length) return;
  write(writer, db => {
    const now = Date.now();
    const stmt = db.prepare(
      'UPDATE findings SET status=?,resolved_step_id=coalesce(?,resolved_step_id),deferred_to_stage=coalesce(?,deferred_to_stage),updated_at=? WHERE id=? AND generation=?',
    );
    for (const id of findingIds) {
      stmt.run(status, detail.resolvedStepId ?? null, detail.deferredToStage ?? null, now, id, writer.generation);
    }
  });
}

export function reopenFindings(writer: Writer, findingIds: readonly number[]): void {
  if (!findingIds.length) return;
  write(writer, db => {
    const now = Date.now();
    const stmt = db.prepare("UPDATE findings SET status='open',resolved_step_id=NULL,updated_at=? WHERE id=? AND generation=?");
    for (const id of findingIds) {
      stmt.run(now, id, writer.generation);
    }
  });
}
