/**
 * Single-authority Git state protocol over run-scoped refs (`refs/aamf/runs/<runId>/*`).
 *
 * Never mutates operator HEAD, checked-out branches, operator index, or dirty/untracked
 * operator files. All promotions use a 4-step write-ahead protocol with atomic Git CAS
 * (`git update-ref <ref> <new> <expected>`) and typed JSON receipts validated by Zod.
 *
 * @module workspace/git-repo
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  PromotionReceiptSchema,
  UnitWipStateSchema,
  type AuthoredDelta,
  type GateResult,
  type PromotionKind,
  type PromotionReceipt,
  type ReceiptUnitMetadata,
  type SafePointKind,
  type SafePointRecord,
  type UnitCertificate,
  type UnitWipState,
} from '../spec/contracts.js';
import { ensureDir } from '../util/fs.js';
import { bestEffortCleanup } from '../util/error-policy.js';
import type { RecoveryIntent, RunLedger } from './run-ledger.js';

const execFileAsync = promisify(execFile);

const RECEIPT_BEGIN = '---AAMF-RECEIPT-BEGIN---';
const RECEIPT_END = '---AAMF-RECEIPT-END---';
const UNIT_WIP_BEGIN = '---AAMF-UNIT-WIP-BEGIN---';
const UNIT_WIP_END = '---AAMF-UNIT-WIP-END---';
const ZERO_OID_SHA1 = '0'.repeat(40);
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const MAX_COMMIT_CACHE = 4096;
const MAX_TREE_CACHE = 2048;
const MAX_BLOB_CACHE = 1024;
const MAX_CACHED_BLOB_BYTES = 262_144;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function compareGitTreeEntry(
  a: { readonly name: string; readonly isDir: boolean },
  b: { readonly name: string; readonly isDir: boolean },
): number {
  const ba = Buffer.from(a.name, 'utf-8');
  const bb = Buffer.from(b.name, 'utf-8');
  const len = Math.min(ba.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ba[i]! !== bb[i]!) return ba[i]! - bb[i]!;
  }
  const ca = ba.length > len ? ba[len]! : (a.isDir ? 0x2f : 0);
  const cb = bb.length > len ? bb[len]! : (b.isDir ? 0x2f : 0);
  return ca - cb;
}

export function compareGitTreePaths(a: string, b: string): number {
  const pa = a.split('/');
  const pb = b.split('/');
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const aIsDir = i < pa.length - 1;
    const bIsDir = i < pb.length - 1;
    if (pa[i] === pb[i] && aIsDir === bIsDir) continue;
    return compareGitTreeEntry({ name: pa[i]!, isDir: aIsDir }, { name: pb[i]!, isDir: bIsDir });
  }
  return pa.length - pb.length;
}

function modeCategory(mode: string): 'symlink' | 'gitlink' | 'file' {
  if (mode === '120000') return 'symlink';
  if (mode === '160000') return 'gitlink';
  return 'file';
}

export function diffTreeEntriesInMemory(
  base: ReadonlyMap<string, TreeEntry>,
  target: ReadonlyMap<string, TreeEntry>,
  zeroOid = ZERO_OID_SHA1,
): TreeDiffEntry[] {
  const results: TreeDiffEntry[] = [];
  for (const [path, baseEntry] of base) {
    const targetEntry = target.get(path);
    if (!targetEntry) {
      results.push({
        path,
        status: 'D',
        oldMode: baseEntry.mode,
        newMode: '000000',
        oldOid: baseEntry.oid,
        newOid: zeroOid,
      });
    } else if (baseEntry.mode !== targetEntry.mode || baseEntry.oid !== targetEntry.oid) {
      const status = modeCategory(baseEntry.mode) !== modeCategory(targetEntry.mode) ? 'T' : 'M';
      results.push({
        path,
        status,
        oldMode: baseEntry.mode,
        newMode: targetEntry.mode,
        oldOid: baseEntry.oid,
        newOid: targetEntry.oid,
      });
    }
  }
  for (const [path, targetEntry] of target) {
    if (!base.has(path)) {
      results.push({
        path,
        status: 'A',
        oldMode: '000000',
        newMode: targetEntry.mode,
        oldOid: zeroOid,
        newOid: targetEntry.oid,
      });
    }
  }
  results.sort((a, b) => compareGitTreePaths(a.path, b.path));
  return results;
}

function entriesFingerprint(entries: ReadonlyMap<string, TreeEntry>): string {
  const sortedPaths = [...entries.keys()].sort();
  const lines: string[] = [];
  for (const path of sortedPaths) {
    const entry = entries.get(path)!;
    lines.push(`${entry.mode} ${entry.oid}\t${path}\0`);
  }
  return lines.join('');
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
  readonly runId: string;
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
  readonly prerequisiteReceipts?: readonly string[];
  readonly authoredDelta?: AuthoredDelta;
  readonly wiringPaths?: readonly string[];
  readonly gateEvidence?: readonly GateResult[];
  readonly repairPackageFiles?: Readonly<Record<string, readonly string[]>>;
  readonly unitMeta?: ReceiptUnitMetadata;
  readonly subject?: string;
  readonly onProject?: (ctx: {
    readonly commitOid: string;
    readonly treeOid: string;
    readonly receipt: PromotionReceipt;
  }) => void;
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

function toPosixPath(p: string): string {
  return p.split(sep).join('/');
}

function sanitizeRefSegment(raw: string): string {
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
function encodeRefSegment(raw: string): string {
  const prefix = sanitizeRefSegment(raw).slice(0, 48);
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${prefix}-${digest}`;
}

function isLegacySafeRefSegment(raw: string): boolean {
  return raw.length > 0 && !raw.startsWith('.') && !raw.endsWith('.')
    && !raw.includes('..') && !raw.includes('@{') && !raw.endsWith('.lock')
    && !/[/~^:?*[\]\\]/.test(raw)
    && !Array.from(raw).some((char) => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f);
}

function refPath(namespace: string, raw: string): string {
  if (isLegacySafeRefSegment(raw)) return `${namespace}/${raw}`;
  return `${namespace}-encoded/${createHash('sha256').update(raw).digest('hex')}`;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return v;
  });
}

function formatReceiptCommitMessage(subject: string, receipt: PromotionReceipt): string {
  const firstLine = subject.replace(/[\r\n]+/g, ' ').trim() || `aamf: ${receipt.kind}`;
  return `${firstLine}\n\n${RECEIPT_BEGIN}\n${canonicalJson(receipt)}\n${RECEIPT_END}\n`;
}

function extractReceiptFromMessage(commitOid: string, message: string): PromotionReceipt {
  const startIdx = message.indexOf(RECEIPT_BEGIN);
  if (startIdx === -1) {
    throw new ReceiptValidationError(commitOid, 'missing AAMF receipt begin marker');
  }
  const afterBegin = startIdx + RECEIPT_BEGIN.length;
  const endIdx = message.indexOf(RECEIPT_END, afterBegin);
  if (endIdx === -1) {
    throw new ReceiptValidationError(commitOid, 'missing AAMF receipt end marker');
  }
  const jsonText = message.slice(afterBegin, endIdx).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new ReceiptValidationError(commitOid, `malformed JSON: ${(err as Error).message}`);
  }
  const checked = PromotionReceiptSchema.safeParse(parsed);
  if (!checked.success) {
    throw new ReceiptValidationError(commitOid, checked.error.message);
  }
  return checked.data;
}

function formatUnitWipCommitMessage(subject: string, state: UnitWipState): string {
  const firstLine = subject.replace(/[\r\n]+/g, ' ').trim() || `aamf: unit-wip ${state.unitId}`;
  return `${firstLine}\n\n${UNIT_WIP_BEGIN}\n${canonicalJson(state)}\n${UNIT_WIP_END}\n`;
}

function extractUnitWipFromMessage(commitOid: string, message: string): UnitWipState {
  const startIdx = message.indexOf(UNIT_WIP_BEGIN);
  if (startIdx === -1) {
    throw new ReceiptValidationError(commitOid, 'missing AAMF unit WIP begin marker');
  }
  const afterBegin = startIdx + UNIT_WIP_BEGIN.length;
  const endIdx = message.indexOf(UNIT_WIP_END, afterBegin);
  if (endIdx === -1) {
    throw new ReceiptValidationError(commitOid, 'missing AAMF unit WIP end marker');
  }
  const jsonText = message.slice(afterBegin, endIdx).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new ReceiptValidationError(commitOid, `malformed unit WIP JSON: ${(err as Error).message}`);
  }
  const checked = UnitWipStateSchema.safeParse(parsed);
  if (!checked.success) {
    throw new ReceiptValidationError(commitOid, checked.error.message);
  }
  return checked.data;
}

export type WorkspaceGitRepo = Pick<
  GitWorkspaceRepo,
  | 'targetRoot'
  | 'stateDir'
  | 'runId'
  | 'authorName'
  | 'authorEmail'
  | 'autoInit'
  | 'setFaultInjector'
  | 'integrationRef'
  | 'safePointRef'
  | 'unitCertRef'
  | 'unitRef'
  | 'unitVersionRef'
  | 'baselineRef'
  | 'attemptRef'
  | 'unitWipRef'
  | 'ensureRepository'
  | 'getGitDir'
  | 'getEmptyTreeOid'
  | 'initIntegration'
  | 'getRef'
  | 'getTipCommit'
  | 'getCommitTree'
  | 'getCommitParents'
  | 'isAncestor'
  | 'promote'
  | 'reconcile'
  | 'recordSafePoint'
  | 'getUnitTip'
  | 'updateUnitRef'
  | 'createLocalCheckpointCommit'
  | 'recordUnitCertificate'
  | 'storeBaseline'
  | 'pinAttemptTree'
  | 'clearAttemptRef'
  | 'clearAllAttemptRefs'
  | 'saveUnitWip'
  | 'loadUnitWip'
  | 'clearUnitWip'
  | 'clearAllUnitWipRefs'
  | 'rewindToSafePoint'
  | 'readReceipt'
  | 'listReceiptsSince'
  | 'writeTreeFromDir'
  | 'readTreeEntries'
  | 'buildTreeFromEntries'
  | 'materializeTreeToDir'
  | 'diffTrees'
  | 'diffTreesPatch'
  | 'readBlob'
  | 'readBlobBytes'
  | 'mergeTrees'
> & Partial<Pick<GitWorkspaceRepo, 'beginRecovery' | 'finishRecovery'>>;

export type GitTreeEntryReader = Pick<WorkspaceGitRepo, 'readTreeEntries'>;
export type GitTreeReader = GitTreeEntryReader & Pick<WorkspaceGitRepo, 'readBlob'>;
export type GitTreeDiffReader = Pick<WorkspaceGitRepo, 'diffTrees'>;
export type GitReceiptReader = Pick<WorkspaceGitRepo, 'getCommitTree' | 'isAncestor' | 'listReceiptsSince'>;

export class GitWorkspaceRepo {
  readonly targetRoot: string;
  readonly stateDir: string;
  readonly runId: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly autoInit: boolean;
  private faultInjector?: FaultInjector;
  private resolvedGitDir?: string;
  private cachedEmptyTreeOid?: string;
  private readonly commitTreeCache = new Map<string, string>();
  private readonly commitParentsCache = new Map<string, readonly string[]>();
  private readonly commitMessageCache = new Map<string, string>();
  private readonly treeEntriesCache = new Map<string, ReadonlyMap<string, TreeEntry>>();
  private readonly entriesToTreeCache = new Map<string, string>();
  private readonly blobCache = new Map<string, Buffer>();

  constructor(options: GitWorkspaceRepoOptions) {
    this.targetRoot = resolve(options.targetRoot);
    this.stateDir = resolve(options.stateDir);
    this.runId = options.runId;
    this.authorName = options.authorName ?? 'AAMF Migration Bot';
    this.authorEmail = options.authorEmail ?? 'aamf@local.invalid';
    this.autoInit = options.autoInit ?? true;
    this.faultInjector = options.faultInjector;
  }

  setFaultInjector(injector?: FaultInjector): void {
    this.faultInjector = injector;
  }

  private get runRefPrefix(): string {
    return refPath('refs/aamf/runs', this.runId);
  }

  get integrationRef(): string {
    return `${this.runRefPrefix}/integration`;
  }

  safePointRef(name: string): string {
    return refPath(`${this.runRefPrefix}/safe`, name);
  }

  unitCertRef(unitId: string): string {
    return refPath(`${this.runRefPrefix}/certs`, unitId);
  }

  /** Authoritative latest ref for compilation unit `unitId` (`refs/aamf/runs/<runId>/units/<unitId>`). */
  unitRef(unitId: string): string {
    return refPath(`${this.runRefPrefix}/units`, unitId);
  }

  /** Immutable versioned ref for compilation unit `unitId` (`U@v1`, `U@v2`, ...). */
  unitVersionRef(unitId: string, version: number): string {
    if (!Number.isInteger(version) || version < 1) throw new Error(`Invalid unit version: ${version}`);
    return `${refPath(`${this.runRefPrefix}/unit-versions`, unitId)}/v${version}`;
  }

  baselineRef(name: string): string {
    return refPath(`${this.runRefPrefix}/baselines`, name);
  }

  attemptRef(taskId: string): string {
    return refPath(`${this.runRefPrefix}/attempts`, taskId);
  }

  /** Generation-scoped, collision-free GC-safe ref for an in-flight unit WIP branch. */
  unitWipRef(unitId: string, generation: number): string {
    return `${this.runRefPrefix}/gen-${generation}/unit-wip/${encodeRefSegment(unitId)}`;
  }

  /**
   * Ensure the target directory is a valid Git repository (auto-initializing
   * without modifying operator files if `autoInit` is true), and resolve its
   * canonical common `.git` directory.
   */
  async ensureRepository(): Promise<string> {
    if (this.resolvedGitDir) return this.resolvedGitDir;

    await ensureDir(this.targetRoot);
    await ensureDir(join(this.stateDir, 'git-tmp'));

    const dotGit = join(this.targetRoot, '.git');
    const dotGitStat = await lstat(dotGit).catch(() => undefined);
    if (!dotGitStat) {
      if (!this.autoInit) {
        throw new Error(`Target path is not a Git repository and autoInit is false: ${this.targetRoot}`);
      }
      // `git init` only creates `.git` metadata; it never modifies or stages existing operator files.
      await this.runGitRaw(['init', '--quiet', '--initial-branch=main', '--', this.targetRoot]);
    }

    const commonDir = (
      await this.runGitRaw([
        '-C',
        this.targetRoot,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      ])
    ).trim();

    this.resolvedGitDir = await realpath(commonDir);
    return this.resolvedGitDir;
  }

  async getGitDir(): Promise<string> {
    return this.ensureRepository();
  }

  async getEmptyTreeOid(): Promise<string> {
    if (this.cachedEmptyTreeOid) return this.cachedEmptyTreeOid;
    const oid = (await this.runGit(['hash-object', '-t', 'tree', '--stdin'], { stdin: '' })).trim();
    this.cachedEmptyTreeOid = oid;
    this.treeEntriesCache.set(oid, new Map());
    this.entriesToTreeCache.set('', oid);
    return oid;
  }

  /**
   * Initialize `refs/aamf/runs/<runId>/integration` if it does not yet exist.
   * Never mutates operator HEAD, branches, index, or working directory.
   */
  async initIntegration(options: {
    readonly planHash: string;
    readonly generation?: number;
    readonly initialTreeOid?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly created: boolean }> {
    await this.ensureRepository();
    const existing = await this.getRef(this.integrationRef);
    if (existing) {
      const treeOid = await this.getCommitTree(existing);
      return { commitOid: existing, treeOid, created: false };
    }

    const treeOid = options.initialTreeOid ?? (await this.getEmptyTreeOid());
    const generation = options.generation ?? 0;
    const receipt: PromotionReceipt = PromotionReceiptSchema.parse({
      version: 1,
      opId: `init-${this.runId}`,
      runId: this.runId,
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

    const commitOid = await this.commitTree(treeOid, [], formatReceiptCommitMessage('aamf: init integration', receipt), receipt.timestamp);
    // CAS against non-existent ref (empty old-oid)
    await this.updateRefCas(this.integrationRef, commitOid, '');
    return { commitOid, treeOid, created: true };
  }

  async getRef(ref: string): Promise<string | undefined> {
    await this.ensureRepository();
    await this.runGit(['check-ref-format', ref]);
    try {
      await this.runGit(['show-ref', '--verify', '--quiet', ref]);
    } catch (err) {
      const exec = err as { code?: number | string; stderr?: string };
      if (exec.code === 1 && !(exec.stderr ?? '').trim()) return undefined;
      throw err;
    }
    const oid = (await this.runGit(['rev-parse', '--verify', ref])).trim();
    if (!oid) throw new Error(`Git returned an empty OID for existing ref ${ref}`);
    return oid;
  }

  async getTipCommit(): Promise<string> {
    const tip = await this.getRef(this.integrationRef);
    if (!tip) {
      throw new Error(`Integration ref does not exist: ${this.integrationRef}`);
    }
    return tip;
  }

  async getCommitTree(commitOid: string): Promise<string> {
    const cached = this.commitTreeCache.get(commitOid);
    if (cached !== undefined) return cached;
    const out = (await this.runGit(['rev-parse', `${commitOid}^{tree}`])).trim();
    setBounded(this.commitTreeCache, commitOid, out, MAX_COMMIT_CACHE);
    return out;
  }

  async getCommitParents(commitOid: string): Promise<string[]> {
    const cached = this.commitParentsCache.get(commitOid);
    if (cached !== undefined) return [...cached];
    const out = (await this.runGit(['show', '-s', '--format=%P', commitOid])).trim();
    const parents = out.length === 0 ? [] : out.split(/\s+/);
    setBounded(this.commitParentsCache, commitOid, parents, MAX_COMMIT_CACHE);
    return [...parents];
  }

  async isAncestor(ancestorCommit: string, descendantCommit: string): Promise<boolean> {
    if (ancestorCommit === descendantCommit) return true;
    await this.ensureRepository();
    try {
      await this.runGit(['merge-base', '--is-ancestor', ancestorCommit, descendantCommit]);
      return true;
    } catch (err) {
      if ((err as { code?: number | string }).code === 1) return false;
      throw err;
    }
  }

  /**
   * Atomic 4-step promotion protocol:
   *   1. Record pending intent in SQLite (with generation fencing).
   *   2. Create commit object and CAS-update `refs/aamf/runs/<runId>/integration`.
   *   3. Commit intent & project state into SQLite idempotently.
   *   4. Return `{ commitOid, treeOid, receipt }`.
   */
  async promote(ledger: RunLedger, request: PromoteRequest): Promise<PromoteResult> {
    await this.ensureRepository();
    const opId = request.opId ?? randomUUID();
    const existing = ledger.getIntent(opId);
    if (existing?.state === 'committed' && existing.commitOid) {
      if (existing.receipt.generation !== request.generation || existing.receipt.expectedParentCommit !== request.expectedParentCommit || existing.receipt.resultTreeOid !== request.resultTreeOid) {
        throw new Error(`Promotion operation ${opId} was already committed with a different request`);
      }
      const tip = await this.getTipCommit();
      if (tip !== existing.commitOid && !(await this.isAncestor(existing.commitOid, tip))) throw new Error(`Promotion operation ${opId} is committed but integration is at ${tip}`);
      return { commitOid: existing.commitOid, treeOid: existing.resultTree, receipt: existing.receipt };
    }
    if (existing && (existing.generation !== request.generation || existing.kind !== request.kind || existing.taskId !== request.taskId || existing.unitId !== request.unitId)) {
      throw new Error(`Promotion operation ${opId} already exists (${existing.state}) with a different request`);
    }
    if (existing?.state === 'pending') {
      const tip = await this.getTipCommit();
      const tipReceipt = await this.readReceipt(tip);
      if (tipReceipt.opId === opId) {
        if (tipReceipt.expectedParentCommit !== request.expectedParentCommit || tipReceipt.resultTreeOid !== request.resultTreeOid) {
          throw new Error(`Promotion operation ${opId} already landed in Git with a different request`);
        }
        ledger.replayCommittedReceipt(tipReceipt, tip);
        return { commitOid: tip, treeOid: tipReceipt.resultTreeOid, receipt: tipReceipt };
      }
    }
    const samePending = existing?.state === 'pending' && existing.expectedParent === request.expectedParentCommit
      && existing.resultTree === request.resultTreeOid && existing.candidateTree === request.candidateTreeOid;
    const timestamp = samePending ? existing.receipt.timestamp : new Date().toISOString();
    const receipt: PromotionReceipt = PromotionReceiptSchema.parse({
      version: 1,
      opId,
      runId: this.runId,
      generation: request.generation,
      planHash: request.planHash,
      kind: request.kind,
      ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
      ...(request.unitId !== undefined ? { unitId: request.unitId } : {}),
      expectedParentCommit: request.expectedParentCommit,
      resultTreeOid: request.resultTreeOid,
      prerequisiteReceipts: [...(request.prerequisiteReceipts ?? [])],
      authoredDelta: request.authoredDelta ?? { added: [], modified: [], deleted: [] },
      wiringPaths: [...(request.wiringPaths ?? [])],
      gateEvidence: [...(request.gateEvidence ?? [])],
      ...(request.repairPackageFiles ? { repairPackageFiles: request.repairPackageFiles } : {}),
      ...(request.unitMeta !== undefined ? { unitMeta: request.unitMeta } : {}),
      timestamp,
    });

    // Step 1: Write pending intent to SQLite (enforces generation fencing).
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
      await this.faultInjector?.afterIntent?.({
        opId,
        generation: request.generation,
        kind: request.kind,
        taskId: request.taskId,
        unitId: request.unitId,
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'WipDependentsChangedError' || error.message.startsWith('wip-dependents-changed:'))) {
        ledger.abortIntent(request.generation, opId);
      }
      throw error;
    }

    // Step 2: Create Git commit and CAS-advance the integration ref.
    const subject =
      request.subject ??
      (request.taskId ? `aamf: ${request.kind} ${request.taskId}` : `aamf: ${request.kind}`);
    const message = formatReceiptCommitMessage(subject, receipt);
    const commitOid = await this.commitTree(
      request.resultTreeOid,
      [request.expectedParentCommit],
      message,
      timestamp,
    );

    try {
      await this.updateRefCas(this.integrationRef, commitOid, request.expectedParentCommit);
    } catch (err) {
      // Best-effort abort of our pending intent on CAS conflict.
      try {
        ledger.abortIntent(request.generation, opId);
      } catch {
        // Ignore if generation already advanced concurrently.
      }
      throw err;
    }

    await this.faultInjector?.afterGitCas?.({
      opId,
      generation: request.generation,
      kind: request.kind,
      commitOid,
      treeOid: request.resultTreeOid,
      taskId: request.taskId,
      unitId: request.unitId,
    });

    // Step 3: Commit intent and project into SQLite atomically & idempotently.
    ledger.commitIntent(request.generation, {
      opId,
      commitOid,
      activeCommit: commitOid,
      receipt,
      project: request.onProject
        ? () => request.onProject?.({ commitOid, treeOid: request.resultTreeOid, receipt })
        : undefined,
    });

    await this.faultInjector?.afterProjection?.({
      opId,
      generation: request.generation,
      kind: request.kind,
      commitOid,
      treeOid: request.resultTreeOid,
      taskId: request.taskId,
      unitId: request.unitId,
    });

    // Step 4: Return promotion result.
    return { commitOid, treeOid: request.resultTreeOid, receipt };
  }

  /**
   * Reconcile Git authority (`refs/aamf/runs/<runId>/integration`) with SQLite
   * after a crash. Fail-closed on divergence or invalid receipts.
   */
  async reconcile(ledger: RunLedger): Promise<ReconcileResult> {
    await this.ensureRepository();
    const meta = ledger.getRunMeta();
    if (!meta) {
      throw new Error('Cannot reconcile uninitialized RunLedger');
    }
    const recovery = ledger.getRecovery();
    if (recovery && recovery.state !== 'done') {
      await this.finishRecovery(ledger, recovery);
      return { status: 'replayed', tipCommit: await this.getTipCommit(), replayedCommits: [], abortedIntents: [] };
    }
    const gitTip = await this.getTipCommit();

    if (gitTip === meta.activeCommit) {
      const pending = ledger.getPendingIntents();
      const abortedIntents: string[] = [];
      for (const intent of pending) {
        if (intent.expectedParent === gitTip || intent.generation <= meta.generation) {
          ledger.abortIntent(meta.generation, intent.opId);
          abortedIntents.push(intent.opId);
        }
      }
      await this.repairPublicationRefs(ledger);
      await this.finishPromotionCuts(ledger);
      return { status: 'clean', tipCommit: gitTip, replayedCommits: [], abortedIntents };
    }

    const ledgerIsAncestor = await this.isAncestor(meta.activeCommit, gitTip);
    if (!ledgerIsAncestor) {
      throw new LedgerDivergenceError(
        `Git integration ref (${gitTip}) diverged from SQLite active_commit (${meta.activeCommit})`,
        gitTip,
        meta.activeCommit,
      );
    }

    // Git is strictly ahead of SQLite (crash between Step 2 and Step 3).
    // Walk every commit since meta.activeCommit and validate + replay idempotently.
    const commitListRaw = (
      await this.runGit(['rev-list', '--reverse', `${meta.activeCommit}..${gitTip}`])
    ).trim();
    const commits = commitListRaw.length === 0 ? [] : commitListRaw.split('\n');

    let prevCommit = meta.activeCommit;
    const replayedCommits: string[] = [];
    for (const commitOid of commits) {
      let receipt: PromotionReceipt;
      try {
        receipt = await this.readReceipt(commitOid);
      } catch (err) {
        throw new LedgerDivergenceError(
          `Commit ${commitOid} on ${this.integrationRef} lacks a valid AAMF receipt: ${(err as Error).message}`,
          gitTip,
          meta.activeCommit,
        );
      }

      if (receipt.runId !== this.runId) {
        throw new LedgerDivergenceError(
          `Commit ${commitOid} receipt runId=${receipt.runId} does not match expected runId=${this.runId}`,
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

      const parents = await this.getCommitParents(commitOid);
      if (parents[0] !== prevCommit || receipt.expectedParentCommit !== prevCommit) {
        throw new LedgerDivergenceError(
          `Commit ${commitOid} parent linkage broken: expected ${prevCommit}, got git parent=${parents[0] ?? 'none'} receipt parent=${receipt.expectedParentCommit}`,
          gitTip,
          meta.activeCommit,
        );
      }

      const actualTree = await this.getCommitTree(commitOid);
      if (actualTree !== receipt.resultTreeOid) {
        throw new LedgerDivergenceError(
          `Commit ${commitOid} tree mismatch: git tree=${actualTree}, receipt resultTreeOid=${receipt.resultTreeOid}`,
          gitTip,
          meta.activeCommit,
        );
      }

      ledger.replayCommittedReceipt(receipt, commitOid);

      // Reconcile per-unit & cert Git refs from replayed unit-publish / api-evolution receipts
      if (
        (receipt.kind === 'unit-publish' || receipt.kind === 'api-evolution')
        && receipt.unitId
      ) {
        const refUpdates: string[] = [];
        const ver = receipt.unitMeta?.unitVersion ?? Math.max(1, ledger.getUnit(receipt.unitId)?.unitVersion ?? 1);
        refUpdates.push(
          `update ${this.unitRef(receipt.unitId)} ${commitOid}`,
          ...(await this.versionRefCommands(receipt.unitId, ver, commitOid)),
          `update ${this.unitCertRef(receipt.unitId)} ${commitOid}`,
        );
        for (const dep of receipt.unitMeta?.upgradedDependents ?? []) {
          if (dep.coEvolved) {
            const depVer = dep.unitVersion ?? Math.max(1, ledger.getUnit(dep.unitId)?.unitVersion ?? 1);
            refUpdates.push(
              `update ${this.unitRef(dep.unitId)} ${commitOid}`,
                ...(await this.versionRefCommands(dep.unitId, depVer, commitOid)),
              `update ${this.unitCertRef(dep.unitId)} ${commitOid}`,
            );
          }
        }
        await this.updateRefsBatch(refUpdates);
      }

      replayedCommits.push(commitOid);
      prevCommit = commitOid;
    }

    // Abort any remaining pending intents that never landed in Git.
    const refreshed = ledger.getRunMeta()!;
    const abortedIntents: string[] = [];
    for (const intent of ledger.getPendingIntents()) {
      ledger.abortIntent(refreshed.generation, intent.opId);
      abortedIntents.push(intent.opId);
    }
    await this.repairPublicationRefs(ledger);
    await this.finishPromotionCuts(ledger);

    return { status: 'replayed', tipCommit: gitTip, replayedCommits, abortedIntents };
  }

  private async versionRefCommands(unitId: string, version: number, commitOid: string): Promise<string[]> {
    const ref = this.unitVersionRef(unitId, version);
    const existing = await this.getRef(ref);
    if (existing === commitOid) return [];
    if (existing) throw new ImmutableRefConflictError(ref, commitOid, existing);
    return [`create ${ref} ${commitOid}`];
  }

  private async repairPublicationRefs(ledger: RunLedger): Promise<void> {
    const commands: string[] = [];
    for (const unit of ledger.listUnits()) {
      const unitCommit = unit.unitCommit ?? unit.cert?.commitOid ?? unit.certCommit;
      const unitRef = this.unitRef(unit.unitId);
      const currentUnit = await this.getRef(unitRef);
      if (unitCommit && currentUnit !== unitCommit) commands.push(`update ${unitRef} ${unitCommit}`);
      else if (!unitCommit && currentUnit) commands.push(`delete ${unitRef}`);
      const certCommit = unit.cert?.commitOid ?? unit.certCommit;
      const certRef = this.unitCertRef(unit.unitId);
      const currentCert = await this.getRef(certRef);
      if (certCommit && currentCert !== certCommit) commands.push(`update ${certRef} ${certCommit}`);
      else if (!certCommit && currentCert) commands.push(`delete ${certRef}`);
      if (unit.cert) {
        commands.push(...(await this.versionRefCommands(unit.unitId, unit.cert.unitVersion, unit.cert.commitOid)));
      } else if (unitCommit && unit.unitVersion > 0) {
        commands.push(...(await this.versionRefCommands(unit.unitId, unit.unitVersion, unitCommit)));
      }
    }
    for (const sp of ledger.listSafePoints()) {
      if (!(await this.getRef(this.safePointRef(sp.name)))) commands.push(`update ${this.safePointRef(sp.name)} ${sp.commitOid}`);
    }
    await this.updateRefsBatch(commands);
  }

  private async finishPromotionCuts(ledger: RunLedger): Promise<void> {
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
      if (intent.receipt.unitId && intent.receipt.unitMeta) {
        const unit = intent.receipt.unitMeta;
        certs.set(intent.receipt.unitId, {
          unitId: intent.receipt.unitId, generation: intent.generation, planHash: intent.receipt.planHash,
          commitOid: intent.commitOid, treeOid: intent.resultTree, status: unit.status, unitVersion: unit.unitVersion,
          dependencyVersions: unit.dependencyVersions, evidenceClass: unit.evidenceClass,
          ...(unit.profileFingerprint !== undefined ? { profileFingerprint: unit.profileFingerprint } : {}),
          ...(unit.openAuditDebt !== undefined ? { openAuditDebt: unit.openAuditDebt } : {}),
          prerequisiteContracts: unit.prerequisiteContracts, checks: [...intent.receipt.gateEvidence], certifiedAt: intent.receipt.timestamp,
        });
      } else if (intent.receipt.unitId) {
        const unit = ledger.getUnit(intent.receipt.unitId);
        if (unit?.cert?.commitOid === intent.commitOid) certs.set(unit.unitId, unit.cert);
      }
      const existing = ledger.getSafePoint(cut.name);
      if (existing && (existing.commitOid !== intent.commitOid || existing.treeOid !== intent.resultTree)) {
        throw new Error(`Safe cut ${cut.name} conflicts with promotion ${intent.commitOid}`);
      }
      if (!existing) await this.recordSafePoint(ledger, {
        generation: meta.generation, name: cut.name, kind: 'cut', commitOid: intent.commitOid,
        treeOid: intent.resultTree, unitCerts: [...certs.values()],
      });
      ledger.finishPromotionCut(meta.generation, cut.opId);
    }
  }

  // ─── Safe Points, Certificates, Baselines & Rewind ────────────────────────

  async recordSafePoint(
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
    await this.ensureRepository();
    const previous = ledger.getSafePoint(input.name);
    if (previous && input.kind === 'cut' && (previous.commitOid !== input.commitOid || previous.treeOid !== input.treeOid)) {
      throw new Error(`Safe cut ${input.name} is already recorded at ${previous.commitOid}`);
    }
    const actualTree = await this.getCommitTree(input.commitOid);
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
    const ref = this.safePointRef(input.name);
    if (await this.getRef(ref) !== input.commitOid) await this.runGit(['update-ref', ref, input.commitOid]);
    ledger.recordSafePoint(input.generation, record);
    return record;
  }

  async getUnitTip(unitId: string): Promise<string | undefined> {
    return this.getRef(this.unitRef(unitId));
  }

  /**
   * Update authoritative unit ref (`refs/aamf/runs/<runId>/units/<unitId>`)
   * and versioned snapshot ref (`unit-versions/<unitId>/v<version>`).
   * When `expectedOldOid` is supplied, performs atomic Git CAS.
   */
  async updateUnitRef(
    unitId: string,
    commitOid: string,
    version: number,
    expectedOldOid?: string,
  ): Promise<void> {
    await this.ensureRepository();
    const uRef = this.unitRef(unitId);
    const versionCommands = await this.versionRefCommands(unitId, version, commitOid);
    if (expectedOldOid !== undefined) {
      const oldArg = expectedOldOid.length > 0 ? expectedOldOid : ZERO_OID_SHA1;
      try {
        await this.updateRefsBatch([
          `update ${uRef} ${commitOid} ${oldArg}`,
          ...versionCommands,
        ]);
      } catch (err) {
        const actualTip = await this.getRef(uRef);
        const stderr = (err as { stderr?: string }).stderr ?? (err as Error).message;
        if (
          stderr.includes('cannot lock ref') ||
          stderr.includes('is at') ||
          stderr.includes('expected') ||
          actualTip !== expectedOldOid
        ) {
          throw new CasConflictError(uRef, expectedOldOid, actualTip);
        }
        throw err;
      }
      return;
    }
    await this.updateRefsBatch([
      `update ${uRef} ${commitOid}`,
      ...versionCommands,
    ]);
  }

  /**
   * Create a local checkpoint commit object on a unit's isolated branch
   * without mutating `integration` or any operator refs.
   */
  async createLocalCheckpointCommit(
    parentCommit: string,
    treeOid: string,
    subject: string,
  ): Promise<string> {
    await this.ensureRepository();
    return this.commitTree(treeOid, [parentCommit], `${subject}\n`, new Date().toISOString());
  }

  async recordUnitCertificate(
    ledger: RunLedger,
    input: { readonly generation: number; readonly cert: UnitCertificate },
  ): Promise<void> {
    await this.ensureRepository();
    await this.updateRefsBatch([
      `update ${this.unitCertRef(input.cert.unitId)} ${input.cert.commitOid}`,
      `update ${this.unitRef(input.cert.unitId)} ${input.cert.commitOid}`,
      ...(await this.versionRefCommands(input.cert.unitId, input.cert.unitVersion, input.cert.commitOid)),
    ]);
    ledger.recordUnitCertificate(input.generation, input.cert);
  }

  async storeBaseline(name: string, treeOid: string): Promise<string> {
    await this.ensureRepository();
    const commitOid = await this.commitTree(
      treeOid,
      [],
      `aamf: baseline ${name}\n`,
      new Date().toISOString(),
    );
    await this.runGit(['update-ref', this.baselineRef(name), commitOid]);
    return commitOid;
  }

  /**
   * Pin a failed task attempt's authored tree under a GC-safe run-scoped ref
   * (`refs/aamf/runs/<runId>/attempts/<safeTaskId>` or `attempts-encoded/<hash>`) so it survives
   * crashes, resumes, and Git garbage collection.
   */
  async pinAttemptTree(taskId: string, treeOid: string): Promise<string> {
    await this.ensureRepository();
    const commitOid = await this.commitTree(
      treeOid,
      [],
      `aamf: attempt ${taskId}\n`,
      new Date().toISOString(),
    );
    await this.runGit(['update-ref', this.attemptRef(taskId), commitOid]);
    return commitOid;
  }

  /** Delete the run-scoped pinned attempt ref for `taskId`, if present. */
  async clearAttemptRef(taskId: string): Promise<void> {
    await this.ensureRepository();
    const ref = this.attemptRef(taskId);
    const existing = await this.getRef(ref);
    if (!existing) return;
    await this.runGit(['update-ref', '-d', ref, existing]);
  }

  /** Delete all run-scoped pinned attempt refs (e.g., on safe-point rewind). */
  async clearAllAttemptRefs(): Promise<void> {
    await this.ensureRepository();
    const prefixes = [`${this.runRefPrefix}/attempts`, `${this.runRefPrefix}/attempts-encoded`];
    const raw = (await this.runGit(['for-each-ref', '--format=%(refname)', ...prefixes])).trim();
    if (!raw) return;
    const deletes = [...new Set(raw
      .split('\n')
      .map((r) => r.trim())
      .filter((r) => r.length > 0))]
      .map((r) => `delete ${r}`);
    await bestEffortCleanup('clear all attempt refs', () => this.updateRefsBatch(deletes));
  }

  /**
   * Atomically persist a unit's WIP checkpoint tree and validated state under
   * its generation-scoped ref (`refs/aamf/runs/<runId>/gen-<G>/unit-wip/<encoded>`).
   * Uses Git CAS against `expectedOldCommit` (`''` for initial creation) so
   * concurrent or out-of-order writers fail closed.
   */
  async saveUnitWip(input: {
    readonly state: UnitWipState;
    readonly treeOid: string;
    readonly expectedOldCommit?: string;
    readonly parentCommits?: readonly string[];
    readonly subject?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState }> {
    await this.ensureRepository();
    const validated = UnitWipStateSchema.parse(input.state);
    if (validated.runId !== this.runId) {
      throw new Error(`Unit WIP runId mismatch: expected ${this.runId}, got ${validated.runId}`);
    }
    const ref = this.unitWipRef(validated.unitId, validated.generation);
    const parents = input.parentCommits !== undefined
      ? [...input.parentCommits]
      : input.expectedOldCommit && input.expectedOldCommit.length > 0
        ? [input.expectedOldCommit]
        : [validated.forkCommit];
    const message = formatUnitWipCommitMessage(
      input.subject ?? `aamf: unit-wip ${validated.unitId} (${validated.completedTaskIds.length} verified)`,
      validated,
    );
    const commitOid = await this.commitTree(input.treeOid, parents, message, validated.updatedAt);
    if (input.expectedOldCommit !== undefined) {
      await this.updateRefCas(ref, commitOid, input.expectedOldCommit);
    } else {
      await this.runGit(['update-ref', ref, commitOid]);
    }
    return { commitOid, treeOid: input.treeOid, state: validated };
  }

  /**
   * Load and validate a unit's generation-scoped WIP checkpoint from Git.
   * Load and verify a unit's generation-scoped WIP checkpoint commit.
   * Returns `undefined` when absent or stale (mismatched generation/planHash/fork).
   * Throws `ReceiptValidationError` (or git read error) if the WIP ref exists
   * but its commit metadata is corrupt or unreadable.
   */
  async loadUnitWip(
    unitId: string,
    expected: { readonly generation: number; readonly planHash: string },
  ): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState } | undefined> {
    await this.ensureRepository();
    const ref = this.unitWipRef(unitId, expected.generation);
    const commitOid = await this.getRef(ref);
    if (!commitOid) return undefined;

    const message = await this.readCommitMessage(commitOid);
    const state = extractUnitWipFromMessage(commitOid, message);
    if (
      state.runId !== this.runId
      || state.generation !== expected.generation
      || state.planHash !== expected.planHash
      || state.unitId !== unitId
    ) {
      return undefined;
    }
    let forkTree: string;
    try {
      forkTree = await this.getCommitTree(state.forkCommit);
    } catch {
      return undefined;
    }
    if (forkTree !== state.forkTreeOid) {
      return undefined;
    }
    const integrationTip = await this.getRef(this.integrationRef);
    if (integrationTip && !(await this.isAncestor(state.forkCommit, integrationTip))) {
      return undefined;
    }
    const treeOid = await this.getCommitTree(commitOid);
    return { commitOid, treeOid, state };
  }

  /** Delete a unit's generation-scoped WIP ref, if present (optionally CAS-fenced). */
  async clearUnitWip(unitId: string, generation: number, expectedOldCommit?: string): Promise<void> {
    await this.ensureRepository();
    const ref = this.unitWipRef(unitId, generation);
    if (expectedOldCommit !== undefined) {
      if (expectedOldCommit.length === 0) return;
      await bestEffortCleanup(
        `delete CAS-fenced WIP ref ${ref}`,
        () => this.runGit(['update-ref', '-d', ref, expectedOldCommit]),
      );
      return;
    }
    const existing = await this.getRef(ref);
    if (!existing) return;
    await bestEffortCleanup(
      `delete WIP ref ${ref}`,
      () => this.runGit(['update-ref', '-d', ref, existing]),
    );
  }

  /** Delete all generation-scoped unit WIP refs for this run (e.g., on rewind). */
  async clearAllUnitWipRefs(): Promise<void> {
    await this.ensureRepository();
    const prefix = this.runRefPrefix;
    const raw = (await this.runGit(['for-each-ref', '--format=%(refname)', prefix])).trim();
    if (!raw) return;
    const deletes = raw
      .split('\n')
      .map((r) => r.trim())
      .filter((r) => r.length > 0 && /\/gen-\d+\/unit-wip\//.test(r))
      .map((r) => `delete ${r}`);
    await bestEffortCleanup('clear all unit WIP refs', () => this.updateRefsBatch(deletes));
  }

  /**
   * Rewind the integration line to a recorded safe point:
   * 1. Validates safe point exists in both SQLite and Git refs.
   * 2. Bumps SQLite generation FIRST so any delayed workers from the previous
   *    generation are immediately fenced out (`StaleGenerationError`).
   * 3. Promotes a typed `kind: 'rewind'` commit whose tree equals `safePoint.treeOid`.
   */
  async rewindToSafePoint(
    ledger: RunLedger,
    safePointName: string,
    reason = `rewind to safe point ${safePointName}`,
  ): Promise<{
    readonly generation: number;
    readonly commitOid: string;
    readonly treeOid: string;
    readonly safePoint: SafePointRecord;
  }> {
    await this.ensureRepository();
    const safePoint = ledger.getSafePoint(safePointName);
    if (!safePoint) {
      throw new Error(`Safe point not found in ledger: ${safePointName}`);
    }
    const refCommit = await this.getRef(this.safePointRef(safePointName));
    if (!refCommit || refCommit !== safePoint.commitOid) {
      throw new Error(
        `Safe point Git ref ${this.safePointRef(safePointName)} (${refCommit ?? 'missing'}) does not match ledger commit (${safePoint.commitOid})`,
      );
    }
    const safeTree = await this.getCommitTree(refCommit);
    if (safeTree !== safePoint.treeOid) {
      throw new Error(`Safe point ${safePointName} tree mismatch in Git`);
    }

    const meta = ledger.getRunMeta();
    if (!meta) {
      throw new Error('Cannot rewind uninitialized RunLedger');
    }
    const tipCommit = await this.getTipCommit();

    const recovery = await this.beginRecovery(ledger, {
      id: `rewind:${safePointName}:${meta.generation}:${tipCommit}`,
      kind: 'rewind', target: safePointName, reason, oldTip: tipCommit, oldGeneration: meta.generation,
      targetCommit: safePoint.commitOid, treeOid: safePoint.treeOid,
      preservedUnitCerts: safePoint.unitCerts,
      preservedTasks: [],
    });
    const finished = await this.finishRecovery(ledger, recovery);
    return {
      generation: finished.generation!,
      commitOid: finished.commitOid!,
      treeOid: finished.treeOid,
      safePoint,
    };
  }

  async beginRecovery(ledger: RunLedger, input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>): Promise<RecoveryIntent> {
    const recovery = ledger.beginRecovery(input);
    if (recovery.state === 'pending') await this.faultInjector?.afterRecoveryIntent?.({ id: recovery.id, kind: recovery.kind });
    return recovery;
  }

  async finishRecovery(ledger: RunLedger, initial: RecoveryIntent): Promise<RecoveryIntent> {
    let recovery = initial;
    if (recovery.state === 'done') return recovery;
    if (recovery.state === 'pending') {
      recovery = ledger.fenceRecovery(recovery.id);
      await this.faultInjector?.afterFence?.({ id: recovery.id, kind: recovery.kind, generation: recovery.generation! });
    }
    const meta = ledger.getRunMeta();
    if (!meta) throw new Error('Cannot recover uninitialized RunLedger');
    const tip = await this.getTipCommit();
    if (recovery.state === 'fenced' && tip === recovery.oldTip) {
      const promoted = await this.promote(ledger, {
        opId: recovery.id, generation: recovery.generation!, planHash: meta.planHash, kind: 'rewind',
        expectedParentCommit: recovery.oldTip, resultTreeOid: recovery.treeOid, prerequisiteReceipts: [recovery.targetCommit],
        subject: recovery.kind === 'rewind' ? `aamf: rewind to ${recovery.target}` : `aamf: surgical retry baseline for ${recovery.target}`,
      });
      recovery = ledger.updateRecovery(recovery.id, { state: 'promoted', commitOid: promoted.commitOid });
    } else if (recovery.state === 'fenced') {
      const receipt = await this.readReceipt(tip);
      if (receipt.opId !== recovery.id || receipt.generation !== recovery.generation || receipt.expectedParentCommit !== recovery.oldTip) {
        throw new LedgerDivergenceError(`Git integration (${tip}) does not match recovery ${recovery.id}`, tip, meta.activeCommit);
      }
      if (meta.activeCommit !== tip) ledger.replayCommittedReceipt(receipt, tip);
      recovery = ledger.updateRecovery(recovery.id, { state: 'promoted', commitOid: tip });
    }
    if (recovery.kind === 'retry') {
      let current = recovery.commitOid!;
      const tipNow = await this.getTipCommit();
      if (tipNow !== current && !(await this.isAncestor(current, tipNow))) {
        throw new LedgerDivergenceError(`Retry recovery diverged from ${current}`, tipNow, current);
      }
      const entries = tipNow === current ? [] : await this.listReceiptsSince(current, tipNow);
      for (const task of recovery.preservedTasks) {
        const existing = entries.find((entry) => entry.receipt.opId === `${recovery.id}:task:${task.taskId}`);
        if (existing) {
          if (ledger.getRunMeta()?.activeCommit !== existing.commitOid) ledger.replayCommittedReceipt(existing.receipt, existing.commitOid);
          current = existing.commitOid; continue;
        }
        const promoted = await this.promote(ledger, {
          opId: `${recovery.id}:task:${task.taskId}`, generation: recovery.generation!, planHash: meta.planHash,
          kind: 'task', taskId: task.taskId, unitId: task.unitId, expectedParentCommit: current,
          candidateTreeOid: recovery.treeOid, resultTreeOid: recovery.treeOid, prerequisiteReceipts: [recovery.commitOid!],
          subject: `aamf: preserve reusable task ${task.taskId}`,
          onProject: ({ commitOid }) => ledger.upsertTask(recovery.generation!, {
            ...task, status: 'integrated', integratedCommit: commitOid, authoredTree: recovery.treeOid,
          }),
        });
        current = promoted.commitOid;
      }
      if (tipNow !== current && entries.length > recovery.preservedTasks.length) {
        throw new LedgerDivergenceError(`Unexpected Git commits after retry recovery ${recovery.id}`, tipNow, current);
      }
    }
    await this.clearAllAttemptRefs();
    await this.clearAllUnitWipRefs();
    await this.resetUnitAndCertRefsForSafePoint(recovery.preservedUnitCerts);
    return ledger.updateRecovery(recovery.id, { state: 'done' });
  }

  /**
   * Delete all unit/unit-version/cert refs under this run and restore ONLY the
   * refs corresponding to `preservedUnitCerts`, preventing stale unit refs from
   * surviving a safe-point rewind.
   */
  private async resetUnitAndCertRefsForSafePoint(
    preservedUnitCerts: readonly UnitCertificate[],
  ): Promise<void> {
    const prefixes = [
      `${this.runRefPrefix}/units`,
      `${this.runRefPrefix}/units-encoded`,
      `${this.runRefPrefix}/unit-versions`,
      `${this.runRefPrefix}/unit-versions-encoded`,
      `${this.runRefPrefix}/certs`,
      `${this.runRefPrefix}/certs-encoded`,
    ];
    const raw = (await this.runGit(['for-each-ref', '--format=%(refname)', ...prefixes])).trim();
    const commands: string[] = [];
    const preserved = new Map<string, string>();
    for (const cert of preservedUnitCerts) {
      preserved.set(this.unitCertRef(cert.unitId), cert.commitOid);
      preserved.set(this.unitRef(cert.unitId), cert.commitOid);
      preserved.set(this.unitVersionRef(cert.unitId, cert.unitVersion), cert.commitOid);
    }
    if (raw) {
      for (const ref of new Set(raw.split('\n'))) {
        const trimmed = ref.trim();
        if (!trimmed || preserved.has(trimmed)) continue;
        commands.push(`delete ${trimmed}`);
      }
    }
    for (const [ref, oid] of preserved) {
      if (ref.startsWith(`${this.runRefPrefix}/unit-versions/`) || ref.startsWith(`${this.runRefPrefix}/unit-versions-encoded/`)) {
        const existing = await this.getRef(ref);
        if (existing && existing !== oid) throw new ImmutableRefConflictError(ref, oid, existing);
        if (!existing) commands.push(`create ${ref} ${oid}`);
      } else {
        commands.push(`update ${ref} ${oid}`);
      }
    }
    await this.updateRefsBatch(commands);
  }

  // ─── Receipt Inspection ───────────────────────────────────────────────────

  async readReceipt(commitOid: string): Promise<PromotionReceipt> {
    const message = await this.readCommitMessage(commitOid);
    return extractReceiptFromMessage(commitOid, message);
  }

  async listReceiptsSince(
    fromCommit: string,
    toCommit: string,
  ): Promise<Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }>> {
    if (fromCommit === toCommit) return [];
    const raw = (await this.runGit(['rev-list', '--reverse', `${fromCommit}..${toCommit}`])).trim();
    if (raw.length === 0) return [];
    const out: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> = [];
    for (const commitOid of raw.split('\n')) {
      out.push({ commitOid, receipt: await this.readReceipt(commitOid) });
    }
    return out;
  }

  // ─── Tree & Blob Operations (Isolated Temporary Index) ────────────────────

  async writeTreeFromDir(dir: string, excludeMatcher?: ExcludeMatcher): Promise<string> {
    await this.ensureRepository();
    const absDir = resolve(dir);
    const collected: Array<{ relPosix: string; absPath: string; mode: string; isSymlink: boolean }> = [];

    const walk = async (current: string): Promise<void> => {
      const entries = await readdir(current);
      entries.sort();
      for (const name of entries) {
        if (name === '.git') continue;
        const absPath = join(current, name);
        const relPosix = toPosixPath(relative(absDir, absPath));
        const st = await lstat(absPath);
        if (st.isDirectory()) {
          if (excludeMatcher?.(relPosix, true)) continue;
          await walk(absPath);
        } else if (st.isSymbolicLink()) {
          if (excludeMatcher?.(relPosix, false)) continue;
          collected.push({ relPosix, absPath, mode: '120000', isSymlink: true });
        } else if (st.isFile()) {
          if (excludeMatcher?.(relPosix, false)) continue;
          const mode = (st.mode & 0o111) !== 0 ? '100755' : '100644';
          collected.push({ relPosix, absPath, mode, isSymlink: false });
        }
      }
    };

    await walk(absDir);
    if (collected.length === 0) {
      return this.getEmptyTreeOid();
    }

    const entries = new Map<string, TreeEntry>();
    const regularFiles = collected.filter((c) => !c.isSymlink);
    const symlinks = collected.filter((c) => c.isSymlink);

    // Batch-hash regular files when paths contain no newlines.
    const canBatch = regularFiles.length > 0 && regularFiles.every((f) => !f.absPath.includes('\n'));
    if (canBatch) {
      const stdin = regularFiles.map((f) => f.absPath).join('\n') + '\n';
      const hashes = (await this.runGit(['hash-object', '-w', '--stdin-paths'], { stdin }))
        .trimEnd()
        .split('\n');
      for (let i = 0; i < regularFiles.length; i++) {
        const file = regularFiles[i]!;
        const oid = hashes[i]!.trim();
        entries.set(file.relPosix, { mode: file.mode, oid });
      }
    } else {
      for (const file of regularFiles) {
        const oid = (await this.runGit(['hash-object', '-w', '--', file.absPath])).trim();
        entries.set(file.relPosix, { mode: file.mode, oid });
      }
    }

    for (const sym of symlinks) {
      const target = await readlink(sym.absPath);
      const oid = (await this.runGit(['hash-object', '-w', '--stdin'], { stdin: target })).trim();
      entries.set(sym.relPosix, { mode: '120000', oid });
    }

    return this.buildTreeFromEntries(entries);
  }

  async readTreeEntries(treeOid: string): Promise<Map<string, TreeEntry>> {
    await this.ensureRepository();
    const cached = this.treeEntriesCache.get(treeOid);
    if (cached !== undefined) {
      return new Map(cached);
    }
    const out = await this.runGit(['ls-tree', '-r', '-z', treeOid]);
    const map = new Map<string, TreeEntry>();
    if (out.length === 0) {
      setBounded(this.treeEntriesCache, treeOid, new Map(), MAX_TREE_CACHE);
      return map;
    }
    for (const record of out.split('\0')) {
      if (record.length === 0) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx).split(' ');
      const mode = meta[0]!;
      const oid = meta[2]!;
      const path = record.slice(tabIdx + 1);
      map.set(path, { mode, oid });
    }
    setBounded(this.treeEntriesCache, treeOid, new Map(map), MAX_TREE_CACHE);
    return map;
  }

  async buildTreeFromEntries(entries: ReadonlyMap<string, TreeEntry>): Promise<string> {
    await this.ensureRepository();
    if (entries.size === 0) {
      return this.getEmptyTreeOid();
    }

    const fp = entriesFingerprint(entries);
    const cachedTree = this.entriesToTreeCache.get(fp);
    if (cachedTree !== undefined) {
      return cachedTree;
    }

    const tmpIndex = join(this.stateDir, 'git-tmp', `index-${randomUUID()}`);
    await ensureDir(dirname(tmpIndex));
    try {
      await this.runGit(['update-index', '-z', '--index-info'], {
        stdin: fp,
        env: { GIT_INDEX_FILE: tmpIndex },
      });
      const treeOid = (await this.runGit(['write-tree'], { env: { GIT_INDEX_FILE: tmpIndex } })).trim();
      setBounded(this.entriesToTreeCache, fp, treeOid, MAX_TREE_CACHE);
      setBounded(this.treeEntriesCache, treeOid, new Map(entries), MAX_TREE_CACHE);
      return treeOid;
    } finally {
      await bestEffortCleanup(`remove temporary git index ${tmpIndex}`, () => rm(tmpIndex, { force: true }));
    }
  }

  /**
   * Materialize a Git tree into `dir`, removing any existing entries in `dir`
   * except `.git` (so it can safely refresh an isolated worktree checkout).
   */
  async materializeTreeToDir(treeOid: string, dir: string): Promise<void> {
    await this.ensureRepository();
    const absDir = resolve(dir);
    await mkdir(absDir, { recursive: true });

    for (const entry of await readdir(absDir)) {
      if (entry === '.git') continue;
      await rm(join(absDir, entry), { recursive: true, force: true });
    }

    const emptyOid = await this.getEmptyTreeOid();
    if (treeOid === emptyOid) return;

    const tmpIndex = join(this.stateDir, 'git-tmp', `index-${randomUUID()}`);
    await ensureDir(dirname(tmpIndex));
    try {
      const env = { GIT_INDEX_FILE: tmpIndex };
      await this.runGit(['read-tree', treeOid], { env });
      await this.runGit(['checkout-index', '-a', '-f', `--prefix=${absDir}${sep}`], { env });
    } finally {
      await bestEffortCleanup(`remove temporary git index ${tmpIndex}`, () => rm(tmpIndex, { force: true }));
    }
  }

  async diffTrees(baseTree: string, targetTree: string): Promise<TreeDiffEntry[]> {
    await this.ensureRepository();
    if (baseTree === targetTree) return [];
    const baseEntries = this.treeEntriesCache.get(baseTree);
    const targetEntries = this.treeEntriesCache.get(targetTree);
    if (baseEntries !== undefined && targetEntries !== undefined) {
      return diffTreeEntriesInMemory(baseEntries, targetEntries, '0'.repeat(baseTree.length));
    }
    const out = await this.runGit(['diff-tree', '-r', '-z', '--no-renames', baseTree, targetTree]);
    if (out.length === 0) return [];

    const parts = out.split('\0');
    const results: TreeDiffEntry[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const header = parts[i]!;
      const path = parts[i + 1]!;
      if (!header.startsWith(':')) continue;
      const fields = header.slice(1).split(' ');
      const oldMode = fields[0]!;
      const newMode = fields[1]!;
      const oldOid = fields[2]!;
      const newOid = fields[3]!;
      const status = fields[4]![0] as TreeDiffEntry['status'];
      results.push({ path, status, oldMode, newMode, oldOid, newOid });
    }
    return results;
  }

  /** Produce a compact unified diff patch between two Git trees, optionally scoped to `paths`. */
  async diffTreesPatch(
    baseTree: string,
    targetTree: string,
    paths?: readonly string[],
    maxChars = 16_000,
  ): Promise<string> {
    await this.ensureRepository();
    if (baseTree === targetTree) return '';
    const args = ['diff-tree', '-p', '--no-renames', '-U3', baseTree, targetTree];
    if (paths && paths.length > 0) {
      args.push('--', ...paths);
    }
    const out = await this.runGit(args);
    if (out.length <= maxChars) return out;
    return `${out.slice(0, maxChars)}\n... [truncated ${out.length - maxChars} chars]`;
  }

  async readBlob(blobOid: string): Promise<string> {
    return (await this.loadBlobBytes(blobOid)).toString('utf-8');
  }

  async readBlobBytes(blobOid: string): Promise<Uint8Array> {
    return new Uint8Array(await this.loadBlobBytes(blobOid));
  }

  private async loadBlobBytes(blobOid: string): Promise<Buffer> {
    const gitDir = await this.ensureRepository();
    const cached = this.blobCache.get(blobOid);
    if (cached !== undefined) return cached;
    const bytes = await this.runGitRaw([`--git-dir=${gitDir}`, 'cat-file', 'blob', blobOid], undefined, 'buffer');
    if (bytes.length <= MAX_CACHED_BLOB_BYTES) {
      setBounded(this.blobCache, blobOid, bytes, MAX_BLOB_CACHE);
    }
    return bytes;
  }

  /**
   * Perform an in-memory 3-way Git tree merge (`baseTree` -> `oursTree` + `theirsTree`)
   * using `git merge-tree --write-tree` without touching any working tree or index.
   */
  async mergeTrees(
    baseTreeOid: string,
    oursTreeOid: string,
    theirsTreeOid: string,
  ): Promise<MergeTreesResult> {
    await this.ensureRepository();
    if (oursTreeOid === baseTreeOid) {
      return { clean: true, treeOid: theirsTreeOid, conflictedPaths: [] };
    }
    if (theirsTreeOid === baseTreeOid || oursTreeOid === theirsTreeOid) {
      return { clean: true, treeOid: oursTreeOid, conflictedPaths: [] };
    }

    try {
      const stdout = await this.runGit([
        'merge-tree',
        '--write-tree',
        '--name-only',
        '--no-messages',
        '-z',
        `--merge-base=${baseTreeOid}`,
        oursTreeOid,
        theirsTreeOid,
      ]);
      const treeOid = stdout.split('\0')[0]?.trim();
      if (!treeOid) {
        throw new Error('git merge-tree returned an empty tree OID');
      }
      return { clean: true, treeOid, conflictedPaths: [] };
    } catch (err) {
      const execErr = err as { code?: number | string; stdout?: string };
      if (execErr.code === 1 && typeof execErr.stdout === 'string') {
        const parts = execErr.stdout.split('\0').filter((s) => s.length > 0);
        const conflictedPaths = [...new Set(parts.slice(1))].sort();
        return { clean: false, conflictedPaths };
      }
      throw err;
    }
  }

  // ─── Internal Git Primitives ──────────────────────────────────────────────

  private async commitTree(
    treeOid: string,
    parents: readonly string[],
    message: string,
    isoTimestamp: string,
  ): Promise<string> {
    const args = ['commit-tree', treeOid];
    for (const parent of parents) {
      args.push('-p', parent);
    }
    const unixSec = Math.floor(Date.parse(isoTimestamp) / 1000);
    const gitDate = `${Number.isFinite(unixSec) ? unixSec : Math.floor(Date.now() / 1000)} +0000`;
    const out = await this.runGit(args, {
      stdin: message,
      env: {
        GIT_AUTHOR_NAME: this.authorName,
        GIT_AUTHOR_EMAIL: this.authorEmail,
        GIT_COMMITTER_NAME: this.authorName,
        GIT_COMMITTER_EMAIL: this.authorEmail,
        GIT_AUTHOR_DATE: gitDate,
        GIT_COMMITTER_DATE: gitDate,
      },
    });
    const commitOid = out.trim();
    setBounded(this.commitTreeCache, commitOid, treeOid, MAX_COMMIT_CACHE);
    setBounded(this.commitParentsCache, commitOid, [...parents], MAX_COMMIT_CACHE);
    setBounded(this.commitMessageCache, commitOid, message, MAX_COMMIT_CACHE);
    return commitOid;
  }

  private async readCommitMessage(commitOid: string): Promise<string> {
    const cached = this.commitMessageCache.get(commitOid);
    if (cached !== undefined) return cached;
    const message = await this.runGit(['show', '-s', '--format=%B', commitOid]);
    setBounded(this.commitMessageCache, commitOid, message, MAX_COMMIT_CACHE);
    return message;
  }

  private async updateRefsBatch(commands: readonly string[]): Promise<void> {
    if (commands.length === 0) return;
    await this.runGit(['update-ref', '--stdin'], {
      stdin: `${commands.join('\n')}\n`,
    });
  }

  private async updateRefCas(ref: string, newOid: string, expectedOldOid: string): Promise<void> {
    try {
      await this.runGit(['update-ref', ref, newOid, expectedOldOid]);
    } catch (err) {
      const actualTip = await this.getRef(ref);
      const stderr = (err as { stderr?: string }).stderr ?? (err as Error).message;
      if (
        stderr.includes('cannot lock ref') ||
        stderr.includes('is at') ||
        stderr.includes('expected') ||
        actualTip !== expectedOldOid
      ) {
        throw new CasConflictError(ref, expectedOldOid, actualTip);
      }
      throw err;
    }
  }

  private async runGit(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string> },
  ): Promise<string> {
    const gitDir = await this.ensureRepository();
    return this.runGitRaw([`--git-dir=${gitDir}`, ...args], options);
  }

  private runGitRaw(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string> },
  ): Promise<string>;
  private runGitRaw(
    args: readonly string[],
    options: undefined,
    encoding: 'buffer',
  ): Promise<Buffer>;
  private async runGitRaw(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string> },
    encoding: 'utf-8' | 'buffer' = 'utf-8',
  ): Promise<string | Buffer> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      ...options?.env,
    };
    const child = execFileAsync('git', [...args], {
      env,
      maxBuffer: MAX_GIT_BUFFER,
      encoding,
    });
    if (options?.stdin !== undefined) {
      child.child.stdin?.end(options.stdin, 'utf-8');
    }
    const { stdout } = await child;
    return stdout;
  }
}
