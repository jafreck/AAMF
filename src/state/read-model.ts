import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { proposal } from '../contracts.ts';
import { usage, type Sum, type Usage, type UsageCall } from '../policy/usage.ts';
import type { CheckpointRecord, PlanRecord, SourceRecord } from './checkpoints.ts';
import {
  mapFinding,
  mapGateRun,
  mapInvocation,
  mapOutOfScopeEdit,
  mapStep,
  mapTaskState,
  mapUnitState,
  type FindingRecord,
  type GateRunRecord,
  type InvocationRecord,
  type OutOfScopeEditRecord,
  type StepRecord,
  type TaskStateRecord,
  type UnitStateRecord,
} from './execution.ts';
import { readLiveObservation } from './live.ts';
import { mapExport, type ExportRecord } from './operator.ts';
import { open, reopen, snapshot, validateIntegrity, validateSchema } from './schema.ts';
import * as sql from './sql.generated.ts';
import type { Statements } from './transaction.ts';

export { readLiveObservation };
export { usage, type Sum, type Usage, type UsageCall };
export type {
  CheckpointRecord,
  ExportRecord,
  FindingRecord,
  GateRunRecord,
  InvocationRecord,
  OutOfScopeEditRecord,
  PlanRecord,
  SourceRecord,
  StepRecord,
  TaskStateRecord,
  UnitStateRecord,
};

export type RunAvailability = 'absent' | 'uninitialized' | 'ready' | 'unreadable' | 'unsupported';

export interface RunMarker {
  readonly runId: string;
  readonly revision: number;
}

export type RunReference = RunMarker | { id: string; revision: number };

export interface RunCursor {
  readonly offset: number;
  readonly limit: number;
  readonly token?: string;
}

export interface RunPage<T> {
  readonly marker: RunMarker;
  readonly items: T[];
  readonly total: number;
  readonly offset: number;
  readonly nextOffset: number | null;
}

export class CursorError extends Error {
  readonly code = 'INVALID_CURSOR';
  readonly marker?: RunMarker;
  constructor(message: string, marker?: RunMarker) {
    super(message);
    this.marker = marker;
  }
}

export interface SessionRecord {
  id: string;
  started: number;
  ended: number | null;
  outcome: string | null;
  error: string | null;
  interruptedAt: number | null;
  settings: unknown;
  profile: string;
  planning: string;
  retryTarget: string | null;
  retryModel: string | null;
  retryGuidance: string[];
}

export type Attribution<T> = Usage & { key: T };
export type CostCoverage = Record<'complete' | 'partial' | 'estimated' | 'unknown' | 'unreported', number>;

export interface CostSummary {
  marker: RunMarker;
  usage: Usage;
  liveUsage: Usage;
  simulatedCalls: number;
  bySession: Attribution<string>[];
  byRole: Attribution<string>[];
  byModel: Attribution<string>[];
  coverage: CostCoverage;
}

export interface StepDetail {
  step: StepRecord;
  invocations: InvocationRecord[];
  gateRuns: GateRunRecord[];
  findings: FindingRecord[];
  outOfScopeEdits: OutOfScopeEditRecord[];
}

export interface DashboardFacts {
  marker: RunMarker;
  id: string;
  generation: number;
  revision: number;
  owner: string | null;
  profile: string;
  planning: string;
  head: CheckpointRecord | null;
  source: SourceRecord | null;
  activePlan: PlanRecord | null;
  plans: PlanRecord[];
  sessions: SessionRecord[];
  checkpoints: CheckpointRecord[];
  allCheckpoints: CheckpointRecord[];
  unitStates: UnitStateRecord[];
  taskStates: TaskStateRecord[];
  steps: StepRecord[];
  invocations: InvocationRecord[];
  outOfScopeEdits: OutOfScopeEditRecord[];
  gateRuns: GateRunRecord[];
  findings: FindingRecord[];
  exports: ExportRecord[];
  usage: Usage;
  liveUsage: Usage;
  simulatedCalls: number;
  bySession: Attribution<string>[];
  byRole: Attribution<string>[];
  byModel: Attribution<string>[];
  coverage: CostCoverage;
}

export type RunReportFacts = DashboardFacts;
export type ReportFacts = RunReportFacts;

