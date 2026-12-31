import { WorktreeManager } from '@cadre-dev/workspace';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile as readFsFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Spec } from '../config.ts';
import { id, path, type Revision } from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';
import { errorCode } from '../platform.ts';
import { workspaceDirectory } from './lock.ts';
import { repository, runner } from './repository.ts';

export { lock } from './lock.ts';

export interface CommitTrailers {
  readonly runId?: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly attemptId?: number;
  readonly kind?: string;
}

export interface MergeOutcome {
  readonly revision: Revision;
  readonly conflicts: readonly string[];
}

export interface CommitRecord {
  readonly commit: string;
  readonly tree: string;
  readonly parent: string | null;
  readonly message: string;
  readonly trailers: CommitTrailers;
}

export interface ReplayConflictContext {
  readonly base: Revision;
  readonly ours: Revision;
  readonly theirs: Revision;
  readonly conflictRevision: Revision;
  readonly conflicts: readonly string[];
  readonly commit: CommitRecord;
}

export interface ReplayOutcome {
  readonly revision: Revision;
  readonly replayed: readonly { readonly original: CommitRecord; readonly replayed: Revision }[];
  readonly conflictResolved: readonly CommitRecord[];
}

export interface DiffStatEntry {
  readonly path: string;
  readonly added: number;
  readonly deleted: number;
  readonly binary: boolean;
}

export interface Git extends AsyncDisposable {
  readonly format: 'sha1' | 'sha256';
  readonly runPrefix: string;
  initial(): Promise<Revision>;
  resolveCommit(commit: string): Promise<Revision>;
  parentCommit(commit: string): Promise<Revision | null>;
  getRef(ref: string): Promise<Revision | null>;
  listRefs(prefix: string): Promise<ReadonlyMap<string, string>>;
  setRef(ref: string, rev: Revision): Promise<void>;
  deleteRef(ref: string): Promise<void>;
  archiveRef(sourceRef: string, archiveRef: string): Promise<string | null>;
  checkout<T>(rev: Revision, fn: (cwd: string) => Promise<T>): Promise<T>;
  commitWorktree(
    cwd: string,
    parent: Revision,
    message: string,
    trailers?: CommitTrailers,
  ): Promise<{ readonly revision: Revision; readonly changed: readonly string[] }>;
  merge(
    base: Revision,
    ours: Revision,
    theirs: Revision,
    message: string,
    trailers?: CommitTrailers,
  ): Promise<MergeOutcome>;
  replayExcluding(
    base: Revision,
    tip: Revision,
    excludedCommits: ReadonlySet<string>,
    resolveConflict: (ctx: ReplayConflictContext) => Promise<Revision>,
    anchor?: Revision,
  ): Promise<ReplayOutcome>;
  listCommits(base: string, tip: string): Promise<CommitRecord[]>;
  changed(base: Revision, head: Revision): Promise<string[]>;
  changedStatus(base: Revision, head: Revision): Promise<Map<string, 'added' | 'modified' | 'deleted'>>;
  listFiles(rev: Revision, paths?: string | readonly string[]): Promise<string[]>;
  listRootFiles(rev: Revision): Promise<string[]>;
  readFile(rev: Revision, filePath: string): Promise<Buffer | null>;
  diff(base: Revision, head: Revision, paths?: readonly string[]): Promise<string>;
  diffStat(base: Revision, head: Revision, paths?: readonly string[]): Promise<DiffStatEntry[]>;
  observeRef(ref: string): Promise<string>;
  exportRef(rev: Revision, ref: string, expected?: string): Promise<void>;
}

function formatCommitMessage(subject: string, trailers?: CommitTrailers): string {
  const lines: string[] = [];
  if (trailers?.runId) lines.push(`RAA-Run: ${trailers.runId}`);
  if (trailers?.unitId) lines.push(`RAA-Unit: ${trailers.unitId}`);
  if (trailers?.taskId) lines.push(`RAA-Task: ${trailers.taskId}`);
  if (trailers?.attemptId !== undefined) lines.push(`RAA-Attempt: ${trailers.attemptId}`);
  if (trailers?.kind) lines.push(`RAA-Kind: ${trailers.kind}`);
  return lines.length ? `${subject}\n\n${lines.join('\n')}\n` : `${subject}\n`;
}

