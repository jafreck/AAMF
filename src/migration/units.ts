import { loop, planDag, step, type DagPlan, type FlowNode } from '@cadre-dev/framework/flow';
import { SemanticCorrection, inScope, type Plan, type Revision, type Stop, type Task, type Unit } from '../contracts.ts';
import { applyPlanPatch } from '../knowledge/index.ts';
import { isLockfile, isSharedPath, language } from '../languages/index.ts';
import { reviewSelection, taskSelection } from '../policy/context.ts';
import { Conflict, type Effects } from '../state/accept.ts';
import { accepted, frozen, required, revision, tip, type Decision } from '../state/identity.ts';
import { latestPlanRevision, listPlanRevisions, recordPlanRevision } from '../state/plan-revisions.ts';
import { recordLimit } from '../state/operator.ts';
import { hash, write } from '../state/schema.ts';
import { hasVerifiedRootSpillover, readStreamSpillovers, type ScopeSpillover } from '../state/spillovers.ts';
import { ApiChangeRequested, ReplanRequested, completeReplanAttempt, contribution, forkUnit, inputAnchor,
  invalidateUnitWork, recordCoalescedApi, requests, reserveApi, retained,
  retainedUnit, retainedVersions } from '../state/unit-work.ts';
import { existingUnitForkRevision } from '../state/unit-schema.ts';
import { fail } from '../state/work.ts';
import { runGraph } from './graph.ts';
import { SpilloverExpandedError, affectedSpilloverUnits, decide, isWiringPath, propose, type RetryBudget, type Services } from './operations.ts';
import { ReplanBudgetExhausted, canLandUnit, diffPlans, installPlanRevision, readyUnits, type ApiChangeItem } from './plan-coordinator.ts';
import { contributions } from './repair-state.ts';

interface Recipe {
  plan: Plan;
  id: string;
  unit: Unit;
  dag: DagPlan;
  companions: string[];
}

interface EvolutionContext {
  readonly coalesced?: ReadonlyMap<string, readonly ApiChangeItem[]>;
}

const taskBudget = (s: Services): RetryBudget => ({
  maxAttempts: 1 + s.spec.verification.maxTaskRetries,
  maxAudits: s.spec.verification.maxAuditRounds,
});
const unitBudget = (s: Services): RetryBudget => ({
  maxAttempts: 1 + s.spec.verification.maxUnitRetries,
  maxAudits: s.spec.verification.maxAuditRounds,
});
const weight = (t: Task) => t.estimatedLines ?? 1;
const unique = (values: string[]) => [...new Set(values)];
const privateStream = (unit: Unit) => `private:unit:${unit.id}`;
const unitStream = (id: string) => `unit:${id}`;
const leaf = (id: string) => `leaf:${id}`;
const taskName = (id: string) => `task:${id}`;
const publication = (id: string) => `publish:${id}`;
const retain = { disposition: 'retain' } as const;

const contains = (u: Unit, path: string) => u.root === '.' || path === u.root || path.startsWith(`${u.root}/`);
const overlap = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

async function sharedEntries(s: Services, unit: Unit, base: Decision): Promise<string[]> {
  const pack = language(s.spec, s.spec.target.language);
  const owned = unit.tasks.flatMap(task => task.paths);
  const files = await s.git.entries(base);
  return [...files.keys()].filter(file =>
    contains(unit, file)
    && pack.extensions.some(ext => file.endsWith(ext))
    && isSharedPath(pack, unit.root, file)
    && !owned.some(scope => overlap(scope, file))).sort();
}

