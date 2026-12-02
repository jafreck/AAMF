import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { atomicWrite } from '../util/fs.js';

/** Heavy dependency/cache directories skipped by snapshots and preserved across rollbacks. */
const ALWAYS_EXCLUDED_DIRS = new Set([
  '.git',
  '.aamf',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  '.gradle',
  '.mvn',
  '.svelte-kit',
  '.angular',
]);

const BUILD_TARGET_MARKERS = ['Cargo.toml', 'pom.xml'] as const;

function isExcludedSnapshotDir(entryName: string, siblingNames: ReadonlySet<string>): boolean {
  if (ALWAYS_EXCLUDED_DIRS.has(entryName)) return true;
  if (entryName === 'target' && BUILD_TARGET_MARKERS.some(marker => siblingNames.has(marker))) {
    return true;
  }
  return false;
}

async function copyTreeFiltered(sourceDir: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  let entries;
  try {
    entries = await readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const siblingNames = new Set(entries.map(entry => entry.name));
  for (const entry of entries) {
    if (entry.isDirectory() && isExcludedSnapshotDir(entry.name, siblingNames)) continue;
    const srcPath = join(sourceDir, entry.name);
    const dstPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyTreeFiltered(srcPath, dstPath);
    } else {
      await cp(srcPath, dstPath, {
        force: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
    }
  }
}

async function cleanTreeFiltered(dir: string): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  const siblingNames = new Set(entries.map(entry => entry.name));
  let preservedAny = false;
  for (const entry of entries) {
    if (entry.isDirectory() && isExcludedSnapshotDir(entry.name, siblingNames)) {
      preservedAny = true;
      continue;
    }
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const childEmpty = await cleanTreeFiltered(entryPath);
      if (childEmpty) {
        await rm(entryPath, { recursive: true, force: true });
      } else {
        preservedAny = true;
      }
    } else {
      await rm(entryPath, { force: true });
    }
  }
  return !preservedAny;
}

interface ChangeSetManifest {
  version: 1;
  scopeId: string;
  createdAt: string;
  mode: 'full' | 'tracked' | 'git-tree';
  trackedFiles: string[];
  taskIds: string[];
  treeHash?: string;
  git?: {
    head?: string;
    indexExists: boolean;
  };
}

export interface TargetChangeRecovery {
  scopeId: string;
  taskIds: string[];
}

export interface TargetChangeSetLogger {
  info(message: string): void;
  warn(message: string): void;
}

/**
 * Runtime-owned, persisted filesystem transaction for target mutations.
 * Snapshots use ordinary files rather than Git so rejected work can be
 * restored without changing Git HEAD or invoking destructive Git commands.
 */
