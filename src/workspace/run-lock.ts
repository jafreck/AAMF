/**
 * Single-process exclusive locking for AAMF run state directories and
 * canonical target repositories.
 *
 * Uses atomic temp-file creation (`wx`) + hard `link()` for race-free
 * acquisition, PID liveness checks for stale-lock recovery, and inode
 * verification before unlinking stale locks.
 *
 * @module workspace/run-lock
 */

import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { link, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Logger } from '../logging/logger.js';
import { bestEffortCleanup } from '../util/error-policy.js';
import { ensureDir } from '../util/fs.js';

const MAX_ACQUIRE_ATTEMPTS = 3;
const execFileAsync = promisify(execFile);

const RunLockMetadataSchema = z.object({
  version: z.literal(1),
  projectName: z.string().min(1),
  runId: z.string().min(1),
  pid: z.number().int().positive(),
  hostname: z.string().min(1),
  acquiredAt: z.string().min(1),
  targetPath: z.string().optional(),
  lockId: z.string().optional(),
}).passthrough();

function parseRunLockMetadata(raw: string): RunLockMetadata | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const checked = RunLockMetadataSchema.safeParse(parsed);
  return checked.success ? checked.data : undefined;
}

export interface RunLockMetadata {
  readonly version: 1;
  readonly projectName: string;
  readonly runId: string;
  readonly pid: number;
  readonly hostname: string;
  readonly acquiredAt: string;
  readonly lockId?: string;
  readonly targetPath?: string;
}

export interface RunLockOptions {
  readonly lockPath: string;
  readonly projectName: string;
  readonly runId: string;
  readonly pid?: number;
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly targetPath?: string;
  readonly logger?: Pick<Logger, 'warn' | 'debug'>;
}

export interface RunLockSetOptions {
  readonly stateDir: string;
  readonly targetPath: string;
  readonly projectName: string;
  readonly runId: string;
  readonly targetLockDir?: string;
  readonly pid?: number;
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly findRepositoryRoot?: (canonicalTargetPath: string) => Promise<string | undefined>;
  readonly logger?: Pick<Logger, 'warn' | 'debug'>;
}

type LockReadResult =
  | { kind: 'missing' }
  | { kind: 'valid'; metadata: RunLockMetadata; dev: number; ino: number }
  | { kind: 'corrupt' };

export type RunLockInspection =
  | { readonly state: 'missing' }
  | { readonly state: 'active'; readonly metadata: Partial<RunLockMetadata> }
  | { readonly state: 'stale'; readonly metadata: Partial<RunLockMetadata> }
  | { readonly state: 'corrupt' };

export interface InspectRunLockOptions {
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    return error.code !== 'ESRCH';
  }
}

export function isActiveRunLockMetadata(
  metadata: Partial<RunLockMetadata>,
  localHostname: string = hostname(),
  checkPidAlive: (pid: number) => boolean = isPidAlive,
): boolean {
  if (metadata.hostname && metadata.hostname !== localHostname) {
    return true;
  }
  if (typeof metadata.pid !== 'number') {
    return false;
  }
  return checkPidAlive(metadata.pid);
}

/**
 * Strictly read-only inspection of a run lock file to determine whether a
 * migration process currently holds it, crashed with a stale lock, or has
 * cleanly released it.
 */
export async function inspectRunLock(
  lockPath: string,
  options: InspectRunLockOptions = {},
): Promise<RunLockInspection> {
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf-8');
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === 'ENOENT') return { state: 'missing' };
    return { state: 'corrupt' };
  }

  const metadata = parseRunLockMetadata(raw);
  if (!metadata) {
    return { state: 'corrupt' };
  }

  const localHost = options.hostname ?? hostname();
  const checkPid = options.isPidAlive ?? isPidAlive;
  return isActiveRunLockMetadata(metadata, localHost, checkPid)
    ? { state: 'active', metadata }
    : { state: 'stale', metadata };
}

/**
 * Resolve a path to a canonical form even when leaf segments do not exist yet
 * by resolving the deepest existing ancestor via `realpath()`.
 */
export async function canonicalizeTargetPath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = await realpath(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.push(current.slice(parent.length).replace(/^[/\\]+/, ''));
      current = parent;
    }
  }
}