function brief({ plan, id, unit, dag, companions }: Recipe) {
  return {
    stage: 3, plan: id, unit, contextScope: { kind: 'unit' as const, unitId: unit.id }, stream: privateStream(unit),
    priority: -dag.nodes.get(unit.id)!.criticalPathTail,
    dependencies: unique([...unit.dependsOn, ...companions]).map(unitStream),
    design: plan,
  };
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
    ...inputsBrief, name, stream, base: prior ?? anchor, job: 'task', policy: 'task',
    dependencies: [...inputsBrief.dependencies, ...inputs.map(leaf), ...(anchor.stream === inputsBrief.stream ? [inputsBrief.stream] : [])],
    wiring: recipe.unit.wiring,
    deltas: prior ? [{ from: inputAnchor(s.writer, recipe.unit, prior), to: anchor }]
      : inputs.map(key => completedTask(s, key)),
    scope: unique(ancestors.flatMap(candidate => candidate.paths)),
    selection: reviewSelection([{ ...recipe.unit, tasks: ancestors }]), effects: retain,
  }, taskBudget(s), signal);
}

async function tasks(s: Services, recipe: Recipe, anchor: Decision, signal: AbortSignal) {
  const { unit } = recipe;
  const { db } = s.writer;
  const unitWork = brief(recipe);
  const dag = planDag({ nodes: unit.tasks.map(t => ({ ...t, weight: weight(t) })) });
  const byId = new Map(unit.tasks.map(t => [t.id, t]));
  const remaining = dag.topologicalOrder.filter(key => !accepted(db, taskName(key)));
  const pending = new Set(remaining);
  const nodes = remaining.map(key => {
    const task = byId.get(key)!;
    const priority = unitWork.priority + recipe.dag.nodes.get(unit.id)!.weight - dag.nodes.get(key)!.criticalPathTail;
    const dependsOn = task.dependsOn.filter(dep => pending.has(dep));
    return step<Services>({
      id: taskName(key), dependsOn: dependsOn.map(taskName), priority,
      run: async ctx => {
        const base = await leafBase(s, recipe, task, dag, anchor, ctx.signal);
        const replay = retained(s.writer, unit.id, key);
        return decide(s, {
          ...unitWork, name: taskName(key), priority, base, role: replay ? undefined : 'implementer',
          job: 'task', policy: 'task',
          stream: leaf(key), scope: task.paths, deltas: replay ? [replay] : [],
          dependencies: [...unitWork.dependencies, ...task.dependsOn.map(leaf),
            ...(anchor.stream === unitWork.stream ? [unitWork.stream] : [])],
          selection: taskSelection(task), wiring: unit.wiring,
          effects: retain, parallelRepairs: false,
        }, taskBudget(s), ctx.signal);
      },
    });
  });
  await runGraph(`tasks:${unit.id}:${hash([recipe.id, anchor.id, remaining])}`, nodes, s, signal, true);
  const sinks = dag.topologicalOrder.filter(key => dag.nodes.get(key)!.downstreamIds.length === 0);
  const preimage = sinks.length === 1 ? accepted(db, `inputs:${sinks[0]}:${anchor.id}`) : undefined;
  if (preimage && preimage.base === anchor.id && contributions(db, preimage.attempt).length) {
    return [contribution(s.writer, preimage), completedTask(s, sinks[0])];
  }
  return dag.topologicalOrder.map(key => completedTask(s, key));
}

async function prepare(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal) {
  const { unit } = recipe;
  const { db } = s.writer;
  const name = `integrate:${unit.id}`;
  if (accepted(db, name)) return;
  const unitWork = { ...brief(recipe), selection: reviewSelection([unit]) };
  const saved = retained(s.writer, unit.id);
  const current = () => tip(db, unitWork.stream) ?? fork;
  const deltas = saved ? [saved] : await tasks(s, recipe, current(), signal);
  const shared = saved ? [] : await sharedEntries(s, unit, current());
  await decide(s, {
    ...unitWork, name, job: 'integrate', policy: 'unit', base: current(), scope: [unit.root], deltas,
    dependencies: [...unitWork.dependencies, ...(!saved ? unit.tasks.map(t => leaf(t.id)) : [])],
    role: shared.length ? 'implementer' : undefined, authoredPaths: shared.length ? shared : undefined,
    effects: retain, parallelRepairs: false,
  }, unitBudget(s), signal);
}

