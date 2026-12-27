import { describe, expect, it } from 'vitest';
import { pathsOverlap } from '../../../src/contracts.ts';
import { CommitQueue, FileLockManager } from '../../../src/migration/locks.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('pathsOverlap', () => {
  it('detects exact matches, ancestor/descendant prefixes, and root locks without false positives', () => {
    expect(pathsOverlap('src/a.ts', 'src/a.ts')).toBe(true);
    expect(pathsOverlap('src', 'src/a.ts')).toBe(true);
    expect(pathsOverlap('src/a.ts', 'src')).toBe(true);
    expect(pathsOverlap('.', 'src/a.ts')).toBe(true);
    expect(pathsOverlap('src/a.ts', '.')).toBe(true);
    expect(pathsOverlap('src/foo', 'src/foobar')).toBe(false);
    expect(pathsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
  });
});

describe('FileLockManager', () => {
  it('grants disjoint locks in parallel and tracks holders and activeLocks', () => {
    const locks = new FileLockManager();
    expect(locks.tryAcquire('task-1', ['src/a.ts', 'src/a.ts'])).toBe(true);
    expect(locks.tryAcquire('task-2', ['src/b.ts', 'src/sub/c.ts'])).toBe(true);
    expect(locks.holdersOf(['src/a.ts'])).toEqual(['task-1']);
    expect(locks.holdersOf(['src'])).toEqual(['task-1', 'task-2']);
    expect(locks.holdersOf(['tests/x.ts'])).toEqual([]);
    const snapshot = locks.activeLocks();
    expect(snapshot.get('task-1')).toEqual(['src/a.ts']);
    expect(snapshot.get('task-2')).toEqual(['src/b.ts', 'src/sub/c.ts']);
  });

  it('blocks overlapping files, parent/child prefixes, and root dot atomically', () => {
    const locks = new FileLockManager();
    expect(locks.tryAcquire('dir-owner', ['src/core'])).toBe(true);
    expect(locks.tryAcquire('child-owner', ['src/core/parser.ts'])).toBe(false);
    expect(locks.tryAcquire('parent-owner', ['src'])).toBe(false);
    expect(locks.tryAcquire('root-owner', ['.'])).toBe(false);
    expect(locks.tryAcquire('sibling-owner', ['src/core-extra/x.ts'])).toBe(true);
    expect(locks.tryAcquire('partial-owner', ['src/new.ts', 'src/core/a.ts'])).toBe(false);
    expect(locks.holdersOf(['src/new.ts'])).toEqual([]);

    locks.release('dir-owner');
    locks.release('sibling-owner');
    expect(locks.tryAcquire('root-owner', ['.'])).toBe(true);
    expect(locks.tryAcquire('any-owner', ['README.md'])).toBe(false);
    expect(locks.holdersOf(['README.md'])).toEqual(['root-owner']);
  });

  it('rejects duplicate active or waiting owners explicitly', async () => {
    const locks = new FileLockManager();
    expect(locks.tryAcquire('owner-1', ['src/a.ts'])).toBe(true);
    expect(() => locks.tryAcquire('owner-1', ['src/b.ts'])).toThrow(/already holds/);
    await expect(locks.acquire('owner-1', ['src/b.ts'])).rejects.toThrow(/already holds/);

    const waiting = locks.acquire('owner-2', ['src/a.ts']);
    expect(() => locks.tryAcquire('owner-2', ['src/c.ts'])).toThrow(/already waiting/);
    await expect(locks.acquire('owner-2', ['src/c.ts'])).rejects.toThrow(/already waiting/);

    locks.release('owner-1');
    await waiting;
    locks.release('owner-2');
  });

  it('wakes overlapping waiters in FIFO order while allowing non-conflicting waiters through', async () => {
    const locks = new FileLockManager();
    const order: string[] = [];

    expect(locks.tryAcquire('holder-a', ['src/a.ts'])).toBe(true);
    expect(locks.tryAcquire('holder-b', ['src/b.ts'])).toBe(true);

    const w1 = locks.acquire('w1', ['src/a.ts', 'src/b.ts']).then(() => order.push('w1'));
    const w2 = locks.acquire('w2', ['src/a.ts']).then(() => order.push('w2'));
    const w3 = locks.acquire('w3', ['src/b.ts']).then(() => order.push('w3'));

    locks.release('holder-b');
    await w3;
    expect(order).toEqual(['w3']);
    expect(locks.holdersOf(['src/b.ts'])).toEqual(['w3']);

    locks.release('w3');
    locks.release('holder-a');
    await w1;
    expect(order).toEqual(['w3', 'w1']);
    expect(locks.holdersOf(['src/a.ts'])).toEqual(['w1']);

    locks.release('w1');
    await w2;
    expect(order).toEqual(['w3', 'w1', 'w2']);
    locks.release('w2');
  });

  it('cancels waiting acquire calls via AbortSignal without blocking subsequent waiters', async () => {
    const locks = new FileLockManager();
    expect(locks.tryAcquire('holder', ['src/a.ts'])).toBe(true);

    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    await expect(locks.acquire('never', ['src/b.ts'], preAborted.signal)).rejects.toThrow('pre-aborted');
    expect(locks.holdersOf(['src/b.ts'])).toEqual([]);

    const controller = new AbortController();
    const cancelled = locks.acquire('cancelled', ['src/a.ts'], controller.signal);
    const next = locks.acquire('next', ['src/a.ts']);

    controller.abort(new Error('cancelled-wait'));
    await expect(cancelled).rejects.toThrow('cancelled-wait');

    locks.release('holder');
    await next;
    expect(locks.holdersOf(['src/a.ts'])).toEqual(['next']);
    locks.release('next');
  });
});

