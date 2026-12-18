/**
 * Crash reconciliation, safe-point rewind/recovery, publication ref repair,
 * and generation-scoped unit WIP checkpoints for `GitWorkspaceRepo`.
 *
 * @module workspace/git/reconcile
 */

import {
  UnitWipStateSchema,
  type PromotionReceipt,
  type SafePointKind,
  type SafePointRecord,
  type UnitCertificate,
  type UnitWipState,
} from '../../spec/contracts.js';
import { bestEffortCleanup } from '../../util/error-policy.js';
import type { RecoveryIntent, RunLedger, UnitWipCheckpoint } from '../run-ledger.js';
import { publish } from '../publication-gateway.js';
import {
  LedgerDivergenceError,
  unitCertificateFromPublication,
  type FaultInjector,
  type PromoteRequest,
  type PromoteResult,
  type ReconcileResult,
} from './receipts.js';

export interface GitReconcileHost {
  readonly runId: string;
  readonly runRefPrefix: string;
  readonly integrationRef: string;
  readonly faultInjector?: FaultInjector;
  safePointRef(name: string): string;
  unitRef(unitId: string): string;
  unitWipRef(unitId: string, generation: number): string;
  ensureRepository(): Promise<string>;
  getRef(ref: string): Promise<string | undefined>;
  getTipCommit(): Promise<string>;
  getCommitTree(commitOid: string): Promise<string>;
  getCommitParents(commitOid: string): Promise<string[]>;
  isAncestor(ancestorCommit: string, descendantCommit: string): Promise<boolean>;
  readReceipt(commitOid: string): Promise<PromotionReceipt>;
  listReceiptsSince(
    fromCommit: string,
    toCommit: string,
  ): Promise<Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }>>;
  commitTree(treeOid: string, parents: readonly string[], message: string, isoTimestamp: string): Promise<string>;
  updateRefCas(ref: string, newOid: string, expectedOldOid: string): Promise<void>;
  updateRefsBatch(commands: readonly string[]): Promise<void>;
  versionRefCommands(unitId: string, version: number, commitOid: string): Promise<string[]>;
  promote(ledger: RunLedger, request: PromoteRequest): Promise<PromoteResult>;
  recordSafePoint(
    ledger: RunLedger,
    input: {
      readonly generation: number;
      readonly name: string;
      readonly kind: SafePointKind;
      readonly commitOid: string;
      readonly treeOid: string;
      readonly unitCerts: readonly UnitCertificate[];
      readonly createdAt?: string;
    },
  ): Promise<SafePointRecord>;
  clearAllAttemptRefs(): Promise<void>;
  listRefs(prefixes: readonly string[]): Promise<string[]>;
  listCommitsSince(fromCommit: string, toCommit: string): Promise<string[]>;
}

