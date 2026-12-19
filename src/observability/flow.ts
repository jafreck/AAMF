import type { Flow, FlowEdge, FlowGroup, FlowNode, Kind, StageSummary, State, Sum, Usage } from './model.ts';

export type Attempt = {
  id: number; name: string; stage: number; generation: number; stream: string; session: string;
  started: number; ended: number | null; outcome: string | null;
};
export type Metered = {
  attempt: number; input: number | null; output: number | null; cacheRead: number | null;
  cacheWrite: number | null; cost: number | null;
};
export type Round = { id: number; generation: number; boundary: 'oracle' | 'verified' | 'final'; pass: number; kind: string | null };
export type Shard = { round: number; key: string; files: number; obligations: number };
export type Review = { round: number; shard: string; findings: number };
export type Failure = { round: number; conclusion: string | null };
export type Package = { round: number; ordinal: number; outcome: string | null };
export type Admission = { attempt: number; admitted: number };
export type Limit = { session: string; boundary: string };

export interface PlanView {
  id: string;
  units: {
    id: string; dependsOn: string[]; mode: string; root: string; spine: string[];
    tasks: { id: string; dependsOn: string[]; paths: string[] }[];
  }[];
}

export interface FlowFacts {
  generation: number;
  owner: string | null;
  plan: PlanView | null;
  attempts: Attempt[];
  invocations: Metered[];
  decisions: { id: number; name: string; applicable: number; plan: string | null }[];
  findings: { attempt: number }[];
  // The retry attempts that ran a repair fan-out, one row per package.
  manifest: { attempt: number }[];
  rounds: Round[];
  shards: Shard[];
  reviews: Review[];
  failures: Failure[];
  packages: Package[];
  admissions: Admission[];
  limits: Limit[];
}

function total(calls: readonly Metered[], key: Exclude<keyof Metered, 'attempt'>): Sum {
  const out: Sum = { total: null, samples: 0 };
  for (const call of calls) {
    const value = call[key];
    if (value !== null) {
      out.total = (out.total ?? 0) + value;
      out.samples++;
    }
  }
  return out;
}

export function usage(calls: readonly Metered[]): Usage {
  return { calls: calls.length, input: total(calls, 'input'), output: total(calls, 'output'),
    cacheRead: total(calls, 'cacheRead'), cacheWrite: total(calls, 'cacheWrite'), cost: total(calls, 'cost') };
}

const unsuccessful = new Set(['failed', 'no-edit', 'error']);
const stageNames = ['Init', 'Plan', 'Skeleton', 'Units', 'Oracle', 'Parity'];
const milestones = ['init', 'plan', 'skeleton'];

