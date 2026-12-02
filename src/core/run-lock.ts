import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import type { Logger } from '../logging/logger.js';
import { ensureDir } from '../util/fs.js';

const CORRUPT_LOCK_GRACE_MS = 50;
const MAX_ACQUIRE_ATTEMPTS = 3;

type LockReadResult =
  | { kind: 'missing' }
  | { kind: 'valid'; metadata: Partial<MigrationRunLockMetadata>; dev?: number; ino?: number }
  | { kind: 'corrupt'; raw: string; mtimeMs?: number; dev?: number; ino?: number };

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

export interface MigrationRunLockMetadata {
  version: 1;
  projectName: string;
  runId: string;
  pid: number;
  hostname: string;
  acquiredAt: string;
  targetPath?: string;
}

/**
 * Resolve a path to a canonical form even when the leaf directory does not
 * exist yet by resolving the deepest existing ancestor via `realpath()`.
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

/**
 * Compute the shared canonical lock file path for a target directory so
 * different AAMF projects/runs cannot mutate the same target concurrently.
 */
export async function resolveCanonicalTargetLockPath(
  targetPath: string,
  lockRootDir?: string,
): Promise<{ canonicalTargetPath: string; lockPath: string }> {
  const canonicalTargetPath = await canonicalizeTargetPath(targetPath);
  const root = lockRootDir
    ?? process.env['AAMF_TARGET_LOCK_DIR']
    ?? join(tmpdir(), 'aamf-target-locks');
  const hash = createHash('sha256').update(canonicalTargetPath).digest('hex').slice(0, 32);
  return {
    canonicalTargetPath,
    lockPath: join(root, `${hash}.lock`),
  };
}

export class ActiveMigrationRunError extends Error {
  constructor(lockPath: string, metadata?: Partial<MigrationRunLockMetadata>) {
    const owner = metadata
      ? `project=${metadata.projectName ?? 'unknown'}, runId=${metadata.runId ?? 'unknown'}, pid=${metadata.pid ?? 'unknown'}, host=${metadata.hostname ?? 'unknown'}, acquiredAt=${metadata.acquiredAt ?? 'unknown'}`
      : 'unknown owner';
    const targetNote = metadata?.targetPath ? ` for target ${metadata.targetPath}` : '';
    super(`Migration directory${targetNote} is already locked by another active runtime (${owner}). Lock file: ${lockPath}`);
    this.name = 'ActiveMigrationRunError';
  }
}

export class MigrationRunLock {
  private acquired = false;

  constructor(
    private readonly lockPath: string,
    private readonly logger: Logger,
    private readonly projectName: string,
    private readonly runId: string,
    private readonly pid: number = process.pid,
    private readonly host: string = hostname(),
    private readonly targetPath?: string,
  ) {}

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

          let inspected = await this.inspectLockFile();

          if (inspected.kind === 'missing') {
            // Lock vanished between EEXIST and inspection; retry without unlinking.
            continue;
          }

          if (inspected.kind === 'corrupt') {
            const ageMs = inspected.mtimeMs !== undefined ? Date.now() - inspected.mtimeMs : Infinity;
            if (inspected.raw.trim().length === 0 || ageMs < CORRUPT_LOCK_GRACE_MS) {
              await sleep(CORRUPT_LOCK_GRACE_MS);
              inspected = await this.inspectLockFile();
              if (inspected.kind === 'missing') {
                continue;
              }
            }
          }

          if (inspected.kind === 'valid' && this.isActiveLock(inspected.metadata)) {
            throw new ActiveMigrationRunError(this.lockPath, inspected.metadata);
          }

          if (attempt === MAX_ACQUIRE_ATTEMPTS - 1) {
            throw new Error(`Failed to acquire migration run lock at ${this.lockPath}`);
          }

          if (inspected.kind === 'valid') {
            this.logger.warn(
              `Removing stale migration run lock held by runId=${inspected.metadata.runId ?? 'unknown'} pid=${inspected.metadata.pid ?? 'unknown'} at ${this.lockPath}`,
            );
          } else {
            this.logger.warn(`Removing unreadable migration run lock at ${this.lockPath}`);
          }
          if (await this.isSameLockInode(inspected.dev, inspected.ino)) {
            await rm(this.lockPath, { force: true });
          }
        }
      }
      throw new Error(`Failed to acquire migration run lock at ${this.lockPath}`);
    } finally {
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  async release(): Promise<void> {
    if (!this.acquired) return;
    this.acquired = false;

    const existing = await this.readLockFile();
    if (existing && !this.isOwnedByCurrentRun(existing)) {
      return;
    }

    await rm(this.lockPath, { force: true });
  }

  releaseSync(): void {
    if (!this.acquired) return;
    this.acquired = false;

    const existing = this.readLockFileSync();
    if (existing && !this.isOwnedByCurrentRun(existing)) {
      return;
    }

    rmSync(this.lockPath, { force: true });
  }

  private buildMetadata(): MigrationRunLockMetadata {
    return {
      version: 1,
      projectName: this.projectName,
      runId: this.runId,
      pid: this.pid,
      hostname: this.host,
      acquiredAt: new Date().toISOString(),
      ...(this.targetPath ? { targetPath: this.targetPath } : {}),
    };
  }

  private isActiveLock(metadata: Partial<MigrationRunLockMetadata>): boolean {
    if (metadata.hostname && metadata.hostname !== this.host) {
      return true;
    }
    if (typeof metadata.pid !== 'number' || !Number.isInteger(metadata.pid) || metadata.pid <= 0) {
      return false;
    }

    try {
      process.kill(metadata.pid, 0);
      return true;
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      return error.code === 'EPERM';
    }
  }

  private isOwnedByCurrentRun(metadata: Partial<MigrationRunLockMetadata>): boolean {
    return metadata.runId === this.runId && metadata.pid === this.pid;
  }

  private async isSameLockInode(dev?: number, ino?: number): Promise<boolean> {
    if (dev === undefined || ino === undefined) return true;
    try {
      const current = await stat(this.lockPath);
      return current.dev === dev && current.ino === ino;
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      return error.code !== 'ENOENT';
    }
  }

  private async inspectLockFile(): Promise<LockReadResult> {
    let raw: string;
    let mtimeMs: number | undefined;
    let dev: number | undefined;
    let ino: number | undefined;
    try {
      const st = await stat(this.lockPath);
      mtimeMs = st.mtimeMs;
      dev = st.dev;
      ino = st.ino;
      raw = await readFile(this.lockPath, 'utf-8');
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'ENOENT') {
        return { kind: 'missing' };
      }
      return { kind: 'corrupt', raw: '', mtimeMs, dev, ino };
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { kind: 'valid', metadata: parsed as Partial<MigrationRunLockMetadata>, dev, ino };
      }
      return { kind: 'corrupt', raw, mtimeMs, dev, ino };
    } catch {
      return { kind: 'corrupt', raw, mtimeMs, dev, ino };
    }
  }

  private async readLockFile(): Promise<Partial<MigrationRunLockMetadata> | undefined> {
    const result = await this.inspectLockFile();
    return result.kind === 'valid' ? result.metadata : undefined;
  }

  private readLockFileSync(): Partial<MigrationRunLockMetadata> | undefined {
    try {
      const raw = readFileSync(this.lockPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Partial<MigrationRunLockMetadata>;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
}