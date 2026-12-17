/**
 * Unit-local CAS merge queue for Wide-Unit Mode Step B parallel leaf sub-branches.
 *
 * @module workspace/unit-local-merge-queue
 */

import pLimit from 'p-limit';
import type { AuthoredDelta } from '../spec/contracts.js';
import { asUnitId, type UnitId } from '../spec/ids.js';
import type { TreeEntry, WorkspaceGitRepo } from './git-repo.js';
import {
  OwnershipViolationError,
  PreimageConflictError,
  StaleUnitEpochError,
  type UnitLocalTip,
} from './merge-queue-types.js';
import { authoredDeltaFromDiffs, isPathInsidePrefix, overlayScopedDelta } from './paths.js';

const matchesOwnedPath = isPathInsidePrefix;

/**
 * Lightweight unit-local CAS merge queue used by Wide-Unit Mode Step B to
 * merge independent parallel leaf sub-branches onto the unit's local tip
 * without ever contending on the global integration `MergeQueue`.
 */
export class UnitLocalMergeQueue {
  private readonly gitRepo: WorkspaceGitRepo;
  private readonly unitId: UnitId;
  private readonly unitTargetPath: string;
  private readonly lock = pLimit(1);
  private forkCommit: string;
  private forkTreeOid: string;
  private currentCommit: string;
  private currentTreeOid: string;
  private rebaseEpoch = 0;

  constructor(options: {
    readonly gitRepo: WorkspaceGitRepo;
    readonly unitId: UnitId | string;
    readonly unitTargetPath: string;
    readonly initialCommit: string;
    readonly initialTreeOid: string;
    readonly initialForkCommit?: string;
    readonly initialForkTreeOid?: string;
  }) {
    this.gitRepo = options.gitRepo;
    this.unitId = asUnitId(options.unitId);
    this.unitTargetPath = options.unitTargetPath;
    this.currentCommit = options.initialCommit;
    this.currentTreeOid = options.initialTreeOid;
    this.forkCommit = options.initialForkCommit ?? options.initialCommit;
    this.forkTreeOid = options.initialForkTreeOid ?? options.initialTreeOid;
  }

  getTip(): UnitLocalTip {
    return {
      commitOid: this.currentCommit,
      treeOid: this.currentTreeOid,
      forkCommit: this.forkCommit,
      forkTreeOid: this.forkTreeOid,
      epoch: this.rebaseEpoch,
    };
  }

  private async validateUnitTreeDiffs(
    fromTreeOid: string,
    toTreeOid: string,
    symlinkReason: string,
  ): Promise<void> {
    if (toTreeOid === fromTreeOid) return;
    const diffs = await this.gitRepo.diffTrees(fromTreeOid, toTreeOid);
    for (const d of diffs) {
      if (d.newMode === '120000' || d.oldMode === '120000') {
        throw new OwnershipViolationError(this.unitId, [d.path], symlinkReason);
      }
      if (!matchesOwnedPath(d.path, this.unitTargetPath)) {
        throw new OwnershipViolationError(
          this.unitId,
          [d.path],
          `outside unit targetPath "${this.unitTargetPath}"`,
        );
      }
    }
  }

  async rebaseOntoFreshTip(input: {
    readonly newBaseCommit: string;
    readonly newBaseTreeOid: string;
    readonly onRebased?: (ctx: {
      readonly prevForkCommit: string;
      readonly prevForkTreeOid: string;
      readonly newBaseCommit: string;
      readonly newBaseTreeOid: string;
      readonly rebasedTreeOid: string;
    }) => Promise<{ readonly treeOid?: string; readonly commitOid?: string } | void>;
  }): Promise<UnitLocalTip & { readonly changed: boolean }> {
    return this.lock(async () => {
      if (input.newBaseCommit === this.forkCommit) {
        return { ...this.getTip(), changed: false };
      }

      const rebasedTreeOid = await overlayScopedDelta(
        this.gitRepo,
        this.forkTreeOid,
        this.currentTreeOid,
        input.newBaseTreeOid,
        [this.unitTargetPath],
      );
      const hookRes = await input.onRebased?.({
        prevForkCommit: this.forkCommit,
        prevForkTreeOid: this.forkTreeOid,
        newBaseCommit: input.newBaseCommit,
        newBaseTreeOid: input.newBaseTreeOid,
        rebasedTreeOid,
      });

      const finalTreeOid = hookRes?.treeOid ?? rebasedTreeOid;
      await this.validateUnitTreeDiffs(
        rebasedTreeOid,
        finalTreeOid,
        'symlinks are prohibited in rebase hook deltas',
      );

      const finalCommitOid =
        hookRes?.commitOid
        ?? (await this.gitRepo.createLocalCheckpointCommit(
          input.newBaseCommit,
          finalTreeOid,
          `aamf: unit ${this.unitId} rebase onto ${input.newBaseCommit.slice(0, 8)}`,
        ));

      this.forkCommit = input.newBaseCommit;
      this.forkTreeOid = input.newBaseTreeOid;
      this.currentTreeOid = finalTreeOid;
      this.currentCommit = finalCommitOid;
      this.rebaseEpoch += 1;

      return { ...this.getTip(), changed: true };
    });
  }

