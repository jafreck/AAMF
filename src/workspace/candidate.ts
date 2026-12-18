import { posix } from 'node:path';
import type { GateFinding, GateResult } from '../spec/contracts.js';
import { asCommitOid, asTreeOid, type CommitOid, type TreeOid } from '../spec/ids.js';
import type { ExcludeMatcher, TreeDiffEntry, TreeEntry, WorkspaceGitRepo } from './git-repo.js';
import { isManifestPath, snapshotWithManifestAwareLockfiles, type ManifestPack } from './manifests.js';
import { isPathInsidePrefix, normalizeGitPath, overlayScopedDelta } from './paths.js';
import type { SnapshotLockfileOptions } from './lockfiles.js';

export type CandidateGit = Pick<WorkspaceGitRepo,
  'writeTreeFromDir' | 'readTreeEntries' | 'readBlob' | 'readBlobBytes' | 'materializeTreeToDir' |
  'buildTreeFromEntries' | 'diffTrees' | 'diffTreesPatch'>;

export type CandidateView = 'pure' | 'wired';

export interface AuthoredCandidate {
  readonly kind: 'authored';
  readonly pureTreeOid: TreeOid;
  readonly baseTreeOid?: TreeOid;
}

export function authoredCandidate(pureTreeOid: TreeOid, baseTreeOid?: TreeOid): AuthoredCandidate {
  return {
    kind: 'authored',
    pureTreeOid: asTreeOid(pureTreeOid),
    ...(baseTreeOid !== undefined ? { baseTreeOid: asTreeOid(baseTreeOid) } : {}),
  };
}

export interface CertifyCandidateOptions {
  readonly verificationTreeOid?: TreeOid;
  readonly verifiedAt?: string;
  readonly allowProvisionalAuditDebt?: boolean;
}

export function isSemanticAuditGate(gate: GateResult): boolean {
  return gate.evidence?.['gateKind'] === 'semantic-audit';
}

export interface WiredCandidate {
  readonly kind: 'wired';
  readonly pureTreeOid: TreeOid;
  readonly wiredTreeOid: TreeOid;
}

declare const VerifiedCandidateSeal: unique symbol;
const verifiedCandidates = new WeakSet<VerifiedCandidate>();

export interface VerifiedCandidate {
  readonly [VerifiedCandidateSeal]: 'verified';
  readonly kind: 'verified';
  readonly pureTreeOid: TreeOid;
  readonly verificationTreeOid: TreeOid;
  readonly gates: readonly GateResult[];
  readonly verifiedAt: string;
}

export interface PublishedCandidate {
  readonly kind: 'published';
  readonly pureTreeOid: TreeOid;
  readonly commitOid: CommitOid;
}

export type Candidate =
  | AuthoredCandidate
  | WiredCandidate
  | VerifiedCandidate
  | PublishedCandidate;

/**
 * Runtime guard proving `value` is a `VerifiedCandidate` constructed through
 * the verification certification boundary.
 */
export function isVerifiedCandidate(value: unknown): value is VerifiedCandidate {
  return typeof value === 'object' && value !== null && verifiedCandidates.has(value as VerifiedCandidate);
}

export function assertVerifiedCandidate(value: unknown): asserts value is VerifiedCandidate {
  if (!isVerifiedCandidate(value)) {
    const kind = typeof value === 'object' && value !== null && 'kind' in value
      ? String((value as { kind?: unknown }).kind)
      : typeof value;
    throw new Error(`Cannot publish non-verified candidate (kind: ${kind}); only VerifiedCandidate from certifyCandidate() is promotable`);
  }
}

/**
 * Verification boundary producing a `VerifiedCandidate`.
 *
 * Enforces that:
 * - the subject is an `AuthoredCandidate` (never a `WiredCandidate`),
 * - at least one gate ran and every gate passed (or, when
 *   `allowProvisionalAuditDebt` is enabled for provisional units, at least one
 *   deterministic non-`semantic-audit` gate ran and all deterministic gates
 *   passed, permitting failed `semantic-audit` gates tracked as open audit debt),
 * - every gate attested `authored.pureTreeOid` (never certifying a temporary
 *   wired verification tree as the promotable `pureTreeOid`).
 */
