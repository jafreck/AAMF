import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { proposal } from '../contracts.ts';
import { open } from '../state/schema.ts';

const identity = z.object({
  id: z.string(), generation: z.number(), revision: z.number(), owner: z.string().nullable(),
});

function read(db: DatabaseSync) {
  const run = identity.parse(db.prepare('SELECT id,generation,revision,owner FROM run').get());
  const rows = (sql: string) => db.prepare(sql).all();
  const plans = rows(`SELECT p.id,p.source,p.attempt,c.id acceptance,p.definition
    FROM plans p JOIN current c ON c.attempt=p.attempt WHERE c.name='plan'`);
  if (plans.length > 1) throw new Error('Multiple applicable plans');
  const tips = rows(`SELECT t.stream,d.id,d.oid,d.tree,d.name,d.attempt,d.generation
    FROM tips t JOIN decisions d USING(id) ORDER BY t.stream`);

  // Only project structured operator fields. Inputs, free-form results, errors,
  // diagnostics and finding messages may contain prompts or source excerpts.
  return {
    ...run,
    head: tips.find(t => t.stream === 'head') ?? null,
    tips,
    plan: plans[0],
    plans: rows('SELECT id,source,attempt FROM plans ORDER BY attempt'),
    sources: rows('SELECT fingerprint,baseline IS NOT NULL hasBaseline,digest FROM sources ORDER BY fingerprint'),
    sessions: rows(`SELECT id,started,ended,outcome,error IS NOT NULL hasError FROM sessions ORDER BY rowid`),
    work: rows(`SELECT id,name,generation,stage,stream,policy,base,expected,plan,scope FROM work ORDER BY rowid`),
    dependencies: rows(`SELECT w.name,d.work,d.stream,d.version,v.name dependency
      FROM dependencies d JOIN work w ON w.id=d.work JOIN decisions v ON v.id=d.version
      ORDER BY w.rowid,d.stream`),
    compositions: rows('SELECT * FROM composition_inputs ORDER BY work,ordinal'),
    attempts: rows(`SELECT a.id,w.name,w.stage,w.generation,a.session,a.started,a.ended,a.outcome,
      a.authored,c.oid candidate,c.wired,a.work FROM attempts a JOIN work w ON a.work=w.id
      LEFT JOIN candidates c ON c.attempt=a.id ORDER BY a.id`),
    objects: rows('SELECT oid,tree FROM objects ORDER BY rowid'),
    assignments: rows(`SELECT id,attempt,role,target,json_extract(result,'$.status') status
      FROM assignments ORDER BY id`),
    invocations: rows(`SELECT i.id,a.attempt,t.session,a.role,i.model,i.started,i.ended,i.error IS NOT NULL hasError,
      i.input,i.output,i.cacheRead,i.cacheWrite,i.cost,i.assignment
      FROM invocations i JOIN assignments a ON a.id=i.assignment JOIN attempts t ON t.id=a.attempt
      ORDER BY i.rowid`),
    verifications: rows(`SELECT id,attempt,kind,subject,actual,started,ended,audit FROM verifications ORDER BY id`),
    gates: rows(`SELECT v.attempt,g.verification,g.name,g.passed,g.duration durationMs
      FROM gates g JOIN verifications v ON v.id=g.verification ORDER BY g.verification,g.name`),
    findings: rows(`SELECT id,attempt,code,paths,obligations FROM findings ORDER BY id`),
    repairs: rows(`SELECT p.finding,w.name,w.generation,p.acceptance,a.acceptance IS NOT NULL applicable,p.work
      FROM packages p JOIN work w ON w.id=p.work LEFT JOIN applicable a USING(acceptance)
      ORDER BY p.finding,w.rowid,p.acceptance`),
    packages: rows('SELECT * FROM package_history ORDER BY assignment,finding'),
    confirmations: rows('SELECT * FROM confirmations ORDER BY acceptance,finding'),
    decisions: rows(`SELECT d.id,d.name,d.attempt,d.disposition,a.acceptance IS NOT NULL applicable,
      d.oid,d.tree,d.decided,d.generation,d.plan,d.work FROM decisions d LEFT JOIN applicable a ON a.acceptance=d.id
      ORDER BY d.id`),
    effects: rows('SELECT acceptance,stream FROM effects ORDER BY acceptance,stream'),
    obligations: rows('SELECT name,plan FROM obligations ORDER BY plan,name'),
    witnesses: rows(`SELECT w.obligation,w.acceptance,d.disposition,w.verification,v.subject,v.actual,w.plan,
      a.acceptance IS NOT NULL applicable FROM witnesses w JOIN decisions d ON d.id=w.acceptance
      JOIN verifications v ON v.id=w.verification LEFT JOIN applicable a ON a.acceptance=w.acceptance
      ORDER BY w.acceptance,w.obligation`),
    boundaries: rows(`SELECT b.name,b.acceptance,a.acceptance IS NOT NULL applicable
      FROM boundaries b LEFT JOIN applicable a USING(acceptance) ORDER BY b.acceptance`),
    members: rows('SELECT boundary,acceptance FROM members ORDER BY boundary,acceptance'),
    invalidations: rows('SELECT generation,boundary,selected,session FROM invalidations ORDER BY generation'),
    retained: rows('SELECT generation,unit,acceptance FROM retained ORDER BY generation,unit'),
    retainedTasks: rows('SELECT * FROM retained_tasks ORDER BY generation,unit,task'),
    exports: rows(`SELECT id,ref,oid,expected,started,ended,error IS NOT NULL hasError FROM exports ORDER BY id`),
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
    units: units.map(({ id, root, dependsOn, mode, tasks }) => ({
      id, root, dependsOn, mode,
      retained: retained.get(id) ?? null,
      integrated: decisions.get(`integrate:${id}`) ?? null,
      published: streams.get(`unit:${id}`) ?? null,
      tasks: tasks.map(({ id, dependsOn, paths, sources, obligations }) => ({
        id, acceptance: decisions.get(`task:${id}`) ?? null, dependsOn, paths, sources, obligations,
      })),
    })),
  };
}

