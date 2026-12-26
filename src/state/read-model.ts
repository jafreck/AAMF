import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GuidanceRecord } from '../contracts.ts';
import { readLiveObservation, type LiveObservation } from './live.ts';
import { reopen, SCHEMA_VERSION, snapshot } from './schema.ts';
import * as sql from './sql.generated.ts';
import {
  mapAttempt,
  mapCheckpoint,
  mapEvent,
  mapGuidance,
  mapRun,
  mapTask,
  mapUnit,
  type AttemptRecord,
  type CheckpointRecord,
  type EventRecord,
  type RunRecord,
  type TaskRecord,
  type UnitRecord,
} from './store.ts';
import type { Statements } from './transaction.ts';

export { readLiveObservation, type LiveObservation };

export type RunAvailability = 'absent' | 'uninitialized' | 'ready' | 'unreadable' | 'unsupported';

export interface RunMarker {
  readonly runId: string;
  readonly revision: number;
}

export interface RunHeadMarker extends RunMarker {
  readonly owner: string | null;
}

export interface CostTotals {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number;
}

export interface RunFacts {
  readonly marker: RunMarker;
  readonly run: RunRecord;
  readonly units: readonly UnitRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly guidance: readonly GuidanceRecord[];
  readonly attempts: readonly AttemptRecord[];
  readonly checkpoints: readonly CheckpointRecord[];
  readonly events: readonly EventRecord[];
  readonly totals: CostTotals;
}

const versionRow = z.object({ user_version: z.number() });
const unchangedRow = z.object({ id: z.string(), revision: z.number(), owner: z.string().nullable() });
const unitDepRow = z.object({ unit_id: z.string(), depends_on: z.string() });
const taskDepRow = z.object({ task_id: z.string(), depends_on: z.string() });

export function runAvailability(file: string): RunAvailability {
  if (!existsSync(file)) return 'absent';
  try {
    using db = new DatabaseSync(file, { readOnly: true });
    const version = versionRow.parse(db.prepare(sql.READ_VERSION).get()).user_version;
    if (version === 0) {
      const present = db.prepare(sql.READ_SCHEMA_PRESENT).get();
      return present ? 'unsupported' : 'uninitialized';
    }
    if (version !== SCHEMA_VERSION) return 'unsupported';
    const run = db.prepare(sql.READ_UNCHANGED).get();
    return run ? 'ready' : 'uninitialized';
  } catch {
    return 'unreadable';
  }
}

export function readHeadMarker(db: Statements): RunHeadMarker | null {
  const row = db.prepare(sql.READ_UNCHANGED).get();
  if (!row) return null;
  const parsed = unchangedRow.parse(row);
  return { runId: parsed.id, revision: parsed.revision, owner: parsed.owner };
}

export function readMarker(db: Statements): RunMarker | null {
  const marker = readHeadMarker(db);
  return marker ? { runId: marker.runId, revision: marker.revision } : null;
}

export function summarizeCost(attempts: readonly AttemptRecord[]): CostTotals {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  for (const attempt of attempts) {
    if (attempt.role) calls++;
    inputTokens += attempt.inputTokens ?? 0;
    outputTokens += attempt.outputTokens ?? 0;
    cacheRead += attempt.cacheRead ?? 0;
    cacheWrite += attempt.cacheWrite ?? 0;
    cost += attempt.cost ?? 0;
  }
  return { calls, inputTokens, outputTokens, cacheRead, cacheWrite, cost };
}

export function readFacts(db: Statements): RunFacts | null {
  const rawRun = db.prepare(sql.READ_RUN).get();
  if (!rawRun) return null;
  const run = mapRun(rawRun);
  const unitDeps = new Map<string, string[]>();
  for (const raw of db.prepare(sql.READ_UNIT_DEPS).all()) {
    const { unit_id, depends_on } = unitDepRow.parse(raw);
    const list = unitDeps.get(unit_id);
    if (list) list.push(depends_on);
    else unitDeps.set(unit_id, [depends_on]);
  }
  const taskDeps = new Map<string, string[]>();
  for (const raw of db.prepare(sql.READ_TASK_DEPS).all()) {
    const { task_id, depends_on } = taskDepRow.parse(raw);
    const list = taskDeps.get(task_id);
    if (list) list.push(depends_on);
    else taskDeps.set(task_id, [depends_on]);
  }
  const units = db.prepare(sql.READ_UNITS).all().map(row => mapUnit(row, unitDeps));
  const tasks = db.prepare(sql.READ_TASKS).all().map(row => mapTask(row, taskDeps));
  const guidance = db.prepare(sql.READ_GUIDANCE).all().map(mapGuidance);
  const attempts = db.prepare(sql.READ_ATTEMPTS).all().map(mapAttempt);
  const checkpoints = db.prepare(sql.READ_CHECKPOINTS).all().map(mapCheckpoint);
  const events = db.prepare(sql.READ_EVENTS).all().map(mapEvent);
  return {
    marker: { runId: run.id, revision: run.revision },
    run,
    units,
    tasks,
    guidance,
    attempts,
    checkpoints,
    events,
    totals: summarizeCost(attempts),
  };
}

export function queryRun<T>(file: string, body: (db: DatabaseSync) => T): T {
  using db = reopen(file);
  return snapshot(db, body);
}
