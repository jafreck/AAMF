import { forEach, planDag, Scheduler, task } from '@cadre-dev/framework/graph';
import { expect, it } from 'vitest';
import { runGraph, taskSubgraphWeights, transitiveDependents } from '../../../src/migration/graph.ts';

function context(capacity: number) {
  return { scheduler: new Scheduler({ concurrency: capacity }), spec: { agents: { concurrency: capacity } } };
}
type Context = ReturnType<typeof context>;

it('a nested join consumes only the remaining manifest without holding a parent worker', async () => {
  const services = context(1);
  const accepted = new Map([['a', 'prior']]);
  const jobs = ['a', 'b', 'c'];
  const dispatched: string[] = [];
  const signal = AbortSignal.timeout(5000);
  const parent = task<Context>({
    id: 'prepare',
    slots: 0,
    run: async ({ signal }) => runGraph('children', [
      forEach<Context, string>({
        id: 'leaves',
        items: () => jobs.filter(key => !accepted.has(key)),
        build: key => task<Context>({
          id: key,
          slots: 0,
          run: ctx => services.scheduler.runSlot(() => {
            dispatched.push(key);
            return key.toUpperCase();
          }, { signal: ctx.signal }),
        }),
      }),
      task<Context>({
        id: 'integrate',
        slots: 0,
        dependsOn: ['leaves'],
        run(ctx) {
          const results = ctx.output<Record<string, string>>('leaves');
          if (!results) throw new Error('Missing fan-out results');
          for (const [id, value] of Object.entries(results)) accepted.set(id, value);
        },
      }),
    ], services, signal),
  });
  await runGraph('units', [parent], services, signal);
  await runGraph('units', [parent], services, signal);
  expect(dispatched).toEqual(['b', 'c']);
  expect([...accepted]).toEqual([['a', 'prior'], ['b', 'B'], ['c', 'C']]);
});

it('drains concurrent leaves on cancellation before returning and never runs the join', async () => {
  const services = context(2);
  const controller = new AbortController();
  const drained = new Set<string>();
  const began = new Set<string>();
  const nodes = ['a', 'b', 'c'].map(id => task<Context>({
    id,
    slots: 0,
    run: ctx => services.scheduler.runSlot(async () => {
      const stop = Promise.withResolvers<void>();
      ctx.signal.addEventListener('abort', () => stop.resolve(), { once: true });
      began.add(id);
      if (began.size === 2) controller.abort(new Error('operator stopped'));
      await stop.promise;
      drained.add(id);
    }, { signal: ctx.signal }),
  }));
  let joined = false;
  nodes.push(task<Context>({
    id: 'join', slots: 0, dependsOn: nodes.map(node => node.id), run: () => { joined = true; },
  }));
  await expect(runGraph('cancel', nodes, services, controller.signal)).rejects.toThrow('operator stopped');
  expect([...drained].sort()).toEqual(['a', 'b']);
  expect(joined).toBe(false);
  expect(services.scheduler.getLaneStats().activeSlots).toBe(0);
  expect(services.scheduler.getLaneStats().queued).toBe(0);
  await expect(services.scheduler.runSlot(async () => 'reused', { signal: AbortSignal.timeout(2000) })).resolves.toBe('reused');
});

it.each([1, 4])('bounds high fan-out, joins every sibling and drains at width %i', async width => {
  const scheduler = new Scheduler({ concurrency: width });
  const services = { scheduler, spec: { agents: { concurrency: width } } };
  for (const count of [32, 320]) {
    const start = performance.now();
    let active = 0, peak = 0;
    const complete = new Set<string>();
    const nodes = Array.from({ length: count }, (_, index) => task<typeof services>({
      id: `task-${index}`, run: async () => {
        peak = Math.max(peak, ++active);
        await new Promise<void>(resolve => globalThis.setImmediate(resolve));
        active--;
        complete.add(`task-${index}`);
      },
    }));
    const joined = task<typeof services>({
      id: 'join', dependsOn: nodes.map(node => node.id), run: () => {
        expect(complete.size).toBe(count);
        expect(active).toBe(0);
      },
    });
    await runGraph('fan-out', [...nodes, joined], services, AbortSignal.timeout(10_000));
    expect(peak).toBe(width);
    expect(complete.size).toBe(count);
    console.log(JSON.stringify({ workload: 'fan-out', count, width, peak, elapsedMs: performance.now() - start }));
  }
}, 30_000);

