import { z } from 'zod';
import { proposal, result } from '../contracts.ts';
import { modelUsage } from './invocation.ts';
import { attemptRepairJson, auditMetaJson, convergenceStateJson, exportPayload, invalidationPayload, limitPayload, lineageJson,
  packageJson, parseJson, recordedGateJson, sourceJson, workDeltaJson, workDepJson } from './json-types.ts';
import * as sql from './sql.generated.ts';
import type { Statements } from './transaction.ts';

export const maxAttemptDetailRows = 200;

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
const text = z.string();
const number = z.number();
const flag = z.union([z.literal(0), z.literal(1)]);

const runRowSchema = z.object({ id: text, generation: number, revision: number, owner: nullable(text), source_json: nullable(text) });
const sessionRowSchema = z.object({ id: text, started: number, ended: nullable(number), outcome: nullable(text),
  interruptedAt: nullable(number), hasError: flag });
const planRowSchema = z.object({ revision: number, plan_id: nullable(text), kind: text, source_fingerprint: nullable(text),
  attempt: nullable(number), acceptance: nullable(number), plan_json: text });
const workRowSchema = z.object({ id: text, name: text, generation: number, stage: number, stream: text, policy: text,
  base: nullable(number), expected: nullable(number), plan: nullable(text), scope: text, deps_json: text, deltas_json: text });
const attemptRowSchema = z.object({ id: number, name: text, stage: number, generation: number, stream: text, session: text,
  started: number, ended: nullable(number), outcome: nullable(text), authored_oid: nullable(text), authored_tree: nullable(text),
  candidate_oid: nullable(text), candidate_tree: nullable(text), wired_oid: nullable(text), wired_tree: nullable(text),
  work: text, repair_json: text });
const assignmentRowSchema = z.object({ id: number, attempt: number, role: text, target: text, result: nullable(text),
  package_json: nullable(text) });
const invocationRowSchema = z.object({ id: text, attempt: number, session: text, role: text, model: text, started: number,
  ended: nullable(number), input: nullable(number), output: nullable(number), cacheRead: nullable(number),
  cacheWrite: nullable(number), cost: nullable(number), hasError: flag, assignment: number, usage: nullable(text) });
const verificationRowSchema = z.object({ id: number, attempt: number, kind: text, subject: text, actual: text, started: number,
  ended: nullable(number), audit: nullable(number), gates_json: text, assessment: nullable(text), audit_json: nullable(text) });
const findingRowSchema = z.object({ id: number, attempt: number, work: text, alias: text, code: text, paths: text, obligations: text });
const decisionRowSchema = z.object({ id: number, name: text, attempt: number, disposition: text, active: flag, oid: text, tree: text,
  decided: number, generation: number, plan: nullable(text), work: text, boundary: nullable(text),
  streams_json: text, active_streams_json: text, lineage_json: text });
const unitStateRowSchema = z.object({ generation: number, unit: text, retained_id: nullable(number), retained_tasks_json: text });
const roundRowSchema = z.object({ id: number, generation: number, session: text, boundary: z.enum(['oracle', 'verified', 'final']),
  base: number, pass: number, subject_oid: text, subject_tree: text, manifest: text, state_json: text });
const operatorLogRowSchema = z.object({ id: number, kind: text, session: nullable(text), generation: nullable(number),
  key: nullable(text), status: nullable(text), payload_json: text, created_at: number, ended_at: nullable(number) });

const detailAttempt = z.object({ id: number, feedback: nullable(text) });
const detailAssignment = z.object({ id: number, attempt: number, role: text, input: text, result: nullable(text) });
const detailInvocation = z.object({ id: text, assignment: number, attempt: number, model: text, started: number,
  ended: nullable(number), error: nullable(text), metadata: nullable(text), usage: nullable(text) });
const detailGate = z.object({ attempt: number, verification: number, name: text, passed: flag, exitCode: nullable(number),
  diagnostics: text });
const detailFinding = z.object({ id: number, attempt: number, code: text, severity: nullable(text), category: nullable(text),
  message: text, paths: text });

