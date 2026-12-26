import { step, type FlowNode } from '@cadre-dev/framework/flow';
import type { Stop } from '../contracts.ts';
import { activePlan, hasCheckpoint, latestCheckpoint, type CheckpointRecord } from '../state/checkpoints.ts';
import { snapshot } from '../state/schema.ts';
import { runGraph } from './graph.ts';
import { initialize, plan, scaffold } from './planning.ts';
import type { Services } from './services.ts';
import { migrateUnits } from './unit-runner.ts';
import { finalize, verifyParity, verifyWorkspace } from './workspace.ts';

export type { Stop } from '../contracts.ts';

export async function execute(s: Services, stop: Stop, signal: AbortSignal): Promise<CheckpointRecord> {
  signal.throwIfAborted();
  const unit = stop.startsWith('unit:') ? stop.slice(5) : undefined;
  const stages = [
    ['init', () => initialize(s)],
    ['plan', (abort: AbortSignal) => plan(s, abort)],
    ['skeleton', (abort: AbortSignal) => scaffold(s, abort)],
    ['units', (abort: AbortSignal) => migrateUnits(s, stop, abort)],
    ['oracle', (abort: AbortSignal) => verifyWorkspace(s, abort)],
    ['verified', (abort: AbortSignal) => verifyParity(s, abort)],
    ['final', (abort: AbortSignal) => finalize(s, abort)],
  ] as const;
  const last = stages.findIndex(([id]) => id === (unit ? 'units' : stop));
  if (last === -1) throw new Error(`Unknown stop boundary: ${stop}`);

  const { db } = s.writer;
  const gen = s.writer.generation;
  const remaining = snapshot(db, tx => {
    const nodes: FlowNode<Services>[] = [];
    for (const [id, run] of stages.slice(0, last + 1)) {
      let done: boolean;
      if (id === 'units') {
        const current = hasCheckpoint(tx, 'skeleton', gen) ? activePlan(tx, gen)?.plan.units : undefined;
        if (current && unit && !current.some(u => u.id === unit)) {
          throw new Error(`Unknown stop unit ${unit}`);
        }
        done = !!current && current.every(u => (unit && unit !== u.id) || hasCheckpoint(tx, `unit:${u.id}`, gen));
      } else {
        done = hasCheckpoint(tx, id, gen);
      }
      if (done) {
        if (nodes.length) throw new Error(`Inconsistent migration: ${id} precedes missing ${nodes[0].id}`);
        continue;
      }
      const previous = nodes.at(-1);
      nodes.push(step<Services>({
        id,
        dependsOn: previous ? [previous.id] : [],
        run: ctx => {
          s.onStage?.(id);
          return run(ctx.signal);
        },
      }));
    }
    return nodes;
  });

  await runGraph('migration', remaining, s, signal);

  const currentUnits = unit && hasCheckpoint(db, 'skeleton', gen) ? activePlan(db, gen)?.plan.units : undefined;
  if (unit && currentUnits && !currentUnits.some(u => u.id === unit)) {
    const head = latestCheckpoint(db, gen);
    if (!head || !head.name.startsWith('unit:')) {
      throw new Error(`Requested boundary not reached: ${stop}`);
    }
    return head;
  }

  const expected = unit ? `unit:${unit}` : stop;
  if (!hasCheckpoint(db, expected, gen)) {
    throw new Error(`Requested boundary not reached: ${stop}`);
  }
  const head = latestCheckpoint(db, gen);
  if (!head) throw new Error('Missing migration head checkpoint');
  if (head.name !== expected) {
    throw new Error(`Requested boundary ${stop} is behind the current head ${head.name}; rewind to request it`);
  }
  return head;
}
