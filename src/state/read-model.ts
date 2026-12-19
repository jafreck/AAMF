import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import * as sql from './sql.generated.ts';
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
  const run = identity.parse(db.prepare(sql.READ_RUN).get());
  const rows = <T = Row>(statement: string) => db.prepare(statement).all() as T[];
  const plans = rows<{ id: string; source: string; attempt: number; acceptance: number; definition: string }>(sql.READ_APPLICABLE_PLANS);
  if (plans.length > 1) throw new Error('Multiple applicable plans');
  const tips = rows<{ stream: string; id: number; oid: string; tree: string; name: string; attempt: number; generation: number }>(sql.READ_TIPS);

  return {
    ...run,
    head: tips.find(t => t.stream === 'head') ?? null,
    tips,
    plan: plans[0],
    plans: rows<{ id: string; source: string; attempt: number }>(sql.READ_PLANS),
    sources: rows(sql.READ_SOURCES),
    sessions: rows<{ id: string; started: number; ended: number | null; outcome: string | null; interruptedAt: number | null; hasError: number }>(sql.READ_SESSIONS),
    work: rows(sql.READ_WORK),
    dependencies: rows(sql.READ_DEPENDENCIES),
    compositions: rows(sql.READ_COMPOSITIONS),
    attempts: rows<AttemptRow>(sql.READ_ATTEMPTS),
    objects: rows(sql.READ_OBJECTS),
    assignments: rows<AssignmentRow>(sql.READ_ASSIGNMENTS),
    invocations: rows<InvocationRow>(sql.READ_INVOCATIONS),
    verifications: rows(sql.READ_VERIFICATIONS),
    gates: rows<GateRow>(sql.READ_GATES),
    findings: rows<{ id: number; attempt: number; code: string }>(sql.READ_FINDINGS),
    repairs: rows(sql.READ_REPAIRS),
    packages: rows(sql.READ_PACKAGES),
    confirmations: rows(sql.READ_CONFIRMATIONS),
    decisions: rows<{ id: number; name: string; attempt: number; applicable: number; plan: string | null }>(sql.READ_DECISIONS),
    effects: rows(sql.READ_EFFECTS),
    obligations: rows(sql.READ_OBLIGATIONS),
    witnesses: rows(sql.READ_WITNESSES),
    boundaries: rows(sql.READ_BOUNDARIES),
    members: rows(sql.READ_MEMBERS),
    invalidations: rows<{ generation: number; session: string; kind: 'adopt' | 'rewind' | 'retry'; boundary: string; acceptance: number; selected: string | null }>(sql.READ_INVALIDATIONS),
    retained: rows<{ generation: number; unit: string; acceptance: number }>(sql.READ_RETAINED),
    retainedTasks: rows<{ generation: number; unit: string; task: string; acceptance: number }>(sql.READ_RETAINED_TASKS),
    exports: rows(sql.READ_EXPORTS),
    rounds: rows<RoundRecord>(sql.READ_ROUNDS),
    shards: rows<ShardRecord>(sql.READ_SHARDS),
    reviews: rows<ReviewRecord>(sql.READ_REVIEWS),
    failures: rows<FailureRecord>(sql.READ_FAILURES),
    resolutions: rows<PackageRecord>(sql.READ_RESOLUTIONS),
    admissions: rows<AdmissionRecord>(sql.READ_ADMISSIONS),
    limits: rows<LimitRecord>(sql.READ_LIMITS),
    manifest: rows<{ attempt: number; ordinal: number; assignment: number | null; outcome: string | null }>(sql.READ_MANIFEST),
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
  const bounded = (statement: string) => db.prepare(statement).all({ ids: list, limit: maxAttemptDetailRows });
  return {
    attempts: db.prepare(sql.READ_ATTEMPT_FEEDBACK).all({ ids: list }) as AttemptDetailRows['attempts'],
    assignments: bounded(sql.READ_ATTEMPT_ASSIGNMENTS) as AttemptDetailRows['assignments'],
    invocations: bounded(sql.READ_ATTEMPT_INVOCATIONS) as AttemptDetailRows['invocations'],
    gates: bounded(sql.READ_ATTEMPT_GATES) as AttemptDetailRows['gates'],
    findings: bounded(sql.READ_ATTEMPT_FINDINGS) as AttemptDetailRows['findings'],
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
      if (db.prepare(sql.READ_UNCHANGED).get(previous.id, previous.revision)) return null;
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
