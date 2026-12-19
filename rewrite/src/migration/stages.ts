import { loop, planDag, step, type FlowNode } from '@cadre-dev/framework/flow';
import { z } from 'zod';
import type { Plan, Unit } from '../contracts.ts';
import { validatePlan } from '../knowledge/index.ts';
import { accept } from '../state/accept.ts';
import { accepted, begin, fail, failures, feedback, frozen, recordCandidate, required, revision, tip } from '../state/facts.ts';
import { charter, decide, invoke, runGraph, type Change, type Services } from './operations.ts';
import { hash } from '../state/schema.ts';

export type Stop = 'init' | 'plan' | 'skeleton' | `unit:${string}` | 'oracle' | 'verified' | 'final';

async function initialize(s: Services) {
  if (accepted(s.writer.db, 'init')) return;
  const first = await s.git.initial();
  await s.git.pin(first);
  const job = begin(s.writer, { stage: 0, name: 'init', policy: 'init', stream: 'head', scope: [], dependencies: [] });
  recordCandidate(s.writer, job, first, first);
  accept(s.writer, job, {
    disposition: 'administrative', boundary: 'init',
    source: { fingerprint: s.source.fingerprint, baseline: s.baseline ?? null },
  });
}

async function plan(s: Services, signal: AbortSignal) {
  const { writer } = s;
  const { db, generation } = writer;
  const limit = 1 + s.spec.verification.maxUnitRetries;
  const needed = () => !accepted(db, 'plan') && failures(db, 'plan', generation) < limit;
  if (needed()) await runGraph('planning', [loop<Services>({
    id: 'proposal', while: needed, maxIterations: limit, do: [step({
      id: 'architect', run: async ctx => {
        const base = required(db);
        const job = begin(writer, { stage: 1, name: 'plan', policy: 'plan', stream: 'head', base, scope: [], dependencies: [] });
        const prior = feedback(db, 'plan', generation);
        const { output } = await s.git.checkout(base, cwd => invoke(s, job, {
          sources: [], architecture: '', obligations: [],
          instructions: `Cover each indexed file exactly once. Define parity obligations and assign each to tasks. ${prior?.feedback ?? ''}`,
        }, 'architect', base, cwd, ctx.signal, []));
        if (output.status !== 'pass' || !output.plan) return fail(writer, job, output.summary, output.findings);
        let normalized: Plan;
        try {
          normalized = validatePlan(s.spec, s.source, output.plan);
        } catch (error) {
          fail(writer, job, String(error));
          return;
        }
        recordCandidate(writer, job, base, base);
        accept(writer, job, { disposition: 'administrative', boundary: 'plan', plan: normalized });
      },
    })],
  })], s, signal);
  if (!accepted(db, 'plan')) throw new Error(`No valid plan: ${feedback(db, 'plan', generation)?.feedback}`);
}

async function scaffold(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  if (accepted(db, 'skeleton')) return;
  const { plan, id } = frozen(db);
  await decide(s, {
    stage: 2, name: 'skeleton', stream: 'head', plan: id, policy: 'scaffold', base: required(db), dependencies: [],
    role: 'scaffolder', scope: ['.'], ...charter(plan), instructions: JSON.stringify(plan),
    effects: { disposition: 'publish', boundary: 'skeleton' },
  }, 1 + s.spec.verification.maxUnitRetries, signal);
}

function unitInputs(s: Services, unit: Unit, plan: Plan, id: string) {
  const { db } = s.writer;
  const dependencies = unit.dependsOn.map(key => `unit:${key}`);
  const skeleton = accepted(db, 'skeleton');
  if (!skeleton) throw new Error('No scaffold');
  const fork = dependencies.map(stream => required(db, stream)).reduce((a, b) => a.id > b.id ? a : b, skeleton);
  const stream = `private:unit:${unit.id}`;
  const common = {
    stage: 3, plan: id, unit, stream, dependencies, architecture: plan.architecture,
    sources: unit.tasks.flatMap(t => t.sources), obligations: [...new Set(unit.tasks.flatMap(t => t.obligations))],
    instructions: JSON.stringify({ contract: unit.contract, tasks: unit.tasks, wiring: unit.wiring,
      upstream: plan.units.filter(u => unit.dependsOn.includes(u.id)).map(u => u.contract) }),
  };
  return { fork, common, evolves: plan.units.filter(u => unit.evolves?.includes(u.id)) };
}