export function certifyCandidate(
  authored: AuthoredCandidate,
  gates: readonly GateResult[],
  verificationTreeOidOrOptions?: TreeOid | CertifyCandidateOptions,
  verifiedAtArg?: string,
): VerifiedCandidate {
  if (!authored || authored.kind !== 'authored' || 'wiredTreeOid' in authored) {
    throw new Error('certifyCandidate requires an AuthoredCandidate; a WiredCandidate cannot be certified as promotable');
  }
  const options: CertifyCandidateOptions =
    typeof verificationTreeOidOrOptions === 'object' && verificationTreeOidOrOptions !== null
      ? verificationTreeOidOrOptions
      : {
          ...(verificationTreeOidOrOptions !== undefined ? { verificationTreeOid: verificationTreeOidOrOptions } : {}),
          ...(verifiedAtArg !== undefined ? { verifiedAt: verifiedAtArg } : {}),
        };
  const allowProvisionalAuditDebt = options.allowProvisionalAuditDebt === true;
  const verifiedAt = options.verifiedAt ?? new Date().toISOString();
  const pureTreeOid = asTreeOid(authored.pureTreeOid);
  const resolvedVerificationTreeOid = options.verificationTreeOid !== undefined
    ? asTreeOid(options.verificationTreeOid)
    : pureTreeOid;
  if (gates.length === 0) {
    throw new Error(`Cannot certify candidate ${pureTreeOid}: at least one passing gate is required`);
  }
  if (allowProvisionalAuditDebt) {
    const deterministicGates = gates.filter((g) => !isSemanticAuditGate(g));
    if (deterministicGates.length === 0) {
      throw new Error(
        `Cannot certify provisional candidate ${pureTreeOid}: at least one passing deterministic gate is required`,
      );
    }
    const failedDeterministic = deterministicGates.filter((g) => !g.passed);
    if (failedDeterministic.length > 0) {
      throw new Error(
        `Cannot certify candidate ${pureTreeOid}: failing deterministic gate(s): ${failedDeterministic.map((g) => g.gateName).join(', ')}`,
      );
    }
  } else {
    const failed = gates.filter((g) => !g.passed);
    if (failed.length > 0) {
      throw new Error(
        `Cannot certify candidate ${pureTreeOid}: failing gate(s): ${failed.map((g) => g.gateName).join(', ')}`,
      );
    }
  }
  for (const gate of gates) {
    if (gate.evidence?.['verificationTreeOid'] === pureTreeOid) {
      throw new Error(
        `Cannot certify wired tree ${pureTreeOid} as pureTreeOid (gate "${gate.gateName}" marked it as verificationTreeOid)`,
      );
    }
    if (gate.treeOid !== pureTreeOid) {
      throw new Error(
        `Cannot certify candidate ${pureTreeOid}: gate "${gate.gateName}" attested tree ${gate.treeOid}`,
      );
    }
  }
  const verified = Object.freeze({
    kind: 'verified' as const,
    pureTreeOid,
    verificationTreeOid: resolvedVerificationTreeOid,
    gates: Object.freeze([...gates]),
    verifiedAt,
  }) as VerifiedCandidate;
  verifiedCandidates.add(verified);
  return verified;
}

/**
 * Publication boundary transitioning a `VerifiedCandidate` into a
 * `PublishedCandidate` once its `pureTreeOid` has been promoted to `commitOid`.
 */
export function publishCandidate(
  verified: VerifiedCandidate,
  commitOid: CommitOid,
  publishedTreeOid?: TreeOid,
): PublishedCandidate {
  assertVerifiedCandidate(verified);
  return Object.freeze({
    kind: 'published' as const,
    pureTreeOid: publishedTreeOid !== undefined ? asTreeOid(publishedTreeOid) : verified.pureTreeOid,
    commitOid: asCommitOid(commitOid),
  });
}

export interface CandidateReadOptions {
  readonly optional?: boolean;
  readonly skipBinary?: boolean;
  readonly followSymlinks?: boolean;
}

export interface CandidateFile {
  readonly path: string;
  readonly content: string;
}

export interface CandidateSnapshotOptions {
  readonly baseTreeOid?: string;
  readonly lockfiles?: SnapshotLockfileOptions;
  readonly manifestPack?: ManifestPack;
}

