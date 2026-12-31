import { describe, expect, it } from 'vitest';
import { runBounded, traverseBounded } from '../../src/concurrency.ts';

describe('bounded concurrency helpers', () => {
  it('bounds concurrency, handles edge-case limits, and cancels sibling lanes on error or abort', async () => {
    let active = 0;
    let peak = 0;
    const completed: number[] = [];
    const gates: Array<() => void> = [];
    const runPromise = runBounded([0, 1, 2, 3, 4, 5], 2, async item => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => {
        gates.push(resolve);
      });
      completed.push(item);
      active -= 1;
    });

    while (completed.length < 6) {
      await Promise.resolve();
      const release = gates.shift();
      if (release) release();
    }
    await runPromise;
    expect(peak).toBe(2);
    expect([...completed].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);

    const emptyRan: number[] = [];
    await runBounded([], 2, async item => {
      emptyRan.push(item);
    });
    expect(emptyRan).toEqual([]);

    for (const invalidLimit of [0, -3, Number.NaN, Number.NEGATIVE_INFINITY]) {
      let maxConcurrent = 0;
      let current = 0;
      await runBounded([1, 2, 3], invalidLimit, async () => {
        current += 1;
        maxConcurrent = Math.max(maxConcurrent, current);
        await Promise.resolve();
        current -= 1;
      });
      expect(maxConcurrent).toBe(1);
    }

    let infPeak = 0;
    let infCurrent = 0;
    await runBounded([1, 2, 3], Number.POSITIVE_INFINITY, async () => {
      infCurrent += 1;
      infPeak = Math.max(infPeak, infCurrent);
      await Promise.resolve();
      infCurrent -= 1;
    });
    expect(infPeak).toBe(3);

    const preAborted = new AbortController();
    preAborted.abort(new Error('already-aborted'));
    await expect(runBounded([], 2, async () => {}, preAborted.signal)).rejects.toThrow('already-aborted');

    let siblingAborted = false;
    let releaseSibling: (() => void) | undefined;
    await expect(runBounded([1, 2, 3, 4], 2, async (item, laneSignal) => {
      if (item === 1) {
        await new Promise<void>(resolve => {
          releaseSibling = resolve;
          laneSignal.addEventListener('abort', () => {
            siblingAborted = true;
            resolve();
          }, { once: true });
        });
        return;
      }
      if (item === 2) throw new Error('stop-here');
    })).rejects.toThrow('stop-here');
    releaseSibling?.();
    expect(siblingAborted).toBe(true);
  });

  it('traverses dynamically enqueued work and propagates worker errors', async () => {
    const visitedNodes: string[] = [];
    await traverseBounded(['root'], 2, async (node, enqueue) => {
      visitedNodes.push(node);
      if (node === 'root') {
        enqueue('a');
        enqueue('b');
      } else if (node === 'a') {
        enqueue('a/leaf');
      }
    });
    expect([...visitedNodes].sort()).toEqual(['a', 'a/leaf', 'b', 'root']);

    await expect(
      traverseBounded(['root'], 2, async (node, enqueue) => {
        if (node === 'root') enqueue('fail');
        if (node === 'fail') throw new Error('traverse-boom');
      }),
    ).rejects.toThrow('traverse-boom');
  });
});
