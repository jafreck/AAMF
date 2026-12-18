/**
 * Disposable detached Git worktree pool with CoW commit-seed checkout
 * acceleration and immutable CoW build-cache seed store.
 *
 * Re-exported from `@cadre-dev/framework/workspace`.
 *
 * @module workspace/worktree-pool
 */

import type { AcquireWorktreeOptions, WorktreeLease, WorktreePool } from '@cadre-dev/framework/workspace';
import type { WorkspaceGitRepo } from './git-repo.js';

export type WorkspaceWorktreePool = Pick<
  WorktreePool,
  'gitDir' | 'stateDir' | 'runId' | 'runWorktreesDir' | 'acquire' | 'promoteSeed' | 'cleanupOrphans'
>;

/** Acquire a disposable lease whose filesystem is materialized to the requested tree. */
export async function acquireWorktreeAtTree(
  pool: Pick<WorkspaceWorktreePool, 'acquire'>,
  git: Pick<WorkspaceGitRepo, 'materializeTreeToDir'>,
  input: {
    readonly baseCommit: string;
    readonly baseTreeOid: string;
    readonly treeOid: string;
    readonly options?: AcquireWorktreeOptions;
    readonly signal?: AbortSignal;
  },
): Promise<WorktreeLease> {
  input.signal?.throwIfAborted();
  const lease = await pool.acquire(input.baseCommit, input.options);
  try {
    input.signal?.throwIfAborted();
    await git.materializeTreeToDir(input.treeOid, lease.path, input.baseTreeOid);
    input.signal?.throwIfAborted();
    return lease;
  } catch (error) {
    try {
      await lease.release();
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], `Failed to prepare and release worktree ${lease.leaseId}`);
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
