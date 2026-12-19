import { z } from 'zod';
import { proposal } from '../contracts.ts';
import { readChangedLedgerFacts, readLedgerFacts, type LedgerFacts } from '../state/read-model.ts';
import { flow, usage } from './flow.ts';

function graph(facts: LedgerFacts) {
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

function project(facts: LedgerFacts) {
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

export function inspect(file: string) {
  return project(readLedgerFacts(file));
}

export function changed(file: string, previous: { id: string; revision: number }) {
  const facts = readChangedLedgerFacts(file, previous);
  return facts ? project(facts) : null;
}

export type Snapshot = ReturnType<typeof inspect>;