async function syncWorkspace(
  s: Services,
  planId: string,
  previousPlan: Plan,
  nextPlan: Plan,
  newRevision: number,
  done: ReadonlySet<string>,
  signal: AbortSignal,
) {
  const prevRoots = new Set(previousPlan.units.map(u => `${u.id}:${u.root}`));
  const nextRoots = new Set(nextPlan.units.map(u => `${u.id}:${u.root}`));
  const rootsChanged = prevRoots.size !== nextRoots.size || [...nextRoots].some(entry => !prevRoots.has(entry));
  if (!rootsChanged) return;
  const addedUnits = nextPlan.units.filter(u => !prevRoots.has(`${u.id}:${u.root}`)).map(u => u.id);
  const removedUnits = previousPlan.units.filter(u => !nextPlan.units.some(next => next.id === u.id)).map(u => u.id);
  const preservedUnits = [...done].sort();
  const protectedPaths = preservedUnits
    .map(id => nextPlan.units.find(u => u.id === id)?.root)
    .filter((root): root is string => Boolean(root && root !== '.'));
  await decide(s, {
    stage: 3, name: `sync:r${newRevision}`, stream: 'head', plan: planId, policy: 'sync',
    base: required(s.writer.db), dependencies: [], scope: ['.'], design: nextPlan,
    role: 'implementer', job: 'scaffold', contextScope: { kind: 'workspace' },
    protectedPaths,
    selection: {
      details: {
        scaffold: {
          mode: 'replan',
          addedUnits,
          removedUnits,
          preservedUnits,
        },
      },
    },
    effects: { disposition: 'publish' },
  }, unitBudget(s), signal);
}

