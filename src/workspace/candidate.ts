import { posix } from 'node:path';
import type { LanguagePackMetadata } from '../languages/types.js';
import type { ExcludeMatcher, TreeDiffEntry, TreeEntry, WorkspaceGitRepo } from './git-repo.js';
import { isManifestPath, snapshotWithManifestAwareLockfiles } from './manifests.js';
import { isPathInsidePrefix, normalizeGitPath } from './paths.js';
import type { SnapshotLockfileOptions } from './lockfiles.js';

export type CandidateGit = Pick<WorkspaceGitRepo,
  'writeTreeFromDir' | 'readTreeEntries' | 'readBlob' | 'readBlobBytes' | 'materializeTreeToDir' | 'diffTrees' | 'diffTreesPatch' | 'buildTreeFromEntries'>;

export type CandidateView = 'pure' | 'wired';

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
  readonly manifestPack?: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions'>;
}

export interface CandidateVerificationView {
  readonly treeOid: string;
  readonly applied: boolean;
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
  private pure?: string;
  private wired?: string;
  private readonly entryIndexes = new Map<string, Promise<ReadonlyMap<string, TreeEntry>>>();

  constructor(
    private readonly git: CandidateGit,
    readonly worktreePath: string,
    private readonly excludeMatcher?: ExcludeMatcher,
    pureTreeOid?: string,
  ) {
    this.pure = pureTreeOid;
  }

  get pureTreeOid(): string {
    if (!this.pure) throw new Error(`No pure candidate snapshot for ${this.worktreePath}`);
    return this.pure;
  }

  get wiredTreeOid(): string {
    return this.wired ?? this.pureTreeOid;
  }

  async snapshot(options: CandidateSnapshotOptions = {}): Promise<string> {
    const baseTreeOid = options.baseTreeOid ?? this.pure;
    const treeOid = options.lockfiles && baseTreeOid
      ? (await snapshotWithManifestAwareLockfiles({
          gitRepo: this.git, excludeMatcher: this.excludeMatcher,
          languagePack: options.manifestPack ?? { manifestNames: [], manifestExtensions: [] },
        }, baseTreeOid, this.worktreePath, options.lockfiles)).treeOid
      : await this.git.writeTreeFromDir(this.worktreePath, this.excludeMatcher);
    this.pure = treeOid;
    this.wired = undefined;
    this.pruneEntryIndexes();
    return treeOid;
  }

  /** Skip materialization only if the checkout still matches the pure snapshot. */
  async snapshotVerificationView(apply: () => unknown, options?: { readonly worktreeIsPure?: boolean }): Promise<CandidateVerificationView> {
    if (!options?.worktreeIsPure) await this.restore('pure');
    let applied: unknown;
    let treeOid: string;
    try {
      applied = await apply();
      treeOid = await this.git.writeTreeFromDir(this.worktreePath, this.excludeMatcher);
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
    return { treeOid, applied: didApply };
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

  async readManifests(pack: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions'>, view: CandidateView = 'pure'): Promise<CandidateFile[]> {
    const paths = [...(await this.entryIndex(view === 'pure' ? this.pureTreeOid : this.wiredTreeOid)).keys()].filter((p) => isManifestPath(p, pack));
    return this.readFiles(paths, view, { followSymlinks: true });
  }

  async diff(baseTreeOid: string, view: CandidateView = 'pure'): Promise<TreeDiffEntry[]> {
    return this.git.diffTrees(baseTreeOid, view === 'pure' ? this.pureTreeOid : this.wiredTreeOid);
  }

  async diffPatch(baseTreeOid: string, paths?: readonly string[], maxChars?: number): Promise<string> {
    return this.git.diffTreesPatch(baseTreeOid, this.pureTreeOid, paths, maxChars);
  }

  async overlayOnto(fromBaseTree: string, ontoBaseTree: string, allowedPaths: readonly string[]): Promise<string> {
    const diffs = (await this.diff(fromBaseTree)).filter((d) => allowedPaths.some((p) => isPathInsidePrefix(d.path, p)));
    if (diffs.length === 0) return ontoBaseTree;
    const base = new Map(await this.git.readTreeEntries(ontoBaseTree));
    const entries = await this.entries();
    for (const diff of diffs) {
      if (diff.status === 'D') base.delete(diff.path);
      else base.set(diff.path, entries.get(diff.path) ?? { mode: diff.newMode, oid: diff.newOid });
    }
    return this.git.buildTreeFromEntries(base);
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
