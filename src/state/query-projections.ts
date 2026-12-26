import { z } from 'zod';
import { proposal, type SourceRange, type SymbolOwnershipEntry } from '../contracts.ts';
import { parseInputComposition, sessionLiveness } from '../policy/observations.ts';
import { usage, type Usage, type UsageCall } from '../policy/usage.ts';
import type { AttemptDetailRows, InvocationDetailRow, LedgerFacts, SettlementRecord } from './read-facts.ts';
import { maxAttemptDetailRows } from './read-facts.ts';

export { usage } from '../policy/usage.ts';
export type { Sum, Usage, UsageCall } from '../policy/usage.ts';
export interface RunMarker { readonly runId: string; readonly revision: number }
export interface RunPage<T> { marker: RunMarker; items: T[] }

export type PlanGraph = {
  id: string; source: string; attempt: number; acceptance: number;
  fileMappings: Record<string, string>;
  seamBreaks: { from: string; to: string; obligation: string; seams: string[] }[];
  units: {
    id: string; root: string; dependsOn: string[]; retained: number | null;
    integrated: number | null; published: number | null;
    symbolOwnership: Record<string, SymbolOwnershipEntry>;
    tasks: { id: string; acceptance: number | null; dependsOn: string[]; paths: string[]; sources: string[];
      obligations: string[]; ranges: SourceRange[] }[];
  }[];
};

export type Assurance = { name: string; witnessed: boolean; atHead: boolean };
export type ConvergenceSummary = { name: string; generation: number; attempt: number; outcome: string | null;
  findings: string[]; resolvers: number[]; candidate: string | null; session: string };
export type Attribution<T> = Usage & { key: T };
export type CostCoverage = Record<'complete' | 'partial' | 'estimated' | 'unknown' | 'unreported', number>;
export type UnknownCostInvocation = {
  id: string; assignment: number; attempt: number; session: string; role: string; model: string;
  coverage: string | null; input: number | null; output: number | null; cost: number | null;
  ended: number | null; hasError: 0 | 1;
};
interface CostFacts {
  usage: Usage;
  liveUsage: Usage;
  simulatedCalls: number;
  unknownCostInvocations: UnknownCostInvocation[];
  bySession: Attribution<string>[];
  byRole: Attribution<string>[];
  byModel: Attribution<string | null>[];
  byObservedModel: Attribution<string>[];
  coverage: CostCoverage;
}
export type CostSummary = CostFacts & Usage & { marker: RunMarker };

export type DashboardFacts = Omit<LedgerFacts, 'plan'> & CostFacts & {
  marker: RunMarker;
  plan: PlanGraph | null;
  assurance: Assurance[];
  convergence: ConvergenceSummary[];
};
export type ReportFacts = DashboardFacts;

export interface OperationalOverview {
  marker: RunMarker;
  runId: string;
  revision: number;
  generation: number;
  owner: string | null;
  status: string | null;
  liveness: ReturnType<typeof sessionLiveness>;
  head: LedgerFacts['head'];
  plan: PlanGraph | null;
  source: LedgerFacts['sources'][number] | null;
  assurance: Assurance[];
  counts: { sessions: number; attempts: number; units: number; tasks: number; obligations: number; failures: number };
  usage: Usage;
}

export type OperationalUnit = NonNullable<PlanGraph>['units'][number] & {
  status: string | null; attempts: number[]; outcome: string | null;
};
export type OperationalTask = NonNullable<PlanGraph>['units'][number]['tasks'][number] & {
  unit: string; status: string | null; attempts: number[]; outcome: string | null;
};
export type OperationalObligation = Assurance & {
  plan: string; source: string; description: string; status: string | null; settlements: SettlementRecord[];
};
export type SafePoint = LedgerFacts['boundaries'][number] & { commit: string | null; tree: string | null; attempt: number | null };
type FailureContext = { attempt: number; name: string; generation: number; session: string; findings: string[]; conclusion: string | null };
type InvocationFailureContext = FailureContext & { id: string; assignment: number; role: string; model: string; started: number };
export type OperationalFailure =
  | (FailureContext & { category: 'attempt'; outcome: string })
  | (FailureContext & { category: 'gate'; outcome: 'failed'; verification: number; gate: string; passed: 0; durationMs: number })
  | (InvocationFailureContext & { category: 'invocation'; outcome: 'failed'; status: 'failed'; ended: number; hasError: 1 })
  | (InvocationFailureContext & { category: 'unsettled'; outcome: 'unsettled'; status: 'unsettled'; ended: null; hasError: 0 | 1 });

