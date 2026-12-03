import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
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
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

  it('enforces exact mutual exclusion across 6 real concurrent OS child processes with valid lock JSON and zero leaked temp files', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-run-lock-multiproc-'));
    const lockDir = join(tempDir, 'state');
    const lockPath = join(lockDir, 'run.lock');
    const readyDir = join(tempDir, 'ready');
    const goFlag = join(tempDir, 'go.flag');
    const releaseFlag = join(tempDir, 'release.flag');
    await mkdir(lockDir, { recursive: true });
    await mkdir(readyDir, { recursive: true });

    const runLockModuleUrl = pathToFileURL(resolve(process.cwd(), 'src/core/run-lock.ts')).href;
    const workerScript = join(tempDir, 'worker.mts');
    await writeFile(
      workerScript,
      [
        `import { existsSync, writeFileSync } from 'node:fs';`,
        `import { ActiveMigrationRunError, MigrationRunLock } from ${JSON.stringify(runLockModuleUrl)};`,
        `async function main() {`,
        `  const [lockPath, runId, readyFile, goFlag, releaseFlag] = process.argv.slice(2);`,
        `  const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as any;`,
        `  const lock = new MigrationRunLock(lockPath!, noopLogger, 'multiproc-proj', runId!);`,
        `  writeFileSync(readyFile!, String(process.pid));`,
        `  while (!existsSync(goFlag!)) { await new Promise(r => setTimeout(r, 5)); }`,
        `  try {`,
        `    await lock.acquire();`,
        `    process.stdout.write(JSON.stringify({ outcome: 'acquired', pid: process.pid, runId }) + '\\n');`,
        `    while (!existsSync(releaseFlag!)) { await new Promise(r => setTimeout(r, 10)); }`,
        `    await lock.release();`,
        `  } catch (err) {`,
        `    const isActive = err instanceof ActiveMigrationRunError;`,
        `    process.stdout.write(JSON.stringify({ outcome: isActive ? 'rejected' : 'unexpected', errorName: err instanceof Error ? err.name : String(err), message: err instanceof Error ? err.message : String(err), pid: process.pid, runId }) + '\\n');`,
        `  }`,
        `}`,
        `main().catch((err) => { console.error(err); process.exit(1); });`,
      ].join('\n'),
      'utf-8',
    );

    const tsxBin = resolve(process.cwd(), 'node_modules', '.bin', 'tsx');
    const workerCount = 6;
    const outputs: Array<{ outcome: string; errorName?: string; message?: string; pid: number; runId: string }> = [];
    let resolveWinnerSeen!: (winner: { pid: number; runId: string }) => void;
    const winnerSeen = new Promise<{ pid: number; runId: string }>(res => {
      resolveWinnerSeen = res;
    });

    const childPromises = Array.from({ length: workerCount }, (_, idx) => {
      const runId = `proc-${idx}`;
      const readyFile = join(readyDir, `${idx}.ready`);
      return new Promise<void>((resolveChild, rejectChild) => {
        const child = spawn(tsxBin, [workerScript, lockPath, runId, readyFile, goFlag, releaseFlag], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf-8');
          for (const line of stdout.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const parsed = JSON.parse(trimmed) as { outcome: string; pid: number; runId: string };
              if (parsed.outcome === 'acquired') {
                resolveWinnerSeen({ pid: parsed.pid, runId: parsed.runId });
              }
            } catch {
              // Wait for complete line
            }
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf-8');
        });
        child.on('error', rejectChild);
        child.on('close', (code) => {
          if (code !== 0) {
            rejectChild(new Error(`Worker ${runId} exited ${code}: ${stderr}`));
            return;
          }
          const line = stdout.trim().split('\n').pop() ?? '';
          outputs.push(JSON.parse(line));
          resolveChild();
        });
      });
    });

    // Wait until all 6 OS processes have finished startup, then release the barrier simultaneously.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const ready = await readdir(readyDir);
      if (ready.length === workerCount) break;
      await new Promise(r => setTimeout(r, 15));
    }
    expect((await readdir(readyDir)).length).toBe(workerCount);
    await writeFile(goFlag, 'go', 'utf-8');

    // Inspect lock state while the winning process actively holds the lock.
    const winner = await winnerSeen;
    const heldMetadata = JSON.parse(await readFile(lockPath, 'utf-8')) as {
      pid: number;
      runId: string;
      projectName: string;
    };
    expect(heldMetadata.pid).toBe(winner.pid);
    expect(heldMetadata.runId).toBe(winner.runId);
    expect(heldMetadata.projectName).toBe('multiproc-proj');

    // Wait briefly so all losing processes finish contesting while winner holds the lock.
    await new Promise(r => setTimeout(r, 150));
    const entriesWhileHeld = await readdir(lockDir);
    expect(entriesWhileHeld.filter(name => name.includes('.tmp'))).toEqual([]);

    // Allow the winner to release the lock cleanly.
    await writeFile(releaseFlag, 'release', 'utf-8');
    await Promise.all(childPromises);

    const acquired = outputs.filter(o => o.outcome === 'acquired');
    const rejected = outputs.filter(o => o.outcome === 'rejected');
    expect(acquired).toHaveLength(1);
    expect(rejected).toHaveLength(workerCount - 1);
    for (const loser of rejected) {
      expect(loser.errorName).toBe('ActiveMigrationRunError');
    }

    // Lock directory must be completely clean (no lock file, zero leaked .tmp files).
    expect(await readdir(lockDir)).toEqual([]);
  }, 30_000);
});
