/**
 * Optimistic-concurrency merge queue for integrating parallel worker outputs.
 *
 * Expensive composition, deterministic wiring, builds, tests, and audits run
 * OUTSIDE the writer lock. The `pLimit(1)` writer lock wraps ONLY the fast
 * tip check and 4-step Git CAS promotion (and exclusive narrow facade repairs).
 *
 * @module workspace/merge-queue
 */

import { basename, extname, join, posix } from 'node:path';
import pLimit from 'p-limit';
import type {
  AuthoredDelta,
  DeclarativeWiringDelta,
  GateResult,
  PromotionReceipt,
} from '../spec/contracts.js';
import type { LanguagePack } from '../languages/types.js';
import type { Logger } from '../logging/logger.js';
import {
  CasConflictError,
  type ExcludeMatcher,
  type GitWorkspaceRepo,
  type TreeDiffEntry,
  type TreeEntry,
} from './git-repo.js';
import { StaleGenerationError, type RunLedger } from './run-ledger.js';
import type { WorktreePool } from './worktree-pool.js';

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

export class LineageViolationError extends Error {
  readonly taskId: string;
  readonly predecessorTaskId: string;

  constructor(taskId: string, predecessorTaskId: string, detail: string) {
    super(`Ordered shared-file lineage violation for ${taskId} after ${predecessorTaskId}: ${detail}`);
    this.name = 'LineageViolationError';
    this.taskId = taskId;
    this.predecessorTaskId = predecessorTaskId;
  }
}

export class MaxRebaseAttemptsError extends Error {
  readonly taskId: string;
  readonly attempts: number;

  constructor(taskId: string, attempts: number) {
    super(`Task ${taskId} exceeded max rebase attempts (${attempts}) under concurrent merges`);
    this.name = 'MaxRebaseAttemptsError';
    this.taskId = taskId;
    this.attempts = attempts;
  }
}

export interface MergeQueueOptions {
  readonly gitRepo: GitWorkspaceRepo;
  readonly ledger: RunLedger;
  readonly worktreePool: WorktreePool;
  readonly languagePack?: LanguagePack;
  readonly excludeMatcher?: ExcludeMatcher;
  readonly maxRebaseAttempts?: number;
  readonly onPublished?: (receipt: PromotionReceipt) => Promise<void> | void;
  readonly logger?: Logger;
}

export interface PostWireVerifyContext {
  readonly worktreePath: string;
  readonly treeOid: string;
  readonly baseCommit: string;
  readonly authoredDelta: AuthoredDelta;
  readonly wiringPaths: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
}

export interface SharedFileRecheckContext extends PostWireVerifyContext {
  readonly sharedFilePaths: readonly string[];
  readonly predecessorTaskIds: readonly string[];
}

export interface PostWireVerifyResult {
  readonly passed: boolean;
  readonly gateResults: readonly GateResult[];
  readonly summary?: string;
}

export interface MergeCandidate {
  readonly generation: number;
  readonly planHash: string;
  readonly kind?: 'task' | 'repair';
  readonly taskId: string;
  readonly unitId: string;
  readonly baseCommit: string;
  /** Either a pre-captured authored tree OID or a worktree directory to snapshot. */
  readonly authoredTreeOid?: string;
  readonly worktreePath?: string;
  readonly ownedPaths: readonly string[];
  readonly allowUnitRootBarrel?: boolean;
  readonly dependsOn?: readonly string[];
  readonly sequentialAfter?: readonly string[];
  readonly priorWriterCommits?: Readonly<Record<string, string>>;
  readonly wiringDelta?: DeclarativeWiringDelta;
  readonly applyWiring?: (
    worktreeDir: string,
    delta: DeclarativeWiringDelta,
    authoredDelta: AuthoredDelta,
  ) => Promise<void>;
  readonly verifyPostWire: (ctx: PostWireVerifyContext) => Promise<PostWireVerifyResult>;
  readonly recheckSharedFile?: (ctx: SharedFileRecheckContext) => Promise<PostWireVerifyResult>;
  readonly prerequisiteReceipts?: readonly string[];
  readonly cacheKey?: string;
  readonly subject?: string;
}

