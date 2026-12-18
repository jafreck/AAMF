import { describe, it, expect } from 'vitest';
import { computeStage3SchedulePriorities, type WorkPriorityKey } from '../../../src/analysis/migration-scheduling.js';
import { createStage3WorkerPool, runReadyUnits, runUnitTaskDag } from '../../../src/pipeline/stages/stage3/ready-units.js';
import { makePlan, makeTask } from '../../helpers/migration-scheduling.js';
import { awaitSignal } from '../../helpers/test-signals.js';

describe('pipeline/stage3 ready units', () => {
  it('runs independent ready units concurrently', async () => {
    const plan = makePlan(
      [
        { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['a.c'], dependsOn: [] },
        { id: 'u2', name: 'Unit 2', targetPath: 'crates/u2', sourceFiles: ['b.c'], dependsOn: [] },
        { id: 'u3', name: 'Unit 3', targetPath: 'crates/u3', sourceFiles: ['c.c'], dependsOn: ['u1', 'u2'] },
      ],
      [
        makeTask({ id: 't1', unitId: 'u1' }),
        makeTask({ id: 't2', unitId: 'u2' }),
        makeTask({ id: 't3', unitId: 'u3', dependsOn: ['t1', 't2'] }),
      ],
    );

    let activeRoots = 0;
    let maxConcurrentRoots = 0;
    let releasePair!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      releasePair = resolve;
    });
    const order: string[] = [];

    const outputs = await runReadyUnits(
      plan,
      async (unit) => {
        if (unit.id === 'u1' || unit.id === 'u2') {
          activeRoots += 1;
          maxConcurrentRoots = Math.max(maxConcurrentRoots, activeRoots);
          if (activeRoots === 2) releasePair();
          await awaitSignal(bothEntered, 'both independent root units to enter');
          activeRoots -= 1;
        }
        order.push(unit.id);
        return `certified:${unit.id}`;
      },
      { concurrency: 2, schedulePriorities: computeStage3SchedulePriorities(plan) },
    );

    expect(maxConcurrentRoots).toBe(2);
    expect(order[2]).toBe('u3');
    expect(outputs.get('u3')).toBe('certified:u3');
  });

  it('delegates weighted ready admission to Cadre and skips completed units without blocking their dependents', async () => {
    const plan = makePlan(
      [
        { id: 'already-done', name: 'Done', targetPath: 'crates/done', sourceFiles: [], dependsOn: [] },
        { id: 'low', name: 'Low', targetPath: 'crates/low', sourceFiles: [], dependsOn: [] },
        { id: 'root', name: 'Root', targetPath: 'crates/root', sourceFiles: [], dependsOn: [] },
        { id: 'newly-ready', name: 'New', targetPath: 'crates/new', sourceFiles: [], dependsOn: ['root', 'already-done'] },
        { id: 'sink', name: 'Sink', targetPath: 'crates/sink', sourceFiles: [], dependsOn: ['newly-ready'] },
      ],
      [
        makeTask({ id: 'low', unitId: 'low', estimatedLines: 100 }),
        makeTask({ id: 'root', unitId: 'root', estimatedLines: 100 }),
        makeTask({ id: 'new', unitId: 'newly-ready', estimatedLines: 4000 }),
        makeTask({ id: 'sink', unitId: 'sink', estimatedLines: 4000 }),
      ],
    );
    const order: string[] = [];
    const results = await runReadyUnits(plan, async (unit) => {
      order.push(unit.id);
      return unit.id;
    }, { concurrency: 1, preCompletedUnitIds: new Set(['already-done']), schedulePriorities: computeStage3SchedulePriorities(plan) });
    expect(order).toEqual(['root', 'newly-ready', 'sink', 'low']);
    expect([...results.keys()]).toEqual(order);
  });

  it('preserves domain failure and cancellation behavior when Cadre stops a unit DAG', async () => {
    const plan = makePlan(
      [
        { id: 'root', name: 'Root', targetPath: 'crates/root', sourceFiles: [], dependsOn: [] },
        { id: 'child', name: 'Child', targetPath: 'crates/child', sourceFiles: [], dependsOn: ['root'] },
      ],
      [],
    );
    const failed = new Error('migration unit failed');
    const options = { concurrency: 1, schedulePriorities: computeStage3SchedulePriorities(plan) };
    await expect(runReadyUnits(plan, async () => { throw failed; }, options)).rejects.toBe(failed);

    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const running = runReadyUnits(plan, async () => {
      entered.resolve();
      await release.promise;
      return 'late';
    }, { ...options, signal: controller.signal });
    try {
      await awaitSignal(entered.promise, 'the running unit before abort');
      controller.abort();
    } finally {
      release.resolve();
    }
    await expect(running).rejects.toThrow('Stage 3 ready-unit flow aborted');
  });

  it('cancels nested worker admissions when a sibling unit fails', async () => {
    const units = ['waiting', 'failing'].map(id => ({ id, name: id, targetPath: `crates/${id}`, sourceFiles: [], dependsOn: [] }));
    const plan = makePlan(units, []);
    const schedulePriorities = computeStage3SchedulePriorities(plan);
    const pool = createStage3WorkerPool(1);
    const priority = schedulePriorities.getUnitGatePriority('waiting');
    const held = await pool.acquire(priority);
    const queued = Promise.withResolvers<void>();
    const failure = new Error('sibling failed');
    let ran = false;
    const run = runReadyUnits(plan, async (unit, signal) => {
      if (unit.id === 'waiting') {
        const work = pool.run(priority, async () => { ran = true; }, signal);
        queued.resolve();
        return work;
      }
      await queued.promise;
      throw failure;
    }, { concurrency: 2, schedulePriorities });
    try {
      await expect(awaitSignal(run, 'nested admission eviction')).rejects.toBe(failure);
      expect(pool.pendingCount).toBe(0);
    } finally {
      held.release();
    }
    expect(ran).toBe(false);
  });

  it.each(['fresh', 'resumed'])('admits each remaining wide phase ahead of a lower-priority waiter at capacity one (%s)', async mode => {
    const unit = { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: [], dependsOn: ['upstream'] };
    const upstream = { id: 'upstream', name: 'Upstream', targetPath: 'crates/upstream', sourceFiles: [], dependsOn: [] };
    const external = makeTask({ id: 'upstream-task', unitId: upstream.id });
    const saved = makeTask({ id: 'saved-leaf', unitId: unit.id });
    const first = makeTask({ id: 'leaf/a', unitId: unit.id, dependsOn: [saved.id, external.id] });
    const next = makeTask({ id: 'leaf%2Fa', unitId: unit.id, dependsOn: [first.id] });
    const plan = makePlan([upstream, unit], [external, saved, first, next]);
    const priorities = computeStage3SchedulePriorities(plan);
    const workerPool = createStage3WorkerPool(1);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];

    const record = async (phase: string) => {
      order.push(phase);
      if (order.length === 1) {
        entered.resolve();
        await release.promise;
      }
    };
    const work = runUnitTaskDag(priorities.unitsById.get(unit.id)!.orderedTasks, task => record(task.id), {
      unitId: unit.id,
      completed: new Set(mode === 'fresh' ? [] : [saved.id]),
      admission: {
        workerPool,
        schedulePriorities: priorities,
        spine: mode === 'fresh' ? () => record('spine') : undefined,
        integrate: () => record('integrate'),
      },
    });

    let queued: Promise<void> | undefined;
    try {
      await awaitSignal(Promise.race([entered.promise, work]), 'first remaining phase to hold the worker');
      queued = workerPool.run(priorities.getUnitGatePriority(unit.id), async () => { order.push('direct-gate'); });
      expect(workerPool.pendingCount).toBe(1);
    } finally {
      release.resolve();
      await Promise.all([work, queued]);
    }

    expect(order).toEqual([...(mode === 'fresh' ? ['spine', saved.id] : []), first.id, next.id, 'integrate', 'direct-gate']);
    expect(workerPool.activeCount).toBe(0);
    expect(workerPool.pendingCount).toBe(0);
  });

  it('admits only integration when the spine and all leaves are complete', async () => {
    const unit = { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: [], dependsOn: [] };
    const task = makeTask({ id: 'done', unitId: unit.id });
    const plan = makePlan([unit], [task]);
    const workerPool = createStage3WorkerPool(1);
    const ran: string[] = [];
    await runUnitTaskDag([task], async leaf => { ran.push(leaf.id); }, {
      unitId: unit.id,
      completed: new Set([task.id]),
      admission: {
        workerPool, schedulePriorities: computeStage3SchedulePriorities(plan),
        integrate: async () => {
          expect(workerPool.activeCount).toBe(1);
          ran.push('integrate');
        },
      },
    });
    expect(ran).toEqual(['integrate']);
    expect(workerPool.activeCount).toBe(0);
  });

  it('PriorityWorkerPool dispatches highest-priority waiters ahead of FIFO, enforces capacity, tie-breaks deterministically, and evicts aborted waiters immediately', async () => {
    const pool = createStage3WorkerPool(1);
    const makeKey = (
      workId: string,
      criticalPathTail: number,
      remainingSerialSteps = 1,
      downstreamTransitiveWork = 0,
      selfWeight = 400,
    ): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps,
      downstreamTransitiveWork,
      selfWeight,
      workId,
    });

    let releaseBlocker!: () => void;
    const blockerDone = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const order: string[] = [];
    let maxActive = 0;

    const track = (label: string, key: WorkPriorityKey, signal?: AbortSignal) =>
      pool.run(
        key,
        async () => {
          maxActive = Math.max(maxActive, pool.activeCount);
          order.push(label);
          return label;
        },
        signal,
      );

    // Occupy the single slot
    const pBlocker = pool.run(makeKey('blocker', 100), async () => {
      maxActive = Math.max(maxActive, pool.activeCount);
      await blockerDone;
      order.push('blocker');
    });

    // Queue items in intentionally non-priority (FIFO-unfavorable) order
    const abortController = new AbortController();
    const pLow = track('low', makeKey('low', 500));
    const pAborted = track('aborted', makeKey('aborted', 9999), abortController.signal);
    const pTieB = track('tie-b', makeKey('tie-b', 2000, 3, 2, 500));
    const pTieA = track('tie-a', makeKey('tie-a', 2000, 3, 2, 500));
    const pHigh = track('high', makeKey('high', 5000, 5, 4, 600));

    expect(pool.activeCount).toBe(1);
    expect(pool.pendingCount).toBe(5);

    // Abort queued high-priority waiter -> must reject immediately and drop pendingCount without consuming a slot
    abortController.abort(new Error('cancelled while queued'));
    await expect(pAborted).rejects.toThrow('cancelled while queued');
    expect(pool.pendingCount).toBe(4);
    expect(pool.activeCount).toBe(1);

    // Pre-aborted signal rejects immediately before enqueueing
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(track('never', makeKey('never', 10_000), preAborted.signal)).rejects.toThrow(/aborted/i);
    expect(pool.pendingCount).toBe(4);

    // Release blocker and verify strict priority dispatch + deterministic workId ASC tie-break
    releaseBlocker();
    await Promise.all([pBlocker, pLow, pTieB, pTieA, pHigh]);

    expect(maxActive).toBe(1);
    expect(pool.activeCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
    expect(order).toEqual(['blocker', 'high', 'tie-a', 'tie-b', 'low']);
  });

  it('PriorityWorkerPool releases slot on throwing fn and prevents microtask abort race after slot handoff', async () => {
    const makeKey = (workId: string, criticalPathTail: number): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps: 1,
      downstreamTransitiveWork: 0,
      selfWeight: 400,
      workId,
    });

    // 1. Exception safety: throwing fn releases the slot and dispatches highest-priority waiter next
    const errPool = createStage3WorkerPool(1);
    let triggerFail!: () => void;
    const failGate = new Promise<void>((r) => {
      triggerFail = r;
    });
    const execOrder: string[] = [];

    const pFail = errPool.run(makeKey('failing', 100), async () => {
      await failGate;
      throw new Error('worker boom');
    });
    const pLow = errPool.run(makeKey('low', 200), async () => {
      execOrder.push('low');
      return 'low';
    });
    const pHigh = errPool.run(makeKey('high', 5000), async () => {
      execOrder.push('high');
      return 'high';
    });

    triggerFail();
    await expect(pFail).rejects.toThrow('worker boom');
    await expect(Promise.all([pLow, pHigh])).resolves.toEqual(['low', 'high']);
    expect(execOrder).toEqual(['high', 'low']);
    expect(errPool.activeCount).toBe(0);
    expect(errPool.pendingCount).toBe(0);

    // 2. Microtask abort race: aborting signal AFTER releaseSlot() calls grant() and BEFORE
    //    waiter's microtask executes fn() must skip fn() and release the transferred slot to the next waiter.
    const racePool = createStage3WorkerPool(1);
    const raceAbort = new AbortController();
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    let racedFnCalled = false;
    let pendingCountAtAbort = -1;

    const pBlocker = racePool.run(makeKey('blocker', 10), async () => {
      await blockerGate;
      // Schedule abort to run AFTER `finally { this.releaseSlot(); }` dequeues & grants `raced`,
      // but BEFORE `raced`'s resumption microtask enters `try { ... }`.
      queueMicrotask(() => {
        queueMicrotask(() => {
          pendingCountAtAbort = racePool.pendingCount;
          raceAbort.abort(new Error('raced after grant'));
        });
      });
    });

    const pRaced = racePool.run(
      makeKey('raced', 5000),
      async () => {
        racedFnCalled = true;
        return 'should-not-run';
      },
      raceAbort.signal,
    );
    const pFallback = racePool.run(makeKey('fallback', 100), async () => 'fallback-ran');

    expect(racePool.pendingCount).toBe(2);
    releaseBlocker();

    await pBlocker;
    await expect(pRaced).rejects.toThrow('raced after grant');
    await expect(pFallback).resolves.toBe('fallback-ran');
    expect(pendingCountAtAbort).toBe(1); // proves `raced` was already dequeued & granted before abort fired
    expect(racedFnCalled).toBe(false);
    expect(racePool.activeCount).toBe(0);
    expect(racePool.pendingCount).toBe(0);
  });

  it('PriorityWorkerPool.acquire and yieldTo retain slots with zero gap, preempt cleanly with onBeforeWait, and release safely on abort or error', async () => {
    const makeKey = (workId: string, criticalPathTail: number): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps: 1,
      downstreamTransitiveWork: 0,
      selfWeight: 400,
      workId,
    });

    const pool = createStage3WorkerPool(1);
    const events: string[] = [];

    const lease = await pool.acquire(makeKey('u1:t1', 3000));
    expect(pool.activeCount).toBe(1);

    // Queue a lower-priority waiter; yieldTo with higher continuation priority retains the slot
    // immediately without invoking onBeforeWait or waking the lower-priority waiter.
    const lowPromise = pool.run(makeKey('low', 1000), async () => {
      events.push('low');
    });
    let onBeforeWaitCalls = 0;
    await lease.yieldTo(makeKey('u1:t2', 2000), undefined, () => {
      onBeforeWaitCalls += 1;
      events.push('unexpected-before-wait');
    });
    expect(onBeforeWaitCalls).toBe(0);
    expect(events).toEqual([]);
    expect(pool.activeCount).toBe(1);
    expect(pool.pendingCount).toBe(1);

    // Queue a strictly higher-priority waiter; yieldTo invokes onBeforeWait BEFORE releasing the
    // slot, lets the high-priority waiter run, and re-acquires ahead of the lower-priority waiter.
    const highPromise = pool.run(makeKey('high', 5000), async () => {
      events.push('high');
    });
    await lease.yieldTo(makeKey('u1:t3', 1500), undefined, () => {
      onBeforeWaitCalls += 1;
      events.push('before-wait');
    });
    events.push('u1:t3-resumed');
    expect(onBeforeWaitCalls).toBe(1);
    expect(events).toEqual(['before-wait', 'high', 'u1:t3-resumed']);
    expect(pool.activeCount).toBe(1);

    // Double release is idempotent and yieldTo after release throws
    lease.release();
    lease.release();
    await expect(lease.yieldTo(makeKey('u1:t4', 1000))).rejects.toThrow(/already been released/i);
    await Promise.all([highPromise, lowPromise]);
    expect(events).toEqual(['before-wait', 'high', 'u1:t3-resumed', 'low']);
    expect(pool.activeCount).toBe(0);
    expect(pool.pendingCount).toBe(0);

    // Pre-aborted yieldTo releases the slot cleanly and dispatches queued waiter
    const lease2 = await pool.acquire(makeKey('holder', 1000));
    const waiterAfterAbort = pool.run(makeKey('after-abort', 500), async () => 'ran-after-abort');
    const abortedCtrl = new AbortController();
    abortedCtrl.abort(new Error('yield aborted'));
    await expect(lease2.yieldTo(makeKey('holder:next', 900), abortedCtrl.signal)).rejects.toThrow(
      'yield aborted',
    );
    await expect(waiterAfterAbort).resolves.toBe('ran-after-abort');
    lease2.release();
    expect(pool.activeCount).toBe(0);

    // Throwing onBeforeWait still releases the slot cleanly and dispatches queued waiter
    const lease3 = await pool.acquire(makeKey('holder3', 1000));
    const waiterAfterErr = pool.run(makeKey('high3', 5000), async () => 'ran-after-err');
    await expect(
      lease3.yieldTo(makeKey('holder3:next', 900), undefined, async () => {
        throw new Error('release lease boom');
      }),
    ).rejects.toThrow('release lease boom');
    await expect(waiterAfterErr).resolves.toBe('ran-after-err');
    lease3.release();
    expect(pool.activeCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
  });

  it('PriorityWorkerPool handles concurrent release/yieldTo without leaking slots and invokes acquire onBeforeWait only when contending', async () => {
    const makeKey = (workId: string, criticalPathTail: number): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps: 1,
      downstreamTransitiveWork: 0,
      selfWeight: 400,
      workId,
    });

    // 1. release() while yieldTo() is parked in waitForSlot does not leak activeCount and rejects yieldTo()
    {
      const pool = createStage3WorkerPool(1);
      const lease = await pool.acquire(makeKey('holder', 2000));

      let markHighStarted!: () => void;
      const highStarted = new Promise<void>((resolve) => {
        markHighStarted = resolve;
      });
      let finishHigh!: () => void;
      const highDone = new Promise<void>((resolve) => {
        finishHigh = resolve;
      });

      const highPromise = pool.run(makeKey('high', 5000), async () => {
        markHighStarted();
        await highDone;
      });
      const tailPromise = pool.run(makeKey('tail', 500), async () => 'tail-ran');

      const yieldPromise = lease.yieldTo(makeKey('holder:next', 1000));
      await highStarted;
      expect(pool.activeCount).toBe(1);
      expect(pool.pendingCount).toBe(2);

      // Release lease while yieldTo is parked in waitForSlot
      lease.release();
      expect(pool.activeCount).toBe(1);

      finishHigh();
      await expect(yieldPromise).rejects.toThrow(/already been released/i);
      await highPromise;
      await expect(tailPromise).resolves.toBe('tail-ran');
      expect(pool.activeCount).toBe(0);
      expect(pool.pendingCount).toBe(0);
    }

    // 2. Concurrent yieldTo() during onBeforeWait throws without corrupting activeCount
    {
      const pool = createStage3WorkerPool(1);
      const lease = await pool.acquire(makeKey('holder', 2000));
      const events: string[] = [];

      let markBeforeWaitEntered!: () => void;
      const beforeWaitEntered = new Promise<void>((resolve) => {
        markBeforeWaitEntered = resolve;
      });
      let finishBeforeWait!: () => void;
      const beforeWaitGate = new Promise<void>((resolve) => {
        finishBeforeWait = resolve;
      });

      const highPromise = pool.run(makeKey('high', 5000), async () => {
        events.push('high');
      });

      const firstYield = lease.yieldTo(makeKey('holder:next', 1000), undefined, async () => {
        events.push('before-wait');
        markBeforeWaitEntered();
        await beforeWaitGate;
      });

      await beforeWaitEntered;
      await expect(lease.yieldTo(makeKey('holder:concurrent', 1000))).rejects.toThrow(
        /already yielding|not holding/i,
      );
      expect(pool.activeCount).toBe(1);

      finishBeforeWait();
      await firstYield;
      await highPromise;
      expect(events).toEqual(['before-wait', 'high']);
      expect(pool.activeCount).toBe(1);

      lease.release();
      expect(pool.activeCount).toBe(0);
      expect(pool.pendingCount).toBe(0);
    }

    // 3. acquire(..., onBeforeWait) runs onBeforeWait only when waiting (not when immediately available or pre-aborted)
    {
      const pool = createStage3WorkerPool(1);
      let immediateCalls = 0;
      const lease1 = await pool.acquire(makeKey('first', 2000), undefined, () => {
        immediateCalls += 1;
      });
      expect(immediateCalls).toBe(0);
      expect(pool.activeCount).toBe(1);

      let abortedCalls = 0;
      const preAborted = new AbortController();
      preAborted.abort(new Error('pre-aborted acquire'));
      await expect(
        pool.acquire(makeKey('aborted', 1500), preAborted.signal, () => {
          abortedCalls += 1;
        }),
      ).rejects.toThrow('pre-aborted acquire');
      expect(abortedCalls).toBe(0);

      let waitedCalls = 0;
      let markWaitedHookRan!: () => void;
      const waitedHookRan = new Promise<void>((resolve) => {
        markWaitedHookRan = resolve;
      });
      const lease2Promise = pool.acquire(makeKey('second', 1000), undefined, () => {
        waitedCalls += 1;
        markWaitedHookRan();
      });

      await waitedHookRan;
      expect(waitedCalls).toBe(1);
      expect(pool.activeCount).toBe(1);

      lease1.release();
      const lease2 = await lease2Promise;
      expect(pool.activeCount).toBe(1);
      lease2.release();
      expect(pool.activeCount).toBe(0);
      expect(pool.pendingCount).toBe(0);
    }
  });
});
