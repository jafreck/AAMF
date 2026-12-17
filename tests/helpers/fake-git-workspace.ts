/**
 * In-memory `WorkspaceGitRepo` and directory-backed `WorkspaceWorktreePool`
 * test doubles for fast, deterministic pipeline orchestration tests.
 *
 * Parity with real `GitWorkspaceRepo` and Cadre `WorktreePool` is continuously
 * enforced by `tests/workspace/git-workspace-conformance.test.ts`.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  PromotionReceiptSchema,
  UnitWipStateSchema,
  type PromotionReceipt,
  type SafePointKind,
  type SafePointRecord,
  type UnitCertificate,
  type UnitWipState,
} from '../../src/spec/contracts.js';
import {
  CasConflictError,
  LedgerDivergenceError,
  ReceiptValidationError,
  diffTreeEntriesInMemory,
  type AcquireWorktreeOptions,
  type ExcludeMatcher,
  type FaultInjector,
  type GitWorkspaceRepoOptions,
  type MergeTreesResult,
  type PromoteRequest,
  type PromoteResult,
  type ReconcileResult,
  type RunLedger,
  type TreeDiffEntry,
  type TreeEntry,
  type WorkspaceCacheSeedSpec,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
  type WorktreeLease,
  type WorktreePoolOptions,
} from '../../src/workspace/index.js';

const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const ZERO_OID_SHA1 = '0'.repeat(40);
const RECEIPT_BEGIN = '---AAMF-RECEIPT-BEGIN---';
const RECEIPT_END = '---AAMF-RECEIPT-END---';
const UNIT_WIP_BEGIN = '---AAMF-UNIT-WIP-BEGIN---';
const UNIT_WIP_END = '---AAMF-UNIT-WIP-END---';

interface FakeCommit {
  readonly treeOid: string;
  readonly parents: readonly string[];
  readonly message: string;
  readonly timestamp: string;
}

export class FakeGitStore {
  initialized = false;
  readonly blobs = new Map<string, Buffer>();
  readonly trees = new Map<string, Map<string, TreeEntry>>([[EMPTY_TREE_OID, new Map()]]);
  readonly commits = new Map<string, FakeCommit>();
  readonly refs = new Map<string, string>();
  readonly cacheSeeds = new Map<string, string>();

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

function sanitizeRefSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned.length > 0 ? cleaned : 'attempt';
}

function encodeRefSegment(raw: string): string {
  const prefix = sanitizeRefSegment(raw).slice(0, 48);
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${prefix}-${digest}`;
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
  readonly runId: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly autoInit: boolean;
  private faultInjector?: FaultInjector;
  private resolvedGitDir?: string;
  private readonly store: FakeGitStore;

  constructor(options: GitWorkspaceRepoOptions, store: FakeGitStore) {
    this.targetRoot = resolve(options.targetRoot);
    this.stateDir = resolve(options.stateDir);
    this.runId = options.runId;
    this.authorName = options.authorName ?? 'AAMF Migration Bot';
    this.authorEmail = options.authorEmail ?? 'aamf@local.invalid';
    this.autoInit = options.autoInit ?? true;
    this.faultInjector = options.faultInjector;
    this.store = store;
  }

  setFaultInjector(injector?: FaultInjector): void {
    this.faultInjector = injector;
  }

  get integrationRef(): string {
    return `refs/aamf/runs/${this.runId}/integration`;
  }

  safePointRef(name: string): string {
    return `refs/aamf/runs/${this.runId}/safe/${name}`;
  }

  unitCertRef(unitId: string): string {
    return `refs/aamf/runs/${this.runId}/certs/${unitId}`;
  }

  unitRef(unitId: string): string {
    return `refs/aamf/runs/${this.runId}/units/${sanitizeRefSegment(unitId)}`;
  }

  unitVersionRef(unitId: string, version: number): string {
    return `refs/aamf/runs/${this.runId}/unit-versions/${sanitizeRefSegment(unitId)}/v${version}`;
  }

  baselineRef(name: string): string {
    return `refs/aamf/runs/${this.runId}/baselines/${name}`;
  }

  attemptRef(taskId: string): string {
    return `refs/aamf/runs/${this.runId}/attempts/${sanitizeRefSegment(taskId)}`;
  }

  unitWipRef(unitId: string, generation: number): string {
    return `refs/aamf/runs/${this.runId}/gen-${generation}/unit-wip/${encodeRefSegment(unitId)}`;
  }

  async ensureRepository(): Promise<string> {
    if (this.resolvedGitDir) return this.resolvedGitDir;
    await mkdir(this.targetRoot, { recursive: true });
    await mkdir(join(this.stateDir, 'git-tmp'), { recursive: true });
    const dotGit = join(this.targetRoot, '.git');
    if (!this.store.initialized) {
      const existsOnDisk = await lstat(dotGit).then(() => true, () => false);
      if (!existsOnDisk) {
        if (!this.autoInit) {
          throw new Error(`Target path is not a Git repository and autoInit is false: ${this.targetRoot}`);
        }
        await mkdir(dotGit, { recursive: true });
      }
      this.store.initialized = true;
    } else {
      await mkdir(dotGit, { recursive: true });
    }
    this.resolvedGitDir = await realpath(dotGit);
    return this.resolvedGitDir;
  }

  async getGitDir(): Promise<string> {
    return this.ensureRepository();
  }

  async getEmptyTreeOid(): Promise<string> {
    await this.ensureRepository();
    return EMPTY_TREE_OID;
  }

  async initIntegration(options: {
    readonly planHash: string;
    readonly generation?: number;
    readonly initialTreeOid?: string;
  }): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly created: boolean }> {
    await this.ensureRepository();
    const existing = this.store.refs.get(this.integrationRef);
    if (existing) {
      const treeOid = await this.getCommitTree(existing);
      return { commitOid: existing, treeOid, created: false };
    }

    const treeOid = options.initialTreeOid ?? EMPTY_TREE_OID;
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

    const commitOid = this.store.putCommit({
      treeOid,
      parents: [],
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message: formatReceiptCommitMessage('aamf: init integration', receipt),
      timestamp: receipt.timestamp,
    });
    this.updateRefCasSync(this.integrationRef, commitOid, '');
    return { commitOid, treeOid, created: true };
  }

  async getRef(ref: string): Promise<string | undefined> {
    await this.ensureRepository();
    return this.store.refs.get(ref);
  }

  async getTipCommit(): Promise<string> {
    const tip = await this.getRef(this.integrationRef);
    if (!tip) {
      throw new Error(`Integration ref does not exist: ${this.integrationRef}`);
    }
    return tip;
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
    await this.ensureRepository();
    const opId = request.opId ?? randomUUID();
    const timestamp = new Date().toISOString();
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

    await this.faultInjector?.afterIntent?.({
      opId,
      generation: request.generation,
      kind: request.kind,
      taskId: request.taskId,
      unitId: request.unitId,
    });

    const subject =
      request.subject ??
      (request.taskId ? `aamf: ${request.kind} ${request.taskId}` : `aamf: ${request.kind}`);
    const message = formatReceiptCommitMessage(subject, receipt);
    const commitOid = this.store.putCommit({
      treeOid: request.resultTreeOid,
      parents: [request.expectedParentCommit],
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message,
      timestamp,
    });

    try {
      this.updateRefCasSync(this.integrationRef, commitOid, request.expectedParentCommit);
    } catch (err) {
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

    return { commitOid, treeOid: request.resultTreeOid, receipt };
  }

  async reconcile(ledger: RunLedger): Promise<ReconcileResult> {
    await this.ensureRepository();
    const meta = ledger.getRunMeta();
    if (!meta) {
      throw new Error('Cannot reconcile uninitialized RunLedger');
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

    const commits = this.revListLinear(meta.activeCommit, gitTip);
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

      if (
        (receipt.kind === 'unit-publish' || receipt.kind === 'api-evolution')
        && receipt.unitId
      ) {
        const ver = receipt.unitMeta?.unitVersion ?? Math.max(1, ledger.getUnit(receipt.unitId)?.unitVersion ?? 1);
        this.store.refs.set(this.unitRef(receipt.unitId), commitOid);
        this.store.refs.set(this.unitVersionRef(receipt.unitId, ver), commitOid);
        this.store.refs.set(this.unitCertRef(receipt.unitId), commitOid);
        for (const dep of receipt.unitMeta?.upgradedDependents ?? []) {
          if (dep.coEvolved) {
            const depVer = dep.unitVersion ?? Math.max(1, ledger.getUnit(dep.unitId)?.unitVersion ?? 1);
            this.store.refs.set(this.unitRef(dep.unitId), commitOid);
            this.store.refs.set(this.unitVersionRef(dep.unitId, depVer), commitOid);
            this.store.refs.set(this.unitCertRef(dep.unitId), commitOid);
          }
        }
      }

      replayedCommits.push(commitOid);
      prevCommit = commitOid;
    }

    const refreshed = ledger.getRunMeta()!;
    const abortedIntents: string[] = [];
    for (const intent of ledger.getPendingIntents()) {
      ledger.abortIntent(refreshed.generation, intent.opId);
      abortedIntents.push(intent.opId);
    }

    return { status: 'replayed', tipCommit: gitTip, replayedCommits, abortedIntents };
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
    await this.ensureRepository();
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
    this.store.refs.set(this.safePointRef(input.name), input.commitOid);
    ledger.recordSafePoint(input.generation, record);
    return record;
  }

  async getUnitTip(unitId: string): Promise<string | undefined> {
    return this.getRef(this.unitRef(unitId));
  }

  async updateUnitRef(
    unitId: string,
    commitOid: string,
    version: number,
    expectedOldOid?: string,
  ): Promise<void> {
    await this.ensureRepository();
    const uRef = this.unitRef(unitId);
    if (expectedOldOid !== undefined) {
      this.updateRefCasSync(uRef, commitOid, expectedOldOid);
    } else {
      this.store.refs.set(uRef, commitOid);
    }
    this.store.refs.set(this.unitVersionRef(unitId, version), commitOid);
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
    await this.ensureRepository();
    this.store.refs.set(this.unitCertRef(input.cert.unitId), input.cert.commitOid);
    this.store.refs.set(this.unitRef(input.cert.unitId), input.cert.commitOid);
    this.store.refs.set(
      this.unitVersionRef(input.cert.unitId, input.cert.unitVersion),
      input.cert.commitOid,
    );
    ledger.recordUnitCertificate(input.generation, input.cert);
  }

  async storeBaseline(name: string, treeOid: string): Promise<string> {
    await this.ensureRepository();
    const commitOid = this.store.putCommit({
      treeOid,
      parents: [],
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message: `aamf: baseline ${name}\n`,
      timestamp: new Date().toISOString(),
    });
    this.store.refs.set(this.baselineRef(name), commitOid);
    return commitOid;
  }

  async pinAttemptTree(taskId: string, treeOid: string): Promise<string> {
    await this.ensureRepository();
    const commitOid = this.store.putCommit({
      treeOid,
      parents: [],
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message: `aamf: attempt ${taskId}\n`,
      timestamp: new Date().toISOString(),
    });
    this.store.refs.set(this.attemptRef(taskId), commitOid);
    return commitOid;
  }

  async clearAttemptRef(taskId: string): Promise<void> {
    await this.ensureRepository();
    this.store.refs.delete(this.attemptRef(taskId));
  }

  async clearAllAttemptRefs(): Promise<void> {
    await this.ensureRepository();
    const prefix = `refs/aamf/runs/${this.runId}/attempts/`;
    for (const key of [...this.store.refs.keys()]) {
      if (key.startsWith(prefix)) this.store.refs.delete(key);
    }
  }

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
    const commitOid = this.store.putCommit({
      treeOid: input.treeOid,
      parents,
      authorName: this.authorName,
      authorEmail: this.authorEmail,
      message,
      timestamp: validated.updatedAt,
    });
    if (input.expectedOldCommit !== undefined) {
      this.updateRefCasSync(ref, commitOid, input.expectedOldCommit);
    } else {
      this.store.refs.set(ref, commitOid);
    }
    return { commitOid, treeOid: input.treeOid, state: validated };
  }

  async loadUnitWip(
    unitId: string,
    expected: { readonly generation: number; readonly planHash: string },
  ): Promise<{ readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState } | undefined> {
    await this.ensureRepository();
    const ref = this.unitWipRef(unitId, expected.generation);
    const commitOid = this.store.refs.get(ref);
    if (!commitOid) return undefined;
    try {
      const commit = this.store.commits.get(commitOid);
      if (!commit) return undefined;
      const state = extractUnitWipFromMessage(commitOid, commit.message);
      if (
        state.runId !== this.runId
        || state.generation !== expected.generation
        || state.planHash !== expected.planHash
        || state.unitId !== unitId
      ) {
        return undefined;
      }
      const forkTree = await this.getCommitTree(state.forkCommit);
      if (forkTree !== state.forkTreeOid) {
        return undefined;
      }
      const integrationTip = this.store.refs.get(this.integrationRef);
      if (integrationTip && !(await this.isAncestor(state.forkCommit, integrationTip))) {
        return undefined;
      }
      return { commitOid, treeOid: commit.treeOid, state };
    } catch {
      return undefined;
    }
  }

  async clearUnitWip(unitId: string, generation: number, expectedOldCommit?: string): Promise<void> {
    await this.ensureRepository();
    const ref = this.unitWipRef(unitId, generation);
    if (expectedOldCommit !== undefined) {
      if (expectedOldCommit.length === 0) return;
      if (this.store.refs.get(ref) === expectedOldCommit) {
        this.store.refs.delete(ref);
      }
      return;
    }
    this.store.refs.delete(ref);
  }

  async clearAllUnitWipRefs(): Promise<void> {
    await this.ensureRepository();
    const prefix = `refs/aamf/runs/${this.runId}/`;
    for (const key of [...this.store.refs.keys()]) {
      if (key.startsWith(prefix) && /\/gen-\d+\/unit-wip\//.test(key)) {
        this.store.refs.delete(key);
      }
    }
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
    await this.ensureRepository();
    const safePoint = ledger.getSafePoint(safePointName);
    if (!safePoint) {
      throw new Error(`Safe point not found in ledger: ${safePointName}`);
    }
    const refCommit = this.store.refs.get(this.safePointRef(safePointName));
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

    const nextGeneration = ledger.bumpGeneration(tipCommit, reason, {
      preservedUnitCerts: safePoint.unitCerts,
    });

    const promoted = await this.promote(ledger, {
      generation: nextGeneration,
      planHash: meta.planHash,
      kind: 'rewind',
      expectedParentCommit: tipCommit,
      resultTreeOid: safePoint.treeOid,
      prerequisiteReceipts: [safePoint.commitOid],
      subject: `aamf: rewind to ${safePointName}`,
    });

    await this.clearAllAttemptRefs();
    await this.clearAllUnitWipRefs();

    const prefixes = [
      `refs/aamf/runs/${this.runId}/units/`,
      `refs/aamf/runs/${this.runId}/unit-versions/`,
      `refs/aamf/runs/${this.runId}/certs/`,
    ];
    for (const key of [...this.store.refs.keys()]) {
      if (prefixes.some((p) => key.startsWith(p))) {
        this.store.refs.delete(key);
      }
    }
    for (const cert of safePoint.unitCerts) {
      this.store.refs.set(this.unitCertRef(cert.unitId), cert.commitOid);
      this.store.refs.set(this.unitRef(cert.unitId), cert.commitOid);
      this.store.refs.set(this.unitVersionRef(cert.unitId, cert.unitVersion), cert.commitOid);
    }

    return {
      generation: nextGeneration,
      commitOid: promoted.commitOid,
      treeOid: promoted.treeOid,
      safePoint,
    };
  }

  async readReceipt(commitOid: string): Promise<PromotionReceipt> {
    await this.ensureRepository();
    const commit = this.store.commits.get(commitOid);
    if (!commit) {
      throw new ReceiptValidationError(commitOid, 'commit not found');
    }
    return extractReceiptFromMessage(commitOid, commit.message);
  }

  async listReceiptsSince(
    fromCommit: string,
    toCommit: string,
  ): Promise<Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }>> {
    if (fromCommit === toCommit) return [];
    const commits = this.revListLinear(fromCommit, toCommit);
    const out: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> = [];
    for (const commitOid of commits) {
      out.push({ commitOid, receipt: await this.readReceipt(commitOid) });
    }
    return out;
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
    const absDir = resolve(dir);
    await mkdir(absDir, { recursive: true });

    const existing = await readdir(absDir);
    await Promise.all(
      existing
        .filter((e) => e !== '.git')
        .map((e) => rm(join(absDir, e), { recursive: true, force: true })),
    );

    if (treeOid === EMPTY_TREE_OID) return;

    const entries = await this.readTreeEntries(treeOid);
    const parentDirs = new Set<string>();
    for (const relPath of entries.keys()) {
      const parent = dirname(join(absDir, relPath));
      if (parent !== absDir) parentDirs.add(parent);
    }
    await Promise.all([...parentDirs].map((d) => mkdir(d, { recursive: true })));

    await Promise.all(
      [...entries.entries()].map(async ([relPath, entry]) => {
        const fullPath = join(absDir, relPath);
        const buf = this.store.blobs.get(entry.oid);
        if (!buf) {
          throw new Error(`Unknown blob OID: ${entry.oid}`);
        }
        if (entry.mode === '120000') {
          await symlink(buf.toString('utf-8'), fullPath);
        } else {
          await writeFile(fullPath, buf);
          if (entry.mode === '100755') {
            await chmod(fullPath, 0o755);
          }
        }
      }),
    );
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
    const filter = paths && paths.length > 0 ? new Set(paths) : undefined;
    const chunks: string[] = [];
    for (const d of diffs) {
      if (filter && !filter.has(d.path) && ![...filter].some((p) => d.path.startsWith(`${p}/`))) {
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

  private updateRefCasSync(ref: string, newOid: string, expectedOldOid: string): void {
    const actual = this.store.refs.get(ref);
    const matches = expectedOldOid === ''
      ? actual === undefined
      : actual === expectedOldOid;
    if (!matches) {
      throw new CasConflictError(ref, expectedOldOid, actual);
    }
    this.store.refs.set(ref, newOid);
  }

  private revListLinear(fromCommit: string, toCommit: string): string[] {
    const chain: string[] = [];
    let cur: string | undefined = toCommit;
    const seen = new Set<string>();
    while (cur && cur !== fromCommit && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      const c = this.store.commits.get(cur);
      cur = c?.parents[0];
    }
    chain.reverse();
    return chain;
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
  private readonly promoteLocks = new Map<string, Promise<void>>();

  constructor(options: WorktreePoolOptions, store: FakeGitStore) {
    this.gitDir = resolve(options.gitDir);
    this.stateDir = resolve(options.stateDir);
    this.runId = options.runId;
    this.runWorktreesDir = join(this.stateDir, 'worktrees', this.runId);
    this.cacheSeedsDir = join(this.stateDir, 'cache-seeds');
    this.store = store;
  }

  async acquire(baseCommit: string, options?: AcquireWorktreeOptions): Promise<WorktreeLease> {
    const leaseId = options?.leaseId ?? `lease-${randomUUID().slice(0, 12)}`;
    if (!/^[A-Za-z0-9._-]+$/.test(leaseId)) {
      throw new Error(`Invalid worktree leaseId: ${leaseId}`);
    }
    const commit = this.store.commits.get(baseCommit);
    if (!commit) {
      throw new Error(`Unknown commit for worktree acquire: ${baseCommit}`);
    }

    await mkdir(this.runWorktreesDir, { recursive: true, mode: 0o700 });
    const leaseRoot = join(this.runWorktreesDir, leaseId);
    const checkoutPath = join(leaseRoot, `wt-${leaseId}`);
    await mkdir(checkoutPath, { recursive: true, mode: 0o700 });
    this.activeLeases.add(leaseId);

    try {
      // Materialize commit tree into checkoutPath
      await writeFile(join(checkoutPath, '.git'), `gitdir: ${join(this.gitDir, 'worktrees', leaseId)}\n`, 'utf-8');
      const entries = this.store.trees.get(commit.treeOid);
      if (entries && entries.size > 0) {
        const parentDirs = new Set<string>();
        for (const relPath of entries.keys()) {
          const parent = dirname(join(checkoutPath, relPath));
          if (parent !== checkoutPath) parentDirs.add(parent);
        }
        await Promise.all([...parentDirs].map((d) => mkdir(d, { recursive: true })));
        await Promise.all(
          [...entries.entries()].map(async ([relPath, entry]) => {
            const fullPath = join(checkoutPath, relPath);
            const buf = this.store.blobs.get(entry.oid);
            if (!buf) throw new Error(`Unknown blob OID: ${entry.oid}`);
            if (entry.mode === '120000') {
              await symlink(buf.toString('utf-8'), fullPath);
            } else {
              await writeFile(fullPath, buf);
              if (entry.mode === '100755') {
                await chmod(fullPath, 0o755);
              }
            }
          }),
        );
      }

      const env: Record<string, string> = {};
      let cacheDir: string | undefined;
      if (options?.cacheSeed) {
        cacheDir = join(leaseRoot, 'cache', options.cacheSeed.seedSubdir);
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        if (options.cacheKey) {
          const seedKey = `${options.cacheSeed.seedSubdir}:${options.cacheKey}`;
          const seedDir = this.store.cacheSeeds.get(seedKey);
          if (seedDir) {
            await cp(seedDir, cacheDir, { recursive: true, force: true }).catch(() => undefined);
            for (const strip of options.cacheSeed.stripPaths ?? []) {
              await rm(join(cacheDir, strip), { recursive: true, force: true }).catch(() => undefined);
            }
          }
        }
        env[options.cacheSeed.envVar] = cacheDir;
      }

      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        try {
          await rm(leaseRoot, { recursive: true, force: true }).catch(() => undefined);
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
      await rm(leaseRoot, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  async promoteSeed(
    sourceCacheDir: string,
    cacheKey: string,
    cacheSeed: WorkspaceCacheSeedSpec,
  ): Promise<boolean> {
    const seedKey = `${cacheSeed.seedSubdir}:${cacheKey}`;
    const prev = this.promoteLocks.get(seedKey) ?? Promise.resolve();
    let releaseLock!: () => void;
    const next = new Promise<void>((resolveLock) => {
      releaseLock = resolveLock;
    });
    const chained = prev.then(() => next);
    this.promoteLocks.set(seedKey, chained);
    await prev;
    try {
      const dest = join(this.cacheSeedsDir, cacheSeed.seedSubdir, cacheKey);
      const parent = dirname(dest);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const staging = join(parent, `${cacheKey}.staging-${randomUUID().slice(0, 8)}`);
      await cp(sourceCacheDir, staging, { recursive: true, force: true });
      for (const strip of cacheSeed.stripPaths ?? []) {
        await rm(join(staging, strip), { recursive: true, force: true }).catch(() => undefined);
      }
      await rm(dest, { recursive: true, force: true }).catch(() => undefined);
      await rename(staging, dest);
      this.store.cacheSeeds.set(seedKey, dest);
      return true;
    } finally {
      releaseLock();
      if (this.promoteLocks.get(seedKey) === chained) {
        this.promoteLocks.delete(seedKey);
      }
    }
  }

  async cleanupOrphans(): Promise<number> {
    let removed = 0;
    const entries = await readdir(this.runWorktreesDir).catch(() => []);
    for (const leaseId of entries) {
      if (this.activeLeases.has(leaseId)) continue;
      await rm(join(this.runWorktreesDir, leaseId), { recursive: true, force: true }).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }
}

export interface FakeWorkspaceHarness {
  readonly store: FakeGitStore;
  readonly createGitRepo: (options: GitWorkspaceRepoOptions) => FakeGitWorkspaceRepo;
  readonly createWorktreePool: (options: WorktreePoolOptions) => FakeWorktreePool;
  readonly runtimeOptions: {
    readonly createGitRepo: (options: GitWorkspaceRepoOptions) => WorkspaceGitRepo;
    readonly createWorktreePool: (options: WorktreePoolOptions) => WorkspaceWorktreePool;
  };
}

export function createFakeWorkspace(store = new FakeGitStore()): FakeWorkspaceHarness {
  const createGitRepo = (options: GitWorkspaceRepoOptions): FakeGitWorkspaceRepo =>
    new FakeGitWorkspaceRepo(options, store);
  const createWorktreePool = (options: WorktreePoolOptions): FakeWorktreePool =>
    new FakeWorktreePool(options, store);
  return {
    store,
    createGitRepo,
    createWorktreePool,
    runtimeOptions: { createGitRepo, createWorktreePool },
  };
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
 * (and its resolved `.git` directory), so `run()` -> `resume()` -> `retry()` ->
 * `inspect()` and post-run repo queries seamlessly observe the same state.
 */