async function prepareUnit(s: Services, unit: Unit, plan: Plan, id: string, signal: AbortSignal) {
  const { db, generation } = s.writer;
  if (accepted(db, `publish:${unit.id}`) || accepted(db, `integrate:${unit.id}`)) return;
  const { common, fork, evolves } = unitInputs(s, unit, plan, id);
  const { maxUnitRetries, maxTaskRetries } = s.spec.verification;
  const saved = db.prepare('SELECT acceptance FROM retained WHERE generation=? AND unit=?').get(generation, unit.id);
  function retained(acceptance: unknown) {
    const to = revision(db, z.number().parse(acceptance));
    if (to.base === null) throw new Error('Missing retained delta preimage');
    return { from: revision(db, to.base), to };
  }
  const deltas: NonNullable<Change['deltas']>[number][] = [];
  if (saved) deltas.push(retained(saved.acceptance));
  else {
    const api = evolves.length ? await decide(s, {
      ...common, name: `api:${unit.id}`, base: fork, policy: 'unit', unit: evolves[0],
      scope: evolves.map(u => u.root), role: 'integrator', certify: evolves,
      sources: evolves.flatMap(u => u.tasks.flatMap(t => t.sources)),
      obligations: evolves.flatMap(u => u.tasks.flatMap(t => t.obligations)),
      instructions: `Evolve only the authorized upstream APIs for ${unit.id}. ${common.instructions}`,
      effects: { disposition: 'retain' },
    }, 1 + maxUnitRetries, signal) : fork;
    if (unit.spine.length) await decide(s, {
      ...common, name: `spine:${unit.id}`, base: api, policy: 'task', scope: unit.spine, role: 'integrator',
      obligations: [], effects: { disposition: 'retain' },
    }, 1 + maxUnitRetries, signal);
    const anchor = accepted(db, `spine:${unit.id}`) ?? api;
    const order = planDag({ nodes: unit.tasks }).topologicalOrder;
    const tasks = new Map(unit.tasks.map(t => [t.id, t]));
    const wide = unit.mode === 'wide';
    const nodes = order.map((key, index) => {
      const task = tasks.get(key)!;
      const name = `task:${key}`;
      return step<Services>({
        id: name, dependsOn: wide || !index ? [] : [`task:${order[index - 1]}`],
        run: async ctx => {
          if (accepted(db, name)) return;
          const base = wide ? anchor : tip(db, common.stream) ?? anchor;
          const replay = db.prepare('SELECT acceptance FROM retained_tasks WHERE generation=? AND task=?')
            .get(generation, key);
          const { auditMode, sampleRate } = s.spec.verification;
          const sampled = Number.parseInt(hash([id, key]).slice(0, 8), 16) / 2 ** 32 < sampleRate;
          const defer = auditMode === 'risk-gated' && !sampled && !task.obligations.length && !task.dependsOn.length;
          await decide(s, {
            ...common, name, base, role: replay ? undefined : 'implementer', policy: defer ? 'defer-audit' : 'task',
            scope: task.paths, deltas: replay ? [retained(replay.acceptance)] : [],
            stream: wide ? `leaf:${key}` : common.stream, sources: task.sources, obligations: task.obligations,
            wiring: unit.wiring, instructions: JSON.stringify({ contract: unit.contract, task }),
            effects: { disposition: 'retain' },
          }, 1 + maxTaskRetries, ctx.signal);
        },
      });
    });
    await runGraph(`tasks:${unit.id}`, nodes, s, signal, true);
    if (wide) for (const key of order) deltas.push({ from: anchor, to: required(db, `leaf:${key}`) });
  }
  await decide(s, {
    ...common, name: `integrate:${unit.id}`, policy: 'unit', base: tip(db, common.stream) ?? fork,
    dependencies: [...common.dependencies, ...(!saved && unit.mode === 'wide' ? unit.tasks.map(t => `leaf:${t.id}`) : [])],
    role: !saved && unit.spine.length ? 'integrator' : undefined, scope: [unit.root], deltas,
    effects: { disposition: 'retain' },
  }, 1 + maxUnitRetries, signal);
}

async function publishUnit(s: Services, unit: Unit, plan: Plan, id: string, signal: AbortSignal) {
  const { db } = s.writer;
  const name = `publish:${unit.id}`;
  if (accepted(db, name)) return;
  const { common, fork, evolves } = unitInputs(s, unit, plan, id);
  const to = required(db, common.stream);
  const base = required(db);
  const affected = new Set([unit.id]);
  if (evolves.length) {
    const dag = planDag({ nodes: plan.units });
    for (const upstream of evolves) {
      affected.add(upstream.id);
      for (const key of dag.nodes.get(upstream.id)!.downstreamIds) {
        if (tip(db, `unit:${key}`)) affected.add(key);
      }
    }
  }
  const certify = plan.units.filter(u => affected.has(u.id));
  const versions = certify.filter(u => u !== unit).map(u => `unit:${u.id}`);
  await decide(s, {
    ...common, name, base, stream: 'head', policy: 'unit',
    dependencies: [...new Set([...common.dependencies, common.stream, ...versions])],
    scope: certify.map(u => u.root), deltas: [{ from: fork, to }], certify,
    instructions: JSON.stringify(certify), sources: certify.flatMap(u => u.tasks.flatMap(t => t.sources)),
    obligations: [...new Set(certify.flatMap(u => u.tasks.flatMap(t => t.obligations)))],
    effects: { disposition: 'publish', boundary: `cut:${unit.id}`, units: [...affected] },
  }, 1 + s.spec.verification.maxUnitRetries, signal);
}

