/**
 * Git snapshot store for a run. `run.db` owns every moving pointer (run head,
 * unit tips, WIP, safe points); Git stores immutable trees and commits and keeps
 * ledger-referenced objects reachable through OID-keyed pin refs
 * (`refs/aamf/runs/<runId>/pins/<oid>`).
 *
 * Publication is prepare, pin, commit: build the commit, pin it, then accept it
 * with one `run.db` transaction. Operator branches change only through explicit
 * export. Never mutates operator HEAD, checked-out branches, operator index, or
 * dirty/untracked operator files.
 *
 * @module workspace/git-repo
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { chmod, lstat, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  SafePointKind,
  SafePointRecord,
  UnitCertificate,
  UnitWipState,
} from '../spec/contracts.js';
import { asRunId, type RunId } from '../spec/ids.js';
import { ensureDir } from '../util/fs.js';
import { readRefs } from './git/ref-reads.js';
import {
  initRunOp,
  pinAttemptTreeOp,
  promoteOp,
  recordSafePointOp,
  recordUnitCertificateOp,
  storeBaselineOp,
  attemptPinHolder,
  type GitStoreHost,
} from './git/promote.js';
import {
  ExportConflictError,
  ObjectIntegrityError,
  type ExcludeMatcher,
  type ExportRequest,
  type ExportResult,
  type FaultInjector,
  type GitWorkspaceRepoOptions,
  type IntegrityResult,
  type MergeTreesResult,
  type PromoteRequest,
  type PromoteResult,
  type TreeDiffEntry,
  type TreeEntry,
} from './git/receipts.js';
import {
  beginRecoveryOp,
  exportRefOp,
  finishRecoveryOp,
  loadUnitWipOp,
  rewindToSafePointOp,
  saveUnitWipOp,
  verifyIntegrityOp,
  type GitRecoveryHost,
} from './git/recovery.js';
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
  ExportConflictError,
  ObjectIntegrityError,
  compareGitTreePaths,
  diffTreeEntriesInMemory,
};
export type {
  ExcludeMatcher,
  ExportRequest,
  ExportResult,
  FaultInjector,
  GitWorkspaceRepoOptions,
  IntegrityResult,
  MergeTreesResult,
  PromoteRequest,
  PromoteResult,
  TreeDiffEntry,
  TreeEntry,
};

const execFileAsync = promisify(execFile);
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const MAX_COMMIT_CACHE = 4096;
/** Flush objects and refs before run.db refers to them. Batch mode amortizes the hardware flush per process. */
const DURABILITY_CONFIG = ['-c', 'core.fsync=objects,reference', '-c', 'core.fsyncMethod=batch'] as const;

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
}

export class BinaryTreePatchError extends Error {}

