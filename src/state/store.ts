import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  checkResultSchema,
  dependencyBreakSchema,
  issue,
  planStateSchema,
  skippedScopeSchema,
  skippedSourceSchema,
  skippedSymbolSchema,
  sourceRange,
  type CheckResult,
  type DependencyBreak,
  type GuidanceOrigin,
  type GuidanceRecord,
  type GuidanceScope,
  type Issue,
  type Plan,
  type PlanState,
  type Revision,
  type Role,
  type SkippedScope,
  type SkippedSource,
  type SkippedSymbol,
  type SourceRange,
  type Task,
  type Unit,
  type Usage,
} from '../contracts.ts';
import { atomic, write, type Statements, type Writer } from './transaction.ts';
import type { RunStatus } from './schema.ts';
import * as sql from './sql.generated.ts';

type UnitStatus = 'pending' | 'running' | 'verifying' | 'reviewing' | 'done' | 'paused' | 'failed';
type TaskStatus = 'pending' | 'running' | 'done' | 'paused' | 'failed';
export type AttemptKind =
  | 'plan'
  | 'split-unit'
  | 'plan-unit'
  | 'replan'
  | 'scaffold'
  | 'task'
  | 'check'
  | 'repair'
  | 'review'
  | 'conflict'
  | 'merge'
  | 'finalize';
type AttemptStatus = 'running' | 'passed' | 'failed' | 'paused' | 'cancelled' | 'interrupted';
type EventKind = 'session' | 'checkpoint' | 'undo' | 'rewind' | 'retry' | 'replan' | 'guidance' | 'export';