async function findGitRepositoryRoot(canonicalTargetPath: string): Promise<string | undefined> {
  try {
    // Explicitly address the target's Git directory; discovery can select the enclosing checkout.
    const { stdout } = await execFileAsync('git', [`--git-dir=${join(canonicalTargetPath, '.git')}`, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    const common = stdout.trim();
    return common.endsWith('/.git') || common.endsWith('\\.git') ? dirname(common) : await realpath(common);
  } catch {
    return undefined;
  }
}

/**
 * Compute the canonical cross-run lock file path for a target repository so
 * concurrent AAMF runs cannot mutate the same target repository.
 */
export async function resolveCanonicalTargetLockPath(
  targetPath: string,
  lockRootDir?: string,
  findRepositoryRoot = findGitRepositoryRoot,
): Promise<{ canonicalTargetPath: string; lockPath: string }> {
  const canonicalTargetPath = await canonicalizeTargetPath(targetPath);
  const repositoryRoot = await findRepositoryRoot(canonicalTargetPath) ?? canonicalTargetPath;
  const root = lockRootDir
    ?? process.env['AAMF_TARGET_LOCK_DIR']
    ?? join(tmpdir(), 'aamf-target-locks');
  const hash = createHash('sha256').update(repositoryRoot).digest('hex').slice(0, 32);
  return {
    canonicalTargetPath,
    lockPath: join(root, `${hash}.lock`),
  };
}

export class ActiveRunLockError extends Error {
  readonly lockPath: string;
  readonly metadata?: Partial<RunLockMetadata>;

  constructor(lockPath: string, metadata?: Partial<RunLockMetadata>) {
    const owner = metadata
      ? `project=${metadata.projectName ?? 'unknown'}, runId=${metadata.runId ?? 'unknown'}, pid=${metadata.pid ?? 'unknown'}, host=${metadata.hostname ?? 'unknown'}, acquiredAt=${metadata.acquiredAt ?? 'unknown'}`
      : 'unknown owner';
    const targetNote = metadata?.targetPath ? ` for target ${metadata.targetPath}` : '';
    super(`Workspace${targetNote} is already locked by another active process (${owner}). Lock file: ${lockPath}`);
    this.name = 'ActiveRunLockError';
    this.lockPath = lockPath;
    this.metadata = metadata;
  }
}

export class RunLock {
  private acquired = false;
  private readonly lockId = randomUUID();
  readonly lockPath: string;
  private readonly projectName: string;
  private readonly runId: string;
  private readonly pid: number;
  private readonly host: string;
  private readonly checkPidAlive: (pid: number) => boolean;
  private readonly targetPath?: string;
  private readonly logger?: Pick<Logger, 'warn' | 'debug'>;

  constructor(options: RunLockOptions) {
    this.lockPath = options.lockPath;
    this.projectName = options.projectName;
    this.runId = options.runId;
    this.pid = options.pid ?? process.pid;
    this.host = options.hostname ?? hostname();
    this.checkPidAlive = options.isPidAlive ?? isPidAlive;
    this.targetPath = options.targetPath;
    this.logger = options.logger;
  }

  isAcquired(): boolean {
    return this.acquired;
  }

  async acquire(): Promise<void> {
    if (this.acquired) return;

    await ensureDir(dirname(this.lockPath));
    const tmpPath = `${this.lockPath}.${this.pid}.${randomUUID()}.tmp`;
    const payload = JSON.stringify(this.buildMetadata(), null, 2) + '\n';

    await writeFile(tmpPath, payload, { encoding: 'utf-8', flag: 'wx' });
    try {
      for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
        try {
          await link(tmpPath, this.lockPath);
          this.acquired = true;
          return;
        } catch (err) {
          const error = err as NodeJS.ErrnoException;
          if (error.code !== 'EEXIST') throw err;

          await this.reclaimStaleLock(tmpPath);
        }
      }
      throw new Error(`Failed to acquire run lock at ${this.lockPath}`);
    } finally {
      await bestEffortCleanup(`unlink temp lock file ${tmpPath}`, () => unlink(tmpPath), this.logger);
    }
  }

  private async reclaimStaleLock(tmpPath: string): Promise<void> {
    const initial = await this.inspectLockFile();
    if (initial.kind === 'missing') return;
    this.assertReclaimable(initial);
    // Serialize the check-and-unlink: two reclaimers must not unlink a successor's lock.
    const guard = `${this.lockPath}.reclaim`;
    try {
      await link(tmpPath, guard);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new Error(`Cannot verify lock recovery at ${guard}. Verify the writers have stopped before removing it.`);
    }
    try {
      const current = await this.inspectLockFile();
      if (current.kind === 'missing') return;
      this.assertReclaimable(current);
      if (current.kind === 'valid' && await this.isSameLockInode(current.dev, current.ino)) {
        this.logger?.warn(`Removing stale run lock held by pid=${current.metadata.pid} at ${this.lockPath}`);
        await unlink(this.lockPath);
      }
    } finally {
      await unlink(guard);
    }
  }

  private assertReclaimable(inspected: Exclude<LockReadResult, { kind: 'missing' }>): void {
    if (inspected.kind === 'corrupt') {
      throw new Error(`Cannot verify the owner of ${this.lockPath}. Verify the old writer has stopped before removing the lock.`);
    }
    if (this.isActiveLock(inspected.metadata)) throw new ActiveRunLockError(this.lockPath, inspected.metadata);
  }

  async release(): Promise<void> {
    if (!this.acquired) return;
    this.acquired = false;

    const existing = await this.readLockFile();
    if (!existing || !this.isOwnedByCurrentRun(existing)) return;
    await rm(this.lockPath, { force: true });
  }

  releaseSync(): void {
    if (!this.acquired) return;
    this.acquired = false;

    const existing = this.readLockFileSync();
    if (!existing || !this.isOwnedByCurrentRun(existing)) return;
    rmSync(this.lockPath, { force: true });
  }

  private buildMetadata(): RunLockMetadata {
    return {
      version: 1,
      lockId: this.lockId,
      projectName: this.projectName,
      runId: this.runId,
      pid: this.pid,
      hostname: this.host,
      acquiredAt: new Date().toISOString(),
      ...(this.targetPath !== undefined ? { targetPath: this.targetPath } : {}),
    };
  }

  private isActiveLock(metadata: Partial<RunLockMetadata>): boolean {
    return isActiveRunLockMetadata(metadata, this.host, this.checkPidAlive);
  }

  private isOwnedByCurrentRun(metadata: Partial<RunLockMetadata>): boolean {
    return metadata.lockId === this.lockId;
  }

  private async isSameLockInode(dev: number, ino: number): Promise<boolean> {
    try {
      const current = await stat(this.lockPath);
      return current.dev === dev && current.ino === ino;
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'ENOENT') return false;
      throw err;
    }
  }

  private async inspectLockFile(): Promise<LockReadResult> {
    let raw: string;
    let dev: number;
    let ino: number;
    try {
      const st = await stat(this.lockPath);
      dev = st.dev;
      ino = st.ino;
      raw = await readFile(this.lockPath, 'utf-8');
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'corrupt' };
    }

    const metadata = parseRunLockMetadata(raw);
    if (metadata) {
      return { kind: 'valid', metadata, dev, ino };
    }
    return { kind: 'corrupt' };
  }

  private async readLockFile(): Promise<Partial<RunLockMetadata> | undefined> {
    const result = await this.inspectLockFile();
    return result.kind === 'valid' ? result.metadata : undefined;
  }

  private readLockFileSync(): Partial<RunLockMetadata> | undefined {
    try {
      return parseRunLockMetadata(readFileSync(this.lockPath, 'utf-8'));
    } catch {
      return undefined;
    }
  }
}

