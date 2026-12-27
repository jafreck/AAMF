import { forEach, Scheduler, task } from '@cadre-dev/framework/graph';
import { expect, it } from 'vitest';
import { runGraph } from '../../../src/migration/graph.ts';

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
  await expect(runGraph('cancel', nodes, services, controller.signal, true)).rejects.toThrow('operator stopped');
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
    await runGraph('fan-out', [...nodes, joined], services, AbortSignal.timeout(10_000), true);
    expect(peak).toBe(width);
    expect(complete.size).toBe(count);
    console.log(JSON.stringify({ workload: 'fan-out', count, width, peak, elapsedMs: performance.now() - start }));
  }
}, 30_000);
