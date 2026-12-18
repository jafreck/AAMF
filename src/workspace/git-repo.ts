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
import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  PromotionReceipt,
  SafePointKind,
  SafePointRecord,
  UnitCertificate,
  UnitWipState,
} from '../spec/contracts.js';
import { asRunId, type RunId } from '../spec/ids.js';
import { ensureDir } from '../util/fs.js';
import { readRefs } from './git/ref-reads.js';
import {
  clearAllAttemptRefsOp,
  initIntegrationOp,
  promoteOp,
  recordSafePointOp,
  recordUnitCertificateOp,
  updateUnitRefOp,
  type GitPromoteHost,
} from './git/promote.js';
import {
  CasConflictError,
  ImmutableRefConflictError,
  LedgerDivergenceError,
  ReceiptValidationError,
  encodeRefSegment,
  extractReceiptFromMessage,
  listReceiptsSinceOp,
  refPath,
  type ExcludeMatcher,
  type FaultInjector,
  type GitWorkspaceRepoOptions,
  type MergeTreesResult,
  type PromoteRequest,
  type PromoteResult,
  type ReconcileResult,
  type TreeDiffEntry,
  type TreeEntry,
} from './git/receipts.js';
import {
  beginRecoveryOp,
  clearAllUnitWipRefsOp,
  clearUnitWipOp,
  finishRecoveryOp,
  loadUnitWipOp,
  reconcileOp,
  rewindToSafePointOp,
  saveUnitWipOp,
  type GitReconcileHost,
} from './git/reconcile.js';
import {
  MAX_TREE_CACHE,
  buildTreeFromEntriesOp,
  compareGitTreePaths,
  diffTreeEntriesInMemory,
  diffTreesOp,
  diffTreesPatchOp,
  loadBlobBytesOp,
  materializeTreeToDirOp,
  mergeTreesOp,
  readTreeEntriesOp,
  setBounded,
  writeTreeFromDirOp,
  type GitTreeHost,
} from './git/tree-ops.js';
import type { RecoveryIntent, RunLedger } from './run-ledger.js';

export {
  CasConflictError,
  ImmutableRefConflictError,
  LedgerDivergenceError,
  ReceiptValidationError,
  compareGitTreePaths,
  diffTreeEntriesInMemory,
};
export type {
  ExcludeMatcher,
  FaultInjector,
  GitWorkspaceRepoOptions,
  MergeTreesResult,
  PromoteRequest,
  PromoteResult,
  ReconcileResult,
  TreeDiffEntry,
  TreeEntry,
};

