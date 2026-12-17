/**
 * Optimistic-concurrency merge queue for integrating unit branches and
 * versioned cross-unit API evolutions.
 *
 * Expensive composition, rebase, builds, tests, and audits run strictly
 * OUTSIDE `writerLock`. The `pLimit(1)` `writerLock` wraps ONLY the fast
 * (<50ms) tip/dependency-vector check, 4-step Git CAS promotion, unit-ref
 * updates, and atomic safe-cut recording.
 *
 * @module workspace/merge-queue
 */

import { basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import pLimit from 'p-limit';
import type {
  AuthoredDelta,
  GateResult,
  PromotionReceipt,
  ReceiptUnitMetadata,
  SafePointRecord,
  UnitCertificate,
} from '../spec/contracts.js';
import { asCommitOid, asTreeOid, asUnitId, type CommitOid, type TreeOid, type UnitId } from '../spec/ids.js';
import type { LanguagePack } from '../languages/types.js';
import type { Logger } from '../logging/logger.js';
import {
  assertVerifiedCandidate,
  authoredCandidate,
  certifyCandidate,
  publishCandidate,
  type PublishedCandidate,
  type VerifiedCandidate,
} from './candidate.js';
import { authoredDeltaFromDiffs, isPathInsidePrefix, normalizeRelPath, overlayScopedDelta } from './paths.js';
export { isPathInsidePrefix, overlayScopedDelta } from './paths.js';
import {
  CasConflictError,
  type ExcludeMatcher,
  type TreeDiffEntry,
  type TreeEntry,
  type WorkspaceGitRepo,
} from './git-repo.js';
import { StaleGenerationError, type RunLedger } from './run-ledger.js';
import type { WorkspaceWorktreePool } from './worktree-pool.js';

export class OwnershipViolationError extends Error {
  readonly taskId: string;
  readonly violatedPaths: readonly string[];

  constructor(taskId: string, violatedPaths: readonly string[], reason: string) {
    super(`Ownership violation for ${taskId} (${reason}): ${violatedPaths.join(', ')}`);
    this.name = 'OwnershipViolationError';
    this.taskId = taskId;
    this.violatedPaths = violatedPaths;
  }
}

export class PreimageConflictError extends Error {
  readonly taskId: string;
  readonly conflictPath: string;

  constructor(taskId: string, conflictPath: string, detail: string) {
    super(`Preimage conflict for ${taskId} at ${conflictPath}: ${detail}`);
    this.name = 'PreimageConflictError';
    this.taskId = taskId;
    this.conflictPath = conflictPath;
  }
}

export class MaxRebaseAttemptsError extends Error {
  readonly taskId: string;
  readonly attempts: number;

  constructor(taskId: string, attempts: number) {
    super(`Unit ${taskId} exceeded max rebase attempts (${attempts}) under concurrent merges`);
    this.name = 'MaxRebaseAttemptsError';
    this.taskId = taskId;
    this.attempts = attempts;
  }
}

export interface UnitLocalTip {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly forkCommit: string;
  readonly forkTreeOid: string;
  readonly epoch: number;
}

export class StaleUnitEpochError extends Error {
  readonly taskId: string;
  readonly expectedEpoch: number;
  readonly actualEpoch: number;
  readonly currentTip: UnitLocalTip;

  constructor(input: {
    readonly taskId: string;
    readonly expectedEpoch: number;
    readonly actualEpoch: number;
    readonly currentTip: UnitLocalTip;
  }) {
    super(
      `Stale unit epoch for ${input.taskId}: expected epoch ${input.expectedEpoch}, actual epoch ${input.actualEpoch}`,
    );
    this.name = 'StaleUnitEpochError';
    this.taskId = input.taskId;
    this.expectedEpoch = input.expectedEpoch;
    this.actualEpoch = input.actualEpoch;
    this.currentTip = input.currentTip;
  }
}

export interface MergeQueueOptions {
  readonly gitRepo: WorkspaceGitRepo;
  readonly ledger: RunLedger;
  readonly worktreePool: WorkspaceWorktreePool;
  readonly languagePack?: LanguagePack;
  readonly excludeMatcher?: ExcludeMatcher;
  readonly maxRebaseAttempts?: number;
  readonly onPublished?: (receipt: PromotionReceipt) => Promise<void> | void;
  readonly logger?: Logger;
}

export interface UnitRebaseVerifyContext {
  readonly worktreePath: string;
  readonly treeOid: string;
  readonly baseCommit: string;
  readonly authoredDelta: AuthoredDelta;
  readonly staleUpstreamUnits: readonly string[];
  readonly upstreamChangelogDiff: string;
  readonly freshDependencyVersions: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
}

export interface UnitRebaseVerifyResult {
  readonly passed: boolean;
  readonly gateResults: readonly GateResult[];
  readonly summary?: string;
  /** Optional updated tree OID if a bounded resolver adjusted call sites during rebase. */
  readonly resolvedTreeOid?: string;
}

type PublicationValidation = { readonly ok: true } | { readonly ok: false; readonly retryable?: boolean; readonly reason: string };

interface UnitBranchMergeCandidateBase {
  readonly opId?: string;
  readonly generation: number;
  readonly planHash: string;
  readonly kind?: 'unit-publish' | 'api-evolution';
  readonly unitId: UnitId | string;
  readonly unitVersion: number;
  readonly baseCommit: string;
  /** Full write ownership paths for this unit (or `[U, ...brokenDependents]` for co-evolution). */
  readonly ownedUnitPaths: readonly string[];
  /** Explicit Dependency Version Vector pinned when this unit branch was forked or last verified. */
  readonly pinnedDependencyVersions: Readonly<Record<string, string>>;
  /** Returns the current authoritative upstream unit commit OIDs for all prerequisite units. */
  readonly getCurrentUpstreamTips: () => Promise<Readonly<Record<string, string>>>;
  /**
   * Called OUTSIDE `writerLock` whenever an upstream dependency unit evolved
   * while this unit was in flight.
   */
  readonly reverifyAfterRebase?: (ctx: UnitRebaseVerifyContext) => Promise<UnitRebaseVerifyResult>;
  /** Additional unit refs to advance atomically alongside `unitId` (used by co-evolution). */
  readonly additionalUnitRefUpdates?: readonly { readonly unitId: string; readonly version: number }[];
  /** Optional asynchronous validation outside `writerLock`, after queued writers have had a turn. */
  readonly validateBeforePublication?: () => void | PublicationValidation | Promise<void | PublicationValidation>;
  /**
   * Optional fast invariant validator run inside `writerLock` right before CAS
   * (e.g., verifying active-dependent set has not grown since empirical verification).
   */
  readonly validateUnderWriterLock?: () => PublicationValidation | Promise<PublicationValidation>;
  /**
   * Optional crash-recovery metadata embedded on the Git promotion receipt so
   * `reconcile()` replays `unit-publish` / `api-evolution` faithfully.
   */
  readonly buildUnitMeta?: (ctx: {
    readonly dependencyVersions: Readonly<Record<string, string>>;
    readonly resultTreeOid: string;
  }) => ReceiptUnitMetadata;
  /** Optional initial gate results attached to the promotion receipt alongside rebase gate results. */
  readonly initialGateResults?: readonly GateResult[];
  /** Explicitly permit provisional semantic-audit debt while requiring all deterministic gates to pass. */
  readonly allowProvisionalAuditDebt?: boolean;
  /**
   * Optional atomic safe-cut hook executed inside `writerLock` right after promotion
   * so `safe/cut-N` captures the exact set of certified/provisional units present in
   * `promoted.treeOid` with zero concurrent unit-cert race.
   */
  readonly recordSafeCut?: {
    readonly nextCutName: () => string;
    readonly onRecorded?: (safePoint: SafePointRecord) => void;
  };
  readonly onProject?: (ctx: {
    readonly commitOid: string;
    readonly treeOid: string;
    readonly receipt: PromotionReceipt;
    readonly dependencyVersions: Readonly<Record<string, string>>;
  }) => void;
  readonly prerequisiteReceipts?: readonly string[];
  readonly cacheKey?: string;
  readonly subject?: string;
}

export type UnitBranchMergeCandidate = UnitBranchMergeCandidateBase & (
  | {
      readonly candidate: VerifiedCandidate;
      readonly pureTreeOid?: never;
      readonly authoredTreeOid?: never;
      readonly wiredTreeOid?: never;
    }
  | {
      readonly candidate?: never;
      readonly pureTreeOid: TreeOid;
      readonly authoredTreeOid?: never;
      readonly wiredTreeOid?: never;
    }
  | {
      readonly candidate?: never;
      readonly pureTreeOid?: never;
      readonly authoredTreeOid: string;
      readonly wiredTreeOid?: never;
    }
);

export type VerifiedUnitBranchMergeCandidate = UnitBranchMergeCandidateBase & {
  readonly candidate: VerifiedCandidate;
  readonly pureTreeOid?: never;
  readonly authoredTreeOid?: never;
  readonly wiredTreeOid?: never;
};

export type UnitBranchMergeResult =
  | {
      readonly status: 'merged';
      readonly commitOid: CommitOid;
      readonly treeOid: TreeOid;
      readonly published: PublishedCandidate;
      readonly receipt: PromotionReceipt;
      readonly gateResults: readonly GateResult[];
      readonly dependencyVersions: Readonly<Record<string, string>>;
      readonly rebasedOnUpstreamEvolution: boolean;
      readonly rebaseAttempts: number;
    }
  | {
      readonly status: 'rejected';
      readonly reason: string;
      readonly gateResults: readonly GateResult[];
      readonly rebaseAttempts: number;
    };

export interface MergeQueueMetrics {
  readonly mergeQueueWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
  readonly mergedCount: number;
}

const matchesOwnedPath = isPathInsidePrefix;

function isProtectedRootManifest(filePath: string, pack?: LanguagePack): boolean {
  if (!pack) return false;
  const normalized = normalizeRelPath(filePath);
  const base = basename(normalized);
  if (pack.manifestNames.includes(base)) return true;
  const ext = extname(base);
  return ext.length > 0 && pack.manifestExtensions.includes(ext);
}

function findStaleUpstreams(
  pinned: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): string[] {
  const expected = Object.keys(pinned).sort();
  const actual = Object.keys(current).sort();
  if (expected.length !== actual.length || expected.some((key, index) => key !== actual[index])) {
    const missing = expected.filter((key) => !Object.hasOwn(current, key));
    const extra = actual.filter((key) => !Object.hasOwn(pinned, key));
    throw new Error(`Dependency ref key set mismatch: missing [${missing.join(', ')}], unexpected [${extra.join(', ')}]`);
  }
  const stale: string[] = [];
  for (const [unitId, currentOid] of Object.entries(current)) {
    if (!currentOid || !pinned[unitId]) throw new Error(`Dependency ref disappeared: ${unitId}`);
    if (pinned[unitId] !== currentOid) {
      stale.push(unitId);
    }
  }
  return stale.sort();
}

async function readCurrentUpstreams(
  gitRepo: WorkspaceGitRepo,
  getter: () => Promise<Readonly<Record<string, string>>>,
): Promise<Readonly<Record<string, string>>> {
  const current = await getter();
  for (const [unitId, oid] of Object.entries(current)) {
    const actual = await gitRepo.getUnitTip(unitId);
    if (!actual) throw new Error(`Dependency ref disappeared: ${unitId}`);
    if (actual !== oid) throw new Error(`Dependency ref changed while reading ${unitId}: expected ${oid}, found ${actual}`);
  }
  return current;
}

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

  /**
   * Rebase the entire unit's accumulated delta (`forkTreeOid -> currentTreeOid`)
   * strictly inside `unitTargetPath` onto a fresh integration tip under the
   * serialization lock, advancing `forkCommit`, `forkTreeOid`, and `epoch`.
   * Fails closed (leaves queue state untouched) if `onRebased` throws or returns
   * edits outside `unitTargetPath` or containing symlinks.
   */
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

  /**
   * Apply a serialized unit-scoped evolution (such as Wide-Unit Step B
   * intra-unit spine evolution) onto the unit's local tip under `this.lock`.
   * Fails closed (leaving queue state untouched) on error or path violation.
   */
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

  /**
   * Compose a leaf sub-branch's delta relative to `baseTreeOid` onto the unit's
   * local tip atomically (fast CAS lock only — verification runs outside).
   * When `expectedEpoch` is provided and differs from the queue's current rebase
   * epoch, throws `StaleUnitEpochError` before mutating any state.
   * When `onBeforeAdvance` is supplied, it runs inside the serialization lock
   * before advancing the tip and may return the durable checkpoint commit OID.
   */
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

export class MergeQueue {
  private readonly gitRepo: WorkspaceGitRepo;
  private readonly ledger: RunLedger;
  private readonly worktreePool: WorkspaceWorktreePool;
  private readonly languagePack?: LanguagePack;
  private readonly maxRebaseAttempts: number;
  private readonly onPublished?: (receipt: PromotionReceipt) => Promise<void> | void;
  private readonly writerLock = pLimit(1);

  private mergeQueueWaitMs = 0;
  private rebaseRetries = 0;
  private discardedCandidates = 0;
  private mergedCount = 0;

  constructor(options: MergeQueueOptions) {
    this.gitRepo = options.gitRepo;
    this.ledger = options.ledger;
    this.worktreePool = options.worktreePool;
    this.languagePack = options.languagePack;
    this.maxRebaseAttempts = options.maxRebaseAttempts ?? 5;
    this.onPublished = options.onPublished;
  }

  getMetrics(): MergeQueueMetrics {
    return {
      mergeQueueWaitMs: this.mergeQueueWaitMs,
      rebaseRetries: this.rebaseRetries,
      discardedCandidates: this.discardedCandidates,
      mergedCount: this.mergedCount,
    };
  }

  /**
   * Publish a `VerifiedCandidate` onto `integration`, enforcing both the
   * compile-time and runtime verification boundary.
   */
  async submitVerifiedCandidate(candidate: VerifiedUnitBranchMergeCandidate): Promise<UnitBranchMergeResult> {
    assertVerifiedCandidate(candidate.candidate);
    return this.submitUnitBranch(candidate);
  }

  /**
   * Publish a unit branch (or API evolution co-evolution branch) onto
   * `integration` and authoritative unit ref(s) with ZERO TOCTOU window:
   * - Validates full write ownership within `ownedUnitPaths` (disallowing
   *   symlinks and root workspace manifests outside `ownedUnitPaths`).
   * - Checks pinned `dependencyVersions` against current upstream unit tips;
   *   if any upstream unit evolved while this unit was in flight, rebases
   *   and runs `reverifyAfterRebase` OUTSIDE `writerLock`.
   * - Enters `writerLock` ONLY for the <50ms tip + dependency-vector check,
   *   4-step Git CAS promotion, unit ref updates, and atomic safe-cut recording.
   */
  async submitUnitBranch(candidate: UnitBranchMergeCandidate): Promise<UnitBranchMergeResult> {
    const unitId = asUnitId(candidate.unitId);
    const resolvedCandidate = this.resolvePublishableCandidate(candidate);
    this.assertGenerationCurrent(candidate.generation, `unit-branch:${unitId}`);

    let workingBaseCommit = candidate.baseCommit;
    let workingAuthoredTree: string = resolvedCandidate.pureTreeOid;
    let verifiedCandidate: VerifiedCandidate = resolvedCandidate.verified;
    let verifiedDeps: Record<string, string> = { ...candidate.pinnedDependencyVersions };
    let rebasedOnUpstreamEvolution = false;
    let allGateResults: GateResult[] = [...resolvedCandidate.initialGateResults];
    const opId = candidate.opId ?? randomUUID();
    let cutName: string | undefined;
    let wipRevisionReason: string | undefined;

    for (let attempt = 1; attempt <= this.maxRebaseAttempts; attempt++) {
      this.assertGenerationCurrent(candidate.generation, `unit-branch:${unitId}:a${attempt}`);

      const baseTreeOid = await this.gitRepo.getCommitTree(workingBaseCommit);
      const diffs = await this.gitRepo.diffTrees(baseTreeOid, workingAuthoredTree);
      this.validateUnitBranchDiffs(unitId, diffs, candidate.ownedUnitPaths);
      let authoredDelta = authoredDeltaFromDiffs(diffs);

      const tipCommit = await this.gitRepo.getTipCommit();
      const tipTreeOid = await this.gitRepo.getCommitTree(tipCommit);
      const currentUpstreamTips = await readCurrentUpstreams(this.gitRepo, candidate.getCurrentUpstreamTips);
      const staleUpstreams = findStaleUpstreams(verifiedDeps, currentUpstreamTips);

      // Compose unit's owned-path delta onto current integration tip (OUTSIDE writerLock).
      let resultTreeOid = await this.composeDeltaOntoTip(unitId, tipTreeOid, diffs);

      // If any upstream unit evolved while this unit was in flight, re-verify on the
      // rebased tree OUTSIDE writerLock (passing compact upstream API changelog diff).
      if (staleUpstreams.length > 0) {
        rebasedOnUpstreamEvolution = true;
        const changelogDiff = await this.gitRepo.diffTreesPatch(baseTreeOid, tipTreeOid);
        const freshDeps: Record<string, string> = { ...verifiedDeps, ...currentUpstreamTips };

        if (candidate.reverifyAfterRebase) {
          const lease = await this.worktreePool.acquire(tipCommit, {
            cacheSeed: this.languagePack?.cacheSeed,
            cacheKey: candidate.cacheKey,
          });
          try {
            await this.gitRepo.materializeTreeToDir(resultTreeOid, lease.path);
            const verifyRes = await candidate.reverifyAfterRebase({
              worktreePath: lease.path,
              treeOid: resultTreeOid,
              baseCommit: tipCommit,
              authoredDelta,
              staleUpstreamUnits: staleUpstreams,
              upstreamChangelogDiff: changelogDiff,
              freshDependencyVersions: freshDeps,
              env: lease.env,
              ...(lease.cacheDir !== undefined ? { cacheDir: lease.cacheDir } : {}),
            });
            allGateResults = [...allGateResults, ...verifyRes.gateResults];
            if (!verifyRes.passed) {
              this.discardedCandidates += 1;
              return {
                status: 'rejected',
                reason:
                  verifyRes.summary
                  ?? `Unit "${unitId}" failed re-verification after upstream evolution (${staleUpstreams.join(', ')})`,
                gateResults: allGateResults,
                rebaseAttempts: attempt - 1,
              };
            }
            if (verifyRes.resolvedTreeOid && verifyRes.resolvedTreeOid !== resultTreeOid) {
              const resolvedDiffs = await this.gitRepo.diffTrees(tipTreeOid, verifyRes.resolvedTreeOid);
              this.validateUnitBranchDiffs(unitId, resolvedDiffs, candidate.ownedUnitPaths);
              resultTreeOid = verifyRes.resolvedTreeOid;
              authoredDelta = authoredDeltaFromDiffs(resolvedDiffs);
            }
            verifiedCandidate = certifyCandidate(
              authoredCandidate(asTreeOid(resultTreeOid), asTreeOid(tipTreeOid)),
              verifyRes.gateResults,
              { allowProvisionalAuditDebt: candidate.allowProvisionalAuditDebt === true },
            );
          } finally {
            await lease.release();
          }
        }

        workingBaseCommit = tipCommit;
        workingAuthoredTree = resultTreeOid;
        verifiedDeps = freshDeps;
      }

      if (candidate.validateBeforePublication) {
        const ready = await this.writerLock(async () => {
          if (await this.gitRepo.getTipCommit() !== tipCommit) return false;
          const liveUpstreams = await readCurrentUpstreams(this.gitRepo, candidate.getCurrentUpstreamTips);
          return findStaleUpstreams(verifiedDeps, liveUpstreams).length === 0;
        });
        if (!ready) {
          this.rebaseRetries += 1;
          this.discardedCandidates += 1;
          continue;
        }
        let check: void | PublicationValidation;
        try {
          check = await candidate.validateBeforePublication();
        } catch (error) {
          if (!(error instanceof Error) || (error.name !== 'WipDependentsChangedError' && !error.message.startsWith('wip-dependents-changed:'))) throw error;
          wipRevisionReason = error.message.startsWith('wip-dependents-changed:') ? error.message : `wip-dependents-changed:${error.message}`;
          check = { ok: false, retryable: true, reason: wipRevisionReason };
        }
        if (check && !check.ok) {
          this.discardedCandidates += 1;
          if (check.retryable) {
            this.rebaseRetries += 1;
            if (wipRevisionReason && attempt === this.maxRebaseAttempts) {
              return { status: 'rejected', reason: wipRevisionReason, gateResults: allGateResults, rebaseAttempts: attempt - 1 };
            }
            continue;
          }
          return { status: 'rejected', reason: check.reason, gateResults: allGateResults, rebaseAttempts: attempt - 1 };
        }
      }

      // Fast tip + dependency-vector check + Git CAS + SQLite projection ONLY inside writerLock.
      const waitStart = Date.now();
      const publishOutcome = await this.writerLock(async () => {
        this.mergeQueueWaitMs += Date.now() - waitStart;

        const currentTip = await this.gitRepo.getTipCommit();
        if (currentTip !== tipCommit) {
          this.rebaseRetries += 1;
          this.discardedCandidates += 1;
          return { retry: true as const };
        }
        const liveUpstreams = await readCurrentUpstreams(this.gitRepo, candidate.getCurrentUpstreamTips);
        if (findStaleUpstreams(verifiedDeps, liveUpstreams).length > 0) {
          this.rebaseRetries += 1;
          this.discardedCandidates += 1;
          return { retry: true as const };
        }
        if (candidate.validateUnderWriterLock) {
          const check = await candidate.validateUnderWriterLock();
          if (!check.ok) {
            this.discardedCandidates += 1;
            if (check.retryable) {
              this.rebaseRetries += 1;
              return { retry: true as const };
            }
            return { retry: false as const, rejectedReason: check.reason };
          }
        }

        try {
          const kind = candidate.kind ?? 'unit-publish';
          const unitMeta = candidate.buildUnitMeta?.({
            dependencyVersions: verifiedDeps,
            resultTreeOid,
          });
          if (candidate.recordSafeCut && !cutName) {
            cutName = candidate.recordSafeCut.nextCutName();
            while (this.ledger.listPromotionCuts(candidate.generation).some((cut) => cut.name === cutName)
              || this.ledger.getSafePoint(cutName)) cutName = candidate.recordSafeCut.nextCutName();
            this.ledger.reservePromotionCut(candidate.generation, opId, cutName, this.ledger.listUnits().flatMap((unit) => unit.cert ? [unit.cert] : []));
          }
          const promoted = await this.gitRepo.promote(this.ledger, {
            opId,
            generation: candidate.generation,
            planHash: candidate.planHash,
            kind,
            unitId: candidate.unitId,
            expectedParentCommit: tipCommit,
            candidateTreeOid: resolvedCandidate.pureTreeOid,
            resultTreeOid,
            prerequisiteReceipts: candidate.prerequisiteReceipts,
            authoredDelta,
            wiringPaths: [],
            gateEvidence: allGateResults,
            ...(unitMeta !== undefined ? { unitMeta } : {}),
            subject: candidate.subject ?? `aamf: ${kind} ${candidate.unitId}@v${candidate.unitVersion}`,
            onProject: candidate.onProject
              ? ({ commitOid, treeOid, receipt }) =>
                  candidate.onProject?.({
                    commitOid,
                    treeOid,
                    receipt,
                    dependencyVersions: verifiedDeps,
                  })
              : undefined,
          });

          await this.gitRepo.updateUnitRef(
            candidate.unitId,
            promoted.commitOid,
            candidate.unitVersion,
          );
          const updatedTargetCert = this.ledger.getUnit(candidate.unitId)?.cert;
          if (updatedTargetCert) {
            await this.gitRepo.recordUnitCertificate(this.ledger, {
              generation: candidate.generation,
              cert: updatedTargetCert,
            });
          }
          for (const extra of candidate.additionalUnitRefUpdates ?? []) {
            await this.gitRepo.updateUnitRef(extra.unitId, promoted.commitOid, extra.version);
            const extraCert = this.ledger.getUnit(extra.unitId)?.cert;
            if (extraCert) {
              await this.gitRepo.recordUnitCertificate(this.ledger, {
                generation: candidate.generation,
                cert: extraCert,
              });
            }
          }

          if (candidate.recordSafeCut && cutName) {
            const allCerts: UnitCertificate[] = this.ledger
              .listUnits()
              .map((u) => u.cert)
              .filter((c): c is UnitCertificate => c !== undefined);
            const sp = await this.gitRepo.recordSafePoint(this.ledger, {
              generation: candidate.generation,
              name: cutName,
              kind: 'cut',
              commitOid: promoted.commitOid,
              treeOid: promoted.treeOid,
              unitCerts: allCerts,
            });
            candidate.recordSafeCut.onRecorded?.(sp);
            this.ledger.finishPromotionCut(candidate.generation, opId);
          }

          this.mergedCount += 1;
          return { retry: false as const, promoted };
        } catch (err) {
          if (err instanceof CasConflictError) {
            this.ledger.discardPromotionCut(candidate.generation, opId);
            cutName = undefined;
            this.rebaseRetries += 1;
            this.discardedCandidates += 1;
            return { retry: true as const };
          }
          throw err;
        }
      });

      if (publishOutcome.retry) {
        continue;
      }
      if ('rejectedReason' in publishOutcome && publishOutcome.rejectedReason !== undefined) {
        return {
          status: 'rejected',
          reason: publishOutcome.rejectedReason,
          gateResults: allGateResults,
          rebaseAttempts: attempt - 1,
        };
      }

      await this.onPublished?.(publishOutcome.promoted.receipt);
      const commitOid = asCommitOid(publishOutcome.promoted.commitOid);
      const treeOid = asTreeOid(publishOutcome.promoted.treeOid);
      const published: PublishedCandidate = treeOid === verifiedCandidate.pureTreeOid
        ? publishCandidate(verifiedCandidate, commitOid)
        : publishCandidate(verifiedCandidate, commitOid, treeOid);
      return {
        status: 'merged',
        commitOid,
        treeOid,
        published,
        receipt: publishOutcome.promoted.receipt,
        gateResults: allGateResults,
        dependencyVersions: verifiedDeps,
        rebasedOnUpstreamEvolution,
        rebaseAttempts: attempt - 1,
      };
    }

    throw new MaxRebaseAttemptsError(unitId, this.maxRebaseAttempts);
  }

  private resolvePublishableCandidate(candidate: UnitBranchMergeCandidate): {
    readonly pureTreeOid: TreeOid;
    readonly initialGateResults: readonly GateResult[];
    readonly verified: VerifiedCandidate;
  } {
    if ('wiredTreeOid' in candidate && candidate.wiredTreeOid !== undefined) {
      throw new Error('Cannot publish a WiredCandidate; only a pure authored tree or VerifiedCandidate is promotable');
    }
    if (candidate.candidate !== undefined) {
      assertVerifiedCandidate(candidate.candidate);
      const verified = candidate.candidate;
      const gates = [...verified.gates, ...(candidate.initialGateResults ?? [])];
      for (const gate of gates) {
        if (gate.evidence?.['verificationTreeOid'] === verified.pureTreeOid) {
          throw new Error(
            `Cannot publish temporary wired tree ${verified.pureTreeOid} (attested as verificationTreeOid by gate "${gate.gateName}")`,
          );
        }
      }
      return { pureTreeOid: verified.pureTreeOid, initialGateResults: gates, verified };
    }
    const rawTree = candidate.pureTreeOid ?? candidate.authoredTreeOid;
    if (rawTree === undefined) {
      throw new Error(`Unit branch candidate for "${candidate.unitId}" is missing pureTreeOid / verified candidate`);
    }
    const pureTreeOid = asTreeOid(rawTree);
    const gates = [...(candidate.initialGateResults ?? [])];
    for (const gate of gates) {
      if (gate.evidence?.['verificationTreeOid'] === pureTreeOid) {
        throw new Error(
          `Cannot publish temporary wired tree ${pureTreeOid} (attested as verificationTreeOid by gate "${gate.gateName}")`,
        );
      }
    }
    const verified = certifyCandidate(authoredCandidate(pureTreeOid), gates, {
      allowProvisionalAuditDebt: candidate.allowProvisionalAuditDebt === true,
    });
    return { pureTreeOid, initialGateResults: gates, verified };
  }

  private validateUnitBranchDiffs(
    unitId: string,
    diffs: readonly TreeDiffEntry[],
    ownedUnitPaths: readonly string[],
  ): void {
    const symlinkPaths: string[] = [];
    const rootManifestViolations: string[] = [];
    const unownedViolations: string[] = [];

    for (const d of diffs) {
      if (d.newMode === '120000' || d.oldMode === '120000') {
        symlinkPaths.push(d.path);
        continue;
      }
      const inOwned = ownedUnitPaths.some((owned) => matchesOwnedPath(d.path, owned));
      if (!inOwned) {
        if (isProtectedRootManifest(d.path, this.languagePack)) {
          rootManifestViolations.push(d.path);
        } else {
          unownedViolations.push(d.path);
        }
      }
    }

    if (symlinkPaths.length > 0) {
      throw new OwnershipViolationError(unitId, symlinkPaths, 'symlinks are prohibited in unit branch deltas');
    }
    if (rootManifestViolations.length > 0) {
      throw new OwnershipViolationError(
        unitId,
        rootManifestViolations,
        'root workspace manifests outside unit.targetPath are protected',
      );
    }
    if (unownedViolations.length > 0) {
      throw new OwnershipViolationError(unitId, unownedViolations, 'outside unit owned targetPath(s)');
    }
  }

  private assertGenerationCurrent(expectedGeneration: number, context: string): void {
    const meta = this.ledger.getRunMeta();
    if (!meta) {
      throw new Error(`RunLedger not initialized (${context})`);
    }
    if (meta.generation !== expectedGeneration) {
      throw new StaleGenerationError(expectedGeneration, meta.generation, context);
    }
  }

  private async composeDeltaOntoTip(
    unitId: string,
    tipTreeOid: string,
    diffs: readonly TreeDiffEntry[],
  ): Promise<string> {
    if (diffs.length === 0) return tipTreeOid;

    const tipEntries = await this.gitRepo.readTreeEntries(tipTreeOid);
    const nextEntries = new Map<string, TreeEntry>(tipEntries);

    for (const d of diffs) {
      const existing = tipEntries.get(d.path);
      if (d.status === 'A') {
        if (existing) {
          throw new PreimageConflictError(
            unitId,
            d.path,
            `file already exists at tip with oid=${existing.oid} mode=${existing.mode}`,
          );
        }
        nextEntries.set(d.path, { mode: d.newMode, oid: d.newOid });
      } else if (d.status === 'D') {
        if (!existing) {
          throw new PreimageConflictError(unitId, d.path, 'file already deleted at tip');
        }
        if (existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
          throw new PreimageConflictError(
            unitId,
            d.path,
            `preimage mismatch before delete: expected ${d.oldMode}:${d.oldOid}, found ${existing.mode}:${existing.oid}`,
          );
        }
        nextEntries.delete(d.path);
      } else {
        if (!existing) {
          throw new PreimageConflictError(unitId, d.path, 'file missing at tip before modify');
        }
        if (existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
          throw new PreimageConflictError(
            unitId,
            d.path,
            `preimage mismatch before modify: expected ${d.oldMode}:${d.oldOid}, found ${existing.mode}:${existing.oid}`,
          );
        }
        nextEntries.set(d.path, { mode: d.newMode, oid: d.newOid });
      }
    }

    return this.gitRepo.buildTreeFromEntries(nextEntries);
  }
}