async function migrate(s: Services, signal: AbortSignal, stop: Stop) {
  const { plan, id } = frozen(s.writer.db);
  const dag = planDag({ nodes: plan.units.map(u => ({ ...u, weight: u.tasks.length })) });
  const units = new Map(plan.units.map(u => [u.id, u]));
  const until = stop.startsWith('unit:') ? stop.slice(5) : undefined;
  if (until && !units.has(until)) throw new Error(`Unknown stop unit ${until}`);
  const nodes: FlowNode<Services>[] = [];
  let previous: string | undefined;
  let evolution: string | undefined;
  for (const key of dag.topologicalOrder) {
    if (until && key !== until && !dag.nodes.get(key)!.downstreamIds.includes(until)) continue;
    const unit = units.get(key)!;
    const prepare = `prepare:${key}`;
    const publish = `publish:${key}`;
    const dependencies = new Set(unit.dependsOn.map(dep => `publish:${dep}`));
    if (evolution) dependencies.add(evolution);
    if (unit.evolves?.length && previous) dependencies.add(previous);
    nodes.push(step<Services>({
      id: prepare, dependsOn: [...dependencies],
      priority: -dag.nodes.get(key)!.criticalPathTail,
      run: ctx => prepareUnit(s, unit, plan, id, ctx.signal),
    }), step<Services>({
      id: publish, dependsOn: previous ? [prepare, previous] : [prepare],
      run: ctx => publishUnit(s, unit, plan, id, ctx.signal),
    }));
    previous = publish;
    if (unit.evolves?.length) evolution = publish;
  }
  await runGraph('units', nodes, s, signal, true);
}

async function converge(s: Services, signal: AbortSignal, parity: boolean) {
  const { db } = s.writer;
  const name = parity ? 'verified' : 'oracle';
  if (accepted(db, name)) return;
  const { plan, id } = frozen(db);
  await decide(s, {
    ...charter(plan), stage: parity ? 5 : 4, name, base: required(db), stream: 'head', plan: id,
    policy: parity ? 'parity' : 'workspace', scope: ['.'], dependencies: plan.units.map(u => `unit:${u.id}`),
    effects: { disposition: 'publish', boundary: name },
  }, s.spec.verification.maxConvergenceRounds, signal);
}

async function finalize(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  if (accepted(db, 'final')) return;
  const { plan, id } = frozen(db);
  const base = required(db);
  if (base.name !== 'verified') throw new Error('Finalization requires verified integration');
  const limit = 1 + s.spec.verification.maxFinalRetries;
  const stream = 'private:final';
  const common = { ...charter(plan), stage: 5, plan: id, scope: ['.'] };
  const e2e = await decide(s, {
    ...common, name: 'final:e2e-tester', stream, role: 'e2e-tester', policy: 'parity', dependencies: ['head'],
    base, authoredPaths: plan.finalization.tests, effects: { disposition: 'retain' },
  }, limit, signal);
  const protectedPaths = await s.git.changed(base, e2e);
  const docs = await decide(s, {
    ...common, name: 'final:doc-writer', stream, role: 'doc-writer', policy: 'parity', dependencies: ['head'],
    base: e2e, authoredPaths: plan.finalization.documentation, protectedPaths, effects: { disposition: 'retain' },
  }, limit, signal);
  await decide(s, {
    ...common, name: 'final', stream: 'head', base, dependencies: [stream], policy: 'final',
    protectedPaths, deltas: [{ from: base, to: docs }], effects: { disposition: 'publish', boundary: 'final' },
  }, limit, signal);
}

export async function execute(s: Services, stop: Stop, signal: AbortSignal) {
  const stages: FlowNode<Services>[] = [
    step({ id: 'init', run: () => initialize(s) }),
    step({ id: 'plan', dependsOn: ['init'], run: ctx => plan(s, ctx.signal) }),
    step({ id: 'skeleton', dependsOn: ['plan'], run: ctx => scaffold(s, ctx.signal) }),
    step({ id: 'units', dependsOn: ['skeleton'], run: ctx => migrate(s, ctx.signal, stop) }),
    step({ id: 'oracle', dependsOn: ['units'], run: ctx => converge(s, ctx.signal, false) }),
    step({ id: 'verified', dependsOn: ['oracle'], run: ctx => converge(s, ctx.signal, true) }),
    step({ id: 'final', dependsOn: ['verified'], run: ctx => finalize(s, ctx.signal) }),
  ];
  const last = stages.findIndex(n => n.id === (stop.startsWith('unit:') ? 'units' : stop));
  if (last === -1) throw new Error(`Unknown stop boundary: ${stop}`);
  await runGraph('migration', stages.slice(0, last + 1), s, signal);
  return required(s.writer.db);
}
