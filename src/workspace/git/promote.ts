/**
 * Integration initialization, atomic 4-step promotion, safe-point recording,
 * unit ref updates, and pinned baseline/attempt ref management.
 *
 * @module workspace/git/promote
 */

import { randomUUID } from 'node:crypto';
import {
  PromotionReceiptSchema,
  type PromotionReceipt,
  type SafePointKind,
  type SafePointRecord,
  type UnitCertificate,
} from '../../spec/contracts.js';
import { bestEffortCleanup } from '../../util/error-policy.js';
import type { RunLedger } from '../run-ledger.js';
import {
  CasConflictError,
  ZERO_OID_SHA1,
  formatReceiptCommitMessage,
  type FaultInjector,
  type PromoteRequest,
  type PromoteResult,
} from './receipts.js';

export interface GitPromoteHost {
  readonly runId: string;
  readonly runRefPrefix: string;
  readonly integrationRef: string;
  readonly faultInjector?: FaultInjector;
  safePointRef(name: string): string;
  unitCertRef(unitId: string): string;
  unitRef(unitId: string): string;
  baselineRef(name: string): string;
  attemptRef(taskId: string): string;
  ensureRepository(): Promise<string>;
  getEmptyTreeOid(): Promise<string>;
  getRef(ref: string): Promise<string | undefined>;
  getTipCommit(): Promise<string>;
  getCommitTree(commitOid: string): Promise<string>;
  isAncestor(ancestorCommit: string, descendantCommit: string): Promise<boolean>;
  readReceipt(commitOid: string): Promise<PromotionReceipt>;
  commitTree(treeOid: string, parents: readonly string[], message: string, isoTimestamp: string): Promise<string>;
  updateRefCas(ref: string, newOid: string, expectedOldOid: string): Promise<void>;
  updateRefsBatch(commands: readonly string[]): Promise<void>;
  versionRefCommands(unitId: string, version: number, commitOid: string): Promise<string[]>;
  runGit(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string> },
  ): Promise<string>;
}

export async function initIntegrationOp(
  host: GitPromoteHost,
  options: {
    readonly planHash: string;
    readonly generation?: number;
    readonly initialTreeOid?: string;
  },
): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly created: boolean }> {
  await host.ensureRepository();
  const existing = await host.getRef(host.integrationRef);
  if (existing) {
    const treeOid = await host.getCommitTree(existing);
    return { commitOid: existing, treeOid, created: false };
  }

  const treeOid = options.initialTreeOid ?? (await host.getEmptyTreeOid());
  const generation = options.generation ?? 0;
  const receipt: PromotionReceipt = PromotionReceiptSchema.parse({
    version: 1,
    opId: `init-${host.runId}`,
    runId: host.runId,
    generation,
    planHash: options.planHash,
    kind: 'stage',
    expectedParentCommit: ZERO_OID_SHA1,
    resultTreeOid: treeOid,
    prerequisiteReceipts: [],
    authoredDelta: { added: [], modified: [], deleted: [] },
    wiringPaths: [],
    gateEvidence: [],
    timestamp: new Date().toISOString(),
  });

  const commitOid = await host.commitTree(
    treeOid,
    [],
    formatReceiptCommitMessage('aamf: init integration', receipt),
    receipt.timestamp,
  );
  await host.updateRefCas(host.integrationRef, commitOid, '');
  return { commitOid, treeOid, created: true };
}

