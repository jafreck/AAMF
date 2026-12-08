import { randomUUID } from 'node:crypto';
import { computeEpochPlanFingerprint, type CheckpointManager, type IntegratedReceipt, type OpenEpochRecoveryState } from './checkpoint.js';
import { provisionalReceipt } from './single-writer-integrator.js';
import { assertHistoricalPartition, historicalTaskIds } from './epoch-history.js';
import { RecoveryAnchorIntegrityError, type TargetChangeSetManager } from './target-change-set.js';
import { isSyncEpochFlowId, SYNC_EPOCH_FLOW_ID } from '../flow/phase-registry.js';
import type { EpochTip, NativeGitRun } from './native-git-run.js';

/** Git moves first. A crash can leave Cadre behind an integration, never the other way round. */
export async function replayGitEpoch(checkpoint: CheckpointManager, changes: TargetChangeSetManager, tip: EpochTip): Promise<void> {
  const native = changes.nativeGit!;
  const state = checkpoint.getState(), plan = state.frozenEpochPlan;
  const verified = await native.verified();
  if (!plan || tip.plan !== computeEpochPlanFingerprint(plan) || tip.verifiedCommit !== verified.commit ||
      !state.verifiedEpochAnchor || state.verifiedEpochAnchor.treeOid !== verified.tree || state.verifiedEpochAnchor.planFingerprint !== tip.plan ||
      state.verifiedEpochAnchor.gitFingerprint?.headSha !== verified.commit) {
    throw new RecoveryAnchorIntegrityError('Git epoch does not match the frozen plan and verified checkpoint boundary.');
  }
  const entries = await native.integrations(tip);
  if (!state.openEpochRecovery) {
    await checkpoint.initializeOpenEpoch({ epochIndex: tip.epoch, planFingerprint: tip.plan, epochBaselineTreeOid: verified.tree,
      gitFingerprint: await changes.captureGitMetadataFingerprint(), gitGeneration: tip.generation,
      gitIntegratedCommit: entries[0]?.parent ?? tip.commit });
  }
  const open = state.openEpochRecovery!;
  const marker = entries[0]?.parent ?? tip.commit;
  const prefix = open.gitIntegratedCommit === marker ? 0 : entries.findIndex(r => r.commit === open.gitIntegratedCommit) + 1;
  if (open.epochIndex !== tip.epoch || open.gitGeneration !== tip.generation || open.planFingerprint !== tip.plan ||
      open.epochBaselineTreeOid !== verified.tree || (!prefix && open.gitIntegratedCommit !== marker) ||
      open.integratedTreeOid !== (prefix ? entries[prefix - 1]!.entry.candidateTree : verified.tree)) {
    throw new RecoveryAnchorIntegrityError('Checkpoint is not a prefix of the Git integration history. No work was released.');
  }
  const commits = new Map(entries.slice(0, prefix).map(r => [r.commit, r.entry]));
  for (const cached of open.receipts) {
    const entry = cached.gitCommit && commits.get(cached.gitCommit);
    if (!entry || cached.receiptId !== entry.scopeId || cached.integratedTreeOid !== entry.candidateTree) {
      throw new RecoveryAnchorIntegrityError(`Unproven checkpoint receipt ${cached.receiptId}; refusing to skip its task.`);
    }
  }
  const epoch = plan.find(e => e.index === tip.epoch);
  if (!epoch) throw new RecoveryAnchorIntegrityError('Git epoch is outside the frozen plan.');
  const members = new Set(epoch.taskIds), receipts = new Map<string, IntegratedReceipt>();
  const historyIds = historicalTaskIds(state, tip.epoch);
  let history: OpenEpochRecoveryState['historicalValidation'];
  for (const { entry, commit } of entries) {
    const intent = entry.provisional!;
    if (entry.taskIds.some(id => !members.has(id)) || intent.executionRefs.some(ref => !isSyncEpochFlowId(ref.flowId))) {
      throw new RecoveryAnchorIntegrityError('Foreign task or execution reference in Git integration history.');
    }
    if (intent.kind === 'repair') {
      for (const receipt of receipts.values()) if (receipt.kind === 'task' && !receipt.stale) {
        receipt.stale = true;
        receipt.invalidatedByRepairId = intent.repairId;
      }
      history = undefined;
    } else {
      const taskIds = intent.historicalTaskIds ?? [], deferred = intent.deferredHistoricalTaskIds ?? [];
      assertHistoricalPartition(historyIds, taskIds, deferred);
      history = { treeOid: intent.intendedTree, taskIds, ...(deferred.length ? { deferredTaskIds: deferred } : {}) };
    }
    for (const id of intent.revalidatedReceiptIds ?? []) {
      const prior = receipts.get(id)!;
      prior.validatedTreeOid = intent.intendedTree;
      delete prior.validationPaths;
    }
    receipts.set(entry.scopeId, provisionalReceipt(entry, intent, commit));
  }
  // The checkpoint is a projection, not independent evidence for a read set, stub signature or release.
  open.receipts = [...receipts.values()];
  open.integratedTaskIds = [...new Set(open.receipts.filter(r => !r.stale).flatMap(r => r.taskIds))].sort();
  open.gitIntegratedCommit = tip.commit;
  open.integratedTreeOid = tip.tree;
  open.historicalValidation = history;
  delete open.sealWorkspaceTestTreeOid;
  state.acceptedWorkingTreeOid = entries.length ? tip.tree : undefined;
  await checkpoint.save(state);
  for (const receipt of open.receipts) {
    if (!receipt.stale) for (const ref of receipt.executionRefs) {
      if (!checkpoint.hasCompletedExecution(ref)) await checkpoint.recordCompletedExecution(ref);
    }
  }
}

/** Rewind changes only the private ref. Its generation fences late workers and saved candidates. */
export async function rewindGitEpoch(checkpoint: CheckpointManager, native: NativeGitRun, tip: EpochTip | undefined): Promise<void> {
  const state = checkpoint.getState(), open = state.openEpochRecovery;
  if (!open) throw new RecoveryAnchorIntegrityError('No matching open epoch checkpoint for Git rewind.');
  if (!open.rewindPending) {
    if (!tip || tip.generation !== open.gitGeneration || tip.epoch !== open.epochIndex || tip.plan !== open.planFingerprint) {
      throw new RecoveryAnchorIntegrityError('Open epoch generation changed before rewind.');
    }
    open.rewindPending = true;
    open.rewindOperationId = randomUUID();
    await checkpoint.save(state);
  }
  if (tip) {
    if (tip.generation !== open.gitGeneration || tip.epoch !== open.epochIndex || tip.plan !== open.planFingerprint) {
      throw new RecoveryAnchorIntegrityError('Refusing to rewind a different Git epoch generation.');
    }
    await native.rewind(tip, open.rewindOperationId!);
  }
  const anchor = state.verifiedEpochAnchor, verified = await native.verified();
  if (!anchor || verified.tree !== anchor.treeOid || verified.commit !== anchor.gitFingerprint?.headSha) {
    throw new RecoveryAnchorIntegrityError('Verified branch changed while abandoning the open epoch.');
  }
  await checkpoint.invalidateOpenEpochScope({
    epochIndex: open.epochIndex, flowId: SYNC_EPOCH_FLOW_ID,
    taskIds: state.frozenEpochPlan!.find(e => e.index === open.epochIndex)!.taskIds,
    extraExecutionPrefixes: open.receipts.flatMap(r => r.executionRefs.map(ref => ref.executionId)),
  });
}
