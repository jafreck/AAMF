import {
  deriveUnitScopeFromTasks,
  DomainError,
  type Plan,
  type Revision,
  type SkippedSource,
  type Task,
  type Unit,
} from '../contracts.ts';
import {
  dependsOnRowSchema,
  idRowSchema,
  mapTask,
  mapUnit,
  taskDepRowSchema,
  unitDepRowSchema,
  type RunStatus,
  type TaskRecord,
  type TaskStatus,
  type UnitRecord,
  type UnitStatus,
  type WorkStage,
} from './records.ts';
import { getRun } from './run-store.ts';
import * as sql from './sql.generated.ts';
import { write, type Statements, type Writer } from './transaction.ts';

export class TaskIdCollisionError extends Error {
  readonly collisions: readonly string[];
  constructor(collisions: readonly string[]) {
    super(`Task ID collision with existing work items: ${collisions.join(', ')}`);
    this.name = 'TaskIdCollisionError';
    this.collisions = collisions;
  }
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