async function replanUnit(
  s: Services,
  planId: string,
  triggerUnit: Unit,
  reason: string,
  signal: AbortSignal,
) {
  const { db } = s.writer;
  const { maxReplansPerUnit, maxGlobalReplans, maxUnitRetries } = s.spec.verification;
  const revisions = listPlanRevisions(db);
  const currentRevision = revisions.at(-1)?.revision ?? 1;
  const replanName = `replan:${triggerUnit.id}:r${currentRevision}`;
  const exhaustReplan = (message: string) => write(s.writer, tx =>
    recordLimit(tx, s.writer.session, 'repair', replanName, message, '[]'));
  const globalReplans = revisions.filter(rev => rev.parentRevision !== null).length;
  if (globalReplans >= maxGlobalReplans) {
    const message = `Global replan budget exhausted (${maxGlobalReplans})`;
    exhaustReplan(message);
    throw new ReplanBudgetExhausted(message);
  }
  const unitReplans = revisions.filter(rev => rev.parentRevision !== null && rev.triggerUnit === triggerUnit.id).length;
  if (unitReplans >= maxReplansPerUnit) {
    const message = `Unit ${triggerUnit.id} replan budget exhausted (${maxReplansPerUnit})`;
    exhaustReplan(message);
    throw new ReplanBudgetExhausted(message);
  }
  const currentPlan = frozen(db).plan;
  const done = new Set(currentPlan.units.filter(u => accepted(db, publication(u.id))).map(u => u.id));
  const base = required(db);
  const entries = await s.git.entries(base);
  const upstreamUnits = currentPlan.units.filter(u => triggerUnit.dependsOn.includes(u.id));
  const upstreamFiles = [...entries.keys()].filter(file => upstreamUnits.some(u => contains(u, file))).sort();
  const unitStates = currentPlan.units.map(u => ({
    id: u.id, root: u.root, contract: u.contract, dependsOn: u.dependsOn,
    state: u.id === triggerUnit.id ? 'replanning' : done.has(u.id) ? 'done' : 'pending',
  }));
  const validatePatch = (patch: Parameters<typeof applyPlanPatch>[3]) => {
    const candidate = applyPlanPatch(s.spec, s.source, currentPlan, patch);
    const dispositions = diffPlans(currentPlan, candidate);
    for (const existing of currentPlan.units) {
      if (!done.has(existing.id)) continue;
      const disposition = dispositions.get(existing.id);
      if (disposition !== 'unchanged') {
        throw new Error(`Cannot remove or modify published unit ${existing.id}; use apiChangeRequest to evolve published units`);
      }
    }
    return candidate;
  };
  return propose(s, {
    label: 'replan',
    work: {
      stage: 3, name: replanName, stream: `private:replan:${triggerUnit.id}`,
      base, plan: planId, policy: 'task', scope: [], dependencies: [],
    },
    base,
    budget: { maxAttempts: 1 + maxUnitRetries },
    brief: {
      design: currentPlan,
      unit: triggerUnit,
      job: 'replan',
      contextScope: { kind: 'unit', unitId: triggerUnit.id },
      selection: reviewSelection([triggerUnit], {
        replan: { triggerUnit: triggerUnit.id, reason, revision: currentRevision, unitStates, upstreamFiles },
      }),
    },
    validate: output => {
      if (output.status !== 'pass' || !output.planPatch) return;
      try {
        validatePatch(output.planPatch);
      } catch (error) {
        throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
      }
    },
    settle: async (job, output, abort) => {
      if (output.status !== 'pass' || !output.planPatch) {
        return { ok: false, error: output.summary || 'Replan did not return a planPatch' };
      }
      let merged: Plan;
      try {
        merged = validatePatch(output.planPatch);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      let installed: ReturnType<typeof installPlanRevision>;
      try {
        installed = installPlanRevision(s.writer, currentPlan, merged, {
          reason, triggerUnit: triggerUnit.id, maxReplansPerUnit, maxGlobalReplans,
          validate: candidate => candidate,
        });
      } catch (error) {
        if (!(error instanceof ReplanBudgetExhausted)) throw error;
        fail(s.writer, job, error.message);
        exhaustReplan(error.message);
        throw error;
      }
      completeReplanAttempt(s.writer, job, reason);
      for (const existing of currentPlan.units) {
        if (done.has(existing.id)) continue;
        const disposition = installed.dispositions.get(existing.id);
        if (disposition !== 'unchanged') invalidateUnitWork(s.writer, existing);
      }
      await syncWorkspace(s, planId, currentPlan, merged, installed.revision, done, abort);
      return { ok: true, value: output.planPatch };
    },
    errorMessage: lastError => `Replan failed for ${triggerUnit.id}: ${lastError ?? 'Replan failed'}`,
  }, signal);
}

async function evolve(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal, evolution: EvolutionContext) {
  const { unit, plan } = recipe;
  const { db } = s.writer;
  const unitWork = brief(recipe);
  const { maxApiEvolutionsPerUnit } = s.spec.verification;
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
    if (request.coalescedDone) {
      if (tip(db, unitWork.stream)) invalidateUnitWork(s.writer, unit);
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
    });
    await decide(s, {
      ...unitWork, selection, name: request.name, job: 'integrate', unit: upstream, contextScope: { kind: 'unit', unitId: upstream.id }, policy: 'unit',
      dependencies: unique([...unitWork.dependencies, unitStream(upstream.id), ...upstream.dependsOn.map(unitStream)]),
      base: privateTip ?? head, role: 'implementer', scope: [upstream.root],
      deltas: privateTip && base.id !== head.id ? [{ from: base, to: head }] : [],
      effects: retain, parallelRepairs: false,
    }, unitBudget(s), signal);
    if (batch && batch.length > 1) {
      for (const item of batch) {
        if (item.requestId !== request.id) recordCoalescedApi(s.writer, item.requestId, request.id);
      }
    }
    base = head;
  }
  return base;
}

