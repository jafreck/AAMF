import { setImmediate } from 'node:timers/promises';
import { fanOut, PriorityWorkerPool, step } from '@cadre-dev/framework/flow';
import { expect, it } from 'vitest';
import { runGraph } from '../../src/migration/graph.ts';

function context(capacity: number) {
  return { pool: new PriorityWorkerPool(capacity), spec: { agents: { concurrency: capacity } } };
}
type Context = ReturnType<typeof context>;

it('a nested join consumes only the remaining manifest without holding a parent worker', async () => {
  const services = context(1);
  const accepted = new Map([['a', 'prior']]);
  const jobs = ['a', 'b', 'c'];
  const dispatched: string[] = [];
  const signal = AbortSignal.timeout(5000);
  const parent = step<Context>({
    id: 'prepare',
    run: async ({ signal }) => runGraph('children', [
      fanOut<Context, string, string>({
        id: 'leaves',
        expand: () => jobs.filter(key => !accepted.has(key)).map(key => ({ key, payload: key })),
        run: (ctx, job) => services.pool.run(0, () => {
          dispatched.push(job.key);
          return job.payload.toUpperCase();
        }, ctx.signal),
      }),
      step<Context>({
        id: 'integrate', dependsOn: ['leaves'],
        run(ctx) {
          const results = ctx.getStepOutput<Record<string, string>>('leaves');
          if (!results) throw new Error('Missing fan-out results');
          for (const [id, value] of Object.entries(results)) accepted.set(id, value);
        },
      }),
    ], services, signal, true),
  });
  await runGraph('units', [parent], services, signal, true);
  await runGraph('units', [parent], services, signal, true);
  expect(dispatched).toEqual(['b', 'c']);
  expect([...accepted]).toEqual([['a', 'prior'], ['b', 'B'], ['c', 'C']]);
});

it('drains concurrent leaves on cancellation before returning and never runs the join', async () => {
  const services = context(2);
  const controller = new AbortController();
  const drained = new Set<string>();
  const began = new Set<string>();
  const nodes = ['a', 'b', 'c'].map(id => step<Context>({
    id,
    run: ctx => services.pool.run(0, async () => {
      const stop = Promise.withResolvers<void>();
      ctx.signal.addEventListener('abort', () => stop.resolve(), { once: true });
      began.add(id);
      if (began.size === 2) controller.abort(new Error('operator stopped'));
      await stop.promise;
      drained.add(id);
    }, ctx.signal),
  }));
  let joined = false;
  nodes.push(step<Context>({
    id: 'join', dependsOn: nodes.map(node => node.id), run: () => { joined = true; },
  }));
  await expect(runGraph('cancel', nodes, services, controller.signal, true)).rejects.toThrow('operator stopped');
  expect([...drained].sort()).toEqual(['a', 'b']);
  expect(joined).toBe(false);
  expect(services.pool.activeCount).toBe(0);
  expect(services.pool.pendingCount).toBe(0);
  await expect(services.pool.run(0, async () => 'reused', AbortSignal.timeout(2000))).resolves.toBe('reused');
});

it.each([1, 4])('bounds high fan-out, joins every sibling and drains at width %i', async width => {
  const pool = new PriorityWorkerPool(width);
  const services = { pool, spec: { agents: { concurrency: width } } };
  for (const count of [32, 320]) {
    const start = performance.now();
    let active = 0, peak = 0;
    const complete = new Set<string>();
    const nodes = Array.from({ length: count }, (_, index) => step<typeof services>({
      id: `task-${index}`, run: async () => {
        peak = Math.max(peak, ++active);
        await setImmediate();
        active--;
        complete.add(`task-${index}`);
      },
    }));
    const joined = step<typeof services>({
      id: 'join', dependsOn: nodes.map(node => node.id), run: () => {
        expect(complete.size).toBe(count);
        expect(active).toBe(0);
      },
    });
    await runGraph('fan-out', [...nodes, joined], services, AbortSignal.timeout(10_000), true);
    expect(peak).toBe(width);
    expect(complete.size).toBe(count);
    console.log(JSON.stringify({ workload: 'fan-out', count, width, peak, elapsedMs: performance.now() - start }));
  }
}, 30_000);