it('preserves cross-unit critical-path priority on the shared task lane without double-counting chains', async () => {
  const unitDag = planDag({
    nodes: [
      { id: 'alpha', dependsOn: [], weight: 15 },
      { id: 'beta', dependsOn: [], weight: 50 },
      { id: 'app', dependsOn: ['alpha'], weight: 100 },
    ],
  });
  const alphaDownstream = unitDag.nodes.get('alpha')!.criticalPathTail - unitDag.nodes.get('alpha')!.weight;
  const betaDownstream = unitDag.nodes.get('beta')!.criticalPathTail - unitDag.nodes.get('beta')!.weight;

  const alphaTasks = [
    { id: 'a1', dependsOn: [] as string[], weight: 10 },
    { id: 'a2', dependsOn: ['a1'], weight: 5 },
  ];
  const betaTasks = [{ id: 'b1', dependsOn: [] as string[], weight: 50 }];

  const alphaWeights = taskSubgraphWeights(alphaTasks, alphaDownstream);
  const betaWeights = taskSubgraphWeights(betaTasks, betaDownstream);
  expect([...alphaWeights]).toEqual([['a1', 10], ['a2', 105]]);
  expect([...betaWeights]).toEqual([['b1', 50]]);

  const weightedAlphaDag = planDag({
    nodes: alphaTasks.map(item => ({ id: item.id, dependsOn: item.dependsOn, weight: alphaWeights.get(item.id)! })),
  });
  expect(weightedAlphaDag.nodes.get('a1')!.criticalPathTail).toBe(115);
  expect(weightedAlphaDag.nodes.get('a2')!.criticalPathTail).toBe(105);

  const scheduler = new Scheduler({ concurrency: 2, lanes: { unit: 2, task: 1, work: 1 } });
  const services = { scheduler };
  const started: string[] = [];
  const hold = Promise.withResolvers<void>();
  const holderReady = Promise.withResolvers<void>();

  const blocker = scheduler.runSlot(async () => {
    holderReady.resolve();
    await hold.promise;
  }, { lane: 'task', weight: 1 });
  await holderReady.promise;

  const signal = AbortSignal.timeout(5000);
  const runBeta = runGraph('tasks:beta', betaTasks.map(item => task<typeof services>({
    id: item.id,
    lane: 'task',
    dependsOn: item.dependsOn,
    weight: betaWeights.get(item.id)!,
    run: () => { started.push(item.id); },
  })), services, signal);
  const runAlpha = runGraph('tasks:alpha', alphaTasks.map(item => task<typeof services>({
    id: item.id,
    lane: 'task',
    dependsOn: item.dependsOn,
    weight: alphaWeights.get(item.id)!,
    run: () => { started.push(item.id); },
  })), services, signal);

  await new Promise<void>(resolve => globalThis.setImmediate(resolve));
  hold.resolve();
  await Promise.all([blocker, runBeta, runAlpha]);

  expect(started).toEqual(['a1', 'a2', 'b1']);
});

it('computes transitive dependents across DAG edges', () => {
  const edges = new Map<string, readonly string[]>([
    ['alpha', []],
    ['beta', ['alpha']],
    ['gamma', ['beta']],
    ['unrelated', []],
  ]);
  expect([...transitiveDependents(edges, ['alpha'])].sort()).toEqual(['alpha', 'beta', 'gamma']);
});