async function publish(s: Services, recipe: Recipe, fork: Decision, signal: AbortSignal) {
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
  const certifyBase = plan.units.filter(u => affected.has(u.id));
  const pack = language(s.spec, s.spec.target.language);
  const changedFromFork = await s.git.changed(fork, to);
  const outsideFork = changedFromFork.filter(path =>
    !inScope(certifyBase.map(u => u.root), path)
    && !(s.reconcile && isLockfile(pack, path)));
  for (const extra of affectedSpilloverUnits(db, plan, outsideFork, unit.id)) {
    affected.add(extra.id);
  }
  const streamSpillovers = readStreamSpillovers(db, s.writer.generation, unitWork.stream);
  const coveredFork = new Set(streamSpillovers.flatMap(item => item.paths));
  const uncoveredFork = outsideFork.filter(path => !coveredFork.has(path));
  let currentSpillovers: ScopeSpillover[] = [
    ...streamSpillovers.map(item => ({
      ...item,
      paths: item.paths.filter(file => outsideFork.includes(file)),
    })).filter(item => item.paths.length > 0),
    ...(uncoveredFork.length ? [{ role: 'implementer' as const, assigned: [unit.root], paths: uncoveredFork }] : []),
  ];
  let spilloverSeed: Revision | undefined;
  const evolvedUnits = plan.units.filter(u => evolvedUpstreams.includes(u.id));
  const maxExpansions = 1 + plan.units.length;
  for (let pass = 0; pass < maxExpansions; pass++) {
    const certify = plan.units.filter(u => affected.has(u.id));
    const expected = unique(certify.flatMap(u => [u.id, ...u.dependsOn])).filter(key => key !== unit.id);
    const effects: Effects = { disposition: 'publish', boundary: `cut:${unit.id}`, units: [...affected] };
    try {
      return await decide(s, {
        ...unitWork, selection: reviewSelection(certify), name: publication(unit.id), job: 'integrate', base, stream: 'head', policy: 'unit',
        dependencies: [unitWork.stream, ...expected.map(unitStream)], scope: certify.map(u => u.root),
        deltas: [{ from: fork, to }], certify, effects,
        reconcile: true,
        rejectMergeConflict: path => evolvedUnits.some(u => contains(u, path)),
        initialSpillovers: currentSpillovers.length ? currentSpillovers : undefined,
        spilloverSeed,
        effectsFor: async (candidate, reconciledPaths, meta) => {
          const allowedReconciled = new Set(reconciledPaths);
          const changed = await s.git.changed(base, candidate);
          const outside = changed.find(path =>
            !certify.some(u => contains(u, path))
            && !allowedReconciled.has(path)
            && !(s.reconcile && isLockfile(pack, path))
            && !hasVerifiedRootSpillover(db, meta.attempt, path, candidate.tree, meta.wired.tree, s.writer.profile));
          if (outside) throw new Error(`Publication outside certified units: ${outside}`);
          const wiring = plan.units.flatMap(u => Object.keys(u.wiring).filter(isWiringPath));
          const files = wiring.length || changed.some(isWiringPath)
            ? await s.git.entries(candidate) : undefined;
          if (files) {
            for (const path of wiring) {
              if (files.has(path)) throw new Error(`Temporary verification wiring in publication: ${path}`);
            }
            for (const path of changed) {
              if (isWiringPath(path) && files.has(path)) {
                throw new Error(`Temporary verification wiring in publication: ${path}`);
              }
            }
          }
          const changedUnits = certify.filter(u => u === unit || changed.some(path => contains(u, path))).map(u => u.id);
          return { ...effects, changedUnits };
        },
      }, unitBudget(s), signal);
    } catch (error) {
      const expanded = findError(error, SpilloverExpandedError);
      if (!expanded) throw error;
      const beforeSize = affected.size;
      for (const extraId of expanded.units) {
        if (!tip(db, unitStream(extraId))) continue;
        affected.add(extraId);
        for (const child of dag.nodes.get(extraId)!.downstreamIds) {
          if (tip(db, unitStream(child))) affected.add(child);
        }
      }
      if (affected.size === beforeSize) throw expanded;
      spilloverSeed = expanded.revision;
      currentSpillovers = [...expanded.spillovers];
    }
  }
  throw new Error(`Spillover expansion limit exceeded for ${unit.id}`);
}

