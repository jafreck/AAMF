/**
 * Disposable detached Git worktree pool and immutable CoW build-cache seed store.
 *
 * All leases live strictly under `<stateDir>/worktrees/<runId>/<leaseId>/`.
 * Never prunes or mutates worktrees belonging to the operator or other runs.
 *
 * @module workspace/worktree-pool
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import pLimit from 'p-limit';
import type { LanguageCacheSeed } from '../languages/types.js';

const execFileAsync = promisify(execFile);
const ignore = (): undefined => undefined;
const emptyList = (): string[] => [];

async function safeLstat(p: string) {
  return lstat(p).catch(ignore);
}

async function safeReaddir(p: string): Promise<string[]> {
  return readdir(p).catch(emptyList);
}

async function safeRealpath(p: string): Promise<string | undefined> {
  return realpath(p).catch(ignore);
}

async function safeRm(p: string): Promise<void> {
  await rm(p, { recursive: true, force: true }).catch(ignore);
}

export interface WorktreePoolOptions {
  readonly gitDir: string;
  readonly stateDir: string;
  readonly runId: string;
}

export interface AcquireWorktreeOptions {
  readonly leaseId?: string;
  readonly cacheSeed?: LanguageCacheSeed;
  readonly cacheKey?: string;
}

export interface WorktreeLease {
  readonly leaseId: string;
  /** Path to the detached Git checkout directory (`<leaseRoot>/tree`). */
  readonly path: string;
  /** Parent directory holding `tree/` and optional `cache/`. */
  readonly leaseRoot: string;
  readonly baseCommit: string;
  readonly cacheDir?: string;
  readonly env: Record<string, string>;
  release(): Promise<void>;
}

