import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import pLimit from 'p-limit';
import type { CheckpointManager, IntegratedReceipt } from './checkpoint.js';
import {
  RecoveryAnchorIntegrityError,
  isPathInsideRoot,
  type TargetChangeSetManager,
  type TransactionCompletionRef,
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

export interface IntegrationCandidate {
  taskId: string;
  epochIndex: number;
  planFingerprint: string;
  /** Pinned shadow-Git tree OID the worker started from. */
  baseTreeOid: string;
  /** Shadow-Git tree OID produced in the worker's private workspace. */
  candidateTreeOid: string;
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
  ) => Promise<{ ok: boolean; error?: string }>;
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

function entriesEqual(a: TreeEntry | undefined, b: TreeEntry | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.mode === b.mode && a.sha === b.sha;
}

function normalizeDeclaredPaths(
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
  private readonly verifyTmpRoot: string;

  constructor(
    private readonly targetRoot: string,
    stateDir: string,
    private readonly targetChanges: TargetChangeSetManager,
    private readonly checkpoint: CheckpointManager,
  ) {
    this.verifyTmpRoot = resolve(stateDir, 'integrator-verify');
  }

  /**
   * Integrate a validated worker's candidate shadow-Git tree into the current
   * canonical integrated tree under the single-writer mutex.
   */
  async integrate(candidate: IntegrationCandidate): Promise<IntegrationOutcome> {
    return this.writeMutex(() => this.integrateLocked(candidate));
  }

  /**
   * Execute an exclusive serial broad repair/resolver mutation directly on the
   * canonical target (allowed to touch shared barrels / same-unit siblings),
   * compute impacted prior receipts in the open epoch so they are rechecked,
   * and journal the updated integrated tree without advancing user Git HEAD.
   */
  async runExclusiveRepair(options: {
    epochIndex: number;
    planFingerprint: string;
    repairId: string;
    taskIds: readonly string[];
    executionRefs: TransactionCompletionRef[];
    mutate: (canonicalTargetDir: string) => Promise<void>;
    syncModuleWiring?: (canonicalTargetDir: string) => Promise<void>;
  }): Promise<ExclusiveRepairResult> {
    return this.writeMutex(async () => {
      await this.assertCanonicalTargetSafe(`exclusive-repair-${options.repairId}`);
      const repairScopeId = `phase-4-epoch-${options.epochIndex}-repair-${options.repairId}`;
      const baselineGitFp = await this.targetChanges.captureGitMetadataFingerprint();
      const walEntry = await this.targetChanges.begin(repairScopeId, {
        taskIds: [...new Set(options.taskIds)],
        completionRef: options.executionRefs[0],
      });
      const previousTreeOid = walEntry.baselineTree;

      let accepted;
      try {
        await options.mutate(this.targetRoot);
        if (options.syncModuleWiring) {
          await options.syncModuleWiring(this.targetRoot);
        }
        await this.targetChanges.assertGitMetadataUnchanged(repairScopeId, baselineGitFp);
        accepted = await this.targetChanges.accept(repairScopeId, {
          completionRef: options.executionRefs[0],
        });
      } catch (err) {
        const entry = await this.targetChanges.getJournalEntry(repairScopeId);
        if (entry?.status === 'active') {
          await this.targetChanges.rollback(repairScopeId);
        }
        throw err;
      }

      const newTreeOid = accepted.candidateTree;
      const changedSet = new Set(accepted.changedPaths);
      const repairTaskSet = new Set(options.taskIds);

      // Identify existing open-epoch receipts impacted by this broad repair and mark them stale
      const open = this.checkpoint.getState().openEpochRecovery;
      const impactedReceiptIds: string[] = [];
      const impactedTaskIds = new Set<string>();
      if (open && open.epochIndex === options.epochIndex) {
        for (const existing of open.receipts) {
          if (existing.stale) continue;
          const overlapsPath = existing.changedPaths.some(p => changedSet.has(p));
          const overlapsTask = existing.taskIds.some(id => repairTaskSet.has(id));
          if (overlapsPath || overlapsTask) {
            impactedReceiptIds.push(existing.receiptId);
            for (const id of existing.taskIds) impactedTaskIds.add(id);
          }
        }
      }

      if (impactedReceiptIds.length > 0) {
        await this.checkpoint.invalidateIntegratedReceipts(impactedReceiptIds, options.repairId);
      }

      const receipt: IntegratedReceipt = {
        receiptId: repairScopeId,
        kind: 'task',
        epochIndex: options.epochIndex,
        planFingerprint: options.planFingerprint,
        baseTreeOid: previousTreeOid,
        integratedTreeOid: newTreeOid,
        changedPaths: accepted.changedPaths,
        taskIds: [...new Set(options.taskIds)],
        executionRefs: options.executionRefs,
        recordedAt: new Date().toISOString(),
      };
      await this.checkpoint.recordIntegratedReceipt(receipt, { gitFingerprint: baselineGitFp });
      for (const ref of options.executionRefs) {
        await this.checkpoint.recordCompletedExecution(ref);
      }
      await this.targetChanges.release(repairScopeId);

      return {
        previousIntegratedTreeOid: previousTreeOid,
        newIntegratedTreeOid: newTreeOid,
        changedPaths: accepted.changedPaths,
        impactedReceiptIds,
        impactedTaskIds: [...impactedTaskIds].sort(),
        receipt,
      };
    });
  }

  private async integrateLocked(candidate: IntegrationCandidate): Promise<IntegrationOutcome> {
    const scopeLabel = `integrate-epoch-${candidate.epochIndex}-${candidate.taskId}`;
    await this.assertCanonicalTargetSafe(scopeLabel);

    const baselineGitFp = await this.targetChanges.captureGitMetadataFingerprint();
    const currentIntegratedTreeOid = await this.targetChanges.captureSnapshotTree();

    const [baseEntries, candidateEntries, currentEntries] = await Promise.all([
      this.targetChanges.getTreeEntries(candidate.baseTreeOid),
      this.targetChanges.getTreeEntries(candidate.candidateTreeOid),
      this.targetChanges.getTreeEntries(currentIntegratedTreeOid),
    ]);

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
        if (candidate.baseTreeOid !== currentIntegratedTreeOid) {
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
    const conflictingPaths: string[] = [];
    for (const relPath of workerChangedPaths) {
      if (!entriesEqual(baseEntries.get(relPath), currentEntries.get(relPath))) {
        conflictingPaths.push(relPath);
      }
    }
    if (conflictingPaths.length > 0) {
      return {
        status: 'conflict',
        reason: `Concurrent sibling already modified path(s) [${conflictingPaths.join(', ')}] since base tree ${candidate.baseTreeOid.slice(0, 12)}.`,
        conflictingPaths,
        currentIntegratedTreeOid,
      };
    }

    // 4. Compose combined shadow-Git tree preserving ALL concurrent sibling changes
    const combinedEntries = new Map<string, TreeEntry>(currentEntries);
    for (const relPath of workerChangedPaths) {
      const nextEntry = candidateEntries.get(relPath);
      if (nextEntry) {
        combinedEntries.set(relPath, nextEntry);
      } else {
        combinedEntries.delete(relPath);
      }
    }
    const combinedTreeOid = await this.targetChanges.writeTreeFromEntries(combinedEntries);

    // 5. Check whether base drifted or verified reads cannot be proven disjoint
    const driftedPaths = await this.computeDriftedPaths(baseEntries, currentEntries);
    let revalidated = false;
    const needsRevalidation =
      driftedPaths.length > 0 &&
      (() => {
        if (candidate.verifiedReadPaths === undefined) {
          // Impact/reads cannot be proven -> must revalidate on combined tree
          return true;
        }
        const readSet = normalizeDeclaredPaths(this.targetRoot, candidate.verifiedReadPaths);
        return driftedPaths.some(dp => readSet.has(dp));
      })();

    const requiresUnknownRevalidation = hasUnknownOwnership && unknownPolicy === 'exclusive-revalidate' && workerChangedPaths.length > 0;

    if (needsRevalidation || requiresUnknownRevalidation) {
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

      const checkDir = join(this.verifyTmpRoot, `check-${randomUUID().slice(0, 8)}`);
      await mkdir(checkDir, { recursive: true });
      try {
        await this.targetChanges.materializeTreeToDirectory(combinedTreeOid, checkDir);
        const check = await candidate.revalidateCombinedTree(combinedTreeOid, checkDir);
        if (!check.ok) {
          return {
            status: 'stale-revalidation-failed',
            reason: check.error ?? 'Combined-tree revalidation failed after concurrent sibling drift.',
            currentIntegratedTreeOid,
            driftedPaths,
          };
        }
        revalidated = true;
      } finally {
        await rm(checkDir, { recursive: true, force: true });
      }
    }

    // 6. Write-ahead journal (WAL) around canonical target promotion:
    //    begin('active') -> restore combined tree + deterministic runtime module wiring ->
    //    accept('accepted') -> recordIntegratedReceipt + recordCompletedExecution -> release().
    //    A crash mid-restore rolls back to baselineTree; a crash after accept() before receipt
    //    recording recovers idempotently and exactly once on startup.
    const integrationScopeId = `phase-4-epoch-${candidate.epochIndex}-task-${candidate.taskId}`;
    const primaryRef = candidate.executionRefs[0];
    await this.targetChanges.begin(integrationScopeId, {
      taskIds: [candidate.taskId],
      ...(primaryRef ? { executionScopePrefix: primaryRef.executionId, completionRef: primaryRef } : {}),
    });

    let accepted;
    try {
      await this.targetChanges.restoreSnapshotTree(combinedTreeOid);
      if (candidate.syncModuleWiring) {
        await candidate.syncModuleWiring(this.targetRoot);
      }
      await this.targetChanges.assertGitMetadataUnchanged(scopeLabel, baselineGitFp);
      accepted = await this.targetChanges.accept(integrationScopeId, {
        ...(primaryRef ? { completionRef: primaryRef } : {}),
      });
    } catch (err) {
      const entry = await this.targetChanges.getJournalEntry(integrationScopeId);
      if (entry?.status === 'active') {
        await this.targetChanges.rollback(integrationScopeId);
      }
      throw err;
    }

    const finalIntegratedTreeOid = accepted.candidateTree;
    const receipt: IntegratedReceipt = {
      receiptId: integrationScopeId,
      kind: 'task',
      epochIndex: candidate.epochIndex,
      planFingerprint: candidate.planFingerprint,
      baseTreeOid: accepted.baselineTree,
      integratedTreeOid: finalIntegratedTreeOid,
      changedPaths: accepted.changedPaths,
      taskIds: [candidate.taskId],
      executionRefs: candidate.executionRefs,
      recordedAt: new Date().toISOString(),
    };
    await this.checkpoint.recordIntegratedReceipt(receipt, { gitFingerprint: baselineGitFp });
    for (const ref of candidate.executionRefs) {
      await this.checkpoint.recordCompletedExecution(ref);
    }
    await this.targetChanges.release(integrationScopeId);

    return {
      status: 'integrated',
      receipt,
      baseTreeOid: candidate.baseTreeOid,
      previousIntegratedTreeOid: currentIntegratedTreeOid,
      newIntegratedTreeOid: finalIntegratedTreeOid,
      changedPaths: accepted.changedPaths,
      revalidated,
    };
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

  private async assertCanonicalTargetSafe(scopeLabel: string): Promise<void> {
    if (await this.targetChanges.hasStagedGitChanges()) {
      throw new RecoveryAnchorIntegrityError(
        `Refusing single-writer integration (${scopeLabel}): target Git repository has staged changes.`,
      );
    }
    const open = this.checkpoint.getState().openEpochRecovery;
    if (open?.gitFingerprint) {
      await this.targetChanges.assertGitMetadataUnchanged(scopeLabel, open.gitFingerprint);
    }
  }
}
