import { loop, planDag, step, type DagPlan, type FlowNode } from '@cadre-dev/framework/flow';
import type { Plan, Stop, Task, Unit } from '../contracts.ts';
import { expandUnitPlan } from '../knowledge/index.ts';
import { reviewSelection, taskSelection } from '../policy/context.ts';
import { Conflict, type Effects } from '../state/accept.ts';
import { accepted, frozen, required, revision, tip, type Decision } from '../state/identity.ts';
import { hash } from '../state/schema.ts';
import { ApiChangeRequested, contribution, forkUnit, inputAnchor, requests, reserveApi, retained,
  retainedUnit, retainedVersions } from '../state/unit-work.ts';
import { blobId } from '../workspace/index.ts';
import { runGraph } from './graph.ts';
import { decide, type Services } from './operations.ts';
import { contributions } from './repair-state.ts';

interface Recipe {
  plan: Plan;
  id: string;
  unit: Unit;
  dag: DagPlan;
  companions: string[];
}

const weight = (t: Task) => t.estimatedLines ?? 1;
const unique = (values: string[]) => [...new Set(values)];
const privateStream = (unit: Unit) => `private:unit:${unit.id}`;
const unitStream = (id: string) => `unit:${id}`;
const leaf = (id: string) => `leaf:${id}`;
const taskName = (id: string) => `task:${id}`;
const publication = (id: string) => `publish:${id}`;
const retain = { disposition: 'retain' } as const;

function brief({ plan, id, unit, dag, companions }: Recipe) {
  return {
    stage: 3, plan: id, unit, contextScope: { kind: 'unit' as const, unitId: unit.id }, stream: privateStream(unit),
    priority: -dag.nodes.get(unit.id)!.criticalPathTail,
    dependencies: unique([...unit.dependsOn, ...companions]).map(unitStream),
    design: plan,
  };
}

function deferReview(s: Services, unit: Unit, task: Task, split: ReadonlySet<string>) {
  const { auditMode, sampleRate } = s.spec.verification;
  if (auditMode === 'every-task' || task.dependsOn.length || task.obligations.length || unit.publicBoundary ||
      unit.externalContract || task.sources.some(file => split.has(file)) || unit.evolves?.length) return false;
  const sample = Number.parseInt(hash(['task-audit', s.source.fingerprint, unit.id, task]).slice(0, 8), 16) / 2 ** 32;
  return sample >= sampleRate;
}

function completedTask(s: Services, key: string) {
  const decision = accepted(s.writer.db, taskName(key));
  if (!decision || required(s.writer.db, leaf(key)).id !== decision.id) throw new Error(`Missing leaf result: ${key}`);
  return contribution(s.writer, decision);
}

// Record a separate preimage for a join. Its leaf's delta must contain only the
// new contribution, not a second copy of the predecessors in a diamond.
async function leafBase(s: Services, recipe: Recipe, task: Task, dag: DagPlan, anchor: Decision, signal: AbortSignal) {
  if (!task.dependsOn.length) return anchor;
  const { db } = s.writer;
  const stream = leaf(task.id);
  const inputs = dag.topologicalOrder.filter(key => dag.nodes.get(key)!.downstreamIds.includes(task.id));
  const name = `inputs:${task.id}:${anchor.id}`;
  const existing = accepted(db, name);
  if (existing) return existing;
  const prior = tip(db, stream);
  const inputsBrief = brief(recipe);
  const ancestors = inputs.map(key => recipe.unit.tasks.find(candidate => candidate.id === key)!);
  return decide(s, {
    ...inputsBrief, name, stream, base: prior ?? anchor, job: 'leaf', policy: 'defer-audit',
    dependencies: [...inputsBrief.dependencies, ...inputs.map(leaf), ...(anchor.stream === inputsBrief.stream ? [inputsBrief.stream] : [])],
    wiring: recipe.unit.wiring,
    deltas: prior ? [{ from: inputAnchor(s.writer, recipe.unit, prior), to: anchor }]
      : inputs.map(key => completedTask(s, key)),
    scope: unique(ancestors.flatMap(candidate => candidate.paths)),
    selection: reviewSelection([{ ...recipe.unit, tasks: ancestors }]), effects: retain,
  }, 1 + s.spec.verification.maxTaskRetries, signal);
}

