import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isPathInsideRoot } from '../util/fs.js';
import { getBuildOutputMarkers, getTargetExcludedDirs } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';
import type { StubContract } from './stub-contract.js';
import type { NativeGitRun } from './native-git-run.js';
import { preflightFileTransition, transitionFiles, TransitionSetupError } from './checked-tree-transition.js';

/** Heavy dependency/cache directories skipped by snapshots and preserved across rollbacks. */
export const ALWAYS_EXCLUDED_DIRS = getTargetExcludedDirs();

const DEFAULT_BUILD_OUTPUT_MARKERS = getBuildOutputMarkers();
export const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

const SHADOW_GIT_CONFIG_ARGS = [
  '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false',
  '-c', 'core.sparseCheckout=false',
  '-c', 'core.ignorecase=false',
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.eol=lf',
  '-c', 'core.quotePath=false',
  '-c', 'core.symlinks=true',
  '-c', 'core.fileMode=true',
  '-c', 'core.precomposeUnicode=false',
  '-c', `core.attributesfile=${NULL_DEVICE}`,
  '-c', `core.excludesfile=${NULL_DEVICE}`,
] as const;

export function isExcludedManagedDir(
  entryName: string,
  siblingNames: ReadonlySet<string>,
  customPacks?: LanguagePackOverrides,
): boolean {
  const excludedDirs = customPacks ? getTargetExcludedDirs(customPacks) : ALWAYS_EXCLUDED_DIRS;
  if (excludedDirs.has(entryName)) return true;
  const markers = customPacks ? getBuildOutputMarkers(customPacks) : DEFAULT_BUILD_OUTPUT_MARKERS;
  for (const marker of markers) {
    if (entryName === marker.dir && marker.markerFiles.some(file => siblingNames.has(file))) {
      return true;
    }
  }
  return false;
}

export class UnsupportedTargetEntryError extends Error {
  constructor(relPath: string, reason: string) {
    super(`Unsupported target filesystem entry "${relPath}": ${reason}`);
    this.name = 'UnsupportedTargetEntryError';
  }
}

export class UnexpectedGitMutationError extends Error {
  constructor(scopeId: string, details: string) {
    super(
      `Unexpected target Git metadata mutation detected during transaction "${scopeId}": ${details}. ` +
      'Agents must not run git add/commit/reset/checkout; stopping execution without rewriting Git history.',
    );
    this.name = 'UnexpectedGitMutationError';
  }
}

export class ActiveTransactionError extends Error {
  constructor(requestedScopeId: string, activeScopeId: string) {
    super(
      `Cannot begin target transaction "${requestedScopeId}" while transaction "${activeScopeId}" is still active. ` +
      'Only one transaction may own mutations in the target working tree at a time.',
    );
    this.name = 'ActiveTransactionError';
  }
}

export class RecoveryAnchorIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryAnchorIntegrityError';
  }
}

export interface TargetGitFingerprint {
  isGitRepo: boolean;
  headFile?: string | null;
  headSha?: string | null;
  indexSha256?: string | null;
  /** Read-only, versioned staging identity; never substitutes for a transaction's raw-index guard. */
  indexEntriesV1?: string;
  refsSha256?: string | null;
}

export type TransactionStatus = 'active' | 'accepted' | 'published';

export interface TransactionPublicationPlan {
  required: boolean;
  commitMessage: string;
  allowEmpty: boolean;
  /** Stage manifest at durable acceptance, before the publisher may touch any public Git state. */
  acceptedIndexEntriesV1?: string;
  publishedCommitSha?: string;
  prepared?: PreparedGitPublication;
}

export interface PreparedGitPublication {
  id: string;
  parent: string | null;
  headFile: string;
  priorRefs: string | null;
  tree: string;
  commit: string | null;
  indexBefore: string | null;
  indexBeforeLogicalV1?: string;
  indexAfter: string;
  installation?: { before: string | null; after: string; lockGeneration?: string };
}

export interface TransactionCompletionRef {
  /** Cadre execution ID of the step node that commits/completes this transaction. */
  executionId: string;
  /** Cadre flowId owning that execution ID. */
  flowId: string;
  /** Owning pipeline phase (0-8). */
  ownerPhase: number;
  /** Subflow checkpoint key when the node belongs to a dynamic subflow; omit for top-level flow. */
  subflowKey?: string;
}

export interface TransactionJournalEntry {
  epochSeal?: EpochSeal;
  provisional?: {
    stubContract?: StubContract;
    operationId?: string;
    validationPaths?: string[];
    /** Managed paths modified solely by deterministic runtime module wiring (not worker-authored). */
    wiringPaths?: string[];
    revalidatedReceiptIds?: string[];
    historicalTaskIds?: string[];
    /** Not certified on intendedTree: consumers and the seal must discharge these checks. */
    deferredHistoricalTaskIds?: string[];
    kind: 'task' | 'repair';
    epochIndex: number;
    planFingerprint: string;
    intendedTree: string;
    executionRefs: TransactionCompletionRef[];
    repairId?: string;
  };
  version: 2;
  scopeId: string;
  createdAt: string;
  status: TransactionStatus;
  baselineTree: string;
  candidateTree?: string;
  changedPaths?: string[];
  taskIds: string[];
  executionScopePrefix?: string;
  executionScopePrefixes?: string[];
  completionRef?: TransactionCompletionRef;
  gitFingerprint?: TargetGitFingerprint;
  targetPath?: string;
  publishedGitFingerprint?: TargetGitFingerprint;
  publication?: TransactionPublicationPlan;
}

export interface TransactionAcceptResult {
  scopeId: string;
  baselineTree: string;
  candidateTree: string;
  changedPaths: string[];
}

export interface EpochSeal {
  /** Exact managed tree on which the configured whole-workspace test suite passed. */
  workspaceRegression?: { treeOid: string; taskIds: string[] };
  stubContractChecks?: Record<string, { originTreeOid: string; verifierSha256?: string }>;
  epochIndex: number;
  planFingerprint: string;
  integratedTreeOid: string;
  candidateTreeOid: string;
  /** The validated task set, never all planner bindings or quarantined tasks. */
  receipts: Array<{ taskId: string; receiptId: string }>;
  reverifiedTaskIds: string[];
}

interface JournalInspection {
  entry?: TransactionJournalEntry;
  stages?: Array<{ path: string; status: TransactionStatus; tree: string; operationId: string }>;
}

const uuidPattern = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const looseJournalStage = new RegExp(`^\\.tmp-${uuidPattern}$`);
const namedJournalStage = new RegExp(`^([a-f0-9]{64})-(active|accepted|published)-([a-f0-9]{40}|[a-f0-9]{64})-${uuidPattern}\\.prepared$`);
const oldNamedJournalStage = /^([a-f0-9]{64})-(active|accepted|published)\.prepared$/;
const archivedJournalStage = new RegExp(`^${uuidPattern}\\.abandoned$`);

function uniqueTaskIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length > 0) && new Set(ids).size === ids.length;
}

function compatibleJournalTasks(entry: TransactionJournalEntry, image: TransactionJournalEntry): boolean {
  if (!uniqueTaskIds(entry.taskIds) || !uniqueTaskIds(image.taskIds)) return false;
  const eligible = new Set(entry.taskIds);
  if (!image.taskIds.every(id => eligible.has(id))) return false;
  const closing = /^phase-4-epoch-(\d+)$/.exec(entry.scopeId);
  if (entry.status === 'active' && image.status === 'accepted' && closing) {
    if (image.epochSeal) {
      const sealed = image.epochSeal.receipts.map(r => r.taskId);
      return image.epochSeal.epochIndex === Number(closing[1]) && image.epochSeal.candidateTreeOid === image.candidateTree &&
        uniqueTaskIds(sealed) && sealed.length === image.taskIds.length && sealed.every(id => image.taskIds.includes(id));
    }
    // Legacy finalization could narrow planner bindings to the validated subset.
    return true;
  }
  return image.taskIds.length === eligible.size;
}

export interface TreeDiffResult {
  added: string[];
  modified: string[];
  deleted: string[];
  allChanged: string[];
}

export interface UnifiedTreeDiffOptions {
  /** Optional target paths (relative to targetRoot or absolute inside targetRoot) to scope the diff. */
  paths?: readonly string[];
  /** Maximum UTF-8 byte length of the returned diff string (including any truncation notice). */
  maxBytes?: number;
  /** Number of unified diff context lines (`-U<n>`, default 3). */
  contextLines?: number;
}

export interface UnifiedTreeDiffResult {
  diff: string;
  truncated: boolean;
}

export type TargetChangeRecovery =
  | {
      outcome: 'rolled-back';
      entry: TransactionJournalEntry;
      scopeId: string;
      taskIds: string[];
      executionScopePrefix?: string;
      executionScopePrefixes?: string[];
      completionRef?: TransactionCompletionRef;
    }
  | {
      outcome: 'accepted-pending-publish';
      scopeId: string;
      taskIds: string[];
      executionScopePrefix?: string;
      entry: TransactionJournalEntry;
    }
  | {
      outcome: 'published-pending-release';
      scopeId: string;
      taskIds: string[];
      executionScopePrefix?: string;
      entry: TransactionJournalEntry;
    };

export interface TargetChangeSetLogger {
  info(message: string): void;
  warn(message: string): void;
}

interface ManagedEntry {
  relPath: string;
  absPath: string;
  kind: 'file' | 'symlink';
  mode: '100644' | '100755' | '120000';
}

export interface TreeEntry {
  mode: '100644' | '100755' | '120000';
  sha: string;
}

function sha256Buffer(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sliceUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf-8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf-8');
}

function truncateUnifiedDiff(rawDiff: string, maxBytes: number): UnifiedTreeDiffResult {
  const limit = Math.max(0, Math.floor(maxBytes));
  const totalBytes = Buffer.byteLength(rawDiff, 'utf-8');
  if (totalBytes <= limit) {
    return { diff: rawDiff, truncated: false };
  }
  if (limit === 0) {
    return { diff: '', truncated: true };
  }

  const notice = `\n... [diff truncated at ${limit} bytes (${totalBytes} bytes total); inspect remaining changes with view/rg]\n`;
  const noticeBytes = Buffer.byteLength(notice, 'utf-8');
  if (noticeBytes >= limit) {
    return { diff: sliceUtf8Safe(notice.trimStart(), limit), truncated: true };
  }

  let prefix = sliceUtf8Safe(rawDiff, limit - noticeBytes);
  const lastNewline = prefix.lastIndexOf('\n');
  if (lastNewline > 0) {
    prefix = prefix.slice(0, lastNewline);
  }
  return {
    diff: `${prefix}${notice}`,
    truncated: true,
  };
}

function runGitProcess(
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: Buffer | string;
  } = {},
): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
        exitCode: code ?? -1,
      });
    });
    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

