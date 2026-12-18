/**
 * In-memory `WorkspaceGitRepo` and `WorkspaceWorktreePool`
 * test doubles for fast, deterministic pipeline orchestration tests.
 *
 * Parity with real `GitWorkspaceRepo` and Cadre `WorktreePool` is continuously
 * enforced by `tests/workspace/git-workspace-conformance.test.ts`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import pLimit from 'p-limit';
import {
  type SafePointKind,
  type SafePointRecord,
  type UnitCertificate,
  type UnitWipState,
} from '../../src/spec/contracts.js';
import { asRunId, type RunId } from '../../src/spec/ids.js';
import { isPathInsideRoot } from '../../src/util/fs.js';
import { BinaryTreePatchError } from '../../src/workspace/git-repo.js';
import {
  diffTreeEntriesInMemory,
  type AcquireWorktreeOptions,
  type ExcludeMatcher,
  type ExportRequest,
  type ExportResult,
  type FaultInjector,
  type GitWorkspaceRepoOptions,
  type IntegrityResult,
  type MergeTreesResult,
  type PromoteRequest,
  type PromoteResult,
  type RunLedger,
  type TreeDiffEntry,
  type TreeEntry,
  type WorkspaceCacheSeedSpec,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
  type WorktreeLease,
  type WorktreePoolOptions,
} from '../../src/workspace/index.js';
import {
  attemptPinHolder, initRunOp, pinAttemptTreeOp, promoteOp, recordSafePointOp, recordUnitCertificateOp, storeBaselineOp,
} from '../../src/workspace/git/promote.js';
import {
  beginRecoveryOp, exportRefOp, finishRecoveryOp, loadUnitWipOp, rewindToSafePointOp, saveUnitWipOp, verifyIntegrityOp,
  type GitRecoveryHost,
} from '../../src/workspace/git/recovery.js';
import type { RecoveryIntent } from '../../src/workspace/run-ledger.js';
import { newMemoryWorkspaceRoot, workspaceFs } from './memory-workspace-fs.js';
import { applyFakeWorkspacePatch, decodeFakePatchText } from './fake-workspace-patch.js';
import { registerReplaySourcePolicy } from './source-policy.js';

const mem = workspaceFs.promises;
const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const ZERO_OID_SHA1 = '0'.repeat(40);

interface FakeCommit {
  readonly treeOid: string;
  readonly parents: readonly string[];
  readonly message: string;
  readonly timestamp: string;
}

export class FakeGitStore {
  readonly workspaceRoot = newMemoryWorkspaceRoot();
  readonly gitDir = join(this.workspaceRoot, '.git');
  initialized = false;
  readonly blobs = new Map<string, Buffer>();
  readonly trees = new Map<string, Map<string, TreeEntry>>([[EMPTY_TREE_OID, new Map()]]);
  readonly commits = new Map<string, FakeCommit>();
  readonly refs = new Map<string, string>();
  readonly cacheSeeds = new Map<string, string>();

  async materializeTree(treeOid: string, dir: string): Promise<void> {
    if (dir === this.workspaceRoot || !isPathInsideRoot(this.workspaceRoot, dir)) {
      throw new Error(`Fake Git can only materialize trees inside its in-memory workspace: ${dir}`);
    }
    const entries = this.trees.get(treeOid);
    if (!entries) throw new Error(`Unknown tree OID: ${treeOid}`);
    await mem.mkdir(dir, { recursive: true });
    for (const name of await readdir(dir)) {
      if (name !== '.git') await mem.rm(join(dir, name), { recursive: true, force: true });
    }
    for (const [path, entry] of entries) {
      const file = join(dir, path);
      const buf = this.blobs.get(entry.oid);
      if (!buf) throw new Error(`Unknown blob OID: ${entry.oid}`);
      await mem.mkdir(dirname(file), { recursive: true });
      if (entry.mode === '120000') {
        await mem.symlink(buf.toString('utf-8'), file);
      } else {
        await mem.writeFile(file, buf, { mode: entry.mode === '100755' ? 0o755 : 0o644 });
      }
    }
  }

  putBlob(buf: Buffer): string {
    const header = Buffer.from(`blob ${buf.length}\0`);
    const oid = createHash('sha1').update(header).update(buf).digest('hex');
    if (!this.blobs.has(oid)) {
      this.blobs.set(oid, Buffer.from(buf));
    }
    return oid;
  }

  putTree(entries: ReadonlyMap<string, TreeEntry>): string {
    if (entries.size === 0) return EMPTY_TREE_OID;
    const sorted = [...entries.keys()].sort();
    const parts: string[] = [];
    for (const p of sorted) {
      const e = entries.get(p)!;
      parts.push(`${e.mode} ${e.oid}\t${p}\0`);
    }
    const oid = createHash('sha1').update('tree\0').update(parts.join('')).digest('hex');
    if (!this.trees.has(oid)) {
      this.trees.set(oid, new Map(entries));
    }
    return oid;
  }

  putCommit(input: {
    readonly treeOid: string;
    readonly parents: readonly string[];
    readonly authorName: string;
    readonly authorEmail: string;
    readonly message: string;
    readonly timestamp: string;
  }): string {
    const payload = [
      `tree ${input.treeOid}`,
      ...input.parents.map((p) => `parent ${p}`),
      `author ${input.authorName} <${input.authorEmail}> ${input.timestamp}`,
      '',
      input.message,
    ].join('\n');
    const oid = createHash('sha1').update('commit\0').update(payload).digest('hex');
    if (!this.commits.has(oid)) {
      this.commits.set(oid, {
        treeOid: input.treeOid,
        parents: [...input.parents],
        message: input.message,
        timestamp: input.timestamp,
      });
    }
    return oid;
  }
}

function toPosixPath(p: string): string {
  return p.split(sep).join('/');
}

interface LineEdit {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly lines: readonly string[];
}

function splitLinesPreserve(text: string): string[] {
  if (text.length === 0) return [];
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function computeLineEdits(base: readonly string[], modified: readonly string[]): LineEdit[] {
  const n = base.length;
  const m = modified.length;
  // LCS table for typical test file sizes; fallback to whole-file edit if huge.
  if (n * m > 250_000) {
    if (n === m && base.every((l, i) => l === modified[i])) return [];
    return [{ baseStart: 0, baseEnd: n, lines: modified }];
  }
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      if (base[i] === modified[j]) {
        row[j] = nextRow[j + 1]! + 1;
      } else {
        const down = nextRow[j]!;
        const right = row[j + 1]!;
        row[j] = down >= right ? down : right;
      }
    }
  }
  const edits: LineEdit[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === modified[j]) {
      i++;
      j++;
      continue;
    }
    const startI = i;
    const startJ = j;
    while (i < n || j < m) {
      if (i < n && j < m && base[i] === modified[j]) break;
      if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
        i++;
      } else {
        j++;
      }
    }
    edits.push({ baseStart: startI, baseEnd: i, lines: modified.slice(startJ, j) });
  }
  return edits;
}

function mergeTextThreeWay(baseText: string, oursText: string, theirsText: string): string | undefined {
  if (oursText === baseText) return theirsText;
  if (theirsText === baseText || oursText === theirsText) return oursText;

  const base = splitLinesPreserve(baseText);
  const oursEdits = computeLineEdits(base, splitLinesPreserve(oursText));
  const theirsEdits = computeLineEdits(base, splitLinesPreserve(theirsText));

  // Verify no two differing edits overlap or touch the same insertion point.
  const combined: LineEdit[] = [];
  let oi = 0;
  let ti = 0;
  while (oi < oursEdits.length || ti < theirsEdits.length) {
    const o = oursEdits[oi];
    const t = theirsEdits[ti];
    if (!t) {
      combined.push(o!);
      oi++;
      continue;
    }
    if (!o) {
      combined.push(t);
      ti++;
      continue;
    }
    // Identical edit on both sides
    if (
      o.baseStart === t.baseStart
      && o.baseEnd === t.baseEnd
      && o.lines.length === t.lines.length
      && o.lines.every((l, idx) => l === t.lines[idx])
    ) {
      combined.push(o);
      oi++;
      ti++;
      continue;
    }
    // Strictly before (and not touching at identical insertion point)
    if (o.baseEnd < t.baseStart || (o.baseEnd === t.baseStart && o.baseStart < o.baseEnd && t.baseStart < t.baseEnd)) {
      combined.push(o);
      oi++;
      continue;
    }
    if (t.baseEnd < o.baseStart || (t.baseEnd === o.baseStart && t.baseStart < t.baseEnd && o.baseStart < o.baseEnd)) {
      combined.push(t);
      ti++;
      continue;
    }
    return undefined; // Overlap or adjacent insertion conflict.
  }

  const out: string[] = [];
  let cursor = 0;
  for (const edit of combined) {
    for (let k = cursor; k < edit.baseStart; k++) {
      out.push(base[k]!);
    }
    for (const line of edit.lines) {
      out.push(line);
    }
    cursor = edit.baseEnd;
  }
  for (let k = cursor; k < base.length; k++) {
    out.push(base[k]!);
  }
  return out.join('');
}

export class FakeGitWorkspaceRepo implements WorkspaceGitRepo {
  readonly targetRoot: string;
  readonly stateDir: string;
  readonly runId: RunId;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly autoInit: boolean;
  private faultInjector?: FaultInjector;
  private readonly store: FakeGitStore;

  constructor(options: GitWorkspaceRepoOptions, store: FakeGitStore) {
    this.targetRoot = resolve(options.targetRoot);
    this.stateDir = resolve(options.stateDir);
    this.runId = asRunId(options.runId);
    this.authorName = options.authorName ?? 'AAMF Migration Bot';
    this.authorEmail = options.authorEmail ?? 'aamf@local.invalid';
    this.autoInit = options.autoInit ?? true;
    this.faultInjector = options.faultInjector;
    this.store = store;
  }

  get workspaceRoot(): string {
    return this.store.workspaceRoot;
  }

  setFaultInjector(injector?: FaultInjector): void {
    this.faultInjector = injector;
  }

  /** Ref namespace holding one pin ref per ledger-retained object. */
  get pinNamespace(): string {
    const segment = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(this.runId)
      ? this.runId
      : `encoded-${createHash('sha256').update(this.runId).digest('hex')}`;
    return `refs/aamf/runs/${segment}/pins`;
  }

  async ensureRepository(): Promise<string> {
    if (!this.store.initialized) {
      if (!this.autoInit) {
        throw new Error(`Target path is not a Git repository and autoInit is false: ${this.targetRoot}`);
      }
      await mem.mkdir(this.store.gitDir, { recursive: true });
      this.store.initialized = true;
    }
    return this.store.gitDir;
  }

  async getGitDir(): Promise<string> {
    return this.ensureRepository();
  }

  async getEmptyTreeOid(): Promise<string> {
    await this.ensureRepository();
    return EMPTY_TREE_OID;
  }

  async initRun(ledger: RunLedger, options: {
    readonly planHash: string;
    readonly generation?: number;
    readonly initialTreeOid?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly created: boolean }> {
    return initRunOp(this.protocolHost(), ledger, options);
  }

  async getRef(ref: string): Promise<string | undefined> {
    await this.ensureRepository();
    return this.store.refs.get(ref);
  }

  async getCommitTree(commitOid: string): Promise<string> {
    await this.ensureRepository();
    const c = this.store.commits.get(commitOid);
    if (!c) {
      throw new Error(`Unknown commit: ${commitOid}`);
    }
    return c.treeOid;
  }

  async getCommitParents(commitOid: string): Promise<string[]> {
    await this.ensureRepository();
    const c = this.store.commits.get(commitOid);
    if (!c) {
      throw new Error(`Unknown commit: ${commitOid}`);
    }
    return [...c.parents];
  }

  async isAncestor(ancestorCommit: string, descendantCommit: string): Promise<boolean> {
    if (ancestorCommit === descendantCommit) return true;
    await this.ensureRepository();
    const visited = new Set<string>([descendantCommit]);
    const stack: string[] = [descendantCommit];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const c = this.store.commits.get(cur);
      if (!c) continue;
      for (const p of c.parents) {
        if (p === ancestorCommit) return true;
        if (!visited.has(p)) {
          visited.add(p);
          stack.push(p);
        }
      }
    }
    return false;
  }

  async promote(ledger: RunLedger, request: PromoteRequest): Promise<PromoteResult> {
    return promoteOp(this.protocolHost(), ledger, request);
  }

  async verifyIntegrity(ledger: RunLedger): Promise<IntegrityResult> {
    return verifyIntegrityOp(this.protocolHost(), ledger);
  }

  async exportRef(request: ExportRequest): Promise<ExportResult> {
    return exportRefOp(this.protocolHost(), request);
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
    return recordSafePointOp(this.protocolHost(), ledger, input);
  }

  async createLocalCheckpointCommit(
    parentCommit: string,
    treeOid: string,
    subject: string,
  ): Promise<string> {
    await this.ensureRepository();
    return this.store.putCommit({
      treeOid,
      parents: [parentCommit],
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message: `${subject}\n`,
      timestamp: new Date().toISOString(),
    });
  }

  async recordUnitCertificate(
    ledger: RunLedger,
    input: { readonly generation: number; readonly cert: UnitCertificate },
  ): Promise<void> {
    return recordUnitCertificateOp(this.protocolHost(), ledger, input);
  }

  async storeBaseline(ledger: RunLedger, name: string, treeOid: string): Promise<string> {
    return storeBaselineOp(this.protocolHost(), ledger, name, treeOid);
  }

  async pinAttemptTree(ledger: RunLedger, taskId: string, treeOid: string): Promise<string> {
    return pinAttemptTreeOp(this.protocolHost(), ledger, taskId, treeOid);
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
    return saveUnitWipOp(this.protocolHost(), input);
  }

  async loadUnitWip(
    unitId: string,
    expected: { readonly generation: number; readonly planHash: string },
    ledger: RunLedger,
  ): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState } | undefined> {
    return loadUnitWipOp(this.protocolHost(), unitId, expected, ledger);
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
    return rewindToSafePointOp(this.protocolHost(), ledger, safePointName, reason);
  }

  async beginRecovery(
    ledger: RunLedger, input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>,
  ): Promise<RecoveryIntent> {
    return beginRecoveryOp(this.protocolHost(), ledger, input);
  }

  async finishRecovery(ledger: RunLedger, initial: RecoveryIntent): Promise<RecoveryIntent> {
    return finishRecoveryOp(this.protocolHost(), ledger, initial);
  }

  async pinObjects(oids: readonly string[]): Promise<void> {
    await this.ensureRepository();
    for (const oid of new Set(oids)) {
      if (!this.hasObject(oid)) throw new Error(`Cannot pin missing object ${oid}`);
      this.store.refs.set(`${this.pinNamespace}/${oid}`, oid);
    }
  }

  async listPinRefs(): Promise<ReadonlySet<string>> {
    const prefix = `${this.pinNamespace}/`;
    const pinned = new Set<string>();
    for (const [ref, oid] of this.store.refs) {
      if (ref === `${prefix}${oid}`) pinned.add(oid);
    }
    return pinned;
  }

  async deletePinRefs(oids: readonly string[]): Promise<void> {
    for (const oid of new Set(oids)) this.store.refs.delete(`${this.pinNamespace}/${oid}`);
  }

  async missingObjects(oids: readonly string[]): Promise<string[]> {
    return [...new Set(oids)].filter((oid) => !this.hasObject(oid));
  }

  /** Test helper: drop an object to simulate repository corruption or GC loss. */
  deleteObject(oid: string): void {
    this.store.commits.delete(oid);
    this.store.trees.delete(oid);
    this.store.blobs.delete(oid);
  }

  private hasObject(oid: string): boolean {
    return oid === EMPTY_TREE_OID || this.store.commits.has(oid) || this.store.trees.has(oid) || this.store.blobs.has(oid);
  }

  async writeTreeFromDir(dir: string, excludeMatcher?: ExcludeMatcher): Promise<string> {
    await this.ensureRepository();
    const absDir = resolve(dir);
    const entries = new Map<string, TreeEntry>();

    const walk = async (current: string): Promise<void> => {
      const names = await readdir(current);
      names.sort();
      for (const name of names) {
        if (name === '.git') continue;
        const absPath = join(current, name);
        const relPosix = toPosixPath(relative(absDir, absPath));
        const st = await lstat(absPath);
        if (st.isDirectory()) {
          if (excludeMatcher?.(relPosix, true)) continue;
          await walk(absPath);
        } else if (st.isSymbolicLink()) {
          if (excludeMatcher?.(relPosix, false)) continue;
          const target = await readlink(absPath);
          const oid = this.store.putBlob(Buffer.from(target, 'utf-8'));
          entries.set(relPosix, { mode: '120000', oid });
        } else if (st.isFile()) {
          if (excludeMatcher?.(relPosix, false)) continue;
          const mode = (st.mode & 0o111) !== 0 ? '100755' : '100644';
          const buf = await readFile(absPath);
          const oid = this.store.putBlob(buf);
          entries.set(relPosix, { mode, oid });
        }
      }
    };

    await walk(absDir);
    return this.store.putTree(entries);
  }

  async readTreeEntries(treeOid: string): Promise<Map<string, TreeEntry>> {
    await this.ensureRepository();
    const tree = this.store.trees.get(treeOid);
    if (!tree) {
      throw new Error(`Unknown tree OID: ${treeOid}`);
    }
    return new Map(tree);
  }

  async buildTreeFromEntries(entries: ReadonlyMap<string, TreeEntry>): Promise<string> {
    await this.ensureRepository();
    return this.store.putTree(entries);
  }

  async materializeTreeToDir(treeOid: string, dir: string): Promise<void> {
    await this.ensureRepository();
    await this.store.materializeTree(treeOid, resolve(dir));
  }

  async diffTrees(baseTree: string, targetTree: string): Promise<TreeDiffEntry[]> {
    await this.ensureRepository();
    if (baseTree === targetTree) return [];
    const baseEntries = await this.readTreeEntries(baseTree);
    const targetEntries = await this.readTreeEntries(targetTree);
    return diffTreeEntriesInMemory(baseEntries, targetEntries, ZERO_OID_SHA1);
  }

  async diffTreesPatch(
    baseTree: string,
    targetTree: string,
    paths?: readonly string[],
    maxChars = 16_000,
  ): Promise<string> {
    await this.ensureRepository();
    if (baseTree === targetTree) return '';
    const diffs = await this.diffTrees(baseTree, targetTree);
    const filter = paths && paths.length > 0 ? paths.filter((p) => !p.startsWith(':(top,literal,exclude)'))
      .map((p) => p.replace(/^:\(top,literal\)/, '')) : undefined;
    const excluded = paths?.filter((p) => p.startsWith(':(top,literal,exclude)'))
      .map((p) => p.slice(':(top,literal,exclude)'.length));
    const chunks: string[] = [];
    for (const d of diffs) {
      if (excluded?.some((p) => d.path.startsWith(p))
        || (filter && !filter.some((p) => d.path === p || d.path.startsWith(`${p}/`)))) {
        continue;
      }
      const oldText = d.status === 'A' ? '' : (this.store.blobs.get(d.oldOid)?.toString('utf-8') ?? '');
      const newText = d.status === 'D' ? '' : (this.store.blobs.get(d.newOid)?.toString('utf-8') ?? '');
      const oldLines = oldText.length === 0 ? [] : oldText.replace(/\n$/, '').split('\n');
      const newLines = newText.length === 0 ? [] : newText.replace(/\n$/, '').split('\n');
      chunks.push(
        `diff --git a/${d.path} b/${d.path}`,
        `--- ${d.status === 'A' ? '/dev/null' : `a/${d.path}`}`,
        `+++ ${d.status === 'D' ? '/dev/null' : `b/${d.path}`}`,
        `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
        ...oldLines.map((l) => `-${l}`),
        ...newLines.map((l) => `+${l}`),
      );
    }
    const out = chunks.length > 0 ? `${chunks.join('\n')}\n` : '';
    if (out.length <= maxChars) return out;
    return `${out.slice(0, maxChars)}\n... [truncated ${out.length - maxChars} chars]`;
  }

  async writeTextTreePatch(baseTree: string, targetTree: string, path: string, outputPath: string): Promise<boolean> {
    const entry = (await this.diffTrees(baseTree, targetTree)).find((diff) => diff.path === path);
    if (!entry) return false;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (const oid of [entry.oldOid, entry.newOid]) {
      const blob = this.store.blobs.get(oid);
      if (!blob) continue;
      if (blob.includes(0)) throw new BinaryTreePatchError('binary diff has no inspectable text patch');
      try {
        decoder.decode(blob);
      } catch {
        throw new BinaryTreePatchError('patch is not valid UTF-8');
      }
    }
    const patch = await this.diffTreesPatch(
      baseTree, targetTree, [`:(top,literal)${path}`, `:(top,literal,exclude)${path}/`], Number.MAX_SAFE_INTEGER,
    );
    await writeFile(outputPath, patch, { flag: 'wx', mode: 0o600 });
    await chmod(outputPath, 0o400);
    return true;
  }

  async digestBlob(blobOid: string): Promise<string> {
    return createHash('sha256').update(await this.readBlobBytes(blobOid)).digest('hex');
  }

  async readCommitPatch(ref: string): Promise<string | undefined> {
    const oid = await this.getRef(ref) ?? ref;
    if (!this.store.commits.has(oid)) return undefined;
    const parents = await this.getCommitParents(oid);
    if (parents.length > 1) return '';
    const before = parents[0] ? await this.getCommitTree(parents[0]) : await this.getEmptyTreeOid();
    const after = await this.getCommitTree(oid);
    const diffs = await this.diffTrees(before, after);
    const oldEntries = await this.readTreeEntries(before);
    const newEntries = await this.readTreeEntries(after);
    for (const entry of diffs) {
      const modes = [oldEntries.get(entry.path)?.mode, newEntries.get(entry.path)?.mode];
      if (modes.some(mode => mode !== undefined && mode !== '100644')) {
        throw new Error(`Fake workspace does not support patches for non-regular files: ${entry.path}`);
      }
    }
    return (await Promise.all(diffs.map(async entry => createTwoFilesPatch(
      entry.status === 'A' ? '/dev/null' : `a/${entry.path}`,
      entry.status === 'D' ? '/dev/null' : `b/${entry.path}`,
      entry.status === 'A' ? '' : decodeFakePatchText(await this.readBlobBytes(entry.oldOid)),
      entry.status === 'D' ? '' : decodeFakePatchText(await this.readBlobBytes(entry.newOid)),
    )))).join('');
  }

  async applyPatch(worktreePath: string, patch: string): Promise<void> {
    if (worktreePath === this.workspaceRoot || !isPathInsideRoot(this.workspaceRoot, worktreePath)) {
      throw new Error(`Fake Git can only apply patches inside its in-memory workspace: ${worktreePath}`);
    }
    await applyFakeWorkspacePatch(worktreePath, patch);
  }

  async readBlob(blobOid: string): Promise<string> {
    return Buffer.from(await this.readBlobBytes(blobOid)).toString('utf-8');
  }

  async readBlobBytes(blobOid: string): Promise<Uint8Array> {
    await this.ensureRepository();
    const buf = this.store.blobs.get(blobOid);
    if (!buf) {
      throw new Error(`Unknown blob OID: ${blobOid}`);
    }
    return new Uint8Array(buf);
  }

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

    const baseEntries = await this.readTreeEntries(baseTreeOid);
    const oursEntries = await this.readTreeEntries(oursTreeOid);
    const theirsEntries = await this.readTreeEntries(theirsTreeOid);

    const sameEntry = (a: TreeEntry | undefined, b: TreeEntry | undefined): boolean =>
      a === b || (a !== undefined && b !== undefined && a.mode === b.mode && a.oid === b.oid);

    const merged = new Map<string, TreeEntry>();
    const conflicts = new Set<string>();
    const allPaths = new Set<string>([
      ...baseEntries.keys(),
      ...oursEntries.keys(),
      ...theirsEntries.keys(),
    ]);

    for (const p of allPaths) {
      const b = baseEntries.get(p);
      const o = oursEntries.get(p);
      const t = theirsEntries.get(p);
      if (sameEntry(o, t)) {
        if (o) merged.set(p, o);
        continue;
      }
      if (sameEntry(b, o)) {
        if (t) merged.set(p, t);
        continue;
      }
      if (sameEntry(b, t)) {
        if (o) merged.set(p, o);
        continue;
      }
      // Both sides changed differently. Try clean line-level 3-way text merge if regular files with matching mode.
      if (o && t && o.mode === t.mode && o.mode !== '120000') {
        const bText = b ? (this.store.blobs.get(b.oid)?.toString('utf-8') ?? '') : '';
        const oText = this.store.blobs.get(o.oid)?.toString('utf-8');
        const tText = this.store.blobs.get(t.oid)?.toString('utf-8');
        if (oText !== undefined && tText !== undefined) {
          const mergedText = mergeTextThreeWay(bText, oText, tText);
          if (mergedText !== undefined) {
            const oid = this.store.putBlob(Buffer.from(mergedText, 'utf-8'));
            merged.set(p, { mode: o.mode, oid });
            continue;
          }
        }
      }
      conflicts.add(p);
    }

    // Check file/directory path-prefix collisions.
    const dirPrefixes = new Set<string>();
    for (const p of merged.keys()) {
      let slash = p.indexOf('/');
      while (slash !== -1) {
        dirPrefixes.add(p.slice(0, slash));
        slash = p.indexOf('/', slash + 1);
      }
    }
    for (const p of merged.keys()) {
      if (dirPrefixes.has(p)) {
        conflicts.add(p);
      }
    }

    if (conflicts.size > 0) {
      return { clean: false, conflictedPaths: [...conflicts].sort() };
    }
    return { clean: true, treeOid: this.store.putTree(merged), conflictedPaths: [] };
  }

  /** Test helper for injecting a raw commit (e.g., divergence tests in conformance suite). */
  putRawCommit(input: {
    readonly treeOid: string;
    readonly parents: readonly string[];
    readonly message: string;
  }): string {
    return this.store.putCommit({
      treeOid: input.treeOid,
      parents: input.parents,
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message: input.message,
      timestamp: new Date().toISOString(),
    });
  }

  /** Test helper for forcing a ref directly (e.g., divergence tests in conformance suite). */
  forceSetRef(ref: string, commitOid: string): void {
    this.store.refs.set(ref, commitOid);
  }

  private protocolHost(): GitRecoveryHost {
    return {
      runId: this.runId,
      faultInjector: this.faultInjector,
      pinNamespace: this.pinNamespace,
      ensureRepository: this.ensureRepository.bind(this),
      getEmptyTreeOid: this.getEmptyTreeOid.bind(this),
      getRef: this.getRef.bind(this),
      getCommitTree: this.getCommitTree.bind(this),
      isAncestor: this.isAncestor.bind(this),
      commitTree: async (treeOid, parents, message, timestamp) => this.store.putCommit({
        treeOid, parents, message, timestamp, authorName: this.authorName, authorEmail: this.authorEmail,
      }),
      pinObjects: this.pinObjects.bind(this),
      listPinRefs: this.listPinRefs.bind(this),
      deletePinRefs: this.deletePinRefs.bind(this),
      missingObjects: this.missingObjects.bind(this),
      // Real autoInit runs `git init --initial-branch=main`, leaving main checked out at targetRoot.
      checkedOutRefs: async () => new Set<string>(['refs/heads/main']),
      updateRefsBatch: async (commands) => this.applyRefBatch(commands),
      promote: this.promote.bind(this),
    };
  }

  private applyRefBatch(commands: readonly string[]): void {
    const updated = new Map<string, string | undefined>();
    for (const command of commands) {
      const [verb, ref, oid, previous, unexpected] = command.split(' ');
      if (!verb || !ref || unexpected || updated.has(ref)) throw new Error(`Invalid fake ref command: ${command}`);
      const actual = this.store.refs.get(ref);
      const conflict = (expected: string): Error =>
        new Error(`fatal: cannot lock ref '${ref}': is at ${actual ?? ZERO_OID_SHA1} but expected ${expected}`);
      switch (verb) {
        case 'create':
          if (!oid || previous) throw new Error(`Invalid fake ref creation: ${command}`);
          if (actual) throw conflict(ZERO_OID_SHA1);
          updated.set(ref, oid);
          break;
        case 'verify':
        case 'delete':
          if (previous || (verb === 'verify' && !oid)) throw new Error(`Invalid fake ref check: ${command}`);
          if (oid && oid !== actual) throw conflict(oid);
          updated.set(ref, verb === 'delete' ? undefined : actual);
          break;
        case 'update':
          if (!oid) throw new Error(`Invalid fake ref update: ${command}`);
          if (previous && (previous === ZERO_OID_SHA1 ? actual !== undefined : previous !== actual)) {
            throw conflict(previous);
          }
          updated.set(ref, oid);
          break;
        default:
          throw new Error(`Unsupported fake ref command: ${command}`);
      }
    }
    for (const [ref, value] of updated) {
      if (value) this.store.refs.set(ref, value);
      else this.store.refs.delete(ref);
    }
  }

}

export class FakeWorktreePool implements WorkspaceWorktreePool {
  readonly gitDir: string;
  readonly stateDir: string;
  readonly runId: string;
  readonly runWorktreesDir: string;
  private readonly store: FakeGitStore;
  private readonly activeLeases = new Set<string>();
  private readonly cacheSeedsDir: string;
  private readonly seedLocks = new Map<string, ReturnType<typeof pLimit>>();

  constructor(options: WorktreePoolOptions, store: FakeGitStore) {
    this.gitDir = resolve(options.gitDir);
    this.stateDir = resolve(options.stateDir);
    this.runId = options.runId;
    this.runWorktreesDir = join(store.workspaceRoot, 'worktrees', this.runId);
    this.cacheSeedsDir = join(store.workspaceRoot, 'cache-seeds');
    this.store = store;
  }

  private seedLock(key: string) {
    let lock = this.seedLocks.get(key);
    if (!lock) {
      lock = pLimit(1);
      this.seedLocks.set(key, lock);
    }
    return lock;
  }

  async acquire(baseCommit: string, options?: AcquireWorktreeOptions): Promise<WorktreeLease> {
    const leaseId = options?.leaseId ?? `lease-${randomUUID().slice(0, 12)}`;
    if (!/^[A-Za-z0-9._-]+$/.test(leaseId) || leaseId === '.' || leaseId === '..') {
      throw new Error(`Invalid worktree leaseId: ${leaseId}`);
    }
    if (this.activeLeases.has(leaseId)) {
      throw new Error(`Worktree lease already active: ${leaseId}`);
    }
    const commit = this.store.commits.get(baseCommit);
    if (!commit) {
      throw new Error(`Unknown commit for worktree acquire: ${baseCommit}`);
    }

    const leaseRoot = join(this.runWorktreesDir, leaseId);
    const checkoutPath = join(leaseRoot, `wt-${leaseId}`);
    this.activeLeases.add(leaseId);

    try {
      await this.store.materializeTree(options?.initialTreeOid ?? commit.treeOid, checkoutPath);
      await mem.writeFile(join(checkoutPath, '.git'), `gitdir: ${join(this.gitDir, 'worktrees', leaseId)}\n`);

      const env: Record<string, string> = {};
      let cacheDir: string | undefined;
      if (options?.cacheSeed) {
        cacheDir = join(leaseRoot, 'cache', options.cacheSeed.seedSubdir);
        await mem.mkdir(cacheDir, { recursive: true, mode: 0o700 });
        if (options.cacheKey) {
          const seedKey = `${options.cacheSeed.seedSubdir}:${options.cacheKey}`;
          const dest = cacheDir;
          const stripPaths = options.cacheSeed.stripPaths ?? [];
          await this.seedLock(seedKey)(async () => {
            const seedDir = this.store.cacheSeeds.get(seedKey);
            if (seedDir) {
              await mem.cp(seedDir, dest, { recursive: true, force: true });
              for (const strip of stripPaths) {
                await mem.rm(join(dest, strip), { recursive: true, force: true });
              }
            }
          });
        }
        env[options.cacheSeed.envVar] = cacheDir;
      }

      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        try {
          await mem.rm(leaseRoot, { recursive: true, force: true });
        } finally {
          this.activeLeases.delete(leaseId);
        }
      };

      return {
        leaseId,
        path: checkoutPath,
        leaseRoot,
        baseCommit,
        ...(cacheDir !== undefined ? { cacheDir } : {}),
        env,
        usedCowCheckout: false,
        release,
      };
    } catch (err) {
      this.activeLeases.delete(leaseId);
      await mem.rm(leaseRoot, { recursive: true, force: true });
      throw err;
    }
  }

  async promoteSeed(
    sourceCacheDir: string,
    cacheKey: string,
    cacheSeed: WorkspaceCacheSeedSpec,
  ): Promise<boolean> {
    const seedKey = `${cacheSeed.seedSubdir}:${cacheKey}`;
    return this.seedLock(seedKey)(async () => {
      const dest = join(this.cacheSeedsDir, cacheSeed.seedSubdir, cacheKey);
      const parent = dirname(dest);
      await mem.mkdir(parent, { recursive: true, mode: 0o700 });
      const staging = join(parent, `${cacheKey}.staging-${randomUUID().slice(0, 8)}`);
      await mem.cp(sourceCacheDir, staging, { recursive: true, force: true });
      for (const strip of cacheSeed.stripPaths ?? []) {
        await mem.rm(join(staging, strip), { recursive: true, force: true });
      }
      await mem.rm(dest, { recursive: true, force: true });
      await mem.rename(staging, dest);
      this.store.cacheSeeds.set(seedKey, dest);
      return true;
    });
  }

  async cleanupOrphans(): Promise<number> {
    let removed = 0;
    const entries = await readdir(this.runWorktreesDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const leaseId of entries) {
      if (this.activeLeases.has(leaseId)) continue;
      await mem.rm(join(this.runWorktreesDir, leaseId), { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }
}

export interface KeyedFakeWorkspace {
  readonly createGitRepo: (options: GitWorkspaceRepoOptions) => FakeGitWorkspaceRepo;
  readonly createWorktreePool: (options: WorktreePoolOptions) => FakeWorktreePool;
  readonly runtimeOptions: {
    readonly createGitRepo: (options: GitWorkspaceRepoOptions) => WorkspaceGitRepo;
    readonly createWorktreePool: (options: WorktreePoolOptions) => WorkspaceWorktreePool;
  };
  clear(): void;
}

/**
 * Keyed fake workspace registry that shares one `FakeGitStore` per `targetRoot`
 * (and its virtual `.git` directory), so `run()` -> `resume()` -> `retry()` ->
 * `inspect()` and post-run repo queries seamlessly observe the same state.
 */
export function createKeyedFakeWorkspace(): KeyedFakeWorkspace {
  const byTargetRoot = new Map<string, FakeGitStore>();
  const byGitDir = new Map<string, FakeGitStore>();

  const createGitRepo = (options: GitWorkspaceRepoOptions): FakeGitWorkspaceRepo => {
    const key = resolve(options.targetRoot);
    let store = byTargetRoot.get(key);
    if (!store) {
      store = new FakeGitStore();
      byTargetRoot.set(key, store);
      byGitDir.set(store.gitDir, store);
    }
    return new FakeGitWorkspaceRepo(options, store);
  };
  registerReplaySourcePolicy(createGitRepo);

  const createWorktreePool = (options: WorktreePoolOptions): FakeWorktreePool => {
    const absGitDir = resolve(options.gitDir);
    const store = byGitDir.get(absGitDir);
    if (!store) throw new Error(`Unknown fake Git directory: ${absGitDir}`);
    return new FakeWorktreePool(options, store);
  };

  return {
    createGitRepo,
    createWorktreePool,
    runtimeOptions: { createGitRepo, createWorktreePool },
    clear(): void {
      for (const store of byTargetRoot.values()) {
        workspaceFs.rmSync(store.workspaceRoot, { recursive: true, force: true });
      }
      byTargetRoot.clear();
      byGitDir.clear();
    },
  };
}
