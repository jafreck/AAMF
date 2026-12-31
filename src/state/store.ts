import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  checkResultSchema,
  deriveUnitScopeFromTasks,
  DomainError,
  issue,
  skippedSourceSchema,
  sourceRange,
  type CheckResult,
  type GuidanceOrigin,
  type GuidanceRecord,
  type GuidanceScope,
  type Issue,
  type Plan,
  type Revision,
  type Role,
  type SkippedSource,
  type SourceRange,
  type Task,
  type Unit,
  type Usage,
} from '../contracts.ts';
import { atomic, write, type Statements, type Writer } from './transaction.ts';
import type { RunStatus } from './schema.ts';
import * as sql from './sql.generated.ts';

export type WorkStage = 'oracle' | 'migration';
export type CheckpointRepo = 'target' | 'oracle';
type UnitStatus = 'pending' | 'running' | 'verifying' | 'reviewing' | 'done' | 'paused' | 'failed';
type TaskStatus = 'pending' | 'running' | 'done' | 'paused' | 'failed';
export type AttemptScope = 'setup' | 'oracle' | 'oracle-unit' | 'unit' | 'finalization';
export type ReviewMode = 'none' | 'unit' | 'task';
type AttemptKind =
  | 'plan'
  | 'plan-unit'
  | 'replan'
  | 'scaffold'
  | 'task'
  | 'check'
  | 'repair'
  | 'review'
  | 'conflict'
  | 'merge';

export class TaskIdCollisionError extends Error {
  readonly collisions: readonly string[];
  constructor(collisions: readonly string[]) {
    super(`Task ID collision with existing work items: ${collisions.join(', ')}`);
    this.name = 'TaskIdCollisionError';
    this.collisions = collisions;
  }
}
type AttemptStatus = 'running' | 'passed' | 'failed' | 'paused' | 'cancelled' | 'interrupted';
type EventKind = 'session' | 'checkpoint' | 'undo' | 'rewind' | 'retry' | 'replan' | 'guidance' | 'export' | 'oracle';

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

export interface AttemptRecord {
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
  readonly diagnostics: string | null;
  readonly findings: readonly Issue[];
  readonly checks: readonly CheckResult[];
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly cost: number | null;
  readonly durationMs: number | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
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
  status: z.enum(['init', 'planned', 'scaffolded', 'running', 'paused', 'completed', 'failed', 'cancelled']),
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
  stage: z.enum(['oracle', 'migration']),
  root: z.string(),
  package_name: z.string().nullable(),
  contract: z.string(),
  sources_json: z.string(),
  ranges_json: z.string().nullable(),
  source_lines: z.number(),
  status: z.enum(['pending', 'running', 'verifying', 'reviewing', 'done', 'paused', 'failed']),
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
  status: z.enum(['pending', 'running', 'done', 'paused', 'failed']),
  base_commit: z.string().nullable(),
  commit_sha: z.string().nullable(),
  attempts: z.number(),
  order_index: z.number(),
  updated_at: z.number(),
});

const guidanceRowSchema = z.object({
  id: z.number(),
  scope: z.enum(['global', 'unit', 'task']),
  target_id: z.string().nullable(),
  body: z.string(),
  active: z.number(),
  origin: z.enum(['config', 'operator', 'replan', 'oracle']),
  created_at: z.number(),
});