async function walkManagedTree(
  targetRoot: string,
  customPacks: LanguagePackOverrides | undefined,
  relPrefix = '',
  out: ManagedEntry[] = [],
  tracked?: ReadonlySet<string>,
  trackedOnly = false,
): Promise<ManagedEntry[]> {
  const dirPath = relPrefix ? join(targetRoot, relPrefix) : targetRoot;
  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw error;
  }

  names.sort();
  const siblingNames = new Set(names);

  for (const name of names) {
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    if (trackedOnly && !tracked?.has(relPath)) continue;
    const absPath = join(dirPath, name);
    const stat = await lstat(absPath);

    if (name === '.git') {
      if (relPrefix === '') {
        continue;
      }
      throw new UnsupportedTargetEntryError(
        relPath,
        'nested .git repository or submodule inside managed target tree is not supported',
      );
    }

    if (stat.isDirectory()) {
      const excluded = isExcludedManagedDir(name, siblingNames, customPacks);
      if (excluded && !tracked?.has(relPath)) continue;
      await walkManagedTree(targetRoot, customPacks, relPath, out, tracked, trackedOnly || excluded);
    } else if (stat.isSymbolicLink()) {
      out.push({ relPath, absPath, kind: 'symlink', mode: '120000' });
    } else if (stat.isFile()) {
      const isExecutable = process.platform !== 'win32' && (stat.mode & 0o111) !== 0;
      out.push({
        relPath,
        absPath,
        kind: 'file',
        mode: isExecutable ? '100755' : '100644',
      });
    } else {
      throw new UnsupportedTargetEntryError(
        relPath,
        'special filesystem entries (FIFO, socket, or device nodes) are not supported',
      );
    }
  }

  return out;
}

/**
 * Single shadow-Git transaction engine for AAMF target mutations.
 *
 * Uses a private bare Git object store under AAMF's state directory so
 * snapshots, diffs, and rollbacks work identically with or without a user
 * Git repository and never touch the target repository's index or refs.
 */
export class TargetChangeSetManager {
  private readonly objectGitDir: string;
  private readonly journalDir: string;
  private readonly journalStagingDir: string;
  private readonly tempDir: string;
  private readonly taskScopes = new Map<string, string>();
  private readonly scopePrefixes = new Map<string, string>();
  private readonly scopeCompletionRefs = new Map<string, TransactionCompletionRef>();
  private shadowStoreInitialized = false;

  constructor(
    private readonly targetRoot: string,
    private readonly stateDir: string,
    private readonly logger: TargetChangeSetLogger,
    private readonly customPacks?: LanguagePackOverrides,
    readonly nativeGit?: NativeGitRun,
  ) {
    this.objectGitDir = nativeGit?.gitDir ?? join(stateDir, 'shadow-git');
    this.journalDir = join(stateDir, 'transaction-journal');
    this.journalStagingDir = join(stateDir, 'transaction-journal-staging');
    this.tempDir = join(stateDir, 'shadow-tmp');
  }

  bindTask(
    taskId: string,
    scopeId: string,
    executionScopePrefix?: string,
    completionRef?: TransactionCompletionRef,
  ): void {
    this.taskScopes.set(taskId, scopeId);
    if (executionScopePrefix) {
      this.scopePrefixes.set(scopeId, executionScopePrefix);
    }
    if (completionRef) {
      this.scopeCompletionRefs.set(scopeId, completionRef);
    }
  }

  scopeForTask(taskId: string): string {
    return this.taskScopes.get(taskId) ?? taskId;
  }

  isSharedTaskScope(taskId: string): boolean {
    const scopeId = this.scopeForTask(taskId);
    let bindings = 0;
    for (const boundScope of this.taskScopes.values()) {
      if (boundScope === scopeId) bindings++;
      if (bindings > 1) return true;
    }
    return false;
  }

  async has(scopeId: string): Promise<boolean> {
    return (await this.readJournal(scopeId)) !== undefined;
  }

  async getJournalEntry(scopeId: string): Promise<TransactionJournalEntry | undefined> {
    return this.readJournal(scopeId);
  }

  /**
   * Begin a target-mutating transaction for `scopeId`.
   * Captures the managed baseline tree into the private shadow-Git store and
   * fingerprints target Git metadata to detect unexpected agent Git mutations.
   */
  async begin(
    scopeId: string,
    options: {
      expectedBaseline?: string;
      provisional?: TransactionJournalEntry['provisional'];
      taskIds?: string[];
      executionScopePrefix?: string;
      executionScopePrefixes?: string[];
      completionRef?: TransactionCompletionRef;
    } = {},
  ): Promise<TransactionJournalEntry> {
    const existing = await this.readJournal(scopeId);
    if (existing) {
      if (existing.status !== 'active') {
        throw new ActiveTransactionError(scopeId, `${existing.scopeId} (${existing.status})`);
      }
      return existing;
    }

    const pending = await this.inspectPending();
    if (pending) {
      throw new ActiveTransactionError(scopeId, pending.scopeId);
    }

    await this.ensureShadowStore();
    await mkdir(this.targetRoot, { recursive: true });
    await mkdir(this.journalDir, { recursive: true });

    const baselineTree = await this.captureSnapshotTree();
    if (options.expectedBaseline && baselineTree !== options.expectedBaseline) {
      throw new RecoveryAnchorIntegrityError(`Canonical target drift before ${scopeId}; refusing to overwrite intervening edits.`);
    }
    const gitFingerprint = await this.captureGitMetadataFingerprint();

    const boundTaskIds = [...this.taskScopes.entries()]
      .filter(([, boundScope]) => boundScope === scopeId)
      .map(([taskId]) => taskId);
    const taskIds = [...new Set(options.taskIds ?? boundTaskIds)].sort();
    const executionScopePrefix = options.executionScopePrefix ?? this.scopePrefixes.get(scopeId);
    const completionRef = options.completionRef ?? this.scopeCompletionRefs.get(scopeId);

    const entry: TransactionJournalEntry = {
      version: 2,
      scopeId,
      createdAt: new Date().toISOString(),
      status: 'active',
      targetPath: await realpath(this.targetRoot),
      ...(options.provisional ? { provisional: options.provisional } : {}),
      baselineTree,
      taskIds,
      ...(executionScopePrefix ? { executionScopePrefix } : {}),
      ...(options.executionScopePrefixes?.length ? { executionScopePrefixes: [...options.executionScopePrefixes] } : {}),
      ...(completionRef ? { completionRef } : {}),
      gitFingerprint,
    };

    await this.writeJournal(entry);
    this.logger.info(`Captured target transaction baseline ${scopeId} (tree=${baselineTree.slice(0, 12)})`);
    return entry;
  }

  /**
   * Durably accept a validated candidate transaction.
   * Verifies that target Git metadata was not mutated by an agent, captures
   * the candidate tree in the shadow-Git store, computes the exact managed
   * change set, and persists the `'accepted'` journal state.
   */
  async accept(
    scopeId: string,
    options: {
      publish?: { commitMessage: string; allowEmpty?: boolean };
      completionRef?: TransactionCompletionRef;
      releaseImmediately?: boolean;
      preparedPublication?: PreparedGitPublication;
      indexProjection?: { publicationId: string; before: string | null; after: string; lockGeneration?: string };
      /** Optional earlier shadow-Git tree OID to diff against (e.g. start of a multi-batch epoch). */
      diffBaselineTree?: string;
      validatedTaskIds?: string[];
      epochSeal?: EpochSeal;
    } = {},
  ): Promise<TransactionAcceptResult> {
    const entry = await this.readJournal(scopeId);
    if (!entry) {
      throw new Error(`Cannot accept unknown target transaction "${scopeId}"`);
    }

    const completionRef = options.completionRef ?? entry.completionRef ?? this.scopeCompletionRefs.get(scopeId);

    if (entry.status === 'active') {
      const candidateTree = await this.captureSnapshotTree();
      if (options.epochSeal && candidateTree !== options.epochSeal.candidateTreeOid) {
        throw new RecoveryAnchorIntegrityError(`Target changed after final parity validation for ${scopeId}; retaining unaccepted journal.`);
      }
      if (entry.provisional && candidateTree !== entry.provisional.intendedTree) {
        throw new RecoveryAnchorIntegrityError(`Canonical target drift during ${scopeId}; candidate not accepted.`);
      }
      const diffBase = options.diffBaselineTree ?? entry.baselineTree;
      const diff = await this.diffTrees(diffBase, candidateTree);
      const acceptedGit = await this.captureGitMetadataFingerprint({ logicalIndex: Boolean(options.publish) });
      await this.assertGitMetadataUnchanged(scopeId, entry.gitFingerprint, acceptedGit);

      const updated: TransactionJournalEntry = {
        ...entry,
        status: 'accepted',
        candidateTree,
        ...(options.validatedTaskIds ? { taskIds: [...options.validatedTaskIds] } : {}),
        ...(options.epochSeal ? { epochSeal: options.epochSeal } : {}),
        changedPaths: diff.allChanged,
        ...(completionRef ? { completionRef } : {}),
        publication: options.publish
          ? {
              required: true,
              commitMessage: options.publish.commitMessage,
              allowEmpty: options.publish.allowEmpty ?? false,
              ...(acceptedGit.indexEntriesV1 ? { acceptedIndexEntriesV1: acceptedGit.indexEntriesV1 } : {}),
            }
          : {
              required: false,
              commitMessage: '',
              allowEmpty: false,
            },
      };
      // The WAL must never be the only reference to an accepted, otherwise collectable gate tree.
      if (this.nativeGit) await this.nativeGit.attachWorktree(this.targetRoot, candidateTree);
      await this.writeJournal(updated);
      this.logger.info(
        `Durably accepted target transaction ${scopeId} (${diff.allChanged.length} changed path(s), tree=${candidateTree.slice(0, 12)})`,
      );

      if (options.releaseImmediately) {
        await this.release(scopeId);
      }

      return {
        scopeId,
        baselineTree: entry.baselineTree,
        candidateTree,
        changedPaths: diff.allChanged,
      };
    }

    if (options.indexProjection) {
      const { publicationId, ...handoff } = options.indexProjection;
      const pinned = entry.publication?.prepared;
      if (entry.status !== 'accepted' || !pinned || pinned.id !== publicationId || !/^[a-f0-9]{64}$/.test(handoff.after) ||
          (handoff.before !== null && !/^[a-f0-9]{64}$/.test(handoff.before))) {
        throw new RecoveryAnchorIntegrityError(`No matching immutable publication for refreshed index in ${scopeId}.`);
      }
      await this.writeJournal({ ...entry, publication: { ...entry.publication!,
        prepared: { ...pinned, installation: handoff } } });
    } else if ((completionRef && !entry.completionRef) || options.preparedPublication) {
      if (options.preparedPublication && (entry.status !== 'accepted' || !entry.publication || entry.publication.prepared)) {
        throw new RecoveryAnchorIntegrityError(`Cannot replace immutable publication intent for ${scopeId}`);
      }
      await this.writeJournal({ ...entry, completionRef,
        ...(options.preparedPublication ? { publication: { ...entry.publication!, ...options.publish, required: true, prepared: options.preparedPublication } } : {}) });
    }

    const candidateTree = entry.candidateTree ?? entry.baselineTree;
    const changedPaths = entry.changedPaths ?? [];
    if (options.releaseImmediately) {
      await this.release(scopeId);
    }
    return {
      scopeId,
      baselineTree: entry.baselineTree,
      candidateTree,
      changedPaths,
    };
  }

