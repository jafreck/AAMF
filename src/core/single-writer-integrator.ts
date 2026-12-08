import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import pLimit from 'p-limit';
import { TransitionSetupError } from './checked-tree-transition.js';
import type { CheckpointManager, IntegratedReceipt, OpenEpochRecoveryState, VerifiedEpochAnchor } from './checkpoint.js';
import {
  analyzeReceiptDrift,
  assertHistoricalPartition,
  authoredChangedPaths,
  historicalTaskIds,
  historicalProof,
  openEpochScopedInputs,
  reusableHistoricalInputs,
  touchesValidationInput,
  type EpochContractScope,
} from './epoch-history.js';
import type { StubContract } from './stub-contract.js';
import {
  RecoveryAnchorIntegrityError,
  isPathInsideRoot,
  type TargetChangeSetManager,
  type TransactionCompletionRef,
  type TransactionJournalEntry,
  type TreeEntry,
} from './target-change-set.js';

export interface TaskOwnershipSpec {
  taskId: string;
  /** Declared target files owned by this task (relative to targetRoot or absolute inside targetRoot). */
  declaredTargetFiles: readonly string[];
  /** Optional explicitly permitted shared paths (e.g. module barrel files when allowed). */
  allowedSharedPaths?: readonly string[];
  /**
   * Policy when a task has no declared target files (unknown ownership):
   * - `'reject'` (default): fail closed on any write when ownership is undeclared.
   * - `'exclusive-revalidate'`: permit only when baseTree === currentIntegratedTree AND revalidation succeeds.
   */
  unknownWritePolicy?: 'reject' | 'exclusive-revalidate';
}

export interface CombinedTreeRevalidationContext {
  driftedPaths: readonly string[];
  /** Paths modified solely by deterministic runtime module wiring across concurrent receipts and/or this candidate. */
  wiringOnlyPaths: readonly string[];
  /** True when concurrent drift includes a repair, an unknown-ownership task, or unproven lineage. */
  hasUnsafeConcurrentDrift: boolean;
  rebasedGeneration: boolean;
  hasUnknownOwnership: boolean;
}

export interface PriorRevalidationContext {
  /**
   * - `'direct-overlap'`: candidate modified a file authored/touched by this prior task, its declared facade, or unknown/unowned paths.
   * - `'transitive-dependent'`: prior task is affected solely through DAG dependency edges; none of its own files or facades changed.
   */
  kind: 'direct-overlap' | 'transitive-dependent';
  candidateTaskId: string;
  previousTreeOid: string;
  changedPaths: readonly string[];
  authoredChangedPaths: readonly string[];
}

export interface IntegrationCandidate {
  signal?: AbortSignal;
  stubContract?: StubContract;
  taskId: string;
  epochIndex: number;
  planFingerprint: string;
  /** Pinned shadow-Git tree OID the worker started from. */
  baseTreeOid: string;
  baseGitCommit?: string;
  rebasedGeneration?: boolean;
  /** Shadow-Git tree OID produced in the worker's private workspace. */
  candidateTreeOid: string;
  /** Exact worker tree seen by parity, after deterministic wiring but before any verifier side effects. */
  verifiedWorkerTreeOid?: string;
  /**
   * Paths the worker actually read/verified (relative to targetRoot or absolute inside targetRoot).
   * Omit when reads cannot be proven — the integrator will then require combined-tree revalidation
   * whenever concurrent siblings advanced the integrated tree.
   */
  verifiedReadPaths?: readonly string[];
  ownership: TaskOwnershipSpec;
  executionRefs: TransactionCompletionRef[];
  /** Optional combined-tree revalidation callback run before mutating canonical target when base drifted. */
  revalidateCombinedTree?: (
    combinedTreeOid: string,
    materializedCheckDir: string,
    context?: CombinedTreeRevalidationContext,
  ) => Promise<{ ok: boolean; error?: string; stubContract?: StubContract }>;
  revalidatePriorTask?: (
    receipt: IntegratedReceipt,
    treeOid: string,
    privateDir: string,
    context?: PriorRevalidationContext,
  ) => Promise<boolean>;
  revalidateHistoricalTask?: (
    taskId: string,
    treeOid: string,
    priorTreeOid: string,
    context?: PriorRevalidationContext,
  ) => Promise<boolean>;
  /** Optional deterministic runtime module-wiring callback (e.g. syncTargetModuleTree) run by the single writer. */
  syncModuleWiring?: (canonicalTargetDir: string) => Promise<void>;
}

export type IntegrationOutcome =
  | {
      status: 'integrated';
      receipt: IntegratedReceipt;
      baseTreeOid: string;
      previousIntegratedTreeOid: string;
      newIntegratedTreeOid: string;
      changedPaths: string[];
      revalidated: boolean;
    }
  | {
      status: 'conflict';
      reason: string;
      conflictingPaths: string[];
      currentIntegratedTreeOid: string;
    }
  | {
      status: 'out-of-scope';
      reason: string;
      unauthorizedPaths: string[];
    }
  | {
      status: 'stale-revalidation-failed';
      reason: string;
      currentIntegratedTreeOid: string;
      driftedPaths: string[];
      /** Task whose revalidation failed (may differ from candidate.taskId for prior/historical checks). */
      failingTaskId?: string;
      /** Classifies whether the candidate itself, a directly overlapped prior task, a transitive dependent, or a historical task failed. */
      failureOrigin?: 'self' | 'prior-direct' | 'prior-transitive' | 'historical-direct' | 'historical-transitive';
    };