const attemptRowSchema = z.object({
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

const checkpointRowSchema = z.object({
  name: z.string(),
  stage: z.number(),
  repo: z.enum(['target', 'oracle']),
  commit_sha: z.string(),
  tree_sha: z.string(),
  unit_id: z.string().nullable(),
  created_at: z.number(),
});

const eventRowSchema = z.object({
  id: z.number(),
  session_id: z.string().nullable(),
  kind: z.enum(['session', 'checkpoint', 'undo', 'rewind', 'retry', 'replan', 'guidance', 'export', 'oracle']),
  target: z.string().nullable(),
  from_commit: z.string().nullable(),
  to_commit: z.string().nullable(),
  archive_ref: z.string().nullable(),
  detail_json: z.string().nullable(),
  created_at: z.number(),
});

const unitDepRowSchema = z.object({ unit_id: z.string(), depends_on: z.string() });
const taskDepRowSchema = z.object({ task_id: z.string(), depends_on: z.string() });
const dependsOnRowSchema = z.object({ depends_on: z.string() });
const idRowSchema = z.object({ id: z.string() });
const bodyRowSchema = z.object({ body: z.string() });
const sourceManifestRowSchema = z.object({ source_manifest: z.string().nullable() });
const totalRowSchema = z.object({ total: z.number() });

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
    skippedSources: z.array(skippedSourceSchema).parse(JSON.parse(row.skipped_sources_json)),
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
    sources: z.array(z.string()).parse(JSON.parse(row.sources_json)),
    ranges: row.ranges_json ? z.array(sourceRange).parse(JSON.parse(row.ranges_json)) : undefined,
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
    sources: z.array(z.string()).parse(JSON.parse(row.sources_json)),
    paths: z.array(z.string()).parse(JSON.parse(row.paths_json)),
    ranges: row.ranges_json ? z.array(sourceRange).parse(JSON.parse(row.ranges_json)) : undefined,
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

export function mapAttempt(raw: unknown): AttemptRecord {
  const row = attemptRowSchema.parse(raw);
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
    diagnostics: row.diagnostics,
    findings: row.findings_json ? z.array(issue).parse(JSON.parse(row.findings_json)) : [],
    checks: row.checks_json ? z.array(checkResultSchema).parse(JSON.parse(row.checks_json)) : [],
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

export function getRun(db: Statements): RunRecord | undefined {
  const row = db.prepare(sql.READ_RUN).get();
  return row ? mapRun(row) : undefined;
}

export function getSourceManifest(db: Statements): string | null {
  const row = db.prepare('SELECT source_manifest FROM runs LIMIT 1').get();
  return row ? sourceManifestRowSchema.parse(row).source_manifest : null;
}

export function setSourceBinding(
  writer: Writer,
  input: { readonly fingerprint: string; readonly manifest: string | null },
): void {
  write(writer, db => {
    const existing = getRun(db);
    if (existing?.sourceFingerprint && existing.sourceFingerprint !== input.fingerprint) {
      throw new Error('Source identity changed');
    }
    db.prepare('UPDATE runs SET source_fingerprint = ?, source_manifest = ?, updated_at = ? WHERE id = ?')
      .run(input.fingerprint, input.manifest, Date.now(), writer.runId);
  });
}

export function setRunHead(writer: Writer, rev: Revision, status?: RunStatus): void {
  write(writer, db => {
    if (status) {
      db.prepare('UPDATE runs SET head_commit = ?, head_tree = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(rev.commit, rev.tree, status, Date.now(), writer.runId);
    } else {
      db.prepare('UPDATE runs SET head_commit = ?, head_tree = ?, updated_at = ? WHERE id = ?')
        .run(rev.commit, rev.tree, Date.now(), writer.runId);
    }
  });
}

export function setOracleHead(writer: Writer, rev: Revision): void {
  write(writer, db => {
    db.prepare('UPDATE runs SET oracle_head_commit = ?, oracle_head_tree = ?, updated_at = ? WHERE id = ?')
      .run(rev.commit, rev.tree, Date.now(), writer.runId);
  });
}

export function setOracleDigest(writer: Writer, oracleDigest: string | null): void {
  write(writer, db => {
    db.prepare('UPDATE runs SET oracle_digest = ?, updated_at = ? WHERE id = ?')
      .run(oracleDigest, Date.now(), writer.runId);
  });
}

export function readUnitDepsMap(db: Statements): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const raw of db.prepare(sql.READ_UNIT_DEPS).all()) {
    const { unit_id, depends_on } = unitDepRowSchema.parse(raw);
    const list = map.get(unit_id);
    if (list) list.push(depends_on);
    else map.set(unit_id, [depends_on]);
  }
  return map;
}

export function readTaskDepsMap(db: Statements): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const raw of db.prepare(sql.READ_TASK_DEPS).all()) {
    const { task_id, depends_on } = taskDepRowSchema.parse(raw);
    const list = map.get(task_id);
    if (list) list.push(depends_on);
    else map.set(task_id, [depends_on]);
  }
  return map;
}

export function listUnits(db: Statements, stage?: WorkStage): UnitRecord[] {
  const deps = readUnitDepsMap(db);
  const rows = stage === undefined
    ? db.prepare(sql.READ_UNITS).all()
    : db.prepare('SELECT * FROM units WHERE stage = ? ORDER BY order_index, id').all(stage);
  return rows.map(row => mapUnit(row, deps));
}

export function getUnit(db: Statements, unitId: string): UnitRecord | undefined {
  const row = db.prepare('SELECT * FROM units WHERE id = ?').get(unitId);
  if (!row) return undefined;
  const deps = db.prepare('SELECT depends_on FROM unit_deps WHERE unit_id = ? ORDER BY depends_on')
    .all(unitId)
    .map(raw => dependsOnRowSchema.parse(raw).depends_on);
  return mapUnit(row, new Map([[unitId, deps]]));
}