export interface RunRecord {
  readonly id: string;
  readonly name: string;
  readonly identity: string;
  readonly owner: string | null;
  readonly revision: number;
  readonly status: RunStatus;
  readonly headCommit: string | null;
  readonly headTree: string | null;
  readonly sourceFingerprint: string | null;
  readonly sourceManifest: string | null;
  readonly architecture: string | null;
  readonly skippedSources: readonly SkippedSource[];
  readonly skippedScopes: readonly SkippedScope[];
  readonly skippedSymbols: readonly SkippedSymbol[];
  readonly dependencyBreaks: readonly DependencyBreak[];
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface UnitRecord {
  readonly id: string;
  readonly root: string;
  readonly packageName: string | null;
  readonly contract: string;
  readonly sources: readonly string[];
  readonly sourceRanges?: readonly SourceRange[];
  readonly sourceLines: number;
  readonly planState: PlanState;
  readonly atomicReason: string | null;
  readonly status: UnitStatus;
  readonly baseCommit: string | null;
  readonly branchCommit: string | null;
  readonly branchTree: string | null;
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
  source_fingerprint: z.string().nullable(),
  source_manifest: z.string().nullable(),
  architecture: z.string().nullable(),
  skipped_sources_json: z.string(),
  skipped_scopes_json: z.string(),
  skipped_symbols_json: z.string(),
  dependency_breaks_json: z.string(),
  error: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const unitRowSchema = z.object({
  id: z.string(),
  root: z.string(),
  package_name: z.string().nullable(),
  contract: z.string(),
  sources_json: z.string(),
  source_ranges_json: z.string().nullable(),
  source_lines: z.number(),
  plan_state: planStateSchema,
  atomic_reason: z.string().nullable(),
  status: z.enum(['pending', 'running', 'verifying', 'reviewing', 'done', 'paused', 'failed']),
  base_commit: z.string().nullable(),
  branch_commit: z.string().nullable(),
  branch_tree: z.string().nullable(),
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
  origin: z.enum(['config', 'operator', 'replan']),
  created_at: z.number(),
});

const attemptRowSchema = z.object({
  id: z.number(),
  session_id: z.string(),
  unit_id: z.string().nullable(),
  task_id: z.string().nullable(),
  kind: z.enum([
    'plan',
    'split-unit',
    'plan-unit',
    'replan',
    'scaffold',
    'task',
    'check',
    'repair',
    'review',
    'conflict',
    'merge',
    'finalize',
  ]),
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
  commit_sha: z.string(),
  tree_sha: z.string(),
  unit_id: z.string().nullable(),
  created_at: z.number(),
});

const eventRowSchema = z.object({
  id: z.number(),
  session_id: z.string().nullable(),
  kind: z.enum(['session', 'checkpoint', 'undo', 'rewind', 'retry', 'replan', 'guidance', 'export']),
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
const startedAtRowSchema = z.object({ started_at: z.number() });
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
    sourceFingerprint: row.source_fingerprint,
    sourceManifest: row.source_manifest,
    architecture: row.architecture,
    skippedSources: z.array(skippedSourceSchema).parse(JSON.parse(row.skipped_sources_json)),
    skippedScopes: z.array(skippedScopeSchema).parse(JSON.parse(row.skipped_scopes_json)),
    skippedSymbols: z.array(skippedSymbolSchema).parse(JSON.parse(row.skipped_symbols_json)),
    dependencyBreaks: z.array(dependencyBreakSchema).parse(JSON.parse(row.dependency_breaks_json)),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapUnit(raw: unknown, depsByUnit: ReadonlyMap<string, readonly string[]>): UnitRecord {
  const row = unitRowSchema.parse(raw);
  return {
    id: row.id,
    root: row.root,
    packageName: row.package_name,
    contract: row.contract,
    sources: z.array(z.string()).parse(JSON.parse(row.sources_json)),
    sourceRanges: row.source_ranges_json ? z.array(sourceRange).parse(JSON.parse(row.source_ranges_json)) : undefined,
    sourceLines: row.source_lines,
    planState: row.plan_state,
    atomicReason: row.atomic_reason,
    status: row.status,
    baseCommit: row.base_commit,
    branchCommit: row.branch_commit,
    branchTree: row.branch_tree,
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

export function setRunStatus(writer: Writer, status: RunStatus): void {
  write(writer, db => {
    db.prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), writer.runId);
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

export function listUnits(db: Statements): UnitRecord[] {
  const deps = readUnitDepsMap(db);
  return db.prepare(sql.READ_UNITS).all().map(row => mapUnit(row, deps));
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
  const deps = readTaskDepsMap(db);
  const rows = unitId === undefined
    ? db.prepare(sql.READ_TASKS).all()
    : db.prepare('SELECT * FROM tasks WHERE unit_id = ? ORDER BY order_index, id').all(unitId);
  return rows.map(row => mapTask(row, deps));
}

export function getTask(db: Statements, taskId: string): TaskRecord | undefined {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) return undefined;
  const deps = db.prepare('SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on')
    .all(taskId)
    .map(raw => dependsOnRowSchema.parse(raw).depends_on);
  return mapTask(row, new Map([[taskId, deps]]));
}

export function loadPlan(db: Statements): Plan | undefined {
  const run = getRun(db);
  if (!run?.architecture) return undefined;
  const units = listUnits(db);
  if (!units.length) return undefined;
  const tasks = listTasks(db);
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
    architecture: run.architecture,
    skippedSources: [...run.skippedSources],
    skippedScopes: [...run.skippedScopes],
    skippedSymbols: [...run.skippedSymbols],
    dependencyBreaks: [...run.dependencyBreaks],
    units: units.map((unit): Unit => ({
      id: unit.id,
      root: unit.root,
      contract: unit.contract,
      dependsOn: [...unit.dependsOn],
      ...(unit.packageName ? { packageName: unit.packageName } : {}),
      sources: [...unit.sources],
      ...(unit.sourceRanges ? { sourceRanges: [...unit.sourceRanges] } : {}),
      sourceLines: unit.sourceLines,
      planState: unit.planState,
      ...(unit.atomicReason ? { atomicReason: unit.atomicReason } : {}),
      tasks: byUnit.get(unit.id) ?? [],
    })),
  };
}

function insertUnitRow(
  insertUnit: ReturnType<Statements['prepare']>,
  unit: Unit,
  orderIndex: number,
  now: number,
  prior?: UnitRecord,
): void {
  insertUnit.run(
    unit.id,
    unit.root,
    unit.packageName ?? null,
    unit.contract,
    JSON.stringify(unit.sources),
    unit.sourceRanges?.length ? JSON.stringify(unit.sourceRanges) : null,
    unit.sourceLines,
    unit.planState,
    unit.atomicReason ?? null,
    prior?.status ?? 'pending',
    prior?.baseCommit ?? null,
    prior?.branchCommit ?? null,
    prior?.branchTree ?? null,
    prior?.mergedCommit ?? null,
    prior?.needsReverify ? 1 : 0,
    prior?.repairAttempts ?? 0,
    prior?.reviewRounds ?? 0,
    orderIndex,
    now,
  );
}

function insertUnitTasks(
  db: Statements,
  unitId: string,
  tasks: readonly Task[],
  now: number,
  preservedTasks?: ReadonlyMap<string, TaskRecord>,
): void {
  const insertTask = db.prepare(sql.INSERT_TASK);
  const insertTaskDep = db.prepare('INSERT INTO task_deps(task_id, depends_on) VALUES(?, ?)');
  tasks.forEach((task, taskIndex) => {
    const prior = preservedTasks?.get(task.id);
    insertTask.run(
      task.id,
      unitId,
      task.description,
      JSON.stringify(task.sources),
      JSON.stringify(task.paths),
      task.ranges ? JSON.stringify(task.ranges) : null,
      task.estimatedLines ?? null,
      prior?.status ?? 'pending',
      prior?.baseCommit ?? null,
      prior?.commitSha ?? null,
      prior?.attempts ?? 0,
      taskIndex,
      now,
    );
  });
  for (const task of tasks) {
    for (const dep of task.dependsOn) insertTaskDep.run(task.id, dep);
  }
}

function writePlan(
  writer: Writer,
  plan: Plan,
  options: { readonly status?: RunStatus; readonly preservedUnitIds?: ReadonlySet<string> },
): void {
  write(writer, db => {
    const now = Date.now();
    const preserved = options.preservedUnitIds;
    const existingUnits = preserved?.size ? new Map(listUnits(db).map(u => [u.id, u])) : undefined;
    const existingTasks = preserved?.size ? new Map(listTasks(db).map(t => [t.id, t])) : undefined;
    db.prepare('DELETE FROM units').run();
    db.prepare(sql.UPDATE_RUN_PLAN).run(
      plan.architecture,
      JSON.stringify(plan.skippedSources),
      JSON.stringify(plan.skippedScopes),
      JSON.stringify(plan.skippedSymbols),
      JSON.stringify(plan.dependencyBreaks),
      options.status ?? null,
      now,
      writer.runId,
    );
    const insertUnit = db.prepare(sql.INSERT_UNIT);
    const insertUnitDep = db.prepare('INSERT INTO unit_deps(unit_id, depends_on) VALUES(?, ?)');
    plan.units.forEach((unit, unitIndex) => {
      const prior = preserved?.has(unit.id) ? existingUnits?.get(unit.id) : undefined;
      insertUnitRow(insertUnit, unit, unitIndex, now, prior);
    });
    for (const unit of plan.units) {
      for (const dep of unit.dependsOn) insertUnitDep.run(unit.id, dep);
      insertUnitTasks(db, unit.id, unit.tasks, now, preserved?.has(unit.id) ? existingTasks : undefined);
    }
    db.prepare("DELETE FROM guidance WHERE scope = 'unit' AND target_id NOT IN (SELECT id FROM units)").run();
    db.prepare("DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)").run();
  });
}

export function savePlan(writer: Writer, plan: Plan): void {
  writePlan(writer, plan, { status: 'planned' });
}

export function saveUnitPartition(writer: Writer, plan: Plan): void {
  const ready = plan.units.every(unit => unit.planState !== 'coarse');
  writePlan(writer, plan, { status: ready ? 'planned' : undefined });
}

export function spliceUnitSplit(
  writer: Writer,
  input: {
    readonly parentId: string;
    readonly children: readonly Unit[];
    readonly rewiredDeps: ReadonlyMap<string, readonly string[]>;
    readonly skippedSources: readonly SkippedSource[];
    readonly skippedScopes: readonly SkippedScope[];
    readonly skippedSymbols: readonly SkippedSymbol[];
    readonly dependencyBreaks: readonly DependencyBreak[];
  },
): void {
  write(writer, db => {
    const parent = getUnit(db, input.parentId);
    if (!parent) throw new Error(`Unknown parent unit to splice: ${input.parentId}`);
    const now = Date.now();
    const shift = input.children.length - 1;
    if (shift > 0) {
      db.prepare('UPDATE units SET order_index = order_index + ? WHERE order_index > ?')
        .run(shift, parent.orderIndex);
    }

    const insertUnit = db.prepare(sql.INSERT_UNIT);
    const insertUnitDep = db.prepare('INSERT INTO unit_deps(unit_id, depends_on) VALUES(?, ?)');
    input.children.forEach((child, idx) => {
      insertUnitRow(insertUnit, child, parent.orderIndex + idx, now);
    });
    for (const child of input.children) {
      for (const dep of child.dependsOn) insertUnitDep.run(child.id, dep);
      if (child.tasks.length) insertUnitTasks(db, child.id, child.tasks, now);
    }

    const parentGuidance = db.prepare("SELECT * FROM guidance WHERE scope = 'unit' AND target_id = ? ORDER BY id")
      .all(input.parentId)
      .map(mapGuidance);
    if (parentGuidance.length) {
      const insertGuidance = db.prepare(
        "INSERT INTO guidance(scope, target_id, body, active, origin, created_at) VALUES('unit', ?, ?, ?, ?, ?)",
      );
      for (const child of input.children) {
        for (const item of parentGuidance) {
          insertGuidance.run(child.id, item.body, item.active ? 1 : 0, item.origin, item.createdAt);
        }
      }
    }

    const deleteUnitDeps = db.prepare('DELETE FROM unit_deps WHERE unit_id = ?');
    for (const [unitId, nextDeps] of input.rewiredDeps) {
      deleteUnitDeps.run(unitId);
      for (const dep of nextDeps) insertUnitDep.run(unitId, dep);
    }

    db.prepare('DELETE FROM units WHERE id = ?').run(input.parentId);
    db.prepare(sql.UPDATE_RUN_SKIPS).run(
      JSON.stringify(input.skippedSources),
      JSON.stringify(input.skippedScopes),
      JSON.stringify(input.skippedSymbols),
      JSON.stringify(input.dependencyBreaks),
      now,
      writer.runId,
    );
    db.prepare("DELETE FROM guidance WHERE scope = 'unit' AND target_id NOT IN (SELECT id FROM units)").run();
    db.prepare("DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)").run();
  });
}

export function promoteUnitToLeaf(writer: Writer, unitId: string): void {
  write(writer, db => {
    const changed = db.prepare("UPDATE units SET plan_state = 'leaf', updated_at = ? WHERE id = ? AND plan_state = 'coarse'")
      .run(Date.now(), unitId).changes;
    if (!changed && !getUnit(db, unitId)) throw new Error(`Unknown unit: ${unitId}`);
  });
}

export function saveUnitTasks(
  writer: Writer,
  input: {
    readonly unitId: string;
    readonly tasks: readonly Task[];
    readonly skippedSources: readonly SkippedSource[];
    readonly skippedSymbols: readonly SkippedSymbol[];
  },
): void {
  write(writer, db => {
    const current = getUnit(db, input.unitId);
    if (!current) throw new Error(`Unknown unit: ${input.unitId}`);
    const run = getRun(db);
    if (!run) throw new Error('Missing run row');
    const now = Date.now();
    db.prepare('DELETE FROM tasks WHERE unit_id = ?').run(input.unitId);
    insertUnitTasks(db, input.unitId, input.tasks, now);
    db.prepare("UPDATE units SET plan_state = 'planned', updated_at = ? WHERE id = ?")
      .run(now, input.unitId);

    if (input.skippedSources.length || input.skippedSymbols.length) {
      const skippedByPath = new Map(run.skippedSources.map(item => [item.path, item]));
      for (const item of input.skippedSources) skippedByPath.set(item.path, item);
      const nextSkippedSources = [...skippedByPath.values()].sort((a, b) => a.path.localeCompare(b.path));

      const symKey = (item: SkippedSymbol) => `${item.path}\0${item.name}\0${item.startLine}\0${item.endLine}`;
      const symMap = new Map(run.skippedSymbols.map(item => [symKey(item), item]));
      for (const item of input.skippedSymbols) symMap.set(symKey(item), item);
      const nextSkippedSymbols = [...symMap.values()].sort((a, b) =>
        a.path.localeCompare(b.path) || a.startLine - b.startLine || a.name.localeCompare(b.name),
      );

      db.prepare(sql.UPDATE_RUN_SKIPS).run(
        JSON.stringify(nextSkippedSources),
        JSON.stringify(run.skippedScopes),
        JSON.stringify(nextSkippedSymbols),
        JSON.stringify(run.dependencyBreaks),
        now,
        writer.runId,
      );
    }
    db.prepare("DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)").run();
  });
}

export function applyPlanUpdate(writer: Writer, nextPlan: Plan, preservedUnitIds: ReadonlySet<string>): void {
  writePlan(writer, nextPlan, { preservedUnitIds });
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
    const current = getUnit(db, unitId);
    if (!current) throw new Error(`Unknown unit: ${unitId}`);
    const branchCommit = patch.branch === undefined ? current.branchCommit : patch.branch?.commit ?? null;
    const branchTree = patch.branch === undefined ? current.branchTree : patch.branch?.tree ?? null;
    db.prepare(sql.UPDATE_UNIT).run(
      patch.status ?? current.status,
      patch.baseCommit === undefined ? current.baseCommit : patch.baseCommit,
      branchCommit,
      branchTree,
      patch.mergedCommit === undefined ? current.mergedCommit : patch.mergedCommit,
      (patch.needsReverify ?? current.needsReverify) ? 1 : 0,
      patch.repairAttempts ?? current.repairAttempts,
      patch.reviewRounds ?? current.reviewRounds,
      Date.now(),
      unitId,
    );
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
    const current = getTask(db, taskId);
    if (!current) throw new Error(`Unknown task: ${taskId}`);
    db.prepare(
      'UPDATE tasks SET status = ?, base_commit = ?, commit_sha = ?, attempts = ?, updated_at = ? WHERE id = ?',
    ).run(
      patch.status ?? current.status,
      patch.baseCommit === undefined ? current.baseCommit : patch.baseCommit,
      patch.commitSha === undefined ? current.commitSha : patch.commitSha,
      patch.attempts ?? current.attempts,
      Date.now(),
      taskId,
    );
  });
}

export function syncConfigGuidance(writer: Writer, entries: readonly string[]): void {
  write(writer, db => {
    const desired = new Set(entries);
    const existing = listGuidance(db).filter(item => item.scope === 'global' && item.origin === 'config');
    const byBody = new Map(existing.map(item => [item.body, item]));
    const now = Date.now();
    const updateActive = db.prepare('UPDATE guidance SET active = ? WHERE id = ?');
    for (const item of existing) {
      const wantActive = desired.has(item.body);
      if (item.active !== wantActive) updateActive.run(wantActive ? 1 : 0, item.id);
    }
    const insert = db.prepare(
      "INSERT INTO guidance(scope, target_id, body, active, origin, created_at) VALUES('global', NULL, ?, 1, 'config', ?)",
    );
    for (const body of desired) {
      if (!byBody.has(body)) insert.run(body, now);
    }
  });
}

export function addGuidance(
  db: DatabaseSync,
  input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string; readonly origin?: GuidanceOrigin },
): GuidanceRecord {
  const targetId = input.scope === 'global' ? null : (input.targetId ?? null);
  if (input.scope !== 'global' && !targetId) {
    throw new Error(`Guidance with scope ${input.scope} requires a targetId`);
  }
  return atomic(db, () => {
    if (input.scope === 'unit' && !getUnit(db, targetId!)) {
      throw new Error(`Unknown unit for guidance: ${targetId}`);
    }
    if (input.scope === 'task' && !getTask(db, targetId!)) {
      throw new Error(`Unknown task for guidance: ${targetId}`);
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
    if (!changed) throw new Error(`Unknown guidance id: ${guidanceId}`);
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

export function activeGuidanceFor(db: Statements, unitId?: string, taskId?: string): string[] {
  const all = listGuidance(db, true);
  return all
    .filter(item =>
      item.scope === 'global'
      || (unitId !== undefined && item.scope === 'unit' && item.targetId === unitId)
      || (taskId !== undefined && item.scope === 'task' && item.targetId === taskId))
    .map(item => item.body);
}

export function startAttempt(
  writer: Writer,
  input: {
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly kind: AttemptKind;
    readonly role?: Role | null;
    readonly model?: string | null;
    readonly promptHash?: string | null;
    readonly baseCommit?: string | null;
  },
): number {
  return write(writer, db => Number(
    db.prepare(sql.INSERT_ATTEMPT).run(
      writer.session,
      input.unitId ?? null,
      input.taskId ?? null,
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
    const rawStarted = db.prepare('SELECT started_at FROM attempts WHERE id = ?').get(attemptId);
    const started = rawStarted === undefined ? undefined : startedAtRowSchema.parse(rawStarted);
    const duration = input.durationMs ?? (started ? Math.max(0, now - started.started_at) : 0);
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
      duration,
      now,
      attemptId,
    );
  });
}

export function listAttempts(db: Statements, filter?: { readonly unitId?: string; readonly taskId?: string }): AttemptRecord[] {
  if (filter?.unitId !== undefined && filter?.taskId !== undefined) {
    return db.prepare('SELECT * FROM attempts WHERE unit_id = ? AND task_id = ? ORDER BY id')
      .all(filter.unitId, filter.taskId)
      .map(mapAttempt);
  }
  if (filter?.taskId !== undefined) {
    return db.prepare('SELECT * FROM attempts WHERE task_id = ? ORDER BY id').all(filter.taskId).map(mapAttempt);
  }
  if (filter?.unitId !== undefined) {
    return db.prepare('SELECT * FROM attempts WHERE unit_id = ? ORDER BY id').all(filter.unitId).map(mapAttempt);
  }
  return db.prepare(sql.READ_ATTEMPTS).all().map(mapAttempt);
}

export function totalTokensUsed(db: Statements): number {
  const row = db.prepare(
    'SELECT COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS total FROM attempts',
  ).get();
  return totalRowSchema.parse(row).total;
}

export function recordCheckpoint(
  writer: Writer,
  input: { readonly name: string; readonly stage: number; readonly revision: Revision; readonly unitId?: string | null },
): CheckpointRecord {
  return write(writer, db => {
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO checkpoints(name, stage, commit_sha, tree_sha, unit_id, created_at) VALUES(?, ?, ?, ?, ?, ?)',
    ).run(input.name, input.stage, input.revision.commit, input.revision.tree, input.unitId ?? null, now);
    db.prepare("INSERT INTO events(session_id, kind, target, to_commit, created_at) VALUES(?, 'checkpoint', ?, ?, ?)")
      .run(writer.session, input.name, input.revision.commit, now);
    return {
      name: input.name,
      stage: input.stage,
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
  const impacted = new Set<string>(roots);
  const queue = [...roots];
  while (queue.length) {
    const current = queue.shift()!;
    for (const [node, deps] of edges) {
      if (!impacted.has(node) && deps.includes(current)) {
        impacted.add(node);
        queue.push(node);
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
    if (!getUnit(db, unitId)) throw new Error(`Unknown unit: ${unitId}`);
    return { kind: 'unit', unitId };
  }
  if (selector.startsWith('task:')) {
    const taskId = selector.slice(5);
    const task = getTask(db, taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    return { kind: 'task', unitId: task.unitId, taskId };
  }
  const unit = getUnit(db, selector);
  const task = getTask(db, selector);
  if (unit && task) throw new Error(`Ambiguous target ${selector}; use unit:${selector} or task:${selector}`);
  if (unit) return { kind: 'unit', unitId: unit.id };
  if (task) return { kind: 'task', unitId: task.unitId, taskId: task.id };
  throw new Error(`Unknown target: ${selector}`);
}