function isPlainRefSegment(raw: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(raw);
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
  | 'pinNamespace'
  | 'ensureRepository'
  | 'getGitDir'
  | 'getEmptyTreeOid'
  | 'initRun'
  | 'getRef'
  | 'getCommitTree'
  | 'getCommitParents'
  | 'isAncestor'
  | 'promote'
  | 'verifyIntegrity'
  | 'exportRef'
  | 'recordSafePoint'
  | 'createLocalCheckpointCommit'
  | 'recordUnitCertificate'
  | 'storeBaseline'
  | 'pinAttemptTree'
  | 'clearAttemptRef'
  | 'saveUnitWip'
  | 'loadUnitWip'
  | 'clearUnitWip'
  | 'rewindToSafePoint'
  | 'beginRecovery'
  | 'finishRecovery'
  | 'writeTreeFromDir'
  | 'readTreeEntries'
  | 'buildTreeFromEntries'
  | 'materializeTreeToDir'
  | 'diffTrees'
  | 'diffTreesPatch'
  | 'writeTextTreePatch'
  | 'digestBlob'
  | 'readCommitPatch'
  | 'applyPatch'
  | 'readBlob'
  | 'readBlobBytes'
  | 'mergeTrees'
>;

export type GitTreeEntryReader = Pick<WorkspaceGitRepo, 'readTreeEntries'>;
export type GitTreeReader = GitTreeEntryReader & Pick<WorkspaceGitRepo, 'readBlob'>;
export type GitTreeDiffReader = Pick<WorkspaceGitRepo, 'diffTrees'>;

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

  /** Ref namespace holding one pin ref per ledger-retained object. */
  get pinNamespace(): string {
    const segment = isPlainRefSegment(this.runId)
      ? this.runId
      : `encoded-${createHash('sha256').update(this.runId).digest('hex')}`;
    return `refs/aamf/runs/${segment}/pins`;
  }

  async ensureRepository(): Promise<string> {
    if (this.resolvedGitDir) return this.resolvedGitDir;

    const dotGit = join(this.targetRoot, '.git');
    const dotGitStat = await lstat(dotGit).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!dotGitStat) {
      if (!this.autoInit) {
        throw new Error(`Target path is not a Git repository: ${this.targetRoot}`);
      }
      await ensureDir(this.targetRoot);
      await this.runGitRaw(['init', '--quiet', '--initial-branch=main', '--', this.targetRoot]);
    }
    await ensureDir(join(this.stateDir, 'git-tmp'));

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

  // ─── Run Initialization, Publication & Integrity ──────────────────────────

  /** Create the run root commit, pin it, and initialize `run.db` with it as the head. */
  async initRun(ledger: RunLedger, options: {
    readonly planHash: string;
    readonly generation?: number;
    readonly initialTreeOid?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly created: boolean }> {
    return initRunOp(this.storeHost(), ledger, options);
  }

  async promote(ledger: RunLedger, request: PromoteRequest): Promise<PromoteResult> {
    return promoteOp(this.storeHost(), ledger, request);
  }

  /** Finish interrupted recovery, validate every ledger-referenced object, and sweep unheld pins. */
  async verifyIntegrity(ledger: RunLedger): Promise<IntegrityResult> {
    return verifyIntegrityOp(this.recoveryHost(), ledger);
  }

  /** Point an operator ref at a recorded commit with an expected-old compare-and-swap. */
  async exportRef(request: ExportRequest): Promise<ExportResult> {
    return exportRefOp(this.recoveryHost(), request);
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
    return recordSafePointOp(this.storeHost(), ledger, input);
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
    return recordUnitCertificateOp(this.storeHost(), ledger, input);
  }

  async storeBaseline(ledger: RunLedger, name: string, treeOid: string): Promise<string> {
    return storeBaselineOp(this.storeHost(), ledger, name, treeOid);
  }

  async pinAttemptTree(ledger: RunLedger, taskId: string, treeOid: string): Promise<string> {
    return pinAttemptTreeOp(this.storeHost(), ledger, taskId, treeOid);
  }

  clearAttemptRef(ledger: RunLedger, taskId: string): Promise<void> {
    ledger.releaseObject(undefined, attemptPinHolder(taskId));
    return Promise.resolve();
  }

  async saveUnitWip(input: {
    readonly ledger: RunLedger;
    readonly state: UnitWipState;
    readonly treeOid: string;
    readonly expectedOldCommit: string;
    readonly parentCommits?: readonly string[];
    readonly subject?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState }> {
    return saveUnitWipOp(this.storeHost(), input);
  }

  async loadUnitWip(
    unitId: string,
    expected: { readonly generation: number; readonly planHash: string },
    ledger: RunLedger,
  ): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState } | undefined> {
    return loadUnitWipOp(this.storeHost(), unitId, expected, ledger);
  }

  clearUnitWip(unitId: string, generation: number, ledger: RunLedger, expectedOldCommit?: string): Promise<void> {
    ledger.clearUnitWip(unitId, generation, expectedOldCommit);
    return Promise.resolve();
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
    return rewindToSafePointOp(this.recoveryHost(), ledger, safePointName, reason);
  }

  async beginRecovery(
    ledger: RunLedger,
    input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>,
  ): Promise<RecoveryIntent> {
    return beginRecoveryOp(this.recoveryHost(), ledger, input);
  }

  async finishRecovery(ledger: RunLedger, initial: RecoveryIntent): Promise<RecoveryIntent> {
    return finishRecoveryOp(this.recoveryHost(), ledger, initial);
  }

  // ─── Tree Operations ──────────────────────────────────────────────────────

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

  /** Write a complete patch for one literal path. Return false when that path is unchanged. */
  async writeTextTreePatch(baseTree: string, targetTree: string, path: string, outputPath: string): Promise<boolean> {
    if (baseTree === targetTree) return false;
    const scope = [baseTree, targetTree, '--', `:(top,literal)${path}`, `:(top,literal,exclude)${path}/`];
    const diff = ['diff-tree', '-r', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];
    const stats = await this.runGit([...diff, '--raw', '--numstat', '-z', ...scope]);
    if (!stats) return false;
    if (/^:(?:160000 \d+|\d+ 160000) /.test(stats)) throw new Error('Git link diff has no inspectable source patch');
    if (/(?:^|\0)-\t-\t/.test(stats)) throw new BinaryTreePatchError('binary diff has no inspectable text patch');
    await writeFile(outputPath, '', { flag: 'wx', mode: 0o600 });
    try {
      // Let Git stream the bytes directly to disk, avoiding both prompt and child stdout buffering limits.
      await this.runGit([...diff, '-p', '-U3', `--output=${outputPath}`, ...scope]);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let hasContent = false;
      for await (const chunk of createReadStream(outputPath)) {
        hasContent = true;
        if (chunk.includes(0)) throw new BinaryTreePatchError('patch contains opaque bytes');
        try {
          decoder.decode(chunk, { stream: true });
        } catch {
          throw new BinaryTreePatchError('patch is not valid UTF-8');
        }
      }
      try {
        decoder.decode();
      } catch {
        throw new BinaryTreePatchError('patch is not valid UTF-8');
      }
      if (!hasContent) throw new Error('Git produced an empty patch for a changed path');
      await chmod(outputPath, 0o400);
      return true;
    } catch (error) {
      await rm(outputPath, { force: true });
      throw error;
    }
  }

  /** Hash the immutable blob without sending opaque bytes through a patch or buffering them. */
  async digestBlob(blobOid: string): Promise<string> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(blobOid)) throw new Error(`Invalid Git object id: ${blobOid}`);
    const gitDir = await this.ensureRepository();
    const child = spawn('git', [`--git-dir=${gitDir}`, 'cat-file', 'blob', blobOid], {
      env: gitEnvironment(), stdio: ['ignore', 'pipe', 'ignore'],
    });
    const digest = async () => {
      const hash = createHash('sha256');
      for await (const chunk of child.stdout) hash.update(chunk);
      return hash.digest('hex');
    };
    const [[code], sha256] = await Promise.all([once(child, 'close'), digest()]);
    if (code !== 0) throw new Error(`Unable to hash Git blob ${blobOid}`);
    return sha256;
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

  private storeHost(): GitStoreHost {
    return {
      runId: this.runId,
      faultInjector: this.faultInjector,
      ensureRepository: () => this.ensureRepository(),
      getEmptyTreeOid: () => this.getEmptyTreeOid(),
      getCommitTree: (oid) => this.getCommitTree(oid),
      isAncestor: (a, b) => this.isAncestor(a, b),
      commitTree: (t, p, m, ts) => this.commitTree(t, p, m, ts),
      pinObjects: (oids) => this.pinObjects(oids),
    };
  }

  private recoveryHost(): GitRecoveryHost {
    return {
      ...this.storeHost(),
      pinNamespace: this.pinNamespace,
      getRef: (ref) => this.getRef(ref),
      listPinRefs: () => this.listPinRefs(),
      deletePinRefs: (oids) => this.deletePinRefs(oids),
      missingObjects: (oids) => this.missingObjects(oids),
      checkedOutRefs: () => this.checkedOutRefs(),
      updateRefsBatch: (cmds) => this.updateRefsBatch(cmds),
      promote: (ledger, req) => this.promote(ledger, req),
    };
  }

  // ─── Object Pins ──────────────────────────────────────────────────────────

  private pinRef(oid: string): string {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new Error(`Invalid Git object id: ${oid}`);
    return `${this.pinNamespace}/${oid}`;
  }

  async pinObjects(oids: readonly string[]): Promise<void> {
    await this.updateRefsBatch([...new Set(oids)].map(oid => `update ${this.pinRef(oid)} ${oid}`));
  }

  async listPinRefs(): Promise<ReadonlySet<string>> {
    const prefix = `${this.pinNamespace}/`;
    const raw = await this.runGit(['for-each-ref', '--format=%(refname)%09%(objectname)', '--', prefix], { rejectStderr: true });
    const pinned = new Set<string>();
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const [ref, oid] = line.split('\t');
      if (ref === `${prefix}${oid}`) pinned.add(oid!);
    }
    return pinned;
  }

  async deletePinRefs(oids: readonly string[]): Promise<void> {
    await this.updateRefsBatch([...new Set(oids)].map(oid => `delete ${this.pinRef(oid)} ${oid}`));
  }

  async missingObjects(oids: readonly string[]): Promise<string[]> {
    const unique = [...new Set(oids)];
    if (unique.length === 0) return [];
    const raw = await this.runGit(['cat-file', '--batch-check=%(objectname)'], { stdin: `${unique.join('\n')}\n` });
    return raw.split('\n').flatMap(line => line.endsWith(' missing') ? [line.slice(0, -' missing'.length)] : []);
  }

  private async checkedOutRefs(): Promise<ReadonlySet<string>> {
    const raw = await this.runGit(['worktree', 'list', '--porcelain']);
    return new Set(raw.split('\n').flatMap(line => line.startsWith('branch ') ? [line.slice('branch '.length)] : []));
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
    return commitOid;
  }

  private async updateRefsBatch(commands: readonly string[]): Promise<void> {
    if (commands.length === 0) return;
    await this.runGit(['update-ref', '--stdin'], { stdin: `${commands.join('\n')}\n` });
  }

  private readRefs(refs: readonly string[]): Promise<ReadonlyMap<string, string>> {
    return readRefs((args) => this.runGit(args, { rejectStderr: true }), refs);
  }

  private async runGit(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string>; readonly rejectStderr?: boolean },
  ): Promise<string> {
    const gitDir = await this.ensureRepository();
    return this.runGitRaw([...DURABILITY_CONFIG, `--git-dir=${gitDir}`, ...args], options);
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
    const env = { ...gitEnvironment(), ...options?.env };
    const child = execFileAsync('git', [...args], { env, maxBuffer: MAX_GIT_BUFFER, encoding });
    if (options?.stdin !== undefined) child.child.stdin?.end(options.stdin, 'utf-8');
    const { stdout, stderr } = await child;
    if (options?.rejectStderr && stderr.toString().trim()) {
      throw new Error(`Git reported a diagnostic: ${stderr.toString().trim()}`);
    }
    return stdout;
  }
}