export function listTasks(db: Statements, unitId?: string): TaskRecord[] {
  if (unitId === undefined) {
    const deps = readTaskDepsMap(db);
    return db.prepare(sql.READ_TASKS).all().map(row => mapTask(row, deps));
  }
  const deps = new Map<string, string[]>();
  for (const raw of db.prepare(sql.READ_UNIT_TASK_DEPS).all(unitId)) {
    const { task_id, depends_on } = taskDepRowSchema.parse(raw);
    const list = deps.get(task_id);
    if (list) list.push(depends_on);
    else deps.set(task_id, [depends_on]);
  }
  return db.prepare('SELECT * FROM tasks WHERE unit_id = ? ORDER BY order_index, id').all(unitId)
    .map(row => mapTask(row, deps));
}

export function getTask(db: Statements, taskId: string): TaskRecord | undefined {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) return undefined;
  const deps = db.prepare('SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on')
    .all(taskId)
    .map(raw => dependsOnRowSchema.parse(raw).depends_on);
  return mapTask(row, new Map([[taskId, deps]]));
}

export function listWorkIds(db: Statements, excludeUnitId?: string): Set<string> {
  const rows = excludeUnitId === undefined
    ? db.prepare('SELECT id FROM units UNION ALL SELECT id FROM tasks').all()
    : db.prepare('SELECT id FROM units UNION ALL SELECT id FROM tasks WHERE unit_id != ?').all(excludeUnitId);
  return new Set(rows.map(raw => idRowSchema.parse(raw).id));
}

export function loadPlan(db: Statements, stage: WorkStage = 'migration'): Plan | undefined {
  const run = getRun(db);
  const architecture = stage === 'oracle' ? run?.oracleArchitecture : run?.architecture;
  if (!run || !architecture) return undefined;
  const units = listUnits(db, stage);
  if (!units.length) return undefined;
  const unitIds = new Set(units.map(u => u.id));
  const tasks = listTasks(db).filter(t => unitIds.has(t.unitId));
  const byUnit = new Map<string, Task[]>();
  for (const task of tasks) {
    const entry: Task = {
      id: task.id,
      description: task.description,
      sources: [...task.sources],
      paths: [...task.paths],
      dependsOn: [...task.dependsOn],
      ...(task.ranges ? { ranges: [...task.ranges] } : {}),
      ...(task.estimatedLines !== null ? { estimatedLines: task.estimatedLines } : {}),
    };
    const list = byUnit.get(task.unitId);
    if (list) list.push(entry);
    else byUnit.set(task.unitId, [entry]);
  }
  return {
    architecture,
    skippedSources: stage === 'migration' ? [...run.skippedSources] : [],
    units: units.map((unit): Unit => ({
      id: unit.id,
      root: unit.root,
      contract: unit.contract,
      dependsOn: [...unit.dependsOn],
      ...(unit.sources.length ? { sources: [...unit.sources] } : {}),
      ...(unit.ranges?.length ? { ranges: [...unit.ranges] } : {}),
      sourceLines: unit.sourceLines,
      ...(unit.packageName ? { packageName: unit.packageName } : {}),
      tasks: byUnit.get(unit.id) ?? [],
    })),
  };
}