describe('CommitQueue', () => {
  it('serializes critical sections in FIFO order and recovers from thrown errors', async () => {
    const queue = new CommitQueue();
    const events: string[] = [];
    const firstGate = deferred();
    const secondGate = deferred();

    const p1 = queue.run(async () => {
      events.push('start-1');
      await firstGate.promise;
      events.push('end-1');
      return 1;
    });
    const p2 = queue.run(async () => {
      events.push('start-2');
      await secondGate.promise;
      events.push('fail-2');
      throw new Error('boom');
    });
    const p3 = queue.run(async () => {
      events.push('start-3');
      return 3;
    });

    await Promise.resolve();
    expect(events).toEqual(['start-1']);
    expect(queue.pending).toBe(2);

    firstGate.resolve();
    expect(await p1).toBe(1);
    await Promise.resolve();
    expect(events).toEqual(['start-1', 'end-1', 'start-2']);

    secondGate.resolve();
    await expect(p2).rejects.toThrow('boom');
    expect(await p3).toBe(3);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'fail-2', 'start-3']);
    expect(queue.pending).toBe(0);
  });

  it('cancels queued items immediately on AbortSignal without invoking them', async () => {
    const queue = new CommitQueue();
    const gate = deferred();
    let ranCancelled = false;

    const p1 = queue.run(async () => {
      await gate.promise;
      return 'first';
    });

    const controller = new AbortController();
    const p2 = queue.run(() => {
      ranCancelled = true;
      return 'second';
    }, controller.signal);

    const p3 = queue.run(() => 'third');

    controller.abort(new Error('skip-second'));
    await expect(p2).rejects.toThrow('skip-second');
    expect(ranCancelled).toBe(false);
    expect(queue.pending).toBe(1);

    gate.resolve();
    expect(await p1).toBe('first');
    expect(await p3).toBe('third');
    expect(ranCancelled).toBe(false);

    const preAborted = new AbortController();
    preAborted.abort(new Error('already-aborted'));
    await expect(queue.run(() => 'never', preAborted.signal)).rejects.toThrow('already-aborted');
  });
});
