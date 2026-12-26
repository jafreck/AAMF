import { z } from 'zod';
import { modelUsage } from './invocation.ts';
import * as sql from './sql.generated.ts';
import type { Statements } from './transaction.ts';

export const maxAttemptDetailRows = 200;

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
const text = z.string();
const number = z.number();
const flag = z.union([z.literal(0), z.literal(1)]);
const identity = z.object({ id: text, generation: number, revision: number, owner: nullable(text) });
const plan = z.object({ id: text, source: text, attempt: number });
const tip = z.object({ stream: text, id: number, oid: text, tree: text, name: text, attempt: number, generation: number });
const source = z.object({ fingerprint: text, hasBaseline: flag, digest: text });
const session = z.object({ id: text, started: number, ended: nullable(number), outcome: nullable(text),
  interruptedAt: nullable(number), hasError: flag });
const work = z.object({ id: text, name: text, generation: number, stage: number, stream: text, policy: text,
  base: nullable(number), expected: nullable(number), plan: nullable(text), scope: text });
const dependency = z.object({ name: text, work: text, stream: text, version: number, dependency: text });
const composition = z.object({ work: text, ordinal: number, preimage: number, delta: number });
const attempt = z.object({ id: number, name: text, stage: number, generation: number, stream: text, session: text,
  started: number, ended: nullable(number), outcome: nullable(text), authored: nullable(text), candidate: nullable(text),
  wired: nullable(text), work: text });
const object = z.object({ oid: text, tree: text });
const assignment = z.object({ id: number, attempt: number, role: text, target: text, status: nullable(text) });
const metered = z.object({ attempt: number, input: nullable(number), output: nullable(number), cacheRead: nullable(number),
  cacheWrite: nullable(number), cost: nullable(number) });
const invocation = metered.extend({ id: text, session: text, role: text, model: text, started: number, ended: nullable(number),
  hasError: flag, assignment: number, coverage: nullable(text), costSource: nullable(text), observedModel: nullable(text),
  byModel: nullable(z.string().transform(value => JSON.parse(value)).pipe(z.record(text, modelUsage))),
  simulated: nullable(flag) });
const verification = z.object({ id: number, attempt: number, kind: text, subject: text, actual: text, started: number,
  ended: nullable(number), audit: nullable(number) });
const gate = z.object({ attempt: number, verification: number, name: text, passed: flag, skipped: flag, durationMs: number });
const finding = z.object({ id: number, attempt: number, code: text, paths: text, obligations: text });
const repair = z.object({ finding: number, name: text, generation: number, acceptance: nullable(number), applicable: flag, work: text });
const packageRecord = z.object({ assignment: number, base: text, authored: nullable(text), outcome: nullable(text),
  finding: number, attempt: number, acceptance: nullable(number) });
const confirmation = z.object({ acceptance: number, finding: number, verification: number });
const decision = z.object({ id: number, name: text, attempt: number, disposition: text, applicable: flag, oid: text, tree: text,
  decided: number, generation: number, plan: nullable(text), work: text });
const effect = z.object({ acceptance: number, stream: text });
const obligation = z.object({ name: text, plan: text });
const witness = z.object({ obligation: text, acceptance: number, disposition: text, verification: number, subject: text,
  actual: text, plan: text, applicable: flag, source: text });
const boundary = z.object({ name: text, acceptance: number, applicable: flag });
const member = z.object({ boundary: number, acceptance: number });
const invalidation = z.object({ generation: number, session: text, kind: z.enum(['adopt', 'rewind', 'retry']),
  boundary: text, acceptance: number, selected: nullable(text) });
const retained = z.object({ generation: number, unit: text, acceptance: number });
const retainedTask = retained.extend({ task: text });
const exportRecord = z.object({ id: number, ref: text, oid: text, expected: nullable(text), started: number,
  ended: nullable(number), hasError: flag });
const round = z.object({ id: number, generation: number, boundary: z.enum(['oracle', 'verified', 'final']),
  pass: number, kind: nullable(text) });
const shard = z.object({ round: number, key: text, files: number, obligations: number });
const review = z.object({ round: number, shard: text, findings: number, blockers: number });
const failure = z.object({ round: number, conclusion: nullable(text) });
const resolution = z.object({ round: number, ordinal: number, outcome: nullable(text) });
const admission = z.object({ attempt: number, admitted: flag });
const limit = z.object({ session: text, name: text });
const manifest = z.object({ attempt: number, ordinal: number, assignment: nullable(number), outcome: nullable(text) });
const settlement = z.object({ attempt: number, round: number, obligation: text, shard: text, kind: text, status: text,
  hasWaiver: flag, generation: number, boundary: text, base: number, commit: text, subject: text, plan: nullable(text),
  source: nullable(text), applicable: flag });

