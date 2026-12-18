/**
 * Integrity verification, fenced rewind/retry recovery, export, and
 * generation-scoped unit WIP checkpoints for `GitWorkspaceRepo`.
 *
 * `run.db` is the only authority for run state. Resume never reconstructs
 * history from Git: a missing or unpinned object is an integrity error.
 *
 * @module workspace/git/recovery
 */

import {
  UnitWipStateSchema,
  type SafePointRecord,
  type UnitCertificate,
  type UnitRevision,
} from '../../spec/contracts.js';
import type { RecoveryIntent, RunLedger } from '../run-ledger.js';
import type { UnitRevisionInput } from '../ledger/unit-wip.js';
import { HEAD_PIN_HOLDER } from '../ledger/objects.js';
import { UnitVersionConflictError } from '../ledger/types.js';
import { publish } from '../publication-gateway.js';
import { validateRefName } from './ref-reads.js';
import { WRAPPER_COMMIT_TIMESTAMP, type GitStoreHost } from './promote.js';
import {
  ExportConflictError,
  ObjectIntegrityError,
  type ExportRequest,
  type ExportResult,
  type IntegrityResult,
  type PromoteRequest,
  type PromoteResult,
} from './receipts.js';

export interface GitRecoveryHost extends GitStoreHost {
  readonly pinNamespace: string;
  getRef(ref: string): Promise<string | undefined>;
  listPinRefs(): Promise<ReadonlySet<string>>;
  deletePinRefs(oids: readonly string[]): Promise<void>;
  missingObjects(oids: readonly string[]): Promise<string[]>;
  checkedOutRefs(): Promise<ReadonlySet<string>>;
  updateRefsBatch(commands: readonly string[]): Promise<void>;
  promote(ledger: RunLedger, request: PromoteRequest): Promise<PromoteResult>;
}

/**
 * Validate that every object the ledger refers to exists and is pinned, finish
 * an interrupted recovery, and sweep pin refs no ledger fact holds. Call only
 * while holding the run lock, before any publication writer starts.
 */
export async function verifyIntegrityOp(host: GitRecoveryHost, ledger: RunLedger): Promise<IntegrityResult> {
  await host.ensureRepository();
  if (!ledger.getRunMeta()) throw new Error('Cannot verify an uninitialized RunLedger');
  const recovery = ledger.getRecovery();
  if (recovery && recovery.state !== 'done') await finishRecoveryOp(host, ledger, recovery);

  const head = ledger.getHead();
  const pins = ledger.listObjectPins();
  if (!pins.some(pin => pin.holder === HEAD_PIN_HOLDER && pin.oid === head)) {
    throw new ObjectIntegrityError(`Run head ${head} is not held by the head pin`, [head]);
  }
  const finalization = ledger.getFinalization(ledger.getRunMeta()!.generation);
  if (finalization) {
    const required = [finalization.commitOid, ...(finalization.failingTest ? [finalization.failingTest.commitOid] : [])];
    const missing = required.filter(oid => !pins.some(pin =>
      pin.holder === 'finalization' && pin.generation === finalization.generation && pin.oid === oid));
    if (missing.length) throw new ObjectIntegrityError('Private finalization revision lacks its ledger pins', missing);
  }
  const unretainedWip = ledger.listUnretainedUnitWipCommits();
  if (unretainedWip.length > 0) {
    throw new ObjectIntegrityError(`Unit WIP commits without matching ledger pins: ${unretainedWip.join(', ')}`, unretainedWip);
  }
  const held = new Set(pins.map(pin => pin.oid));
  const pinRefs = await host.listPinRefs();
  const unpinned = [...held].filter(oid => !pinRefs.has(oid));
  if (unpinned.length > 0) {
    throw new ObjectIntegrityError(`run.db holds objects without pin refs: ${unpinned.join(', ')}`, unpinned);
  }

  const referenced = new Set(held);
  for (const point of ledger.listSafePoints()) referenced.add(point.commitOid);
  for (const unit of ledger.listUnits()) {
    for (const oid of [unit.unitCommit, unit.certCommit, unit.cert?.commitOid]) if (oid) referenced.add(oid);
  }
  for (const version of ledger.listUnitVersions()) referenced.add(version.commitOid);
  const missing = await host.missingObjects([...referenced]);
  if (missing.length > 0) {
    throw new ObjectIntegrityError(`run.db refers to missing Git objects: ${missing.join(', ')}`, missing);
  }

  const sweptPins = [...pinRefs].filter(oid => !held.has(oid));
  await host.deletePinRefs(sweptPins);
  return { head, sweptPins };
}

