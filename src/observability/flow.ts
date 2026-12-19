import { planDag } from '@cadre-dev/framework/flow';
import type { Flow, FlowEdge, FlowGroup, FlowNode, Kind, Stage, StageSummary, State, Sum, Usage } from './model.ts';

export type Attempt = {
  id: number; work: string; name: string; stage: number; generation: number; stream: string; session: string;
  started: number; ended: number | null; outcome: string | null;
};
export type Metered = {
  attempt: number; input: number | null; output: number | null; cacheRead: number | null;
  cacheWrite: number | null; cost: number | null;
};
export type Round = { id: number; generation: number; boundary: 'oracle' | 'verified' | 'final'; pass: number; kind: string | null };
export type Shard = { round: number; key: string; files: number; obligations: number };
export type Review = { round: number; shard: string; findings: number; blockers: number };
export type Failure = { round: number; conclusion: string | null };
export type Package = { round: number; ordinal: number; outcome: string | null };
export type Admission = { attempt: number; admitted: number };
// An exhausted convergence boundary ('oracle', 'verified', 'final') or decision, by name.
export type Limit = { session: string; name: string };

export interface PlanView {
  id: string;
  units: {
    id: string; dependsOn: string[]; mode: string; root: string; spine: string[];
    // The earlier acceptance this generation replays instead of running the unit's spine and tasks.
    retained: number | null;
    tasks: { id: string; dependsOn: string[]; paths: string[] }[];
  }[];
}