export type AttemptRecord = {
  id: number; name: string; stage: number; generation: number; stream: string; session: string;
  started: number; ended: number | null; outcome: string | null; work: string;
  authored?: string | null; candidate?: string | null; wired?: string | null;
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
export type AdmissionRecord = { attempt: number; admitted: 0 | 1 };
export type LimitRecord = { session: string; name: string };
export type SettlementRecord = {
  attempt: number; round: number; obligation: string; shard: string; kind: string; status: string;
  hasWaiver: 0 | 1; generation: number; boundary: string; base: number; commit: string; subject: string;
  plan: string | null; source: string | null; applicable: 0 | 1;
};
export type DecisionRecord = {
  id: number; name: string; attempt: number; disposition: string; applicable: 0 | 1; oid: string; tree: string;
  decided: number; generation: number; plan: string | null; work: string;
};
export type InvocationDetailRow = z.infer<typeof detailInvocation>;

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
  const runRow = runRowSchema.parse(db.prepare(sql.READ_RUN).get());
  const sessionRows = rows(db, sql.READ_SESSIONS, sessionRowSchema);
  const planRows = rows(db, sql.READ_PLAN_REVISIONS, planRowSchema);
  const workRows = rows(db, sql.READ_WORK_ITEMS, workRowSchema);
  const attemptRows = rows(db, sql.READ_ATTEMPTS, attemptRowSchema);
  const assignmentRows = rows(db, sql.READ_ASSIGNMENTS, assignmentRowSchema);
  const invocationRows = rows(db, sql.READ_INVOCATIONS, invocationRowSchema);
  const verificationRows = rows(db, sql.READ_VERIFICATIONS, verificationRowSchema);
  const findingRows = rows(db, sql.READ_FINDINGS, findingRowSchema);
  const decisionRows = rows(db, sql.READ_DECISIONS, decisionRowSchema);
  const unitStateRows = rows(db, sql.READ_UNIT_STATE, unitStateRowSchema);
  const roundRows = rows(db, sql.READ_CONVERGENCE_ROUNDS, roundRowSchema);
  const opRows = rows(db, sql.READ_OPERATOR_LOG, operatorLogRowSchema);

  const decisionById = new Map(decisionRows.map(d => [d.id, d]));
  const decisionByAttempt = new Map(decisionRows.map(d => [d.attempt, d]));
  const decisionByWork = new Map<string, typeof decisionRows[number]>();
  for (const d of decisionRows) decisionByWork.set(d.work, d);
  const workById = new Map(workRows.map(w => [w.id, w]));
  const attemptById = new Map(attemptRows.map(a => [a.id, a]));
  const assignmentById = new Map(assignmentRows.map(a => [a.id, a]));
  const verificationById = new Map(verificationRows.map(v => [v.id, v]));

  const tipMap = new Map<string, { stream: string; id: number; oid: string; tree: string; name: string; attempt: number; generation: number }>();
  for (const d of decisionRows) {
    if (!d.active) continue;
    for (const stream of parseJson(d.active_streams_json, z.array(z.string()))) {
      const existing = tipMap.get(stream);
      if (!existing || existing.id < d.id) {
        tipMap.set(stream, { stream, id: d.id, oid: d.oid, tree: d.tree, name: d.name, attempt: d.attempt, generation: d.generation });
      }
    }
  }
  const tips = [...tipMap.values()].sort((a, b) => a.stream.localeCompare(b.stream));

  const planEntries = planRows.filter(p => p.kind === 'plan' && p.plan_id !== null && p.attempt !== null && p.source_fingerprint !== null);
  const applicablePlans = planEntries.filter(p => p.acceptance !== null && decisionById.get(p.acceptance)?.active === 1);
  if (applicablePlans.length > 1) throw new Error('Multiple applicable plans');
  const activePlan = applicablePlans[0]
    ? {
      id: applicablePlans[0].plan_id!,
      source: applicablePlans[0].source_fingerprint!,
      attempt: applicablePlans[0].attempt!,
      acceptance: applicablePlans[0].acceptance!,
      definition: applicablePlans[0].plan_json,
    }
    : undefined;
  const plans = planEntries.map(p => ({ id: p.plan_id!, source: p.source_fingerprint!, attempt: p.attempt! }));
  const planSourceById = new Map(planEntries.map(p => [p.plan_id!, p.source_fingerprint!]));

  const sources = runRow.source_json
    ? (() => {
      const s = parseJson(runRow.source_json, sourceJson);
      return [{ fingerprint: s.fingerprint, hasBaseline: (s.baseline !== null ? 1 : 0) as 0 | 1, digest: s.digest }];
    })()
    : [];

  const work = workRows.map(w => ({
    id: w.id, name: w.name, generation: w.generation, stage: w.stage, stream: w.stream, policy: w.policy,
    base: w.base, expected: w.expected, plan: w.plan, scope: w.scope,
  }));
  const dependencies: { name: string; work: string; stream: string; version: number; dependency: string }[] = [];
  const compositions: { work: string; ordinal: number; preimage: number; delta: number }[] = [];
  for (const w of workRows) {
    for (const [stream, version] of parseJson(w.deps_json, z.array(workDepJson))) {
      dependencies.push({ name: w.name, work: w.id, stream, version, dependency: decisionById.get(version)?.name ?? '' });
    }
    for (const delta of parseJson(w.deltas_json, z.array(workDeltaJson))) {
      compositions.push({ work: w.id, ordinal: delta.ordinal, preimage: delta.preimage, delta: delta.delta });
    }
  }

  const objectMap = new Map<string, string>();
  const addObj = (oid: string | null | undefined, tree: string | null | undefined) => {
    if (oid && tree) objectMap.set(oid, tree);
  };
  for (const d of decisionRows) addObj(d.oid, d.tree);
  for (const a of attemptRows) {
    addObj(a.authored_oid, a.authored_tree);
    addObj(a.candidate_oid, a.candidate_tree);
    addObj(a.wired_oid, a.wired_tree);
  }
  for (const r of roundRows) addObj(r.subject_oid, r.subject_tree);

  const attempts = attemptRows.map(a => ({
    id: a.id, name: a.name, stage: a.stage, generation: a.generation, stream: a.stream, session: a.session,
    started: a.started, ended: a.ended, outcome: a.outcome, authored: a.authored_oid, candidate: a.candidate_oid,
    wired: a.wired_oid, work: a.work,
  }));

  const assignments = assignmentRows.map(a => {
    let status: string | null = null;
    if (a.result) {
      const parsed = z.object({ status: z.string().optional() }).safeParse(JSON.parse(a.result));
      if (parsed.success && parsed.data.status) status = parsed.data.status;
    }
    return { id: a.id, attempt: a.attempt, role: a.role, target: a.target, status };
  });

  const invocations = invocationRows.map(i => {
    const parsedUsage = i.usage ? z.looseObject({
      coverage: z.string().optional(),
      costSource: z.string().optional(),
      observedModel: z.string().optional(),
      byModel: z.record(text, modelUsage).optional(),
    }).safeParse(JSON.parse(i.usage)).data : undefined;
    return {
      id: i.id, attempt: i.attempt, session: i.session, role: i.role, model: i.model, started: i.started,
      ended: i.ended, input: i.input, output: i.output, cacheRead: i.cacheRead, cacheWrite: i.cacheWrite,
      cost: i.cost, hasError: i.hasError, assignment: i.assignment,
      coverage: parsedUsage?.coverage ?? null,
      costSource: parsedUsage?.costSource ?? null,
      observedModel: parsedUsage?.observedModel ?? null,
      byModel: parsedUsage?.byModel ?? null,
    };
  });

  const verifications = verificationRows.map(v => ({
    id: v.id, attempt: v.attempt, kind: v.kind, subject: v.subject, actual: v.actual,
    started: v.started, ended: v.ended, audit: v.audit,
  }));

  const gates: { attempt: number; verification: number; name: string; passed: 0 | 1; durationMs: number }[] = [];
  for (const v of verificationRows) {
    for (const g of parseJson(v.gates_json, z.array(recordedGateJson))) {
      gates.push({ attempt: v.attempt, verification: v.id, name: g.name, passed: g.passed ? 1 : 0, durationMs: g.durationMs });
    }
  }

  const findings = findingRows.map(f => ({
    id: f.id, attempt: f.attempt, code: f.code, paths: f.paths, obligations: f.obligations,
  }));

  const packageDecisionByAssign = new Map<number, number>();
  const manifest: { attempt: number; ordinal: number; assignment: number | null; outcome: string | null }[] = [];
  for (const a of attemptRows) {
    const rep = parseJson(a.repair_json, attemptRepairJson);
    const dec = decisionByAttempt.get(a.id);
    if (dec) {
      for (const assignId of rep.inputs) packageDecisionByAssign.set(assignId, dec.id);
    }
    for (const m of rep.manifest) {
      const assign = m.assignment !== null && m.assignment !== undefined ? assignmentById.get(m.assignment) : undefined;
      const pkg = assign?.package_json ? parseJson(assign.package_json, packageJson) : undefined;
      manifest.push({ attempt: a.id, ordinal: m.ordinal, assignment: m.assignment ?? null, outcome: pkg?.outcome ?? null });
    }
  }
  for (const r of roundRows) {
    const state = parseJson(r.state_json, convergenceStateJson);
    for (const adm of state.admissions) {
      if (!adm.admitted) continue;
      const dec = decisionByAttempt.get(adm.attempt);
      if (dec) packageDecisionByAssign.set(adm.assignment, dec.id);
    }
  }

  const packages: { assignment: number; base: string; authored: string | null; outcome: string | null; finding: number; attempt: number; acceptance: number | null }[] = [];
  const findingAcceptance = new Map<number, number>();
  for (const a of assignmentRows) {
    if (!a.package_json) continue;
    const pkg = parseJson(a.package_json, packageJson);
    addObj(pkg.base.commit, pkg.base.tree);
    if (pkg.authored) addObj(pkg.authored.commit, pkg.authored.tree);
    const acc = packageDecisionByAssign.get(a.id) ?? null;
    for (const fid of pkg.findings) {
      if (acc !== null) findingAcceptance.set(fid, acc);
      packages.push({
        assignment: a.id, base: pkg.base.commit, authored: pkg.authored?.commit ?? null,
        outcome: pkg.outcome ?? null, finding: fid, attempt: a.attempt, acceptance: acc,
      });
    }
  }

  const repairs = findingRows.map(f => {
    const w = workById.get(f.work);
    const acc = decisionByWork.get(f.work)?.id ?? findingAcceptance.get(f.id) ?? null;
    const applicable: 0 | 1 = acc !== null && decisionById.get(acc)?.active === 1 ? 1 : 0;
    return { finding: f.id, name: w?.name ?? '', generation: w?.generation ?? 1, acceptance: acc, applicable, work: f.work };
  });

  const decisions: DecisionRecord[] = [];
  const effects: { acceptance: number; stream: string }[] = [];
  const confirmations: { acceptance: number; finding: number; verification: number }[] = [];
  const witnesses: { obligation: string; acceptance: number; disposition: string; verification: number; subject: string; actual: string; plan: string; applicable: 0 | 1; source: string }[] = [];
  const boundaries: { name: string; acceptance: number; applicable: 0 | 1 }[] = [];
  const members: { boundary: number; acceptance: number }[] = [];

  for (const d of decisionRows) {
    decisions.push({
      id: d.id, name: d.name, attempt: d.attempt, disposition: d.disposition, applicable: d.active,
      oid: d.oid, tree: d.tree, decided: d.decided, generation: d.generation, plan: d.plan, work: d.work,
    });
    for (const stream of parseJson(d.streams_json, z.array(z.string()))) {
      effects.push({ acceptance: d.id, stream });
    }
    const lineage = parseJson(d.lineage_json, lineageJson);
    for (const c of lineage.confirmations) {
      confirmations.push({ acceptance: d.id, finding: c.finding, verification: c.verification });
    }
    for (const w of lineage.witnesses) {
      const ver = verificationById.get(w.verification);
      const meta = ver?.audit_json ? parseJson(ver.audit_json, auditMetaJson) : undefined;
      const source = meta?.round ? 'shard' : meta?.reused ? 'reused' : 'direct';
      witnesses.push({
        obligation: w.obligation, acceptance: d.id, disposition: d.disposition, verification: w.verification,
        subject: ver?.subject ?? d.tree, actual: ver?.actual ?? d.tree, plan: w.plan, applicable: d.active, source,
      });
    }
    if (d.boundary) {
      boundaries.push({ name: d.boundary, acceptance: d.id, applicable: d.active });
      for (const m of lineage.members) members.push({ boundary: d.id, acceptance: m });
    }
  }

  const obligations: { name: string; plan: string }[] = [];
  for (const p of planEntries) {
    const parsedPlan = proposal.parse(JSON.parse(p.plan_json));
    for (const o of parsedPlan.obligations) obligations.push({ name: o.id, plan: p.plan_id! });
  }

  const retained: { generation: number; unit: string; acceptance: number }[] = [];
  const retainedTasks: { generation: number; unit: string; task: string; acceptance: number }[] = [];
  for (const u of unitStateRows) {
    if (u.retained_id !== null) retained.push({ generation: u.generation, unit: u.unit, acceptance: u.retained_id });
    for (const [task, acceptance] of Object.entries(parseJson(u.retained_tasks_json, z.record(z.string(), z.number())))) {
      retainedTasks.push({ generation: u.generation, unit: u.unit, task, acceptance });
    }
  }

  const invalidations: { generation: number; session: string; kind: 'adopt' | 'rewind' | 'retry'; boundary: string; acceptance: number; selected: string | null }[] = [];
  const exports: { id: number; ref: string; oid: string; expected: string | null; started: number; ended: number | null; hasError: 0 | 1 }[] = [];
  const limits: LimitRecord[] = [];
  for (const op of opRows) {
    if (op.kind === 'invalidation' && op.generation !== null && op.session !== null) {
      const p = parseJson(op.payload_json, invalidationPayload);
      invalidations.push({
        generation: op.generation, session: op.session, kind: p.kind,
        boundary: p.boundaryName, acceptance: p.boundary, selected: p.selected,
      });
    } else if (op.kind === 'export') {
      const p = parseJson(op.payload_json, exportPayload);
      exports.push({
        id: op.id, ref: p.ref, oid: p.oid, expected: p.expected, started: op.created_at,
        ended: op.ended_at, hasError: p.error ? 1 : 0,
      });
    } else if (op.kind === 'limit' && op.session !== null) {
      const p = parseJson(op.payload_json, limitPayload);
      limits.push({ session: op.session, name: p.name });
    }
  }

  const rounds: RoundRecord[] = [];
  const shards: ShardRecord[] = [];
  const reviews: ReviewRecord[] = [];
  const failures: FailureRecord[] = [];
  const resolutions: PackageRecord[] = [];
  const admissions: AdmissionRecord[] = [];
  const settlements: SettlementRecord[] = [];

  for (const r of roundRows) {
    const parsedManifest = z.looseObject({
      kind: z.string().optional(),
      plan: z.string().optional(),
      shards: z.array(z.object({ key: z.string(), files: z.array(z.string()), obligations: z.array(z.string()) })).optional(),
    }).safeParse(JSON.parse(r.manifest)).data;
    rounds.push({ id: r.id, generation: r.generation, boundary: r.boundary, pass: r.pass, kind: parsedManifest?.kind ?? null });
    for (const s of parsedManifest?.shards ?? []) {
      shards.push({ round: r.id, key: s.key, files: s.files.length, obligations: s.obligations.length });
    }
    const state = parseJson(r.state_json, convergenceStateJson);
    if (state.failure) failures.push({ round: r.id, conclusion: state.failure.conclusion });
    for (const p of state.packages) {
      const assign = assignmentById.get(p.assignment);
      const pkg = assign?.package_json ? parseJson(assign.package_json, packageJson) : undefined;
      resolutions.push({ round: r.id, ordinal: p.ordinal, outcome: pkg?.outcome ?? null });
    }
    for (const adm of state.admissions) {
      admissions.push({ attempt: adm.attempt, admitted: adm.admitted ? 1 : 0 });
    }
    for (const rev of state.reviews) {
      const assign = assignmentById.get(rev.assignment);
      const count = assign?.result ? result.parse(JSON.parse(assign.result)).findings.length : 0;
      reviews.push({ round: r.id, shard: rev.shard, findings: count, blockers: rev.blockers });
    }
    const planId = parsedManifest?.plan ?? null;
    const planSource = planId ? planSourceById.get(planId) ?? null : null;
    for (const s of state.settlements) {
      const att = attemptById.get(s.attempt);
      const dec = decisionByAttempt.get(s.attempt);
      settlements.push({
        attempt: s.attempt, round: r.id, obligation: s.obligation, shard: s.shard, kind: s.kind, status: s.status,
        hasWaiver: s.waiver ? 1 : 0, generation: r.generation, boundary: r.boundary, base: r.base,
        commit: att?.candidate_oid ?? r.subject_oid, subject: att?.candidate_tree ?? r.subject_tree,
        plan: planId, source: planSource, applicable: dec?.active === 1 ? 1 : 0,
      });
    }
  }

  return {
    id: runRow.id,
    generation: runRow.generation,
    revision: runRow.revision,
    owner: runRow.owner,
    head: tips.find(t => t.stream === 'head') ?? null,
    tips,
    plan: activePlan,
    plans,
    sources,
    sessions: sessionRows,
    work,
    dependencies,
    compositions,
    attempts,
    objects: [...objectMap.entries()].map(([oid, tree]) => ({ oid, tree })),
    assignments,
    invocations,
    verifications,
    gates,
    findings,
    repairs,
    packages,
    confirmations,
    decisions,
    effects,
    obligations,
    witnesses,
    boundaries,
    members,
    invalidations,
    retained,
    retainedTasks,
    exports,
    rounds,
    shards,
    reviews,
    failures,
    resolutions,
    admissions,
    limits,
    manifest,
    settlements,
  };
}