// A group is running while any member runs; otherwise failure and interruption
// stand out, and a partly finished group is ready when a member can start.
function rollup(states: readonly State[]): State {
  if (states.length && states.every(s => s === 'done')) return 'done';
  for (const s of ['running', 'failed', 'interrupted'] as const) if (states.includes(s)) return s;
  return states.includes('ready') ? 'ready' : 'waiting';
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function flow(f: FlowFacts): Flow {
  const { generation, plan } = f;
  const byName = Map.groupBy(f.attempts, a => a.name);
  const calls = Map.groupBy(f.invocations, c => c.attempt);
  const found = Map.groupBy(f.findings, x => x.attempt);
  const fanned = Map.groupBy(f.manifest, m => m.attempt);
  // Applicable decision names are unique. Foundation decisions precede the frozen plan, so only
  // the work the plan defines is scoped to it.
  const live = new Set(f.decisions.filter(d => d.applicable).map(d => d.name));
  const applicable = new Map(f.decisions.filter(d => d.applicable && d.plan === plan?.id).map(d => [d.name, d.id]));
  const nodes = new Map<string, FlowNode>();
  const rowsOf = new Map<string, Attempt[]>();
  const links: FlowEdge[] = [];
  const deps: FlowEdge[] = [];
  const pending = new Set<string>();

  function measure(rows: readonly Attempt[]) {
    return {
      usage: usage(rows.flatMap(a => calls.get(a.id) ?? [])),
      retries: rows.filter(a => unsuccessful.has(a.outcome ?? '')).length,
      findings: rows.reduce((n, a) => n + (found.get(a.id)?.length ?? 0), 0),
      started: rows.length ? Math.min(...rows.map(a => a.started)) : null,
      ended: rows.length && rows.every(a => a.ended !== null) ? Math.max(...rows.map(a => a.ended!)) : null,
    };
  }

  // The latest attempt of the current generation decides a node with no acceptance.
  function observe(rows: readonly Attempt[]): State | null {
    const latest = rows.findLast(a => a.generation === generation);
    if (!latest) return null;
    if (latest.outcome === null) return latest.session === f.owner ? 'running' : 'interrupted';
    if (latest.outcome === 'interrupted') return 'interrupted';
    return unsuccessful.has(latest.outcome) ? 'failed' : null;
  }

  interface Spec {
    id: string; kind: Kind; stage: 3 | 4 | 5; group: string; label: string; caption?: string;
    attempts?: readonly Attempt[]; acceptance?: number | null;
    // undefined derives the state from the acceptance and attempts; null waits for prerequisites.
    state?: State | null; outcome?: string | null; findings?: number; retries?: boolean;
  }
  function node(spec: Spec): FlowNode {
    const rows = [...spec.attempts ?? []].sort((a, b) => a.id - b.id);
    const m = measure(rows);
    const acceptance = spec.acceptance ?? null;
    const state = spec.state === undefined ? acceptance !== null ? 'done' : observe(rows) : spec.state;
    const out: FlowNode = {
      id: spec.id, kind: spec.kind, stage: spec.stage, group: spec.group, label: spec.label, caption: spec.caption ?? '',
      state: state ?? 'waiting', outcome: spec.outcome === undefined ? rows.at(-1)?.outcome ?? null : spec.outcome,
      attempts: rows.map(a => a.id), retries: spec.retries === false ? 0 : m.retries,
      fanout: rows.reduce((n, a) => n + (fanned.get(a.id)?.length ?? 0), 0),
      findings: spec.findings ?? m.findings, usage: m.usage, started: m.started, ended: m.ended, acceptance,
    };
    nodes.set(out.id, out);
    rowsOf.set(out.id, rows);
    if (state === null) pending.add(out.id);
    return out;
  }
  const link = (from: string, to: string) => links.push({ from, to });

  function group(id: string, kind: 'unit' | 'stage', stage: 3 | 4 | 5, label: string, caption: string,
    state: State, rows: readonly Attempt[]): FlowGroup {
    const own = [...nodes.values()].filter(n => n.group === id);
    const m = measure(rows);
    return {
      id, kind, stage, label, caption, state, done: own.filter(n => n.state === 'done').length, total: own.length,
      attempts: rows.length, retries: m.retries, findings: m.findings, usage: m.usage, started: m.started, ended: m.ended,
    };
  }

  // Stage 3 work is named by its plan element. Unit-stream work with any other
  // name is an API evolution, which publication waits for.
  const owned = Map.groupBy(f.attempts.filter(a => a.stage === 3), a => {
    const task = /^task:(.+)$/.exec(a.name)?.[1] ?? /^inputs:(.+):\d+$/.exec(a.name)?.[1];
    if (task !== undefined) return `task:${task}`;
    if (/^(spine|integrate|publish):/.test(a.name)) return a.name;
    const unit = /^private:unit:(.+)$/.exec(a.stream)?.[1];
    return unit === undefined ? '' : `publish:${unit}`;
  });
  const units = plan?.units ?? [];
  const published = (id: string) => applicable.has(`publish:${id}`);
  for (const unit of units) {
    const id = `unit:${unit.id}`;
    const stage3 = (kind: Kind, key: string, label: string, caption = '') =>
      node({ id: key, kind, stage: 3, group: id, label, caption, attempts: owned.get(key), acceptance: applicable.get(key) });
    const local = new Set(unit.tasks.map(t => t.id));
    const downstream = new Set(unit.tasks.flatMap(t => t.dependsOn.filter(d => local.has(d))));
    if (unit.spine.length) stage3('spine', `spine:${unit.id}`, 'spine', unit.spine.join(', '));
    for (const task of unit.tasks) {
      const where = task.paths[0] ?? '';
      stage3('task', `task:${task.id}`, task.id, task.paths.length > 1 ? `${where} +${task.paths.length - 1}` : where);
      const upstream = task.dependsOn.filter(d => local.has(d));
      for (const dep of upstream) link(`task:${dep}`, `task:${task.id}`);
      if (!upstream.length && unit.spine.length) link(`spine:${unit.id}`, `task:${task.id}`);
      if (!downstream.has(task.id)) link(`task:${task.id}`, `integrate:${unit.id}`);
    }
    stage3('integrate', `integrate:${unit.id}`, 'integrate', unit.root);
    stage3('publish', `publish:${unit.id}`, 'publish');
    if (!unit.tasks.length && unit.spine.length) link(`spine:${unit.id}`, `integrate:${unit.id}`);
    link(`integrate:${unit.id}`, `publish:${unit.id}`);
    for (const dep of unit.dependsOn) deps.push({ from: `unit:${dep}`, to: id });
  }

  // Stage 4: every oracle attempt is a check. A failing check fans out to
  // resolver packages, each admitted separately, before the next check.
  const oracle = new Map(f.rounds.filter(r => r.boundary === 'oracle').map(r => [r.pass, r]));
  const failure = new Map(f.failures.map(x => [x.round, x]));
  const outcomes = new Map(f.packages.map(p => [`${p.round}:${p.ordinal}`, p.outcome]));
  const admitted = new Map(f.admissions.map(a => [a.attempt, a.admitted === 1]));
  const resolvers = new Map<number, Map<number, Attempt[]>>();
  for (const attempt of f.attempts) {
    const [, round, ordinal] = attempt.stage === 4 ? /^resolver:(\d+):(\d+)$/.exec(attempt.name) ?? [] : [];
    if (round === undefined) continue;
    const byOrdinal = resolvers.get(Number(round)) ?? new Map<number, Attempt[]>();
    byOrdinal.set(Number(ordinal), [...byOrdinal.get(Number(ordinal)) ?? [], attempt]);
    resolvers.set(Number(round), byOrdinal);
  }
  let previous: string[] = [];
  let latest: FlowNode[] = [];
  const checks = f.attempts.filter(a => a.stage === 4 && a.name === 'oracle' && a.generation === generation);
  for (const [i, attempt] of checks.entries()) {
    const round = oracle.get(attempt.id);
    const failed = round && failure.get(round.id);
    const routed = failed && failed.conclusion !== 'stalled' && failed.conclusion !== 'blocked';
    // A failing check that routed its findings to repair completed its job.
    const check = node({
      id: `check:${attempt.id}`, kind: 'check', stage: 4, group: 'stage:4', label: `check ${i + 1}`,
      attempts: [attempt], retries: false, acceptance: attempt.outcome === 'accepted' ? applicable.get('oracle') ?? null : null,
      outcome: attempt.outcome === 'accepted' ? 'passed' : failed ? failed.conclusion ?? 'repairing' : attempt.outcome,
      state: attempt.outcome === 'failed' && routed ? 'done' : undefined,
    });
    for (const from of previous) link(from, check.id);
    latest = [check];
    const tails: string[] = [];
    for (const [ordinal, rows] of [...round ? resolvers.get(round.id) ?? [] : []].sort(([a], [b]) => a - b)) {
      const result = outcomes.get(`${round!.id}:${ordinal}`) ?? null;
      const resolve = node({
        id: `resolve:${round!.id}:${ordinal}`, kind: 'resolve', stage: 4, group: 'stage:4', label: `resolve ${ordinal + 1}`,
        attempts: rows, retries: false, outcome: result ?? rows.at(-1)?.outcome ?? null,
        state: result === null ? undefined : result === 'edited' ? 'done' : 'failed',
      });
      link(check.id, resolve.id);
      latest.push(resolve);
      tails.push(resolve.id);
      const progress = byName.get(`progress:${round!.id}:${ordinal}`) ?? [];
      if (!progress.length) continue;
      const verdict = admitted.get(progress.at(-1)!.id);
      const admit = node({
        id: `accept:${round!.id}:${ordinal}`, kind: 'accept', stage: 4, group: 'stage:4', label: `admit ${ordinal + 1}`,
        attempts: progress, retries: false,
        outcome: verdict === undefined ? progress.at(-1)!.outcome : verdict ? 'admitted' : 'regressed',
        state: verdict ? 'done' : undefined,
      });
      link(resolve.id, admit.id);
      latest.push(admit);
      tails[tails.length - 1] = admit.id;
    }
    previous = tails.length ? tails : [check.id];
  }

  // Stage 5: audit rounds fan out into shard reviews. The steps always run in
  // this order, so the chain is structural.
  const steps: { order: number; id: number; entry: string; exits: string[] }[] = [];
  const reviews = new Map(f.reviews.map(r => [`${r.round}:${r.shard}`, r]));
  const shards = Map.groupBy(f.shards, s => s.round);
  const audits = f.rounds.filter(r => r.boundary !== 'oracle' && r.generation === generation).sort((a, b) => a.id - b.id);
  for (const round of audits) {
    const kind = round.kind ?? 'discovery';
    const title = round.boundary === 'final' ? 'final verdict' : round.pass === 0 ? 'verified verdict' : `${kind} ${round.pass}`;
    const members = (shards.get(round.id) ?? []).map(shard => {
      const reviewed = reviews.get(`${round.id}:${shard.key}`);
      const rows = byName.get(`${kind}:${round.id}:${shard.key}`) ?? [];
      return node({
        id: `shard:${round.id}:${shard.key}`, kind: 'shard', stage: 5, group: 'stage:5', label: shard.key,
        caption: `${plural(shard.files, 'file')} · ${plural(shard.obligations, 'obligation')}`, attempts: rows,
        // The round exists, so Cadre has dispatched every shard.
        state: reviewed ? 'done' : observe(rows) ?? 'ready', findings: reviewed?.findings ?? 0,
      });
    });
    const hub = node({
      id: `round:${round.id}`, kind: 'round', stage: 5, group: 'stage:5', label: title, caption: plural(members.length, 'shard'),
      attempts: members.flatMap(m => rowsOf.get(m.id)!), retries: false, outcome: null,
      state: members.length ? rollup(members.map(m => m.state)) : 'done', findings: members.reduce((n, m) => n + m.findings, 0),
    });
    for (const shard of members) link(hub.id, shard.id);
    const order = round.boundary === 'final' ? 43 : round.pass === 0 ? 31 : round.pass * 10 + (kind === 'verdict' ? 2 : 0);
    steps.push({ order, id: round.id, entry: hub.id, exits: members.length ? members.map(m => m.id) : [hub.id] });
  }
  if (plan) {
    const tail: [string, Kind, string, number][] = [
      ['parity:1', 'repair', 'repair 1', 11], ['parity:2', 'repair', 'repair 2', 21],
      ['verified', 'verified', 'verified', 30], ['final:e2e-tester', 'e2e', 'end-to-end tests', 40],
      ['final:doc-writer', 'docs', 'documentation', 41], ['final', 'final', 'final', 42],
    ];
    for (const [name, kind, label, order] of tail) {
      const rows = byName.get(name)?.filter(a => a.stage === 5) ?? [];
      // Parity repairs only exist when discovery found blockers.
      if (kind === 'repair' && !rows.length) continue;
      const id = kind === 'repair' ? `repair:${name}` : name;
      node({ id, kind, stage: 5, group: 'stage:5', label, attempts: rows, acceptance: applicable.get(name) });
      steps.push({ order, id: 0, entry: id, exits: [id] });
    }
  }
  steps.sort((a, b) => a.order - b.order || a.id - b.id);
  for (const [i, step] of steps.entries()) if (i) for (const from of steps[i - 1].exits) link(from, step.entry);

  // A node with no attempt is ready once every prerequisite is done.
  const entry = new Map(units.map(u => [`unit:${u.id}`, u.dependsOn.every(published)]));
  entry.set('stage:5', applicable.has('oracle'));
  const incoming = Map.groupBy(links, l => l.to);
  for (const id of pending) {
    const n = nodes.get(id)!;
    const before = incoming.get(id);
    n.state = (before ? before.every(l => nodes.get(l.from)?.state === 'done') : entry.get(n.group)) ? 'ready' : 'waiting';
  }

  const groups: FlowGroup[] = [];
  if (plan) {
    const members = (id: string) => [...nodes.values()].filter(n => n.group === id);
    for (const unit of units) {
      const own = members(`unit:${unit.id}`);
      groups.push(group(`unit:${unit.id}`, 'unit', 3, unit.id, `${unit.mode} · ${plural(unit.tasks.length, 'task')}`,
        published(unit.id) ? 'done' : rollup(own.map(n => n.state)), own.flatMap(n => rowsOf.get(n.id)!)));
    }
    const exhausted = (boundaries: string[]) => f.limits.some(l => boundaries.includes(l.boundary));
    const settle = (done: boolean, spent: boolean, states: State[]): State => {
      const state = rollup(states);
      return done ? 'done' : state !== 'running' && spent ? 'failed' : state;
    };
    const spent4 = exhausted(['oracle']);
    const states4: State[] = latest.length ? latest.map(n => n.state) : [units.every(u => published(u.id)) ? 'ready' : 'waiting'];
    groups.push(group('stage:4', 'stage', 4, 'oracle', spent4 ? 'exhausted' : '',
      settle(applicable.has('oracle'), spent4, states4), f.attempts.filter(a => a.stage === 4)));
    const spent5 = exhausted(['verified', 'final']);
    groups.push(group('stage:5', 'stage', 5, 'parity', spent5 ? 'exhausted' : '',
      settle(applicable.has('final'), spent5, members('stage:5').map(n => n.state)), f.attempts.filter(a => a.stage === 5)));
    for (const unit of units.filter(u => !units.some(v => v.dependsOn.includes(u.id)))) {
      deps.push({ from: `unit:${unit.id}`, to: 'stage:4' });
    }
    deps.push({ from: 'stage:4', to: 'stage:5' });
  }

  const stages: StageSummary[] = stageNames.map((label, stage) => {
    const rows = f.attempts.filter(a => a.stage === stage);
    const m = measure(rows);
    const state: State = stage < 3
      ? live.has(milestones[stage]) ? 'done'
        : observe(rows) ?? (stage === 0 || live.has(milestones[stage - 1]) ? 'ready' : 'waiting')
      : stage === 3 ? plan ? rollup(groups.filter(g => g.kind === 'unit').map(g => g.state)) : 'waiting'
        : groups.find(g => g.id === `stage:${stage}`)?.state ?? 'waiting';
    return { stage, label, state, attempts: rows.length, retries: m.retries, usage: m.usage, started: m.started, ended: m.ended };
  });

  return { groups, nodes: [...nodes.values()], links, deps, stages };
}