  /** Record successful user-visible Git publication on an accepted journal entry. */
  async markPublished(scopeId: string, publishedCommitSha?: string, verified?: TargetGitFingerprint): Promise<void> {
    const entry = await this.readJournal(scopeId);
    if (!entry) return;
    if (verified) await this.assertGitMetadataUnchanged(scopeId, verified);
    const updated: TransactionJournalEntry = {
      ...entry,
      status: 'published',
      publishedGitFingerprint: verified ?? await this.captureGitMetadataFingerprint(),
      publication: {
        ...(entry.publication?.prepared ? { prepared: entry.publication.prepared } : {}),
        required: entry.publication?.required ?? true,
        commitMessage: entry.publication?.commitMessage ?? '',
        allowEmpty: entry.publication?.allowEmpty ?? false,
        ...(publishedCommitSha ? { publishedCommitSha } : {}),
      },
    };
    await this.writeJournal(updated);
    if (verified) await this.assertGitMetadataUnchanged(scopeId, verified);
  }

  /**
   * Release the journal entry once durable completion checkpointing and any
   * required Git publication are acknowledged.
   */
  async release(scopeId: string): Promise<void> {
    const { entry, stages } = await this.inspectJournal();
    if (entry?.scopeId === scopeId && stages?.length) {
      await this.ensureJournalStaging();
      for (const stage of stages) await rename(stage.path, join(this.journalStagingDir, `${randomUUID()}.abandoned`));
    }
    await rm(this.journalPath(scopeId), { force: true });
    this.deleteBindings(scopeId);
  }

  /**
   * Roll back an unaccepted (`'active'`) transaction, restoring exact managed
   * files and attributes from its baseline tree without touching target `.git`.
   */
  async rollback(scopeId: string): Promise<void> {
    const entry = await this.readJournal(scopeId);
    if (!entry) return;
    if (entry.status !== 'active') {
      throw new Error(
        `Refusing to roll back already-${entry.status} target transaction "${scopeId}". ` +
        'Accepted work is preserved across publication or checkpoint failures.',
      );
    }

    await this.ensureShadowStore();
    await mkdir(this.targetRoot, { recursive: true });
    if (entry.provisional) {
      await this.validatePendingGit(entry);
      await this.reversePromotion(entry);
    } else await this.restoreSnapshotTree(entry.baselineTree);
    await this.release(scopeId);
    this.logger.warn(`Rolled back target transaction ${scopeId} to baseline tree ${entry.baselineTree.slice(0, 12)}`);
  }

  async rollbackTask(taskId: string): Promise<boolean> {
    const scopeId = this.scopeForTask(taskId);
    const entry = await this.readJournal(scopeId);
    if (!entry || entry.status !== 'active') return false;
    await this.rollback(scopeId);
    return true;
  }

  /** Inspect the WAL without modifying the target, the journal or the shadow store. */
  async inspectPending(): Promise<TransactionJournalEntry | undefined> {
    return (await this.inspectJournal()).entry;
  }