type AttemptRow = z.infer<typeof attempt>;
export type AttemptRecord = Omit<AttemptRow, 'authored' | 'candidate' | 'wired'> &
  { authored?: string | null; candidate?: string | null; wired?: string | null };
export type MeteredRecord = z.infer<typeof metered>;
export type RoundRecord = z.infer<typeof round>;
export type ShardRecord = z.infer<typeof shard>;
export type ReviewRecord = z.infer<typeof review>;
export type FailureRecord = z.infer<typeof failure>;
export type PackageRecord = z.infer<typeof resolution>;
export type AdmissionRecord = z.infer<typeof admission>;
export type LimitRecord = z.infer<typeof limit>;
export type SettlementRecord = z.infer<typeof settlement>;
export type DecisionRecord = z.infer<typeof decision>;
export type InvocationDetailRow = z.infer<typeof detailInvocation>;

const detailAttempt = z.object({ id: number, feedback: nullable(text) });
const detailAssignment = z.object({ id: number, attempt: number, role: text, input: text, result: nullable(text) });
const detailInvocation = z.object({ id: text, assignment: number, attempt: number, model: text, started: number,
  ended: nullable(number), error: nullable(text), metadata: nullable(text), usage: nullable(text),
  rawResponseBytes: nullable(number), exitCode: nullable(number), failureKind: nullable(text),
  retryAfterMs: nullable(number), reasoningTokens: nullable(number), premiumRequests: nullable(number) });
const detailGate = z.object({ attempt: number, verification: number, name: text, passed: flag, skipped: flag, exitCode: nullable(number),
  diagnostics: text, waiver: nullable(text), findings: nullable(text), binding: nullable(text) });
const detailFinding = z.object({ id: number, attempt: number, code: text, severity: nullable(text), category: nullable(text),
  message: text, paths: text, evidence: nullable(text), test: nullable(text) });
const sessionError = z.object({ id: text, outcome: nullable(text), error: nullable(text), interruptedAt: nullable(number) });
const limitDetail = z.object({ session: text, kind: z.enum(['convergence', 'repair']), name: text, reason: text, remaining: text });
const repairScope = z.object({ assignment: number, finding: number, paths: text, reason: text, approved: flag });
const repairDisposition = z.object({ attempt: number, assignment: number, base: text, authored: nullable(text), disposition: text });
const apiRequest = z.object({ id: number, generation: number, requester: text, upstream: text, reason: text, origin: nullable(number) });
const retryOption = z.object({ session: text, target: text, model: nullable(text), guidance: text });
const adoptionRecord = z.object({ id: number, session: text, generation: number, name: text, base: number, oid: text,
  message: text, acceptance: nullable(number), error: nullable(text) });
const responseRejection = z.object({ assignment: number, attempt: number, forwarded: flag });

export type AttemptDetailRows = {
  attempts: z.infer<typeof detailAttempt>[];
  assignments: z.infer<typeof detailAssignment>[];
  invocations: z.infer<typeof detailInvocation>[];
  gates: z.infer<typeof detailGate>[];
  findings: z.infer<typeof detailFinding>[];
};

function rows<T>(db: Statements, statement: string, schema: z.ZodType<T>): T[] {
  return z.array(schema).parse(db.prepare(statement).all());
}