export interface ExclusiveRepairResult {
  previousIntegratedTreeOid: string;
  newIntegratedTreeOid: string;
  changedPaths: string[];
  /** Existing open-epoch receipts whose changed paths or taskIds overlap the exclusive repair and must be rechecked. */
  impactedReceiptIds: string[];
  impactedTaskIds: string[];
  receipt: IntegratedReceipt;
}

type Preparation = Exclude<IntegrationOutcome, { status: 'integrated' }> |
  { status: 'prepared'; intent: NonNullable<TransactionJournalEntry['provisional']>; revalidated: boolean };

/** Unknown reads include negative lookups; only an explicitly complete footprint proves disjointness. */
export function receiptNeedsValidation(receipt: IntegratedReceipt, changes: readonly string[]): boolean {
  return changes.length > 0 && (!receipt.validationPaths || touchesValidationInput(receipt.validationPaths, changes));
}

/** Replays the exact provisional transition written before promotion; never completes epoch tasks. */
export async function checkpointProvisionalAcceptance(checkpoint: CheckpointManager, entry: TransactionJournalEntry, gitCommit?: string): Promise<IntegratedReceipt> {
  const intent = entry.provisional;
  const open = checkpoint.getState().openEpochRecovery;
  if (!intent || entry.status !== 'accepted' || entry.candidateTree !== intent.intendedTree ||
      !open || open.rewindPending || open.epochIndex !== intent.epochIndex || open.planFingerprint !== intent.planFingerprint ||
      (open.integratedTreeOid !== entry.baselineTree && !(open.integratedTreeOid === entry.candidateTree &&
        open.receipts.some(r => r.receiptId === entry.scopeId && r.integratedTreeOid === entry.candidateTree)))) {
    throw new RecoveryAnchorIntegrityError(`Provisional transaction ${entry.scopeId} has no matching open epoch; retain its journal.`);
  }
  if (intent.kind === 'repair') {
    // Read sets are unproven for a broad repair, including transitive consumers.
    await checkpoint.invalidateIntegratedReceipts(open.receipts.filter(r => r.kind !== 'repair').map(r => r.receiptId), intent.repairId!);
    delete open.historicalValidation;
  } else {
    const history = historicalTaskIds(checkpoint.getState(), intent.epochIndex);
    const proven = intent.historicalTaskIds ?? [], deferred = intent.deferredHistoricalTaskIds ?? [];
    assertHistoricalPartition(history, proven, deferred);
    open.historicalValidation = { taskIds: [...proven], treeOid: intent.intendedTree,
      ...(deferred.length ? { deferredTaskIds: [...deferred] } : {}) };
  }
  for (const id of intent.revalidatedReceiptIds ?? []) {
    const previous = open.receipts.find(r => r.receiptId === id && !r.stale && r.kind === 'task');
    if (!previous) throw new RecoveryAnchorIntegrityError(`Missing revalidated prior receipt ${id}; retain the WAL.`);
    previous.validatedTreeOid = intent.intendedTree;
    // Validation on a new tree may follow different branches/imports. The
    // callback attests the result, not a complete newly observed read set.
    delete previous.validationPaths;
  }
  const receipt = provisionalReceipt(entry, intent, gitCommit);
  await checkpoint.recordIntegratedReceipt(receipt, { gitFingerprint: entry.gitFingerprint });
  for (const ref of receipt.executionRefs) await checkpoint.recordCompletedExecution(ref);
  return receipt;
}

export function provisionalReceipt(entry: TransactionJournalEntry, intent: NonNullable<TransactionJournalEntry['provisional']>, gitCommit?: string): IntegratedReceipt {
  return {
    receiptId: entry.scopeId, kind: intent.kind, epochIndex: intent.epochIndex, planFingerprint: intent.planFingerprint,
    baseTreeOid: entry.baselineTree, integratedTreeOid: intent.intendedTree, changedPaths: entry.changedPaths ?? [],
    ...(intent.wiringPaths?.length ? { wiringPaths: [...intent.wiringPaths] } : {}),
    taskIds: intent.kind === 'task' ? entry.taskIds : [], executionRefs: intent.kind === 'task' ? intent.executionRefs : [],
    recordedAt: entry.createdAt,
    ...(gitCommit ? { gitCommit } : {}),
    ...(intent.stubContract ? { stubContract: intent.stubContract } : {}),
    ...(intent.kind === 'task' ? { validationPaths: intent.validationPaths, validatedTreeOid: intent.intendedTree } : {}),
  };
}

function entriesEqual(a: TreeEntry | undefined, b: TreeEntry | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.mode === b.mode && a.sha === b.sha;
}

export function normalizeDeclaredPaths(
  targetRoot: string,
  rawPaths: readonly string[],
): Set<string> {
  const targetAbs = resolve(targetRoot);
  const out = new Set<string>();
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0')) continue;
    const posix = trimmed.replaceAll('\\', '/');
    let rel: string | undefined;
    if (isAbsolute(posix)) {
      const abs = resolve(posix);
      if (isPathInsideRoot(targetAbs, abs)) {
        rel = relative(targetAbs, abs);
      }
    } else {
      const abs = resolve(targetAbs, posix);
      if (isPathInsideRoot(targetAbs, abs)) {
        rel = relative(targetAbs, abs);
      }
    }
    if (!rel) continue;
    const cleaned = rel.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!cleaned || cleaned === '.' || cleaned === '.git' || cleaned.startsWith('.git/')) continue;
    out.add(cleaned);
  }
  return out;
}

