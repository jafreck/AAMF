import { randomUUID } from 'node:crypto';
import type { WorktreeLease } from '../../workspace/index.js';
import type { PipelineContext } from '../runtime/context.js';

export interface RepairCandidate {
  readonly status: 'candidate';
  readonly candidateTreeOid: string;
}

export interface RepairNoEdits {
  readonly status: 'no-edits';
}

/** The same contiguous-prefix drain is used by waves and connected-component batches. */
export function orderedRepairDrain<T>(handle: (outcome: T) => void | Promise<void>) {
  const ready = new Map<number, T>();
  let next = 0;
  let chain = Promise.resolve();
  let error: unknown;
  const submit = (index: number, outcome: T): void => {
    ready.set(index, outcome);
    while (ready.has(next)) {
      const current = ready.get(next)!;
      ready.delete(next++);
      chain = chain.then(() => {
        if (error === undefined) return handle(current);
      }).catch((err) => {
        if (error === undefined) error = err;
      });
    }
  };
  return {
    submit,
    async finish(): Promise<void> {
      await chain;
      if (error !== undefined) throw error;
    },
  };
}

export async function withRepairLease<T>(
  ctx: PipelineContext,
  commit: string,
  options: { readonly leaseId: string; readonly cacheKey?: string; readonly persistProgress?: boolean },
  fn: (lease: WorktreeLease) => Promise<T>,
): Promise<T> {
  const lease = await ctx.worktreePool.acquire(commit, {
    leaseId: `${options.leaseId}-${randomUUID().slice(0, 6)}`,
    ...(options.cacheKey && ctx.languagePack.cacheSeed
      ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: options.cacheKey }
      : {}),
  });
  try {
    return await fn(lease);
  } finally {
    await lease.release();
    if (options.persistProgress) await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
  }
}

export function repairCheckLease(
  ctx: PipelineContext,
  commit: string,
  options: { readonly leaseId: string; readonly cacheKey?: string },
): { readonly get: () => Promise<WorktreeLease>; readonly getIfAcquired: () => WorktreeLease | undefined; readonly release: () => Promise<void> } {
  let lease: WorktreeLease | undefined;
  return {
    getIfAcquired: () => lease,
    async get() {
      lease ??= await ctx.worktreePool.acquire(commit, {
        leaseId: `${options.leaseId}-${randomUUID().slice(0, 6)}`,
        ...(options.cacheKey && ctx.languagePack.cacheSeed
          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: options.cacheKey }
          : {}),
      });
      return lease;
    },
    async release() {
      if (lease) await lease.release();
    },
  };
}