export function createKeyedFakeWorkspace(): KeyedFakeWorkspace {
  const byTargetRoot = new Map<string, FakeGitStore>();
  const byGitDir = new Map<string, FakeGitStore>();

  const storeForTarget = (targetRoot: string): FakeGitStore => {
    const key = resolve(targetRoot);
    let store = byTargetRoot.get(key);
    if (!store) {
      store = new FakeGitStore();
      byTargetRoot.set(key, store);
    }
    byGitDir.set(join(key, '.git'), store);
    return store;
  };

  const createGitRepo = (options: GitWorkspaceRepoOptions): FakeGitWorkspaceRepo => {
    const store = storeForTarget(options.targetRoot);
    const repo = new FakeGitWorkspaceRepo(options, store);
    const origEnsure = repo.ensureRepository.bind(repo);
    repo.ensureRepository = async (): Promise<string> => {
      const resolved = await origEnsure();
      byGitDir.set(resolved, store);
      return resolved;
    };
    return repo;
  };

  const createWorktreePool = (options: WorktreePoolOptions): FakeWorktreePool => {
    const absGitDir = resolve(options.gitDir);
    const store =
      byGitDir.get(absGitDir)
      ?? byTargetRoot.get(dirname(absGitDir))
      ?? storeForTarget(dirname(absGitDir));
    return new FakeWorktreePool(options, store);
  };

  return {
    createGitRepo,
    createWorktreePool,
    runtimeOptions: { createGitRepo, createWorktreePool },
    clear(): void {
      byTargetRoot.clear();
      byGitDir.clear();
    },
  };
}