export async function promoteOp(
  host: GitPromoteHost,
  ledger: RunLedger,
  request: PromoteRequest,
): Promise<PromoteResult> {
  await host.ensureRepository();
  const opId = request.opId ?? randomUUID();
  const existing = ledger.getIntent(opId);
  if (existing?.state === 'committed' && existing.commitOid) {
    if (
      existing.receipt.generation !== request.generation
      || existing.receipt.expectedParentCommit !== request.expectedParentCommit
      || existing.receipt.resultTreeOid !== request.resultTreeOid
    ) {
      throw new Error(`Promotion operation ${opId} was already committed with a different request`);
    }
    const tip = await host.getTipCommit();
    if (tip !== existing.commitOid && !(await host.isAncestor(existing.commitOid, tip))) {
      throw new Error(`Promotion operation ${opId} is committed but integration is at ${tip}`);
    }
    return { commitOid: existing.commitOid, treeOid: existing.resultTree, receipt: existing.receipt };
  }
  if (
    existing
    && (existing.generation !== request.generation
      || existing.kind !== request.kind
      || existing.taskId !== request.taskId
      || existing.unitId !== request.unitId)
  ) {
    throw new Error(`Promotion operation ${opId} already exists (${existing.state}) with a different request`);
  }
  if (existing?.state === 'pending') {
    const tip = await host.getTipCommit();
    const tipReceipt = await host.readReceipt(tip);
    if (tipReceipt.opId === opId) {
      if (
        tipReceipt.expectedParentCommit !== request.expectedParentCommit
        || tipReceipt.resultTreeOid !== request.resultTreeOid
      ) {
        throw new Error(`Promotion operation ${opId} already landed in Git with a different request`);
      }
      ledger.replayCommittedReceipt(tipReceipt, tip);
      return { commitOid: tip, treeOid: tipReceipt.resultTreeOid, receipt: tipReceipt };
    }
  }
  const samePending =
    existing?.state === 'pending'
    && existing.expectedParent === request.expectedParentCommit
    && existing.resultTree === request.resultTreeOid
    && existing.candidateTree === request.candidateTreeOid;
  const timestamp = samePending ? existing.receipt.timestamp : new Date().toISOString();
  const receipt: PromotionReceipt = PromotionReceiptSchema.parse({
    version: 1,
    opId,
    runId: host.runId,
    generation: request.generation,
    planHash: request.planHash,
    kind: request.kind,
    ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
    ...(request.unitId !== undefined ? { unitId: request.unitId } : {}),
    expectedParentCommit: request.expectedParentCommit,
    ...(request.candidateTreeOid !== undefined ? { candidateTreeOid: request.candidateTreeOid } : {}),
    resultTreeOid: request.resultTreeOid,
    ...(request.taskBinding !== undefined ? { taskBinding: request.taskBinding } : {}),
    prerequisiteReceipts: [...(request.prerequisiteReceipts ?? [])],
    authoredDelta: request.authoredDelta ?? { added: [], modified: [], deleted: [] },
    wiringPaths: [...(request.wiringPaths ?? [])],
    gateEvidence: [...(request.gateEvidence ?? [])],
    ...(request.repairPackageFiles ? { repairPackageFiles: request.repairPackageFiles } : {}),
    ...(request.unitMeta !== undefined ? { unitMeta: request.unitMeta } : {}),
    timestamp,
  });

  ledger.recordPendingIntent(request.generation, {
    opId,
    kind: request.kind,
    taskId: request.taskId,
    unitId: request.unitId,
    expectedParent: request.expectedParentCommit,
    candidateTree: request.candidateTreeOid,
    resultTree: request.resultTreeOid,
    receipt,
    createdAt: timestamp,
  });

  try {
    await host.faultInjector?.afterIntent?.({
      opId,
      generation: request.generation,
      kind: request.kind,
      taskId: request.taskId,
      unitId: request.unitId,
    });
  } catch (error) {
    if (
      error instanceof Error
      && (error.name === 'WipDependentsChangedError' || error.message.startsWith('wip-dependents-changed:'))
    ) {
      ledger.abortIntent(request.generation, opId);
    }
    throw error;
  }

  const subject =
    request.subject
    ?? (request.taskId ? `aamf: ${request.kind} ${request.taskId}` : `aamf: ${request.kind}`);
  const commitOid = await host.commitTree(
    request.resultTreeOid,
    [request.expectedParentCommit],
    formatReceiptCommitMessage(subject, receipt),
    timestamp,
  );

  try {
    const versionRefCommands: string[] = [];
    for (const update of request.unitVersionRefs ?? []) {
      versionRefCommands.push(...await host.versionRefCommands(update.unitId, update.version, update.commitOid ?? commitOid));
    }
    await host.updateRefsBatch([
      `update ${host.integrationRef} ${commitOid} ${request.expectedParentCommit}`,
      ...versionRefCommands,
    ]);
  } catch (err) {
    try {
      ledger.abortIntent(request.generation, opId);
    } catch {
      // Ignore if generation already advanced concurrently.
    }
    const currentTip = await host.getTipCommit();
    if (currentTip !== request.expectedParentCommit) {
      throw new CasConflictError(host.integrationRef, request.expectedParentCommit, currentTip);
    }
    throw err;
  }

  await host.faultInjector?.afterGitCas?.({
    opId,
    generation: request.generation,
    kind: request.kind,
    commitOid,
    treeOid: request.resultTreeOid,
    taskId: request.taskId,
    unitId: request.unitId,
  });

  ledger.commitPublication(request.generation, {
    opId,
    commitOid,
    receipt,
  });

  await host.faultInjector?.afterProjection?.({
    opId,
    generation: request.generation,
    kind: request.kind,
    commitOid,
    treeOid: request.resultTreeOid,
    taskId: request.taskId,
    unitId: request.unitId,
  });

  return { commitOid, treeOid: request.resultTreeOid, receipt };
}