export interface RunQueries {
  readonly marker: RunMarker;
  facts(): DashboardFacts;
  report(): RunReportFacts;
  cost(): CostSummary;
  step(stepId: number): StepDetail | undefined;
  steps(stepIds: readonly number[]): StepDetail[];
  invocation(id: string): InvocationRecord | undefined;
  timeline(cursor?: RunCursor): RunPage<StepRecord>;
  units(cursor?: RunCursor): RunPage<UnitStateRecord>;
  tasks(cursor?: RunCursor): RunPage<TaskStateRecord>;
  findings(cursor?: RunCursor): RunPage<FindingRecord>;
  spillovers(cursor?: RunCursor): RunPage<OutOfScopeEditRecord>;
  gates(cursor?: RunCursor): RunPage<GateRunRecord>;
  checkpoints(cursor?: RunCursor): RunPage<CheckpointRecord>;
}

export interface RunReader {
  snapshot<T>(read: (queries: RunQueries) => T): T;
  changed(previous: RunReference): RunQueries | null;
  marker(): RunMarker;
  maybeMarker(): RunMarker | null;
  availability(): RunAvailability;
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

const sessionRow = z.object({
  id: z.string(),
  started: z.number(),
  ended: z.number().nullable(),
  outcome: z.string().nullable(),
  error: z.string().nullable(),
  interrupted_at: z.number().nullable(),
  settings: z.string(),
  profile: z.string(),
  planning: z.string(),
  retry_target: z.string().nullable(),
  retry_model: z.string().nullable(),
  retry_guidance: z.string().nullable(),
});

const sourceRow = z.object({
  fingerprint: z.string(),
  baseline: z.string().nullable(),
  digest: z.string(),
  manifest: z.string().nullable(),
  overview: z.string().nullable(),
});

const planRow = z.object({
  revision: z.number(),
  generation: z.number(),
  plan_id: z.string(),
  parent_revision: z.number().nullable(),
  status: z.enum(['proposed', 'active']),
  plan_json: z.string(),
  requirements_json: z.string(),
  guidance_json: z.string(),
  reason: z.string().nullable(),
  trigger_unit: z.string().nullable(),
  created_at: z.number(),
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

export function runCursor(offset = 0, limit = 100): RunCursor {
  if (!Number.isInteger(offset) || offset < 0) throw new CursorError('Invalid cursor offset');
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new CursorError('Invalid cursor limit');
  return { offset, limit };
}

export function validateCursor(cursor: RunCursor | undefined): RunCursor {
  if (!cursor) return { offset: 0, limit: 1000 };
  return runCursor(cursor.offset, cursor.limit);
}

function pageItems<T>(marker: RunMarker, items: readonly T[], cursor?: RunCursor): RunPage<T> {
  const { offset, limit } = validateCursor(cursor);
  const sliced = items.slice(offset, offset + limit);
  const nextOffset = offset + sliced.length < items.length ? offset + sliced.length : null;
  return { marker, items: sliced, total: items.length, offset, nextOffset };
}

function mapSession(raw: unknown): SessionRecord {
  const row = sessionRow.parse(raw);
  return {
    id: row.id,
    started: row.started,
    ended: row.ended,
    outcome: row.outcome,
    error: row.error,
    interruptedAt: row.interrupted_at,
    settings: JSON.parse(row.settings),
    profile: row.profile,
    planning: row.planning,
    retryTarget: row.retry_target,
    retryModel: row.retry_model,
    retryGuidance: row.retry_guidance === null ? [] : z.array(z.string()).parse(JSON.parse(row.retry_guidance)),
  };
}

function mapPlan(raw: unknown): PlanRecord {
  const row = planRow.parse(raw);
  return {
    revision: row.revision,
    generation: row.generation,
    planId: row.plan_id,
    parentRevision: row.parent_revision,
    status: row.status,
    plan: proposal.parse(JSON.parse(row.plan_json)),
    requirements: JSON.parse(row.requirements_json),
    guidance: JSON.parse(row.guidance_json),
    reason: row.reason,
    triggerUnit: row.trigger_unit,
    createdAt: row.created_at,
  };
}

function mapCheckpoint(raw: unknown): CheckpointRecord {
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

function toUsageCall(call: InvocationRecord): UsageCall {
  return {
    input: call.inputTokens,
    output: call.outputTokens,
    cacheRead: call.cacheRead,
    cacheWrite: call.cacheWrite,
    cost: call.cost,
  };
}

function groupUsage<K extends string>(
  items: readonly InvocationRecord[],
  keyOf: (item: InvocationRecord) => K,
  compare: (a: K, b: K) => number = (a, b) => a.localeCompare(b),
): Attribution<K>[] {
  const buckets = new Map<K, UsageCall[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = buckets.get(key) ?? [];
    list.push(toUsageCall(item));
    buckets.set(key, list);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([key, calls]) => ({ key, ...usage(calls) }));
}

function computeCostFacts(
  invocations: readonly InvocationRecord[],
  steps: readonly StepRecord[],
  sessions: readonly SessionRecord[],
) {
  const sessionByStep = new Map(steps.map(s => [s.id, s.session]));
  const sessionOrder = new Map(sessions.map((s, index) => [s.id, index]));
  const coverage: CostCoverage = { complete: 0, partial: 0, estimated: 0, unknown: 0, unreported: 0 };
  const liveCalls: UsageCall[] = [];
  let simulatedCalls = 0;
  for (const call of invocations) {
    const rawUsage = call.usage;
    const simulated = rawUsage?.simulated === true || rawUsage?.costSource === 'simulated';
    if (simulated) simulatedCalls++;
    else liveCalls.push(toUsageCall(call));
    const cov = rawUsage?.coverage;
    if (cov === 'complete' || cov === 'partial' || cov === 'estimated' || cov === 'unknown') coverage[cov]++;
    else coverage.unreported++;
  }
  return {
    usage: usage(invocations.map(toUsageCall)),
    liveUsage: usage(liveCalls),
    simulatedCalls,
    bySession: groupUsage(
      invocations,
      call => sessionByStep.get(call.stepId) ?? 'unknown',
      (a, b) => (sessionOrder.get(a) ?? Number.MAX_SAFE_INTEGER) - (sessionOrder.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b),
    ),
    byRole: groupUsage(invocations, call => call.role),
    byModel: groupUsage(invocations, call => call.model),
    coverage,
  };
}

export function readFacts(db: Statements): DashboardFacts {
  const rawRun = db.prepare(sql.READ_RUN).get();
  if (!rawRun) throw new Error('Run state uninitialized');
  const run = runRow.parse(rawRun);
  const marker: RunMarker = { runId: run.id, revision: run.revision };
  const sessions = db.prepare(sql.READ_SESSIONS).all().map(mapSession);
  const sources = db.prepare(sql.READ_SOURCES).all().map(row => sourceRow.parse(row));
  const plans = db.prepare(sql.READ_PLANS).all().map(mapPlan);
  const allCheckpoints = db.prepare(sql.READ_CHECKPOINTS).all().map(mapCheckpoint);
  const allUnitStates = db.prepare(sql.READ_UNIT_STATES).all().map(mapUnitState);
  const allTaskStates = db.prepare(sql.READ_TASK_STATES).all().map(mapTaskState);
  const steps = db.prepare(sql.READ_STEPS).all().map(mapStep);
  const invocations = db.prepare(sql.READ_INVOCATIONS).all().map(mapInvocation);
  const outOfScopeEdits = db.prepare(sql.READ_OUT_OF_SCOPE_EDITS).all().map(mapOutOfScopeEdit);
  const gateRuns = db.prepare(sql.READ_GATE_RUNS).all().map(mapGateRun);
  const findings = db.prepare(sql.READ_FINDINGS).all().map(mapFinding);
  const exports = db.prepare(sql.READ_EXPORTS).all().map(mapExport);
  const checkpoints = allCheckpoints.filter(c => c.generation === run.generation);
  const unitStates = allUnitStates.filter(u => u.generation === run.generation);
  const taskStates = allTaskStates.filter(t => t.generation === run.generation);
  const activePlan = plans.filter(p => p.generation === run.generation && p.status === 'active').at(-1) ?? null;
  const costFacts = computeCostFacts(invocations, steps, sessions);
  return {
    marker,
    id: run.id,
    generation: run.generation,
    revision: run.revision,
    owner: run.owner,
    profile: run.profile,
    planning: run.planning,
    head: checkpoints.at(-1) ?? null,
    source: sources[0] ?? null,
    activePlan,
    plans,
    sessions,
    checkpoints,
    allCheckpoints,
    unitStates,
    taskStates,
    steps,
    invocations,
    outOfScopeEdits,
    gateRuns,
    findings,
    exports,
    ...costFacts,
  };
}

function buildQueries(facts: DashboardFacts): RunQueries {
  const { marker } = facts;
  const stepById = new Map(facts.steps.map(s => [s.id, s]));
  const invocationById = new Map(facts.invocations.map(i => [i.id, i]));
  function stepDetail(stepId: number): StepDetail | undefined {
    const step = stepById.get(stepId);
    if (!step) return undefined;
    return {
      step,
      invocations: facts.invocations.filter(i => i.stepId === stepId),
      gateRuns: facts.gateRuns.filter(g => g.stepId === stepId),
      findings: facts.findings.filter(f => f.originStepId === stepId || f.resolvedStepId === stepId),
      outOfScopeEdits: facts.outOfScopeEdits.filter(e => e.stepId === stepId),
    };
  }
  return {
    marker,
    facts: () => facts,
    report: () => facts,
    cost: () => ({
      marker,
      usage: facts.usage,
      liveUsage: facts.liveUsage,
      simulatedCalls: facts.simulatedCalls,
      bySession: facts.bySession,
      byRole: facts.byRole,
      byModel: facts.byModel,
      coverage: facts.coverage,
    }),
    step: stepDetail,
    steps: stepIds => stepIds.map(stepDetail).filter((entry): entry is StepDetail => entry !== undefined),
    invocation: id => invocationById.get(id),
    timeline: cursor => pageItems(marker, facts.steps, cursor),
    units: cursor => pageItems(marker, facts.unitStates, cursor),
    tasks: cursor => pageItems(marker, facts.taskStates, cursor),
    findings: cursor => pageItems(marker, facts.findings, cursor),
    spillovers: cursor => pageItems(marker, facts.outOfScopeEdits, cursor),
    gates: cursor => pageItems(marker, facts.gateRuns, cursor),
    checkpoints: cursor => pageItems(marker, facts.checkpoints, cursor),
  };
}

function inSnapshot<T>(db: DatabaseSync, body: () => T): T {
  return db.isTransaction ? body() : snapshot(db, body);
}

export function queryRun(db: DatabaseSync): RunQueries {
  return inSnapshot(db, () => buildQueries(readFacts(db)));
}

export function readReportFacts(db: DatabaseSync): RunReportFacts {
  return queryRun(db).report();
}

function emptyDatabase(db: Statements): boolean {
  return db.prepare(sql.READ_VERSION).get()?.user_version === 0 && !db.prepare(sql.READ_SCHEMA_PRESENT).get();
}

export function runAvailability(file: string): RunAvailability {
  try {
    statSync(file);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    return code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  try {
    const db = open(file, true);
    try {
      return db.prepare(sql.READ_RUN).get() ? 'ready' : 'uninitialized';
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Incompatible run.db')) {
      try {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          return emptyDatabase(db) ? 'uninitialized' : 'unsupported';
        } finally {
          db.close();
        }
      } catch {
        return 'unreadable';
      }
    }
    return 'unreadable';
  }
}

function unavailableError(status: RunAvailability, error: unknown): Error {
  const detail = (status === 'unreadable' || status === 'unsupported') && error instanceof Error
    ? `: ${error.message}`
    : '';
  return new Error(`Run state ${status}${detail}`, { cause: error });
}

function openAvailable(file: string): DatabaseSync {
  try {
    return open(file, true);
  } catch (error) {
    const status = runAvailability(file);
    if (status === 'ready') throw error;
    throw unavailableError(status, error);
  }
}

function markerReference(previous: RunReference): RunMarker {
  return 'runId' in previous ? previous : { runId: previous.id, revision: previous.revision };
}

function readMarker(db: Statements): RunMarker {
  const raw = db.prepare(sql.READ_RUN).get();
  if (!raw) throw new Error('Run state uninitialized');
  const run = runRow.parse(raw);
  return { runId: run.id, revision: run.revision };
}

export function openRunReader(file: string): RunReader {
  return {
    snapshot<T>(read: (queries: RunQueries) => T): T {
      const db = openAvailable(file);
      try {
        return snapshot(db, () => read(buildQueries(readFacts(db))));
      } finally {
        db.close();
      }
    },
    changed(previous) {
      let db: DatabaseSync;
      try {
        db = reopen(file);
      } catch (error) {
        const status = runAvailability(file);
        if (status === 'absent' || status === 'uninitialized') return null;
        if (status === 'ready') throw error;
        throw unavailableError(status, error);
      }
      try {
        return snapshot(db, () => {
          validateSchema(db);
          const marker = markerReference(previous);
          if (db.prepare(sql.READ_UNCHANGED).get(marker.runId, marker.revision)) return null;
          if (!db.prepare(sql.READ_RUN).get()) return null;
          validateIntegrity(db);
          return buildQueries(readFacts(db));
        });
      } finally {
        db.close();
      }
    },
    marker() {
      const db = openAvailable(file);
      try {
        return snapshot(db, () => readMarker(db));
      } finally {
        db.close();
      }
    },
    maybeMarker() {
      let db: DatabaseSync;
      try {
        db = openAvailable(file);
      } catch (error) {
        if (error instanceof Error && (error.message === 'Run state absent' || error.message === 'Run state uninitialized')) {
          return null;
        }
        throw error;
      }
      try {
        return snapshot(db, () => db.prepare(sql.READ_RUN).get() ? readMarker(db) : null);
      } finally {
        db.close();
      }
    },
    availability: () => runAvailability(file),
  };
}