export interface InvocationDiagnosticsView {
  rawResponseBytes: number | null;
  exitCode: number | null;
  failureKind: string | null;
  retryAfterMs: number | null;
  reasoningTokens: number | null;
  premiumRequests: number | null;
}

export interface AttemptDetail {
  id: number;
  feedback: string | null;
  truncated?: boolean;
  assignments: {
    id: number; role: string; input: unknown; result: unknown; invocations: {
      id: string; model: string | null; started: number | null; ended: number | null;
      error: string | null; metadata: unknown; usage: unknown; diagnostics?: InvocationDiagnosticsView | null;
    }[];
  }[];
  gates: { verification: number; name: string; passed: boolean; skipped: boolean; exitCode: number | null; diagnostics: string | null;
    waiver?: string | null; findings?: unknown; binding?: string | null }[];
  findings: { id: number; code: string; severity: string | null; category: string | null; message: string; paths: unknown;
    evidence?: unknown; test?: unknown }[];
}

export type InvocationDetail = LedgerFacts['invocations'][number] & {
  marker: RunMarker; error: string | null; metadata: unknown; usage: unknown; diagnostics: InvocationDiagnosticsView | null;
};

const failureOutcomes = new Set(['failed', 'no-edit', 'error', 'blocked']);
const model = z.string().nullable();

function by<T>(calls: LedgerFacts['invocations'], field: 'session' | 'role' | 'model', key: (value: string | null) => T) {
  return [...Map.groupBy(calls, call => key(call[field]))].map(([key, rows]) => ({ key, ...usage(rows) }));
}

function byObservedModel(calls: LedgerFacts['invocations']): Attribution<string>[] {
  const models = new Map<string, UsageCall[]>();
  for (const call of calls) {
    const add = (key: string, row: UsageCall) => {
      const values = models.get(key) ?? [];
      values.push(row);
      models.set(key, values);
    };
    const keys = Object.keys(call.byModel ?? {});
    const named = keys.filter(key => key !== 'unknown');
    if (call.byModel && named.length) {
      for (const [key, row] of Object.entries(call.byModel)) {
        if (key === 'unknown') continue;
        const estimated = call.coverage === 'estimated';
        const primary = (value: number | undefined) => estimated || (value === 0 && (call.coverage === 'partial' || call.coverage === 'unknown'))
          ? null : value ?? null;
        add(key, { input: primary(row.input), output: primary(row.output),
          cacheRead: estimated ? null : row.cacheRead ?? null, cacheWrite: estimated ? null : row.cacheWrite ?? null,
          cost: keys.length === 1 ? call.cost : null });
      }
    } else if (call.observedModel !== null) {
      add(call.observedModel, call);
    }
  }
  return [...models].map(([key, rows]) => ({ key, ...usage(rows) }));
}

function graph(facts: LedgerFacts, active?: z.infer<typeof proposal>): PlanGraph | null {
  const row = facts.plan;
  if (!row || !active) return null;
  const decisions = new Map(facts.decisions.filter(d => d.applicable && d.plan === row.id).map(d => [d.name, d.id]));
  const streams = new Map(facts.tips.map(t => [t.stream, t.id]));
  const retained = new Map(facts.retained.filter(r => r.generation === facts.generation).map(r => [r.unit, r.acceptance]));
  return {
    id: row.id, source: row.source, attempt: row.attempt, acceptance: row.acceptance,
    fileMappings: active.fileMappings ?? {},
    seamBreaks: active.seamBreaks ?? [],
    units: active.units.map(({ id, root, dependsOn, symbolOwnership, tasks }) => ({
      id, root, dependsOn, retained: retained.get(id) ?? null,
      integrated: decisions.get(`integrate:${id}`) ?? null, published: streams.get(`unit:${id}`) ?? null,
      symbolOwnership: symbolOwnership ?? {},
      tasks: tasks.map(({ id, dependsOn, paths, sources, obligations, ranges }) => ({
        id, acceptance: decisions.get(`task:${id}`) ?? null, dependsOn, paths, sources, obligations, ranges: ranges ?? [],
      })),
    })),
  };
}