function provenBaseReceiptIndex(
  open: OpenEpochRecoveryState,
  baseTreeOid: string,
  baseGitCommit?: string,
): number | undefined {
  const isNativeGit = open.gitIntegratedCommit !== undefined;
  let cursor = open.epochBaselineTreeOid;
  let seenLiveTask = false;
  const seenGitCommits = isNativeGit ? new Set<string>() : undefined;
  for (const r of open.receipts) {
    if (r.baseTreeOid !== cursor) return undefined;
    if (r.kind === 'repair') {
      if (seenLiveTask) return undefined;
    } else if (!r.stale) {
      seenLiveTask = true;
    }
    if (seenGitCommits) {
      if (!r.gitCommit || seenGitCommits.has(r.gitCommit)) return undefined;
      seenGitCommits.add(r.gitCommit);
    }
    cursor = r.integratedTreeOid;
  }
  if (cursor !== open.integratedTreeOid) return undefined;

  if (isNativeGit) {
    if (!baseGitCommit) return undefined;
    if (
      open.receipts.length > 0 &&
      open.receipts[open.receipts.length - 1]!.gitCommit !== open.gitIntegratedCommit
    ) {
      return undefined;
    }
    if (baseGitCommit === open.gitIntegratedCommit) {
      return baseTreeOid === open.integratedTreeOid ? open.receipts.length - 1 : undefined;
    }
    const idx = open.receipts.findIndex(r => r.gitCommit === baseGitCommit);
    if (idx >= 0) {
      return open.receipts[idx]!.integratedTreeOid === baseTreeOid ? idx : undefined;
    }
    if (open.receipts.length > 0 && baseTreeOid === open.epochBaselineTreeOid) {
      return -1;
    }
    return undefined;
  }

  if (baseTreeOid === open.epochBaselineTreeOid) return -1;
  for (let i = 0; i < open.receipts.length; i++) {
    if (open.receipts[i]!.integratedTreeOid === baseTreeOid) return i;
  }
  return undefined;
}

function completeReadSet(root: string, reads: readonly string[] | undefined): string[] | undefined {
  if (!reads) return undefined;
  const paths = new Set<string>();
  for (const raw of reads) {
    const [path] = normalizeDeclaredPaths(root, [raw]);
    // Unbounded, out-of-root and pattern reads cannot become an empty (thus disjoint) footprint.
    if (!path || /[*?[\]{}]/.test(path)) return undefined;
    paths.add(path);
  }
  return [...paths];
}

/**
 * Deterministic, runtime-owned single-writer integrator for canonical target mutations.
 *
 * Serializes all target writes via a mutex, computes exact diff/preimages from
 * shadow-Git trees, enforces declared ownership, rejects overlapping concurrent
 * edits (no last-writer-wins or automatic conflict merges), revalidates on the
 * combined tree when base/verified inputs drifted or reads are unproven, runs
 * deterministic runtime module wiring, and journals durable IntegratedReceipts
 * BEFORE releasing dependents. Never touches user Git HEAD or index.
 */
export class SingleWriterIntegrator {
  private readonly writeMutex = pLimit(1);
  private revision = 0;
  private readonly verifyTmpRoot: string;

  constructor(
    private readonly targetRoot: string,
    stateDir: string,
    private readonly targetChanges: TargetChangeSetManager,
    private readonly checkpoint: CheckpointManager,
    private readonly contractScope?: EpochContractScope,
  ) {
    this.verifyTmpRoot = resolve(stateDir, 'integrator-verify');
  }

  /** Wait out the short Git-to-checkpoint handoff. A failed handoff needs
   * recovery; an unchanged checkpoint must not send ready siblings into a spin. */
  async checkedGitTip(epochIndex: number, planFingerprint: string) {
    return this.writeMutex(async () => {
      const tip = await this.targetChanges.nativeGit!.currentEpoch();
      const open = this.requireOpenEpoch({ epochIndex, planFingerprint });
      if (!tip || tip.epoch !== epochIndex || tip.plan !== planFingerprint || tip.generation !== open.gitGeneration ||
          tip.commit !== open.gitIntegratedCommit || tip.tree !== open.integratedTreeOid) {
        throw new RecoveryAnchorIntegrityError('Git integration head differs from its checkpoint. Resume to reconcile receipts.');
      }
      return tip;
    });
  }

