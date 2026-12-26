import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id as idSchema, type Plan, type Revision } from '../contracts.ts';
import {
  activePlan,
  checkpoint,
  currentGeneration,
  ensureObject,
  latestCheckpoint,
  listCheckpoints,
  listPlans,
  type CheckpointRecord,
} from './checkpoints.ts';
import { listTaskStates, listUnitStates } from './execution.ts';
import { configDigest } from './schema.ts';
import { atomic, write, type Statements, type Writer } from './transaction.ts';

export type ExportKind = 'export' | 'rewind' | 'retry' | 'adopt';

export interface RunIdentity {
  id: string;
  config: string;
  owner: string | null;
  generation: number;
  revision: number;
  profile: string;
  planning: string;
}

export interface ExportRecord {
  id: number;
  kind: ExportKind;
  generation: number;
  session: string | null;
  source: string | null;
  ref: string | null;
  expected: string | null;
  oid: string | null;
  boundary: string | null;
  detail: unknown;
  startedAt: number;
  endedAt: number | null;
  error: string | null;
}

export interface RewindPreview {
  generation: number;
  nextGeneration: number;
  target: CheckpointRecord;
  preservedCheckpoints: string[];
  discardedCheckpoints: string[];
  preservedUnits: string[];
  discardedUnits: string[];
}

export interface RetryPreview {
  generation: number;
  nextGeneration: number;
  targetKind: 'unit' | 'task';
  unitId: string;
  taskId: string | null;
  baseCheckpoint: CheckpointRecord;
  preservedUnits: string[];
  invalidatedUnits: string[];
  preservedTasks: string[];
  invalidatedTasks: string[];
}

export interface AdoptionInput {
  revision: Revision;
  boundary?: string;
  message?: string;
  stepId?: number | null;
}

const runRow = z.object({
  id: z.string(),
  config: z.string(),
  owner: z.string().nullable(),
  generation: z.number(),
  revision: z.number(),
  profile: z.string(),
  planning: z.string(),
});

const guidanceRow = z.object({ retry_guidance: z.string().nullable() });

