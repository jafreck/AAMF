/**
 * Public error classes and merge-queue candidate/result contracts.
 *
 * @module workspace/merge-queue-types
 */

import type { LanguagePack } from '../languages/types.js';
import type { Logger } from '../logging/logger.js';
import type {
  AuthoredDelta,
  GateResult,
  PromotionReceipt,
  ReceiptUnitMetadata,
  SafePointRecord,
} from '../spec/contracts.js';
import type { CommitOid, TreeOid, UnitId } from '../spec/ids.js';
import type { PublishedCandidate, VerifiedCandidate } from './candidate.js';
import type { ExcludeMatcher, WorkspaceGitRepo } from './git-repo.js';
import type { RunLedger } from './run-ledger.js';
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

export interface ComposedTreePreparation {
  readonly treeOid: string;
  readonly worktreePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
}

export type PublicationValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryable?: boolean; readonly reason: string };

interface UnitBranchMergeCandidateBase {
  readonly opId?: string;
  readonly generation: number;
  readonly planHash: string;
  readonly kind?: 'unit-publish' | 'api-evolution';
  readonly unitId: UnitId | string;
  readonly unitVersion: number;
  readonly baseCommit: string;
  readonly ownedUnitPaths: readonly string[];
  readonly pinnedDependencyVersions: Readonly<Record<string, string>>;
  readonly getCurrentUpstreamTips: () => Promise<Readonly<Record<string, string>>>;
  readonly reverifyAfterRebase?: (ctx: UnitRebaseVerifyContext) => Promise<UnitRebaseVerifyResult>;
  readonly prepareComposedTree?: (ctx: ComposedTreePreparation) => Promise<UnitRebaseVerifyResult | undefined>;
  readonly additionalUnitRefUpdates?: readonly { readonly unitId: string; readonly version: number }[];
  readonly validateBeforePublication?: () => void | PublicationValidation | Promise<void | PublicationValidation>;
  readonly validateUnderWriterLock?: () => PublicationValidation | Promise<PublicationValidation>;
  readonly buildUnitMeta?: (ctx: {
    readonly dependencyVersions: Readonly<Record<string, string>>;
    readonly resultTreeOid: string;
  }) => ReceiptUnitMetadata;
  readonly initialGateResults?: readonly GateResult[];
  readonly allowProvisionalAuditDebt?: boolean;
  readonly recordSafeCut?: {
    readonly nextCutName: () => string;
    readonly onRecorded?: (safePoint: SafePointRecord) => void;
  };
  readonly prerequisiteReceipts?: readonly string[];
  readonly cacheKey?: string;
  readonly signal?: AbortSignal;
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