export async function reconcileOp(host: GitReconcileHost, ledger: RunLedger): Promise<ReconcileResult> {
  await host.ensureRepository();
  const meta = ledger.getRunMeta();
  if (!meta) {
    throw new Error('Cannot reconcile uninitialized RunLedger');
  }
  const recovery = ledger.getRecovery();
  if (recovery && recovery.state !== 'done') {
    await finishRecoveryOp(host, ledger, recovery);
    return { status: 'replayed', tipCommit: await host.getTipCommit(), replayedCommits: [], abortedIntents: [] };
  }
  const gitTip = await host.getTipCommit();

  if (gitTip === meta.activeCommit) {
    const pending = ledger.getPendingIntents();
    const abortedIntents: string[] = [];
    for (const intent of pending) {
      if (intent.expectedParent === gitTip || intent.generation <= meta.generation) {
        ledger.abortIntent(meta.generation, intent.opId);
        abortedIntents.push(intent.opId);
      }
    }
    await reconcileRetentionAndUnitTips(host, ledger);
    await finishPromotionCutsOp(host, ledger);
    return { status: 'clean', tipCommit: gitTip, replayedCommits: [], abortedIntents };
  }

  const ledgerIsAncestor = await host.isAncestor(meta.activeCommit, gitTip);
  if (!ledgerIsAncestor) {
    throw new LedgerDivergenceError(
      `Git integration ref (${gitTip}) diverged from SQLite active_commit (${meta.activeCommit})`,
      gitTip,
      meta.activeCommit,
    );
  }

  // Git is strictly ahead of SQLite (crash between Step 2 and Step 3).
  const commits = await host.listCommitsSince(meta.activeCommit, gitTip);

  let prevCommit = meta.activeCommit;
  const replayedCommits: string[] = [];
  for (const commitOid of commits) {
    let receipt: PromotionReceipt;
    try {
      receipt = await host.readReceipt(commitOid);
    } catch (err) {
      throw new LedgerDivergenceError(
        `Commit ${commitOid} on ${host.integrationRef} lacks a valid AAMF receipt: ${(err as Error).message}`,
        gitTip,
        meta.activeCommit,
      );
    }

    if (receipt.runId !== host.runId) {
      throw new LedgerDivergenceError(
        `Commit ${commitOid} receipt runId=${receipt.runId} does not match expected runId=${host.runId}`,
        gitTip,
        meta.activeCommit,
      );
    }
    if (receipt.planHash !== meta.planHash) {
      throw new LedgerDivergenceError(
        `Commit ${commitOid} receipt planHash=${receipt.planHash} does not match ledger planHash=${meta.planHash}`,
        gitTip,
        meta.activeCommit,
      );
    }

    const parents = await host.getCommitParents(commitOid);
    if (parents[0] !== prevCommit || receipt.expectedParentCommit !== prevCommit) {
      throw new LedgerDivergenceError(
        `Commit ${commitOid} parent linkage broken: expected ${prevCommit}, got git parent=${parents[0] ?? 'none'} receipt parent=${receipt.expectedParentCommit}`,
        gitTip,
        meta.activeCommit,
      );
    }

    const actualTree = await host.getCommitTree(commitOid);
    if (actualTree !== receipt.resultTreeOid) {
      throw new LedgerDivergenceError(
        `Commit ${commitOid} tree mismatch: git tree=${actualTree}, receipt resultTreeOid=${receipt.resultTreeOid}`,
        gitTip,
        meta.activeCommit,
      );
    }

    ledger.replayCommittedReceipt(receipt, commitOid);

    if (
      (receipt.kind === 'unit-publish' || receipt.kind === 'api-evolution')
      && receipt.unitId
    ) {
      const refUpdates: string[] = [];
      const ver = receipt.unitMeta?.unitVersion ?? Math.max(1, ledger.getUnit(receipt.unitId)?.unitVersion ?? 1);
      refUpdates.push(
        `update ${host.unitRef(receipt.unitId)} ${commitOid}`,
        ...(await host.versionRefCommands(receipt.unitId, ver, commitOid)),
      );
      for (const dep of receipt.unitMeta?.upgradedDependents ?? []) {
        if (dep.coEvolved) {
          const depVer = dep.unitVersion ?? Math.max(1, ledger.getUnit(dep.unitId)?.unitVersion ?? 1);
          refUpdates.push(
            `update ${host.unitRef(dep.unitId)} ${commitOid}`,
            ...(await host.versionRefCommands(dep.unitId, depVer, commitOid)),
          );
        }
      }
      await host.updateRefsBatch(refUpdates);
    }

    replayedCommits.push(commitOid);
    prevCommit = commitOid;
  }

  const refreshed = ledger.getRunMeta()!;
  const abortedIntents: string[] = [];
  for (const intent of ledger.getPendingIntents()) {
    ledger.abortIntent(refreshed.generation, intent.opId);
    abortedIntents.push(intent.opId);
  }
  await reconcileRetentionAndUnitTips(host, ledger);
  await finishPromotionCutsOp(host, ledger);

  return { status: 'replayed', tipCommit: gitTip, replayedCommits, abortedIntents };
}