async function tasks(s: Services, recipe: Recipe, anchor: Decision, signal: AbortSignal) {
  const { unit } = recipe;
  const { db } = s.writer;
  const unitWork = brief(recipe);
  const wide = unit.mode === 'wide';
  const dag = planDag({ nodes: unit.tasks.map(t => ({ ...t, weight: weight(t) })) });
  const byId = new Map(unit.tasks.map(t => [t.id, t]));
  const seen = new Set<string>();
  const split = new Set<string>();
  for (const task of unit.tasks) for (const file of task.sources) {
    if (seen.has(file)) split.add(file);
    seen.add(file);
  }
  const remaining = dag.topologicalOrder.filter(key => !accepted(db, taskName(key)));
  const pending = new Set(remaining);
  const nodes = remaining.map((key, index) => {
    const task = byId.get(key)!;
    const priority = unitWork.priority + recipe.dag.nodes.get(unit.id)!.weight - dag.nodes.get(key)!.criticalPathTail;
    const dependsOn = wide ? task.dependsOn.filter(dep => pending.has(dep)) : index ? [remaining[index - 1]] : [];
    return step<Services>({
      id: taskName(key), dependsOn: dependsOn.map(taskName), priority,
      run: async ctx => {
        const base = wide ? await leafBase(s, recipe, task, dag, anchor, ctx.signal) : tip(db, unitWork.stream) ?? anchor;
        const replay = retained(s.writer, unit.id, key);
        return decide(s, {
          ...unitWork, name: taskName(key), priority, base, role: replay ? undefined : 'implementer',
          job: wide ? 'leaf' : 'serial', policy: !replay && deferReview(s, unit, task, split) ? 'defer-audit' : 'task',
          stream: wide ? leaf(key) : unitWork.stream, scope: task.paths, deltas: replay ? [replay] : [],
          dependencies: [...unitWork.dependencies, ...(wide ? task.dependsOn.map(leaf) : []),
            ...(wide && anchor.stream === unitWork.stream ? [unitWork.stream] : [])],
          selection: taskSelection(task), wiring: unit.wiring,
          effects: retain,
        }, 1 + s.spec.verification.maxTaskRetries, ctx.signal);
      },
    });
  });
  await runGraph(`tasks:${unit.id}:${hash([recipe.id, anchor.id, remaining])}`, nodes, s, signal, true);
  if (!wide) return [];
  const sinks = dag.topologicalOrder.filter(key => dag.nodes.get(key)!.downstreamIds.length === 0);
  const preimage = sinks.length === 1 ? accepted(db, `inputs:${sinks[0]}:${anchor.id}`) : undefined;
  if (preimage && preimage.base === anchor.id && contributions(db, preimage.attempt).length) {
    return [contribution(s.writer, preimage), completedTask(s, sinks[0])];
  }
  return dag.topologicalOrder.map(key => completedTask(s, key));
}

async function prepare(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal) {
  const unit = recipe.unit.unexpanded ? expandUnitPlan(s.spec, s.source, recipe.plan, recipe.unit.id) : recipe.unit;
  const active = unit === recipe.unit ? recipe : { ...recipe, unit };
  const { db } = s.writer;
  const name = `integrate:${unit.id}`;
  if (accepted(db, name)) return;
  const unitWork = { ...brief(active), selection: reviewSelection([unit]) };
  const saved = retained(s.writer, unit.id);
  const limit = 1 + s.spec.verification.maxUnitRetries;
  const current = () => tip(db, unitWork.stream) ?? fork;
  if (!saved && unit.spine.length && !accepted(db, `spine:${unit.id}`)) {
    await decide(s, {
      ...unitWork, name: `spine:${unit.id}`, base: current(), job: 'integrate', policy: 'task',
      scope: unit.spine, role: 'implementer', selection: { ...unitWork.selection, obligations: [] }, effects: retain,
    }, limit, signal);
  }
  const deltas = saved ? [saved] : await tasks(s, active, current(), signal);
  const author = !saved && unit.spine.length > 0;
  await decide(s, {
    ...unitWork, name, job: 'integrate', policy: 'unit', base: current(), scope: [unit.root], deltas,
    dependencies: [...unitWork.dependencies, ...(!saved && unit.mode === 'wide' ? unit.tasks.map(t => leaf(t.id)) : [])],
    role: author ? 'implementer' : undefined, authoredPaths: author ? unit.spine : undefined,
    effects: retain,
  }, limit, signal);
}