function activePlan(facts: LedgerFacts) {
  if (!facts.plan) return undefined;
  try {
    return proposal.parse(JSON.parse(facts.plan.definition));
  } catch {
    throw new Error('Invalid active plan definition');
  }
}

function convergence(facts: LedgerFacts): ConvergenceSummary[] {
  const findings = Map.groupBy(facts.findings, f => f.attempt);
  const resolvers = Map.groupBy(facts.assignments.filter(a => a.role === 'resolver'), a => a.attempt);
  return facts.attempts.filter(a => a.name === 'oracle' || a.name === 'verified').map(a => ({
    name: a.name, generation: a.generation, attempt: a.id, outcome: a.outcome,
    findings: findings.get(a.id)?.map(f => f.code) ?? [], resolvers: resolvers.get(a.id)?.map(r => r.id) ?? [],
    candidate: a.candidate, session: a.session,
  }));
}

function unknownCostInvocations(calls: LedgerFacts['invocations']): UnknownCostInvocation[] {
  return calls.filter(call =>
    (call.ended !== null || call.hasError === 1) && call.simulated !== 1 &&
    (call.cost === null || call.input === null || call.output === null || call.coverage === 'partial' || call.coverage === 'unknown')
  ).map(({ id, assignment, attempt, session, role, model, coverage, input, output, cost, ended, hasError }) =>
    ({ id, assignment, attempt, session, role, model, coverage, input, output, cost, ended, hasError }));
}

export function projectFacts(facts: LedgerFacts): DashboardFacts {
  const plan = graph(facts, activePlan(facts));
  const evidence = facts.witnesses.filter(w => w.plan === plan?.id && w.applicable);
  const witnessed = new Set(evidence.map(w => w.obligation));
  const atHead = new Set(evidence.filter(w => w.acceptance === facts.head?.id).map(w => w.obligation));
  const assurance = facts.obligations.filter(o => o.plan === plan?.id)
    .map(o => ({ name: o.name, witnessed: witnessed.has(o.name), atHead: atHead.has(o.name) }));
  const liveCalls = facts.invocations.filter(call => call.simulated !== 1);
  return {
    ...facts, marker: Object.freeze({ runId: facts.id, revision: facts.revision }), plan,
    assurance, convergence: convergence(facts),
    usage: usage(facts.invocations), liveUsage: usage(liveCalls), simulatedCalls: facts.invocations.length - liveCalls.length,
    unknownCostInvocations: unknownCostInvocations(facts.invocations),
    bySession: by(facts.invocations, 'session', key => z.string().parse(key)),
    byRole: by(facts.invocations, 'role', key => z.string().parse(key)), byModel: by(facts.invocations, 'model', key => model.parse(key)),
    byObservedModel: byObservedModel(facts.invocations), coverage: usageCoverage(facts.invocations),
  };
}

export function operationalOverview(facts: LedgerFacts, projected: DashboardFacts): OperationalOverview {
  const session = facts.sessions.at(-1);
  return {
    marker: projected.marker, runId: facts.id, revision: facts.revision, generation: facts.generation, owner: facts.owner,
    status: session?.outcome ?? null, liveness: sessionLiveness(session), head: facts.head, plan: projected.plan,
    source: facts.sources[0] ?? null, assurance: projected.assurance,
    counts: { sessions: facts.sessions.length, attempts: facts.attempts.length, units: projected.plan?.units.length ?? 0,
      tasks: projected.plan?.units.reduce((n, unit) => n + unit.tasks.length, 0) ?? 0,
      obligations: projected.assurance.length, failures: operationalFailures(facts).filter(failure => failure.category !== 'unsettled').length },
    usage: projected.usage,
  };
}