async function reconcileRetentionAndUnitTips(host: GitReconcileHost, ledger: RunLedger): Promise<void> {
  const commands: string[] = [];
  for (const unit of ledger.listUnits()) {
    const unitCommit = unit.unitCommit ?? unit.cert?.commitOid ?? unit.certCommit;
    const unitRef = host.unitRef(unit.unitId);
    const currentUnit = await host.getRef(unitRef);
    if (unitCommit && currentUnit !== unitCommit) commands.push(`update ${unitRef} ${unitCommit}`);
    else if (!unitCommit && currentUnit) commands.push(`delete ${unitRef}`);
    if (unit.cert) {
      commands.push(...(await host.versionRefCommands(unit.unitId, unit.cert.unitVersion, unit.cert.commitOid)));
    } else if (unitCommit && unit.unitVersion > 0) {
      commands.push(...(await host.versionRefCommands(unit.unitId, unit.unitVersion, unitCommit)));
    }
  }
  for (const sp of ledger.listSafePoints()) {
    if (!(await host.getRef(host.safePointRef(sp.name)))) {
      commands.push(`update ${host.safePointRef(sp.name)} ${sp.commitOid}`);
    }
  }
  await host.updateRefsBatch(commands);
}

export async function finishPromotionCutsOp(host: GitReconcileHost, ledger: RunLedger): Promise<void> {
  const meta = ledger.getRunMeta();
  if (!meta) return;
  for (const cut of ledger.listPromotionCuts(meta.generation)) {
    if (cut.state === 'done') continue;
    const intent = ledger.getIntent(cut.opId);
    if (!intent || intent.state === 'aborted') {
      ledger.discardPromotionCut(meta.generation, cut.opId);
      continue;
    }
    if (intent.state !== 'committed' || !intent.commitOid) continue;
    const certs = new Map(cut.unitCerts.map((cert) => [cert.unitId, cert]));
    const publishedCert = unitCertificateFromPublication(intent.receipt, intent.commitOid);
    if (publishedCert) {
      certs.set(publishedCert.unitId, publishedCert);
    } else if (intent.receipt.unitId) {
      const unit = ledger.getUnit(intent.receipt.unitId);
      if (unit?.cert?.commitOid === intent.commitOid) certs.set(unit.unitId, unit.cert);
    }
    const existing = ledger.getSafePoint(cut.name);
    if (existing && (existing.commitOid !== intent.commitOid || existing.treeOid !== intent.resultTree)) {
      throw new Error(`Safe cut ${cut.name} conflicts with promotion ${intent.commitOid}`);
    }
    if (!existing) {
      await host.recordSafePoint(ledger, {
        generation: meta.generation,
        name: cut.name,
        kind: intent.receipt.kind === 'adopt' ? 'adopted' : 'cut',
        commitOid: intent.commitOid,
        treeOid: intent.resultTree,
        unitCerts: [...certs.values()],
      });
    }
    ledger.finishPromotionCut(meta.generation, cut.opId);
  }
}

export async function saveUnitWipOp(
  host: GitReconcileHost,
  input: {
    readonly ledger: RunLedger;
    readonly state: UnitWipState;
    readonly treeOid: string;
    readonly expectedOldCommit: string;
    readonly parentCommits?: readonly string[];
    readonly subject?: string;
  },
): Promise<UnitWipCheckpoint> {
  await host.ensureRepository();
  const validated = UnitWipStateSchema.parse(input.state);
  if (validated.runId !== host.runId) {
    throw new Error(`Unit WIP runId mismatch: expected ${host.runId}, got ${validated.runId}`);
  }
  const ref = host.unitWipRef(validated.unitId, validated.generation);
  // The ref is a retention chain, not a cursor. Advancing it before the
  // transaction cannot replace the last committed checkpoint or lose its objects.
  const anchor = await host.getRef(ref);
  const parents = new Set([...(anchor ? [anchor] : []), validated.forkCommit, ...(input.parentCommits ?? [])]);
  if (validated.auditWip) {
    const audit = validated.auditWip;
    const trees = new Set([audit.checkpointTree, audit.waveBaseTree, ...audit.groups.flatMap(group => group.candidateTree ? [group.candidateTree] : [])]);
    trees.delete(input.treeOid);
    for (const tree of trees) {
      parents.add(await host.commitTree(tree, [], 'aamf: retain unit audit tree', validated.updatedAt));
    }
  }
  const message = input.subject ?? `aamf: retain unit-wip ${validated.unitId}`;
  const commitOid = await host.commitTree(input.treeOid, [...parents], message, validated.updatedAt);
  await host.updateRefCas(ref, commitOid, anchor ?? '');
  await host.faultInjector?.afterUnitWipPin?.({ commitOid, generation: validated.generation });
  const saved = { commitOid, treeOid: input.treeOid, state: validated };
  input.ledger.saveUnitWip(saved, input.expectedOldCommit);
  await host.faultInjector?.afterUnitWip?.(saved);
  return saved;
}