function writePlan(
  writer: Writer,
  plan: Plan,
  options: { readonly stage: WorkStage; readonly status?: RunStatus; readonly preservedUnitIds?: ReadonlySet<string> },
): void {
  write(writer, db => {
    const now = Date.now();
    const preserved = options.preservedUnitIds;
    const keptIds = new Set<string>();

    if (options.stage === 'oracle') {
      db.prepare('UPDATE runs SET oracle_architecture = ?, updated_at = ? WHERE id = ?')
        .run(plan.architecture, now, writer.runId);
    } else if (options.status) {
      db.prepare('UPDATE runs SET architecture = ?, skipped_sources_json = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(plan.architecture, JSON.stringify(plan.skippedSources), options.status, now, writer.runId);
    } else {
      db.prepare('UPDATE runs SET architecture = ?, skipped_sources_json = ?, updated_at = ? WHERE id = ?')
        .run(plan.architecture, JSON.stringify(plan.skippedSources), now, writer.runId);
    }

    if (preserved?.size) {
      const nextIds = new Set(plan.units.map(u => u.id));
      const deleteUnit = db.prepare('DELETE FROM units WHERE id = ?');
      for (const raw of db.prepare('SELECT id FROM units WHERE stage = ?').all(options.stage)) {
        const id = idRowSchema.parse(raw).id;
        if (preserved.has(id) && nextIds.has(id)) keptIds.add(id);
        else deleteUnit.run(id);
      }
    } else {
      db.prepare('DELETE FROM units WHERE stage = ?').run(options.stage);
    }

    const insertUnit = db.prepare(sql.INSERT_UNIT);
    const updateUnitPlan = db.prepare(
      'UPDATE units SET root = ?, package_name = ?, contract = ?, sources_json = ?, ranges_json = ?, source_lines = ?, order_index = ?, updated_at = ? WHERE id = ?',
    );
    const selectUnitDeps = db.prepare('SELECT depends_on FROM unit_deps WHERE unit_id = ?');
    const deleteUnitDep = db.prepare('DELETE FROM unit_deps WHERE unit_id = ? AND depends_on = ?');
    const insertUnitDep = db.prepare('INSERT OR IGNORE INTO unit_deps(unit_id, depends_on) VALUES(?, ?)');
    const insertTask = db.prepare(sql.INSERT_TASK);
    const insertTaskDep = db.prepare('INSERT INTO task_deps(task_id, depends_on) VALUES(?, ?)');

    plan.units.forEach((unit, unitIndex) => {
      const derived = !unit.sources?.length && unit.tasks.length > 0
        ? deriveUnitScopeFromTasks(unit.tasks)
        : undefined;
      const unitSources = unit.sources?.length ? [...new Set(unit.sources)].sort() : (derived?.sources ?? []);
      const resolvedRanges = unit.ranges?.length ? unit.ranges : derived?.ranges;
      const unitRanges = resolvedRanges?.length ? JSON.stringify(resolvedRanges) : null;
      if (keptIds.has(unit.id)) {
        updateUnitPlan.run(
          unit.root, unit.packageName ?? null, unit.contract,
          JSON.stringify(unitSources), unitRanges, unit.sourceLines ?? 0,
          unitIndex, now, unit.id,
        );
      } else {
        insertUnit.run(
          unit.id, options.stage, unit.root, unit.packageName ?? null, unit.contract,
          JSON.stringify(unitSources),
          unitRanges,
          unit.sourceLines ?? 0,
          'pending', null, null, null, 0, 0, 0, unitIndex, now,
        );
      }
    });

    for (const unit of plan.units) {
      if (keptIds.has(unit.id)) {
        const nextDeps = new Set(unit.dependsOn);
        for (const raw of selectUnitDeps.all(unit.id)) {
          const dep = dependsOnRowSchema.parse(raw).depends_on;
          if (!nextDeps.has(dep)) deleteUnitDep.run(unit.id, dep);
        }
      }
      for (const dep of unit.dependsOn) insertUnitDep.run(unit.id, dep);
      if (!keptIds.has(unit.id)) {
        unit.tasks.forEach((task, taskIndex) => {
          insertTask.run(
            task.id, unit.id, task.description, JSON.stringify(task.sources), JSON.stringify(task.paths),
            task.ranges ? JSON.stringify(task.ranges) : null, task.estimatedLines ?? null,
            'pending', null, null, 0, taskIndex, now,
          );
        });
        for (const task of unit.tasks) {
          for (const dep of task.dependsOn) insertTaskDep.run(task.id, dep);
        }
      }
    }

    db.prepare("DELETE FROM guidance WHERE scope = 'unit' AND target_id NOT IN (SELECT id FROM units)").run();
    db.prepare("DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)").run();
  });
}

export function savePlan(writer: Writer, plan: Plan, stage: WorkStage = 'migration'): void {
  writePlan(writer, plan, { stage, ...(stage === 'migration' ? { status: 'planned' as const } : {}) });
}

export function applyPlanUpdate(
  writer: Writer,
  nextPlan: Plan,
  preservedUnitIds: ReadonlySet<string>,
  stage: WorkStage = 'migration',
): void {
  writePlan(writer, nextPlan, { stage, preservedUnitIds });
}

export function saveUnitTasks(
  writer: Writer,
  unitId: string,
  tasks: readonly Task[],
  skippedSources: readonly SkippedSource[] = [],
  remainingSourceLines?: number,
): void {
  write(writer, db => {
    const unit = getUnit(db, unitId);
    if (!unit) throw new Error(`Unknown unit: ${unitId}`);
    const existingIds = listWorkIds(db, unitId);
    const collisions = tasks.map(t => t.id).filter(id => existingIds.has(id));
    if (collisions.length) throw new TaskIdCollisionError(collisions);

    const now = Date.now();
    db.prepare('DELETE FROM tasks WHERE unit_id = ?').run(unitId);
    const insertTask = db.prepare(sql.INSERT_TASK);
    const insertTaskDep = db.prepare('INSERT INTO task_deps(task_id, depends_on) VALUES(?, ?)');
    tasks.forEach((task, index) => {
      insertTask.run(
        task.id, unitId, task.description, JSON.stringify(task.sources), JSON.stringify(task.paths),
        task.ranges ? JSON.stringify(task.ranges) : null, task.estimatedLines ?? null,
        'pending', null, null, 0, index, now,
      );
    });
    for (const task of tasks) {
      for (const dep of task.dependsOn) insertTaskDep.run(task.id, dep);
    }
    db.prepare("DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)").run();

    if (skippedSources.length) {
      const newlySkipped = new Set<string>(skippedSources.map(item => item.path));
      if (unit.stage === 'migration') {
        const run = getRun(db);
        if (run) {
          const merged = new Map(run.skippedSources.map(item => [item.path, item]));
          for (const item of skippedSources) merged.set(item.path, item);
          const sortedSkipped = [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
          db.prepare('UPDATE runs SET skipped_sources_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(sortedSkipped), now, writer.runId);
        }
      }
      const remainingSources = unit.sources.filter(file => !newlySkipped.has(file));
      const nextSourceLines = remainingSourceLines ?? unit.sourceLines;
      db.prepare('UPDATE units SET sources_json = ?, source_lines = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(remainingSources), nextSourceLines, now, unitId);
    }
  });
}

export function updateUnit(
  writer: Writer,
  unitId: string,
  patch: {
    readonly status?: UnitStatus;
    readonly baseCommit?: string | null;
    readonly branch?: Revision | null;
    readonly mergedCommit?: string | null;
    readonly needsReverify?: boolean;
    readonly repairAttempts?: number;
    readonly reviewRounds?: number;
  },
): void {
  write(writer, db => {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (patch.baseCommit !== undefined) {
      sets.push('base_commit = ?');
      values.push(patch.baseCommit);
    }
    if (patch.branch !== undefined) {
      sets.push('branch_commit = ?');
      values.push(patch.branch?.commit ?? null);
    }
    if (patch.mergedCommit !== undefined) {
      sets.push('merged_commit = ?');
      values.push(patch.mergedCommit);
    }
    if (patch.needsReverify !== undefined) {
      sets.push('needs_reverify = ?');
      values.push(patch.needsReverify ? 1 : 0);
    }
    if (patch.repairAttempts !== undefined) {
      sets.push('repair_attempts = ?');
      values.push(patch.repairAttempts);
    }
    if (patch.reviewRounds !== undefined) {
      sets.push('review_rounds = ?');
      values.push(patch.reviewRounds);
    }
    sets.push('updated_at = ?');
    values.push(Date.now(), unitId);
    const result = db.prepare(`UPDATE units SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    if (!result.changes) throw new Error(`Unknown unit: ${unitId}`);
  });
}

export function updateTask(
  writer: Writer,
  taskId: string,
  patch: {
    readonly status?: TaskStatus;
    readonly baseCommit?: string | null;
    readonly commitSha?: string | null;
    readonly attempts?: number;
  },
): void {
  write(writer, db => {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (patch.baseCommit !== undefined) {
      sets.push('base_commit = ?');
      values.push(patch.baseCommit);
    }
    if (patch.commitSha !== undefined) {
      sets.push('commit_sha = ?');
      values.push(patch.commitSha);
    }
    if (patch.attempts !== undefined) {
      sets.push('attempts = ?');
      values.push(patch.attempts);
    }
    sets.push('updated_at = ?');
    values.push(Date.now(), taskId);
    const result = db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    if (!result.changes) throw new Error(`Unknown task: ${taskId}`);
  });
}

export function resetUnitAndTasks(writer: Writer, unitId: string): string[] {
  return write(writer, db => {
    const now = Date.now();
    const taskIds = db.prepare('SELECT id FROM tasks WHERE unit_id = ? ORDER BY order_index, id')
      .all(unitId)
      .map(raw => idRowSchema.parse(raw).id);
    const result = db.prepare(
      "UPDATE units SET status = 'pending', base_commit = NULL, branch_commit = NULL, merged_commit = NULL, needs_reverify = 0, repair_attempts = 0, review_rounds = 0, updated_at = ? WHERE id = ?",
    ).run(now, unitId);
    if (!result.changes) throw new Error(`Unknown unit: ${unitId}`);
    db.prepare(
      "UPDATE tasks SET status = 'pending', base_commit = NULL, commit_sha = NULL, attempts = 0, updated_at = ? WHERE unit_id = ?",
    ).run(now, unitId);
    return taskIds;
  });
}

export function updateTaskCommitsBatch(
  writer: Writer,
  updates: readonly { readonly id: string; readonly baseCommit?: string; readonly commitSha?: string }[],
): void {
  if (!updates.length) return;
  write(writer, db => {
    const now = Date.now();
    const stmtBoth = db.prepare('UPDATE tasks SET base_commit = ?, commit_sha = ?, updated_at = ? WHERE id = ?');
    const stmtBase = db.prepare('UPDATE tasks SET base_commit = ?, updated_at = ? WHERE id = ?');
    const stmtSha = db.prepare('UPDATE tasks SET commit_sha = ?, updated_at = ? WHERE id = ?');
    for (const item of updates) {
      const result = item.baseCommit !== undefined && item.commitSha !== undefined
        ? stmtBoth.run(item.baseCommit, item.commitSha, now, item.id)
        : item.baseCommit !== undefined
          ? stmtBase.run(item.baseCommit, now, item.id)
          : item.commitSha !== undefined
            ? stmtSha.run(item.commitSha, now, item.id)
            : undefined;
      if (result && !result.changes) throw new Error(`Unknown task: ${item.id}`);
    }
  });
}

function syncGlobalGuidanceByOrigin(writer: Writer, origin: 'config' | 'oracle', entries: readonly string[]): void {
  write(writer, db => {
    const desired = new Set(entries);
    const existing = listGuidance(db).filter(item => item.scope === 'global' && item.origin === origin);
    const byBody = new Map(existing.map(item => [item.body, item]));
    const now = Date.now();
    const updateActive = db.prepare('UPDATE guidance SET active = ? WHERE id = ?');
    for (const item of existing) {
      const wantActive = desired.has(item.body);
      if (item.active !== wantActive) updateActive.run(wantActive ? 1 : 0, item.id);
    }
    const insert = db.prepare(
      "INSERT INTO guidance(scope, target_id, body, active, origin, created_at) VALUES('global', NULL, ?, 1, ?, ?)",
    );
    for (const body of desired) {
      if (!byBody.has(body)) insert.run(body, origin, now);
    }
  });
}

export function syncConfigGuidance(writer: Writer, entries: readonly string[]): void {
  syncGlobalGuidanceByOrigin(writer, 'config', entries);
}

export function syncOracleGuidance(writer: Writer, entries: readonly string[]): void {
  syncGlobalGuidanceByOrigin(writer, 'oracle', entries);
}

export function addGuidance(
  db: DatabaseSync,
  input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string; readonly origin?: GuidanceOrigin },
): GuidanceRecord {
  const targetId = input.scope === 'global' ? null : (input.targetId ?? null);
  if (input.scope !== 'global' && !targetId) {
    throw new DomainError('bad_request', `Guidance with scope ${input.scope} requires a targetId`);
  }
  return atomic(db, () => {
    if (input.scope === 'unit' && !getUnit(db, targetId!)) {
      throw new DomainError('not_found', `Unknown unit for guidance: ${targetId}`);
    }
    if (input.scope === 'task' && !getTask(db, targetId!)) {
      throw new DomainError('not_found', `Unknown task for guidance: ${targetId}`);
    }
    const now = Date.now();
    const origin = input.origin ?? 'operator';
    const id = Number(
      db.prepare('INSERT INTO guidance(scope, target_id, body, active, origin, created_at) VALUES(?, ?, ?, 1, ?, ?)')
        .run(input.scope, targetId, input.body, origin, now).lastInsertRowid,
    );
    db.prepare("INSERT INTO events(kind, target, detail_json, created_at) VALUES('guidance', ?, ?, ?)")
      .run(targetId ?? 'global', JSON.stringify({ action: 'add', id, scope: input.scope, body: input.body }), now);
    return { id, scope: input.scope, targetId, body: input.body, active: true, origin, createdAt: now };
  });
}

export function setGuidanceActive(db: DatabaseSync, guidanceId: number, active: boolean): GuidanceRecord {
  return atomic(db, () => {
    const changed = db.prepare('UPDATE guidance SET active = ? WHERE id = ?').run(active ? 1 : 0, guidanceId).changes;
    if (!changed) throw new DomainError('not_found', `Unknown guidance id: ${guidanceId}`);
    const row = db.prepare('SELECT * FROM guidance WHERE id = ?').get(guidanceId);
    const mapped = mapGuidance(row);
    db.prepare("INSERT INTO events(kind, target, detail_json, created_at) VALUES('guidance', ?, ?, ?)")
      .run(mapped.targetId ?? 'global', JSON.stringify({ action: active ? 'enable' : 'disable', id: guidanceId }), Date.now());
    return mapped;
  });
}

export function listGuidance(db: Statements, activeOnly = false): GuidanceRecord[] {
  const rows = activeOnly
    ? db.prepare('SELECT * FROM guidance WHERE active = 1 ORDER BY id').all()
    : db.prepare(sql.READ_GUIDANCE).all();
  return rows.map(mapGuidance);
}

export function activeGuidanceFor(
  db: Statements,
  unitId?: string,
  taskId?: string,
  options?: { readonly excludeOracle?: boolean },
): string[] {
  return db.prepare(sql.READ_ACTIVE_GUIDANCE)
    .all(options?.excludeOracle ? 1 : 0, unitId ?? null, unitId ?? null, taskId ?? null, taskId ?? null)
    .map(raw => bodyRowSchema.parse(raw).body);
}

export function startAttempt(
  writer: Writer,
  input: {
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly scope?: AttemptScope;
    readonly kind: AttemptKind;
    readonly role?: Role | null;
    readonly model?: string | null;
    readonly promptHash?: string | null;
    readonly baseCommit?: string | null;
  },
): number {
  const scope: AttemptScope = input.scope
    ?? (input.unitId
      ? 'unit'
      : input.kind === 'plan' || input.kind === 'scaffold'
        ? 'setup'
        : 'finalization');
  return write(writer, db => Number(
    db.prepare(sql.INSERT_ATTEMPT).run(
      writer.session,
      input.unitId ?? null,
      input.taskId ?? null,
      scope,
      input.kind,
      input.role ?? null,
      input.model ?? null,
      input.promptHash ?? null,
      input.baseCommit ?? null,
      Date.now(),
    ).lastInsertRowid,
  ));
}

export function setAttemptModel(writer: Writer, attemptId: number, model: string, promptHash: string): void {
  write(writer, db => {
    db.prepare('UPDATE attempts SET model = ?, prompt_hash = ? WHERE id = ?').run(model, promptHash, attemptId);
  });
}

export function setAttemptCommit(writer: Writer, attemptId: number, commit: string): void {
  write(writer, db => {
    db.prepare('UPDATE attempts SET result_commit = ? WHERE id = ?').run(commit, attemptId);
  });
}

export function updateAttemptChecks(
  writer: Writer,
  attemptId: number,
  checks: readonly CheckResult[],
): void {
  write(writer, db => {
    db.prepare('UPDATE attempts SET checks_json = ? WHERE id = ?').run(
      checks.length ? JSON.stringify(checks) : null,
      attemptId,
    );
  });
}

export function finishAttempt(
  writer: Writer,
  attemptId: number,
  input: {
    readonly status: AttemptStatus;
    readonly resultCommit?: string | null;
    readonly summary?: string | null;
    readonly diagnostics?: string | null;
    readonly findings?: readonly Issue[];
    readonly checks?: readonly CheckResult[];
    readonly usage?: Usage;
    readonly durationMs?: number;
  },
): void {
  write(writer, db => {
    const now = Date.now();
    db.prepare(sql.FINISH_ATTEMPT).run(
      input.status,
      input.resultCommit ?? null,
      input.summary ?? null,
      input.diagnostics ?? null,
      input.findings?.length ? JSON.stringify(input.findings) : null,
      input.checks?.length ? JSON.stringify(input.checks) : null,
      input.usage?.input ?? null,
      input.usage?.output ?? null,
      input.usage?.cacheRead ?? null,
      input.usage?.cacheWrite ?? null,
      input.usage?.cost ?? null,
      input.durationMs ?? null,
      now,
      now,
      attemptId,
    );
  });
}

export function listAttempts(
  db: Statements,
  filter?: { readonly unitId?: string; readonly taskId?: string; readonly limit?: number },
): AttemptRecord[] {
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (filter?.unitId !== undefined) {
    conditions.push('unit_id = ?');
    params.push(filter.unitId);
  }
  if (filter?.taskId !== undefined) {
    conditions.push('task_id = ?');
    params.push(filter.taskId);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  if (filter?.limit !== undefined) {
    const limit = Number.isFinite(filter.limit) ? Math.max(0, Math.trunc(filter.limit)) : 0;
    if (limit === 0) return [];
    return db.prepare(`SELECT * FROM attempts${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit)
      .reverse()
      .map(mapAttempt);
  }
  const query = where ? `SELECT * FROM attempts${where} ORDER BY id` : sql.READ_ATTEMPTS;
  return db.prepare(query).all(...params).map(mapAttempt);
}

export function totalTokensUsed(db: Statements): number {
  const row = db.prepare(
    'SELECT COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS total FROM attempts',
  ).get();
  return totalRowSchema.parse(row).total;
}

export function recordCheckpoint(
  writer: Writer,
  input: {
    readonly name: string;
    readonly stage: number;
    readonly revision: Revision;
    readonly unitId?: string | null;
    readonly repo?: CheckpointRepo;
  },
): CheckpointRecord {
  const repo: CheckpointRepo = input.repo ?? (input.stage === 1 ? 'oracle' : 'target');
  return write(writer, db => {
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO checkpoints(name, stage, repo, commit_sha, tree_sha, unit_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
    ).run(input.name, input.stage, repo, input.revision.commit, input.revision.tree, input.unitId ?? null, now);
    db.prepare("INSERT INTO events(session_id, kind, target, to_commit, created_at) VALUES(?, 'checkpoint', ?, ?, ?)")
      .run(writer.session, input.name, input.revision.commit, now);
    return {
      name: input.name,
      stage: input.stage,
      repo,
      commit: input.revision.commit,
      tree: input.revision.tree,
      unitId: input.unitId ?? null,
      createdAt: now,
    };
  });
}

export function getCheckpoint(db: Statements, name: string): CheckpointRecord | undefined {
  const row = db.prepare('SELECT * FROM checkpoints WHERE name = ?').get(name);
  return row ? mapCheckpoint(row) : undefined;
}

export function listCheckpoints(db: Statements): CheckpointRecord[] {
  return db.prepare(sql.READ_CHECKPOINTS).all().map(mapCheckpoint);
}

export function latestCheckpoint(db: Statements): CheckpointRecord | undefined {
  const row = db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC, stage DESC LIMIT 1').get();
  return row ? mapCheckpoint(row) : undefined;
}

export function recordEvent(
  db: DatabaseSync,
  input: {
    readonly sessionId?: string | null;
    readonly kind: EventKind;
    readonly target?: string | null;
    readonly fromCommit?: string | null;
    readonly toCommit?: string | null;
    readonly archiveRef?: string | null;
    readonly detail?: unknown;
  },
): number {
  return atomic(db, () => Number(
    db.prepare(
      'INSERT INTO events(session_id, kind, target, from_commit, to_commit, archive_ref, detail_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.sessionId ?? null,
      input.kind,
      input.target ?? null,
      input.fromCommit ?? null,
      input.toCommit ?? null,
      input.archiveRef ?? null,
      input.detail === undefined ? null : JSON.stringify(input.detail),
      Date.now(),
    ).lastInsertRowid,
  ));
}

export function listEvents(db: Statements): EventRecord[] {
  return db.prepare(sql.READ_EVENTS).all().map(mapEvent);
}

export function transitiveDependents(
  edges: ReadonlyMap<string, readonly string[]>,
  roots: readonly string[],
): Set<string> {
  const reverse = new Map<string, string[]>();
  for (const [node, deps] of edges) {
    for (const dep of deps) {
      const list = reverse.get(dep);
      if (list) list.push(node);
      else reverse.set(dep, [node]);
    }
  }
  const impacted = new Set<string>(roots);
  const queue = [...roots];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    for (const dependent of reverse.get(current) ?? []) {
      if (!impacted.has(dependent)) {
        impacted.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return impacted;
}

export function resolveSelector(
  db: Statements,
  selector: string,
): { readonly kind: 'unit'; readonly unitId: string } | { readonly kind: 'task'; readonly unitId: string; readonly taskId: string } {
  if (selector.startsWith('unit:')) {
    const unitId = selector.slice(5);
    if (!getUnit(db, unitId)) throw new DomainError('not_found', `Unknown unit: ${unitId}`);
    return { kind: 'unit', unitId };
  }
  if (selector.startsWith('task:')) {
    const taskId = selector.slice(5);
    const task = getTask(db, taskId);
    if (!task) throw new DomainError('not_found', `Unknown task: ${taskId}`);
    return { kind: 'task', unitId: task.unitId, taskId };
  }
  const unit = getUnit(db, selector);
  const task = getTask(db, selector);
  if (unit && task) throw new DomainError('bad_request', `Ambiguous target ${selector}; use unit:${selector} or task:${selector}`);
  if (unit) return { kind: 'unit', unitId: unit.id };
  if (task) return { kind: 'task', unitId: task.unitId, taskId: task.id };
  throw new DomainError('not_found', `Unknown target: ${selector}`);
}
