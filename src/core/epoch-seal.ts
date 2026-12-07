import { computeEpochPlanFingerprint, type CheckpointState, type OpenEpochRecoveryState } from './checkpoint.js';
import { RecoveryAnchorIntegrityError, type TransactionJournalEntry } from './target-change-set.js';
import { requireHistoricalProof } from './epoch-history.js';

export function requireCleanReceiptLineage(open: OpenEpochRecoveryState, excluded: ReadonlySet<string>): void {
  if (open.receipts.some(r => r.kind === 'task' && (r.stale || r.taskIds.some(id => excluded.has(id))) && r.baseTreeOid !== r.integratedTreeOid)) {
    throw new RecoveryAnchorIntegrityError('An orphaned or invalidated task contributed bytes to the integrated tree. Use --resume=epoch to rewind before continuing; the contaminated epoch cannot be sealed.');
  }
}

/** Validate the durable completion proof BEFORE publication, task accounting or WAL release. */
export function validateRecoveredEpoch(state: CheckpointState, entry: TransactionJournalEntry, epoch: number, readyDag: boolean): void {
  const quarantined = new Set(state.quarantinedTasks?.map(q => q.taskId));
  const fail = (): never => { throw new RecoveryAnchorIntegrityError(`Inconsistent final epoch proof for ${entry.scopeId}; keeping the WAL. Restore a matching pre-seal backup before resuming.`); };
  if (entry.taskIds.some(id => quarantined.has(id))) fail();
  const seal = entry.epochSeal;
  const open = state.openEpochRecovery;
  if (!seal) {
    if (readyDag || open?.receipts.some(r => r.kind === 'task')) fail();
    return;
  }
  const plan = state.frozenEpochPlan;
  const expected = plan?.find(e => e.index === epoch)?.taskIds.filter(id => !quarantined.has(id));
  const sameIds = (ids: string[]) => expected && expected.length === ids.length && new Set(ids).size === ids.length && ids.every(id => expected.includes(id));
  if (!plan || seal.epochIndex !== epoch || seal.planFingerprint !== computeEpochPlanFingerprint(plan) ||
      seal.candidateTreeOid !== entry.candidateTree || seal.integratedTreeOid !== entry.baselineTree ||
      !sameIds(entry.taskIds) || !sameIds(seal.receipts.map(r => r.taskId))) fail();
  if (!open) {
    const anchor = state.verifiedEpochAnchor;
    if (anchor?.epochIndex === epoch && anchor.treeOid === entry.candidateTree && anchor.planFingerprint === seal.planFingerprint &&
        entry.taskIds.every(id => state.completedTasks.includes(id))) return;
    if (entry.taskIds.length === 0 && anchor?.treeOid === seal.integratedTreeOid) return;
    return fail();
  }
  if (open.epochIndex !== epoch || open.planFingerprint !== seal.planFingerprint || open.integratedTreeOid !== seal.integratedTreeOid) fail();
  requireCleanReceiptLineage(open, quarantined);
  const history = requireHistoricalProof(state, epoch);
  if (seal.integratedTreeOid !== seal.candidateTreeOid && history.some(id => !seal.reverifiedTaskIds.includes(id))) fail();
  for (const proof of seal.receipts) {
    if (!open.receipts.some(r => r.kind === 'task' && !r.stale && r.epochIndex === epoch && r.planFingerprint === seal.planFingerprint &&
        r.receiptId === proof.receiptId && r.taskIds.includes(proof.taskId))) fail();
    if (seal.integratedTreeOid !== seal.candidateTreeOid && !seal.reverifiedTaskIds.includes(proof.taskId)) fail();
  }
}