export async function loadUnitWipOp(
  host: GitReconcileHost,
  unitId: string,
  expected: { readonly generation: number; readonly planHash: string },
  ledger: RunLedger,
): Promise<UnitWipCheckpoint | undefined> {
  const saved = ledger.getUnitWip(unitId, expected.generation);
  if (!saved) return undefined;
  const { state, commitOid, treeOid } = saved;
  if (
    state.runId !== host.runId
    || state.generation !== expected.generation
    || state.planHash !== expected.planHash
    || state.unitId !== unitId
  ) {
    throw new Error(`Unit WIP binding mismatch for ${unitId}`);
  }
  const anchor = await host.getRef(host.unitWipRef(unitId, expected.generation));
  if (!anchor || !(await host.isAncestor(commitOid, anchor))
    || treeOid !== await host.getCommitTree(commitOid)
    || state.forkTreeOid !== await host.getCommitTree(state.forkCommit)
    || !(await host.isAncestor(state.forkCommit, await host.getTipCommit()))) {
    throw new Error(`Unit WIP ${unitId} is not backed by its pinned Git history`);
  }
  return saved;
}

export async function pruneRetiredUnitWipRefsOp(host: GitReconcileHost, activeGeneration: number): Promise<void> {
  await host.ensureRepository();
  const prefix = host.runRefPrefix;
  const deletes = (await host.listRefs([prefix]))
    .filter(ref => {
      const generation = /^\/gen-(\d+)\/unit-wip\//.exec(ref.slice(prefix.length))?.[1];
      return generation !== undefined && Number(generation) < activeGeneration;
    })
    .map((r) => `delete ${r}`);
  await bestEffortCleanup('prune retired unit WIP refs', () => host.updateRefsBatch(deletes));
}

export async function beginRecoveryOp(
  host: GitReconcileHost,
  ledger: RunLedger,
  input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>,
): Promise<RecoveryIntent> {
  const recovery = ledger.beginRecovery(input);
  if (recovery.state === 'pending') {
    await host.faultInjector?.afterRecoveryIntent?.({ id: recovery.id, kind: recovery.kind });
  }
  return recovery;
}

