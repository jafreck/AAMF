import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ActiveRunLockError,
  RunLock,
  RunLockSet,
  canonicalizeTargetPath,
  inspectRunLock,
  resolveCanonicalTargetLockPath,
} from '../../src/workspace/index.js';
import { createTestResources } from '../helpers/test-resources.js';

const resources = createTestResources();
const makeTempDir = (label: string) => resources.directory('disk', `run-lock-${label}`);
afterEach(() => resources.cleanup());

describe('RunLock & RunLockSet', () => {
  it('acquires exclusive state and target locks, blocks active holders, and recovers stale PID locks', async () => {
    const dir = await makeTempDir('locks');
    const stateDir = join(dir, 'state');
    const targetDir = join(dir, 'target');
    const lockRootDir = join(dir, 'target-locks');
    await mkdir(targetDir, { recursive: true });

    const canonical = await canonicalizeTargetPath(join(targetDir, 'nested', 'leaf'));
    expect(canonical.endsWith(join('nested', 'leaf'))).toBe(true);

    const set1 = await RunLockSet.acquire({
      stateDir,
      targetPath: targetDir,
      projectName: 'demo',
      runId: 'run-1',
      targetLockDir: lockRootDir,
    });

    // Second acquisition against same stateDir fails with ActiveRunLockError
    await expect(
      RunLockSet.acquire({
        stateDir,
        targetPath: targetDir,
        projectName: 'demo',
        runId: 'run-2',
        targetLockDir: lockRootDir,
      }),
    ).rejects.toThrow(ActiveRunLockError);

    // Second acquisition against DIFFERENT stateDir but SAME target fails with ActiveRunLockError
    // and cleanly rolls back its state lock!
    const stateDir2 = join(dir, 'state-2');
    await expect(
      RunLockSet.acquire({
        stateDir: stateDir2,
        targetPath: targetDir,
        projectName: 'demo-2',
        runId: 'run-2',
        targetLockDir: lockRootDir,
      }),
    ).rejects.toThrow(ActiveRunLockError);

    await set1.release();

    // Write a stale lock with a dead PID and verify recovery
    const { lockPath } = await resolveCanonicalTargetLockPath(targetDir, lockRootDir);
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        projectName: 'crashed',
        runId: 'old-run',
        pid: 999_999_999,
        hostname: (await import('node:os')).hostname(),
        acquiredAt: new Date(0).toISOString(),
      }),
    );

    const lock = new RunLock({
      lockPath,
      projectName: 'recovered',
      runId: 'run-3',
    });
    await lock.acquire();
    expect(lock.isAcquired()).toBe(true);
    lock.releaseSync();
    expect(lock.isAcquired()).toBe(false);

    // Corrupt lock never grants takeover.
    await writeFile(lockPath, '{not valid json');
    const lock2 = new RunLock({
      lockPath,
      projectName: 'recovered-corrupt',
      runId: 'run-4',
    });
    await expect(lock2.acquire()).rejects.toThrow(/Cannot verify the owner/);
    expect(await inspectRunLock(lockPath)).toEqual({ state: 'corrupt' });
    await rm(lockPath);

    // RunLockSet.releaseSync() cleanly releases both locks
    const set2 = await RunLockSet.acquire({
      stateDir,
      targetPath: targetDir,
      projectName: 'demo-sync',
      runId: 'run-5',
      targetLockDir: lockRootDir,
    });
    set2.releaseSync();
    expect(set2.stateLock.isAcquired()).toBe(false);
    expect(set2.targetLock.isAcquired()).toBe(false);

    // Mistyped lock metadata (e.g., non-integer pid) is treated as corrupt by inspectRunLock
    await writeFile(lockPath, JSON.stringify({ version: 1, pid: 'not-a-number', hostname: 'h' }));
    expect(await inspectRunLock(lockPath)).toEqual({ state: 'corrupt' });
  });
});