const exportRow = z.object({
  id: z.number(),
  kind: z.enum(['export', 'rewind', 'retry', 'adopt']),
  generation: z.number(),
  session: z.string().nullable(),
  source: z.string().nullable(),
  ref: z.string().nullable(),
  expected: z.string().nullable(),
  oid: z.string().nullable(),
  boundary: z.string().nullable(),
  detail_json: z.string().nullable(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
  error: z.string().nullable(),
});

const checkpointRow = z.object({
  id: z.number(),
  generation: z.number(),
  name: z.string(),
  stage: z.number(),
  oid: z.string(),
  tree: z.string(),
  parent: z.number().nullable(),
  step_id: z.number().nullable(),
  created_at: z.number(),
});

export function mapExport(raw: unknown): ExportRecord {
  const row = exportRow.parse(raw);
  return {
    id: row.id,
    kind: row.kind,
    generation: row.generation,
    session: row.session,
    source: row.source,
    ref: row.ref,
    expected: row.expected,
    oid: row.oid,
    boundary: row.boundary,
    detail: row.detail_json === null ? null : JSON.parse(row.detail_json),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    error: row.error,
  };
}

export function runIdentity(db: Statements): RunIdentity | undefined {
  const row = db.prepare('SELECT id,config,owner,generation,revision,profile,planning FROM runs LIMIT 1').get();
  return row ? runRow.parse(row) : undefined;
}

export function matchingRun(db: Statements, config: unknown): RunIdentity {
  const row = runIdentity(db);
  if (!row) throw new Error('No run to resume');
  if (row.config !== configDigest(config)) throw new Error('Migration configuration changed; use a fresh run');
  return row;
}

export function recordRetrySession(
  writer: Writer,
  target: string,
  model?: string,
  guidance: readonly string[] = [],
): void {
  write(writer, db => {
    db.prepare('UPDATE sessions SET retry_target=?,retry_model=?,retry_guidance=? WHERE id=?')
      .run(target, model ?? null, JSON.stringify([...guidance]), writer.session);
  });
}

export function retryGuidance(db: Statements, session?: string): readonly string[] {
  const row = session !== undefined
    ? db.prepare('SELECT retry_guidance FROM sessions WHERE id=?').get(session)
    : db.prepare('SELECT retry_guidance FROM sessions ORDER BY started DESC,rowid DESC LIMIT 1').get();
  if (!row) return [];
  const raw = guidanceRow.parse(row).retry_guidance;
  return raw === null ? [] : z.array(z.string()).parse(JSON.parse(raw));
}

export function exportSource(db: Statements, source: string, generation?: number): CheckpointRecord {
  if (source === 'head') {
    const head = latestCheckpoint(db, generation);
    if (!head) throw new Error('No checkpoints recorded');
    return head;
  }
  if (source.startsWith('unit:')) {
    const match = /^unit:([^@]+)(?:@v([1-9]\d*))?$/.exec(source);
    if (!match || !idSchema.safeParse(match[1]).success) throw new Error(`Invalid unit selector: ${source}`);
    const unitName = `unit:${match[1]}`;
    if (!match[2]) {
      const found = checkpoint(db, unitName, generation);
      if (!found) throw new Error(`Unknown unit checkpoint: ${source}`);
      return found;
    }
    const offset = z.int().positive().parse(Number(match[2])) - 1;
    const sql = generation === undefined
      ? 'SELECT c.id,c.generation,c.name,c.stage,c.oid,o.tree,c.parent,c.step_id,c.created_at FROM checkpoints c JOIN git_objects o ON o.oid=c.oid WHERE c.name=? ORDER BY c.id LIMIT 1 OFFSET ?'
      : 'SELECT c.id,c.generation,c.name,c.stage,c.oid,o.tree,c.parent,c.step_id,c.created_at FROM checkpoints c JOIN git_objects o ON o.oid=c.oid WHERE c.generation=? AND c.name=? ORDER BY c.id LIMIT 1 OFFSET ?';
    const raw = generation === undefined
      ? db.prepare(sql).get(unitName, offset)
      : db.prepare(sql).get(generation, unitName, offset);
    if (!raw) throw new Error(`Unknown unit version: ${source}`);
    const row = checkpointRow.parse(raw);
    return {
      id: row.id,
      generation: row.generation,
      name: row.name,
      stage: row.stage,
      commit: row.oid,
      tree: row.tree,
      parent: row.parent,
      stepId: row.step_id,
      createdAt: row.created_at,
    };
  }
  if (source.startsWith('safe:')) {
    const name = source.slice(5);
    const found = checkpoint(db, name, generation);
    if (!found) throw new Error(`Unknown safe point: ${name}`);
    return found;
  }
  throw new Error('Export source must be head, safe:<name> or unit:<id>[@vN]');
}

export function requestExport(
  db: DatabaseSync,
  source: string,
  target: CheckpointRecord,
  ref: string,
  expected: string,
): number {
  return atomic(db, () => {
    const current = exportSource(db, source);
    if (current.id !== target.id || current.commit !== target.commit) {
      throw new Error('Export source changed; retry explicitly');
    }
    const gen = currentGeneration(db) ?? target.generation;
    return Number(db.prepare(
      "INSERT INTO exports(kind,generation,source,ref,expected,oid,boundary,started_at) VALUES('export',?,?,?,?,?,?,?)",
    ).run(gen, source, ref, expected, target.commit, target.name, Date.now()).lastInsertRowid);
  });
}

export function settleExport(db: DatabaseSync, requestId: number, error?: string): void {
  atomic(db, () => {
    const changed = db.prepare(
      "UPDATE exports SET ended_at=?,error=? WHERE id=? AND kind='export' AND ended_at IS NULL",
    ).run(Date.now(), error ?? null, requestId).changes;
    if (!changed) throw new Error('Missing open export request');
  });
}

export function listExports(db: Statements, kind?: ExportKind): ExportRecord[] {
  if (kind !== undefined) {
    return db.prepare('SELECT * FROM exports WHERE kind=? ORDER BY id').all(kind).map(mapExport);
  }
  return db.prepare('SELECT * FROM exports ORDER BY id').all().map(mapExport);
}

function transitiveDependents(graph: ReadonlyMap<string, readonly string[]>, roots: readonly string[]): Set<string> {
  const impacted = new Set<string>(roots);
  const queue = [...roots];
  while (queue.length) {
    const current = queue.shift()!;
    for (const [node, deps] of graph) {
      if (!impacted.has(node) && deps.includes(current)) {
        impacted.add(node);
        queue.push(node);
      }
    }
  }
  return impacted;
}

function resolveTarget(plan: Plan, target: string): { kind: 'unit'; unitId: string } | { kind: 'task'; unitId: string; taskId: string } {
  if (target.startsWith('unit:')) {
    const unitId = target.slice(5);
    if (!plan.units.some(u => u.id === unitId)) throw new Error(`Unknown retry unit: ${unitId}`);
    return { kind: 'unit', unitId };
  }
  if (target.startsWith('task:')) {
    const taskId = target.slice(5);
    const owner = plan.units.find(u => u.tasks.some(t => t.id === taskId));
    if (!owner) throw new Error(`Unknown retry task: ${taskId}`);
    return { kind: 'task', unitId: owner.id, taskId };
  }
  const unitMatch = plan.units.find(u => u.id === target);
  const taskOwner = plan.units.find(u => u.tasks.some(t => t.id === target));
  if (unitMatch && taskOwner) throw new Error('Ambiguous retry target; use unit:<id> or task:<id>');
  if (unitMatch) return { kind: 'unit', unitId: unitMatch.id };
  if (taskOwner) return { kind: 'task', unitId: taskOwner.id, taskId: target };
  throw new Error(`Unknown retry target: ${target}`);
}

export function previewRewind(db: Statements, targetCheckpoint: string): RewindPreview {
  const gen = currentGeneration(db);
  if (gen === undefined) throw new Error('No run to rewind');
  const target = checkpoint(db, targetCheckpoint, gen);
  if (!target) throw new Error(`Unknown checkpoint: ${targetCheckpoint}`);
  const all = listCheckpoints(db, gen);
  const preserved = all.filter(c => c.id <= target.id);
  const discarded = all.filter(c => c.id > target.id);
  const preservedNames = new Set(preserved.map(c => c.name));
  const units = listUnitStates(db, gen);
  const preservedUnits = units.filter(u => preservedNames.has(`unit:${u.unitId}`)).map(u => u.unitId);
  const discardedUnits = units.filter(u => !preservedNames.has(`unit:${u.unitId}`)).map(u => u.unitId);
  return {
    generation: gen,
    nextGeneration: gen + 1,
    target,
    preservedCheckpoints: preserved.map(c => c.name),
    discardedCheckpoints: discarded.map(c => c.name),
    preservedUnits,
    discardedUnits,
  };
}

function copyCheckpoints(db: Statements, nextGen: number, entries: readonly CheckpointRecord[]): Map<number, number> {
  const idMap = new Map<number, number>();
  const stmt = db.prepare(
    'INSERT INTO checkpoints(generation,name,stage,oid,parent,step_id,created_at) VALUES(?,?,?,?,?,?,?)',
  );
  for (const entry of entries) {
    const mappedParent = entry.parent !== null ? (idMap.get(entry.parent) ?? null) : null;
    const newId = Number(stmt.run(
      nextGen,
      entry.name,
      entry.stage,
      entry.commit,
      mappedParent,
      entry.stepId,
      entry.createdAt,
    ).lastInsertRowid);
    idMap.set(entry.id, newId);
  }
  return idMap;
}

function copyLatestPlans(db: Statements, fromGen: number, nextGen: number): void {
  const plans = listPlans(db, fromGen);
  if (!plans.length) return;
  const active = plans.filter(p => p.status === 'active').at(-1) ?? plans.at(-1);
  if (!active) return;
  db.prepare(
    'INSERT INTO plans(generation,plan_id,parent_revision,status,plan_json,requirements_json,guidance_json,reason,trigger_unit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(
    nextGen,
    active.planId,
    active.revision,
    active.status,
    JSON.stringify(active.plan),
    JSON.stringify(active.requirements),
    JSON.stringify(active.guidance),
    active.reason,
    active.triggerUnit,
    active.createdAt,
  );
}

function copyUnitAndTasks(db: Statements, fromGen: number, nextGen: number, unitIds: readonly string[]): void {
  if (!unitIds.length) return;
  const allowed = new Set(unitIds);
  const units = listUnitStates(db, fromGen).filter(u => allowed.has(u.unitId));
  const unitStmt = db.prepare(
    'INSERT INTO unit_states(generation,unit_id,phase,base_oid,current_oid,merged_oid,needs_reverify,verify_repairs,parity_rounds,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  );
  const taskStmt = db.prepare(
    'INSERT INTO task_states(generation,unit_id,task_id,status,base_oid,result_oid,audit_failures,updated_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  for (const unit of units) {
    unitStmt.run(
      nextGen,
      unit.unitId,
      unit.phase,
      unit.baseOid,
      unit.currentOid,
      unit.mergedOid,
      unit.needsReverify ? 1 : 0,
      unit.verifyRepairs,
      unit.parityRounds,
      unit.updatedAt,
    );
    for (const task of listTaskStates(db, unit.unitId, fromGen)) {
      taskStmt.run(
        nextGen,
        task.unitId,
        task.taskId,
        task.status,
        task.baseOid,
        task.resultOid,
        task.auditFailures,
        task.updatedAt,
      );
    }
  }
}

export function rewindRun(writer: Writer, targetCheckpoint: string): Writer {
  const nextGen = write(writer, db => {
    const plan = previewRewind(db, targetCheckpoint);
    const all = listCheckpoints(db, writer.generation);
    const preserved = all.filter(c => c.id <= plan.target.id);
    if (plan.target.stage >= 1) copyLatestPlans(db, writer.generation, plan.nextGeneration);
    copyCheckpoints(db, plan.nextGeneration, preserved);
    copyUnitAndTasks(db, writer.generation, plan.nextGeneration, plan.preservedUnits);
    db.prepare('UPDATE runs SET generation=? WHERE id=?').run(plan.nextGeneration, writer.runId);
    const now = Date.now();
    db.prepare(
      "INSERT INTO exports(kind,generation,session,source,oid,boundary,detail_json,started_at,ended_at) VALUES('rewind',?,?,?,?,?,?,?,?)",
    ).run(
      plan.nextGeneration,
      writer.session,
      targetCheckpoint,
      plan.target.commit,
      plan.target.name,
      JSON.stringify({
        fromGeneration: writer.generation,
        preservedCheckpoints: plan.preservedCheckpoints,
        discardedCheckpoints: plan.discardedCheckpoints,
        preservedUnits: plan.preservedUnits,
        discardedUnits: plan.discardedUnits,
      }),
      now,
      now,
    );
    return plan.nextGeneration;
  });
  return { ...writer, generation: nextGen };
}

export function previewRetry(db: Statements, target: string): RetryPreview {
  const gen = currentGeneration(db);
  if (gen === undefined) throw new Error('No run to retry');
  const currentPlan = activePlan(db, gen);
  if (!currentPlan) throw new Error('No active plan to retry against');
  const resolved = resolveTarget(currentPlan.plan, target);
  const unitGraph = new Map(currentPlan.plan.units.map(u => [u.id, u.dependsOn]));
  const invalidatedSet = transitiveDependents(unitGraph, [resolved.unitId]);
  const existingUnits = listUnitStates(db, gen);
  const preservedUnits = existingUnits.filter(u => !invalidatedSet.has(u.unitId)).map(u => u.unitId);
  const invalidatedUnits = currentPlan.plan.units.filter(u => invalidatedSet.has(u.id)).map(u => u.id);
  const preservedTasks: string[] = [];
  const invalidatedTasks: string[] = [];
  if (resolved.kind === 'task') {
    const owner = currentPlan.plan.units.find(u => u.id === resolved.unitId)!;
    const taskGraph = new Map(owner.tasks.map(t => [t.id, t.dependsOn]));
    const invalidatedTaskSet = transitiveDependents(taskGraph, [resolved.taskId]);
    for (const task of owner.tasks) {
      if (invalidatedTaskSet.has(task.id)) invalidatedTasks.push(task.id);
      else preservedTasks.push(task.id);
    }
  }
  const checkpoints = listCheckpoints(db, gen);
  const preservedCheckpointSet = new Set(['init', 'plan', 'skeleton', ...preservedUnits.map(u => `unit:${u}`)]);
  const keptCheckpoints = checkpoints.filter(c => preservedCheckpointSet.has(c.name));
  const baseCheckpoint = keptCheckpoints.at(-1);
  if (!baseCheckpoint) throw new Error('Missing base checkpoint for retry');
  return {
    generation: gen,
    nextGeneration: gen + 1,
    targetKind: resolved.kind,
    unitId: resolved.unitId,
    taskId: resolved.kind === 'task' ? resolved.taskId : null,
    baseCheckpoint,
    preservedUnits,
    invalidatedUnits,
    preservedTasks,
    invalidatedTasks,
  };
}

export function retryTarget(writer: Writer, target: string): Writer {
  const nextGen = write(writer, db => {
    const plan = previewRetry(db, target);
    copyLatestPlans(db, writer.generation, plan.nextGeneration);
    const preservedCheckpointSet = new Set(['init', 'plan', 'skeleton', ...plan.preservedUnits.map(u => `unit:${u}`)]);
    const keptCheckpoints = listCheckpoints(db, writer.generation).filter(c => preservedCheckpointSet.has(c.name));
    copyCheckpoints(db, plan.nextGeneration, keptCheckpoints);
    copyUnitAndTasks(db, writer.generation, plan.nextGeneration, plan.preservedUnits);
    if (plan.targetKind === 'task') {
      const oldUnit = listUnitStates(db, writer.generation).find(u => u.unitId === plan.unitId);
      const oldTasks = listTaskStates(db, plan.unitId, writer.generation);
      const preservedTaskSet = new Set(plan.preservedTasks);
      const keptTasks = oldTasks.filter(t => preservedTaskSet.has(t.taskId));
      const latestKeptOid = keptTasks.filter(t => t.resultOid !== null).at(-1)?.resultOid ?? oldUnit?.baseOid ?? null;
      const now = Date.now();
      db.prepare(
        "INSERT INTO unit_states(generation,unit_id,phase,base_oid,current_oid,merged_oid,needs_reverify,verify_repairs,parity_rounds,updated_at) VALUES(?,?,'tasks',?,?,NULL,0,0,0,?)",
      ).run(plan.nextGeneration, plan.unitId, oldUnit?.baseOid ?? null, latestKeptOid, now);
      const taskStmt = db.prepare(
        'INSERT INTO task_states(generation,unit_id,task_id,status,base_oid,result_oid,audit_failures,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      );
      for (const task of keptTasks) {
        taskStmt.run(
          plan.nextGeneration,
          task.unitId,
          task.taskId,
          task.status,
          task.baseOid,
          task.resultOid,
          task.auditFailures,
          task.updatedAt,
        );
      }
      for (const taskId of plan.invalidatedTasks) {
        taskStmt.run(plan.nextGeneration, plan.unitId, taskId, 'pending', null, null, 0, now);
      }
    }
    db.prepare('UPDATE runs SET generation=? WHERE id=?').run(plan.nextGeneration, writer.runId);
    const now = Date.now();
    db.prepare(
      "INSERT INTO exports(kind,generation,session,source,oid,boundary,detail_json,started_at,ended_at) VALUES('retry',?,?,?,?,?,?,?,?)",
    ).run(
      plan.nextGeneration,
      writer.session,
      target,
      plan.baseCheckpoint.commit,
      plan.baseCheckpoint.name,
      JSON.stringify({
        fromGeneration: writer.generation,
        targetKind: plan.targetKind,
        unitId: plan.unitId,
        taskId: plan.taskId,
        preservedUnits: plan.preservedUnits,
        invalidatedUnits: plan.invalidatedUnits,
        preservedTasks: plan.preservedTasks,
        invalidatedTasks: plan.invalidatedTasks,
      }),
      now,
      now,
    );
    return plan.nextGeneration;
  });
  return { ...writer, generation: nextGen };
}

export function recordAdoption(
  writer: Writer,
  input: AdoptionInput,
): { writer: Writer; checkpoint: CheckpointRecord } {
  const result = write(writer, db => {
    ensureObject(db, input.revision);
    const nextGen = writer.generation + 1;
    copyLatestPlans(db, writer.generation, nextGen);
    const existingCheckpoints = listCheckpoints(db, writer.generation);
    const idMap = copyCheckpoints(db, nextGen, existingCheckpoints);
    const existingUnits = listUnitStates(db, writer.generation).map(u => u.unitId);
    copyUnitAndTasks(db, writer.generation, nextGen, existingUnits);
    const prevHead = existingCheckpoints.at(-1);
    const parentId = prevHead ? (idMap.get(prevHead.id) ?? null) : null;
    const boundary = input.boundary ?? 'adopted';
    const now = Date.now();
    const cpId = Number(db.prepare(
      'INSERT INTO checkpoints(generation,name,stage,oid,parent,step_id,created_at) VALUES(?,?,?,?,?,?,?)',
    ).run(nextGen, boundary, 4, input.revision.commit, parentId, input.stepId ?? null, now).lastInsertRowid);
    db.prepare('UPDATE runs SET generation=? WHERE id=?').run(nextGen, writer.runId);
    db.prepare(
      "INSERT INTO exports(kind,generation,session,oid,boundary,detail_json,started_at,ended_at) VALUES('adopt',?,?,?,?,?,?,?)",
    ).run(
      nextGen,
      writer.session,
      input.revision.commit,
      boundary,
      JSON.stringify({ fromGeneration: writer.generation, message: input.message ?? null }),
      now,
      now,
    );
    const adopted: CheckpointRecord = {
      id: cpId,
      generation: nextGen,
      name: boundary,
      stage: 4,
      commit: input.revision.commit,
      tree: input.revision.tree,
      parent: parentId,
      stepId: input.stepId ?? null,
      createdAt: now,
    };
    return { nextGen, checkpoint: adopted };
  });
  return { writer: { ...writer, generation: result.nextGen }, checkpoint: result.checkpoint };
}