export async function recordSafePointOp(
  host: GitPromoteHost,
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
): Promise<SafePointRecord> {
  await host.ensureRepository();
  const previous = ledger.getSafePoint(input.name);
  if (
    previous
    && input.kind === 'cut'
    && (previous.commitOid !== input.commitOid || previous.treeOid !== input.treeOid)
  ) {
    throw new Error(`Safe cut ${input.name} is already recorded at ${previous.commitOid}`);
  }
  const actualTree = await host.getCommitTree(input.commitOid);
  if (actualTree !== input.treeOid) {
    throw new Error(
      `Safe point ${input.name} tree mismatch: commit ${input.commitOid} has tree ${actualTree}, expected ${input.treeOid}`,
    );
  }
  const record: SafePointRecord = {
    name: input.name,
    generation: input.generation,
    kind: input.kind,
    commitOid: input.commitOid,
    treeOid: input.treeOid,
    unitCerts: [...input.unitCerts],
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  const ref = host.safePointRef(input.name);
  if ((await host.getRef(ref)) !== input.commitOid) await host.runGit(['update-ref', ref, input.commitOid]);
  ledger.recordSafePoint(input.generation, record);
  return record;
}

export async function updateUnitRefOp(
  host: GitPromoteHost,
  unitId: string,
  commitOid: string,
  version: number,
  expectedOldOid?: string,
): Promise<void> {
  await host.ensureRepository();
  const uRef = host.unitRef(unitId);
  const versionCommands = await host.versionRefCommands(unitId, version, commitOid);
  if (expectedOldOid !== undefined) {
    const oldArg = expectedOldOid.length > 0 ? expectedOldOid : ZERO_OID_SHA1;
    try {
      await host.updateRefsBatch([`update ${uRef} ${commitOid} ${oldArg}`, ...versionCommands]);
    } catch (err) {
      const actualTip = await host.getRef(uRef);
      const stderr = (err as { stderr?: string }).stderr ?? (err as Error).message;
      if (
        stderr.includes('cannot lock ref')
        || stderr.includes('is at')
        || stderr.includes('expected')
        || actualTip !== expectedOldOid
      ) {
        throw new CasConflictError(uRef, expectedOldOid, actualTip);
      }
      throw err;
    }
    return;
  }
  await host.updateRefsBatch([`update ${uRef} ${commitOid}`, ...versionCommands]);
}

export async function recordUnitCertificateOp(
  host: GitPromoteHost,
  ledger: RunLedger,
  input: { readonly generation: number; readonly cert: UnitCertificate },
): Promise<void> {
  await host.ensureRepository();
  await host.updateRefsBatch([
    `update ${host.unitCertRef(input.cert.unitId)} ${input.cert.commitOid}`,
    `update ${host.unitRef(input.cert.unitId)} ${input.cert.commitOid}`,
    ...(await host.versionRefCommands(input.cert.unitId, input.cert.unitVersion, input.cert.commitOid)),
  ]);
  ledger.recordUnitCertificate(input.generation, input.cert);
}

export async function clearAllAttemptRefsOp(host: GitPromoteHost): Promise<void> {
  await host.ensureRepository();
  const prefixes = [`${host.runRefPrefix}/attempts`, `${host.runRefPrefix}/attempts-encoded`];
  const raw = (await host.runGit(['for-each-ref', '--format=%(refname)', ...prefixes])).trim();
  if (!raw) return;
  const deletes = [...new Set(raw.split('\n').map((r) => r.trim()).filter((r) => r.length > 0))]
    .map((r) => `delete ${r}`);
  await bestEffortCleanup('clear all attempt refs', () => host.updateRefsBatch(deletes));
}
