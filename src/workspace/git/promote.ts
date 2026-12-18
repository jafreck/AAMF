/**
 * Prepare, pin, commit: publication, run initialization, safe points, and
 * ledger-held baseline/attempt objects.
 *
 * Git stores immutable objects only. A publication becomes part of the run
 * when one `run.db` transaction accepts it; there is no moving Git ref to
 * reconcile.
 *
 * @module workspace/git/promote
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { stringifyStructuredFacts } from '../ledger/structured-json.js';
import {
  PromotionReceiptSchema,
  type PromotionReceipt,
  type SafePointKind,
  type SafePointRecord,
  type UnitCertificate,
} from '../../spec/contracts.js';
import type { RunLedger } from '../run-ledger.js';
import { CasConflictError, StaleGenerationError } from '../ledger/types.js';
import {
  commitSubject,
  type FaultInjector,
  type PromoteRequest,
  type PromoteResult,
} from './receipts.js';

/** Fixed timestamp for content-addressed wrapper commits so equal trees yield equal commits. */
export const WRAPPER_COMMIT_TIMESTAMP = '2000-01-01T00:00:00.000Z';

export interface GitStoreHost {
  readonly runId: string;
  readonly faultInjector?: FaultInjector;
  ensureRepository(): Promise<string>;
  getEmptyTreeOid(): Promise<string>;
  getCommitTree(commitOid: string): Promise<string>;
  isAncestor(ancestorCommit: string, descendantCommit: string): Promise<boolean>;
  commitTree(treeOid: string, parents: readonly string[], message: string, isoTimestamp: string): Promise<string>;
  /** Make objects durable and reachable before `run.db` refers to them. */
  pinObjects(oids: readonly string[]): Promise<void>;
}

export async function initRunOp(
  host: GitStoreHost,
  ledger: RunLedger,
  options: {
    readonly planHash: string;
    readonly generation?: number;
    readonly initialTreeOid?: string;
  },
): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly created: boolean }> {
  await host.ensureRepository();
  const meta = ledger.getRunMeta();
  if (meta) {
    if (meta.runId !== host.runId) throw new Error(`Ledger belongs to run ${meta.runId}, not ${host.runId}`);
    return { commitOid: meta.activeCommit, treeOid: await host.getCommitTree(meta.activeCommit), created: false };
  }
  const treeOid = options.initialTreeOid ?? (await host.getEmptyTreeOid());
  const commitOid = await host.commitTree(treeOid, [], `aamf: init run ${host.runId}\n`, new Date().toISOString());
  await host.pinObjects([commitOid]);
  ledger.initRun({
    runId: host.runId,
    planHash: options.planHash,
    activeCommit: commitOid,
    ...(options.generation !== undefined ? { generation: options.generation } : {}),
  });
  return { commitOid, treeOid, created: true };
}

function buildReceipt(runId: string, opId: string, request: PromoteRequest): PromotionReceipt {
  return PromotionReceiptSchema.parse({
    version: 1,
    opId,
    runId,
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
    ...(request.remediation ? { remediation: request.remediation } : {}),
    ...(request.unitMeta !== undefined ? { unitMeta: request.unitMeta } : {}),
    timestamp: new Date().toISOString(),
  });
}

/**
 * Publish a verified result: build and pin the commit outside the ledger,
 * then accept it with one compare-and-swap transaction in `run.db`.
 */
export async function promoteOp(
  host: GitStoreHost,
  ledger: RunLedger,
  request: PromoteRequest,
): Promise<PromoteResult> {
  await host.ensureRepository();
  const opId = request.opId ?? randomUUID();
  const existing = ledger.getIntent(opId);
  if (existing) {
    if (request.finalization) throw new Error(`Duplicate finalization operation ${opId}`);
    if (
      existing.generation !== request.generation
      || existing.kind !== request.kind
      || existing.taskId !== request.taskId
      || existing.unitId !== request.unitId
      || existing.expectedParent !== request.expectedParentCommit
      || existing.resultTree !== request.resultTreeOid
      || existing.receipt.planHash !== request.planHash
      || !isDeepStrictEqual(existing.receipt.remediation, request.remediation &&
        JSON.parse(stringifyStructuredFacts(request.remediation)))
    ) {
      throw new Error(`Promotion operation ${opId} was already committed with a different request`);
    }
    const safePoint = request.safePoint ? ledger.getSafePoint(request.safePoint.name) : undefined;
    return {
      commitOid: existing.commitOid,
      treeOid: existing.resultTree,
      receipt: existing.receipt,
      ...(safePoint?.commitOid === existing.commitOid ? { safePoint } : {}),
    };
  }
  const generation = ledger.getRunMeta()?.generation;
  if (generation !== undefined && generation !== request.generation) {
    throw new StaleGenerationError(request.generation, generation);
  }
  const head = request.finalization?.kind === 'private'
    ? ledger.getFinalization(request.generation)?.commitOid
    : ledger.getHead();
  if (head !== request.expectedParentCommit) {
    throw new CasConflictError('run head', request.expectedParentCommit, head);
  }

  const receipt = buildReceipt(host.runId, opId, request);
  const fallback = request.taskId ? `aamf: ${request.kind} ${request.taskId}` : `aamf: ${request.kind}`;
  const commitOid = await host.commitTree(
    request.resultTreeOid,
    [request.expectedParentCommit],
    `${commitSubject(request.subject, fallback)}\n`,
    receipt.timestamp,
  );
  await host.pinObjects([commitOid]);

  const hookContext = {
    opId,
    generation: request.generation,
    kind: request.kind,
    commitOid,
    treeOid: request.resultTreeOid,
    taskId: request.taskId,
    unitId: request.unitId,
  };
  await host.faultInjector?.beforeCommit?.(hookContext);
  if (request.finalization?.kind === 'accept') request.finalization.signal?.throwIfAborted();

  const { safePoint } = ledger.commitPublication(request.generation, {
    commitOid,
    receipt,
    ...(request.finalization ? { finalization: request.finalization } : {}),
    ...(request.expectedUnitTips ? { expectedUnitTips: request.expectedUnitTips } : {}),
    unitVersions: (request.unitVersionRefs ?? []).map(update => ({
      unitId: update.unitId,
      version: update.version,
      commitOid: update.commitOid ?? commitOid,
    })),
    ...(request.safePoint ? { safePoint: request.safePoint } : {}),
  });

  await host.faultInjector?.afterProjection?.(hookContext);
  if (safePoint) await host.faultInjector?.afterSafePoint?.(safePoint);
  return { commitOid, treeOid: request.resultTreeOid, receipt, ...(safePoint ? { safePoint } : {}) };
}

