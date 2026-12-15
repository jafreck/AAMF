/**
 * Disposable detached Git worktree pool with CoW commit-seed checkout
 * acceleration and immutable CoW build-cache seed store.
 *
 * Re-exported from `@cadre-dev/framework/workspace`.
 *
 * @module workspace/worktree-pool
 */

import type { WorktreePool } from '@cadre-dev/framework/workspace';

export type WorkspaceWorktreePool = Pick<
  WorktreePool,
  'gitDir' | 'stateDir' | 'runId' | 'runWorktreesDir' | 'acquire' | 'promoteSeed' | 'cleanupOrphans'
>;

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
