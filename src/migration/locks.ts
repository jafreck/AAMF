export function pathsOverlap(a: string, b: string): boolean {
  return a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(signal.reason !== undefined ? String(signal.reason) : 'Operation aborted');
  error.name = 'AbortError';
  return error;
}

interface LockWaiter {
  readonly ownerId: string;
  readonly paths: readonly string[];
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

export class FileLockManager {
  private readonly held = new Map<string, readonly string[]>();
  private readonly waiters: LockWaiter[] = [];

  tryAcquire(ownerId: string, paths: readonly string[]): boolean {
    this.assertOwnerAvailable(ownerId);
    const normalized = Object.freeze([...new Set(paths)]);
    if (!this.canAcquire(normalized)) return false;
    this.held.set(ownerId, normalized);
    return true;
  }

  acquire(ownerId: string, paths: readonly string[], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    try {
      this.assertOwnerAvailable(ownerId);
    } catch (error) {
      return Promise.reject(error);
    }
    const normalized = Object.freeze([...new Set(paths)]);
    if (this.canAcquire(normalized)) {
      this.held.set(ownerId, normalized);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(abortReason(signal!));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: LockWaiter = { ownerId, paths: normalized, resolve, reject, cleanup };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(ownerId: string): void {
    if (!this.held.delete(ownerId)) return;
    this.drainWaiters();
  }

  holdersOf(paths: readonly string[]): readonly string[] {
    if (!paths.length) return [];
    const holders: string[] = [];
    for (const [ownerId, heldPaths] of this.held) {
      if (heldPaths.some(heldPath => paths.some(target => pathsOverlap(heldPath, target)))) {
        holders.push(ownerId);
      }
    }
    return holders;
  }

  activeLocks(): ReadonlyMap<string, readonly string[]> {
    return new Map(this.held);
  }

  private assertOwnerAvailable(ownerId: string): void {
    if (this.held.has(ownerId)) {
      throw new Error(`Lock owner already holds active locks: ${ownerId}`);
    }
    if (this.waiters.some(waiter => waiter.ownerId === ownerId)) {
      throw new Error(`Lock owner is already waiting for locks: ${ownerId}`);
    }
  }

  private canAcquire(paths: readonly string[]): boolean {
    for (const heldPaths of this.held.values()) {
      if (heldPaths.some(heldPath => paths.some(target => pathsOverlap(heldPath, target)))) {
        return false;
      }
    }
    return true;
  }

  private drainWaiters(): void {
    let index = 0;
    while (index < this.waiters.length) {
      const waiter = this.waiters[index];
      if (!this.canAcquire(waiter.paths)) {
        index++;
        continue;
      }
      this.waiters.splice(index, 1);
      waiter.cleanup();
      this.held.set(waiter.ownerId, waiter.paths);
      waiter.resolve();
    }
  }
}

interface QueuedCommit {
  readonly execute: () => Promise<void>;
  readonly signal?: AbortSignal;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

export class CommitQueue {
  private active = false;
  private readonly queue: QueuedCommit[] = [];

  get pending(): number {
    return this.queue.length;
  }

  run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        reject(abortReason(signal!));
      };
      const entry: QueuedCommit = {
        signal,
        reject,
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
        },
        execute: async () => {
          try {
            resolve(await fn());
          } catch (error) {
            reject(error);
          }
        },
      };
      this.queue.push(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pump();
    });
  }

  private pump(): void {
    if (this.active) return;
    while (this.queue.length) {
      const next = this.queue.shift()!;
      next.cleanup();
      if (next.signal?.aborted) {
        next.reject(abortReason(next.signal));
        continue;
      }
      this.active = true;
      void next.execute().finally(() => {
        this.active = false;
        this.pump();
      });
      return;
    }
  }
}
