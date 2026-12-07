import { computeEpochPlanFingerprint, type CheckpointState } from './checkpoint.js';
import { RecoveryAnchorIntegrityError } from './target-change-set.js';

export function historicalTaskIds(state: CheckpointState, epochIndex: number): string[] {
  if (!state.completedTasks.length) return [];
  const anchor = state.verifiedEpochAnchor, plan = state.frozenEpochPlan;
  const current = new Set(plan?.find(e => e.index === epochIndex)?.taskIds);
  const ids = state.completedTasks.filter(id => !current.has(id));
  if (!ids.length) return [];
  const prior = new Set(plan?.filter(ep => ep.index < epochIndex && ep.index <= (anchor?.epochIndex ?? -1)).flatMap(ep => ep.taskIds));
  if (!anchor || !plan || anchor.planFingerprint !== computeEpochPlanFingerprint(plan) || ids.some(id => !prior.has(id))) {
    throw new RecoveryAnchorIntegrityError('Missing verified history for previously completed tasks. Restore a matching frozen plan and boundary before dispatch.');
  }
  return [...new Set(ids)].sort();
}

/** Historical completion proves the verified boundary, not every later open-epoch tree. */
export function requireHistoricalProof(state: CheckpointState, epochIndex: number): string[] {
  const ids = historicalTaskIds(state, epochIndex);
  if (!ids.length) return ids;
  const open = state.openEpochRecovery;
  if (open?.epochIndex === epochIndex && open.epochBaselineTreeOid === state.verifiedEpochAnchor?.treeOid &&
      (open.integratedTreeOid === open.epochBaselineTreeOid || (open.historicalValidation?.treeOid === open.integratedTreeOid &&
        ids.every(id => open.historicalValidation!.taskIds.includes(id))))) return ids;
  throw new RecoveryAnchorIntegrityError('Historical task parity is not proven on this integrated tree; use --resume=epoch to rewind and revalidate before releasing dependents.');
}