  async applyUnitEvolution(input: {
    readonly evolve: (ctx: {
      readonly currentTreeOid: string;
      readonly forkCommit: string;
      readonly forkTreeOid: string;
    }) => Promise<{
      readonly treeOid: string;
      readonly commitOid?: string;
      readonly changelogDiff?: string;
    }>;
  }): Promise<UnitLocalTip & { readonly changelogDiff?: string }> {
    return this.lock(async () => {
      const res = await input.evolve({
        currentTreeOid: this.currentTreeOid,
        forkCommit: this.forkCommit,
        forkTreeOid: this.forkTreeOid,
      });
      await this.validateUnitTreeDiffs(
        this.currentTreeOid,
        res.treeOid,
        'symlinks are prohibited in unit evolution deltas',
      );

      const finalCommitOid =
        res.commitOid
        ?? (await this.gitRepo.createLocalCheckpointCommit(
          this.currentCommit,
          res.treeOid,
          `aamf: unit ${this.unitId} evolution`,
        ));

      this.currentTreeOid = res.treeOid;
      this.currentCommit = finalCommitOid;
      this.rebaseEpoch += 1;

      return {
        ...this.getTip(),
        ...(res.changelogDiff ? { changelogDiff: res.changelogDiff } : {}),
      };
    });
  }

  async mergeLeafDelta(input: {
    readonly taskId: string;
    readonly baseTreeOid: string;
    readonly leafTreeOid: string;
    readonly ownedPaths: readonly string[];
    readonly expectedEpoch?: number;
    readonly onBeforeAdvance?: (ctx: {
      readonly prevCommitOid: string;
      readonly nextTreeOid: string;
      readonly authoredDelta: AuthoredDelta;
    }) => Promise<string | undefined>;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly authoredDelta: AuthoredDelta }> {
    const diffs = await this.gitRepo.diffTrees(input.baseTreeOid, input.leafTreeOid);
    for (const d of diffs) {
      if (d.newMode === '120000' || d.oldMode === '120000') {
        throw new OwnershipViolationError(input.taskId, [d.path], 'symlinks are prohibited in leaf deltas');
      }
      if (!matchesOwnedPath(d.path, this.unitTargetPath)) {
        throw new OwnershipViolationError(input.taskId, [d.path], `outside unit targetPath "${this.unitTargetPath}"`);
      }
      if (input.ownedPaths.length > 0 && !input.ownedPaths.some((p) => matchesOwnedPath(d.path, p))) {
        throw new OwnershipViolationError(input.taskId, [d.path], 'outside leaf task ownedPaths');
      }
    }

    return this.lock(async () => {
      if (input.expectedEpoch !== undefined && input.expectedEpoch !== this.rebaseEpoch) {
        throw new StaleUnitEpochError({
          taskId: input.taskId,
          expectedEpoch: input.expectedEpoch,
          actualEpoch: this.rebaseEpoch,
          currentTip: this.getTip(),
        });
      }

      const tipEntries = await this.gitRepo.readTreeEntries(this.currentTreeOid);
      const nextEntries = new Map<string, TreeEntry>(tipEntries);
      for (const d of diffs) {
        const existing = tipEntries.get(d.path);
        if (d.status === 'A') {
          if (existing) {
            throw new PreimageConflictError(input.taskId, d.path, 'file already exists at unit tip');
          }
          nextEntries.set(d.path, { mode: d.newMode, oid: d.newOid });
        } else if (d.status === 'D') {
          if (!existing || existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
            throw new PreimageConflictError(input.taskId, d.path, 'preimage mismatch before delete on unit branch');
          }
          nextEntries.delete(d.path);
        } else {
          if (!existing || existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
            throw new PreimageConflictError(input.taskId, d.path, 'preimage mismatch before modify on unit branch');
          }
          nextEntries.set(d.path, { mode: d.newMode, oid: d.newOid });
        }
      }
      const nextTreeOid = await this.gitRepo.buildTreeFromEntries(nextEntries);
      const authoredDelta = authoredDeltaFromDiffs(diffs);
      const hookedCommitOid = input.onBeforeAdvance
        ? await input.onBeforeAdvance({
            prevCommitOid: this.currentCommit,
            nextTreeOid,
            authoredDelta,
          })
        : undefined;
      const nextCommitOid =
        hookedCommitOid
        ?? (await this.gitRepo.createLocalCheckpointCommit(
          this.currentCommit,
          nextTreeOid,
          `aamf: unit ${this.unitId} leaf ${input.taskId}`,
        ));
      this.currentCommit = nextCommitOid;
      this.currentTreeOid = nextTreeOid;
      return {
        commitOid: nextCommitOid,
        treeOid: nextTreeOid,
        authoredDelta,
      };
    });
  }
}