export type MergeSubmissionResult =
  | {
      readonly status: 'merged';
      readonly commitOid: string;
      readonly treeOid: string;
      readonly receipt: PromotionReceipt;
      readonly gateResults: readonly GateResult[];
      readonly wiringPaths: readonly string[];
      readonly rebaseAttempts: number;
    }
  | {
      readonly status: 'rejected';
      readonly reason: string;
      readonly gateResults: readonly GateResult[];
      readonly rebaseAttempts: number;
    };

export interface FacadeRepairRequest {
  readonly generation: number;
  readonly planHash: string;
  readonly unitId: string;
  readonly repairId: string;
  readonly allowedFacadePaths: readonly string[];
  readonly applyRepair: (ctx: {
    readonly worktreePath: string;
    readonly tipCommit: string;
    readonly tipTreeOid: string;
    readonly env: Readonly<Record<string, string>>;
    readonly cacheDir?: string;
  }) => Promise<void>;
  /** Independent recheck callback (zero self-waiver: must pass before publish). */
  readonly recheck: (ctx: {
    readonly worktreePath: string;
    readonly treeOid: string;
    readonly tipCommit: string;
    readonly authoredDelta: AuthoredDelta;
    readonly env: Readonly<Record<string, string>>;
    readonly cacheDir?: string;
  }) => Promise<PostWireVerifyResult>;
  readonly prerequisiteReceipts?: readonly string[];
  readonly cacheKey?: string;
  readonly subject?: string;
}

export type FacadeRepairResult =
  | {
      readonly status: 'merged';
      readonly commitOid: string;
      readonly treeOid: string;
      readonly receipt: PromotionReceipt;
      readonly gateResults: readonly GateResult[];
    }
  | {
      readonly status: 'rejected';
      readonly reason: string;
      readonly gateResults: readonly GateResult[];
    };

export interface MergeQueueMetrics {
  readonly mergeQueueWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
  readonly mergedCount: number;
  readonly facadeRepairCount: number;
}

function normalizeRelPath(p: string): string {
  return posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/$/, '');
}

function matchesOwnedPath(filePath: string, ownedPattern: string): boolean {
  const file = normalizeRelPath(filePath);
  const owned = normalizeRelPath(ownedPattern);
  if (owned === '' || owned === '.') return true;
  if (file === owned) return true;
  return file.startsWith(`${owned}/`);
}

function isProtectedPath(filePath: string, pack?: LanguagePack, allowUnitRootBarrel = false): boolean {
  if (!pack) return false;
  const normalized = normalizeRelPath(filePath);
  const base = basename(normalized);
  if (pack.manifestNames.includes(base)) return true;
  const ext = extname(base);
  if (ext && pack.manifestExtensions.includes(ext)) return true;
  if (allowUnitRootBarrel) return false;
  for (const barrel of pack.unitRootBarrels) {
    const cleanBarrel = normalizeRelPath(barrel);
    if (normalized === cleanBarrel || normalized.endsWith(`/${cleanBarrel}`)) {
      return true;
    }
  }
  return false;
}

function toAuthoredDelta(diffs: readonly TreeDiffEntry[]): AuthoredDelta {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const d of diffs) {
    if (d.status === 'A') added.push(d.path);
    else if (d.status === 'D') deleted.push(d.path);
    else modified.push(d.path);
  }
  return { added, modified, deleted };
}

export class MergeQueue {
  private readonly gitRepo: GitWorkspaceRepo;
  private readonly ledger: RunLedger;
  private readonly worktreePool: WorktreePool;
  private readonly languagePack?: LanguagePack;
  private readonly excludeMatcher?: ExcludeMatcher;
  private readonly maxRebaseAttempts: number;
  private readonly onPublished?: (receipt: PromotionReceipt) => Promise<void> | void;
  private readonly logger?: Logger;
  private readonly writerLock = pLimit(1);

  private mergeQueueWaitMs = 0;
  private rebaseRetries = 0;
  private discardedCandidates = 0;
  private mergedCount = 0;
  private facadeRepairCount = 0;

  constructor(options: MergeQueueOptions) {
    this.gitRepo = options.gitRepo;
    this.ledger = options.ledger;
    this.worktreePool = options.worktreePool;
    this.languagePack = options.languagePack;
    this.excludeMatcher = options.excludeMatcher;
    this.maxRebaseAttempts = options.maxRebaseAttempts ?? 5;
    this.onPublished = options.onPublished;
    this.logger = options.logger;
  }

