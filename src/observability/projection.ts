import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { proposal } from '../contracts.ts';
import { open, reopen } from '../state/schema.ts';
import { flow, usage, type Admission, type Attempt, type Failure, type Limit, type Metered, type Package, type Review, type Round, type Shard } from './flow.ts';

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
  const run = identity.parse(db.prepare('SELECT id,generation,revision,owner FROM run').get());
  const rows = <T = Row>(sql: string) => db.prepare(sql).all() as T[];
  const plans = rows(`SELECT p.id,p.source,p.attempt,c.id acceptance,p.definition
    FROM plans p JOIN current c ON c.attempt=p.attempt`);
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
    // A later session marks an open one interrupted when it starts, and leaves its end unrecorded.
    sessions: rows<{ id: string; started: number; ended: number | null; outcome: string | null; interruptedAt: number | null; hasError: number }>(
      `SELECT id,started,ended,outcome,interruptedAt,error IS NOT NULL hasError FROM sessions ORDER BY rowid`),
    work: rows(`SELECT id,name,generation,stage,stream,policy,base,expected,plan,scope FROM work ORDER BY rowid`),
    dependencies: rows(`SELECT w.name,d.work,d.stream,d.version,v.name dependency
      FROM dependencies d JOIN work w ON w.id=d.work JOIN decisions v ON v.id=d.version
      ORDER BY w.rowid,d.stream`),
    compositions: rows('SELECT * FROM composition_inputs ORDER BY work,ordinal'),
    attempts: rows<AttemptRow>(`SELECT a.id,w.name,w.stage,w.generation,w.stream,a.session,a.started,a.ended,a.outcome,
      a.authored,c.oid candidate,c.wired,a.work FROM attempts a JOIN work w ON a.work=w.id
      LEFT JOIN candidates c ON c.attempt=a.id ORDER BY a.id`),
    objects: rows('SELECT oid,tree FROM objects ORDER BY rowid'),
    assignments: rows<AssignmentRow>(`SELECT id,attempt,role,target,json_extract(result,'$.status') status
      FROM assignments ORDER BY id`),
    invocations: rows<InvocationRow>(`SELECT i.id,a.attempt,t.session,a.role,i.model,i.started,i.ended,i.error IS NOT NULL hasError,
      i.input,i.output,i.cacheRead,i.cacheWrite,i.cost,i.assignment
      FROM invocations i JOIN assignments a ON a.id=i.assignment JOIN attempts t ON t.id=a.attempt
      ORDER BY i.rowid`),
    verifications: rows(`SELECT id,attempt,kind,subject,actual,started,ended,audit FROM verifications ORDER BY id`),
    gates: rows<GateRow>(`SELECT v.attempt,g.verification,g.name,g.passed,g.duration durationMs
      FROM gates g JOIN verifications v ON v.id=g.verification ORDER BY g.verification,g.name`),
    findings: rows<{ id: number; attempt: number; code: string }>(`SELECT id,attempt,code,paths,obligations FROM findings ORDER BY id`),
    repairs: rows(`SELECT p.finding,w.name,w.generation,p.acceptance,a.acceptance IS NOT NULL applicable,p.work
      FROM packages p JOIN work w ON w.id=p.work LEFT JOIN applicable a USING(acceptance)
      ORDER BY p.finding,w.rowid,p.acceptance`),
    packages: rows('SELECT * FROM package_history ORDER BY assignment,finding'),
    confirmations: rows('SELECT * FROM confirmations ORDER BY acceptance,finding'),
    decisions: rows<{ id: number; name: string; attempt: number; applicable: number; plan: string | null }>(`SELECT d.id,d.name,d.attempt,d.disposition,a.acceptance IS NOT NULL applicable,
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
    // Each invalidation starts a generation. A rewind or retry installs a recovery intent, which
    // selects a retry target and no rewind target; an adoption records no intent.
    invalidations: rows<{ generation: number; session: string; kind: 'adopt' | 'rewind' | 'retry'; boundary: string; acceptance: number; selected: string | null }>(
      `SELECT i.generation,i.session,CASE WHEN r.generation IS NULL THEN 'adopt' WHEN i.selected IS NULL THEN 'rewind' ELSE 'retry' END kind,
      b.name boundary,i.boundary acceptance,i.selected FROM invalidations i JOIN boundaries b ON b.acceptance=i.boundary
      LEFT JOIN recovery_intents r USING(generation) ORDER BY i.generation`),
    retained: rows<{ generation: number; unit: string; acceptance: number }>('SELECT generation,unit,acceptance FROM retained ORDER BY generation,unit'),
    retainedTasks: rows<{ generation: number; unit: string; task: string; acceptance: number }>('SELECT * FROM retained_tasks ORDER BY generation,unit,task'),
    exports: rows(`SELECT id,ref,oid,expected,started,ended,error IS NOT NULL hasError FROM exports ORDER BY id`),
    rounds: rows<Round>(`SELECT id,generation,boundary,pass,json_extract(manifest,'$.kind') kind
      FROM convergence_rounds ORDER BY id`),
    shards: rows<Shard>(`SELECT r.id round,json_extract(s.value,'$.key') key,json_array_length(s.value,'$.files') files,
      json_array_length(s.value,'$.obligations') obligations FROM convergence_rounds r, json_each(r.manifest,'$.shards') s
      WHERE r.boundary<>'oracle' ORDER BY r.id,s.key`),
    reviews: rows<Review>(`SELECT s.round,s.shard,coalesce(json_array_length(json_extract(a.result,'$.findings')),0) findings,s.blockers
      FROM shard_reviews s JOIN assignments a ON a.id=s.assignment`),
    failures: rows<Failure>('SELECT round,conclusion FROM workspace_failures ORDER BY round'),
    resolutions: rows<Package>(`SELECT w.round,w.ordinal,p.outcome FROM workspace_packages w
      JOIN repair_packages p ON p.assignment=w.assignment ORDER BY w.round,w.ordinal`),
    admissions: rows<Admission>('SELECT attempt,admitted FROM workspace_admissions ORDER BY attempt'),
    // Exhausted convergence boundaries and exhausted decisions, each named as the runtime names it.
    limits: rows<Limit>('SELECT session,boundary name FROM convergence_limits UNION ALL SELECT session,name FROM repair_limits'),
    // The assignment is null until Cadre dispatches the package.
    manifest: rows<{ attempt: number; ordinal: number; assignment: number | null; outcome: string | null }>(`SELECT m.attempt,m.ordinal,m.assignment,p.outcome
      FROM repair_manifest m LEFT JOIN repair_packages p ON p.assignment=m.assignment ORDER BY m.attempt,m.ordinal`),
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

// End the read transaction before decoding plans, aggregating or rendering so WAL writers can checkpoint.
function snapshot(db: DatabaseSync, previous?: { id: string; revision: number }) {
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

// Checks the ledger's layout and integrity, then projects it.
export function inspect(file: string) {
  return snapshot(open(file, true))!;
}

// A live poll of a ledger inspect() validated. An unchanged poll only reads the identity.
export function changed(file: string, previous: { id: string; revision: number }) {
  return snapshot(reopen(file), previous);
}

export type Snapshot = ReturnType<typeof inspect>;