  /**
   * Prepare on immutable private trees. If a sibling promoted in the meantime,
   * recompose/recheck from the new head without rerunning the migrator.
   */
  async integrate(candidate: IntegrationCandidate): Promise<IntegrationOutcome> {
    for (;;) {
      candidate.signal?.throwIfAborted();
      const snapshot = await this.writeMutex(() => ({
        revision: this.revision,
        open: structuredClone(this.requireOpenEpoch(candidate)),
        history: historicalProof(this.checkpoint.getState(), candidate.epochIndex),
        anchor: this.checkpoint.getState().verifiedEpochAnchor,
      }));
      const prepared = await this.prepare(candidate, snapshot.open, snapshot.history, snapshot.anchor, snapshot.revision);
      if (!prepared) continue;
      const result = await this.writeMutex(async (): Promise<IntegrationOutcome | undefined> => {
        candidate.signal?.throwIfAborted();
        const current = this.requireOpenEpoch(candidate);
        if (current.integratedTreeOid !== snapshot.open.integratedTreeOid || current.gitIntegratedCommit !== snapshot.open.gitIntegratedCommit ||
            this.revision !== snapshot.revision) return undefined;
        if (prepared.status !== 'prepared') return prepared;
        if (this.checkpoint.isTaskQuarantined(candidate.taskId)) throw new RecoveryAnchorIntegrityError(`Cannot promote quarantined task ${candidate.taskId}.`);
        const base = snapshot.open.integratedTreeOid;
        const receipt = await this.promote(`phase-4-epoch-${candidate.epochIndex}-task-${candidate.taskId}`, base, [candidate.taskId], prepared.intent);
        return {
          status: 'integrated', receipt, baseTreeOid: candidate.baseTreeOid, previousIntegratedTreeOid: base,
          newIntegratedTreeOid: receipt.integratedTreeOid, changedPaths: receipt.changedPaths, revalidated: prepared.revalidated,
        };
      });
      if (result) return result;
    }
  }

  /**
   * Build an exclusive broad repair privately. Promote the checked delta and
   * invalidate open-epoch validation evidence, without advancing Git HEAD.
   */
  async runExclusiveRepair(options: {
    epochIndex: number;
    planFingerprint: string;
    repairId: string;
    taskIds: readonly string[];
    mutate: (privateTargetDir: string) => Promise<void>;
    syncModuleWiring?: (privateTargetDir: string) => Promise<void>;
  }): Promise<ExclusiveRepairResult> {
    return this.writeMutex(async () => {
      await this.assertCanonicalTargetSafe(`exclusive-repair-${options.repairId}`);
      const repairScopeId = `phase-4-epoch-${options.epochIndex}-repair-${options.repairId}`;
      const open = this.requireOpenEpoch(options);
      const previousTreeOid = open.integratedTreeOid;
      const impacted = open.receipts.filter(r => !r.stale && r.kind !== 'repair');
      const newTreeOid = await this.editPrivateTree(previousTreeOid, async dir => {
        await options.mutate(dir);
        await this.targetChanges.captureSnapshotTreeFrom(dir);
        await options.syncModuleWiring?.(dir);
      });
      const receipt = await this.promote(repairScopeId, previousTreeOid, [...options.taskIds], {
        kind: 'repair', intendedTree: newTreeOid, repairId: options.repairId, epochIndex: options.epochIndex,
        planFingerprint: options.planFingerprint, executionRefs: [],
      });

      return {
        previousIntegratedTreeOid: previousTreeOid,
        newIntegratedTreeOid: newTreeOid,
        changedPaths: receipt.changedPaths,
        impactedReceiptIds: impacted.map(r => r.receiptId),
        impactedTaskIds: [...new Set(impacted.flatMap(r => r.taskIds))].sort(),
        receipt,
      };
    });
  }