function taskAttempts(facts: LedgerFacts, id: string) {
  return facts.attempts.filter(a => (a.name === `task:${id}` || parseInputComposition(a.name)?.task === id) &&
    (a.generation === facts.generation || facts.decisions.some(d => d.applicable && d.attempt === a.id)));
}

function observed(rows: LedgerFacts['attempts']) {
  const latest = rows.at(-1);
  return { attempts: rows.map(a => a.id), outcome: latest?.outcome ?? null,
    status: latest?.outcome ?? (latest ? 'unknown' : null) };
}

export function operationalUnits(facts: LedgerFacts, projected: DashboardFacts): OperationalUnit[] {
  return projected.plan?.units.map(unit => {
    const tasks = new Set(unit.tasks.map(task => task.id));
    const names = new Set([`integrate:${unit.id}`, `publish:${unit.id}`]);
    const rows = facts.attempts.filter(a => {
      const inputTask = parseInputComposition(a.name)?.task;
      return (names.has(a.name) || a.stream === `private:unit:${unit.id}` ||
        (a.name.startsWith('task:') && tasks.has(a.name.slice(5))) ||
        (inputTask !== undefined && tasks.has(inputTask))) &&
        (a.generation === facts.generation || facts.decisions.some(d => d.applicable && d.attempt === a.id));
    });
    const state = observed(rows);
    return { ...unit, ...state, status: unit.published !== null ? 'published' : unit.retained !== null ? 'retained' : state.status };
  }) ?? [];
}

export function operationalTasks(facts: LedgerFacts, projected: DashboardFacts): OperationalTask[] {
  return projected.plan?.units.flatMap(unit => unit.tasks.map(task => {
    const state = observed(taskAttempts(facts, task.id));
    return { ...task, unit: unit.id, ...state, status: task.acceptance !== null ? 'accepted' : state.status };
  })) ?? [];
}

export function operationalObligations(facts: LedgerFacts, projected: DashboardFacts): OperationalObligation[] {
  const active = activePlan(facts);
  if (!active || !projected.plan) return [];
  const settlements = facts.settlements.filter(s => s.plan === projected.plan?.id && s.applicable);
  return active.obligations.map(obligation => {
    const records = settlements.filter(s => s.obligation === obligation.id);
    return {
      name: obligation.id, description: obligation.description, plan: projected.plan!.id, source: projected.plan!.source,
      witnessed: projected.assurance.find(a => a.name === obligation.id)?.witnessed ?? false,
      atHead: projected.assurance.find(a => a.name === obligation.id)?.atHead ?? false,
      status: records.at(-1)?.status ?? null, settlements: records,
    };
  });
}

export function safePoints(facts: LedgerFacts): SafePoint[] {
  const decisions = new Map(facts.decisions.map(d => [d.id, d]));
  return facts.boundaries.map(boundary => {
    const decision = decisions.get(boundary.acceptance);
    return { ...boundary, commit: decision?.oid ?? null, tree: decision?.tree ?? null, attempt: decision?.attempt ?? null };
  });
}

function invocationFailure(context: FailureContext, call: LedgerFacts['invocations'][number]): InvocationFailureContext {
  return { ...context, id: call.id, assignment: call.assignment, role: call.role, model: call.model, started: call.started };
}

