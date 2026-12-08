import {
  computeEpochPlanFingerprint,
  type CheckpointState,
  type IntegratedReceipt,
  type OpenEpochRecoveryState,
} from './checkpoint.js';
import { RecoveryAnchorIntegrityError, type TargetChangeSetManager, type TransactionJournalEntry } from './target-change-set.js';
import {
  analyzeReceiptDrift,
  authoredChangedPaths,
  EpochContractScope,
  historicalProof,
  isExcludableUnownedTestPath,
  reusableHistoricalInputs,
  touchesValidationInput,
} from './epoch-history.js';
import { filterSemanticChangedPaths, isDedicatedTestPath } from './production-diff.js';
import { proveUnwitnessedStubPreserved } from './stub-contract.js';
import { readJson } from '../util/fs.js';
import type { CompilationUnit, MigrationTask } from '../agents/types.js';
import type { LanguagePackOverrides } from '../languages/types.js';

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
export async function validateRecoveredEpoch(
  state: CheckpointState, entry: TransactionJournalEntry, epoch: number, readyDag: boolean,
  inputs: {
    targetRoot: string;
    tasksFile: string;
    targetChanges: TargetChangeSetManager;
    customPacks?: LanguagePackOverrides;
    targetLanguage?: string;
    hasBuildCommand?: boolean;
    loadUnits: () => Promise<CompilationUnit[]>;
  },
): Promise<void> {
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
  let cachedTasks: MigrationTask[] | undefined;
  let cachedScope: EpochContractScope | undefined;
  const ensureScope = async (): Promise<{ tasks: MigrationTask[]; scope: EpochContractScope }> => {
    if (!cachedTasks || !cachedScope) {
      cachedTasks = await readJson<MigrationTask[]>(inputs.tasksFile);
      cachedScope = new EpochContractScope(cachedTasks, inputs.targetRoot, inputs.customPacks, await inputs.loadUnits());
    }
    return { tasks: cachedTasks, scope: cachedScope };
  };
  const stubContracts = [...Object.values(state.verifiedEpochAnchor?.stubContracts ?? {}),
    ...(open?.receipts ?? []).flatMap(r => !r.stale && r.stubContract ? [r.stubContract] : [])];
  const sealedTasks = new Set([...state.completedTasks, ...entry.taskIds]);
  for (const stub of stubContracts) {
    if (!sealedTasks.has(stub.taskId) || seal.candidateTreeOid === stub.originTreeOid) continue;
    const check = seal.stubContractChecks?.[stub.taskId];
    if (stub.witness) {
      if (check?.originTreeOid !== stub.originTreeOid || check.verifierSha256 !== stub.witness.sha256) fail();
    } else {
      if (!check || check.originTreeOid !== stub.originTreeOid || check.verifierSha256 !== undefined) fail();
      const { tasks, scope } = await ensureScope();
      const stubTask = tasks.find(t => t.id === stub.taskId);
      if (!stubTask || !stubTask.name.startsWith('[stubs]')) return fail();
      const proof = await proveUnwitnessedStubPreserved({
        task: stubTask,
        originTreeOid: stub.originTreeOid,
        candidateTreeOid: seal.candidateTreeOid,
        targetRoot: inputs.targetRoot,
        targetLanguage: inputs.targetLanguage,
        hasBuildCommand: Boolean(inputs.hasBuildCommand),
        requireBuildCommand: true,
        targetChanges: inputs.targetChanges,
        scope,
        open,
        anchor: state.verifiedEpochAnchor,
        customPacks: inputs.customPacks,
      });
      if (!proof.preserved) fail();
    }
  }
  if (!open) {
    const anchor = state.verifiedEpochAnchor;
    if (anchor?.epochIndex === epoch && anchor.treeOid === entry.candidateTree && anchor.planFingerprint === seal.planFingerprint &&
        entry.taskIds.every(id => state.completedTasks.includes(id))) return;
    if (entry.taskIds.length || anchor?.treeOid !== seal.integratedTreeOid) return fail();
  } else {
    if (open.epochIndex !== epoch || open.planFingerprint !== seal.planFingerprint || open.integratedTreeOid !== seal.integratedTreeOid) fail();
    requireCleanReceiptLineage(open, quarantined);
  }
  const history = historicalProof(state, epoch, !entry.taskIds.length ? seal.integratedTreeOid : undefined);
  const changedAfterIntegration = seal.integratedTreeOid !== seal.candidateTreeOid;
  const postIntegrationDelta = changedAfterIntegration
    ? (await inputs.targetChanges.diffTrees(seal.integratedTreeOid, seal.candidateTreeOid)).allChanged
    : [];
  const semanticPostIntegrationDelta = changedAfterIntegration
    ? await filterSemanticChangedPaths(seal.integratedTreeOid, seal.candidateTreeOid, postIntegrationDelta, inputs.targetChanges)
    : [];
  const semanticProductionPostDelta = changedAfterIntegration && semanticPostIntegrationDelta.length > 0
    ? await (async () => {
        const { scope } = await ensureScope();
        return semanticPostIntegrationDelta.filter(
          p => !isExcludableUnownedTestPath(p, scope, open, state.verifiedEpochAnchor),
        );
      })()
    : [];
  const pending = changedAfterIntegration && semanticProductionPostDelta.length > 0 ? history.ids : history.deferred;
  const remaining = pending.filter(id => !seal.reverifiedTaskIds.includes(id));
  const unvalidatedInEpoch: Array<{ taskId: string; receipt: IntegratedReceipt }> = [];
  for (const proof of seal.receipts) {
    const receipt = open?.receipts.find(
      r => r.kind === 'task' && !r.stale && r.epochIndex === epoch && r.planFingerprint === seal.planFingerprint &&
        r.receiptId === proof.receiptId && r.taskIds.includes(proof.taskId),
    );
    if (!receipt) fail();
    if (seal.reverifiedTaskIds.includes(proof.taskId)) continue;
    if (changedAfterIntegration || receipt!.validatedTreeOid !== seal.candidateTreeOid) {
      unvalidatedInEpoch.push({ taskId: proof.taskId, receipt: receipt! });
    }
  }
  const regression = seal.workspaceRegression;
  if (remaining.length || unvalidatedInEpoch.length || regression) {
    const anchor = state.verifiedEpochAnchor;
    if (remaining.length && !anchor) return fail();
    const { tasks, scope } = await ensureScope();
    const allowedRegressionIds = new Set([...remaining, ...unvalidatedInEpoch.map(u => u.taskId)]);
    const covered = new Set(regression?.taskIds);
    if (regression) {
      const snap = state.subflowCheckpoints?.['phase-4']?.snapshot;
      const output = snap?.executionOutputs[`${snap.flowId}/epoch-${epoch}-test-check`];
      const testCheckAttested = Boolean(
        output && typeof output === 'object' &&
        'success' in output && output.success === true &&
        'workspaceTestTreeOid' in output && output.workspaceTestTreeOid === regression.treeOid,
      );
      const sealRecoveryAttested = Boolean(
        open?.epochIndex === epoch &&
        open.sealWorkspaceTestTreeOid === regression.treeOid &&
        open.sealWorkspaceTestTreeOid === seal.candidateTreeOid,
      );
      if (
        regression.treeOid !== seal.candidateTreeOid ||
        (!testCheckAttested && !sealRecoveryAttested) ||
        covered.size !== regression.taskIds.length ||
        regression.taskIds.some(id => !allowedRegressionIds.has(id))
      ) fail();
    }
    const byId = new Map(tasks.map(t => [t.id, t]));
    const hasUnownedProductionPostDelta = semanticProductionPostDelta.some(
      p => scope.hasUnownedPath([p]),
    );
    if (remaining.length) {
      const anchorDelta = (await inputs.targetChanges.diffTrees(anchor!.treeOid, seal.candidateTreeOid)).allChanged;
      const semanticAnchorDelta = await filterSemanticChangedPaths(anchor!.treeOid, seal.candidateTreeOid, anchorDelta, inputs.targetChanges);
      const preSealAnchorDelta = anchor!.treeOid === seal.integratedTreeOid
        ? []
        : (await inputs.targetChanges.diffTrees(anchor!.treeOid, seal.integratedTreeOid)).allChanged;
      const anchorDrift = analyzeReceiptDrift(open, anchor!.treeOid, seal.integratedTreeOid, preSealAnchorDelta, scope);
      const semanticPostSet = new Set(semanticProductionPostDelta);
      const wiringOnlyFromAnchor = new Set(
        anchorDrift.hasUnsafeDrift
          ? []
          : anchorDrift.wiringOnlyPaths.filter(p => !semanticPostSet.has(p)),
      );
      const hasUnownedProductionAnchorDelta = semanticAnchorDelta.some(
        p => !wiringOnlyFromAnchor.has(p) && scope.hasUnownedPath([p]) && !isDedicatedTestPath(p),
      );
      const affected = scope.affected(semanticAnchorDelta, anchor!.validationInputs);
      const reusable = await reusableHistoricalInputs(anchor!.validationInputs, seal.candidateTreeOid, inputs.targetChanges);
      for (const id of remaining) {
        const task = byId.get(id);
        const anchorInputPaths = anchor!.validationInputs?.[id]?.paths;
        const directAnchorOverlap =
          scope.ownsOrUsesFacade(id, semanticAnchorDelta) ||
          (anchorInputPaths !== undefined && touchesValidationInput(anchorInputPaths, semanticAnchorDelta));
        if (
          !task ||
          task.name.startsWith('[stubs]') ||
          scope.hasUnknownOwnership(id) ||
          hasUnownedProductionAnchorDelta ||
          hasUnownedProductionPostDelta ||
          directAnchorOverlap ||
          (!covered.has(id) && (affected.has(id) || (!reusable.has(id) && seal.candidateTreeOid !== anchor!.treeOid)))
        ) {
          fail();
        }
      }
    }
    const inEpochDeltas = new Map<string, string[]>();
    for (const { taskId, receipt } of unvalidatedInEpoch) {
      const task = byId.get(taskId);
      if (!task || task.name.startsWith('[stubs]') || !receipt.validatedTreeOid) fail();
      if (scope.hasUnknownOwnership(taskId) || hasUnownedProductionPostDelta) fail();
      // Direct semantic post-integration edits to this task's own target/facade/authored/validation
      // paths MUST be in reverifiedTaskIds rather than attested solely by workspaceRegression.
      const directPostOverlap =
        semanticProductionPostDelta.length > 0 &&
        (
          scope.ownsOrUsesFacade(taskId, semanticProductionPostDelta) ||
          touchesValidationInput(authoredChangedPaths(receipt), semanticProductionPostDelta) ||
          (receipt.validationPaths !== undefined && touchesValidationInput(receipt.validationPaths, semanticProductionPostDelta))
        );
      if (directPostOverlap) fail();
      if (receipt.validatedTreeOid !== seal.integratedTreeOid) {
        let preSealDelta = inEpochDeltas.get(receipt.validatedTreeOid!);
        if (!preSealDelta) {
          preSealDelta = (await inputs.targetChanges.diffTrees(receipt.validatedTreeOid!, seal.integratedTreeOid)).allChanged;
          inEpochDeltas.set(receipt.validatedTreeOid!, preSealDelta);
        }
        if (receipt.validationPaths && !touchesValidationInput(receipt.validationPaths, preSealDelta) && !changedAfterIntegration) {
          continue;
        }
        const preSealDirectOverlap =
          scope.ownsOrUsesFacade(taskId, preSealDelta) ||
          touchesValidationInput(authoredChangedPaths(receipt), preSealDelta) ||
          (receipt.validationPaths !== undefined && touchesValidationInput(receipt.validationPaths, preSealDelta));
        if (preSealDirectOverlap) fail();
      }
      if (!covered.has(taskId)) fail();
    }
  }
}