/**
 * Holds both the run-local `<stateDir>/run.lock` and the canonical target
 * repository lock, guaranteeing rollback if the second acquisition fails.
 */
export class RunLockSet {
  readonly stateLock: RunLock;
  readonly targetLock: RunLock;
  readonly canonicalTargetPath: string;

  private constructor(stateLock: RunLock, targetLock: RunLock, canonicalTargetPath: string) {
    this.stateLock = stateLock;
    this.targetLock = targetLock;
    this.canonicalTargetPath = canonicalTargetPath;
  }

  static async acquire(options: RunLockSetOptions): Promise<RunLockSet> {
    const { canonicalTargetPath, lockPath: targetLockPath } = await resolveCanonicalTargetLockPath(
      options.targetPath,
      options.targetLockDir,
      options.findRepositoryRoot,
    );
    const stateLock = new RunLock({
      lockPath: join(resolve(options.stateDir), 'run.lock'),
      projectName: options.projectName,
      runId: options.runId,
      pid: options.pid,
      hostname: options.hostname,
      isPidAlive: options.isPidAlive,
      targetPath: canonicalTargetPath,
      logger: options.logger,
    });
    const targetLock = new RunLock({
      lockPath: targetLockPath,
      projectName: options.projectName,
      runId: options.runId,
      pid: options.pid,
      hostname: options.hostname,
      isPidAlive: options.isPidAlive,
      targetPath: canonicalTargetPath,
      logger: options.logger,
    });

    await stateLock.acquire();
    try {
      await targetLock.acquire();
    } catch (err) {
      await bestEffortCleanup(
        `release state lock after target lock failure`,
        () => stateLock.release(),
        options.logger,
      );
      throw err;
    }
    return new RunLockSet(stateLock, targetLock, canonicalTargetPath);
  }

  async release(): Promise<void> {
    await this.targetLock.release();
    await this.stateLock.release();
  }

  releaseSync(): void {
    this.targetLock.releaseSync();
    this.stateLock.releaseSync();
  }
}