export interface FlowFacts {
  generation: number;
  owner: string | null;
  plan: PlanView | null;
  // In start order. Convergence budgets belong to one session.
  sessions: { id: string }[];
  attempts: Attempt[];
  invocations: Metered[];
  decisions: { id: number; name: string; attempt: number; applicable: number; plan: string | null }[];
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
const stageNames = ['Source', 'Proposal', 'Scaffold', 'Units', 'Oracle', 'Parity'];
// Stages 0 to 2 each run one decision, named for the boundary it accepts.
const setup = [['init', 'source'], ['plan', 'proposal'], ['skeleton', 'scaffold']] as const;

// A group is running while any member runs; otherwise failure and interruption
// stand out, and a partly finished group is ready when a member can start.
function rollup(states: readonly State[]): State {
  if (states.length && states.every(s => s === 'done')) return 'done';
  for (const s of ['running', 'failed', 'interrupted'] as const) if (states.includes(s)) return s;
  return states.includes('ready') ? 'ready' : 'waiting';
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const ids = (rows: readonly Attempt[]) => rows.map(a => a.id);

export function flow(f: FlowFacts): Flow {
  const { generation, plan } = f;
  // The graph shows the current generation. An applicable acceptance from an
  // earlier generation still decides its node, so the attempt behind it stays.
  const backing = new Set(f.decisions.filter(d => d.applicable).map(d => d.attempt));
  const scoped = f.attempts.filter(a => a.generation === generation || backing.has(a.id));
  const byName = Map.groupBy(scoped, a => a.name);
  const byStage = Map.groupBy(scoped, a => a.stage);
  const calls = Map.groupBy(f.invocations, c => c.attempt);
  const found = Map.groupBy(f.findings, x => x.attempt);
  const fanned = Map.groupBy(f.manifest, m => m.attempt);
  // Applicable decision names are unique. Setup decisions precede the frozen plan, so only
  // the work the plan defines is scoped to it.
  const accepted = new Map(f.decisions.filter(d => d.applicable).map(d => [d.name, d.id]));
  const applicable = new Map(f.decisions.filter(d => d.applicable && d.plan === plan?.id).map(d => [d.name, d.id]));
  const nodes = new Map<string, FlowNode>();
  const rowsOf = new Map<string, Attempt[]>();
  const members = new Map<string, FlowNode[]>();
  const links: FlowEdge[] = [];
  const deps: FlowEdge[] = [];
  const pending = new Set<string>();

  function measure(rows: readonly Attempt[]) {
    let started: number | null = null;
    let ended: number | null = null;
    let open = false;
    let findings = 0;
    for (const a of rows) {
      started = started === null ? a.started : Math.min(started, a.started);
      if (a.ended === null) open = true;
      else ended = ended === null ? a.ended : Math.max(ended, a.ended);
      findings += found.get(a.id)?.length ?? 0;
    }
    return {
      usage: usage(rows.flatMap(a => calls.get(a.id) ?? [])),
      // A retry runs the same work again. A new work id means its inputs changed.
      retries: rows.length - new Set(rows.map(a => a.work)).size,
      findings, started, ended: open ? null : ended,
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
    id: string; kind: Kind; stage: Stage; group: string; label: string; caption?: string;
    attempts?: readonly Attempt[]; acceptance?: number | null;
    // undefined derives the state from the acceptance and attempts; null waits for prerequisites.
    state?: State | null; outcome?: string | null; findings?: number;
  }
  function node(spec: Spec): FlowNode {
    const rows = [...spec.attempts ?? []].sort((a, b) => a.id - b.id);
    const m = measure(rows);
    const acceptance = spec.acceptance ?? null;
    const state = spec.state === undefined ? acceptance !== null ? 'done' : observe(rows) : spec.state;
    const out: FlowNode = {
      id: spec.id, kind: spec.kind, stage: spec.stage, group: spec.group, label: spec.label, caption: spec.caption ?? '',
      state: state ?? 'waiting', outcome: spec.outcome === undefined ? rows.at(-1)?.outcome ?? null : spec.outcome,
      attempts: ids(rows), retries: m.retries,
      fanout: rows.reduce((n, a) => n + (fanned.get(a.id)?.length ?? 0), 0),
      findings: spec.findings ?? m.findings, usage: m.usage, started: m.started, ended: m.ended, acceptance,
    };
    nodes.set(out.id, out);
    rowsOf.set(out.id, rows);
    const own = members.get(out.group);
    if (own) own.push(out);
    else members.set(out.group, [out]);
    if (state === null) pending.add(out.id);
    return out;
  }
  const link = (from: string, to: string) => links.push({ from, to });

  function group(id: string, kind: FlowGroup['kind'], stage: Stage, label: string, caption: string,
    state: State, rows: readonly Attempt[]): FlowGroup {
    const own = members.get(id) ?? [];
    const m = measure(rows);
    return {
      id, kind, stage, label, caption, state, done: own.filter(n => n.state === 'done').length, total: own.length,
      attempts: ids(rows), retries: m.retries, findings: m.findings, usage: m.usage, started: m.started, ended: m.ended,
    };
  }

  // Stage 3 work is named by its plan element. Unit-stream work with any other
  // name is an API evolution, which publication waits for.
  const owned = Map.groupBy(byStage.get(3) ?? [], a => {
    const task = /^task:(.+)$/.exec(a.name)?.[1] ?? /^inputs:(.+):\d+$/.exec(a.name)?.[1];
    if (task !== undefined) return `task:${task}`;
    if (/^(spine|integrate|publish):/.test(a.name)) return a.name;
    const unit = /^private:unit:(.+)$/.exec(a.stream)?.[1];
    return unit === undefined ? '' : `publish:${unit}`;
  });
  const units = plan?.units ?? [];
  // Stages 0 to 2: one decision each, chained in order. The frozen plan is the scaffold's result.
  const tasks = units.reduce((n, u) => n + u.tasks.length, 0);
  setup.forEach(([name, kind], stage) => {
    node({ id: name, kind, stage: stage as Stage, group: 'setup', label: kind,
      caption: name === 'skeleton' && plan ? `${name} · ${plural(units.length, 'unit')} · ${plural(tasks, 'task')}` : name,
      attempts: byStage.get(stage), acceptance: accepted.get(name) ?? null });
    if (stage) link(setup[stage - 1][0], name);
  });
  const published = (id: string) => applicable.has(`publish:${id}`);
  for (const unit of units) {
    const id = `unit:${unit.id}`;
    const step = (kind: Kind, key: string, label: string, caption = '') =>
      node({ id: key, kind, stage: 3, group: id, label, caption, attempts: owned.get(key), acceptance: applicable.get(key) });
    // A retained unit integrates an earlier acceptance, so its spine and tasks never run again.
    const work = (kind: Kind, key: string, label: string, caption: string) => unit.retained === null
      ? step(kind, key, label, caption)
      : node({ id: key, kind, stage: 3, group: id, label, caption, attempts: owned.get(key), acceptance: unit.retained,
        state: 'done', outcome: 'retained' });
    const spine = unit.spine.length ? `spine:${unit.id}` : null;
    const integrate = `integrate:${unit.id}`;
    if (spine) work('spine', spine, 'spine', unit.spine.join(', '));
    for (const task of unit.tasks) {
      const where = task.paths[0] ?? '';
      work('task', `task:${task.id}`, task.id, task.paths.length > 1 ? `${where} +${task.paths.length - 1}` : where);
    }
    step('integrate', integrate, 'integrate', unit.root);
    step('publish', `publish:${unit.id}`, 'publish');
    if (unit.mode === 'wide') {
      const local = new Set(unit.tasks.map(t => t.id));
      const downstream = new Set(unit.tasks.flatMap(t => t.dependsOn.filter(d => local.has(d))));
      for (const task of unit.tasks) {
        const upstream = task.dependsOn.filter(d => local.has(d));
        for (const dep of upstream) link(`task:${dep}`, `task:${task.id}`);
        if (!upstream.length && spine) link(spine, `task:${task.id}`);
        if (!downstream.has(task.id)) link(`task:${task.id}`, integrate);
      }
    } else {
      // A serial unit runs its tasks one at a time, in Cadre's topological order.
      let previous = spine;
      for (const key of planDag({ nodes: unit.tasks }).topologicalOrder) {
        if (previous) link(previous, `task:${key}`);
        previous = `task:${key}`;
      }
      if (previous) link(previous, integrate);
    }
    link(integrate, `publish:${unit.id}`);
    for (const dep of unit.dependsOn) deps.push({ from: `unit:${dep}`, to: id });
  }

  // Stage 4: every oracle attempt is a check. A failing check fans out to
  // resolver packages. Cadre admits the edited packages one at a time, in
  // order, and the next check waits for the whole batch.
  const oracle = new Map(f.rounds.filter(r => r.boundary === 'oracle').map(r => [r.pass, r]));
  const failure = new Map(f.failures.map(x => [x.round, x]));
  const outcomes = new Map(f.packages.map(p => [`${p.round}:${p.ordinal}`, p.outcome]));
  const admitted = new Map(f.admissions.map(a => [a.attempt, a.admitted === 1]));
  const stage4 = byStage.get(4) ?? [];
  const resolvers = new Map<number, Map<number, Attempt[]>>();
  for (const attempt of stage4) {
    const [, round, ordinal] = /^resolver:(\d+):(\d+)$/.exec(attempt.name) ?? [];
    if (round === undefined) continue;
    const byOrdinal = resolvers.get(Number(round)) ?? new Map<number, Attempt[]>();
    byOrdinal.set(Number(ordinal), [...byOrdinal.get(Number(ordinal)) ?? [], attempt]);
    resolvers.set(Number(round), byOrdinal);
  }
  let previous: string[] = [];
  let latest: FlowNode[] = [];
  for (const [i, attempt] of stage4.filter(a => a.name === 'oracle').entries()) {
    const round = oracle.get(attempt.id);
    const failed = round && failure.get(round.id);
    const routed = failed && failed.conclusion !== 'stalled' && failed.conclusion !== 'blocked';
    // A failing check that routed its findings to repair completed its job.
    const check = node({
      id: `check:${attempt.id}`, kind: 'check', stage: 4, group: 'stage:4', label: `check ${i + 1}`,
      attempts: [attempt], acceptance: attempt.outcome === 'accepted' ? applicable.get('oracle') ?? null : null,
      outcome: attempt.outcome === 'accepted' ? 'passed' : failed ? failed.conclusion ?? 'repairing' : attempt.outcome,
      state: attempt.outcome === 'failed' && routed ? 'done' : undefined,
    });
    for (const from of previous) link(from, check.id);
    latest = [check];
    const batch: string[] = [];
    const followed = new Set<string>();
    // Admission i waits for admission i - 1, which waits for its own package even when nothing was admitted.
    let gate: string[] = [];
    for (const [ordinal, rows] of [...round ? resolvers.get(round.id) ?? [] : []].sort(([a], [b]) => a - b)) {
      const result = outcomes.get(`${round!.id}:${ordinal}`) ?? null;
      const resolve = node({
        id: `resolve:${round!.id}:${ordinal}`, kind: 'resolve', stage: 4, group: 'stage:4', label: `resolve ${ordinal + 1}`,
        attempts: rows, outcome: result ?? rows.at(-1)?.outcome ?? null,
        state: result === null ? undefined : result === 'edited' ? 'done' : 'failed',
      });
      link(check.id, resolve.id);
      latest.push(resolve);
      batch.push(resolve.id);
      const progress = byName.get(`progress:${round!.id}:${ordinal}`) ?? [];
      if (!progress.length) {
        gate.push(resolve.id);
        continue;
      }
      const verdict = admitted.get(progress.at(-1)!.id);
      const admit = node({
        id: `accept:${round!.id}:${ordinal}`, kind: 'accept', stage: 4, group: 'stage:4', label: `admit ${ordinal + 1}`,
        attempts: progress, outcome: verdict === undefined ? progress.at(-1)!.outcome : verdict ? 'admitted' : 'regressed',
        state: verdict ? 'done' : undefined,
      });
      for (const from of [resolve.id, ...gate]) {
        link(from, admit.id);
        followed.add(from);
      }
      gate = [admit.id];
      latest.push(admit);
      batch.push(admit.id);
    }
    const tails = batch.filter(id => !followed.has(id));
    previous = tails.length ? tails : [check.id];
  }

  // Stage 5: audit rounds fan out into shard reviews. Discovery rounds precede
  // their parity repair; a decision's verdict audits run inside its attempts,
  // so they hang off the decision, and the next step waits for its acceptance.
  const reviews = new Map(f.reviews.map(r => [`${r.round}:${r.shard}`, r]));
  const blockers = new Map<number, number>();
  for (const r of f.reviews) blockers.set(r.round, (blockers.get(r.round) ?? 0) + r.blockers);
  const shards = Map.groupBy(f.shards, s => s.round);
  const audits = f.rounds.filter(r => r.boundary !== 'oracle' && r.generation === generation).sort((a, b) => a.id - b.id);
  const roundsOf = (boundary: Round['boundary'], pass: number, kind: string) =>
    audits.filter(r => r.boundary === boundary && r.pass === pass && (r.kind ?? 'discovery') === kind);
  function audit(round: Round, label: string) {
    const kind = round.kind ?? 'discovery';
    const reviewers = (shards.get(round.id) ?? []).map(shard => {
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
      id: `round:${round.id}`, kind: 'round', stage: 5, group: 'stage:5', label, outcome: null,
      caption: `${plural(reviewers.length, 'shard')}${blockers.get(round.id) ? ` · ${blockers.get(round.id)} blocking` : ''}`,
      attempts: reviewers.flatMap(m => rowsOf.get(m.id)!),
      state: reviewers.length ? rollup(reviewers.map(m => m.state)) : 'done', findings: reviewers.reduce((n, m) => n + m.findings, 0),
    });
    for (const shard of reviewers) link(hub.id, shard.id);
    return { hub: hub.id, exits: reviewers.length ? reviewers.map(m => m.id) : [hub.id] };
  }
  let chain: string[] = [];
  const follow = (entry: string, exits: string[]) => {
    for (const from of chain) link(from, entry);
    chain = exits;
  };
  // Stage 5's convergence boundaries, then the name of each decision it shows.
  const budgets = new Set(['verified', 'final']);
  const decision = (name: string, kind: Kind, label: string, id = name, verdicts: Round[] = []) => {
    budgets.add(name);
    node({ id, kind, stage: 5, group: 'stage:5', label, attempts: byName.get(name)?.filter(a => a.stage === 5), acceptance: applicable.get(name) });
    follow(id, [id]);
    verdicts.forEach((round, i) => { link(id, audit(round, `verdict ${i + 1}`).hub); });
  };
  if (plan) {
    // The parity loop: each pass without an accepted repair runs a discovery round.
    // A blocker recorded by its latest round starts the repair; none ends the loop.
    // An accepted verified boundary, kept by a rewind, skips the loop entirely.
    for (const pass of [1, 2]) {
      const name = `parity:${pass}`;
      const discovered = roundsOf('verified', pass, 'discovery');
      for (const round of discovered) {
        const { hub, exits } = audit(round, `discovery ${pass}`);
        follow(hub, exits);
      }
      if (!applicable.has(name) && !byName.get(name)?.some(a => a.stage === 5)) {
        const last = discovered.at(-1);
        if (applicable.has('verified') || last && !blockers.get(last.id)) break;
        if (!last) {
          node({ id: `discovery:${pass}`, kind: 'round', stage: 5, group: 'stage:5', label: `discovery ${pass}`, state: null });
          follow(`discovery:${pass}`, [`discovery:${pass}`]);
          break;
        }
      }
      decision(name, 'repair', `repair ${pass}`, `repair:${name}`, roundsOf('verified', pass, 'verdict'));
    }
    decision('verified', 'verified', 'verified', 'verified', roundsOf('verified', 0, 'verdict'));
    decision('final:e2e-tester', 'e2e', 'end-to-end tests');
    decision('final:doc-writer', 'docs', 'documentation');
    decision('final', 'final', 'final', 'final', roundsOf('final', 0, 'verdict'));
  }

  // A later session starts fresh budgets. Once the latest session exhausts a stage's
  // boundary or one of its decisions, the stage runs nothing more in that session.
  const session = f.sessions.at(-1)?.id;
  const spent = new Set(f.limits.filter(l => l.session === session).map(l => l.name));
  const stopped = new Map([[4, spent.has('oracle')], [5, [...budgets].some(name => spent.has(name))]]);

  // A node with no attempt is ready once every prerequisite is done, unless its stage stopped.
  const entry = new Map(units.map(u => [`unit:${u.id}`, u.dependsOn.every(published)]));
  entry.set('setup', true);
  entry.set('stage:5', applicable.has('oracle'));
  const incoming = Map.groupBy(links, l => l.to);
  for (const id of pending) {
    const n = nodes.get(id)!;
    const before = incoming.get(id);
    const ready = before ? before.every(l => nodes.get(l.from)?.state === 'done') : entry.get(n.group);
    const halted = ready && stopped.get(n.stage);
    n.state = ready && !halted ? 'ready' : 'waiting';
    if (halted) n.outcome = 'budget exhausted';
  }

  // Only the acceptance finishes a group; until then finished steps leave it ready for the next.
  const settle = (done: boolean, spent: boolean, states: State[]): State => {
    if (done) return 'done';
    const state = rollup(states);
    return spent && state !== 'running' ? 'failed' : state === 'done' ? 'ready' : state;
  };
  const groups: FlowGroup[] = [group('setup', 'setup', 0, 'setup', 'stages 0–2',
    settle(accepted.has('skeleton'), false, members.get('setup')!.map(n => n.state)),
    setup.flatMap((_, stage) => byStage.get(stage) ?? []).sort((a, b) => a.id - b.id))];
  if (plan) {
    for (const unit of units) {
      const own = members.get(`unit:${unit.id}`) ?? [];
      groups.push(group(`unit:${unit.id}`, 'unit', 3, unit.id, `${unit.mode} · ${plural(unit.tasks.length, 'task')}`,
        settle(published(unit.id), false, own.map(n => n.state)),
        own.flatMap(n => rowsOf.get(n.id)!).sort((a, b) => a.id - b.id)));
    }
    const spent4 = stopped.get(4)!;
    const states4: State[] = latest.length ? latest.map(n => n.state) : [units.every(u => published(u.id)) ? 'ready' : 'waiting'];
    groups.push(group('stage:4', 'stage', 4, 'oracle', spent4 ? 'exhausted' : '',
      settle(applicable.has('oracle'), spent4, states4), stage4));
    const spent5 = stopped.get(5)!;
    groups.push(group('stage:5', 'stage', 5, 'parity', spent5 ? 'exhausted' : '',
      settle(applicable.has('final'), spent5, (members.get('stage:5') ?? []).map(n => n.state)), byStage.get(5) ?? []));
    const upstream = new Set(units.flatMap(u => u.dependsOn));
    for (const unit of units) {
      if (!unit.dependsOn.length) deps.push({ from: 'setup', to: `unit:${unit.id}` });
      if (!upstream.has(unit.id)) deps.push({ from: `unit:${unit.id}`, to: 'stage:4' });
    }
    deps.push({ from: 'stage:4', to: 'stage:5' });
  }

  // Each stage is shown by a setup node or a stage group; stage 3 is every unit.
  const targets = [...setup.map(([name]) => name), null, 'stage:4', 'stage:5'];
  const stages: StageSummary[] = stageNames.map((label, n) => {
    const stage = n as Stage;
    const rows = byStage.get(stage) ?? [];
    const m = measure(rows);
    const target = targets[stage];
    const state: State = target === null
      ? plan ? rollup(groups.filter(g => g.kind === 'unit').map(g => g.state)) : 'waiting'
      : nodes.get(target)?.state ?? groups.find(g => g.id === target)?.state ?? 'waiting';
    return { stage, label, target, state, attempts: ids(rows), retries: m.retries, usage: m.usage, started: m.started, ended: m.ended };
  });

  return { groups, nodes: [...nodes.values()], links, deps, stages };
}