/** Point an operator ref at a recorded commit. Exports never change run state. */
export async function exportRefOp(host: GitRecoveryHost, request: ExportRequest): Promise<ExportResult> {
  await host.ensureRepository();
  validateRefName(request.ref);
  if (request.ref.startsWith('refs/aamf/')) throw new Error(`Cannot export into the AAMF namespace: ${request.ref}`);
  if ((await host.missingObjects([request.commitOid])).length > 0) {
    throw new ObjectIntegrityError(`Export commit ${request.commitOid} is missing`, [request.commitOid]);
  }
  const current = await host.getRef(request.ref);
  if (current === request.commitOid) {
    return { ref: request.ref, commitOid: request.commitOid, previous: current, changed: false };
  }
  if (current !== request.expectedOld) throw new ExportConflictError(request.ref, request.expectedOld, current);
  if ((await host.checkedOutRefs()).has(request.ref)) {
    throw new Error(`Cannot export into ${request.ref}: it is checked out in a worktree`);
  }
  try {
    await host.updateRefsBatch([current ? `update ${request.ref} ${request.commitOid} ${current}` : `create ${request.ref} ${request.commitOid}`]);
  } catch (err) {
    const actual = await host.getRef(request.ref);
    if (actual !== current) throw new ExportConflictError(request.ref, request.expectedOld, actual);
    throw err;
  }
  return { ref: request.ref, commitOid: request.commitOid, ...(current ? { previous: current } : {}), changed: true };
}

export async function saveUnitWipOp(
  host: GitStoreHost,
  input: Omit<UnitRevisionInput, 'commitOid'> & {
    readonly ledger: RunLedger;
    readonly expectedOldCommit: string;
    readonly parentCommits?: readonly string[];
    readonly subject?: string;
  },
): Promise<UnitRevision> {
  await host.ensureRepository();
  const validated = UnitWipStateSchema.parse(input.state);
  if (validated.runId !== host.runId) {
    throw new Error(`Unit WIP runId mismatch: expected ${host.runId}, got ${validated.runId}`);
  }
  // Each checkpoint retains its predecessor, so the single WIP pin keeps the whole chain reachable.
  const parents = new Set([...(input.expectedOldCommit ? [input.expectedOldCommit] : []), validated.forkCommit, ...(input.parentCommits ?? [])]);
  if (validated.auditWip) {
    const audit = validated.auditWip;
    const trees = new Set([audit.checkpointTree, audit.waveBaseTree, ...audit.groups.flatMap(group => group.candidateTree ? [group.candidateTree] : [])]);
    trees.delete(input.treeOid);
    for (const tree of trees) {
      parents.add(await host.commitTree(tree, [], 'aamf: retain unit audit tree\n', WRAPPER_COMMIT_TIMESTAMP));
    }
  }
  const message = `${input.subject ?? `aamf: retain unit-wip ${validated.unitId}`}\n`;
  const commitOid = await host.commitTree(input.treeOid, [...parents], message, validated.updatedAt);
  await host.pinObjects([commitOid]);
  await host.faultInjector?.afterUnitWipPin?.({ commitOid, generation: validated.generation });
  const saved = input.ledger.saveUnitWip({ commitOid, treeOid: input.treeOid, state: validated, accepted: input.accepted }, input.expectedOldCommit);
  await host.faultInjector?.afterUnitWip?.(saved);
  return saved;
}

