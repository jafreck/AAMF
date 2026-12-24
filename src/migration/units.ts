import { loop, planDag, step, type DagPlan, type FlowNode } from '@cadre-dev/framework/flow';
import type { Plan, Stop, Task, Unit } from '../contracts.ts';
import { expandUnitPlan } from '../knowledge/index.ts';
import { reviewSelection, taskSelection } from '../policy/context.ts';
import { Conflict, type Effects } from '../state/accept.ts';
import { accepted, frozen, required, revision, tip, type Decision } from '../state/identity.ts';
import { latestPlanRevision } from '../state/plan-revisions.ts';
import { hash } from '../state/schema.ts';
import { ApiChangeRequested, contribution, forkUnit, inputAnchor, requests, reserveApi, retained,
  retainedUnit, retainedVersions } from '../state/unit-work.ts';
import { runGraph } from './graph.ts';
import { decide, type Services } from './operations.ts';
import { PlanCoordinator, type ApiChangeItem, type UnitLease } from './plan-coordinator.ts';
import { contributions } from './repair-state.ts';

interface Recipe {
  plan: Plan;
  id: string;
  unit: Unit;
  dag: DagPlan;
  companions: string[];
}

interface EvolutionContext {
  readonly coordinator: PlanCoordinator;
  readonly coalesced?: ReadonlyMap<string, readonly ApiChangeItem[]>;
  readonly satisfiedUpstreams: ReadonlySet<string>;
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

async function prepare(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal, coordinator?: PlanCoordinator) {
  let unit = recipe.unit;
  if (unit.unexpanded) {
    unit = expandUnitPlan(s.spec, s.source, recipe.plan, unit.id);
    if (coordinator) {
      const nextPlan: Plan = {
        ...coordinator.plan,
        units: coordinator.plan.units.map(item => item.id === unit.id ? unit : item),
      };
      coordinator.installRevision(nextPlan, {
        reason: 'rolling-wave-expand', triggerUnit: unit.id, validate: candidate => candidate,
      });
    }
  }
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

async function evolve(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal, evolution: EvolutionContext) {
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
    if (request.base === null && evolution.satisfiedUpstreams.has(request.upstream)) {
      base = required(db);
      continue;
    }
    const upstream = plan.units.find(u => u.id === request.upstream);
    if (!upstream || !unit.dependsOn.includes(upstream.id)) {
      throw new Error(`Unauthorized API request from ${unit.id} to ${request.upstream}: ${request.reason}; ` +
        'API evolution requires a direct dependency');
    }
    const head = reserveApi(s.writer, request, maxApiEvolutionsPerUnit);
    const privateTip = tip(db, unitWork.stream);
    const batch = evolution.coalesced?.get(upstream.id);
    const reason = batch && batch.length > 1
      ? batch.map(item => `${item.requester}: ${item.reason}`).join('\n')
      : request.reason;
    const selection = reviewSelection([upstream], {
      requester: unit.id, reason, contract: unit.contract, proposal: request.proposal,
      ...(batch && batch.length > 1 ? { coalescedRequests: batch } : {}),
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

async function publish(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal, evolution: EvolutionContext) {
  const { unit, plan, dag } = recipe;
  const { db } = s.writer;
  const unitWork = brief(recipe);
  const to = required(db, unitWork.stream);
  const base = required(db);
  const evolvedUpstreams = requests(s.writer, unit.id)
    .filter(request => request.base !== null || request.done)
    .map(request => request.upstream);
  const upstream = new Set([...recipe.companions, ...evolvedUpstreams]);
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
  let changedFiles: string[] = [];
  const decision = await decide(s, {
    ...unitWork, selection: reviewSelection(certify), name: publication(unit.id), job: 'integrate', base, stream: 'head', policy: 'unit',
    role: unit.spine.length ? 'implementer' : undefined,
    dependencies: [unitWork.stream, ...expected.map(unitStream)], scope: certify.map(u => u.root),
    deltas: [{ from: fork, to }], certify, effects,
    effectsFor: async candidate => {
      const changed = await s.git.changed(base, candidate);
      changedFiles = changed;
      const outside = changed.find(path => !certify.some(u => contains(u, path)));
      if (outside) throw new Error(`Publication outside certified units: ${outside}`);
      const wiring = certify.flatMap(u => Object.keys(u.wiring).filter(file => file.startsWith('.aamf-wiring/')));
      if (wiring.length) {
        const files = await s.git.entries(candidate);
        for (const path of wiring) {
          if (files.has(path)) throw new Error(`Temporary verification wiring in publication: ${path}`);
        }
      }
      const changedUnits = certify.filter(u => u === unit || changed.some(path => contains(u, path))).map(u => u.id);
      return { ...effects, changedUnits };
    },
  }, 1 + s.spec.verification.maxUnitRetries, signal);
  for (const key of evolvedUpstreams) {
    const broken = changedFiles.filter(file => !contains(unit, file));
    evolution.coordinator.applyApiEvolution(key, decision.commit, broken);
    for (const child of dag.nodes.get(key)!.downstreamIds) {
      if (evolution.coordinator.state(child) === 'stale') {
        evolution.coordinator.resolveStale(child, true);
      }
    }
  }
  return decision;
}

function interruptedBy(error: unknown, kind: typeof ApiChangeRequested | typeof Conflict): boolean {
  return error instanceof kind || (error instanceof Error && interruptedBy(error.cause, kind));
}

async function publishInOrder(s: Services, recipe: Recipe, signal: AbortSignal, evolution: EvolutionContext) {
  const { unit, id, plan } = recipe;
  const fork = forkUnit(s.writer, unit, id, recipe.companions);
  const done = () => accepted(s.writer.db, publication(unit.id));
  const limit = 2 + plan.units.length * s.spec.verification.maxApiEvolutionsPerUnit;
  await runGraph(`publication:${unit.id}`, [loop<Services>({
    id: 'evolution', maxIterations: limit, while: () => !done(), do: [step({
      id: 'apply', run: async ctx => {
        const base = await evolve(s, recipe, fork, ctx.signal, evolution);
        try {
          await prepare(s, recipe, base, ctx.signal, evolution.coordinator);
          await publish(s, recipe, base, ctx.signal, evolution);
        } catch (error) {
          if (!interruptedBy(error, ApiChangeRequested)) throw error;
        }
      },
    })],
  })], s, signal);
  const published = done();
  if (!published) throw new Error(`Unresolved API requests for ${unit.id}`);
  return published;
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
  const replay = versions.size ? planDag({ nodes: weighted.map(u => ({
    ...u, dependsOn: unique([...u.dependsOn, ...versions.get(u.id) ?? []]),
  })) }) : dag;
  const units = new Map(plan.units.map(u => [u.id, u]));
  const until = stop.startsWith('unit:') ? stop.slice(5) : undefined;
  if (until !== undefined && !units.has(until)) throw new Error(`Unknown stop unit ${until}`);
  const pending = replay.topologicalOrder.filter(key => !accepted(db, publication(key)) &&
    (!until || key === until || replay.nodes.get(key)!.downstreamIds.includes(until)));
  if (!pending.length) return;

  const effectivePlan: Plan = versions.size
    ? { ...plan, units: plan.units.map(u => ({ ...u, dependsOn: unique([...u.dependsOn, ...(versions.get(u.id) ?? [])]) })) }
    : plan;
  const { maxReplansPerUnit, maxGlobalReplans, maxApiEvolutionsPerUnit, canaryFanOutThreshold, canaryCount } = s.spec.verification;
  const coordinator = new PlanCoordinator(effectivePlan, {
    maxReplansPerUnit, maxGlobalReplans, maxApiEvolutionsPerUnit, canaryFanOutThreshold, canaryCount,
    writer: latestPlanRevision(db) ? undefined : s.writer,
  });
  for (const unit of plan.units) {
    const pub = accepted(db, publication(unit.id));
    if (pub) coordinator.hydrateDone(unit.id, pub.commit);
  }
  const pendingSet = new Set(pending);
  const order = new Map(pending.map((key, index) => [key, index]));
  const satisfiedUpstreams = new Set<string>();
  const maxWaves = Math.max(1, pending.length * (2 + maxReplansPerUnit + maxApiEvolutionsPerUnit));

  await runGraph(`units:${hash([id, s.writer.generation, pending])}`, [loop<Services>({
    id: 'waves',
    maxIterations: maxWaves,
    while: () => pending.some(key => !accepted(db, publication(key))),
    do: [step({
      id: 'wave',
      run: async ctx => {
        const ready = coordinator.readyUnits()
          .filter(unit => pendingSet.has(unit.id) && !accepted(db, publication(unit.id)))
          .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
        if (!ready.length) {
          const remaining = pending.filter(key => !accepted(db, publication(key)));
          throw new Error(`No ready units to schedule: ${remaining.join(', ')}`);
        }
        const leases = new Map<string, UnitLease>();
        const prepareNodes: FlowNode<Services>[] = [];
        const waveRequests: { requester: string; upstream: string; reason: string }[] = [];
        for (const candidate of ready) {
          const key = candidate.id;
          const unit = units.get(key)!;
          const companions = versions.get(key) ?? [];
          const recipe = { id, plan, dag, unit, companions };
          const priority = -replay.nodes.get(key)!.criticalPathTail;
          const lease = coordinator.lease(key, required(db).commit);
          leases.set(key, lease);
          const needsWork = !accepted(db, `integrate:${key}`) && !unit.evolves?.length && !requests(s.writer, key).length;
          if (needsWork) {
            prepareNodes.push(step<Services>({
              id: `prepare:${key}`, priority,
              run: async pctx => {
                const fork = forkUnit(s.writer, unit, id, companions);
                try {
                  await prepare(s, recipe, fork, pctx.signal, coordinator);
                } catch (error) {
                  if (interruptedBy(error, ApiChangeRequested)) {
                    for (const req of requests(s.writer, key)) {
                      if (!req.done && req.base === null) {
                        waveRequests.push({ requester: key, upstream: req.upstream, reason: req.reason });
                      }
                    }
                    return;
                  }
                  if (interruptedBy(error, Conflict)) return;
                  coordinator.fail(key);
                  throw error;
                }
              },
            }));
          }
        }
        if (prepareNodes.length) {
          await runGraph(`prepare-wave:${hash([id, coordinator.revision, ready.map(u => u.id)])}`, prepareNodes, s, ctx.signal, true);
        }
        const coalesced = new Map<string, readonly ApiChangeItem[]>();
        const coalescedPrimary = new Map<string, string>();
        const grouped = new Map<string, { requester: string; upstream: string; reason: string }[]>();
        for (const item of waveRequests) {
          const list = grouped.get(item.upstream) ?? [];
          list.push(item);
          grouped.set(item.upstream, list);
        }
        for (const [upstreamId, items] of grouped) {
          const upstreamUnit = units.get(upstreamId);
          const authorized = items.filter(item => upstreamUnit && units.get(item.requester)?.dependsOn.includes(upstreamId));
          if (authorized.length < 2) continue;
          for (const item of authorized) {
            coordinator.requestApiChange(item.requester, item.upstream, item.reason);
          }
          if (coordinator.readyForApiEvolution(upstreamId)) {
            const batch = coordinator.drainApiBatch(upstreamId);
            coalesced.set(upstreamId, batch);
            coalescedPrimary.set(upstreamId, batch[0].requester);
          }
        }
        const publishNodes: FlowNode<Services>[] = [];
        let previous: string | undefined;
        for (const candidate of ready) {
          const key = candidate.id;
          const unit = units.get(key)!;
          const companions = versions.get(key) ?? [];
          const recipe = { id, plan, dag, unit, companions };
          const priority = -replay.nodes.get(key)!.criticalPathTail;
          const lease = leases.get(key)!;
          const unitCoalesced = new Map<string, readonly ApiChangeItem[]>();
          for (const [upstreamId, primary] of coalescedPrimary) {
            if (primary === key) unitCoalesced.set(upstreamId, coalesced.get(upstreamId)!);
          }
          publishNodes.push(step<Services>({
            id: publication(key), dependsOn: previous ? [previous] : [], priority,
            run: async pctx => {
              const landable = coordinator.canLand(lease);
              if (!landable.allowed && !coalescedPrimary.has(key) && coordinator.state(key) !== 'pending') {
                coordinator.releaseLease(lease);
                return;
              }
              const published = await publishInOrder(s, recipe, pctx.signal, {
                coordinator, coalesced: unitCoalesced.size ? unitCoalesced : undefined, satisfiedUpstreams,
              });
              for (const upstreamId of unitCoalesced.keys()) satisfiedUpstreams.add(upstreamId);
              if (!coordinator.complete(lease, published.commit)) {
                coordinator.hydrateDone(key, published.commit);
              }
            },
          }));
          previous = publication(key);
        }
        await runGraph(`publish-wave:${hash([id, coordinator.revision, ready.map(u => u.id)])}`, publishNodes, s, ctx.signal, false);
      },
    })],
  })], s, signal);
  for (const key of pending) if (!accepted(db, publication(key))) throw new Error(`Missing publication for ${key}`);
}
