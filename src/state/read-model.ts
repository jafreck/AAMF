import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import * as query from './read-model-queries.ts';
import { open, reopen, snapshot as readSnapshot } from './schema.ts';

type Row = Record<string, SQLOutputValue>;
export const maxAttemptDetailRows = 200;

export type AttemptRecord = {
  id: number; work: string; name: string; stage: number; generation: number; stream: string; session: string;
  started: number; ended: number | null; outcome: string | null;
};
export type MeteredRecord = {
  attempt: number; input: number | null; output: number | null; cacheRead: number | null;
  cacheWrite: number | null; cost: number | null;
};
export type RoundRecord = { id: number; generation: number; boundary: 'oracle' | 'verified' | 'final'; pass: number; kind: string | null };
export type ShardRecord = { round: number; key: string; files: number; obligations: number };
export type ReviewRecord = { round: number; shard: string; findings: number; blockers: number };
export type FailureRecord = { round: number; conclusion: string | null };
export type PackageRecord = { round: number; ordinal: number; outcome: string | null };
export type AdmissionRecord = { attempt: number; admitted: number };
export type LimitRecord = { session: string; name: string };

type AttemptRow = AttemptRecord & { authored: string | null; candidate: string | null; wired: string | null };
type InvocationRow = MeteredRecord & {
  id: string; session: string; role: string; model: string | null; started: number | null; ended: number | null;
  hasError: number; assignment: number;
};
type AssignmentRow = { id: number; attempt: number; role: string; target: string | null; status: string | null };
type GateRow = { attempt: number; verification: number; name: string; passed: number; durationMs: number | null };
const identity = z.object({
  id: z.string(), generation: z.number(), revision: z.number(), owner: z.string().nullable(),
});

function readFacts(db: DatabaseSync) {
  const run = identity.parse(db.prepare(query.run).get());
  const rows = <T = Row>(sql: string) => db.prepare(sql).all() as T[];
  const plans = rows<{ id: string; source: string; attempt: number; acceptance: number; definition: string }>(query.applicablePlans);
  if (plans.length > 1) throw new Error('Multiple applicable plans');
  const tips = rows<{ stream: string; id: number; oid: string; tree: string; name: string; attempt: number; generation: number }>(query.tips);

  return {
    ...run,
    head: tips.find(t => t.stream === 'head') ?? null,
    tips,
    plan: plans[0],
    plans: rows<{ id: string; source: string; attempt: number }>(query.plans),
    sources: rows(query.sources),
    sessions: rows<{ id: string; started: number; ended: number | null; outcome: string | null; interruptedAt: number | null; hasError: number }>(query.sessions),
    work: rows(query.work),
    dependencies: rows(query.dependencies),
    compositions: rows(query.compositions),
    attempts: rows<AttemptRow>(query.attempts),
    objects: rows(query.objects),
    assignments: rows<AssignmentRow>(query.assignments),
    invocations: rows<InvocationRow>(query.invocations),
    verifications: rows(query.verifications),
    gates: rows<GateRow>(query.gates),
    findings: rows<{ id: number; attempt: number; code: string }>(query.findings),
    repairs: rows(query.repairs),
    packages: rows(query.packages),
    confirmations: rows(query.confirmations),
    decisions: rows<{ id: number; name: string; attempt: number; applicable: number; plan: string | null }>(query.decisions),
    effects: rows(query.effects),
    obligations: rows(query.obligations),
    witnesses: rows(query.witnesses),
    boundaries: rows(query.boundaries),
    members: rows(query.members),
    invalidations: rows<{ generation: number; session: string; kind: 'adopt' | 'rewind' | 'retry'; boundary: string; acceptance: number; selected: string | null }>(query.invalidations),
    retained: rows<{ generation: number; unit: string; acceptance: number }>(query.retained),
    retainedTasks: rows<{ generation: number; unit: string; task: string; acceptance: number }>(query.retainedTasks),
    exports: rows(query.exports),
    rounds: rows<RoundRecord>(query.rounds),
    shards: rows<ShardRecord>(query.shards),
    reviews: rows<ReviewRecord>(query.reviews),
    failures: rows<FailureRecord>(query.failures),
    resolutions: rows<PackageRecord>(query.resolutions),
    admissions: rows<AdmissionRecord>(query.admissions),
    limits: rows<LimitRecord>(query.limits),
    manifest: rows<{ attempt: number; ordinal: number; assignment: number | null; outcome: string | null }>(query.manifest),
  };
}

export type LedgerFacts = ReturnType<typeof readFacts>;

export type AttemptDetailRows = {
  attempts: { id: number; feedback: string | null }[];
  assignments: { id: number; attempt: number; role: string; input: string; result: string | null }[];
  invocations: {
    id: string; assignment: number; attempt: number; model: string | null; started: number | null; ended: number | null;
    error: string | null; metadata: string | null; usage: string | null;
  }[];
  gates: { attempt: number; verification: number; name: string; passed: number; exitCode: number | null; diagnostics: string | null }[];
  findings: {
    id: number; attempt: number; code: string; severity: string | null; category: string | null; message: string | null; paths: string;
  }[];
};

function attemptDetails(db: DatabaseSync, ids: readonly number[]): AttemptDetailRows {
  const list = JSON.stringify(ids);
  const bounded = (sql: string) => db.prepare(sql).all({ ids: list, limit: maxAttemptDetailRows });
  return {
    attempts: db.prepare(query.attemptFeedback).all({ ids: list }) as AttemptDetailRows['attempts'],
    assignments: bounded(query.attemptAssignments) as AttemptDetailRows['assignments'],
    invocations: bounded(query.attemptInvocations) as AttemptDetailRows['invocations'],
    gates: bounded(query.attemptGates) as AttemptDetailRows['gates'],
    findings: bounded(query.attemptFindings) as AttemptDetailRows['findings'],
  };
}

export function readLedgerFacts(file: string): LedgerFacts {
  const db = open(file, true);
  try {
    return readSnapshot(db, () => readFacts(db));
  } finally {
    db.close();
  }
}

export function readChangedLedgerFacts(file: string, previous: { id: string; revision: number }): LedgerFacts | null {
  const db = reopen(file);
  try {
    return readSnapshot(db, () => {
      if (db.prepare(query.unchanged).get(previous.id, previous.revision)) return null;
      return readFacts(db);
    });
  } finally {
    db.close();
  }
}

export function readAttemptDetails(file: string, ids: readonly number[]): AttemptDetailRows {
  if (!ids.length) return { attempts: [], assignments: [], invocations: [], gates: [], findings: [] };
  const db = reopen(file);
  try {
    return readSnapshot(db, () => attemptDetails(db, ids));
  } finally {
    db.close();
  }
}