export interface CacheKeyInput {
  readonly toolchainVersion: string;
  readonly lockfileHashes: Readonly<Record<string, string>>;
  readonly buildProfile: string;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Deterministically compute the immutable CoW cache seed key from toolchain
 * version, lockfile content hashes, and build profile.
 */
export function computeCacheSeedKey(input: CacheKeyInput): string {
  const sortedLockfiles = Object.fromEntries(
    Object.entries(input.lockfileHashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const payload = JSON.stringify({
    toolchainVersion: input.toolchainVersion,
    lockfileHashes: sortedLockfiles,
    buildProfile: input.buildProfile,
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Hash each existing lockfile listed in `lockfiles` relative to `worktreeDir`.
 */
export async function hashLockfiles(
  worktreeDir: string,
  lockfiles: readonly string[],
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const name of lockfiles) {
    const filePath = join(worktreeDir, name);
    try {
      const content = await readFile(filePath);
      hashes[name] = createHash('sha256').update(content).digest('hex');
    } catch {
      // Missing optional lockfile contributes no entry.
    }
  }
  return hashes;
}

/**
 * Validate and sanitize a privately cloned seed tree top-down:
 * rejects symlinks, special files, hard links (`nlink > 1`), and special
 * permission bits (setuid/setgid/sticky), and normalizes directory/file modes.
 */
export async function sanitizeClonedSeedTree(root: string): Promise<boolean> {
  const rootInfo = await safeLstat(root);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return false;
  await chmod(root, 0o700);
  const entries = await readdir(root);
  for (const name of entries) {
    const entryPath = join(root, name);
    const info = await safeLstat(entryPath);
    if (!info || info.isSymbolicLink()) return false;
    if ((info.mode & 0o7000) !== 0) return false;
    if (info.isDirectory()) {
      if (!(await sanitizeClonedSeedTree(entryPath))) return false;
    } else if (info.isFile()) {
      if (info.nlink > 1) return false;
      const desiredMode = (info.mode & 0o100) !== 0 ? 0o700 : 0o600;
      if ((info.mode & 0o777) !== desiredMode) {
        await chmod(entryPath, desiredMode);
      }
    } else {
      return false;
    }
  }
  return true;
}

async function hasDisallowedSeedEntries(root: string): Promise<boolean> {
  const entries = await readdir(root);
  for (const name of entries) {
    const entryPath = join(root, name);
    const info = await safeLstat(entryPath);
    if (!info || info.isSymbolicLink() || (info.mode & 0o7000) !== 0) return true;
    if (info.isDirectory()) {
      if ((info.mode & 0o700) !== 0o700) return true;
      if (await hasDisallowedSeedEntries(entryPath)) return true;
    } else if (info.isFile()) {
      if (info.nlink > 1) return true;
    } else {
      return true;
    }
  }
  return false;
}

async function makeTreeRemovable(root: string): Promise<void> {
  const info = await safeLstat(root);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
  await chmod(root, 0o700).catch(ignore);
  for (const name of await safeReaddir(root)) {
    await makeTreeRemovable(join(root, name));
  }
}

async function assertCanonicalRealDir(dir: string): Promise<boolean> {
  const info = await safeLstat(dir);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  return (await safeRealpath(dir)) === dir;
}

async function cloneDirCow(src: string, dest: string): Promise<boolean> {
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('/bin/cp', ['-cRP', `${src}/.`, dest], { timeout: 30_000 });
      return true;
    }
    if (process.platform === 'linux') {
      await execFileAsync(
        '/bin/cp',
        ['--reflink=always', '-RP', '--preserve=timestamps', `${src}/.`, dest],
        { timeout: 30_000 },
      );
      return true;
    }
  } catch {
    // Filesystem may not support APFS clones or reflinks; fall back to cold build.
  }
  return false;
}

export class WorktreePool {
  readonly gitDir: string;
  readonly stateDir: string;
  readonly runId: string;
  readonly runWorktreesDir: string;
  readonly cacheSeedsDir: string;
  private readonly activeLeases = new Set<string>();
  private readonly seedLocks = new Map<string, ReturnType<typeof pLimit>>();
  private readonly gitWorktreeLock = pLimit(1);

  constructor(options: WorktreePoolOptions) {
    this.gitDir = resolve(options.gitDir);
    this.stateDir = resolve(options.stateDir);
    this.runId = options.runId;
    this.runWorktreesDir = join(this.stateDir, 'worktrees', this.runId);
    this.cacheSeedsDir = join(this.stateDir, 'cache-seeds');
  }

  /**
   * Acquire a disposable detached Git worktree lease at `baseCommit` under
   * `<stateDir>/worktrees/<runId>/<leaseId>/`.
   */
  async acquire(baseCommit: string, options?: AcquireWorktreeOptions): Promise<WorktreeLease> {
    const leaseId = options?.leaseId ?? `lease-${randomUUID().slice(0, 12)}`;
    if (!/^[A-Za-z0-9._-]+$/.test(leaseId)) {
      throw new Error(`Invalid worktree leaseId: ${leaseId}`);
    }

    await mkdir(this.runWorktreesDir, { recursive: true, mode: 0o700 });
    const leaseRoot = join(this.runWorktreesDir, leaseId);
    const checkoutPath = join(leaseRoot, `wt-${leaseId}`);
    await mkdir(leaseRoot, { recursive: true, mode: 0o700 });

    this.activeLeases.add(leaseId);
    try {
      await this.gitWorktreeLock(() =>
        this.runGit(['worktree', 'add', '--detach', '--force', checkoutPath, baseCommit]),
      );

      const env: Record<string, string> = {};
      let cacheDir: string | undefined;

      if (options?.cacheSeed) {
        cacheDir = join(leaseRoot, 'cache', options.cacheSeed.seedSubdir);
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        if (options.cacheKey) {
          await this.seedPrivateCache(options.cacheSeed, options.cacheKey, cacheDir);
        }
        env[options.cacheSeed.envVar] = cacheDir;
      }

      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        try {
          await this.removeSingleWorktree(leaseRoot, checkoutPath);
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
        release,
      };
    } catch (err) {
      this.activeLeases.delete(leaseId);
      await this.removeSingleWorktree(leaseRoot, checkoutPath).catch(ignore);
      throw err;
    }
  }

  /**
   * Promote a verified Stage 2 / Unit Gate private cache directory into the
   * immutable CoW cache seed store. Sanitizes the cloned tree and strips
   * lockfiles (e.g. `.cargo-lock`) before publishing atomically.
   */
  async promoteSeed(
    sourceCacheDir: string,
    cacheKey: string,
    cacheSeed: LanguageCacheSeed,
  ): Promise<boolean> {
    const resolvedSource = (await safeRealpath(sourceCacheDir)) ?? resolve(sourceCacheDir);
    if (!(await assertCanonicalRealDir(resolvedSource))) return false;

    const subdirRoot = join(this.cacheSeedsDir, cacheSeed.seedSubdir);
    await mkdir(subdirRoot, { recursive: true, mode: 0o700 });
    const seedPath = join(subdirRoot, cacheKey);

    return this.getSeedLock(seedPath)(async () => {
      const entries = await safeReaddir(resolvedSource);
      if (entries.length === 0) return false;

      const tmpDir = join(subdirRoot, `${cacheKey}.tmp-${randomUUID().slice(0, 8)}`);
      const oldDir = join(subdirRoot, `${cacheKey}.old-${randomUUID().slice(0, 8)}`);
      await mkdir(tmpDir, { mode: 0o700 });
      try {
        const cloned = await cloneDirCow(resolvedSource, tmpDir);
        if (!cloned) {
          await makeTreeRemovable(tmpDir);
          await safeRm(tmpDir);
          return false;
        }
        const safe = await sanitizeClonedSeedTree(tmpDir).catch(() => false);
        if (!safe) {
          await makeTreeRemovable(tmpDir);
          await safeRm(tmpDir);
          return false;
        }
        await this.stripSeedPaths(tmpDir, cacheSeed.stripPaths);

        const existing = await safeLstat(seedPath);
        if (existing) {
          await rename(seedPath, oldDir);
        }
        try {
          await rename(tmpDir, seedPath);
        } catch (err) {
          if (existing) await rename(oldDir, seedPath).catch(ignore);
          throw err;
        }
        if (existing) {
          await makeTreeRemovable(oldDir);
          await safeRm(oldDir);
        }
        return true;
      } catch {
        await makeTreeRemovable(tmpDir);
        await safeRm(tmpDir);
        return false;
      }
    });
  }

  /**
   * Remove only orphaned leases inside `<stateDir>/worktrees/<runId>/` and
   * their matching admin entries under `<gitDir>/worktrees/`. Never prunes or
   * modifies operator worktrees or worktrees belonging to other runs.
   */
  async cleanupOrphans(): Promise<number> {
    let removed = 0;

    // 1. Remove inactive lease directories inside `<stateDir>/worktrees/<runId>/`.
    for (const leaseId of await safeReaddir(this.runWorktreesDir)) {
      if (this.activeLeases.has(leaseId)) continue;
      const leaseRoot = join(this.runWorktreesDir, leaseId);
      const uniquePath = join(leaseRoot, `wt-${leaseId}`);
      const checkoutPath = (await safeLstat(uniquePath)) ? uniquePath : join(leaseRoot, 'tree');
      await this.removeSingleWorktree(leaseRoot, checkoutPath);
      removed += 1;
    }

    // 2. Clean up stale `<gitDir>/worktrees/<name>` admin dirs pointing strictly
    //    into `<stateDir>/worktrees/<runId>/` for non-active leases.
    await this.gitWorktreeLock(async () => {
      const realRunDir = (await safeRealpath(this.runWorktreesDir)) ?? this.runWorktreesDir;
      const adminRoot = join(this.gitDir, 'worktrees');
      for (const name of await safeReaddir(adminRoot)) {
        const adminDir = join(adminRoot, name);
        const rawPointer = await readFile(join(adminDir, 'gitdir'), 'utf-8').catch(ignore);
        if (!rawPointer) continue;
        const target = resolve(adminDir, rawPointer.trim());
        if (!isInside(this.runWorktreesDir, target) && !isInside(realRunDir, target)) {
          continue; // Belongs to operator or another run — NEVER touch.
        }
        const rel = isInside(realRunDir, target)
          ? relative(realRunDir, target)
          : relative(this.runWorktreesDir, target);
        const leaseId = rel.split(sep)[0];
        if (leaseId && this.activeLeases.has(leaseId)) continue;
        await makeTreeRemovable(adminDir);
        await safeRm(adminDir);
        removed += 1;
      }
    });

    return removed;
  }

  // ─── Internal Helpers ─────────────────────────────────────────────────────

  private async seedPrivateCache(
    cacheSeed: LanguageCacheSeed,
    cacheKey: string,
    destDir: string,
  ): Promise<void> {
    const seedPath = join(this.cacheSeedsDir, cacheSeed.seedSubdir, cacheKey);
    const realSeed = await safeRealpath(seedPath);
    const realDest = await safeRealpath(destDir);
    if (!realSeed || !realDest) return;

    await this.getSeedLock(seedPath)(async () => {
      if (!(await assertCanonicalRealDir(realSeed))) return;
      if (!(await assertCanonicalRealDir(realDest))) return;
      const entries = await safeReaddir(realSeed);
      if (entries.length === 0) return;
      if (await hasDisallowedSeedEntries(realSeed).catch(() => true)) return;

      const cloned = await cloneDirCow(realSeed, realDest);
      if (cloned) {
        await this.stripSeedPaths(realDest, cacheSeed.stripPaths);
      } else {
        for (const child of await safeReaddir(realDest)) {
          await safeRm(join(realDest, child));
        }
      }
    });
  }

  private async stripSeedPaths(root: string, stripPaths?: readonly string[]): Promise<void> {
    for (const rel of stripPaths ?? []) {
      const target = resolve(root, rel);
      if (!isInside(root, target)) continue;
      await safeRm(target);
    }
  }

  private async removeSingleWorktree(leaseRoot: string, checkoutPath: string): Promise<void> {
    if (!isInside(this.runWorktreesDir, leaseRoot)) {
      throw new Error(`Refusing to remove worktree outside run pool: ${leaseRoot}`);
    }
    await this.gitWorktreeLock(async () => {
      await this.runGit(['worktree', 'remove', '--force', checkoutPath]).catch(ignore);

      const realLeaseRoot = (await safeRealpath(leaseRoot)) ?? leaseRoot;
      const adminRoot = join(this.gitDir, 'worktrees');
      for (const name of await safeReaddir(adminRoot)) {
        const adminDir = join(adminRoot, name);
        const pointer = await readFile(join(adminDir, 'gitdir'), 'utf-8').catch(ignore);
        if (!pointer) continue;
        const target = resolve(adminDir, pointer.trim());
        if (isInside(leaseRoot, target) || isInside(realLeaseRoot, target)) {
          await makeTreeRemovable(adminDir);
          await safeRm(adminDir);
        }
      }
    });

    await makeTreeRemovable(leaseRoot);
    await safeRm(leaseRoot);
  }

  private getSeedLock(key: string): ReturnType<typeof pLimit> {
    let lock = this.seedLocks.get(key);
    if (!lock) {
      lock = pLimit(1);
      this.seedLocks.set(key, lock);
    }
    return lock;
  }

  private async runGit(args: readonly string[]): Promise<string> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
    };
    const { stdout } = await execFileAsync('git', [`--git-dir=${this.gitDir}`, ...args], {
      env,
      encoding: 'utf-8',
    });
    return stdout;
  }
}
