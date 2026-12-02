import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ActiveMigrationRunError,
  MigrationRunLock,
  resolveCanonicalTargetLockPath,
} from '../../src/core/run-lock.js';
import { createSilentLogger } from '../helpers/mocks.js';

let tempDir: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe('ActiveMigrationRunError', () => {
  it('formats error message with partial and omitted metadata', () => {
    const withoutMeta = new ActiveMigrationRunError('/tmp/run.lock');
    expect(withoutMeta.name).toBe('ActiveMigrationRunError');
    expect(withoutMeta.message).toContain('unknown owner');

    const withPartialMeta = new ActiveMigrationRunError('/tmp/run.lock', {});
    expect(withPartialMeta.message).toContain('runId=unknown');
    expect(withPartialMeta.message).toContain('pid=unknown');
    expect(withPartialMeta.message).toContain('host=unknown');
    expect(withPartialMeta.message).toContain('acquiredAt=unknown');
  });
});

describe('MigrationRunLock', () => {
  it('acquires, ignores redundant acquire, and releases owned lock', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-'));
    const lockPath = join(tempDir, 'state', 'run.lock');
    const logger = createSilentLogger(tempDir);
    const lock = new MigrationRunLock(lockPath, logger, 'proj', 'run-1', process.pid, 'host-a');

    await lock.acquire();
    // Second acquire is a no-op
    await lock.acquire();

    const metadata = JSON.parse(await readFile(lockPath, 'utf-8'));
    expect(metadata.runId).toBe('run-1');
    expect(metadata.pid).toBe(process.pid);
    expect(metadata.hostname).toBe('host-a');

    await lock.release();
    // Second release is a no-op
    await lock.release();
    await expect(readFile(lockPath, 'utf-8')).rejects.toThrow();
  });

  it('rejects when another active process or host holds the lock', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-'));
    const lockPath = join(tempDir, 'run.lock');
    const logger = createSilentLogger(tempDir);

    const first = new MigrationRunLock(lockPath, logger, 'proj', 'run-1', process.pid, 'host-a');
    await first.acquire();

    // Same host, live PID
    const secondSameHost = new MigrationRunLock(lockPath, logger, 'proj', 'run-2', process.pid, 'host-a');
    await expect(secondSameHost.acquire()).rejects.toBeInstanceOf(ActiveMigrationRunError);

    // Different host (always treated as active without calling process.kill)
    const secondOtherHost = new MigrationRunLock(lockPath, logger, 'proj', 'run-3', process.pid, 'host-b');
    await expect(secondOtherHost.acquire()).rejects.toBeInstanceOf(ActiveMigrationRunError);

    await first.release();
  });

  it('treats EPERM from process.kill as an active lock', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-'));
    const lockPath = join(tempDir, 'run.lock');
    const logger = createSilentLogger(tempDir);
    await writeFile(lockPath, JSON.stringify({
      version: 1,
      projectName: 'proj',
      runId: 'other-run',
      pid: 999999,
      hostname: 'host-a',
      acquiredAt: new Date().toISOString(),
    }));

    vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });

    const lock = new MigrationRunLock(lockPath, logger, 'proj', 'run-2', process.pid, 'host-a');
    await expect(lock.acquire()).rejects.toBeInstanceOf(ActiveMigrationRunError);
  });

  it('removes stale lock with dead or invalid PID and acquires on retry', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-'));
    const lockPath = join(tempDir, 'run.lock');
    const logger = createSilentLogger(tempDir);
    const warnSpy = vi.spyOn(logger, 'warn');

    // Invalid PID (<= 0)
    await writeFile(lockPath, JSON.stringify({ hostname: 'host-a', pid: 0 }));
    const lock1 = new MigrationRunLock(lockPath, logger, 'proj', 'run-1', process.pid, 'host-a');
    await lock1.acquire();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Removing stale migration run lock'));
    await lock1.release();

    // Dead PID (ESRCH)
    await writeFile(lockPath, JSON.stringify({ hostname: 'host-a', pid: 999999, runId: 'dead-run' }));
    vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    const lock2 = new MigrationRunLock(lockPath, logger, 'proj', 'run-2', process.pid, 'host-a');
    await lock2.acquire();
    await lock2.release();
  });

  it('removes unreadable corrupt lock file and acquires on retry', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-'));
    const lockPath = join(tempDir, 'run.lock');
    const logger = createSilentLogger(tempDir);
    const warnSpy = vi.spyOn(logger, 'warn');

    await writeFile(lockPath, '{not-valid-json');
    const lock = new MigrationRunLock(lockPath, logger, 'proj', 'run-1', process.pid, 'host-a');
    await lock.acquire();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Removing unreadable migration run lock'));
    await lock.release();
  });

  it('release and releaseSync skip deleting a lock owned by another run and handle missing files', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-'));
    const lockPath = join(tempDir, 'run.lock');
    const logger = createSilentLogger(tempDir);

    const lockA = new MigrationRunLock(lockPath, logger, 'proj', 'run-a', process.pid, 'host-a');
    await lockA.acquire();

    // Overwrite lock file as if another run took ownership
    const otherPayload = JSON.stringify({ runId: 'run-other', pid: process.pid + 1, hostname: 'host-a' });
    await writeFile(lockPath, otherPayload);

    await lockA.release();
    // Must preserve the other owner's lock file
    expect(await readFile(lockPath, 'utf-8')).toBe(otherPayload);

    // Also verify releaseSync preserves another owner's lock file
    await rm(lockPath, { force: true });
    const lockB = new MigrationRunLock(lockPath, logger, 'proj', 'run-b', process.pid, 'host-a');
    await lockB.acquire();
    await writeFile(lockPath, otherPayload);
    lockB.releaseSync();
    expect(await readFile(lockPath, 'utf-8')).toBe(otherPayload);

    // releaseSync when not acquired is a no-op
    lockB.releaseSync();

    // releaseSync deletes owned lock file and tolerates unreadable/missing file
    await rm(lockPath, { force: true });
    const lockC = new MigrationRunLock(lockPath, logger, 'proj', 'run-c', process.pid, 'host-a');
    await lockC.acquire();
    lockC.releaseSync();
    await expect(readFile(lockPath, 'utf-8')).rejects.toThrow();

    const lockD = new MigrationRunLock(lockPath, logger, 'proj', 'run-d', process.pid, 'host-a');
    await lockD.acquire();
    await rm(lockPath, { force: true });
    expect(() => lockD.releaseSync()).not.toThrow();
  });

  it('prevents different projects from mutating the same canonical target directory concurrently (including via symlinks)', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-target-lock-'));
    const lockRoot = join(tempDir, 'locks');
    const realTarget = join(tempDir, 'real-target');
    const symlinkTarget = join(tempDir, 'link-target');
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, symlinkTarget);

    const logger = createSilentLogger(tempDir);
    const resolvedA = await resolveCanonicalTargetLockPath(realTarget, lockRoot);
    const resolvedB = await resolveCanonicalTargetLockPath(symlinkTarget, lockRoot);
    expect(resolvedA.lockPath).toBe(resolvedB.lockPath);
    expect(resolvedA.canonicalTargetPath).toBe(resolvedB.canonicalTargetPath);

    const projectALock = new MigrationRunLock(
      resolvedA.lockPath, logger, 'project-alpha', 'run-a', process.pid, 'host-a', resolvedA.canonicalTargetPath,
    );
    const projectBLock = new MigrationRunLock(
      resolvedB.lockPath, logger, 'project-beta', 'run-b', process.pid, 'host-a', resolvedB.canonicalTargetPath,
    );

    await projectALock.acquire();
    await expect(projectBLock.acquire()).rejects.toThrow(/project=project-alpha/);
    await projectALock.release();

    // Once project A releases, project B can acquire cleanly
    await projectBLock.acquire();
    await projectBLock.release();
  });

  it('acquires atomically under concurrent contention with exactly one winner and zero leaked temp files', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-concurrent-'));
    const lockDir = join(tempDir, 'state');
    const lockPath = join(lockDir, 'run.lock');
    const logger = createSilentLogger(tempDir);

    const contenders = Array.from({ length: 16 }, (_, idx) =>
      new MigrationRunLock(lockPath, logger, 'proj', `run-${idx}`, process.pid, 'host-a'),
    );

    const results = await Promise.allSettled(contenders.map(lock => lock.acquire()));
    const winners = results.filter(r => r.status === 'fulfilled');
    const losers = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(contenders.length - 1);
    for (const loser of losers) {
      expect(loser.reason).toBeInstanceOf(ActiveMigrationRunError);
    }

    // Lock file must contain complete, valid JSON owned by the winning contender
    const winnerIndex = results.findIndex(r => r.status === 'fulfilled');
    const metadata = JSON.parse(await readFile(lockPath, 'utf-8'));
    expect(metadata.runId).toBe(`run-${winnerIndex}`);
    expect(metadata.pid).toBe(process.pid);

    // No temp files may remain in the lock directory
    const entries = await readdir(lockDir);
    expect(entries).toEqual(['run.lock']);

    await contenders[winnerIndex]!.release();
    expect(await readdir(lockDir)).toEqual([]);
  });

  it('waits past grace period before deleting a freshly created empty lock file that populates with an active owner', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-grace-'));
    const lockPath = join(tempDir, 'run.lock');
    const logger = createSilentLogger(tempDir);

    // Simulate a non-atomic external writer creating an empty lock file and populating it shortly after
    await writeFile(lockPath, '', 'utf-8');
    const populateTimer = setTimeout(() => {
      void writeFile(
        lockPath,
        JSON.stringify({
          version: 1,
          projectName: 'proj',
          runId: 'external-active',
          pid: process.pid,
          hostname: 'host-a',
          acquiredAt: new Date().toISOString(),
        }),
        'utf-8',
      );
    }, 15);

    try {
      const contender = new MigrationRunLock(lockPath, logger, 'proj', 'run-new', process.pid, 'host-a');
      await expect(contender.acquire()).rejects.toBeInstanceOf(ActiveMigrationRunError);

      const metadata = JSON.parse(await readFile(lockPath, 'utf-8'));
      expect(metadata.runId).toBe('external-active');
    } finally {
      clearTimeout(populateTimer);
    }
  });
});