function usage(calls: Facts['invocations']) {
  const sum = (key: string) => {
    let total: number | null = null, samples = 0;
    for (const call of calls) {
      const value = call[key];
      if (typeof value === 'number') {
        total = (total ?? 0) + value;
        samples++;
      }
    }
    return { total, samples };
  };
  return { calls: calls.length, input: sum('input'), output: sum('output'),
    cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), cost: sum('cost') };
}

function project(facts: Facts) {
  const plan = graph(facts);
  const evidence = facts.witnesses.filter(w => w.plan === plan?.id && w.applicable);
  const witnessed = new Set(evidence.map(w => w.obligation));
  const atHead = new Set(evidence.filter(w => w.acceptance === facts.head?.id).map(w => w.obligation));
  const assurance = facts.obligations.filter(o => o.plan === plan?.id)
    .map(o => ({ name: o.name, witnessed: witnessed.has(o.name), atHead: atHead.has(o.name) }));
  const by = (field: string) => Array.from(Map.groupBy(facts.invocations, i => i[field]),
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
    usage: usage(facts.invocations),
    bySession: by('session'), byRole: by('role'), byModel: by('model'),
  };
}

// An unchanged live poll only reads the identity. End the read transaction
// before decoding plans, aggregating or rendering so WAL writers can checkpoint.
export function changed(file: string, previous?: { id: string; revision: number }) {
  const db = open(file, true);
  let facts: Facts;
  try {
    db.exec('BEGIN');
    if (previous && db.prepare('SELECT 1 FROM run WHERE id=? AND revision=?').get(previous.id, previous.revision)) {
      return null;
    }
    facts = read(db);
  } finally {
    db.close();
  }
  return project(facts);
}

export function inspect(file: string) {
  return changed(file)!;
}

export type Snapshot = ReturnType<typeof inspect>;