  private async prepare(
    candidate: IntegrationCandidate, open: OpenEpochRecoveryState,
    history: ReturnType<typeof historicalProof>, anchor: VerifiedEpochAnchor | undefined, revision: number,
  ): Promise<Preparation | undefined> {
    const currentIntegratedTreeOid = open.integratedTreeOid;

    const [baseEntries, maybeCandidateEntries, maybeCurrentEntries] = await Promise.all([
      this.targetChanges.getTreeEntries(candidate.baseTreeOid),
      candidate.candidateTreeOid === candidate.baseTreeOid
        ? Promise.resolve(undefined)
        : this.targetChanges.getTreeEntries(candidate.candidateTreeOid),
      currentIntegratedTreeOid === candidate.baseTreeOid
        ? Promise.resolve(undefined)
        : this.targetChanges.getTreeEntries(currentIntegratedTreeOid),
    ]);
    const candidateEntries = maybeCandidateEntries ?? baseEntries;
    const currentEntries = maybeCurrentEntries ?? baseEntries;

    // 1. Compute exact worker delta & preimages (baseTreeOid -> candidateTreeOid)
    const workerPaths = new Set<string>([...baseEntries.keys(), ...candidateEntries.keys()]);
    const workerChangedPaths: string[] = [];
    for (const relPath of workerPaths) {
      if (!entriesEqual(baseEntries.get(relPath), candidateEntries.get(relPath))) {
        workerChangedPaths.push(relPath);
      }
    }
    workerChangedPaths.sort();

    // 2. Validate declared ownership (secure normal & unknown ownership handling)
    const declaredOwned = normalizeDeclaredPaths(this.targetRoot, candidate.ownership.declaredTargetFiles);
    const allowedShared = normalizeDeclaredPaths(this.targetRoot, candidate.ownership.allowedSharedPaths ?? []);
    const unknownPolicy = candidate.ownership.unknownWritePolicy ?? 'reject';
    const hasUnknownOwnership = declaredOwned.size === 0;
    const sameBase = candidate.baseTreeOid === currentIntegratedTreeOid && candidate.baseGitCommit === open.gitIntegratedCommit;
    if (allowedShared.size && (!sameBase || !candidate.verifiedWorkerTreeOid)) {
      return { status: 'stale-revalidation-failed', currentIntegratedTreeOid, driftedPaths: [],
        reason: 'A scoped repair requires its original integration base and independently verified candidate; retry on the current tree.' };
    }

    if (workerChangedPaths.length > 0) {
      if (hasUnknownOwnership) {
        if (unknownPolicy === 'reject') {
          return {
            status: 'out-of-scope',
            reason: `Task "${candidate.taskId}" has no declared target file ownership; refusing to integrate ${workerChangedPaths.length} write(s).`,
            unauthorizedPaths: workerChangedPaths,
          };
        }
        // 'exclusive-revalidate': only allow if base has not drifted at all
        if (!sameBase) {
          return {
            status: 'stale-revalidation-failed',
            reason: `Task "${candidate.taskId}" has unknown file ownership and base tree drifted; must retry on exclusive fresh base.`,
            currentIntegratedTreeOid,
            driftedPaths: await this.computeDriftedPaths(baseEntries, currentEntries),
          };
        }
      } else {
        const unauthorizedPaths = workerChangedPaths.filter(
          p => !declaredOwned.has(p) && !allowedShared.has(p),
        );
        if (unauthorizedPaths.length > 0) {
          return {
            status: 'out-of-scope',
            reason: `Task "${candidate.taskId}" modified path(s) outside declared ownership: ${unauthorizedPaths.join(', ')}`,
            unauthorizedPaths,
          };
        }
      }
    }

    // 3. Detect concurrent-sibling conflicts on any changed path (NO last-writer-wins / auto-merge)
    const driftedPaths = await this.computeDriftedPaths(baseEntries, currentEntries);
    const baseReceiptIndex = provenBaseReceiptIndex(open, candidate.baseTreeOid, candidate.baseGitCommit);
    const conflictingPaths: string[] = [];
    for (const relPath of workerChangedPaths) {
      const concurrentDrift =
        !entriesEqual(baseEntries.get(relPath), currentEntries.get(relPath)) ||
        driftedPaths.some(p => p.startsWith(`${relPath}/`) || relPath.startsWith(`${p}/`));
      if (concurrentDrift) {
        conflictingPaths.push(relPath);
        continue;
      }
      if (!allowedShared.has(relPath)) {
        const canExtendPriorReceipt = declaredOwned.has(relPath) && Boolean(candidate.revalidatePriorTask);
        const hasConflictingPriorReceipt = open.receipts.some((r, idx) =>
          !r.stale &&
          r.kind !== 'repair' &&
          !r.taskIds.includes(candidate.taskId) &&
          authoredChangedPaths(r).includes(relPath) &&
          (!canExtendPriorReceipt || baseReceiptIndex === undefined || idx > baseReceiptIndex),
        );
        if (hasConflictingPriorReceipt) {
          conflictingPaths.push(relPath);
        }
      }
    }
    if (conflictingPaths.length > 0) {
      return {
        status: 'conflict',
        reason: `Another verified task owns changes to [${conflictingPaths.join(', ')}]. Preserve its implementation; if both tasks must rewrite the same file, use staged scheduling or split ownership.`,
        conflictingPaths,
        currentIntegratedTreeOid,
      };
    }

    // 4. Compose combined shadow-Git tree preserving ALL concurrent sibling changes
    let combinedTreeOid: string;
    if (currentIntegratedTreeOid === candidate.baseTreeOid) {
      combinedTreeOid = candidate.candidateTreeOid;
    } else if (workerChangedPaths.length === 0) {
      combinedTreeOid = currentIntegratedTreeOid;
    } else {
      const combinedEntries = new Map<string, TreeEntry>(currentEntries);
      for (const relPath of workerChangedPaths) {
        const nextEntry = candidateEntries.get(relPath);
        if (nextEntry) {
          combinedEntries.set(relPath, nextEntry);
        } else {
          combinedEntries.delete(relPath);
        }
      }
      combinedTreeOid = await this.targetChanges.writeTreeFromEntries(combinedEntries);
    }
    const finalIntegratedTreeOid = candidate.syncModuleWiring
      ? await this.editPrivateTree(combinedTreeOid, candidate.syncModuleWiring) : combinedTreeOid;
    const workerChangedSet = new Set(workerChangedPaths);
    const wiringPaths = finalIntegratedTreeOid === combinedTreeOid
      ? []
      : (await this.targetChanges.diffTrees(combinedTreeOid, finalIntegratedTreeOid)).allChanged
          .filter(p => !workerChangedSet.has(p));
    if (allowedShared.size && finalIntegratedTreeOid !== candidate.verifiedWorkerTreeOid) {
      return { status: 'stale-revalidation-failed', currentIntegratedTreeOid, driftedPaths: [],
        reason: 'Scoped repair tests and independent parity do not attest the exact promotion tree.' };
    }

    // 5. Check whether base drifted or verified reads cannot be proven disjoint
    let revalidated = false;
    let effectiveStubContract = candidate.stubContract;
    const readSet = completeReadSet(this.targetRoot, candidate.verifiedReadPaths);
    const needsRevalidation = candidate.rebasedGeneration || (driftedPaths.length > 0 && (!readSet || touchesValidationInput(readSet, driftedPaths)));

    const requiresUnknownRevalidation = hasUnknownOwnership && unknownPolicy === 'exclusive-revalidate' && workerChangedPaths.length > 0;

    if (revision !== this.revision) return;
    if (needsRevalidation || requiresUnknownRevalidation || (candidate.verifiedWorkerTreeOid && candidate.verifiedWorkerTreeOid !== finalIntegratedTreeOid)) {
      if (!candidate.revalidateCombinedTree) {
        return {
          status: 'stale-revalidation-failed',
          reason:
            driftedPaths.length > 0
              ? `Integrated tree drifted on [${driftedPaths.join(', ')}] since base ${candidate.baseTreeOid.slice(0, 12)} and no combined-tree revalidation callback was provided.`
              : `Task "${candidate.taskId}" requires combined-tree revalidation for unknown ownership.`,
          currentIntegratedTreeOid,
          driftedPaths,
        };
      }

      const drift = analyzeReceiptDrift(
        open,
        candidate.baseTreeOid,
        currentIntegratedTreeOid,
        driftedPaths,
        this.contractScope,
        wiringPaths,
        workerChangedPaths,
      );
      const checkDir = join(this.verifyTmpRoot, `check-${randomUUID().slice(0, 8)}`);
      await this.targetChanges.materializeTreeToDirectory(finalIntegratedTreeOid, checkDir);
      try {
        const check = await candidate.revalidateCombinedTree(finalIntegratedTreeOid, checkDir, {
          driftedPaths,
          wiringOnlyPaths: drift.wiringOnlyPaths,
          hasUnsafeConcurrentDrift: drift.hasUnsafeDrift,
          rebasedGeneration: Boolean(candidate.rebasedGeneration),
          hasUnknownOwnership,
        });
        if (!await this.targetChanges.matchesSnapshotTreeFrom(checkDir, finalIntegratedTreeOid)) {
          throw new RecoveryAnchorIntegrityError(`Combined-tree validation mutated managed files for ${candidate.taskId}; no receipt was granted. Configure build outputs outside the managed source tree.`);
        }
        if (!check.ok) {
          return {
            status: 'stale-revalidation-failed',
            reason: check.error ?? 'Combined-tree revalidation failed after concurrent sibling drift.',
            currentIntegratedTreeOid,
            driftedPaths,
            failingTaskId: candidate.taskId,
            failureOrigin: 'self',
          };
        }
        if (check.stubContract) {
          effectiveStubContract = check.stubContract;
        }
        revalidated = true;
      } finally {
        await this.targetChanges.disposePrivateDirectory(checkDir);
      }
    }

    const delta = (await this.targetChanges.diffTrees(currentIntegratedTreeOid, finalIntegratedTreeOid)).allChanged;
    const wiringSet = new Set(wiringPaths);
    const authoredDelta = wiringSet.size ? delta.filter(p => !wiringSet.has(p)) : delta;
    const hasUnownedAuthoredDelta = Boolean(
      this.contractScope && authoredDelta.length && this.contractScope.hasUnownedPath(authoredDelta),
    );
    const scopedInputs = openEpochScopedInputs(open, anchor);
    const affected = delta.length ? this.contractScope?.promotionChecks(candidate.taskId, delta, scopedInputs) : undefined;
    const priorEntries: Array<{ receipt: IntegratedReceipt; kind: PriorRevalidationContext['kind'] }> = [];
    for (const r of open.receipts) {
      if (r.kind !== 'task' || r.stale || r.taskIds.includes(candidate.taskId)) continue;
      if (!delta.length) continue;
      if (
        !this.contractScope ||
        hasUnknownOwnership ||
        hasUnownedAuthoredDelta ||
        r.taskIds.length === 0 ||
        r.taskIds.some(id => this.contractScope!.hasUnknownOwnership(id))
      ) {
        if (receiptNeedsValidation(r, delta) || touchesValidationInput(authoredChangedPaths(r), delta)) {
          priorEntries.push({ receipt: r, kind: 'direct-overlap' });
        }
        continue;
      }
      const isDirectOverlap =
        (r.validationPaths !== undefined && touchesValidationInput(r.validationPaths, delta)) ||
        touchesValidationInput(authoredChangedPaths(r), delta) ||
        touchesValidationInput(r.changedPaths, authoredDelta) ||
        r.taskIds.some(id => this.contractScope!.ownsOrUsesFacade(id, delta));
      if (isDirectOverlap) {
        priorEntries.push({ receipt: r, kind: 'direct-overlap' });
      } else if (r.taskIds.some(id => affected!.has(id))) {
        priorEntries.push({ receipt: r, kind: 'transitive-dependent' });
      }
    }
    const prior = priorEntries.map(p => p.receipt);
    const validationPaths = revalidated || !readSet ? undefined :
      [...new Set([...declaredOwned, ...allowedShared, ...workerChangedPaths, ...readSet])].sort();
    let proven = history.proven, deferred = history.deferred;
    const historicalToCheck: Array<{ id: string; kind: PriorRevalidationContext['kind'] }> = [];
    if (delta.length && history.ids.length) {
      proven = [];
      deferred = [];
      const reusable = await reusableHistoricalInputs(anchor?.validationInputs, finalIntegratedTreeOid, this.targetChanges);
      for (const id of history.ids) {
        if (revision !== this.revision) return;
        const mustCheck = hasUnknownOwnership || !affected || affected.has(id);
        if (!mustCheck && reusable.has(id)) { proven.push(id); continue; }
        if (!mustCheck) { deferred.push(id); continue; }
        const anchorProof = anchor?.validationInputs?.[id];
        const isDirectHistoricalOverlap =
          !this.contractScope ||
          hasUnknownOwnership ||
          hasUnownedAuthoredDelta ||
          this.contractScope.hasUnknownOwnership(id) ||
          this.contractScope.ownsOrUsesFacade(id, delta) ||
          (anchorProof !== undefined && touchesValidationInput(anchorProof.paths, delta));
        historicalToCheck.push({
          id,
          kind: isDirectHistoricalOverlap ? 'direct-overlap' : 'transitive-dependent',
        });
      }
    }

    // Evaluate ALL direct-overlap checks (in-epoch and historical) before any transitive-dependent
    // checks so shared-file regressions are attributed to their direct owner and retried with
    // remediation rather than prematurely failing fast on an unowned transitive dependent.
    const failPrior = (
      entry: { receipt: IntegratedReceipt; kind: PriorRevalidationContext['kind'] },
    ): Extract<IntegrationOutcome, { status: 'stale-revalidation-failed' }> => ({
      status: 'stale-revalidation-failed',
      currentIntegratedTreeOid,
      driftedPaths: delta,
      failingTaskId: entry.receipt.taskIds[0],
      failureOrigin: entry.kind === 'direct-overlap' ? 'prior-direct' : 'prior-transitive',
      reason: `Cannot preserve validation for ${entry.receipt.taskIds.join(', ')} on the proposed tree. Revalidate affected tasks or use staged scheduling.`,
    });
    const failHistorical = (
      entry: { id: string; kind: PriorRevalidationContext['kind'] },
    ): Extract<IntegrationOutcome, { status: 'stale-revalidation-failed' }> => ({
      status: 'stale-revalidation-failed',
      reason: `Historical task ${entry.id} failed validation on the proposed tree for ${candidate.taskId}. Preserve its implementation before releasing dependents.`,
      currentIntegratedTreeOid,
      driftedPaths: delta,
      failingTaskId: entry.id,
      failureOrigin: entry.kind === 'direct-overlap' ? 'historical-direct' : 'historical-transitive',
    });

    if (priorEntries.length && !candidate.revalidatePriorTask) {
      return failPrior(priorEntries.find(e => e.kind === 'direct-overlap') ?? priorEntries[0]!);
    }

    const priorDir = priorEntries.length ? join(this.verifyTmpRoot, `prior-${randomUUID()}`) : undefined;
    if (priorDir) {
      await this.targetChanges.materializeTreeToDirectory(finalIntegratedTreeOid, priorDir);
    }
    try {
      for (const phaseKind of ['direct-overlap', 'transitive-dependent'] as const) {
        for (const entry of priorEntries) {
          if (entry.kind !== phaseKind) continue;
          if (revision !== this.revision) return;
          const priorContext: PriorRevalidationContext = {
            kind: entry.kind,
            candidateTaskId: candidate.taskId,
            previousTreeOid: currentIntegratedTreeOid,
            changedPaths: delta,
            authoredChangedPaths: authoredDelta,
          };
          if (
            !await candidate.revalidatePriorTask!(entry.receipt, finalIntegratedTreeOid, priorDir!, priorContext) ||
            !await this.targetChanges.matchesSnapshotTreeFrom(priorDir!, finalIntegratedTreeOid)
          ) {
            return failPrior(entry);
          }
        }
        for (const entry of historicalToCheck) {
          if (entry.kind !== phaseKind) continue;
          if (revision !== this.revision) return;
          const historicalContext: PriorRevalidationContext = {
            kind: entry.kind,
            candidateTaskId: candidate.taskId,
            previousTreeOid: currentIntegratedTreeOid,
            changedPaths: delta,
            authoredChangedPaths: authoredDelta,
          };
          if (!await candidate.revalidateHistoricalTask?.(entry.id, finalIntegratedTreeOid, currentIntegratedTreeOid, historicalContext)) {
            return failHistorical(entry);
          }
          proven.push(entry.id);
        }
      }
    } finally {
      if (priorDir) await this.targetChanges.disposePrivateDirectory(priorDir);
    }
    const intent = {
      kind: 'task' as const, intendedTree: finalIntegratedTreeOid, epochIndex: candidate.epochIndex,
      planFingerprint: candidate.planFingerprint, executionRefs: candidate.executionRefs, validationPaths,
      ...(wiringPaths.length ? { wiringPaths } : {}),
      revalidatedReceiptIds: prior.map(r => r.receiptId),
      historicalTaskIds: proven, ...(deferred.length ? { deferredHistoricalTaskIds: deferred } : {}),
      ...(effectiveStubContract ? { stubContract: effectiveStubContract } : {}),
    };
    return { status: 'prepared', intent, revalidated };
  }