function findError<T extends Error>(error: unknown, kind: abstract new (...args: never[]) => T): T | undefined {
  if (error instanceof kind) return error;
  return error instanceof Error ? findError(error.cause, kind) : undefined;
}

function interruptedBy(error: unknown, kind: typeof ApiChangeRequested | typeof Conflict): boolean {
  return Boolean(findError(error, kind));
}

function effectiveFork(s: Services, unit: Unit, planId: string, companions: readonly string[], reuseExisting = false) {
  const { db } = s.writer;
  const latestRevision = latestPlanRevision(db, s.writer.generation, planId)?.revision ?? 1;
  const existingRevision = reuseExisting ? existingUnitForkRevision(db, s.writer.generation, unit.id) : undefined;
  return forkUnit(s.writer, unit, planId, companions, existingRevision ?? latestRevision);
}

async function publishInOrder(s: Services, recipe: Recipe, signal: AbortSignal, evolution: EvolutionContext) {
  const { unit, id, plan } = recipe;
  const fork = effectiveFork(s, unit, id, recipe.companions, true);
  const done = () => accepted(s.writer.db, publication(unit.id));
  const limit = 2 + plan.units.length * s.spec.verification.maxApiEvolutionsPerUnit;
  await runGraph(`publication:${unit.id}`, [loop<Services>({
    id: 'evolution', maxIterations: limit, while: () => !done(), do: [step({
      id: 'apply', run: async ctx => {
        const base = await evolve(s, recipe, fork, ctx.signal, evolution);
        try {
          await prepare(s, recipe, base, ctx.signal);
          await publish(s, recipe, base, ctx.signal);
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

function buildGraphs(plan: Plan, versions: ReadonlyMap<string, string[]>) {
  const weighted = plan.units.map(u => ({ ...u, weight: u.tasks.reduce((sum, t) => sum + weight(t), 0) }));
  const dag = planDag({ nodes: weighted });
  const replay = versions.size ? planDag({ nodes: weighted.map(u => ({
    ...u, dependsOn: unique([...u.dependsOn, ...(versions.get(u.id) ?? []).filter(dep => plan.units.some(c => c.id === dep))]),
  })) }) : dag;
  return { dag, replay, units: new Map(plan.units.map(u => [u.id, u])) };
}

export async function migrate(s: Services, signal: AbortSignal, stop: Stop) {
  const { db } = s.writer;
  const { plan: initialPlan, id } = frozen(db);
  const versions = retainedVersions(s.writer);
  for (const unit of initialPlan.units) {
    const prior = retainedUnit(db, s.writer.generation, unit.id);
    if (!prior || prior.base === null) continue;
    const predecessor = revision(db, prior.base).name;
    if (!predecessor.startsWith('publish:')) continue;
    const base = predecessor.slice('publish:'.length);
    const companions = versions.get(unit.id) ?? [];
    if (base !== unit.id && !companions.includes(base)) versions.set(unit.id, [...companions, base].sort());
  }
  const until = stop.startsWith('unit:') ? stop.slice(5) : undefined;
  if (until !== undefined && !initialPlan.units.some(u => u.id === until)) throw new Error(`Unknown stop unit ${until}`);
  if (!latestPlanRevision(db, s.writer.generation, id)) recordPlanRevision(s.writer, { plan: initialPlan, reason: 'initial', planId: id });

  const { maxReplansPerUnit, maxGlobalReplans, maxApiEvolutionsPerUnit, canaryFanOutThreshold, canaryCount } = s.spec.verification;
  const targets = new Set<string>(until ? [until] : []);
  const activeState = () => {
    const plan = frozen(db).plan;
    const graphs = buildGraphs(plan, versions);
    const effectivePlan: Plan = versions.size
      ? { ...plan, units: plan.units.map(u => ({ ...u, dependsOn: unique([...u.dependsOn, ...(versions.get(u.id) ?? []).filter(dep => graphs.units.has(dep))]) })) }
      : plan;
    const done = new Set(plan.units.filter(u => accepted(db, publication(u.id))).map(u => u.id));
    const pending = graphs.replay.topologicalOrder.filter(key => !done.has(key) && (
      !targets.size || targets.has(key) || [...targets].some(t => graphs.replay.nodes.get(key)?.downstreamIds.includes(t))
    ));
    return { plan, effectivePlan, done, pending, ...graphs };
  };
  const maxWaves = Math.max(1, (initialPlan.units.length + maxGlobalReplans * 2) * (2 + maxReplansPerUnit + maxApiEvolutionsPerUnit));

  await runGraph(`units:${hash([id, s.writer.generation, until ?? 'all'])}`, [loop<Services>({
    id: 'waves',
    maxIterations: maxWaves,
    while: () => activeState().pending.length > 0,
    do: [step({
      id: 'wave',
      run: async ctx => {
        const revisions = listPlanRevisions(db);
        if (revisions.length >= 2) {
          const latest = revisions.at(-1)!;
          const previousRevision = revisions.at(-2)!;
          if (!accepted(db, `sync:r${latest.revision}`)) {
            const syncedDone = new Set(latest.plan.units.filter(u => accepted(db, publication(u.id))).map(u => u.id));
            await syncWorkspace(s, id, previousRevision.plan, latest.plan, latest.revision, syncedDone, ctx.signal);
          }
        }
        const { plan: wavePlan, effectivePlan, done, pending, dag, replay, units } = activeState();
        const pendingSet = new Set(pending);
        const order = new Map(pending.map((key, index) => [key, index]));
        const ready = readyUnits(effectivePlan, done, { canaryFanOutThreshold, canaryCount, allowed: pendingSet })
          .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
        if (!ready.length) {
          throw new Error(`No ready units to schedule: ${pending.join(', ')}`);
        }
        const waveRevision = latestPlanRevision(db, s.writer.generation, id)?.revision ?? 1;
        const prepareNodes: FlowNode<Services>[] = [];
        const waveRequests: ApiChangeItem[] = [];
        const waveReplans: { unit: string; reason: string }[] = [];
        for (const candidate of ready) {
          const key = candidate.id;
          const unit = units.get(key)!;
          const companions = (versions.get(key) ?? []).filter(dep => units.has(dep));
          const recipe = { id, plan: wavePlan, dag, unit, companions };
          const priority = -replay.nodes.get(key)!.criticalPathTail;
          const needsWork = !accepted(db, `integrate:${key}`) && !unit.evolves?.length
            && !requests(s.writer, key).some(req => !req.done && !req.coalescedDone);
          if (needsWork) {
            prepareNodes.push(step<Services>({
              id: `prepare:${key}`, priority,
              run: async pctx => {
                const fork = effectiveFork(s, unit, id, companions);
                try {
                  await prepare(s, recipe, fork, pctx.signal);
                } catch (error) {
                  const replan = findError(error, ReplanRequested);
                  if (replan) {
                    waveReplans.push({ unit: key, reason: replan.reason });
                    return;
                  }
                  if (interruptedBy(error, ApiChangeRequested)) {
                    for (const req of requests(s.writer, key)) {
                      if (!req.done && !req.coalescedDone && req.base === null) {
                        waveRequests.push({ requestId: req.id, requester: key, upstream: req.upstream, reason: req.reason });
                      }
                    }
                    return;
                  }
                  if (interruptedBy(error, Conflict)) return;
                  throw error;
                }
              },
            }));
          }
        }
        if (prepareNodes.length) {
          await runGraph(`prepare-wave:${hash([id, waveRevision, ready.map(u => u.id)])}`, prepareNodes, s, ctx.signal, true);
        }
        for (const item of waveReplans) {
          const trigger = frozen(db).plan.units.find(u => u.id === item.unit);
          if (!trigger) continue;
          const patch = await replanUnit(s, id, trigger, item.reason, ctx.signal);
          for (const removed of patch.removeUnits ?? []) {
            if (!targets.has(removed)) continue;
            targets.delete(removed);
            for (const added of patch.units) targets.add(added.id);
          }
        }
        const liveAfterPrepare = frozen(db).plan;
        const coalesced = new Map<string, readonly ApiChangeItem[]>();
        const coalescedPrimary = new Map<string, string>();
        const grouped = new Map<string, ApiChangeItem[]>();
        for (const item of waveRequests) {
          const list = grouped.get(item.upstream) ?? [];
          list.push(item);
          grouped.set(item.upstream, list);
        }
        for (const [upstreamId, items] of grouped) {
          const upstreamUnit = liveAfterPrepare.units.find(u => u.id === upstreamId);
          const authorized = items.filter(item => upstreamUnit && liveAfterPrepare.units.find(u => u.id === item.requester)?.dependsOn.includes(upstreamId));
          if (authorized.length < 2) continue;
          coalesced.set(upstreamId, authorized);
          coalescedPrimary.set(upstreamId, authorized[0].requester);
        }
        const publishNodes: FlowNode<Services>[] = [];
        let previous: string | undefined;
        for (const candidate of ready) {
          const key = candidate.id;
          if (waveReplans.some(item => item.unit === key)) continue;
          const unit = liveAfterPrepare.units.find(u => u.id === key);
          if (!unit) continue;
          if ((latestPlanRevision(db, s.writer.generation, id)?.revision ?? 1) !== waveRevision && !canLandUnit(wavePlan, liveAfterPrepare, key)) {
            continue;
          }
          const currentGraphs = buildGraphs(liveAfterPrepare, versions);
          const priority = -currentGraphs.replay.nodes.get(key)!.criticalPathTail;
          const unitCoalesced = new Map<string, readonly ApiChangeItem[]>();
          for (const [upstreamId, primary] of coalescedPrimary) {
            if (primary === key) unitCoalesced.set(upstreamId, coalesced.get(upstreamId)!);
          }
          publishNodes.push(step<Services>({
            id: publication(key), dependsOn: previous ? [previous] : [], priority,
            run: async pctx => {
              const livePlan = frozen(db).plan;
              const liveUnit = livePlan.units.find(u => u.id === key);
              if (!liveUnit || ((latestPlanRevision(db, s.writer.generation, id)?.revision ?? 1) !== waveRevision && !canLandUnit(wavePlan, livePlan, key))) {
                return;
              }
              const liveGraphs = buildGraphs(livePlan, versions);
              const liveCompanions = (versions.get(key) ?? []).filter(dep => liveGraphs.units.has(dep));
              try {
                await publishInOrder(s, { id, plan: livePlan, dag: liveGraphs.dag, unit: liveUnit, companions: liveCompanions }, pctx.signal, {
                  coalesced: unitCoalesced.size ? unitCoalesced : undefined,
                });
              } catch (error) {
                const replan = findError(error, ReplanRequested);
                if (!replan) throw error;
                const patch = await replanUnit(s, id, liveUnit, replan.reason, pctx.signal);
                for (const removed of patch.removeUnits ?? []) {
                  if (!targets.has(removed)) continue;
                  targets.delete(removed);
                  for (const added of patch.units) targets.add(added.id);
                }
              }
            },
          }));
          previous = publication(key);
        }
        await runGraph(`publish-wave:${hash([id, waveRevision, ready.map(u => u.id)])}`, publishNodes, s, ctx.signal, false);
      },
    })],
  })], s, signal);
  for (const key of activeState().pending) {
    if (!accepted(db, publication(key))) throw new Error(`Missing publication for ${key}`);
  }
}