const execFileAsync = promisify(execFile);
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const MAX_COMMIT_CACHE = 4096;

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
  | 'nextUnitVersion'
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
  | 'getUnitTips'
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
  | 'readCommitPatch'
  | 'applyPatch'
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
  readonly runId: RunId;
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
  private readonly materializedTrees = new Map<string, string>();

  constructor(options: GitWorkspaceRepoOptions) {
    this.targetRoot = resolve(options.targetRoot);
    this.stateDir = resolve(options.stateDir);
    this.runId = asRunId(options.runId);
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

  unitRef(unitId: string): string {
    return refPath(`${this.runRefPrefix}/units`, unitId);
  }

  unitVersionRef(unitId: string, version: number): string {
    if (!Number.isInteger(version) || version < 1) throw new Error(`Invalid unit version: ${version}`);
    return `${refPath(`${this.runRefPrefix}/unit-versions`, unitId)}/v${version}`;
  }

  async nextUnitVersion(unitId: string, currentVersion = 0): Promise<number> {
    const namespace = refPath(`${this.runRefPrefix}/unit-versions`, unitId);
    const prefix = `${namespace}/v`;
    const refs = await this.runGit(['for-each-ref', '--format=%(refname)', namespace]);
    for (const ref of refs.trim().split('\n')) {
      if (!ref.startsWith(prefix)) continue;
      const suffix = ref.slice(prefix.length);
      if (/^[1-9]\d*$/.test(suffix)) currentVersion = Math.max(currentVersion, Number(suffix));
    }
    return currentVersion + 1;
  }

  baselineRef(name: string): string {
    return refPath(`${this.runRefPrefix}/baselines`, name);
  }

  attemptRef(taskId: string): string {
    return refPath(`${this.runRefPrefix}/attempts`, taskId);
  }

  unitWipRef(unitId: string, generation: number): string {
    return `${this.runRefPrefix}/gen-${generation}/unit-wip/${encodeRefSegment(unitId)}`;
  }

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

  async getRef(ref: string): Promise<string | undefined> {
    return (await this.readRefs([ref])).get(ref);
  }

  async getTipCommit(): Promise<string> {
    const tip = await this.getRef(this.integrationRef);
    if (!tip) throw new Error(`Integration ref does not exist: ${this.integrationRef}`);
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

  // ─── Integration, Promotion, Safe Points & Unit Refs ──────────────────────

  async initIntegration(options: {
    readonly planHash: string;
    readonly generation?: number;
    readonly initialTreeOid?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly created: boolean }> {
    return initIntegrationOp(this.promoteHost(), options);
  }

  async promote(ledger: RunLedger, request: PromoteRequest): Promise<PromoteResult> {
    return promoteOp(this.promoteHost(), ledger, request);
  }

  async reconcile(ledger: RunLedger): Promise<ReconcileResult> {
    return reconcileOp(this.reconcileHost(), ledger);
  }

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
    return recordSafePointOp(this.promoteHost(), ledger, input);
  }

  async getUnitTip(unitId: string): Promise<string | undefined> {
    return this.getRef(this.unitRef(unitId));
  }

  async getUnitTips(unitIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const refs = new Map(unitIds.map(unitId => [this.unitRef(unitId), unitId]));
    const tips = await this.readRefs([...refs.keys()]);
    return new Map([...tips].map(([ref, oid]) => [refs.get(ref)!, oid]));
  }

  async updateUnitRef(
    unitId: string,
    commitOid: string,
    version: number,
    expectedOldOid?: string,
  ): Promise<void> {
    return updateUnitRefOp(this.promoteHost(), unitId, commitOid, version, expectedOldOid);
  }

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
    return recordUnitCertificateOp(this.promoteHost(), ledger, input);
  }

  async storeBaseline(name: string, treeOid: string): Promise<string> {
    await this.ensureRepository();
    const commitOid = await this.commitTree(treeOid, [], `aamf: baseline ${name}\n`, new Date().toISOString());
    await this.runGit(['update-ref', this.baselineRef(name), commitOid]);
    return commitOid;
  }

  async pinAttemptTree(taskId: string, treeOid: string): Promise<string> {
    await this.ensureRepository();
    const commitOid = await this.commitTree(treeOid, [], `aamf: attempt ${taskId}\n`, new Date().toISOString());
    await this.runGit(['update-ref', this.attemptRef(taskId), commitOid]);
    return commitOid;
  }

  async clearAttemptRef(taskId: string): Promise<void> {
    await this.ensureRepository();
    const ref = this.attemptRef(taskId);
    const existing = await this.getRef(ref);
    if (!existing) return;
    await this.runGit(['update-ref', '-d', ref, existing]);
  }

  async clearAllAttemptRefs(): Promise<void> {
    return clearAllAttemptRefsOp(this.promoteHost());
  }

  async saveUnitWip(input: {
    readonly state: UnitWipState;
    readonly treeOid: string;
    readonly expectedOldCommit?: string;
    readonly parentCommits?: readonly string[];
    readonly subject?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState }> {
    return saveUnitWipOp(this.reconcileHost(), input);
  }

  async loadUnitWip(
    unitId: string,
    expected: { readonly generation: number; readonly planHash: string },
  ): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState } | undefined> {
    return loadUnitWipOp(this.reconcileHost(), unitId, expected);
  }

  async clearUnitWip(unitId: string, generation: number, expectedOldCommit?: string): Promise<void> {
    return clearUnitWipOp(this.reconcileHost(), unitId, generation, expectedOldCommit);
  }

  async clearAllUnitWipRefs(): Promise<void> {
    return clearAllUnitWipRefsOp(this.reconcileHost());
  }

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
    return rewindToSafePointOp(this.reconcileHost(), ledger, safePointName, reason);
  }

  async beginRecovery(
    ledger: RunLedger,
    input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>,
  ): Promise<RecoveryIntent> {
    return beginRecoveryOp(this.reconcileHost(), ledger, input);
  }

  async finishRecovery(ledger: RunLedger, initial: RecoveryIntent): Promise<RecoveryIntent> {
    return finishRecoveryOp(this.reconcileHost(), ledger, initial);
  }

  // ─── Receipt & Tree Operations ────────────────────────────────────────────

  async readReceipt(commitOid: string): Promise<PromotionReceipt> {
    return extractReceiptFromMessage(commitOid, await this.readCommitMessage(commitOid));
  }

  async listReceiptsSince(
    fromCommit: string,
    toCommit: string,
  ): Promise<Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }>> {
    return listReceiptsSinceOp((args) => this.runGit(args), (oid) => this.readReceipt(oid), fromCommit, toCommit);
  }

  async writeTreeFromDir(dir: string, excludeMatcher?: ExcludeMatcher): Promise<string> {
    return writeTreeFromDirOp(this.treeHost(), dir, excludeMatcher);
  }

  async readTreeEntries(treeOid: string): Promise<Map<string, TreeEntry>> {
    return readTreeEntriesOp(this.treeHost(), treeOid);
  }

  async buildTreeFromEntries(entries: ReadonlyMap<string, TreeEntry>): Promise<string> {
    return buildTreeFromEntriesOp(this.treeHost(), entries);
  }

  async materializeTreeToDir(treeOid: string, dir: string, baseTreeHint?: string): Promise<void> {
    const path = resolve(dir);
    const previousTree = baseTreeHint ?? this.materializedTrees.get(path);
    this.materializedTrees.delete(path);
    await materializeTreeToDirOp(this.treeHost(), treeOid, path, previousTree);
    setBounded(this.materializedTrees, path, treeOid, MAX_TREE_CACHE);
  }

  async diffTrees(baseTree: string, targetTree: string): Promise<TreeDiffEntry[]> {
    return diffTreesOp(this.treeHost(), baseTree, targetTree);
  }

  async diffTreesPatch(
    baseTree: string,
    targetTree: string,
    paths?: readonly string[],
    maxChars = 16_000,
  ): Promise<string> {
    return diffTreesPatchOp(this.treeHost(), baseTree, targetTree, paths, maxChars);
  }

  async readCommitPatch(ref: string): Promise<string | undefined> {
    let commit: string;
    try {
      commit = (await this.runGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])).trim();
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 1) return undefined;
      throw error;
    }
    return this.runGit(['diff-tree', '-p', '--no-commit-id', '--root', commit]);
  }

  async applyPatch(worktreePath: string, patch: string): Promise<void> {
    await this.runGitRaw(['-C', worktreePath, 'apply', '--whitespace=nowarn', '-'], { stdin: patch });
  }

  async readBlob(blobOid: string): Promise<string> {
    return (await loadBlobBytesOp(this.treeHost(), blobOid)).toString('utf-8');
  }

  async readBlobBytes(blobOid: string): Promise<Uint8Array> {
    return new Uint8Array(await loadBlobBytesOp(this.treeHost(), blobOid));
  }

  async mergeTrees(
    baseTreeOid: string,
    oursTreeOid: string,
    theirsTreeOid: string,
  ): Promise<MergeTreesResult> {
    return mergeTreesOp(this.treeHost(), baseTreeOid, oursTreeOid, theirsTreeOid);
  }

  // ─── Internal Git Primitives & Delegation Hosts ───────────────────────────

  private treeHost(): GitTreeHost {
    return {
      stateDir: this.stateDir,
      treeEntriesCache: this.treeEntriesCache,
      entriesToTreeCache: this.entriesToTreeCache,
      blobCache: this.blobCache,
      ensureRepository: () => this.ensureRepository(),
      getEmptyTreeOid: () => this.getEmptyTreeOid(),
      runGit: (args, opts) => this.runGit(args, opts),
      runGitBuffer: (args) => this.runGitRaw(args, undefined, 'buffer'),
    };
  }

  private promoteHost(): GitPromoteHost {
    return {
      runId: this.runId,
      runRefPrefix: this.runRefPrefix,
      integrationRef: this.integrationRef,
      faultInjector: this.faultInjector,
      safePointRef: (name) => this.safePointRef(name),
      unitCertRef: (unitId) => this.unitCertRef(unitId),
      unitRef: (unitId) => this.unitRef(unitId),
      baselineRef: (name) => this.baselineRef(name),
      attemptRef: (taskId) => this.attemptRef(taskId),
      ensureRepository: () => this.ensureRepository(),
      getEmptyTreeOid: () => this.getEmptyTreeOid(),
      getRef: (ref) => this.getRef(ref),
      getTipCommit: () => this.getTipCommit(),
      getCommitTree: (oid) => this.getCommitTree(oid),
      isAncestor: (a, b) => this.isAncestor(a, b),
      readReceipt: (oid) => this.readReceipt(oid),
      commitTree: (t, p, m, ts) => this.commitTree(t, p, m, ts),
      updateRefCas: (ref, n, o) => this.updateRefCas(ref, n, o),
      updateRefsBatch: (cmds) => this.updateRefsBatch(cmds),
      versionRefCommands: (u, v, c) => this.versionRefCommands(u, v, c),
      listRefs: async prefixes => [...new Set((await this.runGit(['for-each-ref', '--format=%(refname)', ...prefixes])).trim().split('\n').filter(Boolean))],
    };
  }

  private reconcileHost(): GitReconcileHost {
    return {
      ...this.promoteHost(),
      unitWipRef: (unitId, generation) => this.unitWipRef(unitId, generation),
      getCommitParents: (oid) => this.getCommitParents(oid),
      listReceiptsSince: (a, b) => this.listReceiptsSince(a, b),
      listCommitsSince: async (from, to) => (await this.runGit(['rev-list', '--reverse', `${from}..${to}`])).trim().split('\n').filter(Boolean),
      readCommitMessage: (oid) => this.readCommitMessage(oid),
      promote: (ledger, req) => this.promote(ledger, req),
      recordSafePoint: (ledger, input) => this.recordSafePoint(ledger, input),
      clearAllAttemptRefs: () => this.clearAllAttemptRefs(),
    };
  }

  private async versionRefCommands(unitId: string, version: number, commitOid: string): Promise<string[]> {
    const ref = this.unitVersionRef(unitId, version);
    const existing = await this.getRef(ref);
    if (existing === commitOid) return [`verify ${ref} ${commitOid}`];
    if (existing) throw new ImmutableRefConflictError(ref, commitOid, existing);
    return [`create ${ref} ${commitOid}`];
  }

  private async commitTree(
    treeOid: string,
    parents: readonly string[],
    message: string,
    isoTimestamp: string,
  ): Promise<string> {
    const args = ['commit-tree', treeOid];
    for (const parent of parents) args.push('-p', parent);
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
    await this.runGit(['update-ref', '--stdin'], { stdin: `${commands.join('\n')}\n` });
  }

  private async updateRefCas(ref: string, newOid: string, expectedOldOid: string): Promise<void> {
    try {
      await this.runGit(['update-ref', ref, newOid, expectedOldOid]);
    } catch (err) {
      const actualTip = await this.getRef(ref);
      const stderr = (err as { stderr?: string }).stderr ?? (err as Error).message;
      if (
        stderr.includes('cannot lock ref')
        || stderr.includes('is at')
        || stderr.includes('expected')
        || actualTip !== expectedOldOid
      ) {
        throw new CasConflictError(ref, expectedOldOid, actualTip);
      }
      throw err;
    }
  }

  private readRefs(refs: readonly string[]): Promise<ReadonlyMap<string, string>> {
    return readRefs((args) => this.runGit(args, { rejectStderr: true }), refs);
  }

  private async runGit(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string>; readonly rejectStderr?: boolean },
  ): Promise<string> {
    const gitDir = await this.ensureRepository();
    return this.runGitRaw([`--git-dir=${gitDir}`, ...args], options);
  }

  private runGitRaw(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string>; readonly rejectStderr?: boolean },
  ): Promise<string>;
  private runGitRaw(args: readonly string[], options: undefined, encoding: 'buffer'): Promise<Buffer>;
  private async runGitRaw(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string>; readonly rejectStderr?: boolean },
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
    const child = execFileAsync('git', [...args], { env, maxBuffer: MAX_GIT_BUFFER, encoding });
    if (options?.stdin !== undefined) child.child.stdin?.end(options.stdin, 'utf-8');
    const { stdout, stderr } = await child;
    if (options?.rejectStderr && stderr.toString().trim()) {
      throw new Error(`Git reported a diagnostic: ${stderr.toString().trim()}`);
    }
    return stdout;
  }
}