export async function finishRecoveryOp(
  host: GitReconcileHost,
  ledger: RunLedger,
  initial: RecoveryIntent,
): Promise<RecoveryIntent> {
  let recovery = initial;
  if (recovery.state === 'done') return recovery;
  if (recovery.state !== 'promoted') await validatePreservedCertificates(host, recovery.preservedUnitCerts);
  if (recovery.state === 'pending') {
    recovery = ledger.fenceRecovery(recovery.id);
    await host.faultInjector?.afterFence?.({
      id: recovery.id,
      kind: recovery.kind,
      generation: recovery.generation!,
    });
  }
  const meta = ledger.getRunMeta();
  if (!meta) throw new Error('Cannot recover uninitialized RunLedger');
  const tip = await host.getTipCommit();
  if (recovery.state === 'fenced' && tip === recovery.oldTip) {
    const promoted = await publish(host, ledger, {
      type: 'administrative', purpose: 'rewind', request: {
        opId: recovery.id,
        generation: recovery.generation!,
        planHash: meta.planHash,
        kind: 'rewind',
        expectedParentCommit: recovery.oldTip,
        resultTreeOid: recovery.treeOid,
        prerequisiteReceipts: [recovery.targetCommit],
        unitVersionRefs: recovery.preservedUnitCerts.map((cert) => ({
          unitId: cert.unitId,
          version: cert.unitVersion,
          commitOid: cert.commitOid,
        })),
        subject:
          recovery.kind === 'rewind'
            ? `aamf: rewind to ${recovery.target}`
            : `aamf: surgical retry baseline for ${recovery.target}`,
      },
    });
    recovery = ledger.updateRecovery(recovery.id, { state: 'promoted', commitOid: promoted.commitOid });
  } else if (recovery.state === 'fenced') {
    const receipt = await host.readReceipt(tip);
    if (
      receipt.opId !== recovery.id
      || receipt.generation !== recovery.generation
      || receipt.expectedParentCommit !== recovery.oldTip
    ) {
      throw new LedgerDivergenceError(
        `Git integration (${tip}) does not match recovery ${recovery.id}`,
        tip,
        meta.activeCommit,
      );
    }
    if (meta.activeCommit !== tip) ledger.replayCommittedReceipt(receipt, tip);
    recovery = ledger.updateRecovery(recovery.id, { state: 'promoted', commitOid: tip });
  }
  if (recovery.kind === 'retry') {
    let current = recovery.commitOid!;
    const tipNow = await host.getTipCommit();
    if (tipNow !== current && !(await host.isAncestor(current, tipNow))) {
      throw new LedgerDivergenceError(`Retry recovery diverged from ${current}`, tipNow, current);
    }
    const entries = tipNow === current ? [] : await host.listReceiptsSince(current, tipNow);
    for (const task of recovery.preservedTasks) {
      const existing = entries.find((entry) => entry.receipt.opId === `${recovery.id}:task:${task.taskId}`);
      if (existing) {
        if (ledger.getRunMeta()?.activeCommit !== existing.commitOid) {
          ledger.replayCommittedReceipt(existing.receipt, existing.commitOid);
        }
        current = existing.commitOid;
        continue;
      }
      const promoted = await publish(host, ledger, {
        type: 'administrative', purpose: 'retained-task', request: {
          opId: `${recovery.id}:task:${task.taskId}`,
          generation: recovery.generation!,
          planHash: meta.planHash,
          kind: 'task',
          taskId: task.taskId,
          unitId: task.unitId,
          expectedParentCommit: current,
          candidateTreeOid: recovery.treeOid,
          resultTreeOid: recovery.treeOid,
          prerequisiteReceipts: [recovery.commitOid!],
          subject: `aamf: preserve reusable task ${task.taskId}`,
          taskBinding: { ownedPaths: [...task.ownedPaths], dependsOn: [...task.dependsOn] },
        },
      });
      current = promoted.commitOid;
    }
    if (tipNow !== current && entries.length > recovery.preservedTasks.length) {
      throw new LedgerDivergenceError(`Unexpected Git commits after retry recovery ${recovery.id}`, tipNow, current);
    }
  }
  await host.clearAllAttemptRefs();
  await pruneRetiredUnitWipRefsOp(host, recovery.generation!);
  await resetUnitTipsForSafePoint(host, recovery.preservedUnitCerts);
  return ledger.updateRecovery(recovery.id, { state: 'done' });
}

export async function resolveRewindEvidenceBindings(
  host: Pick<GitReconcileHost, 'isAncestor'>,
  ledger: RunLedger,
  safePoint: SafePointRecord,
): Promise<{ targetSafePointId: string; retainedSafePointIds: string[] }> {
  const history = ledger.listSafePointHistory();
  const targetIndex = history.findLastIndex(({ point }) => point.name === safePoint.name
    && point.generation === safePoint.generation && point.commitOid === safePoint.commitOid);
  const target = history[targetIndex];
  if (!target) throw new Error(`Missing recorded safe-point binding for ${safePoint.name}`);
  const retainedSafePointIds: string[] = [];
  for (const entry of history.slice(0, targetIndex + 1)) {
    if ((entry.activeLine || entry.id === target.id) && await host.isAncestor(entry.point.commitOid, safePoint.commitOid)) {
      retainedSafePointIds.push(entry.id);
    }
  }
  return { targetSafePointId: target.id, retainedSafePointIds };
}

