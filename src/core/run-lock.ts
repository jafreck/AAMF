import { createHash } from 'node:crypto';
import { open, readFile, realpath, rm } from 'node:fs/promises';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import type { Logger } from '../logging/logger.js';
import { ensureDir } from '../util/fs.js';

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

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(this.lockPath, 'wx');
        try {
          await handle.writeFile(JSON.stringify(this.buildMetadata(), null, 2) + '\n', 'utf-8');
        } finally {
          await handle.close();
        }
        this.acquired = true;
        return;
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        if (error.code !== 'EEXIST') throw err;

        const existing = await this.readLockFile();
        if (existing && this.isActiveLock(existing)) {
          throw new ActiveMigrationRunError(this.lockPath, existing);
        }

        if (attempt === 1) {
          throw new Error(`Failed to acquire migration run lock at ${this.lockPath}`);
        }

        if (existing) {
          this.logger.warn(
            `Removing stale migration run lock held by runId=${existing.runId ?? 'unknown'} pid=${existing.pid ?? 'unknown'} at ${this.lockPath}`,
          );
        } else {
          this.logger.warn(`Removing unreadable migration run lock at ${this.lockPath}`);
        }
        await rm(this.lockPath, { force: true });
      }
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

  private async readLockFile(): Promise<Partial<MigrationRunLockMetadata> | undefined> {
    try {
      const raw = await readFile(this.lockPath, 'utf-8');
      return JSON.parse(raw) as Partial<MigrationRunLockMetadata>;
    } catch {
      return undefined;
    }
  }

  private readLockFileSync(): Partial<MigrationRunLockMetadata> | undefined {
    try {
      const raw = readFileSync(this.lockPath, 'utf-8');
      return JSON.parse(raw) as Partial<MigrationRunLockMetadata>;
    } catch {
      return undefined;
    }
  }
}