export interface CandidateVerificationView {
  readonly treeOid: TreeOid;
  readonly applied: boolean;
  readonly wired: WiredCandidate;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return utf8Decoder.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError && 'code' in error && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return undefined;
    throw error;
  }
}

/** A worktree paired with immutable pure and explicitly temporary verification Git trees. */
export class CandidateWorkspace {
  private pure?: TreeOid;
  private base?: TreeOid;
  private wired?: TreeOid;
  private readonly entryIndexes = new Map<string, Promise<ReadonlyMap<string, TreeEntry>>>();

  constructor(
    private readonly git: CandidateGit,
    readonly worktreePath: string,
    private readonly excludeMatcher?: ExcludeMatcher,
    pureTreeOid?: string,
  ) {
    this.pure = pureTreeOid !== undefined ? asTreeOid(pureTreeOid) : undefined;
  }

  get pureTreeOid(): TreeOid {
    if (!this.pure) throw new Error(`No pure candidate snapshot for ${this.worktreePath}`);
    return this.pure;
  }

  get wiredTreeOid(): TreeOid {
    return this.wired ?? this.pureTreeOid;
  }

  authoredCandidate(): AuthoredCandidate {
    return {
      kind: 'authored',
      pureTreeOid: this.pureTreeOid,
      ...(this.base !== undefined ? { baseTreeOid: this.base } : {}),
    };
  }

  certify(
    gates: readonly GateResult[],
    options?: CertifyCandidateOptions,
  ): VerifiedCandidate {
    const authored = this.authoredCandidate();
    const verificationTreeOid = options?.verificationTreeOid ?? this.wired ?? authored.pureTreeOid;
    return certifyCandidate(authored, gates, {
      verificationTreeOid,
      ...(options?.verifiedAt !== undefined ? { verifiedAt: options.verifiedAt } : {}),
      ...(options?.allowProvisionalAuditDebt !== undefined
        ? { allowProvisionalAuditDebt: options.allowProvisionalAuditDebt }
        : {}),
    });
  }

  private async capture({ baseTreeOid, lockfiles, manifestPack }: CandidateSnapshotOptions): Promise<TreeOid> {
    const rawTreeOid = lockfiles && baseTreeOid
      ? (await snapshotWithManifestAwareLockfiles({
          gitRepo: this.git, excludeMatcher: this.excludeMatcher,
          languagePack: manifestPack ?? { manifestNames: [], manifestExtensions: [] },
        }, baseTreeOid, this.worktreePath, lockfiles)).treeOid
      : await this.git.writeTreeFromDir(this.worktreePath, this.excludeMatcher);
    return asTreeOid(rawTreeOid);
  }

  async snapshot(options: CandidateSnapshotOptions = {}): Promise<TreeOid> {
    const baseTreeOid = options.baseTreeOid ?? this.pure;
    const treeOid = await this.capture({ ...options, baseTreeOid });
    this.pure = treeOid;
    this.base = baseTreeOid !== undefined ? asTreeOid(baseTreeOid) : undefined;
    this.wired = undefined;
    this.pruneEntryIndexes();
    return treeOid;
  }