  private async computeDriftedPaths(
    baseEntries: ReadonlyMap<string, TreeEntry>,
    currentEntries: ReadonlyMap<string, TreeEntry>,
  ): Promise<string[]> {
    const allPaths = new Set<string>([...baseEntries.keys(), ...currentEntries.keys()]);
    const drifted: string[] = [];
    for (const relPath of allPaths) {
      if (!entriesEqual(baseEntries.get(relPath), currentEntries.get(relPath))) {
        drifted.push(relPath);
      }

    }
    return drifted.sort();
  }

  private requireOpenEpoch(identity: { epochIndex: number; planFingerprint: string }) {
    const open = this.checkpoint.getState().openEpochRecovery;
    if (!open || open.rewindPending || open.epochIndex !== identity.epochIndex || open.planFingerprint !== identity.planFingerprint) {
      throw new RecoveryAnchorIntegrityError('Worker epoch or plan identity differs from the durable open epoch.');
    }
    return open;
  }

  private async editPrivateTree(tree: string, edit: (dir: string) => Promise<void>): Promise<string> {
    const dir = join(this.verifyTmpRoot, `edit-${randomUUID()}`);
    await this.targetChanges.materializeTreeToDirectory(tree, dir);
    try {
      await edit(dir);
      return await this.targetChanges.captureSnapshotTreeFrom(dir);
    } finally { await this.targetChanges.disposePrivateDirectory(dir); }
  }