export class TargetChangeSetManager {
  private readonly storageDir: string;
  private readonly taskScopes = new Map<string, string>();
  private manifestUpdateTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly targetRoot: string,
    stateDir: string,
    private readonly logger: TargetChangeSetLogger,
  ) {
    this.storageDir = join(stateDir, 'target-change-sets');
  }

  bindTask(taskId: string, scopeId: string): void {
    this.taskScopes.set(taskId, scopeId);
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
    try {
      await readFile(this.manifestPath(scopeId), 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  async begin(
    scopeId: string,
    options: { mode?: 'full' | 'tracked'; files?: string[] } = {},
  ): Promise<void> {
    if (await this.has(scopeId)) return;

    const directory = this.scopeDirectory(scopeId);
    const requestedMode = options.mode ?? 'full';
    const trackedFiles = this.normalizeTrackedFiles(options.files ?? []);
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });

    const ownGitRepo = await this.isOwnGitRepository();
    const git = ownGitRepo ? await this.captureGitState(directory) : undefined;
    let mode: ChangeSetManifest['mode'] = requestedMode;
    let treeHash: string | undefined;

    if (requestedMode === 'full' && ownGitRepo) {
      mode = 'git-tree';
      treeHash = await this.captureGitTree(directory);
    } else if (requestedMode === 'full') {
      const tree = join(directory, 'tree');
      await copyTreeFiltered(this.targetRoot, tree);
    } else {
      const tree = join(directory, 'tree');
      await mkdir(tree, { recursive: true });
      for (const trackedFile of trackedFiles) {
        const sourcePath = join(this.targetRoot, trackedFile);
        const snapshotPath = join(tree, trackedFile);
        try {
          await mkdir(dirname(snapshotPath), { recursive: true });
          await cp(sourcePath, snapshotPath, {
            recursive: true,
            force: true,
            preserveTimestamps: true,
            verbatimSymlinks: true,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }

    const manifest: ChangeSetManifest = {
      version: 1,
      scopeId,
      createdAt: new Date().toISOString(),
      mode,
      trackedFiles,
      taskIds: [...this.taskScopes.entries()]
        .filter(([, boundScope]) => boundScope === scopeId)
        .map(([taskId]) => taskId)
        .sort(),
      ...(treeHash !== undefined ? { treeHash } : {}),
      git,
    };
    await atomicWrite(this.manifestPath(scopeId), `${JSON.stringify(manifest, null, 2)}\n`);
    this.logger.info(`Captured target change set ${scopeId}`);
  }

  async trackFiles(scopeId: string, files: readonly string[]): Promise<void> {
    const update = this.manifestUpdateTail.then(async () => {
      if (!(await this.has(scopeId))) return;
      const manifest = await this.readManifest(scopeId);
      manifest.trackedFiles = [...new Set([
        ...manifest.trackedFiles,
        ...this.normalizeTrackedFiles(files),
      ])].sort();
      await atomicWrite(this.manifestPath(scopeId), `${JSON.stringify(manifest, null, 2)}\n`);
    });
    this.manifestUpdateTail = update.catch(() => undefined);
    await update;
  }

  async accept(scopeId: string): Promise<void> {
    await rm(this.scopeDirectory(scopeId), { recursive: true, force: true });
    this.deleteBindings(scopeId);
    this.logger.info(`Accepted target change set ${scopeId}`);
  }

  async rollback(scopeId: string): Promise<void> {
    if (!(await this.has(scopeId))) return;
    const directory = this.scopeDirectory(scopeId);
    const tree = join(directory, 'tree');
    const manifest = await this.readManifest(scopeId);
    await mkdir(this.targetRoot, { recursive: true });

    if (manifest.mode === 'git-tree') {
      if (!manifest.treeHash) {
        throw new Error(`Target change-set ${scopeId} is missing treeHash for git-tree rollback`);
      }
      await this.restoreGitTree(directory, manifest.treeHash);
    } else if (manifest.mode === 'full') {
      await cleanTreeFiltered(this.targetRoot);
      await copyTreeFiltered(tree, this.targetRoot);
    } else {
      for (const trackedFile of manifest.trackedFiles) {
        const currentPath = join(this.targetRoot, trackedFile);
        const snapshotPath = join(tree, trackedFile);
        await rm(currentPath, { recursive: true, force: true });
        try {
          await mkdir(dirname(currentPath), { recursive: true });
          await cp(snapshotPath, currentPath, {
            recursive: true,
            force: true,
            preserveTimestamps: true,
            verbatimSymlinks: true,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          // Late-tracked files added after begin() may have pre-existed in Git HEAD.
          if (manifest.git?.head) {
            const restored = await this.readGitObject(manifest.git.head, trackedFile);
            if (restored !== undefined) {
              await mkdir(dirname(currentPath), { recursive: true });
              await writeFile(currentPath, restored);
            }
          }
        }
      }
    }

    if (manifest.mode !== 'tracked') {
      await this.restoreGitState(directory, manifest.git);
    }

    await rm(this.scopeDirectory(scopeId), { recursive: true, force: true });
    this.deleteBindings(scopeId);
    this.logger.warn(`Rolled back target change set ${scopeId}`);
  }

  async rollbackTask(taskId: string): Promise<boolean> {
    const scopeId = this.scopeForTask(taskId);
    if (!(await this.has(scopeId))) return false;
    await this.rollback(scopeId);
    return true;
  }

  /** Restore the oldest pending snapshot and discard nested snapshots. */
  async recoverPending(): Promise<TargetChangeRecovery | undefined> {
    let directories: string[];
    try {
      directories = await readdir(this.storageDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }

    const manifests: ChangeSetManifest[] = [];
    for (const directory of directories) {
      try {
        const raw = await readFile(join(this.storageDir, directory, 'manifest.json'), 'utf-8');
        const manifest = JSON.parse(raw) as ChangeSetManifest;
        if (manifest.version === 1 && manifest.scopeId) manifests.push({
          ...manifest,
          mode: manifest.mode ?? 'full',
          trackedFiles: manifest.trackedFiles ?? [],
          taskIds: manifest.taskIds ?? [],
        });
      } catch {
        // Corrupt/partial snapshots fail closed: remove them only after a valid
        // outer snapshot has restored the target, otherwise surface the error.
      }
    }
    if (manifests.length === 0) {
      if (directories.length > 0) {
        throw new Error(
          `Target change-set recovery failed: no valid manifest in ${this.storageDir}. ` +
          'Inspect the target and remove the corrupt state directory before resuming.',
        );
      }
      return undefined;
    }

    manifests.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const outermost = manifests[0]!;
    const oldestFullSnapshot = manifests.find(
      manifest => manifest.mode === 'full' || manifest.mode === 'git-tree',
    );
    if (oldestFullSnapshot) {
      await this.rollback(oldestFullSnapshot.scopeId);
    } else {
      for (const manifest of [...manifests].reverse()) {
        await this.rollback(manifest.scopeId);
      }
    }
    await rm(this.storageDir, { recursive: true, force: true });
    this.taskScopes.clear();
    this.logger.warn(`Recovered pending target change set ${outermost.scopeId}`);
    return {
      scopeId: outermost.scopeId,
      taskIds: [...new Set(manifests.flatMap(manifest => manifest.taskIds))].sort(),
    };
  }

  private scopeDirectory(scopeId: string): string {
    const key = createHash('sha256').update(scopeId).digest('hex').slice(0, 24);
    return join(this.storageDir, key);
  }

  private manifestPath(scopeId: string): string {
    return join(this.scopeDirectory(scopeId), 'manifest.json');
  }

  private async readManifest(scopeId: string): Promise<ChangeSetManifest> {
    const raw = await readFile(this.manifestPath(scopeId), 'utf-8');
    const manifest = JSON.parse(raw) as ChangeSetManifest;
    return {
      ...manifest,
      mode: manifest.mode ?? 'full',
      trackedFiles: manifest.trackedFiles ?? [],
      taskIds: manifest.taskIds ?? [],
    };
  }

  private normalizeTrackedFiles(files: readonly string[]): string[] {
    const targetRoot = resolve(this.targetRoot);
    return [...new Set(files.flatMap(file => {
      const absolute = resolve(isAbsolute(file) ? file : join(targetRoot, file));
      const path = relative(targetRoot, absolute).replaceAll('\\', '/');
      if (!path || path === '..' || path.startsWith('../')) return [];
      if (path === '.git' || path.startsWith('.git/') || path === '.aamf' || path.startsWith('.aamf/')) return [];
      return [path];
    }))].sort();
  }

  private async isOwnGitRepository(): Promise<boolean> {
    try {
      const inside = (await this.runGit(['rev-parse', '--is-inside-work-tree'])).trim();
      if (inside !== 'true') return false;
      const toplevel = (await this.runGit(['rev-parse', '--show-toplevel'])).trim();
      const [realTop, realTarget] = await Promise.all([
        realpath(toplevel),
        realpath(this.targetRoot),
      ]);
      return realTop === realTarget;
    } catch {
      return false;
    }
  }

  private async captureGitTree(directory: string): Promise<string> {
    const tempIndex = join(directory, 'snapshot.index');
    try {
      // Build a fresh index from the working tree so copied stat-cache entries
      // cannot hide same-length, same-mtime edits (racy-git).
      await rm(tempIndex, { force: true });
      const env = { GIT_INDEX_FILE: tempIndex };
      // Stage all working-tree changes and non-ignored untracked files while excluding .aamf.
      await this.runGit(['add', '-A', '--', '.', ':!.aamf'], env);
      return (await this.runGit(['write-tree'], env)).trim();
    } finally {
      await rm(tempIndex, { force: true });
    }
  }

  private async restoreGitTree(directory: string, treeHash: string): Promise<void> {
    const tempIndex = join(directory, 'restore.index');
    const env = { GIT_INDEX_FILE: tempIndex };
    try {
      await rm(tempIndex, { force: true });
      await this.runGit(['read-tree', treeHash], env);
      try {
        await this.runGit(['checkout-index', '-a', '-f'], env);
      } catch {
        // Handle file/directory path-type swaps by clearing conflicting extras first.
        await this.removeUntrackedSinceSnapshot(env);
        await this.runGit(['checkout-index', '-a', '-f'], env);
      }
      await this.removeUntrackedSinceSnapshot(env);
    } finally {
      await rm(tempIndex, { force: true });
    }
  }

  private async removeUntrackedSinceSnapshot(env: NodeJS.ProcessEnv): Promise<void> {
    const raw = await this.runGit(['ls-files', '--others', '--exclude-standard', '-z'], env);
    if (!raw) return;
    const targetRoot = resolve(this.targetRoot);
    for (const relPath of raw.split('\0')) {
      if (!relPath) continue;
      if (
        relPath === '.git' || relPath.startsWith('.git/') ||
        relPath === '.aamf' || relPath.startsWith('.aamf/')
      ) {
        continue;
      }
      const absPath = resolve(targetRoot, relPath);
      const rel = relative(targetRoot, absPath);
      if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue;
      await rm(absPath, { recursive: true, force: true });
      await this.pruneEmptyParentDirs(dirname(absPath), targetRoot);
    }
  }

  private async pruneEmptyParentDirs(dir: string, stopAt: string): Promise<void> {
    let current = dir;
    while (current !== stopAt) {
      const rel = relative(stopAt, current);
      if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) break;
      try {
        const entries = await readdir(current);
        if (entries.length > 0) break;
        await rm(current, { recursive: true, force: true });
      } catch {
        break;
      }
      current = dirname(current);
    }
  }

  private async captureGitState(
    directory: string,
  ): Promise<ChangeSetManifest['git'] | undefined> {
    const head = await this.runGit(['rev-parse', '--verify', 'HEAD']).catch(() => undefined);
    const indexPath = await this.gitIndexPath();
    let indexExists = false;
    try {
      await cp(indexPath, join(directory, 'git-index'), { force: true });
      indexExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { head: head?.trim() || undefined, indexExists };
  }

  private async restoreGitState(
    directory: string,
    git: ChangeSetManifest['git'] | undefined,
  ): Promise<void> {
    if (!git) return;
    if (git.head) await this.runGit(['update-ref', 'HEAD', git.head]);
    else await this.runGit(['update-ref', '-d', 'HEAD']);
    const indexPath = await this.gitIndexPath();
    await mkdir(dirname(indexPath), { recursive: true });
    if (git.indexExists) {
      const bytes = await readFile(join(directory, 'git-index'));
      await writeFile(indexPath, bytes);
    } else {
      await rm(indexPath, { force: true });
    }
  }

  private async gitIndexPath(): Promise<string> {
    const path = (await this.runGit(['rev-parse', '--git-path', 'index'])).trim();
    return isAbsolute(path) ? path : resolve(this.targetRoot, path);
  }

  private readGitObject(revision: string, relativePath: string): Promise<Buffer | undefined> {
    return new Promise((resolveObject) => {
      execFile(
        'git',
        ['show', `${revision}:${relativePath}`],
        { cwd: this.targetRoot, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
        (error, stdout) => {
          if (error) resolveObject(undefined);
          else resolveObject(stdout);
        },
      );
    });
  }

  private runGit(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolveCommand, rejectCommand) => {
      execFile(
        'git',
        args,
        {
          cwd: this.targetRoot,
          encoding: 'utf-8',
          maxBuffer: 64 * 1024 * 1024,
          ...(env ? { env: { ...process.env, ...env } } : {}),
        },
        (error, stdout) => {
          if (error) rejectCommand(error);
          else resolveCommand(stdout);
        },
      );
    });
  }

  private deleteBindings(scopeId: string): void {
    for (const [taskId, boundScope] of this.taskScopes) {
      if (boundScope === scopeId) this.taskScopes.delete(taskId);
    }
  }
}