function parseTrailers(raw: string): CommitTrailers {
  const result: {
    runId?: string;
    unitId?: string;
    taskId?: string;
    attemptId?: number;
    kind?: string;
  } = {};
  for (const line of raw.split('\x1d')) {
    const match = /^RAA-(Run|Unit|Task|Attempt|Kind):\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, key, value] = match;
    if (key === 'Run') result.runId = value;
    else if (key === 'Unit') result.unitId = value;
    else if (key === 'Task') result.taskId = value;
    else if (key === 'Attempt') {
      const parsed = Number(value);
      if (Number.isInteger(parsed)) result.attemptId = parsed;
    } else if (key === 'Kind') result.kind = value;
  }
  return result;
}

function parseMergeTreeOutput(stdout: Buffer, exitCode: number): { tree: string; conflicts: string[] } {
  const parts = stdout.toString('utf8').split('\0');
  const tree = parts[0]?.trim() ?? '';
  if (!tree) throw new Error('git merge-tree returned empty tree');
  if (exitCode === 0) return { tree, conflicts: [] };
  const conflicts: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) break;
    conflicts.push(entry);
  }
  return { tree, conflicts };
}

export interface OpenGitOptions {
  readonly readOnly?: boolean;
  readonly repoPath?: string;
  readonly languageId?: string;
  readonly autoInit?: boolean;
  readonly workspaceSubdir?: string;
}