  private async promote(scopeId: string, base: string, taskIds: string[], intent: NonNullable<TransactionJournalEntry['provisional']>): Promise<IntegratedReceipt> {
    // Even a no-op can add a receipt and change what the next promotion must verify.
    this.revision++;
    await this.assertCanonicalTargetSafe(scopeId);
    const open = this.requireOpenEpoch(intent);
    if (open.integratedTreeOid !== base) throw new RecoveryAnchorIntegrityError('Durable integration base changed.');
    const native = this.targetChanges.nativeGit;
    if (native) {
      const tip = await native.currentEpoch();
      if (!tip || tip.commit !== open.gitIntegratedCommit || tip.generation !== open.gitGeneration || tip.tree !== base ||
          tip.epoch !== intent.epochIndex || tip.plan !== intent.planFingerprint) throw new RecoveryAnchorIntegrityError('Git integration head differs from its checkpoint. Resume to reconcile receipts.');
      const entry: TransactionJournalEntry = {
        version: 2, scopeId, status: 'accepted', createdAt: new Date().toISOString(), taskIds: [...taskIds],
        baselineTree: base, candidateTree: intent.intendedTree, provisional: intent,
        changedPaths: (await this.targetChanges.diffTrees(base, intent.intendedTree)).allChanged,
        gitFingerprint: await this.targetChanges.captureGitMetadataFingerprint(),
        ...(intent.executionRefs[0] ? { completionRef: intent.executionRefs[0], executionScopePrefix: intent.executionRefs[0].executionId } : {}),
      };
      const promoted = await native.integrate(tip, entry);
      return checkpointProvisionalAcceptance(this.checkpoint, entry, promoted.commit);
    }
    await this.targetChanges.preflightTransition(base, intent.intendedTree);
    const ref = intent.executionRefs[0];
    const wal = await this.targetChanges.begin(scopeId, {
      expectedBaseline: base, provisional: { ...intent, operationId: randomUUID() }, taskIds, executionScopePrefix: ref?.executionId, completionRef: ref,
    });
    if (wal.baselineTree !== base || wal.provisional?.intendedTree !== intent.intendedTree) {
      throw new RecoveryAnchorIntegrityError(`Unexpected promotion baseline for ${scopeId}; retain its journal.`);
    }
    await this.assertCanonicalTargetSafe(scopeId);
    try {
      await this.targetChanges.transitionSnapshotTree(base, intent.intendedTree, wal.provisional.operationId!);
    } catch (error) {
      // Once anything moved, the WAL must remain authoritative. A late
      // mount/setup failure with no displaced file need never wedge the run.
      if ((error instanceof TransitionSetupError || (error as NodeJS.ErrnoException).code === 'EXDEV') &&
          await this.targetChanges.isUnstartedTransition(base, wal.provisional.operationId)) await this.targetChanges.release(scopeId);
      throw error;
    }
    await this.targetChanges.accept(scopeId);
    const receipt = await checkpointProvisionalAcceptance(this.checkpoint, (await this.targetChanges.getJournalEntry(scopeId))!);
    await this.targetChanges.release(scopeId);
    return receipt;
  }

  private async assertCanonicalTargetSafe(scopeLabel: string): Promise<void> {
    if (this.targetChanges.nativeGit) {
      const open = this.checkpoint.getState().openEpochRecovery;
      if (open?.gitFingerprint) await this.targetChanges.assertGitMetadataUnchanged(scopeLabel, open.gitFingerprint);
      return;
    }
    if (await this.targetChanges.hasStagedGitChanges()) {
      throw new RecoveryAnchorIntegrityError(
        `Refusing single-writer integration (${scopeLabel}): target Git repository has staged changes.`,
      );
    }
    const open = this.checkpoint.getState().openEpochRecovery;
    if (open && !await this.targetChanges.matchesSnapshotTree(open.integratedTreeOid)) {
      throw new RecoveryAnchorIntegrityError(`Canonical target drift before ${scopeLabel}; preserve operator edits and restore the durable integrated tree.`);
    }
    if (open?.gitFingerprint) {
      await this.targetChanges.assertGitMetadataUnchanged(scopeLabel, open.gitFingerprint);
    }
  }
}
