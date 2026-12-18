/**
 * Disposable detached Git worktree pool with CoW commit-seed checkout
 * acceleration and immutable CoW build-cache seed store.
 *
 * Re-exported from `@cadre-dev/framework/workspace`.
 *
 * @module workspace/worktree-pool
 */

import type { AcquireWorktreeOptions, WorktreeLease, WorktreePool } from '@cadre-dev/framework/workspace';

export type WorkspaceWorktreePool = Pick<
  WorktreePool,
  'gitDir' | 'stateDir' | 'runId' | 'runWorktreesDir' | 'acquire' | 'promoteSeed' | 'cleanupOrphans'
>;

/** Acquire a disposable lease with its index and working tree at treeOid and HEAD at baseCommit. */
export async function acquireWorktreeAtTree(
  pool: Pick<WorkspaceWorktreePool, 'acquire'>,
  input: {
    readonly baseCommit: string;
    readonly treeOid: string;
    readonly options?: Omit<AcquireWorktreeOptions, 'initialTreeOid'>;
    readonly signal?: AbortSignal;
  },
): Promise<WorktreeLease> {
  input.signal?.throwIfAborted();
  const lease = await pool.acquire(input.baseCommit, {
    ...input.options,
    initialTreeOid: input.treeOid,
  });
  try {
    input.signal?.throwIfAborted();
    return lease;
  } catch (error) {
    try {
      await lease.release();
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], `Failed to hand off and release worktree ${lease.leaseId}`);
    }
    throw error;
  }
}

export {
  CowSeedCache,
  WorktreePool,
  cloneDirCow,
  computeCacheSeedKey,
  hashLockfiles,
  makeTreeRemovable,
  sanitizeClonedSeedTree,
  type AcquireWorktreeOptions,
  type CacheKeyInput,
  type WorkspaceCacheSeedSpec,
  type WorktreeCheckoutStrategy,
  type WorktreeLease,
  type WorktreePoolOptions,
} from '@cadre-dev/framework/workspace';
