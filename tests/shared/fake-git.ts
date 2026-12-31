import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { path, type Revision } from '../../src/contracts.ts';
import type {
  CommitRecord,
  CommitTrailers,
  DiffStatEntry,
  Git,
  MergeOutcome,
  ReplayConflictContext,
  ReplayOutcome,
} from '../../src/workspace/index.ts';

interface StoredCommit {
  readonly commit: string;
  readonly tree: string;
  readonly parent: string | null;
  readonly message: string;
  readonly trailers: CommitTrailers;
  readonly files: Map<string, string>;
}

function hashOf(value: string): string {
  return createHash('sha1').update(value).digest('hex');
}

function treeHash(files: ReadonlyMap<string, string>): string {
  const entries = [...files.entries()].sort(([a], [b]) => a.localeCompare(b));
  return hashOf(JSON.stringify(entries));
}

async function readTreeFromDir(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  async function walk(dir: string) {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (!dir && entry.name === '.git') continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Refusing to commit symlink: ${rel}`);
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile()) result.set(rel, await readFile(join(root, rel), 'utf8'));
    }
  }
  await walk('');
  return result;
}

export class FakeGit implements Git {
  readonly format = 'sha1' as const;
  readonly runPrefix: string;
  private readonly commits = new Map<string, StoredCommit>();
  private readonly refs = new Map<string, Revision>();
  private seq = 0;

  constructor(runId = 'test-run', initialFiles: Record<string, string> = {}) {
    this.runPrefix = `refs/raa/${runId}`;
    this.createCommit(new Map(Object.entries(initialFiles)), null, 'initial', { runId, kind: 'init' });
  }

  private createCommit(
    files: Map<string, string>,
    parent: string | null,
    message: string,
    trailers: CommitTrailers = {},
    allowEmpty = false,
  ): Revision {
    const tree = treeHash(files);
    if (!allowEmpty && parent) {
      const parentRec = this.commits.get(parent);
      if (parentRec && parentRec.tree === tree) return { commit: parentRec.commit, tree };
    }
    const commit = hashOf(`${++this.seq}:${parent ?? ''}:${tree}:${message}:${JSON.stringify(trailers)}`);
    this.commits.set(commit, { commit, tree, parent, message, trailers, files: new Map(files) });
    return { commit, tree };
  }

  readFiles(commit: string): Record<string, string> {
    const rec = this.commits.get(commit);
    if (!rec) throw new Error(`Unknown commit: ${commit}`);
    return Object.fromEntries([...rec.files.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  allRefs(): Record<string, string> {
    return Object.fromEntries([...this.refs.entries()].map(([k, v]) => [k, v.commit]));
  }

  async [Symbol.asyncDispose]() {}

  async initial(): Promise<Revision> {
    const first = [...this.commits.values()][0];
    return { commit: first.commit, tree: first.tree };
  }

  async resolveCommit(commit: string): Promise<Revision> {
    const rec = this.commits.get(commit);
    if (!rec) throw new Error(`Unknown commit: ${commit}`);
    return { commit: rec.commit, tree: rec.tree };
  }

  async parentCommit(commit: string): Promise<Revision | null> {
    const rec = this.commits.get(commit);
    if (!rec) throw new Error(`Unknown commit: ${commit}`);
    return rec.parent ? this.resolveCommit(rec.parent) : null;
  }

  async getRef(ref: string): Promise<Revision | null> {
    return this.refs.get(ref) ?? null;
  }

  async listRefs(prefix: string): Promise<ReadonlyMap<string, string>> {
    const normalized = prefix.replace(/\/+$/, '');
    const result = new Map<string, string>();
    for (const [ref, rev] of this.refs) {
      if (!normalized || ref === normalized || ref.startsWith(`${normalized}/`)) {
        result.set(ref, rev.commit);
      }
    }
    return result;
  }

  async setRef(ref: string, rev: Revision): Promise<void> {
    this.refs.set(ref, rev);
  }

  async deleteRef(ref: string): Promise<void> {
    this.refs.delete(ref);
  }

  async archiveRef(sourceRef: string, targetRef: string): Promise<string | null> {
    const current = this.refs.get(sourceRef);
    if (!current) return null;
    this.refs.set(targetRef, current);
    return current.commit;
  }

  async checkout<T>(rev: Revision, fn: (cwd: string) => Promise<T>): Promise<T> {
    const rec = this.commits.get(rev.commit);
    if (!rec) throw new Error(`Unknown commit: ${rev.commit}`);
    const dir = await mkdtemp(join(tmpdir(), 'raa-fake-git-'));
    try {
      for (const [file, content] of rec.files) {
        const dest = join(dir, file);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, content, 'utf8');
      }
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async commitWorktree(
    cwd: string,
    parent: Revision,
    message: string,
    trailers?: CommitTrailers,
  ): Promise<{ readonly revision: Revision; readonly changed: readonly string[] }> {
    const files = await readTreeFromDir(cwd);
    const revision = this.createCommit(files, parent.commit, message, trailers);
    const diffPaths = await this.changed(parent, revision);
    return { revision, changed: diffPaths };
  }

  async merge(
    base: Revision,
    ours: Revision,
    theirs: Revision,
    message: string,
    trailers?: CommitTrailers,
  ): Promise<MergeOutcome> {
    const baseFiles = this.commits.get(base.commit)!.files;
    const oursFiles = this.commits.get(ours.commit)!.files;
    const theirsFiles = this.commits.get(theirs.commit)!.files;
    const merged = new Map(oursFiles);
    const conflicts: string[] = [];

    for (const file of new Set([...baseFiles.keys(), ...oursFiles.keys(), ...theirsFiles.keys()])) {
      const b = baseFiles.get(file);
      const o = oursFiles.get(file);
      const t = theirsFiles.get(file);
      if (t === b || t === o) continue;
      if (o === b) {
        if (t === undefined) merged.delete(file);
        else merged.set(file, t);
        continue;
      }
      conflicts.push(file);
      merged.set(file, `<<<<<<< ours\n${o ?? ''}\n=======\n${t ?? ''}\n>>>>>>> theirs\n`);
    }

    const revision = this.createCommit(merged, ours.commit, message, trailers);
    return { revision, conflicts: conflicts.sort() };
  }

  async listCommits(base: string, tip: string): Promise<CommitRecord[]> {
    const chain: CommitRecord[] = [];
    let cursor: string | null = tip;
    while (cursor && cursor !== base) {
      const rec = this.commits.get(cursor);
      if (!rec) break;
      chain.push({
        commit: rec.commit,
        tree: rec.tree,
        parent: rec.parent,
        message: rec.message,
        trailers: rec.trailers,
      });
      cursor = rec.parent;
    }
    return chain.reverse();
  }

  async replayExcluding(
    base: Revision,
    tip: Revision,
    excludedCommits: ReadonlySet<string>,
    resolveConflict: (ctx: ReplayConflictContext) => Promise<Revision>,
    anchor: Revision = base,
  ): Promise<ReplayOutcome> {
    const history = await this.listCommits(base.commit, tip.commit);
    const revisionsByCommit = new Map<string, Revision>([[base.commit, base]]);
    for (const entry of history) {
      revisionsByCommit.set(entry.commit, { commit: entry.commit, tree: entry.tree });
    }
    let current = anchor;
    const replayed: { original: CommitRecord; replayed: Revision }[] = [];
    const conflictResolved: CommitRecord[] = [];
    for (const entry of history) {
      if (excludedCommits.has(entry.commit)) continue;
      const parentRev = entry.parent
        ? (revisionsByCommit.get(entry.parent) ?? await this.resolveCommit(entry.parent))
        : base;
      const theirsRev: Revision = { commit: entry.commit, tree: entry.tree };
      const merged = await this.merge(parentRev, current, theirsRev, entry.message, entry.trailers);
      if (!merged.conflicts.length) {
        current = merged.revision.commit === current.commit
          ? this.createCommit(
            this.commits.get(current.commit)!.files,
            current.commit,
            entry.message,
            entry.trailers,
            true,
          )
          : merged.revision;
      } else {
        current = await resolveConflict({
          base: parentRev,
          ours: current,
          theirs: theirsRev,
          conflictRevision: merged.revision,
          conflicts: merged.conflicts,
          commit: entry,
        });
        conflictResolved.push(entry);
      }
      replayed.push({ original: entry, replayed: current });
    }
    return { revision: current, replayed, conflictResolved };
  }

  async changed(base: Revision, head: Revision): Promise<string[]> {
    const a = this.commits.get(base.commit)!.files;
    const b = this.commits.get(head.commit)!.files;
    return [...new Set([...a.keys(), ...b.keys()])].filter(file => a.get(file) !== b.get(file)).sort();
  }

  async changedStatus(base: Revision, head: Revision): Promise<Map<string, 'added' | 'modified' | 'deleted'>> {
    const a = this.commits.get(base.commit)!.files;
    const b = this.commits.get(head.commit)!.files;
    const result = new Map<string, 'added' | 'modified' | 'deleted'>();
    for (const file of new Set([...a.keys(), ...b.keys()])) {
      const inBase = a.has(file);
      const inHead = b.has(file);
      if (inHead && !inBase) result.set(file, 'added');
      else if (!inHead && inBase) result.set(file, 'deleted');
      else if (a.get(file) !== b.get(file)) result.set(file, 'modified');
    }
    return result;
  }

  async listFiles(rev: Revision, paths?: string | readonly string[]): Promise<string[]> {
    if (Array.isArray(paths) && paths.length === 0) return [];
    const files = [...this.commits.get(rev.commit)!.files.keys()].sort();
    const rawFilters = typeof paths === 'string'
      ? (paths && paths !== '.' ? [paths] : [])
      : (paths && !paths.includes('.') ? paths.filter(Boolean) : []);
    if (!rawFilters.length) return files;
    const filters = rawFilters.map(prefix => path.parse(prefix));
    return files.filter(file => filters.some(prefix => file === prefix || file.startsWith(`${prefix}/`)));
  }

  async listRootFiles(rev: Revision): Promise<string[]> {
    return [...this.commits.get(rev.commit)!.files.keys()].filter(file => !file.includes('/')).sort();
  }

  async readFile(rev: Revision, filePath: string): Promise<Buffer | null> {
    const value = this.commits.get(rev.commit)?.files.get(filePath);
    return value === undefined ? null : Buffer.from(value, 'utf8');
  }

  async diff(base: Revision, head: Revision, paths?: readonly string[]): Promise<string> {
    const a = this.commits.get(base.commit)!.files;
    const b = this.commits.get(head.commit)!.files;
    const files = (await this.changed(base, head)).filter(
      file => !paths?.length || paths.includes('.') || paths.some(p => file === p || file.startsWith(`${p}/`)),
    );
    return files
      .map(file => `--- a/${file}\n+++ b/${file}\n-${a.get(file) ?? ''}\n+${b.get(file) ?? ''}`)
      .join('\n');
  }

  async diffStat(base: Revision, head: Revision, paths?: readonly string[]): Promise<DiffStatEntry[]> {
    if (base.tree === head.tree || paths?.length === 0) return [];
    const a = this.commits.get(base.commit)!.files;
    const b = this.commits.get(head.commit)!.files;
    const files = (await this.changed(base, head)).filter(
      file => !paths?.length || paths.includes('.') || paths.some(p => file === p || file.startsWith(`${p}/`)),
    );
    return files.map(file => {
      const before = a.get(file);
      const after = b.get(file);
      const binary = (before?.includes('\0') ?? false) || (after?.includes('\0') ?? false);
      if (binary) return { path: file, added: 0, deleted: 0, binary: true };
      const beforeLines = before ? before.split('\n') : [];
      const afterLines = after ? after.split('\n') : [];
      if (beforeLines.at(-1) === '') beforeLines.pop();
      if (afterLines.at(-1) === '') afterLines.pop();
      let prefix = 0;
      while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) {
        prefix++;
      }
      let suffix = 0;
      while (
        suffix < beforeLines.length - prefix
        && suffix < afterLines.length - prefix
        && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
      ) {
        suffix++;
      }
      return {
        path: file,
        added: afterLines.length - prefix - suffix,
        deleted: beforeLines.length - prefix - suffix,
        binary: false,
      };
    });
  }

  async observeRef(ref: string): Promise<string> {
    return this.refs.get(ref)?.commit ?? '0'.repeat(40);
  }

  async exportRef(rev: Revision, ref: string, expected?: string): Promise<void> {
    const old = await this.observeRef(ref);
    if (expected !== undefined && expected !== old) {
      throw new Error(`Export compare-and-swap failed for ${ref}`);
    }
    this.refs.set(ref, rev);
  }
}