  private async inspectJournal(): Promise<JournalInspection> {
    const privateStages = await this.listPrivateStages();
    try {
      if (!(await lstat(this.journalDir)).isDirectory()) {
        throw new RecoveryAnchorIntegrityError(`Invalid transaction journal directory ${this.journalDir}.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !privateStages.some(file => looseJournalStage.test(file))) return {};
      throw error;
    }
    const entriesOnDisk = await readdir(this.journalDir, { withFileTypes: true });
    if (entriesOnDisk.some(entry => !entry.isFile() || (!entry.name.endsWith('.json') && !looseJournalStage.test(entry.name)))) {
      throw new RecoveryAnchorIntegrityError(`Unexpected entry in transaction journal directory ${this.journalDir}; cannot prove absence of a pending transaction.`);
    }
    if (!entriesOnDisk.length && !privateStages.some(file => looseJournalStage.test(file))) return {};
    const files = entriesOnDisk.filter(file => file.name.endsWith('.json')).map(file => file.name);

    const entries: TransactionJournalEntry[] = [];
    for (const file of files) {
      try {
        const raw = await readFile(join(this.journalDir, file), 'utf-8');
        const parsed = JSON.parse(raw) as TransactionJournalEntry;
        if (parsed.version === 2 && typeof parsed.scopeId === 'string' &&
          this.journalPath(parsed.scopeId) === join(this.journalDir, file) &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parsed.baselineTree) && uniqueTaskIds(parsed.taskIds) &&
          (parsed.status === 'active' || (['accepted', 'published'].includes(parsed.status) &&
            /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parsed.candidateTree ?? '')))) {
          entries.push(parsed);
        } else {
          throw new Error(`Unsupported journal format in ${file}`);
        }
      } catch (err) {
        throw new Error(
          `Target transaction recovery failed: corrupt journal file ${join(this.journalDir, file)} ` +
          `(${err instanceof Error ? err.message : String(err)}). ` +
          'Back up the target and restore the matching journal/checkpoint before resuming.',
        );
      }
    }

    if (!entries.length) throw new RecoveryAnchorIntegrityError('Unpaired legacy staging file; back it up and inspect the missing authoritative journal before resuming.');
    if (entries.length > 1) throw new RecoveryAnchorIntegrityError('Multiple pending target transactions; inspect the journals before resuming.');
    const entry = entries[0]!;
    const key = this.stageKey(entry), identity = this.stageIdentity(entry);
    const sources = [
      ...entriesOnDisk.filter(f => looseJournalStage.test(f.name)).map(f => ({ dir: this.journalDir, name: f.name })),
      ...privateStages.filter(name => looseJournalStage.test(name) || oldNamedJournalStage.exec(name)?.[1] === key ||
        namedJournalStage.exec(name)?.[1] === identity).map(name => ({ dir: this.journalStagingDir, name })),
    ];
    const stages: NonNullable<JournalInspection['stages']> = [];
    for (const { dir, name } of sources) {
      const path = join(dir, name), descriptor = namedJournalStage.exec(name);
      const raw = await readFile(path, 'utf8');
      let image: TransactionJournalEntry | undefined;
      try {
        image = JSON.parse(raw) as TransactionJournalEntry;
        if (!image || typeof image !== 'object' || Array.isArray(image)) throw new RecoveryAnchorIntegrityError(`Malformed staged record ${path}.`);
      }
      catch (error) {
        // A new exclusive slot names the rollback tree at creation, even if the
        // writer was killed mid-payload. Old loose scratch has no such identity.
        if (!descriptor || !(error instanceof SyntaxError)) throw new RecoveryAnchorIntegrityError(`Unreadable journal staging image ${path}: ${String(error)}`);
        const prefix = JSON.stringify(this.stageHeader(entry, descriptor[2] as TransactionStatus, descriptor[3]!), null, 2).slice(0, -2);
        if (!prefix.startsWith(raw) && !raw.startsWith(prefix)) throw new RecoveryAnchorIntegrityError(`Invalid partial prepared journal ${path}; inspect before recovery.`);
      }
      const status = (image?.status ?? descriptor?.[2]) as TransactionStatus;
      const tree = image?.candidateTree ?? (image?.status === 'active' ? image.baselineTree : descriptor?.[3]);
      if ((image && (image.version !== entry.version || image.scopeId !== entry.scopeId || image.createdAt !== entry.createdAt ||
          image.baselineTree !== entry.baselineTree || image.targetPath !== entry.targetPath ||
          JSON.stringify(image.gitFingerprint) !== JSON.stringify(entry.gitFingerprint) || !compatibleJournalTasks(entry, image))) ||
          (descriptor && (descriptor[2] !== status || descriptor[3] !== tree)) ||
          (oldNamedJournalStage.test(name) && oldNamedJournalStage.exec(name)?.[2] !== status) ||
          !(status === entry.status || (entry.status === 'active' && status === 'accepted') || (entry.status === 'accepted' && status === 'published')) ||
          !tree || !await this.hasTreeObject(tree) || (entry.candidateTree && entry.candidateTree !== tree)) {
        throw new RecoveryAnchorIntegrityError(`Unrecognized legacy journal staging image or invalid prepared transition ${path}; retain it for inspection.`);
      }
      stages.push({ path, status, tree, operationId: dir === this.journalDir ? name.slice(5) : key });
    }
    if (new Set(stages.map(s => s.tree)).size > 1) throw new RecoveryAnchorIntegrityError('Ambiguous prepared journal trees; inspect before resuming.');
    return { entry, stages };
  }

  async recoverPending(): Promise<TargetChangeRecovery | undefined> {
    const { entry, stages } = await this.inspectJournal();
    if (!entry) return undefined;
    if (entry.targetPath && entry.targetPath !== await realpath(this.targetRoot)) {
      throw new RecoveryAnchorIntegrityError(`Target identity changed for pending transaction ${entry.scopeId}.`);
    }
    const expected = entry.status === 'active' ? entry.baselineTree : entry.candidateTree!;
    if (entry.publication?.prepared && (entry.status === 'active' || !entry.publication.required)) {
      throw new RecoveryAnchorIntegrityError(`Invalid immutable publication state for ${entry.scopeId}; retaining the journal.`);
    }
    // The publisher reconciles pinned ref/index crash states under Git's native lock.
    const pendingPublication = entry.status === 'accepted' && entry.publication?.prepared;
    if (this.nativeGit) {
      const verified = await this.nativeGit.verified();
      if (entry.status === 'published' || verified.commit !== entry.gitFingerprint?.headSha) {
        const published = await this.nativeGit.verifiedReceipt();
        const accepted = structuredClone(entry);
        accepted.status = 'accepted';
        delete accepted.targetPath;
        delete accepted.publishedGitFingerprint;
        if (accepted.publication) delete accepted.publication.publishedCommitSha;
        if (entry.status === 'active' || !published || !isDeepStrictEqual(accepted, published) ||
            (entry.status === 'published' && entry.publication?.publishedCommitSha !== verified.commit)) {
          throw new RecoveryAnchorIntegrityError(`Verified branch changed during ${entry.scopeId}; retaining the transaction.`);
        }
      }
      // This is a disposable gate checkout, never the operator's directory or index.
      await this.materializeTreeToDirectory(expected, this.targetRoot, expected === verified.tree ? verified.commit : undefined);
    } else if (!pendingPublication) await this.validatePendingGit(entry);
    const staged = stages?.find(s => s.status === 'accepted');
    if (entry.status === 'active' && entry.provisional) {
      await this.reversePromotion(entry);
    } else if (!this.nativeGit && entry.status === 'active' && staged?.status === 'accepted') {
      // A prepared accept is NOT acceptance. Its known bytes only explain how
      // to return to the authoritative active WAL's baseline without guessing.
      await this.transitionSnapshotTree(staged.tree, expected, staged.operationId);
    } else if (!pendingPublication && !await this.matchesSnapshotTree(expected)) {
      throw new RecoveryAnchorIntegrityError(
        `Unexpected managed edits during pending ${entry.status} transaction ${entry.scopeId}. ` +
        `Nothing was overwritten. Back up the target; compare it with tree ${expected} in ${this.objectGitDir} ` +
        '(git archive to a separate directory), restore the expected managed files and retry --resume.',
      );
    }

    if (entry.status === 'active') {
      return {
        outcome: 'rolled-back',
        entry,
        scopeId: entry.scopeId,
        taskIds: entry.taskIds,
        executionScopePrefix: entry.executionScopePrefix,
        ...(entry.executionScopePrefixes?.length ? { executionScopePrefixes: entry.executionScopePrefixes } : {}),
        ...(entry.completionRef ? { completionRef: entry.completionRef } : {}),
      };
    }

    if (entry.status === 'accepted') {
      this.logger.warn(
        `Recovered durably accepted target transaction ${entry.scopeId}; preserving candidate work for pending publication/completion`,
      );
      return {
        outcome: 'accepted-pending-publish',
        scopeId: entry.scopeId,
        taskIds: entry.taskIds,
        executionScopePrefix: entry.executionScopePrefix,
        entry,
      };
    }

    this.logger.warn(`Recovered published target transaction ${entry.scopeId}; retaining its commit for checkpoint release`);
    return {
      outcome: 'published-pending-release',
      scopeId: entry.scopeId,
      taskIds: entry.taskIds,
      executionScopePrefix: entry.executionScopePrefix,
      entry,
    };
  }

  /** Prove the actual stage-0 index, not the working-tree view of a cached diff. */
  async verifyPublicationIndex(entry: TransactionJournalEntry, requiredPaths: readonly string[] = [], indexFile?: string, attributeRoot?: string): Promise<Set<string>> {
    if (!entry.candidateTree) throw new RecoveryAnchorIntegrityError(`Missing accepted publication tree for ${entry.scopeId}`);
    const git = async (args: string[], stdin?: Buffer) => {
      const result = await runGitProcess(args, { cwd: this.targetRoot, stdin,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}) } });
      if (result.exitCode !== 0) throw new RecoveryAnchorIntegrityError(`Cannot inspect publication index: ${result.stderr}`);
      return result.stdout.toString('utf8');
    };
    const changed = new Set(entry.changedPaths);
    const staged = new Set((await git(['diff', '--cached', '--no-renames', '--name-only', '-z'])).split('\0').filter(Boolean));
    const paths = new Set([...staged, ...requiredPaths]);
    if (!paths.size) return staged;
    const index = new Map<string, { mode: string; sha: string }>();
    for (const record of (await git(['ls-files', '--stage', '-z'])).split('\0').filter(Boolean)) {
      const tab = record.indexOf('\t');
      const [mode, sha, stage] = record.slice(0, tab).split(' ');
      if (stage !== '0') throw new RecoveryAnchorIntegrityError(`Unmerged target index for ${entry.scopeId}; refusing publication.`);
      index.set(record.slice(tab + 1), { mode: mode!, sha: sha! });
    }
    const candidate = await this.readTreeEntries(entry.candidateTree);
    for (const path of paths) {
      const want = candidate.get(path), have = index.get(path);
      if (changed.has(path) && have?.mode === want?.mode) {
        if (have?.sha === want?.sha) continue;
        // Target clean filters/line endings and an alternate Git object format
        // can produce a different index blob for the same accepted bytes.
        if (want && have) {
          const blob = await this.runShadowGit(['cat-file', 'blob', want.sha]);
          const args = ['hash-object', ...(want.mode === '120000' ? [] : [`--path=${path}`]), '--stdin'];
          const filtered = attributeRoot ? await this.publicationGit(attributeRoot, args, blob, indexFile) :
            await this.withPublicationRules(entry, '.gitattributes', dir => this.publicationGit(dir, args, blob, indexFile));
          if (filtered.trim() === have.sha) continue;
        }
      }
      throw new RecoveryAnchorIntegrityError(`Staged/index image for ${path} does not match accepted publication ${entry.scopeId}. Preserve your staged edits and restore the journaled index before resuming.`);
    }
    return staged;
  }

  async provenPublicationCommit(entry: TransactionJournalEntry, publicationPaths: readonly string[]): Promise<string | undefined> {
    if (entry.publication?.acceptedIndexEntriesV1 !== undefined) return undefined; // No publisher could have advanced HEAD before its immutable intent.
    if (!entry.publication?.required || !entry.gitFingerprint?.isGitRepo ||
        (await this.captureGitMetadataFingerprint()).headSha === entry.gitFingerprint.headSha) return undefined;
    if (!entry.candidateTree || !await this.matchesSnapshotTree(entry.candidateTree)) {
      throw new RecoveryAnchorIntegrityError('Cannot acknowledge publication: managed target differs from the accepted candidate.');
    }
    const commit = await this.validatePendingGit(entry);
    if (commit) await this.verifyPublicationIndex(entry, publicationPaths);
    return commit;
  }

  /** Project only accepted shadow blobs onto a private copy of the original Git index. */
  async projectPublicationIndex(entry: TransactionJournalEntry, paths: readonly string[], indexFile: string, parent: string | null): Promise<string> {
    return this.withPublicationRules(entry, '.gitattributes', (root, candidateEntries) =>
      this.projectIndexWithRules(entry, paths, indexFile, parent, root, candidateEntries));
  }

  /** Apply only the already-pinned Git entries to a *private copy* of a refreshed
   * index; do not reread worktree bytes, filters, or ignore rules during replay. */
  async reprojectPinnedIndex(indexFile: string, tree: string): Promise<void> {
    const git = async (args: string[], stdin?: Buffer) => {
      const res = await runGitProcess(args, { cwd: this.targetRoot, stdin, env: { ...process.env, GIT_INDEX_FILE: indexFile, GIT_OPTIONAL_LOCKS: '0' } });
      if (res.exitCode !== 0) throw new RecoveryAnchorIntegrityError(`Cannot reproject pinned Git tree: ${res.stderr}`);
      return res.stdout;
    };
    const delta = await git(['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '-z', tree, '--']);
    const deletes: Buffer[] = [], writes: Buffer[] = [];
    for (let pos = 0; pos < delta.length;) {
      const end = delta.indexOf(0, pos), next = delta.indexOf(0, end + 1);
      const meta = end > pos ? /^:([0-7]{6}) [0-7]{6} ([a-f0-9]{40}|[a-f0-9]{64}) [a-f0-9]+ [ADMT]$/.exec(delta.toString('ascii', pos, end)) : null;
      if (!meta || next <= end + 1) throw new RecoveryAnchorIntegrityError('Unexpected or unmerged index in private reprojection.');
      const deletion = meta[1] === '000000';
      (deletion ? deletes : writes).push(Buffer.from(`${deletion ? '0' : meta[1]} ${meta[2]}\t`), delta.subarray(end + 1, next + 1));
      pos = next + 1;
    }
    if (delta.length) await git(['update-index', '-z', '--index-info'], Buffer.concat([...deletes, ...writes]));
    if ((await git(['write-tree'])).toString('ascii').trim() !== tree) throw new RecoveryAnchorIntegrityError('Reprojected index differs from the pinned publication tree.');
  }

  /** Resolve ignored additions from accepted .gitignore blobs, not racing live files.
   * Already tracked paths always follow the accepted delta. */
  async publicationPaths(entry: TransactionJournalEntry): Promise<string[]> {
    return this.withPublicationRules(entry, '.gitignore', async root => {
      const changed = entry.changedPaths ?? [], parent = entry.gitFingerprint?.headSha;
      const tracked = new Set(parent ? (await this.publicationGit(root, ['ls-tree', '-r', '--name-only', '-z', parent])).split('\0') : []);
      const additions = changed.filter(path => !tracked.has(path));
      if (!additions.length) return changed;
      const ignored = new Set((await this.publicationGit(root, ['check-ignore', '--no-index', '-z', '--stdin'],
        Buffer.from(additions.join('\0') + '\0'), undefined, [0, 1])).split('\0'));
      return changed.filter(path => tracked.has(path) || !ignored.has(path));
    });
  }

  private async withPublicationRules<T>(
    entry: TransactionJournalEntry,
    name: string,
    use: (dir: string, candidateEntries: Map<string, TreeEntry>) => Promise<T>,
  ): Promise<T> {
    const dir = join(this.tempDir, `publication-policy-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    try {
      const candidateEntries = await this.readTreeEntries(entry.candidateTree!);
      const ruleEntries: Array<[string, TreeEntry]> = [];
      for (const [path, image] of candidateEntries) {
        if (basename(path) === name && image.mode !== '120000') ruleEntries.push([path, image]);
      }
      if (ruleEntries.length > 0) {
        const blobs = await this.readShadowBlobs(ruleEntries.map(([, image]) => image.sha));
        for (const [path, image] of ruleEntries) {
          await mkdir(dirname(join(dir, path)), { recursive: true });
          await writeFile(join(dir, path), blobs.get(image.sha)!);
        }
      }
      return await use(dir, candidateEntries);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  private async publicationGit(root: string, args: string[], stdin?: Buffer, indexFile?: string, success = [0]): Promise<string> {
    // --git-dir can be the worktree's .git file; Git resolves its gitdir
    // indirection while all per-directory filter/ignore policy is read privately.
    const result = await runGitProcess(args, { cwd: root, stdin, env: { ...process.env, GIT_DIR: join(this.targetRoot, '.git'),
      GIT_WORK_TREE: root, GIT_OPTIONAL_LOCKS: '0',
      GIT_INDEX_FILE: args[0] === 'hash-object' || !indexFile ? join(root, '.aamf-policy-index') : indexFile } });
    if (!success.includes(result.exitCode)) throw new Error(`Cannot project accepted Git tree: ${result.stderr}`);
    return result.stdout.toString('utf8');
  }

  private async projectIndexWithRules(
    entry: TransactionJournalEntry,
    paths: readonly string[],
    indexFile: string,
    parent: string | null,
    root: string,
    accepted: Map<string, TreeEntry>,
  ): Promise<string> {
    const git = (args: string[], stdin?: Buffer) => this.publicationGit(root, args, stdin, indexFile);
    const zero = '0'.repeat((await git(['rev-parse', '--show-object-format'])).trim() === 'sha256' ? 64 : 40);
    const sortedPaths = [...paths].sort((a, b) => Number(accepted.has(a)) - Number(accepted.has(b)));
    const blobShas = sortedPaths.flatMap(path => {
      const image = accepted.get(path);
      return image ? [image.sha] : [];
    });
    const blobs = blobShas.length > 0 ? await this.readShadowBlobs(blobShas) : new Map<string, Buffer>();
    const updates: string[] = [];
    for (const path of sortedPaths) {
      const image = accepted.get(path);
      if (!image) { updates.push(`0 ${zero}\t${path}\0`); continue; }
      const blob = blobs.get(image.sha)!;
      const oid = (await git(['hash-object', '-w', ...(image.mode === '120000' ? [] : [`--path=${path}`]), '--stdin'], blob)).trim();
      updates.push(`${image.mode} ${oid}\t${path}\0`);
    }
    if (updates.length) await git(['update-index', '-z', '--index-info'], Buffer.from(updates.join('')));
    const tree = (await git(['write-tree'])).trim();
    const base = parent ?? (await git(['hash-object', '-w', '-t', 'tree', '--stdin'], Buffer.alloc(0))).trim();
    const diff = (await git(['diff-tree', '--no-renames', '-r', '--name-only', '-z', base, tree])).split('\0').filter(Boolean);
    const allowed = new Set(paths);
    if (diff.some(p => !allowed.has(p))) throw new RecoveryAnchorIntegrityError('Projected publication contains paths outside the accepted diff.');
    await this.verifyPublicationIndex(entry, paths, indexFile, root);
    return tree;
  }

  private async validatePendingGit(entry: TransactionJournalEntry): Promise<string | undefined> {
    const baseline = entry.status === 'published' ? entry.publishedGitFingerprint ?? entry.gitFingerprint : entry.gitFingerprint;
    if (!baseline) throw new RecoveryAnchorIntegrityError(`Missing Git identity for ${entry.scopeId}.`);
    const acceptedIndex = entry.publication?.acceptedIndexEntriesV1;
    if (entry.status === 'accepted' && entry.publication?.required && !entry.publication.prepared && acceptedIndex !== undefined) {
      const now = await this.captureGitMetadataFingerprint({ logicalIndex: true });
      if (!baseline.isGitRepo || !now.isGitRepo || now.headFile !== baseline.headFile || now.headSha !== baseline.headSha ||
          now.refsSha256 !== baseline.refsSha256 || now.indexEntriesV1 !== acceptedIndex) {
        throw new RecoveryAnchorIntegrityError(`Staged/index image, HEAD or refs differ from durable acceptance of ${entry.scopeId}. Preserve your edits and restore the accepted staging and ref before resuming.`);
      }
      return;
    }
    const staged = await this.hasStagedGitChanges();
    if (entry.status === 'published' && entry.publication?.prepared && entry.publishedGitFingerprint) {
      // Inspecting a recovered checkout can refresh index stat data. The
      // pinned commit and a clean index certify its contents without replacing
      // the operator's index representation during release.
      const now = await this.captureGitMetadataFingerprint(), plan = entry.publication.prepared;
      if (!staged && now.isGitRepo && now.headFile === baseline.headFile && now.headSha === (plan.commit ?? plan.parent) &&
          now.refsSha256 === baseline.refsSha256) return;
      throw new RecoveryAnchorIntegrityError(`Target HEAD, refs or staged contents changed after publication of ${entry.scopeId}; retaining the journal.`);
    }
    if (!staged) {
      try {
        await this.assertGitMetadataUnchanged(entry.scopeId, baseline);
        return;
      } catch (error) {
        if (!entry.publication?.required || entry.status === 'active' || (entry.status === 'published' && entry.publishedGitFingerprint)) throw error;
      }
    }
    const fail = (): never => {
      throw new RecoveryAnchorIntegrityError(
        `Unexpected HEAD, refs or staged changes for ${entry.scopeId}; preserve your edits and restore the journaled Git state before resuming.`,
      );
    };
    if (!entry.publication?.required || entry.status === 'active' || !baseline.isGitRepo) fail();
    const current = await this.captureGitMetadataFingerprint();
    if (current.headFile !== baseline.headFile) fail();
    const git = async (...args: string[]): Promise<string> => {
      const result = await runGitProcess(args, { cwd: this.targetRoot });
      return result.exitCode === 0 ? result.stdout.toString('utf8') : fail();
    };
    const changed = new Set(entry.changedPaths);
    if (current.headSha === baseline.headSha) {
      if (!staged || entry.status === 'published' || baseline.refsSha256 !== current.refsSha256) fail();
      await this.verifyPublicationIndex(entry);
    } else {
      const [parent, subject] = (await git('log', '-1', '--format=%P%n%s')).trimEnd().split('\n');
      if (staged || parent !== (baseline.headSha ?? '') || subject !== entry.publication?.commitMessage ||
          (entry.publication?.publishedCommitSha && entry.publication.publishedCommitSha !== current.headSha)) fail();
      const paths = (await git('diff-tree', '--root', '--no-commit-id', '--no-renames', '-r', '--name-only', '-z', 'HEAD')).split('\0').filter(Boolean);
      if (paths.some(path => !changed.has(path)) || (await git('diff', 'HEAD', '--name-only', '-z'))) fail();
      if ((await git('ls-files', '--others', '--exclude-standard', '-z')).split('\0').some(path => changed.has(path))) fail();
      // Only the checked-out ref may have advanced to the authorized commit.
      const refs = (await git('show-ref')).split('\n').filter(Boolean);
      const ref = current.headFile?.replace(/^ref: /, '');
      const prior = refs.flatMap(line => line === `${current.headSha} ${ref}`
        ? baseline.headSha ? [`${baseline.headSha} ${ref}`] : [] : [line]);
      if ((prior.length ? sha256Buffer(prior.join('\n') + '\n') : null) !== baseline.refsSha256) fail();
      return current.headSha ?? fail();
    }
  }

  /** Compare bytes, modes and symlinks without writing objects or initializing a store. */
  async matchesSnapshotTree(tree: string): Promise<boolean> {
    return this.matchesSnapshotTreeFrom(this.targetRoot, tree);
  }

  /** Compare any managed working tree directory against a shadow-Git tree without writing objects. */
  async matchesSnapshotTreeFrom(rootDir: string, tree: string): Promise<boolean> {
    if (resolve(rootDir) !== resolve(this.targetRoot)) await this.checkPrivateDirectory(rootDir, false);
    if (!await this.hasTreeObject(tree)) return false;
    const [expected, actual] = this.nativeGit
      ? await (async () => {
          const entries = await this.readTreeEntries(tree);
          return [entries, await this.managedEntries(rootDir, tree, entries)] as const;
        })()
      : await Promise.all([
          this.readTreeEntries(tree),
          walkManagedTree(rootDir, this.customPacks),
        ]);
    if (expected.size !== actual.length) return false;
    for (const entry of actual) {
      const image = expected.get(entry.relPath);
      if (image?.mode !== entry.mode || image.sha !== await this.hashExistingEntry(entry)) return false;
    }
    return true;
  }

  private async reversePromotion(entry: TransactionJournalEntry): Promise<void> {
    const intent = entry.provisional!;
    const operation = intent.operationId ?? createHash('sha256').update(JSON.stringify([entry.scopeId, entry.createdAt, entry.baselineTree])).digest('hex');
    if (await this.isUnstartedTransition(entry.baselineTree, operation)) return;
    await this.transitionSnapshotTree(intent.intendedTree, entry.baselineTree, operation);
  }

  async preflightTransition(from: string, to: string): Promise<void> {
    if (!await this.hasTreeObject(from) || !await this.hasTreeObject(to)) {
      throw new RecoveryAnchorIntegrityError('Cannot preflight transition: a journaled shadow tree is missing or corrupt.');
    }
    const changed = await this.diffTrees(from, to);
    try { await preflightFileTransition(this.targetRoot, this.stateDir, changed.allChanged); }
    catch (error) { throw new TransitionSetupError(error instanceof Error ? error.message : String(error)); }
  }

  /** An empty/uncreated custody (or just prepared bytes) with an exact original
   * tree proves this operation never displaced a target file. */
  async isUnstartedTransition(tree: string, operationId: string | undefined): Promise<boolean> {
    if (!await this.matchesSnapshotTree(tree)) return false;
    if (!operationId) return true;
    if (!/^[a-f0-9-]{36,64}$/.test(operationId)) return false;
    const dir = resolve(this.stateDir, 'target-handoffs', operationId);
    try {
      if (!(await lstat(dir)).isDirectory()) return false;
      return (await readdir(dir)).every(name => name === 'prepared');
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  }

  async transitionSnapshotTree(from: string, to: string, operationId: string): Promise<void> {
    if (from === to) {
      if (!await this.matchesSnapshotTree(to)) throw new RecoveryAnchorIntegrityError('Unexpected user edits at unchanged transition boundary.');
      return;
    }
    const live = new Map<string, TreeEntry>();
    for (const entry of await walkManagedTree(this.targetRoot, this.customPacks)) live.set(entry.relPath, { mode: entry.mode, sha: await this.hashExistingEntry(entry) });
    await transitionFiles({
      root: this.targetRoot, storage: this.stateDir, operationId,
      before: await this.readTreeEntries(from), after: await this.readTreeEntries(to), live,
      readBlob: sha => this.runShadowGit(['cat-file', 'blob', sha]), verify: () => this.matchesSnapshotTree(to),
    });
  }

  async diffTrees(fromTree: string, toTree: string): Promise<TreeDiffResult> {
    if (fromTree === toTree) {
      return { added: [], modified: [], deleted: [], allChanged: [] };
    }
    await this.ensureShadowStore();
    const out = await this.runShadowGit([
      'diff-tree', '-r', '--no-commit-id', '--name-status', '--no-renames', '--no-textconv', '--no-ext-diff', '-z', fromTree, toTree,
    ]);
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const tokens = out.toString('utf-8').split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i]!;
      const relPath = tokens[i + 1]!;
      if (!status || !relPath) continue;
      if (status.startsWith('A')) added.push(relPath);
      else if (status.startsWith('D')) deleted.push(relPath);
      else modified.push(relPath);
    }
    const allChanged = [...new Set([...added, ...modified, ...deleted])].sort();
    return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort(), allChanged };
  }

  /**
   * Compute a deterministic unified diff (`git diff-tree -p --no-commit-id -U<n>`)
   * between two shadow-Git tree OIDs, optionally scoped to paths inside
   * `targetRoot` and capped to `maxBytes` with an explicit truncation notice.
   */
  async diffTreesUnified(
    fromTree: string,
    toTree: string,
    options?: UnifiedTreeDiffOptions,
  ): Promise<UnifiedTreeDiffResult> {
    const from = fromTree.trim();
    const to = toTree.trim();
    if (!from || !to || from === to) {
      return { diff: '', truncated: false };
    }

    let scopedPaths: string[] | undefined;
    if (options?.paths && options.paths.length > 0) {
      const targetRootAbs = resolve(this.targetRoot);
      const realTargetRoot = await realpath(targetRootAbs).catch(() => targetRootAbs);
      const normalized = new Set<string>();
      for (const rawPath of options.paths) {
        const trimmed = rawPath.trim();
        if (!trimmed || trimmed.includes('\0')) continue;
        if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(trimmed)) continue;
        const posixInput = trimmed.replaceAll('\\', '/');
        let rel: string | undefined;
        if (isAbsolute(posixInput)) {
          const candidateAbs = resolve(posixInput);
          if (isPathInsideRoot(targetRootAbs, candidateAbs)) {
            rel = relative(targetRootAbs, candidateAbs);
          } else if (isPathInsideRoot(realTargetRoot, candidateAbs)) {
            rel = relative(realTargetRoot, candidateAbs);
          } else {
            const realCandidate = await realpath(candidateAbs).catch(() => undefined);
            if (realCandidate && isPathInsideRoot(realTargetRoot, realCandidate)) {
              rel = relative(realTargetRoot, realCandidate);
            }
          }
        } else {
          const candidateAbs = resolve(targetRootAbs, posixInput);
          if (isPathInsideRoot(targetRootAbs, candidateAbs)) {
            rel = relative(targetRootAbs, candidateAbs);
          }
        }
        if (!rel) continue;
        const normalizedRel = rel.replaceAll('\\', '/').replace(/^\.\//, '');
        if (normalizedRel.length === 0 || normalizedRel === '.') continue;
        normalized.add(normalizedRel);
      }
      scopedPaths = [...normalized].sort();
      if (scopedPaths.length === 0) {
        return { diff: '', truncated: false };
      }
    }

    const contextLines = Math.max(0, Math.floor(options?.contextLines ?? 3));
    await this.ensureShadowStore();
    const args = [
      '--literal-pathspecs',
      'diff-tree',
      '-r',
      '-p',
      '--no-commit-id',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      `-U${contextLines}`,
      from,
      to,
      ...(scopedPaths && scopedPaths.length > 0 ? ['--', ...scopedPaths] : []),
    ];
    const out = await this.runShadowGit(args);
    const rawDiff = out.toString('utf-8');
    if (rawDiff.length === 0) {
      return { diff: '', truncated: false };
    }
    if (options?.maxBytes !== undefined) {
      return truncateUnifiedDiff(rawDiff, options.maxBytes);
    }
    return { diff: rawDiff, truncated: false };
  }

  /**
   * Return absolute paths of managed files newly added since the active
   * transaction's baseline snapshot, or `undefined` when no active transaction
   * exists. Used by serial phases so module-tree sync only declares newly
   * created modules and never re-adds declarations intentionally removed for
   * pre-existing files.
   */
  async listAddedFilesInActiveTransaction(): Promise<string[] | undefined> {
    const active = await this.inspectPending();
    if (active?.status !== 'active') return undefined;
    const currentTree = await this.captureSnapshotTree();
    const diff = await this.diffTrees(active.baselineTree, currentTree);
    return diff.added.map(relPath => resolve(this.targetRoot, relPath));
  }

  /** Capture the current managed target working tree into the shadow-Git store. */
  async captureSnapshotTree(): Promise<string> {
    return this.captureSnapshotTreeFrom(this.targetRoot);
  }

  private async managedEntries(root: string, cachedTree?: string, cachedEntries?: ReadonlyMap<string, TreeEntry>): Promise<ManagedEntry[]> {
    if (!this.nativeGit) return walkManagedTree(root, this.customPacks);
    const checkoutTree = await this.nativeGit.assertWorktree(root);
    // The pinned checkout, not the image being compared, decides which ignored paths are tracked.
    const entriesAtHead = checkoutTree === cachedTree && cachedEntries ? cachedEntries : await this.readTreeEntries(checkoutTree);
    const tracked = new Set(entriesAtHead.keys());
    const ancestors = new Set(tracked);
    for (const path of tracked) {
      for (let parent = dirname(path); parent !== '.' && !ancestors.has(parent); parent = dirname(parent)) ancestors.add(parent);
    }
    const entries = await walkManagedTree(root, this.customPacks, '', [], ancestors);
    const untracked = entries.filter(e => !tracked.has(e.relPath));
    if (!untracked.length) return entries;
    const result = await runGitProcess([...SHADOW_GIT_CONFIG_ARGS, 'check-ignore', '--no-index', '-z', '--stdin'], {
      cwd: root, env: this.buildShadowEnv({ GIT_WORK_TREE: root }), stdin: Buffer.from(untracked.map(e => `./${e.relPath}\0`).join('')),
    });
    if (result.exitCode === 1) return entries;
    if (result.exitCode !== 0) throw new Error(`Could not classify untracked files for Git publication: ${result.stderr}`);
    const ignored = new Set(result.stdout.toString('utf8').split('\0').map(p => p.replace(/^\.\//, '')));
    return entries.filter(e => !ignored.has(e.relPath));
  }

  /** Capture any managed working tree directory into the private shadow-Git object store. */
  async captureSnapshotTreeFrom(rootDir: string): Promise<string> {
    if (resolve(rootDir) !== resolve(this.targetRoot)) await this.checkPrivateDirectory(rootDir, false);
    await this.ensureShadowStore();
    const entries = await this.managedEntries(rootDir);
    if (entries.length === 0) {
      return this.nativeGit?.emptyTreeOid ?? EMPTY_TREE_OID;
    }

    const fileEntries = entries.filter(e => e.kind === 'file');
    const symlinkEntries = entries.filter(e => e.kind === 'symlink');
    if (this.nativeGit || resolve(rootDir) !== resolve(this.targetRoot)) {
      const files = new Set(fileEntries.map(e => e.relPath));
      for (const entry of symlinkEntries) this.assertPrivateLink(entry.relPath, await readlink(entry.absPath), files);
    }
    const hashed = new Map<string, { mode: ManagedEntry['mode']; sha: string }>();

    if (fileEntries.length > 0) {
      const chunkSize = 32;
      for (let i = 0; i < fileEntries.length; i += chunkSize) {
        const chunk = fileEntries.slice(i, i + chunkSize);
        const out = await this.runShadowGit(
          ['hash-object', '-w', '--no-filters', '--', ...chunk.map(e => e.absPath)],
        );
        const shas = out.toString('utf-8').trim().split('\n').filter(Boolean);
        if (shas.length !== chunk.length) {
          throw new Error(`Shadow-Git hash-object returned ${shas.length} OIDs for ${chunk.length} files`);
        }
        for (let j = 0; j < chunk.length; j++) {
          const entry = chunk[j]!;
          hashed.set(entry.relPath, { mode: entry.mode, sha: shas[j]!.trim() });
        }
      }
    }

    for (const sym of symlinkEntries) {
      const target = await readlink(sym.absPath, { encoding: 'buffer' });
      const out = await this.runShadowGit(['hash-object', '-w', '--stdin'], {
        stdin: target,
      });
      hashed.set(sym.relPath, { mode: '120000', sha: out.toString('utf-8').trim() });
    }

    await mkdir(this.tempDir, { recursive: true });
    const tempIndex = join(this.tempDir, `index-${randomUUID()}`);
    try {
      const indexChunks: Buffer[] = [];
      for (const entry of entries) {
        const info = hashed.get(entry.relPath)!;
        indexChunks.push(Buffer.from(`${info.mode} ${info.sha}\t${entry.relPath}\0`, 'utf-8'));
      }
      await this.runShadowGit(['update-index', '-z', '--index-info'], {
        env: { GIT_INDEX_FILE: tempIndex },
        stdin: Buffer.concat(indexChunks),
      });
      const treeOut = await this.runShadowGit(['write-tree'], {
        env: { GIT_INDEX_FILE: tempIndex },
      });
      return treeOut.toString('utf-8').trim();
    } finally {
      await rm(tempIndex, { force: true });
    }
  }

  /** Restore managed files & supported attributes in targetRoot to match `treeHash`. */
  async restoreSnapshotTree(treeHash: string): Promise<void> {
    if (this.nativeGit) return this.materializeTreeToDirectory(treeHash, this.targetRoot);
    await this.ensureShadowStore();
    const targetEntries = await this.readTreeEntries(treeHash);
    const currentEntries = await walkManagedTree(this.targetRoot, this.customPacks);
    const currentByPath = new Map(currentEntries.map(e => [e.relPath, e]));

    const requiredDirs = new Set<string>();
    for (const relPath of targetEntries.keys()) {
      const parts = relPath.split('/');
      for (let i = 1; i < parts.length; i++) {
        requiredDirs.add(parts.slice(0, i).join('/'));
      }
    }

    const targetRootAbs = resolve(this.targetRoot);
    for (const current of currentEntries) {
      const desired = targetEntries.get(current.relPath);
      if (!desired || desired.mode !== current.mode || requiredDirs.has(current.relPath)) {
        await rm(current.absPath, { recursive: true, force: true });
        currentByPath.delete(current.relPath);
      }
    }

    for (const relPath of targetEntries.keys()) {
      const absPath = join(this.targetRoot, relPath);
      try {
        const st = await lstat(absPath);
        if (st.isDirectory()) {
          await rm(absPath, { recursive: true, force: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }

    const toWrite: Array<[string, TreeEntry]> = [];
    for (const [relPath, desired] of targetEntries) {
      const absPath = join(this.targetRoot, relPath);
      const existing = currentByPath.get(relPath);

      if (existing) {
        const existingSha = await this.hashExistingEntry(existing);
        if (existingSha === desired.sha && existing.mode === desired.mode) {
          continue;
        }
        await rm(absPath, { recursive: true, force: true });
      }
      toWrite.push([relPath, desired]);
    }

    if (toWrite.length > 0) {
      const blobs = await this.readShadowBlobs(toWrite.map(([, desired]) => desired.sha));
      for (const [relPath, desired] of toWrite) {
        const absPath = join(this.targetRoot, relPath);
        await this.ensureParentDirsClean(relPath);
        const blob = blobs.get(desired.sha)!;
        if (desired.mode === '120000') {
          await symlink(blob, absPath);
        } else {
          await writeFile(absPath, blob);
          if (process.platform !== 'win32') {
            await chmod(absPath, desired.mode === '100755' ? 0o755 : 0o644);
          }
        }
      }
    }

    await this.pruneUnmanagedEmptyDirs(targetRootAbs, '', requiredDirs);
  }

  /** Read all managed blob/symlink entries of a shadow-Git tree OID. */
  async getTreeEntries(treeHash: string): Promise<Map<string, TreeEntry>> {
    await this.ensureShadowStore();
    return this.readTreeEntries(treeHash);
  }

  /** Read a shadow-Git blob object as strict UTF-8 text, or undefined if missing/binary/invalid UTF-8. */
  async readBlobUtf8(blobSha: string): Promise<string | undefined> {
    await this.ensureShadowStore();
    try {
      const buf = await this.runShadowGit(['cat-file', 'blob', blobSha]);
      // Fail closed on NUL bytes (binary files) and invalid UTF-8 byte sequences.
      if (buf.includes(0)) return undefined;
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return undefined;
    }
  }

  /** Deterministically compose and write a new shadow-Git tree OID from a map of entries. */
  async writeTreeFromEntries(entries: ReadonlyMap<string, TreeEntry>): Promise<string> {
    await this.ensureShadowStore();
    if (entries.size === 0) {
      return this.nativeGit?.emptyTreeOid ?? EMPTY_TREE_OID;
    }
    const sortedPaths = [...entries.keys()].sort();
    await mkdir(this.tempDir, { recursive: true });
    const tempIndex = join(this.tempDir, `index-${randomUUID()}`);
    try {
      const indexChunks: Buffer[] = [];
      for (const relPath of sortedPaths) {
        const info = entries.get(relPath)!;
        indexChunks.push(Buffer.from(`${info.mode} ${info.sha}\t${relPath}\0`, 'utf-8'));
      }
      await this.runShadowGit(['update-index', '-z', '--index-info'], {
        env: { GIT_INDEX_FILE: tempIndex },
        stdin: Buffer.concat(indexChunks),
      });
      const treeOut = await this.runShadowGit(['write-tree'], {
        env: { GIT_INDEX_FILE: tempIndex },
      });
      return treeOut.toString('utf-8').trim();
    } finally {
      await rm(tempIndex, { force: true });
    }
  }

  /** Restore exact managed bytes; Git-native directories must be authenticated linked worktrees. */
  async materializeTreeToDirectory(treeHash: string, destRoot: string, commit?: string): Promise<void> {
    await this.ensureShadowStore();
    const targetEntries = await this.readTreeEntries(treeHash);
    const symlinkEntries = [...targetEntries].filter(([, entry]) => entry.mode === '120000');
    const symlinkBlobs = symlinkEntries.length > 0
      ? await this.readShadowBlobs(symlinkEntries.map(([, entry]) => entry.sha))
      : new Map<string, Buffer>();
    const files = new Set([...targetEntries].filter(([, e]) => e.mode !== '120000').map(([path]) => path));
    for (const [path, entry] of symlinkEntries) {
      this.assertPrivateLink(path, symlinkBlobs.get(entry.sha)!.toString('utf8'), files);
    }
    const destAbs = resolve(destRoot);
    if (this.nativeGit) {
      await this.nativeGit.attachWorktree(destAbs, treeHash, commit);
    } else await this.checkPrivateDirectory(destAbs, true);
    for (const name of await readdir(destAbs)) {
      if (name === '.git' && this.nativeGit) continue;
      await rm(join(destAbs, name), { recursive: true, force: true });
    }

    // Raw blobs preserve the certified bytes; checkout filters could rewrite them or execute target code.
    const entries = [...targetEntries];
    for (let i = 0; i < entries.length; i += 256) {
      const batch = entries.slice(i, i + 256);
      const missingShas = batch
        .map(([, desired]) => desired.sha)
        .filter(sha => !symlinkBlobs.has(sha));
      const blobs = missingShas.length > 0 ? await this.readShadowBlobs(missingShas) : symlinkBlobs;
      for (const [relPath, desired] of batch) {
        const blob = blobs.get(desired.sha) ?? symlinkBlobs.get(desired.sha)!;
        const absPath = join(destAbs, relPath);
        await mkdir(dirname(absPath), { recursive: true });
        if (desired.mode === '120000') {
          await symlink(blob.toString('utf-8'), absPath);
        } else {
          await writeFile(absPath, blob, { flag: 'wx' });
          if (process.platform !== 'win32') {
            await chmod(absPath, desired.mode === '100755' ? 0o755 : 0o644);
          }
        }
      }
    }
  }

  async disposePrivateDirectory(dir: string): Promise<void> {
    if (this.nativeGit) {
      await this.nativeGit.removeWorktree(dir);
    } else await rm(dir, { recursive: true, force: true });
  }

  private async checkPrivateDirectory(dir: string, create: boolean): Promise<void> {
    const stateRoot = this.stateDir;
    const dest = resolve(dir);
    if (dest !== this.nativeGit?.controlDir && !['workspaces', 'integrator-verify'].some(name => {
      const root = join(stateRoot, name);
      return dest !== root && isPathInsideRoot(root, dest);
    })) throw new RecoveryAnchorIntegrityError(`Not a private materialization directory: ${dest}`);
    let path = stateRoot;
    for (const part of relative(stateRoot, dest).split(/[\\/]/)) {
      path = join(path, part);
      if (create) {
        await mkdir(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      }
      if (!(await lstat(path)).isDirectory()) throw new RecoveryAnchorIntegrityError(`Unsafe private workspace directory: ${path}`);
    }
  }

  private assertPrivateLink(path: string, link: string, files: ReadonlySet<string>): void {
    const referent = join(dirname(path), link);
    if (isAbsolute(link) || /[\\:]/.test(link) || link.split('/').includes('..') || !files.has(referent)) {
      throw new UnsupportedTargetEntryError(path, 'symlink has no proven private file referent; use staged scheduling or replace the link');
    }
  }

  /** Use Git's byte-preserving stage order, modes, OIDs, stages and assume/skip flags.
   * Diffing against the intrinsic empty tree (not HEAD) also distinguishes an
   * intent-to-add entry from a genuinely staged empty file. Neither command writes an index/tree. */
  async logicalIndexIdentity(indexFile?: string): Promise<string> {
    const git = async (args: string[]) => {
      const result = await runGitProcess(['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { cwd: this.targetRoot,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}) } });
      if (result.exitCode !== 0) throw new RecoveryAnchorIntegrityError(`Cannot inspect logical Git index: ${result.stderr}`);
      return result.stdout;
    };
    const entries = await git(['ls-files', '--cached', '--stage', '--full-name', '-v', '-z']);
    const hash = createHash('sha256').update(`aamf-index-v1\0${entries.length}\0`).update(entries);
    if (entries.length) {
      const first = /^. [0-7]{6} ([a-f0-9]{40}|[a-f0-9]{64}) [0-3]\t/.exec(entries.subarray(0, 90).toString('latin1'));
      if (!first) throw new RecoveryAnchorIntegrityError('Unrecognized logical Git index format.');
      const empty = createHash(first[1]!.length === 40 ? 'sha1' : 'sha256').update('tree 0\0').digest('hex');
      hash.update(await git(['diff', '--cached', '--ita-invisible-in-index', '--no-renames', '--no-ext-diff', '--no-textconv',
        '--ignore-submodules=none', '--name-only', '-z', empty, '--']));
    }
    return hash.digest('hex');
  }

  /** Return whether targetRoot currently contains a valid Git repository entry. */
  async hasTargetGitRepo(): Promise<boolean> {
    if (this.nativeGit) return true;
    return (await this.resolveTargetGitDir()) !== null;
  }

  private async resolveTargetGitDir(): Promise<string | null> {
    const gitEntryPath = join(this.targetRoot, '.git');
    try {
      const st = await lstat(gitEntryPath);
      if (st.isDirectory()) {
        return gitEntryPath;
      }
      if (st.isFile()) {
        const content = (await readFile(gitEntryPath, 'utf-8')).trim();
        const match = content.match(/^gitdir:\s*(.+)$/);
        if (!match) return null;
        return resolve(this.targetRoot, match[1]!.trim());
      }
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  /** Capture a fingerprint of the target repo's Git metadata (without mutating it). */
  async captureGitMetadataFingerprint(options?: { logicalIndex: boolean }): Promise<TargetGitFingerprint> {
    if (this.nativeGit) {
      const point = await this.nativeGit.verified();
      return { isGitRepo: true, headFile: this.nativeGit.verifiedRef, headSha: point.commit };
    }
    const gitDir = await this.resolveTargetGitDir();
    if (!gitDir) {
      return { isGitRepo: false };
    }

    const indexPath = join(gitDir, 'index');
    const indexChecksum = async () => {
      try { return sha256Buffer(await readFile(indexPath)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    };
    const [headFile, indexSha256, refsResult] = await Promise.all([
      readFile(join(gitDir, 'HEAD'), 'utf-8').then(s => s.trim()).catch(() => null),
      indexChecksum(),
      runGitProcess(['--git-dir', gitDir, 'show-ref']),
    ]);

    const refsSha256 = refsResult.exitCode === 0 ? sha256Buffer(refsResult.stdout) : null;
    let headSha: string | null | undefined;
    if (headFile?.startsWith('ref: ')) {
      const targetRef = headFile.slice(5);
      if (refsResult.exitCode === 0) {
        for (const line of refsResult.stdout.toString('utf-8').split('\n')) {
          const spaceIdx = line.indexOf(' ');
          if (spaceIdx > 0 && line.slice(spaceIdx + 1) === targetRef) {
            headSha = line.slice(0, spaceIdx);
            break;
          }
        }
      } else if (!refsResult.stderr.trim()) {
        headSha = null;
      }
    }
    if (headSha === undefined) {
      const headResult = await runGitProcess(['--git-dir', gitDir, 'rev-parse', '--verify', 'HEAD']);
      headSha = headResult.exitCode === 0 ? headResult.stdout.toString('utf-8').trim() : null;
    }

    const indexEntriesV1 = options?.logicalIndex ? await this.logicalIndexIdentity(indexPath) : undefined;
    if (indexEntriesV1 && await indexChecksum() !== indexSha256) throw new RecoveryAnchorIntegrityError('Git index changed during read-only boundary inspection.');

    return {
      isGitRepo: true,
      headFile,
      headSha,
      indexSha256,
      ...(indexEntriesV1 ? { indexEntriesV1 } : {}),
      refsSha256,
    };
  }

  /** Verify that a shadow-Git tree OID is valid and exists as a tree object in the shadow store. */
  async hasTreeObject(treeOid: string): Promise<boolean> {
    if (typeof treeOid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(treeOid)) {
      return false;
    }
    if (treeOid === (this.nativeGit?.emptyTreeOid ?? EMPTY_TREE_OID)) {
      return true;
    }
    const result = await runGitProcess(
      [...SHADOW_GIT_CONFIG_ARGS, 'cat-file', '-t', treeOid],
      { env: this.buildShadowEnv() },
    );
    return result.exitCode === 0 && result.stdout.toString('utf-8').trim() === 'tree';
  }

  /** Return whether the target Git repository currently has staged changes in its index. */
  async hasStagedGitChanges(): Promise<boolean> {
    if (this.nativeGit) return false; // Native publication never reads or writes an operator index.
    if (!(await this.resolveTargetGitDir())) return false;
    const staged = await runGitProcess(['--no-optional-locks', '-c', 'core.fsmonitor=false', 'diff', '--cached', '--no-ext-diff',
      '--no-textconv', '--ita-visible-in-index', '--ignore-submodules=none', '--name-only', '-z', '--'], {
      cwd: this.targetRoot, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
    if (staged.exitCode !== 0) {
      return true;
    }
    return staged.stdout.length > 0;
  }

  /** Verify target Git metadata did not change unexpectedly during an active transaction. */
  async assertGitMetadataUnchanged(
    scopeId: string,
    baseline: TargetGitFingerprint | undefined,
    observed?: TargetGitFingerprint,
  ): Promise<void> {
    if (!baseline) return;
    this.compareGitMetadata(scopeId, baseline, observed ?? await this.captureGitMetadataFingerprint(), false);
  }

  /** Only released, clean boundaries can substitute logical staging for raw
   * index identity. An older anchor with no logical evidence stays byte-strict. */
  async assertReleasedGitMetadata(scopeId: string, baseline: TargetGitFingerprint): Promise<void> {
    const current = await this.captureGitMetadataFingerprint({ logicalIndex: baseline.indexEntriesV1 !== undefined });
    this.compareGitMetadata(scopeId, baseline, current, true);
  }

  private compareGitMetadata(scopeId: string, baseline: TargetGitFingerprint, current: TargetGitFingerprint, released: boolean): void {
    const diffs: string[] = [];
    if (baseline.isGitRepo !== current.isGitRepo) {
      diffs.push(`isGitRepo changed (${baseline.isGitRepo} -> ${current.isGitRepo})`);
    } else if (baseline.isGitRepo) {
      if (baseline.headFile !== current.headFile) {
        diffs.push(`HEAD ref changed (${baseline.headFile} -> ${current.headFile})`);
      }
      if (baseline.headSha !== current.headSha) {
        diffs.push(`HEAD commit changed (${baseline.headSha} -> ${current.headSha})`);
      }
      const compareEntries = released && baseline.indexEntriesV1 !== undefined;
      if (compareEntries ? baseline.indexEntriesV1 !== current.indexEntriesV1 : baseline.indexSha256 !== current.indexSha256) {
        diffs.push(released && !compareEntries ? 'Legacy raw Git index differs; no recorded logical staging proof' : 'Git index was modified');
      }
      if (baseline.refsSha256 !== current.refsSha256) {
        diffs.push('Git refs were modified');
      }
    }
    if (diffs.length > 0) {
      throw new UnexpectedGitMutationError(scopeId, diffs.join('; '));
    }
  }

  // ─── Internal Helpers ──────────────────────────────────────────────────────

  private async ensureShadowStore(): Promise<void> {
    if (this.shadowStoreInitialized) return;
    const versionCheck = await runGitProcess(['--version']);
    if (versionCheck.exitCode !== 0) {
      throw new Error(
        'Git is required for AAMF target-mutating execution (shadow-Git transaction store), ' +
        `but "git --version" failed: ${versionCheck.stderr || 'git not found'}`,
      );
    }

    const headPath = join(this.objectGitDir, 'HEAD');
    try {
      await readFile(headPath, 'utf-8');
    } catch {
      if (this.nativeGit) throw new RecoveryAnchorIntegrityError('The Git repository bound to this run is no longer available.');
      await mkdir(this.objectGitDir, { recursive: true });
      const init = await runGitProcess(['init', '--bare', this.objectGitDir], {
        env: this.buildShadowEnv(),
      });
      if (init.exitCode !== 0) {
        throw new Error(`Failed to initialize private shadow-Git store: ${init.stderr}`);
      }
    }
    this.shadowStoreInitialized = true;
  }

  private buildShadowEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_DIR: this.objectGitDir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: NULL_DEVICE,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1',
      ...extra,
    };
  }

  private async runShadowGit(
    args: string[],
    options: { env?: NodeJS.ProcessEnv; stdin?: Buffer | string } = {},
  ): Promise<Buffer> {
    const result = await runGitProcess(
      [...SHADOW_GIT_CONFIG_ARGS, ...(this.nativeGit ? ['-c', 'core.fsync=loose-object,reference', '-c', 'core.fsyncMethod=fsync'] : []), ...args],
      {
        env: this.buildShadowEnv(options.env),
        stdin: options.stdin,
      },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Shadow-Git command "git ${args.join(' ')}" failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
    return result.stdout;
  }

  private async readShadowBlobs(shas: Iterable<string>): Promise<Map<string, Buffer>> {
    const uniqueShas = [...new Set(shas)];
    const blobs = new Map<string, Buffer>();
    if (uniqueShas.length === 0) return blobs;
    await this.ensureShadowStore();

    const chunkSize = 256;
    for (let i = 0; i < uniqueShas.length; i += chunkSize) {
      const batch = uniqueShas.slice(i, i + chunkSize);
      const out = await this.runShadowGit(['cat-file', '--batch'], {
        stdin: `${batch.join('\n')}\n`,
      });
      let offset = 0;
      for (const sha of batch) {
        const nl = out.indexOf(0x0a, offset);
        if (nl === -1) {
          throw new RecoveryAnchorIntegrityError(`Malformed Git blob batch: truncated header for ${sha}.`);
        }
        const header = out.subarray(offset, nl).toString('ascii');
        const parts = header.split(' ');
        const size = parts.length === 3 && /^\d+$/.test(parts[2]!) ? Number(parts[2]) : -1;
        const bodyStart = nl + 1;
        const bodyEnd = bodyStart + size;
        if (
          parts.length !== 3 ||
          parts[0] !== sha ||
          parts[1] !== 'blob' ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          bodyEnd >= out.length ||
          out[bodyEnd] !== 0x0a
        ) {
          throw new RecoveryAnchorIntegrityError(`Malformed Git blob batch for ${sha}: ${header}`);
        }
        blobs.set(sha, out.subarray(bodyStart, bodyEnd));
        offset = bodyEnd + 1; // skip trailing LF delimiter
      }
      if (offset !== out.length) {
        throw new RecoveryAnchorIntegrityError(`Malformed Git blob batch: unexpected trailing bytes (${out.length - offset}).`);
      }
    }
    return blobs;
  }

  private async readTreeEntries(treeHash: string): Promise<Map<string, TreeEntry>> {
    const entries = new Map<string, TreeEntry>();
    if (treeHash === (this.nativeGit?.emptyTreeOid ?? EMPTY_TREE_OID)) return entries;
    const out = await this.runShadowGit(['ls-tree', '-r', '-z', treeHash]);
    const records = new TextDecoder('utf-8', { fatal: true }).decode(out).split('\0');
    for (const record of records) {
      if (!record) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx).split(' ');
      const relPath = record.slice(tabIdx + 1);
      const mode = meta[0] as TreeEntry['mode'];
      const sha = meta[2]!;
      if (this.nativeGit && (meta[1] !== 'blob' || !['100644', '100755', '120000'].includes(mode) ||
          /[\\:]|\p{Cc}|\p{Cf}/u.test(relPath) || relPath.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))) {
        throw new UnsupportedTargetEntryError(relPath, 'unsupported Git entry in a private migration checkout');
      }
      entries.set(relPath, { mode, sha });
    }
    return entries;
  }

  private async hashExistingEntry(entry: ManagedEntry): Promise<string> {
    const bytes = entry.kind === 'symlink' ? await readlink(entry.absPath, { encoding: 'buffer' }) : await readFile(entry.absPath);
    return createHash(this.nativeGit?.emptyTreeOid.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  }

  private async ensureParentDirsClean(relPath: string): Promise<void> {
    const parts = relPath.split('/');
    let current = this.targetRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      current = join(current, parts[i]!);
      try {
        const st = await lstat(current);
        if (!st.isDirectory()) {
          await rm(current, { force: true });
          await mkdir(current, { recursive: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          await mkdir(current, { recursive: true });
        } else {
          throw error;
        }
      }
    }
  }

  private async pruneUnmanagedEmptyDirs(
    dirAbs: string,
    relPrefix: string,
    requiredDirs: ReadonlySet<string>,
  ): Promise<boolean> {
    let names: string[];
    try {
      names = await readdir(dirAbs);
    } catch {
      return true;
    }
    const siblingNames = new Set(names);
    let keptAny = false;

    for (const name of names) {
      if (relPrefix === '' && name === '.git') {
        keptAny = true;
        continue;
      }
      const childAbs = join(dirAbs, name);
      const childRel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try {
        st = await lstat(childAbs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (isExcludedManagedDir(name, siblingNames, this.customPacks)) {
          keptAny = true;
          continue;
        }
        const childEmpty = await this.pruneUnmanagedEmptyDirs(childAbs, childRel, requiredDirs);
        if (childEmpty && !requiredDirs.has(childRel)) {
          await rm(childAbs, { recursive: true, force: true });
        } else {
          keptAny = true;
        }
      } else {
        keptAny = true;
      }
    }

    return !keptAny;
  }

  private journalPath(scopeId: string): string {
    const key = createHash('sha256').update(scopeId).digest('hex').slice(0, 24);
    return join(this.journalDir, `${key}.json`);
  }

  private async ensureJournalStaging(): Promise<void> {
    await mkdir(this.journalStagingDir, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.journalStagingDir)).isDirectory()) throw new RecoveryAnchorIntegrityError('Unsafe transaction journal staging directory.');
  }

  private async writeJournal(entry: TransactionJournalEntry): Promise<void> {
    await this.ensureJournalStaging();
    const stage = join(this.journalStagingDir, `${this.stageIdentity(entry)}-${entry.status}-${entry.candidateTree ?? entry.baselineTree}-${randomUUID()}.prepared`);
    const fd = await open(stage, 'wx', 0o600);
    try {
      const header = this.stageHeader(entry, entry.status, entry.candidateTree ?? entry.baselineTree);
      await fd.writeFile(JSON.stringify({ ...header, ...entry }, null, 2) + '\n', 'utf8');
      await fd.sync();
    } finally { await fd.close(); }
    // This is the ONLY install point. Keep the descriptor/bytes on an error.
    await rename(stage, this.journalPath(entry.scopeId));
  }

  private stageKey(entry: TransactionJournalEntry): string {
    return createHash('sha256').update(JSON.stringify([entry.scopeId, entry.createdAt, entry.baselineTree])).digest('hex');
  }

  private stageIdentity(entry: TransactionJournalEntry): string {
    return createHash('sha256').update(JSON.stringify([this.stageKey(entry), entry.targetPath, entry.gitFingerprint])).digest('hex');
  }

  private stageHeader(entry: TransactionJournalEntry, status: TransactionStatus, tree: string) {
    return { version: entry.version, scopeId: entry.scopeId, createdAt: entry.createdAt, baselineTree: entry.baselineTree,
      targetPath: entry.targetPath, gitFingerprint: entry.gitFingerprint, status, ...(status === 'active' ? {} : { candidateTree: tree }) };
  }

  private async listPrivateStages(): Promise<string[]> {
    try {
      if (!(await lstat(this.journalStagingDir)).isDirectory()) throw new RecoveryAnchorIntegrityError('Unsafe transaction journal staging directory.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const files = await readdir(this.journalStagingDir, { withFileTypes: true });
    if (files.some(f => !f.isFile() || !(looseJournalStage.test(f.name) || oldNamedJournalStage.test(f.name) || namedJournalStage.test(f.name) || archivedJournalStage.test(f.name)))) {
      throw new RecoveryAnchorIntegrityError('Unknown file in private journal staging directory; inspect before resuming.');
    }
    return files.map(f => f.name);
  }

  private async readJournal(scopeId: string): Promise<TransactionJournalEntry | undefined> {
    try {
      const raw = await readFile(this.journalPath(scopeId), 'utf-8');
      return JSON.parse(raw) as TransactionJournalEntry;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private deleteBindings(scopeId: string): void {
    this.scopePrefixes.delete(scopeId);
    this.scopeCompletionRefs.delete(scopeId);
    for (const [taskId, boundScope] of this.taskScopes.entries()) {
      if (boundScope === scopeId) this.taskScopes.delete(taskId);
    }
  }
}

/** Resolve realpath safely for comparing target directories. */
export async function resolveCanonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

export { isPathInsideRoot };