async function assertOnRunLine(host: GitStoreHost, ledger: RunLedger, label: string, commitOid: string): Promise<void> {
  const head = ledger.getHead();
  if (!(await host.isAncestor(commitOid, head))) {
    throw new Error(`${label} commit ${commitOid} is not on the accepted run line at ${head}`);
  }
}

export async function recordSafePointOp(
  host: GitStoreHost,
  ledger: RunLedger,
  input: {
    readonly generation: number;
    readonly name: string;
    readonly kind: SafePointKind;
    readonly commitOid: string;
    readonly treeOid: string;
    readonly unitCerts: readonly UnitCertificate[];
    readonly createdAt?: string;
    readonly finalization?: import('../ledger/types.js').FinalizationAcceptance;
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
  await assertOnRunLine(host, ledger, `Safe point ${input.name}`, input.commitOid);
  if (input.finalization) {
    const { revision } = input.finalization;
    if (input.name !== 'final' || input.generation !== revision.generation
      || input.commitOid !== revision.verifiedCommit || input.treeOid !== revision.treeOid) {
      throw new Error('Invalid unchanged finalization');
    }
    input.finalization.signal?.throwIfAborted();
    const point = ledger.acceptUnchangedFinalization(input.finalization);
    await host.faultInjector?.afterSafePoint?.(point);
    return point;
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
  ledger.recordSafePoint(input.generation, record);
  await host.faultInjector?.afterSafePoint?.(record);
  return record;
}

export async function recordUnitCertificateOp(
  host: GitStoreHost,
  ledger: RunLedger,
  input: { readonly generation: number; readonly cert: UnitCertificate },
): Promise<void> {
  await host.ensureRepository();
  const actualTree = await host.getCommitTree(input.cert.commitOid);
  if (actualTree !== input.cert.treeOid) {
    throw new Error(`Unit certificate ${input.cert.unitId}@v${input.cert.unitVersion} tree does not match ${input.cert.commitOid}`);
  }
  await assertOnRunLine(host, ledger, `Unit certificate ${input.cert.unitId}`, input.cert.commitOid);
  ledger.recordUnitCertificate(input.generation, input.cert);
}

export function baselinePinHolder(name: string): string {
  return `baseline:${name}`;
}

export function attemptPinHolder(taskId: string): string {
  return `attempt:${taskId}`;
}

/** Store a run-scoped baseline tree and return its wrapper commit. */
export async function storeBaselineOp(host: GitStoreHost, ledger: RunLedger, name: string, treeOid: string): Promise<string> {
  await host.ensureRepository();
  const commitOid = await host.commitTree(treeOid, [], `aamf: baseline ${name}\n`, WRAPPER_COMMIT_TIMESTAMP);
  await host.pinObjects([commitOid]);
  ledger.retainObject(undefined, baselinePinHolder(name), commitOid, 'run');
  return commitOid;
}

/** Keep an attempt tree reachable for the current generation and return its wrapper commit. */
export async function pinAttemptTreeOp(host: GitStoreHost, ledger: RunLedger, taskId: string, treeOid: string): Promise<string> {
  await host.ensureRepository();
  const generation = ledger.getRunMeta()?.generation;
  if (generation === undefined) throw new Error('Cannot pin an attempt tree before the run is initialized');
  const commitOid = await host.commitTree(treeOid, [], `aamf: attempt ${taskId}\n`, WRAPPER_COMMIT_TIMESTAMP);
  await host.pinObjects([commitOid]);
  ledger.retainObject(generation, attemptPinHolder(taskId), commitOid, 'generation');
  return commitOid;
}
