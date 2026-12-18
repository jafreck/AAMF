/**
 * Typed Git receipt formatting/parsing, ref encoding, error types, and
 * public request/result contracts for `GitWorkspaceRepo`.
 *
 * @module workspace/git/receipts
 */

import { createHash } from 'node:crypto';
import type { RunId } from '../../spec/ids.js';
import {
  PromotionReceiptSchema,
  UnitCertificateSchema,
  UnitWipStateSchema,
  type AuthoredDelta,
  type GateResult,
  type PromotionKind,
  type PromotionReceipt,
  type ReceiptUnitMetadata,
  type SafePointRecord,
  type UnitCertificate,
  type UnitWipState,
} from '../../spec/contracts.js';

export const RECEIPT_BEGIN = '---AAMF-RECEIPT-BEGIN---';
export const RECEIPT_END = '---AAMF-RECEIPT-END---';
export const UNIT_WIP_BEGIN = '---AAMF-UNIT-WIP-BEGIN---';
export const UNIT_WIP_END = '---AAMF-UNIT-WIP-END---';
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

export class CasConflictError extends Error {
  readonly ref: string;
  readonly expectedParent: string;
  readonly actualTip?: string;

  constructor(ref: string, expectedParent: string, actualTip?: string) {
    super(
      `Git CAS conflict on ${ref}: expected parent ${expectedParent}${actualTip ? `, actual tip is ${actualTip}` : ''}`,
    );
    this.name = 'CasConflictError';
    this.ref = ref;
    this.expectedParent = expectedParent;
    this.actualTip = actualTip;
  }
}

export class LedgerDivergenceError extends Error {
  readonly gitTip: string;
  readonly ledgerActiveCommit: string;

  constructor(message: string, gitTip: string, ledgerActiveCommit: string) {
    super(message);
    this.name = 'LedgerDivergenceError';
    this.gitTip = gitTip;
    this.ledgerActiveCommit = ledgerActiveCommit;
  }
}

export class ReceiptValidationError extends Error {
  readonly commitOid: string;

  constructor(commitOid: string, message: string) {
    super(`Invalid AAMF receipt in commit ${commitOid}: ${message}`);
    this.name = 'ReceiptValidationError';
    this.commitOid = commitOid;
  }
}

export class ImmutableRefConflictError extends Error {
  constructor(ref: string, expected: string, actual: string) {
    super(`Immutable Git ref ${ref} is already ${actual}, cannot replace it with ${expected}`);
    this.name = 'ImmutableRefConflictError';
  }
}

