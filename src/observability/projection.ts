import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { proposal } from '../contracts.ts';
import { open, reopen } from '../state/schema.ts';
import { flow, usage, type Admission, type Attempt, type Failure, type Limit, type Metered, type Package, type Review, type Round, type Shard } from './flow.ts';
import * as query from './queries.ts';

const identity = z.object({
  id: z.string(), generation: z.number(), revision: z.number(), owner: z.string().nullable(),
});

type Row = Record<string, SQLOutputValue>;
type AttemptRow = Attempt & { authored: string | null; candidate: string | null; wired: string | null };
type InvocationRow = Metered & {
  id: string; attempt: number; session: string; role: string; model: string | null; started: number | null; ended: number | null;
  hasError: number; assignment: number;
};
type AssignmentRow = { id: number; attempt: number; role: string; target: string | null; status: string | null };
type GateRow = { attempt: number; verification: number; name: string; passed: number; durationMs: number | null };

function read(db: DatabaseSync) {
  const run = identity.parse(db.prepare(query.run).get());
  const rows = <T = Row>(sql: string) => db.prepare(sql).all() as T[];
  const plans = rows(query.applicablePlans);
  if (plans.length > 1) throw new Error('Multiple applicable plans');
  const tips = rows(query.tips);

  // Only project structured operator fields. Inputs, free-form results, errors,
  // diagnostics and finding messages may contain prompts or source excerpts.
  return {
    ...run,
    head: tips.find(t => t.stream === 'head') ?? null,
    tips,
    plan: plans[0],
    plans: rows(query.plans),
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
    rounds: rows<Round>(query.rounds),
    shards: rows<Shard>(query.shards),
    reviews: rows<Review>(query.reviews),
    failures: rows<Failure>(query.failures),
    resolutions: rows<Package>(query.resolutions),
    admissions: rows<Admission>(query.admissions),
    limits: rows<Limit>(query.limits),
    manifest: rows<{ attempt: number; ordinal: number; assignment: number | null; outcome: string | null }>(query.manifest),
  };
}

type Facts = ReturnType<typeof read>;

function graph(facts: Facts) {
  const row = facts.plan;
  if (!row) return null;
  let units;
  try {
    units = proposal.parse(JSON.parse(z.string().parse(row.definition))).units;
  } catch {
    throw new Error('Invalid active plan definition');
  }
  const decisions = new Map(facts.decisions.filter(d => d.applicable && d.plan === row.id).map(d => [d.name, d.id]));
  const streams = new Map(facts.tips.map(t => [t.stream, t.id]));
  const retained = new Map(facts.retained.filter(r => r.generation === facts.generation).map(r => [r.unit, r.acceptance]));
  return {
    id: String(row.id), source: String(row.source), attempt: Number(row.attempt), acceptance: Number(row.acceptance),
    units: units.map(({ id, root, dependsOn, mode, spine, tasks }) => ({
      id, root, dependsOn, mode, spine,
      retained: retained.get(id) ?? null,
      integrated: decisions.get(`integrate:${id}`) ?? null,
      published: streams.get(`unit:${id}`) ?? null,
      tasks: tasks.map(({ id, dependsOn, paths, sources, obligations }) => ({
        id, acceptance: decisions.get(`task:${id}`) ?? null, dependsOn, paths, sources, obligations,
      })),
    })),
  };
}

function project(facts: Facts) {
  const plan = graph(facts);
  const evidence = facts.witnesses.filter(w => w.plan === plan?.id && w.applicable);
  const witnessed = new Set(evidence.map(w => w.obligation));
  const atHead = new Set(evidence.filter(w => w.acceptance === facts.head?.id).map(w => w.obligation));
  const assurance = facts.obligations.filter(o => o.plan === plan?.id)
    .map(o => ({ name: o.name, witnessed: witnessed.has(o.name), atHead: atHead.has(o.name) }));
  const by = (field: 'session' | 'role' | 'model') => Array.from(Map.groupBy(facts.invocations, i => i[field]),
    ([key, calls]) => ({ key, ...usage(calls) }));
  const findings = Map.groupBy(facts.findings, f => f.attempt);
  const resolvers = Map.groupBy(facts.assignments.filter(a => a.role === 'resolver'), a => a.attempt);
  const convergence = facts.attempts.filter(a => a.name === 'oracle' || a.name === 'verified').map(a => ({
    name: a.name, generation: a.generation, attempt: a.id, outcome: a.outcome,
    findings: findings.get(a.id)?.map(f => f.code) ?? [],
    resolvers: resolvers.get(a.id)?.map(r => r.id) ?? [],
    candidate: a.candidate, session: a.session,
  }));
  return {
    ...facts, plan, assurance, convergence,
    flow: flow({ ...facts, plan, packages: facts.resolutions }),
    usage: usage(facts.invocations),
    bySession: by('session'), byRole: by('role'), byModel: by('model'),
  };
}

function snapshot(db: DatabaseSync, previous?: { id: string; revision: number }) {
  let facts: Facts;
  try {
    db.exec('BEGIN');
    if (previous && db.prepare(query.unchanged).get(previous.id, previous.revision)) {
      return null;
    }
    facts = read(db);
  } finally {
    db.close();
  }
  return project(facts);
}

export function inspect(file: string) {
  return snapshot(open(file, true))!;
}

export function changed(file: string, previous: { id: string; revision: number }) {
  return snapshot(reopen(file), previous);
}

export type Snapshot = ReturnType<typeof inspect>;
