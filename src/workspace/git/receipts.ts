/**
 * Receipt construction helpers, error types, and public request/result
 * contracts for `GitWorkspaceRepo`. Receipts live in `run.db`; commits carry
 * only plain subjects.
 *
 * @module workspace/git/receipts
 */

import type { RunId } from '../../spec/ids.js';
import {
  UnitCertificateSchema,
  type AuthoredDelta,
  type GateResult,
  type PromotionKind,
  type PromotionReceipt,
  type ReceiptUnitMetadata,
  type SafePointRecord,
  type UnitCertificate,
  type UnitRevision,
} from '../../spec/contracts.js';

export const ZERO_OID_SHA1 = '0'.repeat(40);

export function unitCertificateFromPublication(receipt: PromotionReceipt, commitOid: string): UnitCertificate | undefined {
  const unit = receipt.unitMeta;
  if (receipt.kind !== 'unit-publish' || !receipt.unitId || !unit) return undefined;
  return UnitCertificateSchema.parse({
    unitId: receipt.unitId,
    generation: receipt.generation,
    planHash: unit.certificatePlanHash ?? receipt.planHash,
    commitOid,
    treeOid: receipt.resultTreeOid,
    status: unit.status,
    unitVersion: unit.unitVersion,
    dependencyVersions: unit.dependencyVersions,
    ...(unit.profileFingerprint !== undefined ? { profileFingerprint: unit.profileFingerprint } : {}),
    ...(unit.openAuditDebt?.length ? { openAuditDebt: unit.openAuditDebt } : {}),
    evidenceClass: unit.evidenceClass,
    prerequisiteContracts: unit.prerequisiteContracts,
    checks: receipt.gateEvidence,
    certifiedAt: receipt.timestamp,
  });
}

/** A Git object referenced by `run.db` is missing or unpinned. */
export class ObjectIntegrityError extends Error {
  readonly oids: readonly string[];

  constructor(message: string, oids: readonly string[]) {
    super(message);
    this.name = 'ObjectIntegrityError';
    this.oids = oids;
  }
}

/** An export destination ref did not hold the expected commit. */
export class ExportConflictError extends Error {
  readonly ref: string;
  readonly expected?: string;
  readonly actual?: string;

  constructor(ref: string, expected: string | undefined, actual: string | undefined) {
    super(`Export conflict on ${ref}: expected ${expected ?? '(absent)'}, found ${actual ?? '(absent)'}`);
    this.name = 'ExportConflictError';
    this.ref = ref;
    this.expected = expected;
    this.actual = actual;
  }
}

export interface FaultInjector {
  afterUnitWipPin?: (point: { readonly commitOid: string; readonly generation: number }) => Promise<void> | void;
  afterSafePoint?: (point: SafePointRecord) => Promise<void> | void;
  afterUnitWip?: (point: UnitRevision) => Promise<void> | void;
  afterRecoveryIntent?: (ctx: { readonly id: string; readonly kind: 'rewind' | 'retry' }) => Promise<void> | void;
  afterFence?: (ctx: { readonly id: string; readonly kind: 'rewind' | 'retry'; readonly generation: number }) => Promise<void> | void;
  /** Runs after the candidate commit is pinned and before the ledger accepts it. */
  beforeCommit?: (ctx: {
    readonly opId: string;
    readonly generation: number;
    readonly kind: PromotionKind;
    readonly commitOid: string;
    readonly treeOid: string;
    readonly taskId?: string;
    readonly unitId?: string;
  }) => Promise<void> | void;
  afterProjection?: (ctx: {
    readonly opId: string;
    readonly generation: number;
    readonly kind: PromotionKind;
    readonly commitOid: string;
    readonly treeOid: string;
    readonly taskId?: string;
    readonly unitId?: string;
  }) => Promise<void> | void;
}

export interface GitWorkspaceRepoOptions {
  readonly targetRoot: string;
  readonly stateDir: string;
  readonly runId: RunId | string;
  readonly authorName?: string;
  readonly authorEmail?: string;
  readonly autoInit?: boolean;
  readonly faultInjector?: FaultInjector;
}

export interface TreeDiffEntry {
  readonly path: string;
  readonly status: 'A' | 'M' | 'D' | 'T';
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
}

export interface TreeEntry {
  readonly mode: string;
  readonly oid: string;
}

export interface MergeTreesResult {
  readonly clean: boolean;
  readonly treeOid?: string;
  readonly conflictedPaths: readonly string[];
}

export interface PromoteRequest {
  readonly finalization?: import('../ledger/types.js').CommitPublicationInput['finalization'];
  readonly opId?: string;
  readonly generation: number;
  readonly planHash: string;
  readonly kind: PromotionKind;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly expectedParentCommit: string;
  readonly candidateTreeOid?: string;
  readonly resultTreeOid: string;
  readonly taskBinding?: PromotionReceipt['taskBinding'];
  readonly prerequisiteReceipts?: readonly string[];
  readonly authoredDelta?: AuthoredDelta;
  readonly wiringPaths?: readonly string[];
  readonly gateEvidence?: readonly GateResult[];
  readonly remediation?: PromotionReceipt['remediation'];
  readonly unitMeta?: ReceiptUnitMetadata;
  readonly unitVersionRefs?: readonly { readonly unitId: string; readonly version: number; readonly commitOid?: string }[];
  /** Dependency tips the candidate was verified against; compared in the acceptance transaction. */
  readonly expectedUnitTips?: Readonly<Record<string, string>>;
  /** Record a safe point at the accepted commit in the same transaction. */
  readonly safePoint?: { readonly name: string; readonly kind: 'cut' | 'adopted' };
  readonly subject?: string;
}

export interface PromoteResult {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly receipt: PromotionReceipt;
  readonly safePoint?: SafePointRecord;
}

export interface IntegrityResult {
  readonly head: string;
  /** Pin refs with no ledger holder, removed under the run lock. */
  readonly sweptPins: readonly string[];
}

export interface ExportRequest {
  readonly commitOid: string;
  /** Fully-qualified destination ref, for example `refs/heads/port`. */
  readonly ref: string;
  /** Commit the destination must hold; omit to require that the ref is absent or already exported. */
  readonly expectedOld?: string;
}

export interface ExportResult {
  readonly ref: string;
  readonly commitOid: string;
  readonly previous?: string;
  readonly changed: boolean;
}

export type ExcludeMatcher = (relPosixPath: string, isDir: boolean) => boolean;

/** Plain single-line commit subject. Receipts are recorded in run.db, not commit messages. */
export function commitSubject(subject: string | undefined, fallback: string): string {
  return subject?.replace(/[\r\n]+/g, ' ').trim() || fallback;
}
