/**
 * User-visible Git publication helpers, strictly separated from durable
 * transaction acceptance.
 *
 * Only the runtime publishes commits, and only after a validation unit's
 * transaction has been durably accepted in the native Git transaction journal.
 * Publication advances the local migration branch via `NativeGitRun` without
 * touching the operator's checkout or index.
 */

import type {
  TransactionAcceptResult,
  EpochSeal,
  TransactionCompletionRef,
} from '../../core/target-change-set.js';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseId } from '../phases.js';

export class GitPublicationError extends Error {
  constructor(
    public readonly scopeId: string,
    message: string,
  ) {
    super(
      `Git publication failed for already-accepted transaction "${scopeId}": ${message}. ` +
      'Accepted changes are preserved on disk; resolve the Git repository issue and resume to complete publication.',
    );
    this.name = 'GitPublicationError';
  }
}

export async function ensureGitRepositoryReady(
  ctx: MigrationFlowContext,
): Promise<void> {
  await ctx.targetChanges.nativeGit.verified();
}

/**
 * Publish a durably accepted transaction as a verified commit on the
 * run's native Git migration branch.
 *
 * Idempotent across crash recovery: if the journal already records
 * `status === 'published'`, no duplicate commit is created.
 */
export async function publishAcceptedTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  options?: { commitMessage?: string; allowEmpty?: boolean },
): Promise<string | undefined> {
  return ctx.gitLimiter(async () => {
    const entry = await ctx.targetChanges.getJournalEntry(scopeId);
    if (!entry) {
      throw new GitPublicationError(scopeId, 'transaction journal entry not found');
    }
    if (entry.status === 'active') {
      throw new GitPublicationError(scopeId, 'refusing to publish an unaccepted transaction');
    }
    if (entry.status === 'published') {
      return entry.publication?.publishedCommitSha;
    }

    const commitMessage = options?.commitMessage ?? entry.publication?.commitMessage;
    if (!commitMessage) {
      throw new GitPublicationError(scopeId, 'missing commit message for accepted publication');
    }
    try {
      const native = ctx.targetChanges.nativeGit;
      if (!entry.candidateTree || entry.targetPath !== native.controlDir) {
        throw new GitPublicationError(scopeId, 'unbound native transaction');
      }
      const receipt = { ...entry };
      delete receipt.targetPath; // The delivery history must not expose absolute paths on the operator's machine.
      const commit = await native.publishVerified(receipt);
      await native.attachWorktree(native.controlDir, entry.candidateTree, commit);
      await ctx.targetChanges.markPublished(scopeId, commit, await ctx.targetChanges.captureGitMetadataFingerprint());
      ctx.logger.info(`Published accepted Git tree (${commit}): ${commitMessage}`);
      return commit;
    } catch (err) {
      if (err instanceof GitPublicationError) throw err;
      throw new GitPublicationError(scopeId, err instanceof Error ? err.message : String(err));
    }
  });
}

/**
 * Complete the acceptance -> optional publication -> completion checkpoint ->
 * durable Cadre execution reconciliation -> release protocol for a validated
 * transaction.
 *
 * Safely idempotent when the journal has already been released AND the
 * transaction's tasks/phase/execution node are already durably recorded as
 * completed in the checkpoint; still fails closed when an unaccepted or
 * incomplete transaction is unexpectedly missing.
 */
export async function finalizeAcceptedTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  options: {
    commitMessage: string;
    allowEmpty?: boolean;
    publish?: boolean;
    onBeforeRelease?: (accepted: TransactionAcceptResult) => Promise<void>;
    completionRef?: TransactionCompletionRef;
    isAlreadyCompleted?: () => boolean;
    diffBaselineTree?: string;
    validatedTaskIds?: string[];
    epochSeal?: EpochSeal;
  },
): Promise<TransactionAcceptResult | undefined> {
  const existingEntry = await ctx.targetChanges.getJournalEntry(scopeId);
  if (!existingEntry) {
    const alreadyCompleted = Boolean(options.isAlreadyCompleted?.())
      || Boolean(options.completionRef && ctx.checkpoint.hasCompletedExecution(options.completionRef));
    if (alreadyCompleted) {
      if (options.completionRef && !ctx.checkpoint.hasCompletedExecution(options.completionRef)) {
        await ctx.checkpoint.recordCompletedExecution(options.completionRef);
      }
      ctx.logger.debug(
        `Target transaction ${scopeId} is already durably finalized and released; skipping duplicate finalization`,
      );
      return undefined;
    }
  }

  const resolvedCompletionRef = options.completionRef ?? existingEntry?.completionRef;
  const shouldPublish = options.publish ?? true;
  const accepted = await ctx.targetChanges.accept(
    scopeId,
    {
      ...(shouldPublish
        ? { publish: { commitMessage: options.commitMessage, allowEmpty: options.allowEmpty ?? false } }
        : {}),
      ...(resolvedCompletionRef ? { completionRef: resolvedCompletionRef } : {}),
      ...(options.diffBaselineTree ? { diffBaselineTree: options.diffBaselineTree } : {}),
      validatedTaskIds: options.validatedTaskIds,
      epochSeal: options.epochSeal,
    },
  );
  if (shouldPublish) {
    await publishAcceptedTransaction(ctx, scopeId, {
      commitMessage: options.commitMessage,
      allowEmpty: options.allowEmpty ?? false,
    });
  }
  if (options.onBeforeRelease) {
    await options.onBeforeRelease(accepted);
  }
  if (resolvedCompletionRef) {
    await ctx.checkpoint.recordCompletedExecution(resolvedCompletionRef);
  }
  await ctx.targetChanges.release(scopeId);
  return accepted;
}

export async function finalizePhaseTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  phase: PhaseId,
  description: string,
  onBeforeRelease?: (accepted: TransactionAcceptResult) => Promise<void>,
  completionRef?: TransactionCompletionRef,
): Promise<TransactionAcceptResult | undefined> {
  return finalizeAcceptedTransaction(ctx, scopeId, {
    commitMessage: `aamf: phase ${phase} - ${description}`,
    allowEmpty: false,
    onBeforeRelease,
    completionRef,
    isAlreadyCompleted: () => ctx.checkpoint.getCompletedPhases().includes(phase),
  });
}

export async function finalizeEpochTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  epochIndex: number,
  taskIds: string[],
  onBeforeRelease?: (accepted: TransactionAcceptResult) => Promise<void>,
  completionRef?: TransactionCompletionRef,
  options?: { diffBaselineTree?: string; epochSeal?: EpochSeal },
): Promise<TransactionAcceptResult | undefined> {
  const taskList = taskIds.join(', ');
  return finalizeAcceptedTransaction(ctx, scopeId, {
    commitMessage: `aamf: epoch ${epochIndex} — ${taskIds.length} task(s) [${taskList}]`,
    allowEmpty: false,
    onBeforeRelease,
    completionRef,
    diffBaselineTree: options?.diffBaselineTree,
    validatedTaskIds: taskIds,
    epochSeal: options?.epochSeal,
    isAlreadyCompleted: () => {
      if (taskIds.length === 0) return false;
      const completed = new Set(ctx.checkpoint.getState().completedTasks);
      return taskIds.every(id => completed.has(id));
    },
  });
}