export interface FaultInjector {
  afterSafePoint?: (point: SafePointRecord) => Promise<void> | void;
  afterUnitWip?: (point: { readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState }) => Promise<void> | void;
  afterRecoveryIntent?: (ctx: { readonly id: string; readonly kind: 'rewind' | 'retry' }) => Promise<void> | void;
  afterFence?: (ctx: { readonly id: string; readonly kind: 'rewind' | 'retry'; readonly generation: number }) => Promise<void> | void;
  afterIntent?: (ctx: {
    readonly opId: string;
    readonly generation: number;
    readonly kind: PromotionKind;
    readonly taskId?: string;
    readonly unitId?: string;
  }) => Promise<void> | void;
  afterGitCas?: (ctx: {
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
  readonly repairPackageFiles?: Readonly<Record<string, readonly string[]>>;
  readonly unitMeta?: ReceiptUnitMetadata;
  readonly unitVersionRefs?: readonly { readonly unitId: string; readonly version: number; readonly commitOid?: string }[];
  readonly subject?: string;
}

export interface PromoteResult {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly receipt: PromotionReceipt;
}

export interface ReconcileResult {
  readonly status: 'clean' | 'replayed';
  readonly tipCommit: string;
  readonly replayedCommits: string[];
  readonly abortedIntents: string[];
}

export type ExcludeMatcher = (relPosixPath: string, isDir: boolean) => boolean;

export function sanitizeRefSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned.length > 0 ? cleaned : 'attempt';
}

/**
 * Injective ref-safe encoding so distinct unit IDs that sanitize identically
 * (e.g., `a/b` vs `a_b`) never collide under `unit-wip/`.
 */
export function encodeRefSegment(raw: string): string {
  const prefix = sanitizeRefSegment(raw).slice(0, 48);
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${prefix}-${digest}`;
}

export function isLegacySafeRefSegment(raw: string): boolean {
  return raw.length > 0 && !raw.startsWith('.') && !raw.endsWith('.')
    && !raw.includes('..') && !raw.includes('@{') && !raw.endsWith('.lock')
    && !/[/~^:?*[\]\\]/.test(raw)
    && !Array.from(raw).some((char) => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f);
}

export function refPath(namespace: string, raw: string): string {
  if (isLegacySafeRefSegment(raw)) return `${namespace}/${raw}`;
  return `${namespace}-encoded/${createHash('sha256').update(raw).digest('hex')}`;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return v;
  });
}

export function formatReceiptCommitMessage(subject: string, receipt: PromotionReceipt): string {
  const firstLine = subject.replace(/[\r\n]+/g, ' ').trim() || `aamf: ${receipt.kind}`;
  return `${firstLine}\n\n${RECEIPT_BEGIN}\n${canonicalJson(receipt)}\n${RECEIPT_END}\n`;
}

function extractEmbeddedMarkerJson<T>(
  commitOid: string,
  message: string,
  beginMarker: string,
  endMarker: string,
  label: string,
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { message: string } } },
): T {
  const startIdx = message.indexOf(beginMarker);
  if (startIdx === -1) {
    throw new ReceiptValidationError(commitOid, `missing AAMF ${label} begin marker`);
  }
  const afterBegin = startIdx + beginMarker.length;
  const endIdx = message.indexOf(endMarker, afterBegin);
  if (endIdx === -1) {
    throw new ReceiptValidationError(commitOid, `missing AAMF ${label} end marker`);
  }
  const jsonText = message.slice(afterBegin, endIdx).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    const prefix = label === 'receipt' ? 'malformed JSON' : `malformed ${label} JSON`;
    throw new ReceiptValidationError(commitOid, `${prefix}: ${(err as Error).message}`);
  }
  const checked = schema.safeParse(parsed);
  if (!checked.success) {
    throw new ReceiptValidationError(commitOid, checked.error.message);
  }
  return checked.data;
}

export function extractReceiptFromMessage(commitOid: string, message: string): PromotionReceipt {
  return extractEmbeddedMarkerJson(
    commitOid,
    message,
    RECEIPT_BEGIN,
    RECEIPT_END,
    'receipt',
    PromotionReceiptSchema,
  );
}

export function formatUnitWipCommitMessage(subject: string, state: UnitWipState): string {
  const firstLine = subject.replace(/[\r\n]+/g, ' ').trim() || `aamf: unit-wip ${state.unitId}`;
  return `${firstLine}\n\n${UNIT_WIP_BEGIN}\n${canonicalJson(state)}\n${UNIT_WIP_END}\n`;
}

export function extractUnitWipFromMessage(commitOid: string, message: string): UnitWipState {
  return extractEmbeddedMarkerJson(
    commitOid,
    message,
    UNIT_WIP_BEGIN,
    UNIT_WIP_END,
    'unit WIP',
    UnitWipStateSchema,
  );
}

export async function listReceiptsSinceOp(
  runGit: (args: readonly string[]) => Promise<string>,
  readReceipt: (commitOid: string) => Promise<PromotionReceipt>,
  fromCommit: string,
  toCommit: string,
): Promise<Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }>> {
  if (fromCommit === toCommit) return [];
  const range = `${fromCommit}..${toCommit}`;
  let raw: string;
  try {
    raw = await runGit(['log', '--reverse', '--no-notes', '--no-show-signature', '-z', '--format=%H%x00%B', range, '--']);
  } catch (err) {
    // Do not impose a new total-size limit on histories whose individual receipts fit.
    if ((err as { code?: string }).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw err;
    const revs = (await runGit(['rev-list', '--reverse', range, '--'])).trim();
    const entries = [];
    for (const commitOid of revs ? revs.split('\n') : []) {
      entries.push({ commitOid, receipt: await readReceipt(commitOid) });
    }
    return entries;
  }
  if (raw === '') return [];
  const fields = raw.split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0) throw new Error('Malformed Git receipt log');
  const out: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> = [];
  for (let i = 0; i < fields.length; i += 2) {
    const commitOid = fields[i]!;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitOid)) throw new Error('Malformed commit OID in Git receipt log');
    out.push({ commitOid, receipt: extractReceiptFromMessage(commitOid, fields[i + 1]!) });
  }
  return out;
}