  getMetrics(): MergeQueueMetrics {
    return {
      mergeQueueWaitMs: this.mergeQueueWaitMs,
      rebaseRetries: this.rebaseRetries,
      discardedCandidates: this.discardedCandidates,
      mergedCount: this.mergedCount,
      facadeRepairCount: this.facadeRepairCount,
    };
  }

  /**
   * Submit a worker candidate for optimistic composition, verification
   * (outside the writer lock), and atomic CAS publication (inside the lock).
   */
  async submit(candidate: MergeCandidate): Promise<MergeSubmissionResult> {
    // Fail fast if generation is already stale before doing expensive verification.
    this.assertGenerationCurrent(candidate.generation, `submit:${candidate.taskId}`);

    // 1. Capture worker's authored delta relative to pinned baseCommit.
    const baseTreeOid = await this.gitRepo.getCommitTree(candidate.baseCommit);
    const candidateTreeOid = await this.resolveCandidateTree(candidate);
    const diffs = await this.gitRepo.diffTrees(baseTreeOid, candidateTreeOid);

    // 2. Enforce delta invariants: no symlinks, no protected manifest/barrel edits, ownedPaths containment.
    this.validateAuthoredDiffs(
      candidate.taskId,
      diffs,
      candidate.ownedPaths,
      candidate.allowUnitRootBarrel ?? false,
    );
    const authoredDelta = toAuthoredDelta(diffs);

    // 3. Enforce ordered shared-file write lineage against sequentialAfter / overlapping dependsOn.
    const { sharedFilePaths, predecessorTaskIds } = await this.verifySharedFileLineage(candidate, diffs);

    // 4. Optimistic Prepare/Verify loop (OUTSIDE writer lock) -> fast CAS Publish (INSIDE writer lock).
    for (let attempt = 1; attempt <= this.maxRebaseAttempts; attempt++) {
      this.assertGenerationCurrent(candidate.generation, `prepare:${candidate.taskId}`);

      const tipCommit = await this.gitRepo.getTipCommit();
      const tipTreeOid = await this.gitRepo.getCommitTree(tipCommit);

      // Compose authored delta onto current tip with strict preimage + mode checks.
      const composedTreeOid = await this.composeDeltaOntoTip(
        candidate.taskId,
        tipTreeOid,
        diffs,
      );

      // Materialize composed tree in a fresh verification worktree (outside writer lock).
      const lease = await this.worktreePool.acquire(tipCommit, {
        cacheSeed: this.languagePack?.cacheSeed,
        cacheKey: candidate.cacheKey,
      });

      let resultTreeOid: string;
      let wiringPaths: string[];
      let allGateResults: GateResult[] = [];

      try {
        await this.gitRepo.materializeTreeToDir(composedTreeOid, lease.path);

        // Apply deterministic wiring (declarative wiring delta + LanguagePack.syncModuleTree).
        if (candidate.wiringDelta && candidate.applyWiring) {
          await candidate.applyWiring(lease.path, candidate.wiringDelta, authoredDelta);
        }
        if (this.languagePack?.syncModuleTree) {
          const onlyFiles = [...authoredDelta.added, ...authoredDelta.modified].map((p) =>
            join(lease.path, p),
          );
          await this.languagePack.syncModuleTree(lease.path, this.logger, { onlyFiles });
        }

        resultTreeOid = await this.gitRepo.writeTreeFromDir(lease.path, this.excludeMatcher);
        const wiringDiffs = await this.gitRepo.diffTrees(composedTreeOid, resultTreeOid);
        wiringPaths = wiringDiffs.map((d) => d.path);

        const verifyCtx: PostWireVerifyContext = {
          worktreePath: lease.path,
          treeOid: resultTreeOid,
          baseCommit: tipCommit,
          authoredDelta,
          wiringPaths,
          env: lease.env,
          ...(lease.cacheDir !== undefined ? { cacheDir: lease.cacheDir } : {}),
        };

        // Direct-owner diff recheck when ordered shared-file write modified shared paths.
        if (sharedFilePaths.length > 0 && candidate.recheckSharedFile) {
          const sharedRes = await candidate.recheckSharedFile({
            ...verifyCtx,
            sharedFilePaths,
            predecessorTaskIds,
          });
          allGateResults = [...allGateResults, ...sharedRes.gateResults];
          if (!sharedRes.passed) {
            this.discardedCandidates += 1;
            return {
              status: 'rejected',
              reason: sharedRes.summary ?? `Shared-file recheck failed for ${candidate.taskId}`,
              gateResults: allGateResults,
              rebaseAttempts: attempt - 1,
            };
          }
        }

        const verifyRes = await candidate.verifyPostWire(verifyCtx);
        allGateResults = [...allGateResults, ...verifyRes.gateResults];
        if (!verifyRes.passed) {
          this.discardedCandidates += 1;
          return {
            status: 'rejected',
            reason: verifyRes.summary ?? `Post-wire verification failed for ${candidate.taskId}`,
            gateResults: allGateResults,
            rebaseAttempts: attempt - 1,
          };
        }
      } finally {
        await lease.release();
      }

      // 5. Publish INSIDE `pLimit(1)` writer lock — fast tip check + 4-step CAS only.
      const waitStart = Date.now();
      const publishOutcome = await this.writerLock(async () => {
        this.mergeQueueWaitMs += Date.now() - waitStart;

        const currentTip = await this.gitRepo.getTipCommit();
        if (currentTip !== tipCommit) {
          this.rebaseRetries += 1;
          this.discardedCandidates += 1;
          return { retry: true as const };
        }

        try {
          const isRepair = candidate.kind === 'repair';
          const promoted = await this.gitRepo.promote(this.ledger, {
            generation: candidate.generation,
            planHash: candidate.planHash,
            kind: isRepair ? 'repair' : 'task',
            ...(isRepair ? {} : { taskId: candidate.taskId }),
            unitId: candidate.unitId,
            expectedParentCommit: tipCommit,
            candidateTreeOid,
            resultTreeOid,
            prerequisiteReceipts: candidate.prerequisiteReceipts,
            authoredDelta,
            wiringPaths,
            gateEvidence: allGateResults,
            subject: candidate.subject ?? (isRepair ? `aamf: repair ${candidate.taskId}` : `aamf: task ${candidate.taskId}`),
            ...(isRepair
              ? {}
              : {
                  onProject: ({ commitOid }: { readonly commitOid: string }) => {
                    // Update task projection inside the same SQLite commit transaction.
                    // Existing row is updated in place via upsert with preserved metadata.
                    const existing = this.ledger.getTask(candidate.taskId);
                    this.ledger.upsertTask(candidate.generation, {
                      taskId: candidate.taskId,
                      unitId: candidate.unitId,
                      ownedPaths: existing?.ownedPaths ?? candidate.ownedPaths,
                      dependsOn: existing?.dependsOn ?? (candidate.dependsOn ?? []),
                      status: 'integrated',
                      integratedCommit: commitOid,
                      authoredTree: candidateTreeOid,
                      lastAttemptId: existing?.lastAttemptId,
                    });
                  },
                }),
          });
          this.mergedCount += 1;
          return { retry: false as const, promoted };
        } catch (err) {
          if (err instanceof CasConflictError) {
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

      await this.onPublished?.(publishOutcome.promoted.receipt);
      return {
        status: 'merged',
        commitOid: publishOutcome.promoted.commitOid,
        treeOid: publishOutcome.promoted.treeOid,
        receipt: publishOutcome.promoted.receipt,
        gateResults: allGateResults,
        wiringPaths,
        rebaseAttempts: attempt - 1,
      };
    }

    throw new MaxRebaseAttemptsError(candidate.taskId, this.maxRebaseAttempts);
  }

  /**
   * Exclusive narrow facade repair: acquires the writer lock on the fresh tip,
   * enforces writes strictly within `allowedFacadePaths`, requires independent
   * `recheck` to pass (zero self-waiver), and publishes via 4-step CAS.
   */
  async submitFacadeRepair(request: FacadeRepairRequest): Promise<FacadeRepairResult> {
    if (request.allowedFacadePaths.length === 0) {
      throw new OwnershipViolationError(request.repairId, [], 'allowedFacadePaths must be non-empty');
    }

    const waitStart = Date.now();
    const outcome = await this.writerLock(async () => {
      this.mergeQueueWaitMs += Date.now() - waitStart;
      this.assertGenerationCurrent(request.generation, `facade-repair:${request.repairId}`);

      const tipCommit = await this.gitRepo.getTipCommit();
      const tipTreeOid = await this.gitRepo.getCommitTree(tipCommit);

      const lease = await this.worktreePool.acquire(tipCommit, {
        cacheSeed: this.languagePack?.cacheSeed,
        cacheKey: request.cacheKey,
      });

      try {
        await request.applyRepair({
          worktreePath: lease.path,
          tipCommit,
          tipTreeOid,
          env: lease.env,
          ...(lease.cacheDir !== undefined ? { cacheDir: lease.cacheDir } : {}),
        });

        const repairedTreeOid = await this.gitRepo.writeTreeFromDir(lease.path, this.excludeMatcher);
        const diffs = await this.gitRepo.diffTrees(tipTreeOid, repairedTreeOid);

        // Enforce strict symlink prohibition and facade-path-only containment.
        const violated: string[] = [];
        for (const d of diffs) {
          if (d.newMode === '120000' || d.oldMode === '120000') {
            violated.push(`${d.path} (symlink)`);
            continue;
          }
          if (!request.allowedFacadePaths.some((allowed) => matchesOwnedPath(d.path, allowed))) {
            violated.push(d.path);
          }
        }
        if (violated.length > 0) {
          throw new OwnershipViolationError(
            request.repairId,
            violated,
            'outside declared allowedFacadePaths',
          );
        }

        const authoredDelta = toAuthoredDelta(diffs);

        // Mandatory independent recheck (zero self-waiver).
        const recheckResult = await request.recheck({
          worktreePath: lease.path,
          treeOid: repairedTreeOid,
          tipCommit,
          authoredDelta,
          env: lease.env,
          ...(lease.cacheDir !== undefined ? { cacheDir: lease.cacheDir } : {}),
        });

        if (!recheckResult.passed) {
          this.discardedCandidates += 1;
          return {
            status: 'rejected' as const,
            reason: recheckResult.summary ?? `Facade repair recheck failed for ${request.repairId}`,
            gateResults: recheckResult.gateResults,
          };
        }

        const promoted = await this.gitRepo.promote(this.ledger, {
          generation: request.generation,
          planHash: request.planHash,
          kind: 'repair',
          taskId: request.repairId,
          unitId: request.unitId,
          expectedParentCommit: tipCommit,
          candidateTreeOid: repairedTreeOid,
          resultTreeOid: repairedTreeOid,
          prerequisiteReceipts: request.prerequisiteReceipts,
          authoredDelta,
          wiringPaths: [],
          gateEvidence: recheckResult.gateResults,
          subject: request.subject ?? `aamf: facade repair ${request.repairId}`,
        });

        this.facadeRepairCount += 1;
        return {
          status: 'merged' as const,
          commitOid: promoted.commitOid,
          treeOid: promoted.treeOid,
          receipt: promoted.receipt,
          gateResults: recheckResult.gateResults,
        };
      } finally {
        await lease.release();
      }
    });

    if (outcome.status === 'merged') {
      await this.onPublished?.(outcome.receipt);
    }
    return outcome;
  }

  // ─── Internal Validation & Composition Helpers ────────────────────────────

  private assertGenerationCurrent(expectedGeneration: number, context: string): void {
    const meta = this.ledger.getRunMeta();
    if (!meta) {
      throw new Error(`RunLedger not initialized (${context})`);
    }
    if (meta.generation !== expectedGeneration) {
      throw new StaleGenerationError(expectedGeneration, meta.generation, context);
    }
  }

  private async resolveCandidateTree(candidate: MergeCandidate): Promise<string> {
    if (candidate.authoredTreeOid) return candidate.authoredTreeOid;
    if (candidate.worktreePath) {
      return this.gitRepo.writeTreeFromDir(candidate.worktreePath, this.excludeMatcher);
    }
    throw new Error(`MergeCandidate ${candidate.taskId} must supply authoredTreeOid or worktreePath`);
  }

  private validateAuthoredDiffs(
    taskId: string,
    diffs: readonly TreeDiffEntry[],
    ownedPaths: readonly string[],
    allowUnitRootBarrel = false,
  ): void {
    const symlinkPaths: string[] = [];
    const protectedViolations: string[] = [];
    const unownedViolations: string[] = [];

    for (const d of diffs) {
      if (d.newMode === '120000' || d.oldMode === '120000') {
        symlinkPaths.push(d.path);
      }
      if (isProtectedPath(d.path, this.languagePack, allowUnitRootBarrel)) {
        protectedViolations.push(d.path);
      }
      if (!ownedPaths.some((owned) => matchesOwnedPath(d.path, owned))) {
        unownedViolations.push(d.path);
      }
    }

    if (symlinkPaths.length > 0) {
      throw new OwnershipViolationError(taskId, symlinkPaths, 'symlinks are prohibited in worker deltas');
    }
    if (protectedViolations.length > 0) {
      throw new OwnershipViolationError(
        taskId,
        protectedViolations,
        'direct edits to protected manifests or root barrels are forbidden; use declarative wiring',
      );
    }
    if (unownedViolations.length > 0) {
      throw new OwnershipViolationError(taskId, unownedViolations, 'outside task ownedPaths');
    }
  }

  private async verifySharedFileLineage(
    candidate: MergeCandidate,
    diffs: readonly TreeDiffEntry[],
  ): Promise<{ readonly sharedFilePaths: string[]; readonly predecessorTaskIds: string[] }> {
    const diffPaths = diffs.map((d) => d.path);
    const sequentialIds = new Set(candidate.sequentialAfter ?? []);
    const sharedFileSet = new Set<string>();
    const predecessorIds = new Set<string>();

    // Check explicit sequentialAfter predecessors and any dependsOn predecessors
    // whose ownedPaths overlap with files touched by this candidate.
    const candidatePredecessors = new Set<string>([
      ...(candidate.sequentialAfter ?? []),
      ...(candidate.dependsOn ?? []),
    ]);

    for (const predId of candidatePredecessors) {
      const predTask = this.ledger.getTask(predId);
      const overlapping = predTask
        ? diffPaths.filter((p) => predTask.ownedPaths.some((owned) => matchesOwnedPath(p, owned)))
        : [];
      const requiresOrderedLineage = sequentialIds.has(predId) || overlapping.length > 0;
      if (!requiresOrderedLineage) continue;

      const predCommit = candidate.priorWriterCommits?.[predId] ?? predTask?.integratedCommit;
      if (!predCommit) {
        throw new LineageViolationError(
          candidate.taskId,
          predId,
          'predecessor task has no integrated commit',
        );
      }

      const descends = await this.gitRepo.isAncestor(predCommit, candidate.baseCommit);
      if (!descends) {
        throw new LineageViolationError(
          candidate.taskId,
          predId,
          `baseCommit ${candidate.baseCommit} does not descend from predecessor commit ${predCommit}`,
        );
      }

      predecessorIds.add(predId);
      for (const p of overlapping.length > 0 ? overlapping : diffPaths) {
        sharedFileSet.add(p);
      }
    }

    return {
      sharedFilePaths: [...sharedFileSet].sort(),
      predecessorTaskIds: [...predecessorIds].sort(),
    };
  }

  private async composeDeltaOntoTip(
    taskId: string,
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
            taskId,
            d.path,
            `file already exists at tip with oid=${existing.oid} mode=${existing.mode}`,
          );
        }
        nextEntries.set(d.path, { mode: d.newMode, oid: d.newOid });
      } else if (d.status === 'D') {
        if (!existing) {
          throw new PreimageConflictError(taskId, d.path, 'file already deleted at tip');
        }
        if (existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
          throw new PreimageConflictError(
            taskId,
            d.path,
            `preimage mismatch before delete: expected ${d.oldMode}:${d.oldOid}, found ${existing.mode}:${existing.oid}`,
          );
        }
        nextEntries.delete(d.path);
      } else {
        // 'M' or 'T'
        if (!existing) {
          throw new PreimageConflictError(taskId, d.path, 'file missing at tip before modify');
        }
        if (existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
          throw new PreimageConflictError(
            taskId,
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