export type LedgerFacts = ReturnType<typeof readFacts>;

export function readAttemptDetails(db: Statements, ids: readonly number[]): AttemptDetailRows {
  if (!ids.length) return { attempts: [], assignments: [], invocations: [], gates: [], findings: [] };
  const list = JSON.stringify(ids);
  const bounded = <T>(statement: string, schema: z.ZodType<T>) =>
    z.array(schema).parse(db.prepare(statement).all({ ids: list, limit: maxAttemptDetailRows }));
  const verRows = bounded(sql.READ_ATTEMPT_VERIFICATIONS, z.object({ id: number, attempt: number, gates_json: text }));
  const gates: z.infer<typeof detailGate>[] = [];
  for (const row of verRows) {
    for (const g of parseJson(row.gates_json, z.array(recordedGateJson))) {
      if (gates.length >= maxAttemptDetailRows) break;
      gates.push({
        attempt: row.attempt, verification: row.id, name: g.name,
        passed: g.passed ? 1 : 0, exitCode: g.exitCode ?? null, diagnostics: g.diagnostics,
      });
    }
  }
  return {
    attempts: z.array(detailAttempt).parse(db.prepare(sql.READ_ATTEMPT_FEEDBACK).all({ ids: list })),
    assignments: bounded(sql.READ_ATTEMPT_ASSIGNMENTS, detailAssignment),
    invocations: z.array(detailInvocation).parse(db.prepare(sql.READ_ATTEMPT_INVOCATIONS)
      .all({ ids: list, limit: maxAttemptDetailRows, invocation: null })),
    gates,
    findings: bounded(sql.READ_ATTEMPT_FINDINGS, detailFinding),
  };
}

export function readInvocation(db: Statements, attempt: number, id: string): InvocationDetailRow | undefined {
  const row = db.prepare(sql.READ_ATTEMPT_INVOCATIONS).get({ ids: JSON.stringify([attempt]), limit: maxAttemptDetailRows, invocation: id });
  return row && detailInvocation.parse(row);
}

export function readMarker(db: Statements) {
  const row = z.object({ runId: text, revision: number }).parse(db.prepare(sql.READ_MARKER).get());
  return Object.freeze(row);
}