export function operationalFailures(facts: LedgerFacts): OperationalFailure[] {
  const findings = Map.groupBy(facts.findings, f => f.attempt);
  const gates = Map.groupBy(facts.gates.filter(g => g.passed === 0), g => g.attempt);
  const invocations = Map.groupBy(facts.invocations, i => i.attempt);
  const rounds = new Map(facts.rounds.filter(r => r.boundary === 'oracle').map(r => [r.pass, r.id]));
  const conclusions = new Map(facts.failures.map(f => [f.round, f.conclusion]));
  return facts.attempts.flatMap(a => {
    const context: FailureContext = {
      attempt: a.id, name: a.name, generation: a.generation, session: a.session,
      findings: findings.get(a.id)?.map(f => f.code) ?? [], conclusion: conclusions.get(rounds.get(a.id)!) ?? null,
    };
    const rows: OperationalFailure[] = [];
    if (a.outcome !== null && failureOutcomes.has(a.outcome)) rows.push({ ...context, category: 'attempt', outcome: a.outcome });
    for (const gate of gates.get(a.id) ?? []) {
      rows.push({ ...context, category: 'gate', outcome: 'failed', verification: gate.verification, gate: gate.name,
        passed: 0, durationMs: gate.durationMs });
    }
    const calls = invocations.get(a.id) ?? [];
    for (const call of calls) {
      if (call.ended !== null && call.hasError === 1) {
        rows.push({ ...invocationFailure(context, call), category: 'invocation', outcome: 'failed', status: 'failed',
          ended: call.ended, hasError: 1 });
      }
    }
    for (const call of calls) {
      if (call.ended === null) {
        rows.push({ ...invocationFailure(context, call), category: 'unsettled', outcome: 'unsettled', status: 'unsettled',
          ended: null, hasError: call.hasError });
      }
    }
    return rows;
  });
}

function usageCoverage(calls: LedgerFacts['invocations']): CostCoverage {
  const coverage: CostCoverage = { complete: 0, partial: 0, estimated: 0, unknown: 0, unreported: 0 };
  for (const call of calls) {
    switch (call.coverage) {
      case 'complete': case 'partial': case 'estimated': case 'unknown': coverage[call.coverage]++; break;
      default: coverage.unreported++;
    }
  }
  return coverage;
}

export function costSummary({ marker, usage, liveUsage, simulatedCalls, unknownCostInvocations, coverage,
  bySession, byRole, byModel, byObservedModel }: DashboardFacts): CostSummary {
  return { marker, usage, liveUsage, simulatedCalls, unknownCostInvocations, ...usage, coverage, bySession, byRole, byModel, byObservedModel };
}

const maxText = 32 * 1024;
const maxDetail = 128 * 1024;

function budget(limit = maxDetail, onTruncate?: () => void) {
  let left = limit;
  const clip = (value: string, tail: boolean) => {
    const keep = Math.min(value.length, maxText, left);
    left -= keep;
    if (keep === value.length) return value;
    onTruncate?.();
    const omitted = value.length - keep;
    return tail
      ? `… ${omitted} earlier characters\n${value.slice(value.length - keep)}`
      : `${value.slice(0, keep)}\n… ${omitted} more characters`;
  };
  const cap = (value: unknown, tail = false): unknown => {
    if (typeof value === 'string') return clip(value, tail);
    if (Array.isArray(value)) {
      if (value.length > maxAttemptDetailRows) onTruncate?.();
      return value.slice(0, maxAttemptDetailRows).map(item => cap(item, tail));
    }
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cap(item, tail)]));
    return value;
  };
  const parse = (value: string | null): unknown => {
    if (value === null) return null;
    try {
      return cap(JSON.parse(value));
    } catch {
      return cap(value);
    }
  };
  const text = (value: string | null, tail = false) => typeof value === 'string' ? z.string().parse(cap(value, tail)) : null;
  return { parse, text };
}

function diagnosticsView(row: InvocationDetailRow): InvocationDiagnosticsView | null {
  if (row.rawResponseBytes === null && row.exitCode === null && row.failureKind === null &&
    row.retryAfterMs === null && row.reasoningTokens === null && row.premiumRequests === null) return null;
  return {
    rawResponseBytes: row.rawResponseBytes, exitCode: row.exitCode, failureKind: row.failureKind,
    retryAfterMs: row.retryAfterMs, reasoningTokens: row.reasoningTokens, premiumRequests: row.premiumRequests,
  };
}

