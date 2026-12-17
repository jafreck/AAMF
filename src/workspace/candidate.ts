import { posix } from 'node:path';
import type { LanguagePackMetadata } from '../languages/types.js';
import type { ExcludeMatcher, TreeDiffEntry, WorkspaceGitRepo } from './git-repo.js';
import { isManifestPath, snapshotWithManifestAwareLockfiles } from './manifests.js';
import { isPathInsidePrefix, normalizeRepoRelativePath } from './paths.js';
import type { SnapshotLockfileOptions } from './lockfiles.js';

export type CandidateGit = Pick<WorkspaceGitRepo,
  'writeTreeFromDir' | 'readTreeEntries' | 'readBlob' | 'materializeTreeToDir' | 'diffTrees' | 'diffTreesPatch' | 'buildTreeFromEntries'>;

export type CandidateView = 'pure' | 'wired';

export interface CandidateReadOptions {
  readonly optional?: boolean;
  readonly skipBinary?: boolean;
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

function isBinary(content: string): boolean {
  return content.includes('\0') || content.includes('\uFFFD');
}

/** A worktree paired with immutable pure and explicitly temporary verification Git trees. */
export class CandidateWorkspace {
  private pure?: string;
  private wired?: string;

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
    return treeOid;
  }

  async snapshotVerificationView(apply: () => unknown): Promise<CandidateVerificationView> {
    await this.restore('pure');
    let applied: unknown;
    let treeOid: string;
    try {
      applied = await apply();
      treeOid = await this.git.writeTreeFromDir(this.worktreePath, this.excludeMatcher);
    } catch (error) {
      this.wired = undefined;
      try {
        await this.restore('pure');
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], `Candidate verification failed and could not restore pure tree ${this.pureTreeOid}: ${error instanceof Error ? error.message : String(error)}; ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`, { cause: error });
      }
      throw error;
    }
    this.wired = treeOid;
    const didApply = typeof applied === 'boolean' ? applied
      : typeof applied === 'object' && applied !== null && 'applied' in applied && typeof applied.applied === 'boolean'
        ? applied.applied : treeOid !== this.pureTreeOid;
    return { treeOid, applied: didApply };
  }

  async entries(view: CandidateView = 'pure'): Promise<ReadonlyMap<string, { readonly mode: string; readonly oid: string }>> {
    return this.git.readTreeEntries(view === 'pure' ? this.pureTreeOid : this.wiredTreeOid);
  }

  async read(path: string, view?: CandidateView, options?: { readonly optional?: false; readonly skipBinary?: false }): Promise<string>;
  async read(path: string, view: CandidateView, options: CandidateReadOptions): Promise<string | undefined>;
  async read(path: string, view: CandidateView = 'pure', options: CandidateReadOptions = {}): Promise<string | undefined> {
    const normalized = normalizeRepoRelativePath(path);
    if (!normalized) throw new Error(`Invalid candidate path: ${path}`);
    const treeOid = view === 'pure' ? this.pureTreeOid : this.wiredTreeOid;
    const entry = (await this.entries(view)).get(normalized);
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
    let content: string;
    try {
      content = await this.git.readBlob(entry.oid);
    } catch (error) {
      throw new Error(`Cannot read required candidate file ${normalized} in ${view} tree ${treeOid}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (isBinary(content)) {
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
    const paths = [...(await this.entries(view)).keys()].filter((p) => isManifestPath(p, pack));
    return this.readFiles(paths, view);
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
    const normalized = normalizeRepoRelativePath(path);
    if (!normalized) throw new Error(`Invalid candidate unit file path: ${path}`);
    return this.read(posix.join(unitTargetPath, normalized), view, { optional: true });
  }
}