export function readFacts(db: Statements) {
  const run = identity.parse(db.prepare(sql.READ_RUN).get());
  const plans = rows(db, sql.READ_APPLICABLE_PLANS, plan.extend({ acceptance: number, definition: text }));
  if (plans.length > 1) throw new Error('Multiple applicable plans');
  const tips = rows(db, sql.READ_TIPS, tip);
  return {
    ...run,
    head: tips.find(t => t.stream === 'head') ?? null,
    tips,
    plan: plans[0],
    plans: rows(db, sql.READ_PLANS, plan),
    sources: rows(db, sql.READ_SOURCES, source),
    sessions: rows(db, sql.READ_SESSIONS, session),
    work: rows(db, sql.READ_WORK, work),
    dependencies: rows(db, sql.READ_DEPENDENCIES, dependency),
    compositions: rows(db, sql.READ_COMPOSITIONS, composition),
    attempts: rows(db, sql.READ_ATTEMPTS, attempt),
    objects: rows(db, sql.READ_OBJECTS, object),
    assignments: rows(db, sql.READ_ASSIGNMENTS, assignment),
    invocations: rows(db, sql.READ_INVOCATIONS, invocation),
    verifications: rows(db, sql.READ_VERIFICATIONS, verification),
    gates: rows(db, sql.READ_GATES, gate),
    findings: rows(db, sql.READ_FINDINGS, finding),
    repairs: rows(db, sql.READ_REPAIRS, repair),
    packages: rows(db, sql.READ_PACKAGES, packageRecord),
    confirmations: rows(db, sql.READ_CONFIRMATIONS, confirmation),
    decisions: rows(db, sql.READ_DECISIONS, decision),
    effects: rows(db, sql.READ_EFFECTS, effect),
    obligations: rows(db, sql.READ_OBLIGATIONS, obligation),
    witnesses: rows(db, sql.READ_WITNESSES, witness),
    boundaries: rows(db, sql.READ_BOUNDARIES, boundary),
    members: rows(db, sql.READ_MEMBERS, member),
    invalidations: rows(db, sql.READ_INVALIDATIONS, invalidation),
    retained: rows(db, sql.READ_RETAINED, retained),
    retainedTasks: rows(db, sql.READ_RETAINED_TASKS, retainedTask),
    exports: rows(db, sql.READ_EXPORTS, exportRecord),
    rounds: rows(db, sql.READ_ROUNDS, round),
    shards: rows(db, sql.READ_SHARDS, shard),
    reviews: rows(db, sql.READ_REVIEWS, review),
    failures: rows(db, sql.READ_FAILURES, failure),
    resolutions: rows(db, sql.READ_RESOLUTIONS, resolution),
    admissions: rows(db, sql.READ_ADMISSIONS, admission),
    limits: rows(db, sql.READ_LIMITS, limit),
    manifest: rows(db, sql.READ_MANIFEST, manifest),
    settlements: rows(db, sql.READ_SETTLEMENTS, settlement),
  };
}

export type LedgerFacts = ReturnType<typeof readFacts>;

export function readAttemptDetails(db: Statements, ids: readonly number[]): AttemptDetailRows {
  if (!ids.length) return { attempts: [], assignments: [], invocations: [], gates: [], findings: [] };
  const list = JSON.stringify(ids);
  const bounded = <T>(statement: string, schema: z.ZodType<T>) =>
    z.array(schema).parse(db.prepare(statement).all({ ids: list, limit: maxAttemptDetailRows }));
  return {
    attempts: z.array(detailAttempt).parse(db.prepare(sql.READ_ATTEMPT_FEEDBACK).all({ ids: list })),
    assignments: bounded(sql.READ_ATTEMPT_ASSIGNMENTS, detailAssignment),
    invocations: z.array(detailInvocation).parse(db.prepare(sql.READ_ATTEMPT_INVOCATIONS)
      .all({ ids: list, limit: maxAttemptDetailRows, invocation: null })),
    gates: bounded(sql.READ_ATTEMPT_GATES, detailGate),
    findings: bounded(sql.READ_ATTEMPT_FINDINGS, detailFinding),
  };
}

export function readInvocation(db: Statements, attempt: number, id: string): InvocationDetailRow | undefined {
  const row = db.prepare(sql.READ_ATTEMPT_INVOCATIONS).get({ ids: JSON.stringify([attempt]), limit: maxAttemptDetailRows, invocation: id });
  return row && detailInvocation.parse(row);
}

export function readDiagnostics(db: Statements) {
  return {
    sessionErrors: rows(db, sql.READ_SESSION_ERRORS, sessionError),
    limits: rows(db, sql.READ_LIMIT_DETAILS, limitDetail),
    repairScopes: rows(db, sql.READ_REPAIR_SCOPES, repairScope),
    repairDispositions: rows(db, sql.READ_REPAIR_DISPOSITIONS, repairDisposition),
    apiRequests: rows(db, sql.READ_API_REQUESTS, apiRequest),
    retryOptions: rows(db, sql.READ_RETRY_OPTIONS, retryOption),
    adoptions: rows(db, sql.READ_ADOPTIONS, adoptionRecord),
    responseRejections: rows(db, sql.READ_RESPONSE_REJECTIONS, responseRejection),
  };
}

export type DiagnosticsFacts = ReturnType<typeof readDiagnostics>;

export function readMarker(db: Statements) {
  const row = z.object({ runId: text, revision: number }).parse(db.prepare(sql.READ_MARKER).get());
  return Object.freeze(row);
}