  /** Check the complete observed edit, including deletions and mode changes, before any scoped overlay. */
  async snapshotScoped(
    unitId: string, base: string | CandidateWorkspace, allowedPaths: readonly string[], manifestPack: ManifestPack,
    findings?: readonly GateFinding[],
  ) {
    const baseTreeOid = typeof base === 'string' ? base : base.wiredTreeOid;
    const pureBase = typeof base === 'string' ? base : base.pureTreeOid;
    const observed = await this.capture({
      baseTreeOid, manifestPack, lockfiles: { ownedPaths: allowedPaths, expectedPaths: allowedPaths, findings },
    });
    const diffs = await this.git.diffTrees(baseTreeOid, observed);
    const symlinks = diffs.filter(d => d.newMode === '120000' || d.oldMode === '120000');
    const outside = diffs.filter(d => !allowedPaths.some(path => isPathInsidePrefix(d.path, path)));
    let violation = symlinks.length
      ? `Symlinks are prohibited in unit "${unitId}": ${symlinks.map(d => d.path).join(', ')}`
      : outside.length
        ? `Task edited files outside allowed paths (${allowedPaths.join(', ')}): ${outside.map(d => d.path).join(', ')}`
        : undefined;

    // A resolver edits a wired checkout. Reject changes to the overlay itself,
    // even inside the unit, and project only the observed edit onto the pure base.
    const wired = baseTreeOid !== pureBase;
    if (wired) {
      const temporary = new Set((await this.git.diffTrees(pureBase, baseTreeOid)).map(d => d.path));
      const edited = diffs.filter(d => temporary.has(d.path)).map(d => d.path);
      if (edited.length) violation ??= `Resolver edited temporary verification wiring in unit "${unitId}": ${edited.join(', ')}`;
    }
    this.pure = violation ? asTreeOid(pureBase) : wired
      ? asTreeOid(await overlayScopedDelta(this.git, baseTreeOid, observed, pureBase, allowedPaths))
      : observed;
    this.base = asTreeOid(pureBase);
    this.wired = wired ? observed : undefined;
    this.pruneEntryIndexes();
    return { treeOid: this.pureTreeOid, diffs, violation };
  }