export async function openGit(
  spec: Spec,
  runId: string,
  options: OpenGitOptions = {},
): Promise<Git> {
  const repoPath = options.repoPath ?? spec.target.path;
  const adapter = language(spec, options.languageId ?? spec.target.language);
  const autoInit = options.autoInit ?? spec.target.git.autoInit;
  const runPrefix = `refs/raa/${id.parse(runId)}`;
  const stateDir = resolve(spec.stateDir);
  const worktreesBase = options.workspaceSubdir
    ? join(workspaceDirectory(spec), options.workspaceSubdir)
    : workspaceDirectory(spec);

  if (!options.readOnly) {
    await mkdir(repoPath, { recursive: true });
  }
  const { gitDir, common, exists } = await repository(spec, repoPath);
  if (!exists) {
    if (options.readOnly) {
      throw new Error(`No Git repository at ${repoPath}`);
    }
    if (!autoInit) {
      throw new Error(`No Git repository at ${repoPath} and autoInit is disabled`);
    }
    await runner(spec, undefined, repoPath)(['init', '--quiet', '--template=', '--initial-branch=main', '--object-format=sha1']);
  }

  const run = runner(spec, gitDir, repoPath);
  const text = async (...args: string[]) => (await run(args)).stdout.toString('utf8').trimEnd();

  for (const marker of ['objects/info/alternates', 'info/grafts']) {
    const found = await lstat(join(common, marker)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (found) throw new Error(`Target Git history must be self-contained: ${marker}`);
  }
  const packs = await readdir(join(common, 'objects/pack')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  if (packs.some(name => name.endsWith('.promisor'))) throw new Error('Partial target Git repository');
  if (await text('rev-parse', '--is-shallow-repository') !== 'false') {
    throw new Error('Shallow target Git repository');
  }

  const format = await text('rev-parse', '--show-object-format');
  if (format !== 'sha1' && format !== 'sha256') throw new Error(`Unsupported Git format: ${format}`);
  const zero = '0'.repeat(format === 'sha256' ? 64 : 40);
  const oidPattern = new RegExp(`^[a-f0-9]{${zero.length}}$`);
  const assertOid = (value: string) => {
    if (!oidPattern.test(value)) throw new Error(`Invalid Git OID: ${value}`);
    return value;
  };

  let worktreesPromise: Promise<WorktreeManager> | null = null;
  function getWorktrees(): Promise<WorktreeManager> {
    if (!worktreesPromise) {
      worktreesPromise = (async () => {
        try {
          const manager = new WorktreeManager({
            gitDir: common,
            stateDir: worktreesBase,
            runId: id.parse(runId),
            checkoutStrategy: 'auto',
          });
          await manager.pruneOrphans();
          return manager;
        } catch (error) {
          worktreesPromise = null;
          throw error;
        }
      })();
    }
    return worktreesPromise;
  }

  async function commitTree(
    tree: string,
    message: string,
    parent?: Revision,
    trailers?: CommitTrailers,
    allowEmpty = false,
  ): Promise<Revision> {
    if (!allowEmpty && parent && parent.tree === tree) return parent;
    const args = ['commit-tree', assertOid(tree), ...(parent ? ['-p', assertOid(parent.commit)] : [])];
    const hash = (await run(args, { input: formatCommitMessage(message, trailers) })).stdout.toString('utf8').trim();
    return { commit: assertOid(hash), tree: assertOid(tree) };
  }

  async function resolveCommit(commit: string): Promise<Revision> {
    const oid = assertOid(commit);
    const tree = assertOid(await text('rev-parse', `${oid}^{tree}`));
    return { commit: oid, tree };
  }

  async function parentCommit(commit: string): Promise<Revision | null> {
    const oid = assertOid(commit);
    const result = await run(['rev-parse', '--verify', '--quiet', `${oid}^`], { allowExitCodes: [1, 128] });
    if (result.exitCode !== 0) return null;
    const parent = result.stdout.toString('utf8').trim();
    return parent ? resolveCommit(parent) : null;
  }

  async function getRef(ref: string): Promise<Revision | null> {
    const result = await run(['rev-parse', '--verify', '--quiet', ref], { allowExitCodes: [1] });
    if (result.exitCode !== 0) return null;
    const commit = result.stdout.toString('utf8').trim();
    if (!commit) return null;
    return resolveCommit(commit);
  }

  async function listRefs(prefix: string): Promise<ReadonlyMap<string, string>> {
    const normalized = prefix.replace(/\/+$/, '');
    const args = ['for-each-ref', '--format=%(refname)%00%(objectname)', ...(normalized ? [normalized] : [])];
    const out = (await run(args)).stdout.toString('utf8');
    const refs = new Map<string, string>();
    for (const line of out.split('\n')) {
      if (!line) continue;
      const sep = line.indexOf('\0');
      if (sep < 0) continue;
      refs.set(line.slice(0, sep), assertOid(line.slice(sep + 1).trim()));
    }
    return refs;
  }

  async function setRef(ref: string, rev: Revision): Promise<void> {
    await run(['update-ref', '--no-deref', ref, assertOid(rev.commit)]);
  }

  async function deleteRef(ref: string): Promise<void> {
    await run(['update-ref', '-d', '--no-deref', ref]);
  }

  async function archiveRef(sourceRef: string, targetArchiveRef: string): Promise<string | null> {
    const current = await getRef(sourceRef);
    if (!current) return null;
    await setRef(targetArchiveRef, current);
    return current.commit;
  }

  async function changed(base: Revision, head: Revision): Promise<string[]> {
    if (base.tree === head.tree) return [];
    const out = (await run(['diff-tree', '-r', '-z', '--name-only', '--no-renames', base.tree, head.tree])).stdout
      .toString('utf8');
    return out.split('\0').filter(Boolean).sort();
  }

  async function changedStatus(base: Revision, head: Revision): Promise<Map<string, 'added' | 'modified' | 'deleted'>> {
    const result = new Map<string, 'added' | 'modified' | 'deleted'>();
    if (base.tree === head.tree) return result;
    const out = (await run(['diff-tree', '-r', '-z', '--name-status', '--no-renames', base.tree, head.tree])).stdout
      .toString('utf8');
    const tokens = out.split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i];
      const filePath = tokens[i + 1];
      if (!status || !filePath) continue;
      if (status.startsWith('A')) result.set(filePath, 'added');
      else if (status.startsWith('D')) result.set(filePath, 'deleted');
      else result.set(filePath, 'modified');
    }
    return result;
  }

  async function listFiles(rev: Revision, paths?: string | readonly string[]): Promise<string[]> {
    if (Array.isArray(paths) && paths.length === 0) return [];
    const args = ['ls-tree', '-r', '-z', '--name-only', rev.tree];
    const filters = typeof paths === 'string'
      ? (paths && paths !== '.' ? [paths] : [])
      : (paths && !paths.includes('.') ? paths.filter(Boolean) : []);
    if (filters.length) args.push('--', ...filters.map(item => path.parse(item)));
    const out = (await run(args)).stdout.toString('utf8');
    return out.split('\0').filter(Boolean).sort();
  }

  async function listRootFiles(rev: Revision): Promise<string[]> {
    const out = (await run(['ls-tree', '-z', rev.tree])).stdout.toString('utf8');
    const files: string[] = [];
    for (const entry of out.split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab === -1) continue;
      const type = entry.slice(0, tab).split(' ')[1];
      if (type === 'blob') files.push(entry.slice(tab + 1));
    }
    return files.sort();
  }

  async function readFile(rev: Revision, filePath: string): Promise<Buffer | null> {
    const normalized = path.parse(filePath);
    const result = await run(['cat-file', 'blob', `${assertOid(rev.tree)}:${normalized}`], { allowExitCodes: [128] });
    if (result.exitCode !== 0) return null;
    return result.stdout;
  }

  async function diff(base: Revision, head: Revision, paths?: readonly string[]): Promise<string> {
    if (base.tree === head.tree || paths?.length === 0) return '';
    const scoped = paths?.includes('.') ? [] : (paths ?? []).map(item => path.parse(item));
    return (await run([
      'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base.tree, head.tree,
      ...(scoped.length ? ['--', ...scoped] : []),
    ])).stdout.toString('utf8');
  }

  async function diffStat(base: Revision, head: Revision, paths?: readonly string[]): Promise<DiffStatEntry[]> {
    if (base.tree === head.tree || paths?.length === 0) return [];
    const scoped = paths?.includes('.') ? [] : (paths ?? []).map(item => path.parse(item));
    const out = (await run([
      'diff-tree', '-r', '-z', '--numstat', '--no-renames', assertOid(base.tree), assertOid(head.tree),
      ...(scoped.length ? ['--', ...scoped] : []),
    ])).stdout.toString('utf8');
    const entries: DiffStatEntry[] = [];
    for (const record of out.split('\0')) {
      if (!record) continue;
      const firstTab = record.indexOf('\t');
      const secondTab = firstTab >= 0 ? record.indexOf('\t', firstTab + 1) : -1;
      if (firstTab < 0 || secondTab < 0) continue;
      const addedRaw = record.slice(0, firstTab);
      const deletedRaw = record.slice(firstTab + 1, secondTab);
      const filePath = record.slice(secondTab + 1);
      const binary = addedRaw === '-' || deletedRaw === '-';
      entries.push({
        path: filePath,
        added: binary ? 0 : Number(addedRaw),
        deleted: binary ? 0 : Number(deletedRaw),
        binary,
      });
    }
    return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async function assertRegularTreeDiff(parentTree: string, tree: string): Promise<void> {
    const out = (await run(['diff-tree', '-r', '-z', '--no-renames', assertOid(parentTree), assertOid(tree)])).stdout.toString('utf8');
    const tokens = out.split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const meta = tokens[i];
      const entryPath = tokens[i + 1] ?? '';
      if (!meta?.startsWith(':')) continue;
      const newMode = meta.slice(1).split(' ')[1] ?? '';
      if (newMode === '120000') throw new Error(`Refusing to commit symlink: ${entryPath}`);
      if (newMode === '160000') throw new Error(`Refusing to commit gitlink: ${entryPath}`);
    }
  }

  async function resolveWorktreeIndexPath(cwd: string): Promise<string | null> {
    const dotGit = join(cwd, '.git');
    let info;
    try {
      info = await lstat(dotGit);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
    if (info.isDirectory()) return join(dotGit, 'index');
    if (info.isFile()) {
      let content: string;
      try {
        content = await readFsFile(dotGit, 'utf8');
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return null;
        throw error;
      }
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) return join(resolve(cwd, match[1].trim()), 'index');
    }
    return null;
  }

  async function seedStageIndex(cwd: string, parentTree: string, indexFile: string): Promise<void> {
    const warmIndex = await resolveWorktreeIndexPath(cwd);
    if (warmIndex) {
      let copied = false;
      try {
        await copyFile(warmIndex, indexFile);
        copied = true;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      if (copied) {
        const writeTree = await run(['write-tree'], { cwd, workTree: cwd, indexFile, allowExitCodes: [1, 128] });
        if (writeTree.exitCode === 0 && writeTree.stdout.toString('utf8').trim() === parentTree) return;
        await rm(indexFile, { force: true });
      }
    }
    await run(['read-tree', parentTree], { cwd, workTree: cwd, indexFile });
  }

  async function createStageDir(): Promise<string> {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    return mkdtemp(join(stateDir, 'raa-stage-'));
  }

  async function commitWorktree(
    cwd: string,
    parent: Revision,
    message: string,
    trailers?: CommitTrailers,
  ): Promise<{ readonly revision: Revision; readonly changed: readonly string[] }> {
    const tempDir = await createStageDir();
    try {
      const indexFile = join(tempDir, 'index');
      const excludeFile = join(tempDir, 'exclude');
      await writeFile(excludeFile, `${adapter.ignorePatterns.join('\n')}\n`, 'utf8');
      const wtOptions = { cwd, workTree: cwd, indexFile };
      await seedStageIndex(cwd, parent.tree, indexFile);
      await run(['-c', `core.excludesFile=${excludeFile}`, 'add', '-A'], wtOptions);
      let tree = assertOid((await run(['write-tree'], wtOptions)).stdout.toString('utf8').trim());
      if (tree === parent.tree) return { revision: parent, changed: [] };
      let diffPaths = await changed(parent, { commit: parent.commit, tree });
      const ignored = diffPaths.filter(file => isIgnoredPath(adapter, file));
      if (ignored.length) {
        await run(
          ['reset', '-q', parent.tree, '--pathspec-from-file=-', '--pathspec-file-nul'],
          { ...wtOptions, input: `${ignored.join('\0')}\0` },
        );
        tree = assertOid((await run(['write-tree'], wtOptions)).stdout.toString('utf8').trim());
        if (tree === parent.tree) return { revision: parent, changed: [] };
        diffPaths = await changed(parent, { commit: parent.commit, tree });
      }
      await assertRegularTreeDiff(parent.tree, tree);
      const revision = await commitTree(tree, message, parent, { runId, ...trailers });
      return { revision, changed: diffPaths };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async function merge(
    base: Revision,
    ours: Revision,
    theirs: Revision,
    message: string,
    trailers?: CommitTrailers,
  ): Promise<MergeOutcome> {
    if (theirs.tree === base.tree) return { revision: ours, conflicts: [] };
    if (ours.tree === base.tree) {
      const revision = await commitTree(theirs.tree, message, ours, { runId, ...trailers });
      return { revision, conflicts: [] };
    }
    const result = await run(
      ['merge-tree', '--write-tree', `--merge-base=${base.commit}`, '--name-only', '-z', ours.commit, theirs.commit],
      { allowExitCodes: [1] },
    );
    const { tree, conflicts } = parseMergeTreeOutput(result.stdout, result.exitCode);
    const revision = await commitTree(tree, message, ours, { runId, ...trailers });
    return { revision, conflicts };
  }

  async function listCommits(base: string, tip: string): Promise<CommitRecord[]> {
    if (base === tip) return [];
    const formatStr = '%H%x1f%T%x1f%P%x1f%s%x1f%(trailers:key=RAA-Run,key=RAA-Unit,key=RAA-Task,key=RAA-Attempt,key=RAA-Kind,separator=%x1d,unfold)%x1e';
    const raw = (await run([
      'rev-list', '--first-parent', '--reverse', '--no-commit-header', `--format=${formatStr}`, `${base}..${tip}`,
    ])).stdout.toString('utf8');
    const records: CommitRecord[] = [];
    for (const chunk of raw.split('\x1e')) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;
      const [commit, tree, parents, subject = '', trailersRaw = ''] = trimmed.split('\x1f');
      if (!commit || !tree) continue;
      const firstParent = parents?.trim().split(' ')[0] || null;
      records.push({
        commit: assertOid(commit.trim()),
        tree: assertOid(tree.trim()),
        parent: firstParent ? assertOid(firstParent) : null,
        message: subject.trim(),
        trailers: parseTrailers(trailersRaw),
      });
    }
    return records;
  }

  async function replayExcluding(
    base: Revision,
    tip: Revision,
    excludedCommits: ReadonlySet<string>,
    resolveConflict: (ctx: ReplayConflictContext) => Promise<Revision>,
    anchor: Revision = base,
  ): Promise<ReplayOutcome> {
    const history = await listCommits(base.commit, tip.commit);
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
        ? (revisionsByCommit.get(entry.parent) ?? await resolveCommit(entry.parent))
        : base;
      const theirsRev: Revision = { commit: entry.commit, tree: entry.tree };
      const merged = await merge(parentRev, current, theirsRev, entry.message, entry.trailers);
      if (!merged.conflicts.length) {
        current = merged.revision.commit === current.commit
          ? await commitTree(current.tree, entry.message, current, { runId, ...entry.trailers }, true)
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

  async function observeRef(ref: string): Promise<string> {
    if (!/^refs\/(heads|tags)\//.test(ref)) throw new Error(`Invalid export ref: ${ref}`);
    await run(['check-ref-format', ref]);
    const sym = await run(['symbolic-ref', '--no-recurse', '--quiet', ref], { allowExitCodes: [1] });
    if (sym.exitCode === 0) throw new Error(`Refusing symbolic Git ref: ${ref}`);
    const checkedOut = await text('worktree', 'list', '--porcelain', '-z');
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
    const expectedBranch = caseInsensitive ? `branch ${ref}`.toLowerCase() : `branch ${ref}`;
    if (checkedOut.split('\0').some(line => (caseInsensitive ? line.toLowerCase() : line) === expectedBranch)) {
      throw new Error(`Cannot export to checked-out branch ${ref}`);
    }
    const found = await run(['for-each-ref', '--format=%(refname) %(objectname)', ref]);
    const record = found.stdout.toString('utf8').split('\n').find(line => line.startsWith(`${ref} `));
    return record ? assertOid(record.slice(ref.length + 1).trim()) : zero;
  }

  async function exportRef(rev: Revision, ref: string, expected?: string): Promise<void> {
    await resolveCommit(rev.commit);
    const old = await observeRef(ref);
    if (expected !== undefined && assertOid(expected) !== old) {
      throw new Error(`Export compare-and-swap failed for ${ref}`);
    }
    await run(['update-ref', '--no-deref', ref, assertOid(rev.commit), old]);
  }

  return {
    async [Symbol.asyncDispose]() {
      const manager = await worktreesPromise?.catch(() => null);
      if (manager) await manager.dispose({ removeSeeds: true });
    },
    format,
    runPrefix,
    async initial() {
      const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowExitCodes: [1] });
      if (head.exitCode !== 0) {
        const emptyTree = assertOid((await run(['mktree'], { input: '' })).stdout.toString('utf8').trim());
        return commitTree(emptyTree, 'Empty target', undefined, { runId, kind: 'init' });
      }
      return resolveCommit(head.stdout.toString('utf8').trim());
    },
    resolveCommit,
    parentCommit,
    getRef,
    listRefs,
    setRef,
    deleteRef,
    archiveRef,
    async checkout(rev, fn) {
      const manager = await getWorktrees();
      return manager.withPrivate(rev.commit, lease => fn(lease.path));
    },
    commitWorktree,
    merge,
    replayExcluding,
    listCommits,
    changed,
    changedStatus,
    listFiles,
    listRootFiles,
    readFile,
    diff,
    diffStat,
    observeRef,
    exportRef,
  };
}