export async function loadUnitWipOp(
  host: GitStoreHost,
  unitId: string,
  expected: { readonly generation: number; readonly planHash: string },
  ledger: RunLedger,
): Promise<UnitRevision | undefined> {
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
  if (treeOid !== await host.getCommitTree(commitOid)
    || state.forkTreeOid !== await host.getCommitTree(state.forkCommit)
    || !(await host.isAncestor(state.forkCommit, ledger.getHead()))) {
    throw new Error(`Unit WIP ${unitId} is not backed by its pinned Git history`);
  }
  return saved;
}

export async function beginRecoveryOp(
  host: Pick<GitStoreHost, 'faultInjector'>,
  ledger: RunLedger,
  input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>,
): Promise<RecoveryIntent> {
  const recovery = ledger.beginRecovery(input);
  if (recovery.state === 'pending') {
    await host.faultInjector?.afterRecoveryIntent?.({ id: recovery.id, kind: recovery.kind });
  }
  return recovery;
}

/** Drive a recovery intent to `done`. Every step is idempotent and keyed by recorded publications. */
export async function finishRecoveryOp(
  host: GitRecoveryHost,
  ledger: RunLedger,
  initial: RecoveryIntent,
): Promise<RecoveryIntent> {
  let recovery = initial;
  if (recovery.state === 'done') return recovery;
  if (recovery.state !== 'promoted') await validatePreservedCertificates(host, ledger, recovery.preservedUnitCerts);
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
  if (recovery.state === 'fenced') {
    const recorded = ledger.getIntent(recovery.id);
    const commitOid = recorded?.commitOid ?? (await publish(host, ledger, {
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
    })).commitOid;
    recovery = ledger.updateRecovery(recovery.id, { state: 'promoted', commitOid });
  }
  if (recovery.kind === 'retry') {
    let current = recovery.commitOid!;
    for (const task of recovery.preservedTasks) {
      const opId = `${recovery.id}:task:${task.taskId}`;
      const recorded = ledger.getIntent(opId);
      if (recorded) {
        current = recorded.commitOid;
        continue;
      }
      const promoted = await publish(host, ledger, {
        type: 'administrative', purpose: 'retained-task', request: {
          opId,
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
  }
  return ledger.updateRecovery(recovery.id, { state: 'done' });
}

export async function resolveRewindEvidenceBindings(
  host: Pick<GitStoreHost, 'isAncestor'>,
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

/** Rewind is a fenced ledger transition to a recorded checkpoint; no operator ref moves. */
export async function rewindToSafePointOp(
  host: GitRecoveryHost,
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
  const safeTree = await host.getCommitTree(safePoint.commitOid);
  if (safeTree !== safePoint.treeOid) {
    throw new Error(`Safe point ${safePointName} tree mismatch in Git`);
  }

  const meta = ledger.getRunMeta();
  if (!meta) {
    throw new Error('Cannot rewind uninitialized RunLedger');
  }
  const head = ledger.getHead();
  await validatePreservedCertificates(host, ledger, safePoint.unitCerts);
  const recovery = await beginRecoveryOp(host, ledger, {
    id: `rewind:${safePointName}:${meta.generation}:${head}`,
    kind: 'rewind',
    target: safePointName,
    reason,
    oldTip: head,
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
  host: Pick<GitStoreHost, 'getCommitTree'>,
  ledger: RunLedger,
  certificates: readonly UnitCertificate[],
): Promise<void> {
  for (const cert of certificates) {
    const actualTree = await host.getCommitTree(cert.commitOid);
    if (actualTree !== cert.treeOid) {
      throw new Error(
        `Cannot restore ${cert.unitId}@v${cert.unitVersion}: certificate tree ${cert.treeOid} does not match commit tree ${actualTree}`,
      );
    }
    const recorded = ledger.getUnitVersion(cert.unitId, cert.unitVersion);
    if (recorded !== undefined && recorded !== cert.commitOid) {
      throw new UnitVersionConflictError(cert.unitId, cert.unitVersion, cert.commitOid, recorded);
    }
  }
}