// API proposals run in publication order. Rebase private work before authoring
// the proposal, never after verifying it against an older upstream certificate.
async function evolve(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal) {
  const { unit, plan } = recipe;
  const { db } = s.writer;
  const unitWork = brief(recipe);
  const { maxApiEvolutionsPerUnit, maxUnitRetries } = s.spec.verification;
  let base = fork;
  const proposals = requests(s.writer, unit.id);
  const nested = proposals.find(request => request.origin?.startsWith('api:'));
  if (nested) throw new Error(`Nested API request from ${unit.id} to ${nested.upstream}: ${nested.reason}`);
  for (const request of proposals) {
    if (request.done) {
      if (request.base === null) throw new Error(`Missing API reservation: ${request.name}`);
      base = revision(db, request.base);
      continue;
    }
    const upstream = plan.units.find(u => u.id === request.upstream);
    if (!upstream || !unit.dependsOn.includes(upstream.id)) {
      throw new Error(`Unauthorized API request from ${unit.id} to ${request.upstream}: ${request.reason}; ` +
        'API evolution requires a direct dependency');
    }
    const head = reserveApi(s.writer, request, maxApiEvolutionsPerUnit);
    const privateTip = tip(db, unitWork.stream);
    const selection = reviewSelection([upstream], {
      requester: unit.id, reason: request.reason, contract: unit.contract, proposal: request.proposal,
    });
    await decide(s, {
      ...unitWork, selection, name: request.name, job: 'integrate', unit: upstream, contextScope: { kind: 'unit', unitId: upstream.id }, policy: 'unit',
      dependencies: unique([...unitWork.dependencies, unitStream(upstream.id), ...upstream.dependsOn.map(unitStream)]),
      base: privateTip ?? head, role: 'implementer', scope: [upstream.root],
      deltas: privateTip && base.id !== head.id ? [{ from: base, to: head }] : [],
      effects: retain,
    }, 1 + maxUnitRetries, signal);
    base = head;
  }
  return base;
}

const contains = (u: Unit, path: string) => u.root === '.' || path === u.root || path.startsWith(`${u.root}/`);

async function publish(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal) {
  const { unit, plan, dag } = recipe;
  const { db } = s.writer;
  const unitWork = brief(recipe);
  const to = required(db, unitWork.stream);
  const base = required(db);
  const upstream = new Set([...recipe.companions, ...requests(s.writer, unit.id).map(request => request.upstream)]);
  const affected = new Set([unit.id]);
  for (const key of upstream) {
    affected.add(key);
    for (const child of dag.nodes.get(key)!.downstreamIds) {
      if (tip(db, unitStream(child))) affected.add(child);
    }
  }
  const certify = plan.units.filter(u => affected.has(u.id));
  const expected = unique(certify.flatMap(u => [u.id, ...u.dependsOn])).filter(key => key !== unit.id);
  const effects: Effects = { disposition: 'publish', boundary: `cut:${unit.id}`, units: [...affected] };
  await decide(s, {
    ...unitWork, selection: reviewSelection(certify), name: publication(unit.id), job: 'integrate', base, stream: 'head', policy: 'unit',
    role: unit.spine.length ? 'implementer' : undefined,
    dependencies: [unitWork.stream, ...expected.map(unitStream)], scope: certify.map(u => u.root),
    deltas: [{ from: fork, to }], certify, effects,
    effectsFor: async candidate => {
      const changed = await s.git.changed(base, candidate);
      const outside = changed.find(path => !certify.some(u => contains(u, path)));
      if (outside) throw new Error(`Publication outside certified units: ${outside}`);
      const wiring = certify.flatMap(u => Object.entries(u.wiring));
      if (wiring.length) {
        const files = await s.git.entries(candidate);
        for (const [path, content] of wiring) {
          if (files.get(path)?.blob === blobId(s.git.format, content)) {
            throw new Error(`Temporary verification wiring in publication: ${path}`);
          }
        }
      }
      const changedUnits = certify.filter(u => u === unit || changed.some(path => contains(u, path))).map(u => u.id);
      return { ...effects, changedUnits };
    },
  }, 1 + s.spec.verification.maxUnitRetries, signal);
}

function interruptedBy(error: unknown, kind: typeof ApiChangeRequested | typeof Conflict): boolean {
  return error instanceof kind || (error instanceof Error && interruptedBy(error.cause, kind));
}

