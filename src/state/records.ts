import { z } from 'zod';
import {
  checkResultSchema,
  issue,
  roleSchema,
  skippedSourceSchema,
  sourceRange,
  type CheckResult,
  type GuidanceRecord,
  type Issue,
  type Role,
  type SkippedSource,
  type SourceRange,
} from '../contracts.ts';

const runStatusSchema = z.enum([
  'init',
  'planned',
  'scaffolded',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

const unitStatusSchema = z.enum(['pending', 'running', 'verifying', 'reviewing', 'done', 'paused', 'failed']);
export type UnitStatus = z.infer<typeof unitStatusSchema>;

const taskStatusSchema = z.enum(['pending', 'running', 'done', 'paused', 'failed']);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

const workStageSchema = z.enum(['oracle', 'migration']);
export type WorkStage = z.infer<typeof workStageSchema>;

const checkpointRepoSchema = z.enum(['target', 'oracle']);
export type CheckpointRepo = z.infer<typeof checkpointRepoSchema>;

const attemptScopeSchema = z.enum(['setup', 'oracle', 'oracle-unit', 'unit', 'finalization']);
export type AttemptScope = z.infer<typeof attemptScopeSchema>;

export type ReviewMode = 'none' | 'unit' | 'task';

const attemptKindSchema = z.enum([
  'plan',
  'plan-unit',
  'replan',
  'scaffold',
  'task',
  'check',
  'repair',
  'review',
  'conflict',
  'merge',
]);
export type AttemptKind = z.infer<typeof attemptKindSchema>;

const attemptStatusSchema = z.enum(['running', 'passed', 'failed', 'paused', 'cancelled', 'interrupted']);
export type AttemptStatus = z.infer<typeof attemptStatusSchema>;

const eventKindSchema = z.enum([
  'session',
  'checkpoint',
  'undo',
  'rewind',
  'retry',
  'replan',
  'guidance',
  'export',
  'oracle',
]);
export type EventKind = z.infer<typeof eventKindSchema>;

const guidanceScopeSchema = z.enum(['global', 'unit', 'task']);
const guidanceOriginSchema = z.enum(['config', 'operator', 'replan', 'oracle']);

export interface RunRecord {
  readonly id: string;
  readonly name: string;
  readonly identity: string;
  readonly owner: string | null;
  readonly revision: number;
  readonly status: RunStatus;
  readonly headCommit: string | null;
  readonly headTree: string | null;
  readonly oracleHeadCommit: string | null;
  readonly oracleHeadTree: string | null;
  readonly sourceFingerprint: string | null;
  readonly architecture: string | null;
  readonly oracleArchitecture: string | null;
  readonly oracleDigest: string | null;
  readonly skippedSources: readonly SkippedSource[];
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface UnitRecord {
  readonly id: string;
  readonly stage: WorkStage;
  readonly root: string;
  readonly packageName: string | null;
  readonly contract: string;
  readonly sources: readonly string[];
  readonly ranges?: readonly SourceRange[];
  readonly sourceLines: number;
  readonly status: UnitStatus;
  readonly baseCommit: string | null;
  readonly branchCommit: string | null;
  readonly mergedCommit: string | null;
  readonly needsReverify: boolean;
  readonly repairAttempts: number;
  readonly reviewRounds: number;
  readonly orderIndex: number;
  readonly updatedAt: number;
  readonly dependsOn: readonly string[];
}

export interface TaskRecord {
  readonly id: string;
  readonly unitId: string;
  readonly description: string;
  readonly sources: readonly string[];
  readonly paths: readonly string[];
  readonly ranges?: readonly SourceRange[];
  readonly estimatedLines: number | null;
  readonly status: TaskStatus;
  readonly baseCommit: string | null;
  readonly commitSha: string | null;
  readonly attempts: number;
  readonly orderIndex: number;
  readonly updatedAt: number;
  readonly dependsOn: readonly string[];
}

export interface AttemptSummaryRecord {
  readonly id: number;
  readonly sessionId: string;
  readonly unitId: string | null;
  readonly taskId: string | null;
  readonly scope: AttemptScope;
  readonly kind: AttemptKind;
  readonly role: Role | null;
  readonly model: string | null;
  readonly promptHash: string | null;
  readonly baseCommit: string | null;
  readonly resultCommit: string | null;
  readonly status: AttemptStatus;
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

export interface AttemptRecord extends AttemptSummaryRecord {
  readonly diagnostics: string | null;
  readonly findings: readonly Issue[];
  readonly checks: readonly CheckResult[];
}

export interface CheckpointRecord {
  readonly name: string;
  readonly stage: number;
  readonly repo: CheckpointRepo;
  readonly commit: string;
  readonly tree: string;
  readonly unitId: string | null;
  readonly createdAt: number;
}

export interface EventRecord {
  readonly id: number;
  readonly sessionId: string | null;
  readonly kind: EventKind;
  readonly target: string | null;
  readonly fromCommit: string | null;
  readonly toCommit: string | null;
  readonly archiveRef: string | null;
  readonly detail: unknown;
  readonly createdAt: number;
}

const runRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  identity: z.string(),
  owner: z.string().nullable(),
  revision: z.number(),
  status: runStatusSchema,
  head_commit: z.string().nullable(),
  head_tree: z.string().nullable(),
  oracle_head_commit: z.string().nullable(),
  oracle_head_tree: z.string().nullable(),
  source_fingerprint: z.string().nullable(),
  architecture: z.string().nullable(),
  oracle_architecture: z.string().nullable(),
  oracle_digest: z.string().nullable(),
  skipped_sources_json: z.string(),
  error: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const unitRowSchema = z.object({
  id: z.string(),
  stage: workStageSchema,
  root: z.string(),
  package_name: z.string().nullable(),
  contract: z.string(),
  sources_json: z.string(),
  ranges_json: z.string().nullable(),
  source_lines: z.number(),
  status: unitStatusSchema,
  base_commit: z.string().nullable(),
  branch_commit: z.string().nullable(),
  merged_commit: z.string().nullable(),
  needs_reverify: z.number(),
  repair_attempts: z.number(),
  review_rounds: z.number(),
  order_index: z.number(),
  updated_at: z.number(),
});

const taskRowSchema = z.object({
  id: z.string(),
  unit_id: z.string(),
  description: z.string(),
  sources_json: z.string(),
  paths_json: z.string(),
  ranges_json: z.string().nullable(),
  estimated_lines: z.number().nullable(),
  status: taskStatusSchema,
  base_commit: z.string().nullable(),
  commit_sha: z.string().nullable(),
  attempts: z.number(),
  order_index: z.number(),
  updated_at: z.number(),
});

const guidanceRowSchema = z.object({
  id: z.number(),
  scope: guidanceScopeSchema,
  target_id: z.string().nullable(),
  body: z.string(),
  active: z.number(),
  origin: guidanceOriginSchema,
  created_at: z.number(),
});

const attemptRowSchema = z.object({
  id: z.number(),
  session_id: z.string(),
  unit_id: z.string().nullable(),
  task_id: z.string().nullable(),
  scope: attemptScopeSchema,
  kind: attemptKindSchema,
  role: roleSchema.nullable(),
  model: z.string().nullable(),
  prompt_hash: z.string().nullable(),
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  status: attemptStatusSchema,
  summary: z.string().nullable(),
  diagnostics: z.string().nullable(),
  findings_json: z.string().nullable(),
  checks_json: z.string().nullable(),
  input_tokens: z.number().nullable(),
  output_tokens: z.number().nullable(),
  cache_read: z.number().nullable(),
  cache_write: z.number().nullable(),
  cost: z.number().nullable(),
  duration_ms: z.number().nullable(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
});

const attemptSummaryRowSchema = attemptRowSchema.omit({
  diagnostics: true,
  findings_json: true,
  checks_json: true,
});

const checkpointRowSchema = z.object({
  name: z.string(),
  stage: z.number(),
  repo: checkpointRepoSchema,
  commit_sha: z.string(),
  tree_sha: z.string(),
  unit_id: z.string().nullable(),
  created_at: z.number(),
});

const eventRowSchema = z.object({
  id: z.number(),
  session_id: z.string().nullable(),
  kind: eventKindSchema,
  target: z.string().nullable(),
  from_commit: z.string().nullable(),
  to_commit: z.string().nullable(),
  archive_ref: z.string().nullable(),
  detail_json: z.string().nullable(),
  created_at: z.number(),
});

export const unitDepRowSchema = z.object({ unit_id: z.string(), depends_on: z.string() });
export const taskDepRowSchema = z.object({ task_id: z.string(), depends_on: z.string() });
export const dependsOnRowSchema = z.object({ depends_on: z.string() });
export const idRowSchema = z.object({ id: z.string() });
export const bodyRowSchema = z.object({ body: z.string() });
export const sourceManifestRowSchema = z.object({ source_manifest: z.string().nullable() });
export const totalRowSchema = z.object({ total: z.number() });
export const stringArraySchema = z.array(z.string());
export const sourceRangeArraySchema = z.array(sourceRange);

const skippedSourceArraySchema = z.array(skippedSourceSchema);
const issueArraySchema = z.array(issue);
const checkResultArraySchema = z.array(checkResultSchema);

export function mapRun(raw: unknown): RunRecord {
  const row = runRowSchema.parse(raw);
  return {
    id: row.id,
    name: row.name,
    identity: row.identity,
    owner: row.owner,
    revision: row.revision,
    status: row.status,
    headCommit: row.head_commit,
    headTree: row.head_tree,
    oracleHeadCommit: row.oracle_head_commit,
    oracleHeadTree: row.oracle_head_tree,
    sourceFingerprint: row.source_fingerprint,
    architecture: row.architecture,
    oracleArchitecture: row.oracle_architecture,
    oracleDigest: row.oracle_digest,
    skippedSources: skippedSourceArraySchema.parse(JSON.parse(row.skipped_sources_json)),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapUnit(raw: unknown, depsByUnit: ReadonlyMap<string, readonly string[]>): UnitRecord {
  const row = unitRowSchema.parse(raw);
  return {
    id: row.id,
    stage: row.stage,
    root: row.root,
    packageName: row.package_name,
    contract: row.contract,
    sources: stringArraySchema.parse(JSON.parse(row.sources_json)),
    ranges: row.ranges_json ? sourceRangeArraySchema.parse(JSON.parse(row.ranges_json)) : undefined,
    sourceLines: row.source_lines,
    status: row.status,
    baseCommit: row.base_commit,
    branchCommit: row.branch_commit,
    mergedCommit: row.merged_commit,
    needsReverify: row.needs_reverify === 1,
    repairAttempts: row.repair_attempts,
    reviewRounds: row.review_rounds,
    orderIndex: row.order_index,
    updatedAt: row.updated_at,
    dependsOn: depsByUnit.get(row.id) ?? [],
  };
}

export function mapTask(raw: unknown, depsByTask: ReadonlyMap<string, readonly string[]>): TaskRecord {
  const row = taskRowSchema.parse(raw);
  return {
    id: row.id,
    unitId: row.unit_id,
    description: row.description,
    sources: stringArraySchema.parse(JSON.parse(row.sources_json)),
    paths: stringArraySchema.parse(JSON.parse(row.paths_json)),
    ranges: row.ranges_json ? sourceRangeArraySchema.parse(JSON.parse(row.ranges_json)) : undefined,
    estimatedLines: row.estimated_lines,
    status: row.status,
    baseCommit: row.base_commit,
    commitSha: row.commit_sha,
    attempts: row.attempts,
    orderIndex: row.order_index,
    updatedAt: row.updated_at,
    dependsOn: depsByTask.get(row.id) ?? [],
  };
}

export function mapGuidance(raw: unknown): GuidanceRecord {
  const row = guidanceRowSchema.parse(raw);
  return {
    id: row.id,
    scope: row.scope,
    targetId: row.target_id,
    body: row.body,
    active: row.active === 1,
    origin: row.origin,
    createdAt: row.created_at,
  };
}

function toAttemptSummary(row: z.infer<typeof attemptSummaryRowSchema>): AttemptSummaryRecord {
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
}

export function mapAttemptSummary(raw: unknown): AttemptSummaryRecord {
  return toAttemptSummary(attemptSummaryRowSchema.parse(raw));
}

export function mapAttempt(raw: unknown): AttemptRecord {
  const row = attemptRowSchema.parse(raw);
  return {
    ...toAttemptSummary(row),
    diagnostics: row.diagnostics,
    findings: row.findings_json ? issueArraySchema.parse(JSON.parse(row.findings_json)) : [],
    checks: row.checks_json ? checkResultArraySchema.parse(JSON.parse(row.checks_json)) : [],
  };
}

export function mapCheckpoint(raw: unknown): CheckpointRecord {
  const row = checkpointRowSchema.parse(raw);
  return {
    name: row.name,
    stage: row.stage,
    repo: row.repo,
    commit: row.commit_sha,
    tree: row.tree_sha,
    unitId: row.unit_id,
    createdAt: row.created_at,
  };
}

export function mapEvent(raw: unknown): EventRecord {
  const row = eventRowSchema.parse(raw);
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind,
    target: row.target,
    fromCommit: row.from_commit,
    toCommit: row.to_commit,
    archiveRef: row.archive_ref,
    detail: row.detail_json === null ? null : JSON.parse(row.detail_json),
    createdAt: row.created_at,
  };
}