export async function rewindToSafePointOp(
  host: GitReconcileHost,
  ledger: RunLedger,
  safePointName: string,
  reason = `rewind to safe point ${safePointName}`,
): Promise<{
  readonly generation: number;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly safePoint: SafePointRecord;
}> {
  await host.ensureRepository();
  const safePoint = ledger.getSafePoint(safePointName);
  if (!safePoint) {
    throw new Error(`Safe point not found in ledger: ${safePointName}`);
  }
  const refCommit = await host.getRef(host.safePointRef(safePointName));
  if (!refCommit || refCommit !== safePoint.commitOid) {
    throw new Error(
      `Safe point Git ref ${host.safePointRef(safePointName)} (${refCommit ?? 'missing'}) does not match ledger commit (${safePoint.commitOid})`,
    );
  }
  const safeTree = await host.getCommitTree(refCommit);
  if (safeTree !== safePoint.treeOid) {
    throw new Error(`Safe point ${safePointName} tree mismatch in Git`);
  }

  const meta = ledger.getRunMeta();
  if (!meta) {
    throw new Error('Cannot rewind uninitialized RunLedger');
  }
  const tipCommit = await host.getTipCommit();
  await validatePreservedCertificates(host, safePoint.unitCerts);
  const recovery = await beginRecoveryOp(host, ledger, {
    id: `rewind:${safePointName}:${meta.generation}:${tipCommit}`,
    kind: 'rewind',
    target: safePointName,
    reason,
    oldTip: tipCommit,
    oldGeneration: meta.generation,
    targetCommit: safePoint.commitOid,
    treeOid: safePoint.treeOid,
    ...await resolveRewindEvidenceBindings(host, ledger, safePoint),
    preservedUnitCerts: safePoint.unitCerts,
    preservedTasks: [],
  });
  const finished = await finishRecoveryOp(host, ledger, recovery);
  return {
    generation: finished.generation!,
    commitOid: finished.commitOid!,
    treeOid: finished.treeOid,
    safePoint,
  };
}

async function validatePreservedCertificates(
  host: GitReconcileHost,
  certificates: readonly UnitCertificate[],
): Promise<void> {
  for (const cert of certificates) {
    const actualTree = await host.getCommitTree(cert.commitOid);
    if (actualTree !== cert.treeOid) {
      throw new Error(
        `Cannot restore ${cert.unitId}@v${cert.unitVersion}: certificate tree ${cert.treeOid} does not match commit tree ${actualTree}`,
      );
    }
    await host.versionRefCommands(cert.unitId, cert.unitVersion, cert.commitOid);
  }
}

async function resetUnitTipsForSafePoint(
  host: GitReconcileHost,
  preservedUnitCerts: readonly UnitCertificate[],
): Promise<void> {
  const prefixes = [
    `${host.runRefPrefix}/units`,
    `${host.runRefPrefix}/units-encoded`,
  ];
  const refs = await host.listRefs(prefixes);
  const commands: string[] = [];
  const preserved = new Map<string, string>();
  for (const cert of preservedUnitCerts) {
    preserved.set(host.unitRef(cert.unitId), cert.commitOid);
    commands.push(...await host.versionRefCommands(cert.unitId, cert.unitVersion, cert.commitOid));
  }
  for (const ref of refs) {
    if (!preserved.has(ref)) commands.push(`delete ${ref}`);
  }
  for (const [ref, oid] of preserved) {
    commands.push(`update ${ref} ${oid}`);
  }
  await host.updateRefsBatch(commands);
}