async function publishInOrder(s: Services, recipe: Recipe, signal: AbortSignal) {
  const { unit, id, plan } = recipe;
  const fork = forkUnit(s.writer, unit, id, recipe.companions);
  const done = () => accepted(s.writer.db, publication(unit.id));
  const limit = 2 + plan.units.length * s.spec.verification.maxApiEvolutionsPerUnit;
  await runGraph(`publication:${unit.id}`, [loop<Services>({
    id: 'evolution', maxIterations: limit, while: () => !done(), do: [step({
      id: 'apply', run: async ctx => {
        const base = await evolve(s, recipe, fork, ctx.signal);
        try {
          await prepare(s, recipe, base, ctx.signal);
          await publish(s, recipe, base, ctx.signal);
        } catch (error) {
          if (!interruptedBy(error, ApiChangeRequested)) throw error;
        }
      },
    })],
  })], s, signal);
  if (!done()) throw new Error(`Unresolved API requests for ${unit.id}`);
}

export async function migrate(s: Services, signal: AbortSignal, stop: Stop) {
  const { db } = s.writer;
  const { plan, id } = frozen(db);
  const versions = retainedVersions(s.writer);
  for (const unit of plan.units) {
    const prior = retainedUnit(db, s.writer.generation, unit.id);
    if (!prior || prior.base === null) continue;
    const predecessor = revision(db, prior.base).name;
    if (!predecessor.startsWith('publish:')) continue;
    const base = predecessor.slice('publish:'.length);
    const companions = versions.get(unit.id) ?? [];
    if (base !== unit.id && !companions.includes(base)) versions.set(unit.id, [...companions, base].sort());
  }
  const weighted = plan.units.map(u => ({ ...u, weight: u.tasks.reduce((sum, t) => sum + weight(t), 0) }));
  const dag = planDag({ nodes: weighted });
  // A retained publication can include coordinated changes to a previously
  // published sibling. Replay its preimages without expanding API authority.
  const replay = versions.size ? planDag({ nodes: weighted.map(u => ({
    ...u, dependsOn: unique([...u.dependsOn, ...versions.get(u.id) ?? []]),
  })) }) : dag;
  const units = new Map(plan.units.map(u => [u.id, u]));
  const until = stop.startsWith('unit:') ? stop.slice(5) : undefined;
  if (until !== undefined && !units.has(until)) throw new Error(`Unknown stop unit ${until}`);
  const pending = replay.topologicalOrder.filter(key => !accepted(db, publication(key)) &&
    (!until || key === until || replay.nodes.get(key)!.downstreamIds.includes(until)));
  const nodes: FlowNode<Services>[] = [];
  let previous: string | undefined;
  for (const key of pending) {
    const unit = units.get(key)!;
    const companions = versions.get(key) ?? [];
    const recipe = { id, plan, dag, unit, companions };
    const priority = -replay.nodes.get(key)!.criticalPathTail;
    const dependencies = unique([...unit.dependsOn, ...companions]).filter(dep => !accepted(db, publication(dep))).map(publication);
    const publishAfter = previous ? [previous] : [];
    const needsWork = !accepted(db, `integrate:${key}`) && !unit.evolves?.length && !requests(s.writer, key).length;
    if (needsWork) {
      const name = `prepare:${key}`;
      nodes.push(step<Services>({
        id: name, priority, dependsOn: dependencies,
        run: async ctx => {
          const fork = forkUnit(s.writer, unit, id, companions);
          try {
            await prepare(s, recipe, fork, ctx.signal);
          } catch (error) {
            // A sibling can supersede a dependency during preparation. The
            // ordered pass below rechecks the composition on the new head.
            if (!interruptedBy(error, ApiChangeRequested) && !interruptedBy(error, Conflict)) throw error;
          }
        },
      }));
      publishAfter.push(name);
    } else publishAfter.push(...dependencies);
    nodes.push(step<Services>({
      id: publication(key), dependsOn: unique(publishAfter), priority,
      run: ctx => publishInOrder(s, recipe, ctx.signal),
    }));
    previous = publication(key);
  }
  await runGraph(`units:${hash([id, s.writer.generation, pending])}`, nodes, s, signal, true);
  for (const key of pending) if (!accepted(db, publication(key))) throw new Error(`Missing publication for ${key}`);
}
