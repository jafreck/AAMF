import { computeEpochPlanFingerprint, type CheckpointState, type OpenEpochRecoveryState } from './checkpoint.js';
import { RecoveryAnchorIntegrityError, type TransactionJournalEntry } from './target-change-set.js';
import { requireHistoricalProof } from './epoch-history.js';
import { readJson } from '../util/fs.js';
import type { MigrationTask } from '../agents/types.js';

/** Older seals had only a build-based historical stub flag. It cannot be
 * upgraded to signature evidence on a different tree during startup. */
export async function checkLegacyStubSeal(state: CheckpointState, entry: TransactionJournalEntry, tasksFile: string): Promise<void> {
  const seal = entry.epochSeal;
  if (!seal || seal.stubContractChecks !== undefined) return;
  const tasks = await readJson<MigrationTask[]>(tasksFile);
  const ids = new Set([...entry.taskIds, ...state.completedTasks]);
  const byId = new Map(tasks.map(t => [t.id, t]));
  for (const id of ids) {
    const task = byId.get(id);
    if (!task) throw new RecoveryAnchorIntegrityError(`Missing frozen definition for ${id} in legacy seal; restore the matching plan.`);
    if (!task.name.startsWith('[stubs]')) continue;
    const receipt = state.openEpochRecovery?.receipts.find(r => !r.stale && r.kind === 'task' && r.taskIds.includes(id));
    const anchor = state.verifiedEpochAnchor;
    const origin = receipt?.stubContract?.originTreeOid ?? receipt?.integratedTreeOid ?? anchor?.stubContracts?.[id]?.originTreeOid ??
      (anchor && state.frozenEpochPlan?.find(e => e.taskIds.includes(id))?.index === anchor.epochIndex ? anchor.treeOid : undefined);
    if (origin !== seal.candidateTreeOid) throw new RecoveryAnchorIntegrityError(
      `Legacy seal has no compiler/consumer proof for historical stub ${id} on its candidate. Restore the pre-seal checkpoint/target and resume from a verified boundary.`,
    );
  }
}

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
  const stubContracts = [...Object.values(state.verifiedEpochAnchor?.stubContracts ?? {}),
    ...(open?.receipts ?? []).flatMap(r => !r.stale && r.stubContract ? [r.stubContract] : [])];
  const sealedTasks = new Set([...state.completedTasks, ...entry.taskIds]);
  for (const stub of stubContracts) {
    if (!sealedTasks.has(stub.taskId) || seal.candidateTreeOid === stub.originTreeOid) continue;
    const check = seal.stubContractChecks?.[stub.taskId];
    if (!stub.witness || check?.originTreeOid !== stub.originTreeOid || check.verifierSha256 !== stub.witness.sha256) fail();
  }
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