  /** Skip materialization only if the checkout still matches the pure snapshot. */
  async snapshotVerificationView(apply: () => unknown, options?: { readonly worktreeIsPure?: boolean }): Promise<CandidateVerificationView> {
    if (!options?.worktreeIsPure) await this.restore('pure');
    let applied: unknown;
    let treeOid: TreeOid;
    try {
      applied = await apply();
      treeOid = asTreeOid(await this.git.writeTreeFromDir(this.worktreePath, this.excludeMatcher));
    } catch (error) {
      this.wired = undefined;
      this.pruneEntryIndexes();
      try {
        await this.restore('pure');
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], `Candidate verification failed and could not restore pure tree ${this.pureTreeOid}: ${error instanceof Error ? error.message : String(error)}; ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`, { cause: error });
      }
      throw error;
    }
    this.wired = treeOid;
    this.pruneEntryIndexes();
    const didApply = typeof applied === 'boolean' ? applied
      : typeof applied === 'object' && applied !== null && 'applied' in applied && typeof applied.applied === 'boolean'
        ? applied.applied : treeOid !== this.pureTreeOid;
    const wired: WiredCandidate = {
      kind: 'wired',
      pureTreeOid: this.pureTreeOid,
      wiredTreeOid: treeOid,
    };
    return { treeOid, applied: didApply, wired };
  }

  private pruneEntryIndexes(): void {
    for (const oid of this.entryIndexes.keys()) {
      if (oid !== this.pure && oid !== this.wired) this.entryIndexes.delete(oid);
    }
  }

  private entryIndex(treeOid: string): Promise<ReadonlyMap<string, TreeEntry>> {
    const cached = this.entryIndexes.get(treeOid);
    if (cached) return cached;
    const pending = this.git.readTreeEntries(treeOid).catch((error: unknown) => {
      if (this.entryIndexes.get(treeOid) === pending) this.entryIndexes.delete(treeOid);
      throw error;
    });
    this.entryIndexes.set(treeOid, pending);
    return pending;
  }

  async entries(view: CandidateView = 'pure'): Promise<ReadonlyMap<string, TreeEntry>> {
    return new Map(await this.entryIndex(view === 'pure' ? this.pureTreeOid : this.wiredTreeOid));
  }

  private async resolveSymlinks(entries: ReadonlyMap<string, TreeEntry>, path: string, treeOid: string): Promise<TreeEntry | undefined> {
    const resolved: string[] = [];
    const pending = path.split('/');
    let remainingLinks = 40;
    while (pending.length > 0) {
      const segment = pending.shift()!;
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        if (resolved.pop() === undefined) throw new Error(`Candidate symlink ${path} escapes tree ${treeOid}`);
        continue;
      }
      const current = [...resolved, segment].join('/');
      const entry = entries.get(current);
      if (entry?.mode === '120000') {
        if (remainingLinks-- === 0) throw new Error(`Too many candidate symlinks resolving ${path} in tree ${treeOid}`);
        const target = decodeText(await this.git.readBlobBytes(entry.oid));
        if (!target || posix.isAbsolute(target)) {
          throw new Error(`Invalid candidate symlink target for ${current} in tree ${treeOid}`);
        }
        pending.unshift(...target.split('/'));
      } else {
        if (pending.length > 0 && (entry || !this.hasDirectory(entries, current))) return undefined;
        resolved.push(segment);
      }
    }
    return entries.get(resolved.join('/'));
  }

  private hasDirectory(entries: ReadonlyMap<string, TreeEntry>, path: string): boolean {
    const prefix = `${path}/`;
    for (const entry of entries.keys()) {
      if (entry.startsWith(prefix)) return true;
    }
    return false;
  }

  async read(path: string, view?: CandidateView, options?: { readonly optional?: false; readonly skipBinary?: false; readonly followSymlinks?: boolean }): Promise<string>;
  async read(path: string, view: CandidateView, options: CandidateReadOptions): Promise<string | undefined>;
  async read(path: string, view: CandidateView = 'pure', options: CandidateReadOptions = {}): Promise<string | undefined> {
    const normalized = normalizeGitPath(path);
    if (!normalized || normalized === '.') throw new Error(`Invalid candidate path: ${path}`);
    const treeOid = view === 'pure' ? this.pureTreeOid : this.wiredTreeOid;
    const entries = await this.entryIndex(treeOid);
    const direct = entries.get(normalized);
    const entry = options.followSymlinks && (!direct || direct.mode === '120000')
      ? await this.resolveSymlinks(entries, normalized, treeOid)
      : direct;
    if (!entry) {
      if (options.optional) return undefined;
      throw new Error(`Missing required candidate file ${normalized} in ${view} tree ${treeOid}`);
    }
    if (entry.mode === '160000') {
      if (options.skipBinary) return undefined;
      throw new Error(`Cannot read candidate gitlink ${normalized} in ${view} tree ${treeOid}`);
    }
    if (entry.mode === '120000') {
      if (options.skipBinary) return undefined;
      throw new Error(`Cannot read candidate symlink ${normalized} in ${view} tree ${treeOid}`);
    }
    let bytes: Uint8Array;
    try {
      bytes = await this.git.readBlobBytes(entry.oid);
    } catch (error) {
      throw new Error(`Cannot read required candidate file ${normalized} in ${view} tree ${treeOid}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const content = decodeText(bytes);
    if (content === undefined) {
      if (options.skipBinary) return undefined;
      throw new Error(`Cannot read binary candidate file ${normalized} in ${view} tree ${treeOid}`);
    }
    return content;
  }

  async readFiles(paths: readonly string[], view: CandidateView = 'pure', options: CandidateReadOptions = {}): Promise<CandidateFile[]> {
    const files: CandidateFile[] = [];
    for (const path of paths) {
      const content = await this.read(path, view, options);
      if (content !== undefined) files.push({ path, content });
    }
    return files;
  }

  async readManifests(pack: ManifestPack, view: CandidateView = 'pure'): Promise<CandidateFile[]> {
    const paths = [...(await this.entryIndex(view === 'pure' ? this.pureTreeOid : this.wiredTreeOid)).keys()].filter((p) => isManifestPath(p, pack));
    return this.readFiles(paths, view, { followSymlinks: true });
  }

  async diff(baseTreeOid: string, view: CandidateView = 'pure'): Promise<TreeDiffEntry[]> {
    return this.git.diffTrees(baseTreeOid, view === 'pure' ? this.pureTreeOid : this.wiredTreeOid);
  }

  async diffPatch(baseTreeOid: string, paths?: readonly string[], maxChars?: number): Promise<string> {
    return this.git.diffTreesPatch(baseTreeOid, this.pureTreeOid, paths, maxChars);
  }

  async restore(view: CandidateView = 'pure'): Promise<void> {
    await this.git.materializeTreeToDir(view === 'pure' ? this.pureTreeOid : this.wiredTreeOid, this.worktreePath);
  }

  async readUnitFile(unitTargetPath: string, path: string, view: CandidateView = 'pure'): Promise<string | undefined> {
    const normalized = normalizeGitPath(path);
    if (!normalized || normalized === '.') throw new Error(`Invalid candidate unit file path: ${path}`);
    return this.read(posix.join(unitTargetPath, normalized), view, { optional: true, followSymlinks: true });
  }
}