export function projectAttemptDetails(rows: AttemptDetailRows): AttemptDetail[] {
  const assignments = Map.groupBy(rows.assignments, s => s.attempt);
  const invocations = Map.groupBy(rows.invocations, i => i.assignment);
  const gates = Map.groupBy(rows.gates, g => g.attempt);
  const findings = Map.groupBy(rows.findings, f => f.attempt);
  return rows.attempts.map(a => {
    let truncated = false;
    const mark = () => { truncated = true; };
    const attemptAssignments = assignments.get(a.id) ?? [];
    const attemptGates = gates.get(a.id) ?? [];
    const attemptFindings = findings.get(a.id) ?? [];
    if (attemptAssignments.length >= maxAttemptDetailRows || attemptGates.length >= maxAttemptDetailRows ||
      attemptFindings.length >= maxAttemptDetailRows) truncated = true;
    const feedbackBudget = budget(maxText, mark);
    const feedback = feedbackBudget.text(a.feedback);
    const gateBudget = budget(maxDetail, mark);
    const checks = attemptGates.map(g => ({
      verification: g.verification, name: g.name, passed: Boolean(g.passed), skipped: Boolean(g.skipped), exitCode: g.exitCode,
      diagnostics: gateBudget.text(g.diagnostics, true), waiver: g.waiver, findings: gateBudget.parse(g.findings), binding: g.binding,
    }));
    const findingBudget = budget(maxDetail, mark);
    const found = attemptFindings.map(f => ({
      id: f.id, code: f.code, severity: f.severity, category: f.category,
      message: findingBudget.text(f.message) ?? '', paths: findingBudget.parse(f.paths),
      evidence: findingBudget.parse(f.evidence), test: findingBudget.parse(f.test),
    }));
    const invocationBudget = budget(maxDetail, mark);
    const calls = attemptAssignments.map(s => {
      const list = invocations.get(s.id) ?? [];
      if (list.length >= maxAttemptDetailRows) truncated = true;
      return list.map(i => ({
        id: i.id, model: i.model, started: i.started, ended: i.ended,
        error: invocationBudget.text(i.error), metadata: invocationBudget.parse(i.metadata), usage: invocationBudget.parse(i.usage),
        diagnostics: diagnosticsView(i),
      }));
    });
    const assignmentBudget = budget(maxDetail, mark);
    const results = attemptAssignments.map(s => assignmentBudget.parse(s.result));
    return {
      id: a.id, feedback, ...(truncated ? { truncated } : {}),
      assignments: attemptAssignments.map((s, k) => ({
        id: s.id, role: s.role, input: assignmentBudget.parse(s.input), result: results[k], invocations: calls[k],
      })),
      gates: checks, findings: found,
    };
  });
}

export function projectInvocation(marker: RunMarker, call: LedgerFacts['invocations'][number], row: InvocationDetailRow): InvocationDetail {
  const { parse, text } = budget();
  return { ...call, marker, error: text(row.error), metadata: parse(row.metadata), usage: parse(row.usage),
    diagnostics: diagnosticsView(row) };
}

const cursorSchema = z.object({ runId: z.string(), revision: z.int().nonnegative(), view: z.string().min(1),
  scope: z.string(), ordering: z.string().min(1), offset: z.int().nonnegative().optional() });
export type RunCursor = z.infer<typeof cursorSchema>;

export class CursorError extends Error {
  readonly marker: RunMarker;

  constructor(message: string, marker: RunMarker) {
    super(message);
    this.marker = marker;
  }
}

export function runCursor(marker: RunMarker, view: string, scope = '', ordering = 'id', offset = 0): RunCursor {
  return cursorSchema.parse({ ...marker, view, scope, ordering, offset });
}

export function validateCursor(cursor: unknown, marker: RunMarker, view: string, scope = '', ordering = 'id'): asserts cursor is RunCursor {
  const parsed = cursorSchema.safeParse(cursor);
  if (!parsed.success) throw new CursorError('Invalid cursor', marker);
  const value = parsed.data;
  if (value.runId !== marker.runId || value.revision !== marker.revision) throw new CursorError('Stale cursor: run or revision changed', marker);
  if (value.view !== view || value.scope !== scope || value.ordering !== ordering) throw new CursorError('Invalid cursor view, scope or ordering', marker);
}

export function page<T>(marker: RunMarker, view: string, items: T[], cursor?: RunCursor, scope = '', ordering = 'id'): RunPage<T> {
  if (cursor) validateCursor(cursor, marker, view, scope, ordering);
  return { marker, items: cursor?.offset ? items.slice(cursor.offset) : items };
}
