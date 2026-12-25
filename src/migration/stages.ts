import { step, type FlowNode } from '@cadre-dev/framework/flow';
import type { Stop } from '../contracts.ts';
import { accepted, frozen, required } from '../state/identity.ts';
import { snapshot } from '../state/schema.ts';
import { converge, finalize } from './convergence.ts';
import { runGraph } from './graph.ts';
import type { Services } from './operations.ts';
import { initialize, plan, scaffold } from './planning.ts';
import { migrate } from './units.ts';

export type { Stop } from '../contracts.ts';

export async function execute(s: Services, stop: Stop, signal: AbortSignal) {
  signal.throwIfAborted();
  const unit = stop.startsWith('unit:') ? stop.slice(5) : undefined;
  const stages = [
    ['init', 0, () => initialize(s)],
    ['plan', 1, (abort: AbortSignal) => plan(s, abort)],
    ['skeleton', 2, (abort: AbortSignal) => scaffold(s, abort)],
    ['units', 3, (abort: AbortSignal) => migrate(s, abort, stop)],
    ['oracle', 4, (abort: AbortSignal) => converge(s, abort, false)],
    ['verified', 5, (abort: AbortSignal) => converge(s, abort, true)],
    ['final', 5, (abort: AbortSignal) => finalize(s, abort)],
  ] as const;
  const last = stages.findIndex(([id]) => id === (unit ? 'units' : stop));
  if (last === -1) throw new Error(`Unknown stop boundary: ${stop}`);
  const { db } = s.writer;
  const remaining = snapshot(db, db => {
    const nodes: FlowNode<Services>[] = [];
    for (const [id, stage, run] of stages.slice(0, last + 1)) {
      let done: boolean;
      if (id === 'units') {
        const units = accepted(db, 'skeleton') && frozen(db).plan.units;
        if (units && unit && !units.some(u => u.id === unit)) throw new Error(`Unknown stop unit ${unit}`);
        done = !!units && units.every(u => (unit && unit !== u.id) || accepted(db, `publish:${u.id}`));
      } else {
        done = !!accepted(db, id);
      }
      if (done) {
        if (nodes.length) throw new Error(`Inconsistent migration: ${id} precedes missing ${nodes[0].id}`);
        continue;
      }
      const previous = nodes.at(-1);
      nodes.push(step<Services>({
        id, dependsOn: previous ? [previous.id] : [], run: ctx => {
          s.onPhase?.('executing', stage);
          return run(ctx.signal);
        },
      }));
    }
    return nodes;
  });
  await runGraph('migration', remaining, s, signal);
  const currentUnits = unit && accepted(db, 'skeleton') ? frozen(db).plan.units : undefined;
  if (unit && currentUnits && !currentUnits.some(u => u.id === unit)) {
    const head = required(db);
    if (!head.name.startsWith('publish:')) throw new Error(`Requested boundary not reached: ${stop}`);
    return head;
  }
  const expected = unit ? `publish:${unit}` : stop;
  if (!accepted(db, expected)) throw new Error(`Requested boundary not reached: ${stop}`);
  const head = required(db);
  if (head.name !== expected) {
    throw new Error(`Requested boundary ${stop} is behind the current head ${head.name}; rewind to request it`);
  }
  return head;
}
