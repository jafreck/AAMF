import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CasConflictError,
  GitWorkspaceRepo,
  LedgerDivergenceError,
  ReceiptValidationError,
  RunLedger,
  WorktreePool,
} from '../../src/workspace/index.js';
import { acquireWorktreeAtTree } from '../../src/workspace/worktree-pool.js';
import type { UnitCertificate } from '../../src/spec/contracts.js';

const execFileAsync = promisify(execFile);
const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'workspace', 'git-repo');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function gitIn(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Operator',
      GIT_AUTHOR_EMAIL: 'op@example.com',
      GIT_COMMITTER_NAME: 'Operator',
      GIT_COMMITTER_EMAIL: 'op@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    encoding: 'utf-8',
  });
  return stdout;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('GitWorkspaceRepo (single-authority run-scoped Git protocol)', () => {
  it('snapshots only exact requested refs and rejects broken or invalid refs', async () => {
    const root = await makeTempDir('exact-refs');
    const targetRoot = join(root, 'target');
    const repo = new GitWorkspaceRepo({ targetRoot, stateDir: join(root, 'state'), runId: 'ref-test' });
    const { commitOid } = await repo.initIntegration({ planHash: 'plan' });
    const present = repo.unitRef('unit/with-slash');
    const dangling = repo.unitRef('dangling');
    await gitIn(targetRoot, ['update-ref', present, commitOid]);
    await gitIn(targetRoot, ['update-ref', `${repo.unitRef('absent')}/descendant`, commitOid]);
    await gitIn(targetRoot, ['pack-refs', '--all']);
    expect(await repo.getUnitTips(['unit/with-slash', 'absent'])).toEqual(new Map([['unit/with-slash', commitOid]]));
    expect(await repo.getRef(repo.unitRef('absent'))).toBeUndefined();
    await expect(repo.getRef(present + '^{tree}')).rejects.toThrow('Invalid Git ref name');
    const gitDir = await repo.ensureRepository();
    await mkdir(join(gitDir, dangling, '..'), { recursive: true });
    await writeFile(join(gitDir, dangling), `${'1'.repeat(commitOid.length)}\n`);
    await expect(repo.getUnitTips(['unit/with-slash', 'dangling'])).rejects.toThrow(/object|ref/i);
    await writeFile(join(gitDir, dangling), 'not an oid\n');
    await expect(repo.getRef(dangling)).rejects.toThrow(/broken ref/i);
  });

  it('switches real lease trees incrementally without trusting the lease index or retaining output', async () => {
    const root = await makeTempDir('incremental-lease');
    const targetRoot = join(root, 'target');
    const stateDir = join(root, 'state');
    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(join(source, '.gitignore'), 'build/\n');
    await writeFile(join(source, 'keep'), 'same');
    await writeFile(join(source, 'change'), 'before');
    await writeFile(join(source, 'delete'), 'old');
    const repo = new GitWorkspaceRepo({ targetRoot, stateDir, runId: 'delta-test' });
    const gitDir = await repo.ensureRepository();
    const init = await repo.initIntegration({ planHash: 'plan' });
    const baseTree = await repo.writeTreeFromDir(source);
    const baseCommit = await repo.createLocalCheckpointCommit(init.commitOid, baseTree, 'base');
    await writeFile(join(source, 'change'), 'after');
    await rm(join(source, 'delete'));
    await writeFile(join(source, 'add'), 'new');
    const nextTree = await repo.writeTreeFromDir(source);
    const pool = new WorktreePool({ gitDir, stateDir, runId: 'delta-test' });
    const cacheSeed = { envVar: 'BUILD_CACHE', seedSubdir: 'tool', lockfiles: [] };
    const lease = await pool.acquire(baseCommit, { cacheSeed });
    try {
      const keep = join(lease.path, 'keep');
      const timestamp = new Date('2000-01-01T00:00:00Z');
      await utimes(keep, timestamp, timestamp);
      const adminDir = (await gitIn(lease.path, ['rev-parse', '--absolute-git-dir'])).trim();
      await rm(join(adminDir, 'index'), { force: true });
      await mkdir(join(lease.path, 'build'));
      await writeFile(join(lease.path, 'build', 'ignored'), 'private output');
      await writeFile(join(lease.path, 'untracked'), 'private output');
      await gitIn(lease.path, ['init', 'embedded']);
      await writeFile(join(lease.cacheDir!, 'cache'), 'explicitly private');

      await repo.materializeTreeToDir(nextTree, lease.path, baseTree);
      expect((await stat(keep)).mtimeMs).toBe(timestamp.getTime());
      await expect(stat(join(adminDir, 'index'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await readdir(lease.path)).sort()).toEqual(['.git', '.gitignore', 'add', 'change', 'keep']);
      expect(await readFile(join(lease.path, 'change'), 'utf8')).toBe('after');
      expect(await readFile(join(lease.cacheDir!, 'cache'), 'utf8')).toBe('explicitly private');
      expect((await gitIn(lease.path, ['rev-parse', 'HEAD'])).trim()).toBe(baseCommit);

      await writeFile(keep, 'dirt');
      await utimes(keep, timestamp, timestamp);
      await mkdir(join(lease.path, 'keep-spare'));
      await repo.materializeTreeToDir(nextTree, lease.path);
      expect(await readFile(keep, 'utf8')).toBe('same');
      await expect(stat(join(lease.path, 'keep-spare'))).rejects.toMatchObject({ code: 'ENOENT' });

      const marker = join(lease.path, 'leave-on-error');
      await writeFile(marker, 'unmodified');
      await expect(repo.materializeTreeToDir(nextTree, lease.path, '1'.repeat(baseTree.length)))
        .rejects.toThrow(/not a tree object|bad object/i);
      expect(await readFile(marker, 'utf8')).toBe('unmodified');
    } finally {
      await lease.release();
    }

    await expect(stat(lease.leaseRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    const next = await acquireWorktreeAtTree(pool, {
      baseCommit, treeOid: nextTree, options: { cacheSeed },
    });
    try {
      expect(next.path).not.toBe(lease.path);
      expect(await readdir(next.cacheDir!)).toEqual([]);
      expect(await repo.writeTreeFromDir(next.path)).toBe(nextTree);
      expect((await gitIn(next.path, ['rev-parse', 'HEAD'])).trim()).toBe(baseCommit);
      expect((await gitIn(next.path, ['write-tree'])).trim()).toBe(nextTree);
      expect((await gitIn(next.path, ['diff', '--cached', '--name-only'])).trim().split('\n').sort())
        .toEqual(['add', 'change', 'delete']);
    } finally {
      await next.release();
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not treat an unreadable tracked file as a dirty baseline',
    async () => {
      const root = await makeTempDir('unreadable-baseline');
      const targetRoot = join(root, 'target');
      const stateDir = join(root, 'state');
      const checkout = join(root, 'checkout');
      const path = join(checkout, 'tracked');
      const repo = new GitWorkspaceRepo({ targetRoot, stateDir, runId: 'unreadable-test' });
      await mkdir(checkout);
      await writeFile(path, 'tracked data');
      const tree = await repo.writeTreeFromDir(checkout);
      await chmod(path, 0o000);
      try {
        await expect(repo.materializeTreeToDir(tree, checkout, tree)).rejects.toThrow(/permission denied/i);
        expect((await stat(path)).mode & 0o777).toBe(0);
      } finally {
        await chmod(path, 0o600);
      }
    },
  );

  it('releases real leases when checkout fails or is cancelled before handoff', async () => {
    const root = await makeTempDir('cancel-tree-lease');
    const stateDir = join(root, 'state');
    const repo = new GitWorkspaceRepo({ targetRoot: join(root, 'target'), stateDir, runId: 'cancel-test' });
    const { treeOid, commitOid } = await repo.initIntegration({ planHash: 'plan' });
    const gitDir = await repo.ensureRepository();
    const pool = new WorktreePool({ gitDir, stateDir, runId: 'cancel-test', checkoutStrategy: 'git-worktree' });
    const input = { baseCommit: commitOid, treeOid };
    const signal = new AbortController();
    const cancellation = new Error('test cancellation');
    await expect(acquireWorktreeAtTree({
      async acquire(base, options) {
        const lease = await pool.acquire(base, options);
        signal.abort(cancellation);
        return lease;
      },
    }, { ...input, signal: signal.signal })).rejects.toBe(cancellation);
    await expect(acquireWorktreeAtTree(pool, { ...input, treeOid: '1'.repeat(treeOid.length) })).rejects.toThrow();
    expect(await readdir(pool.runWorktreesDir)).toEqual([]);
    expect(await gitIn(join(root, 'target'), ['worktree', 'list', '--porcelain'])).not.toContain(pool.runWorktreesDir);
    expect(await readdir(join(stateDir, 'git-tmp'))).toEqual([]);
  });

  it('uses a warm Cadre commit seed without carrying checkout hooks or prior lease output into a prepared lease', async () => {
    const root = await makeTempDir('warm-commit-seed');
    const stateDir = join(root, 'state');
    const git = new GitWorkspaceRepo({ targetRoot: join(root, 'target'), stateDir, runId: 'warm-test' });
    const gitDir = await git.ensureRepository();
    const base = await git.initIntegration({ planHash: 'plan' });
    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(join(source, 'tracked'), 'exact target\n');
    await writeFile(join(source, '.gitignore'), 'hook-output\nlease-output\n');
    const treeOid = await git.writeTreeFromDir(source);
    const commit = await git.createLocalCheckpointCommit(base.commitOid, treeOid, 'exact-tree checkout');
    await writeFile(join(gitDir, 'hooks', 'post-checkout'), '#!/bin/sh\nprintf marker > hook-output\n', { mode: 0o700 });
    const pool = new WorktreePool({ gitDir, stateDir, runId: 'warm-test' });
    const first = await pool.acquire(commit);
    const seedFile = join(stateDir, 'checkout-seeds', 'commits', commit, 'tracked');
    let seedInode: number;
    try {
      seedInode = (await stat(seedFile)).ino;
      expect((await gitIn(first.path, ['rev-parse', 'HEAD', 'HEAD^'])).trim().split('\n')).toEqual([commit, base.commitOid]);
      expect(await gitIn(first.path, ['status', '--porcelain'])).toBe('');
      await writeFile(join(first.path, 'tracked'), 'edit in private lease\n');
      await writeFile(join(first.path, 'lease-output'), 'private output');
    } finally {
      await first.release();
    }

    const next = await acquireWorktreeAtTree(pool, { baseCommit: commit, treeOid });
    try {
      expect(next.path).not.toBe(first.path);
      expect((await stat(seedFile)).ino).toBe(seedInode);
      expect(await readFile(seedFile, 'utf8')).toBe('exact target\n');
      expect(await git.writeTreeFromDir(next.path)).toBe(treeOid);
    } finally {
      await next.release();
    }
  });

  it('auto-initializes target repo without touching pre-existing dirty/staged/untracked operator files', async () => {
    const root = await makeTempDir('operator-isolation');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const workDir = join(root, 'scratch-work');
    await mkdir(targetDir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    // Pre-create operator repo with committed, staged, dirty modified, and untracked files
    await gitIn(targetDir, ['init', '--initial-branch=main']);
    await writeFile(join(targetDir, 'README.md'), 'original\n');
    await writeFile(join(targetDir, 'staged.txt'), 'v1\n');
    await gitIn(targetDir, ['add', 'README.md', 'staged.txt']);
    await gitIn(targetDir, ['commit', '-m', 'operator base']);
    // Now make working tree dirty, staged, and untracked
    await writeFile(join(targetDir, 'README.md'), 'dirty operator edit\n');
    await writeFile(join(targetDir, 'staged.txt'), 'staged operator edit\n');
    await gitIn(targetDir, ['add', 'staged.txt']);
    await writeFile(join(targetDir, 'untracked.notes'), 'do not touch\n');

    const headBefore = (await gitIn(targetDir, ['rev-parse', 'HEAD'])).trim();
    const statusBefore = await gitIn(targetDir, ['status', '--porcelain']);
    const indexBefore = await readFile(join(targetDir, '.git', 'index'));

    const repo = new GitWorkspaceRepo({
      targetRoot: targetDir,
      stateDir,
      runId: 'run-iso',
      autoInit: true,
    });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const init = await repo.initIntegration({ planHash: 'plan-iso' });
      ledger.initRun({ runId: 'run-iso', planHash: 'plan-iso', activeCommit: init.commitOid });

      // Promote a task tree built in an isolated directory
      await writeFile(join(workDir, 'migrated.ts'), 'export const x = 1;\n');
      const tree1 = await repo.writeTreeFromDir(workDir);
      const res1 = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-iso',
        kind: 'task',
        taskId: 'T1',
        unitId: 'U1',
        expectedParentCommit: init.commitOid,
        resultTreeOid: tree1,
        authoredDelta: { added: ['migrated.ts'], modified: [], deleted: [] },
      });

      // Record safe point, cert, and baseline
      const cert: UnitCertificate = {
        unitId: 'U1',
        generation: 0,
        planHash: 'plan-iso',
        treeOid: tree1,
        commitOid: res1.commitOid,
        status: 'certified',
        unitVersion: 1,
        dependencyVersions: {},
        evidenceClass: 'unit-tests-only',
        prerequisiteContracts: {},
        checks: [],
        certifiedAt: new Date().toISOString(),
      };
      await repo.recordUnitCertificate(ledger, { generation: 0, cert });
      await repo.recordSafePoint(ledger, {
        generation: 0,
        name: 'cut-u1',
        kind: 'cut',
        commitOid: res1.commitOid,
        treeOid: tree1,
        unitCerts: [cert],
      });
      await repo.storeBaseline('oracle-v1', tree1);

      // Verify operator checkout is 100% untouched!
      expect((await gitIn(targetDir, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
      expect(await gitIn(targetDir, ['status', '--porcelain'])).toBe(statusBefore);
      expect(await readFile(join(targetDir, '.git', 'index'))).toEqual(indexBefore);
      expect(await readFile(join(targetDir, 'README.md'), 'utf-8')).toBe('dirty operator edit\n');
      expect(await readFile(join(targetDir, 'untracked.notes'), 'utf-8')).toBe('do not touch\n');

      // Verify run-scoped refs exist
      expect(await repo.getRef(repo.integrationRef)).toBe(res1.commitOid);
      expect(await repo.getRef(repo.safePointRef('cut-u1'))).toBe(res1.commitOid);
      expect(ledger.getUnit('U1')?.cert?.commitOid).toBe(res1.commitOid);
      expect(await repo.getRef(repo.baselineRef('oracle-v1'))).toBeDefined();

      // Verify receipt round-trip
      const readBack = await repo.readReceipt(res1.commitOid);
      expect(readBack).toEqual(res1.receipt);
      const history = await repo.listReceiptsSince(init.commitOid, res1.commitOid);
      expect(history).toHaveLength(1);
      expect(history[0]?.receipt.taskId).toBe('T1');
      const noReceipt = await repo.createLocalCheckpointCommit(res1.commitOid, tree1, 'not a promotion receipt');
      await expect(repo.listReceiptsSince(init.commitOid, noReceipt)).rejects.toMatchObject({
        name: ReceiptValidationError.name, commitOid: noReceipt,
      });
    } finally {
      ledger.close();
    }
  });

  it('auto-initializes an empty directory without .git when autoInit is true', async () => {
    const root = await makeTempDir('auto-init');
    const targetDir = join(root, 'empty-target');
    const stateDir = join(root, 'state');
    const repo = new GitWorkspaceRepo({
      targetRoot: targetDir,
      stateDir,
      runId: 'run-auto',
      autoInit: true,
    });

    const init = await repo.initIntegration({ planHash: 'plan-auto' });
    expect(init.created).toBe(true);
    expect(await repo.getTipCommit()).toBe(init.commitOid);
  });

  it('detects CAS conflict when integration ref moves concurrently and aborts pending intent', async () => {
    const root = await makeTempDir('cas');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const w1 = join(root, 'w1');
    const w2 = join(root, 'w2');
    await mkdir(w1, { recursive: true });
    await mkdir(w2, { recursive: true });

    const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-cas' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const init = await repo.initIntegration({ planHash: 'plan-cas' });
      ledger.initRun({ runId: 'run-cas', planHash: 'plan-cas', activeCommit: init.commitOid });

      await writeFile(join(w1, 'a.ts'), 'a\n');
      await writeFile(join(w2, 'b.ts'), 'b\n');
      const t1 = await repo.writeTreeFromDir(w1);
      const t2 = await repo.writeTreeFromDir(w2);

      // First promotion succeeds from init.commitOid
      await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-cas',
        kind: 'task',
        taskId: 'T1',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t1,
      });

      // Second promotion still using stale parent init.commitOid fails with CasConflictError
      await expect(
        repo.promote(ledger, {
          generation: 0,
          planHash: 'plan-cas',
          kind: 'task',
          taskId: 'T2',
          expectedParentCommit: init.commitOid,
          resultTreeOid: t2,
        }),
      ).rejects.toThrow(CasConflictError);

      // No dangling pending intents left behind
      expect(ledger.getPendingIntents()).toHaveLength(0);
    } finally {
      ledger.close();
    }
  });

  it('reconciles crashes after Step 1 (abort) and Step 2 (replay), and fails closed on divergence', async () => {
    const root = await makeTempDir('reconcile');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });

    const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-rec' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const init = await repo.initIntegration({ planHash: 'plan-rec' });
      ledger.initRun({ runId: 'run-rec', planHash: 'plan-rec', activeCommit: init.commitOid });

      await writeFile(join(workDir, 'a.ts'), 'export const a = 1;\n');
      const tree1 = await repo.writeTreeFromDir(workDir);

      // Crash 1: after Step 1 (pending intent written, Git NOT updated)
      repo.setFaultInjector({
        afterIntent: () => {
          throw new Error('CRASH_AFTER_INTENT');
        },
      });
      await expect(
        repo.promote(ledger, {
          generation: 0,
          planHash: 'plan-rec',
          kind: 'task',
          taskId: 'T1',
          expectedParentCommit: init.commitOid,
          resultTreeOid: tree1,
        }),
      ).rejects.toThrow('CRASH_AFTER_INTENT');

      expect(ledger.getPendingIntents()).toHaveLength(1);
      repo.setFaultInjector(undefined);
      const rec1 = await repo.reconcile(ledger);
      expect(rec1.status).toBe('clean');
      expect(rec1.abortedIntents).toHaveLength(1);
      expect(ledger.getPendingIntents()).toHaveLength(0);

      // Crash 2: after Step 2 (Git CAS succeeded, SQLite projection NOT run)
      ledger.upsertTask(0, {
        taskId: 'T1',
        unitId: 'U1',
        ownedPaths: ['a.ts'],
        dependsOn: [],
        status: 'pending',
      });
      repo.setFaultInjector({
        afterGitCas: () => {
          throw new Error('CRASH_AFTER_GIT_CAS');
        },
      });
      await expect(
        repo.promote(ledger, {
          generation: 0,
          planHash: 'plan-rec',
          kind: 'task',
          taskId: 'T1',
          unitId: 'U1',
          expectedParentCommit: init.commitOid,
          resultTreeOid: tree1,
        }),
      ).rejects.toThrow('CRASH_AFTER_GIT_CAS');

      expect(ledger.getRunMeta()?.activeCommit).toBe(init.commitOid);
      repo.setFaultInjector(undefined);

      const rec2 = await repo.reconcile(ledger);
      expect(rec2.status).toBe('replayed');
      expect(rec2.replayedCommits).toHaveLength(1);
      expect(ledger.getRunMeta()?.activeCommit).toBe(rec2.tipCommit);
      expect(ledger.getTask('T1')?.status).toBe('integrated');
      expect(ledger.getTask('T1')?.integratedCommit).toBe(rec2.tipCommit);

      // Divergence: manually force-move integration ref to an unrelated commit without valid receipt
      const gitDir = await repo.getGitDir();
      const emptyTree = await repo.getEmptyTreeOid();
      const rogueCommit = (
        await execFileAsync('git', [`--git-dir=${gitDir}`, 'commit-tree', emptyTree, '-m', 'rogue commit'], {
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Rogue',
            GIT_AUTHOR_EMAIL: 'rogue@invalid',
            GIT_COMMITTER_NAME: 'Rogue',
            GIT_COMMITTER_EMAIL: 'rogue@invalid',
          },
          encoding: 'utf-8',
        })
      ).stdout.trim();
      await execFileAsync('git', [`--git-dir=${gitDir}`, 'update-ref', repo.integrationRef, rogueCommit]);

      await expect(repo.readReceipt(rogueCommit)).rejects.toThrow(ReceiptValidationError);
      await expect(repo.reconcile(ledger)).rejects.toThrow(LedgerDivergenceError);
    } finally {
      ledger.close();
    }
  });

  it('supports writeTreeFromDir exclusions, diffTrees, materializeTreeToDir, and rewindToSafePoint', async () => {
    const root = await makeTempDir('tree-ops');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const srcDir = join(root, 'src');
    const matDir = join(root, 'mat');
    await mkdir(join(srcDir, 'node_modules'), { recursive: true });

    const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-tree' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const init = await repo.initIntegration({ planHash: 'plan-tree' });
      ledger.initRun({ runId: 'run-tree', planHash: 'plan-tree', activeCommit: init.commitOid });

      await writeFile(join(srcDir, 'a.ts'), 'v1\n');
      await writeFile(join(srcDir, 'node_modules', 'ignored.js'), 'ignore\n');
      const t1 = await repo.writeTreeFromDir(srcDir, (rel) => rel === 'node_modules');
      const p1 = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-tree',
        kind: 'task',
        taskId: 'T1',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t1,
      });

      await repo.recordSafePoint(ledger, {
        generation: 0,
        name: 'sp-1',
        kind: 'cut',
        commitOid: p1.commitOid,
        treeOid: t1,
        unitCerts: [],
      });

      // Advance with modification + addition
      await writeFile(join(srcDir, 'a.ts'), 'v2\n');
      await writeFile(join(srcDir, 'b.ts'), 'extra\n');
      const t2 = await repo.writeTreeFromDir(srcDir, (rel) => rel === 'node_modules');
      const diffs = await repo.diffTrees(t1, t2);
      expect(diffs.map((d) => `${d.status}:${d.path}`)).toEqual(['M:a.ts', 'A:b.ts']);

      await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-tree',
        kind: 'task',
        taskId: 'T2',
        expectedParentCommit: p1.commitOid,
        resultTreeOid: t2,
      });

      // Rewind to sp-1
      const rewound = await repo.rewindToSafePoint(ledger, 'sp-1');
      expect(rewound.generation).toBe(1);
      expect(rewound.treeOid).toBe(t1);

      await repo.materializeTreeToDir(rewound.treeOid, matDir);
      expect(await readFile(join(matDir, 'a.ts'), 'utf-8')).toBe('v1\n');
      await expect(readFile(join(matDir, 'b.ts'), 'utf-8')).rejects.toThrow();
    } finally {
      ledger.close();
    }
  });

  it('pins and clears run-scoped attempt trees and removes stale attempt refs on rewindToSafePoint', async () => {
    const root = await makeTempDir('attempt-refs');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });

    const repo = new GitWorkspaceRepo({
      targetRoot: targetDir,
      stateDir,
      runId: 'run-attempts',
    });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const init = await repo.initIntegration({ planHash: 'plan-att' });
      ledger.initRun({ runId: 'run-attempts', planHash: 'plan-att', activeCommit: init.commitOid });
      await repo.recordSafePoint(ledger, {
        generation: 0,
        name: 'sp-init',
        kind: 'stage',
        commitOid: init.commitOid,
        treeOid: init.treeOid,
        unitCerts: [],
      });

      await writeFile(join(workDir, 'part.rs'), 'pub fn part() -> i32 { 7 }\n');
      const attemptTree = await repo.writeTreeFromDir(workDir);

      // Pin attempt tree with task ID containing characters requiring ref sanitization
      const taskId = 'unit/a:task..1';
      const pinnedCommit = await repo.pinAttemptTree(taskId, attemptTree);
      expect(repo.attemptRef(taskId)).toMatch(/^refs\/aamf\/runs\/run-attempts\/attempts-encoded\/[a-f0-9]{64}$/);
      expect(await repo.getRef(repo.attemptRef(taskId))).toBe(pinnedCommit);
      expect(await repo.getCommitTree(pinnedCommit)).toBe(attemptTree);

      // Clear single attempt ref (and verify idempotent second call)
      await repo.clearAttemptRef(taskId);
      expect(await repo.getRef(repo.attemptRef(taskId))).toBeUndefined();
      await repo.clearAttemptRef(taskId);

      // Re-pin two tasks and verify rewindToSafePoint cleans up stale attempt refs
      await repo.pinAttemptTree('task-1', attemptTree);
      await repo.pinAttemptTree('task-2', attemptTree);
      expect(await repo.getRef(repo.attemptRef('task-1'))).toBeDefined();
      expect(await repo.getRef(repo.attemptRef('task-2'))).toBeDefined();

      await repo.rewindToSafePoint(ledger, 'sp-init');
      expect(await repo.getRef(repo.attemptRef('task-1'))).toBeUndefined();
      expect(await repo.getRef(repo.attemptRef('task-2'))).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it('persists generation-scoped unit WIP refs with injective encoding, CAS fencing, and rewind cleanup', async () => {
    const dir = await makeTempDir('unit-wip-refs');
    const targetRoot = join(dir, 'target');
    const stateDir = join(dir, 'state');
    const workDir = join(dir, 'work');
    await mkdir(workDir, { recursive: true });

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const repo = new GitWorkspaceRepo({
        targetRoot,
        stateDir,
        runId: 'run-wip',
      });
      const init = await repo.initIntegration({ planHash: 'plan-wip' });
      ledger.initRun({ runId: 'run-wip', planHash: 'plan-wip', activeCommit: init.commitOid });
      await repo.recordSafePoint(ledger, {
        generation: 0,
        name: 'sp-init',
        kind: 'stage',
        commitOid: init.commitOid,
        treeOid: init.treeOid,
        unitCerts: [],
      });

      // Injective ref encoding: unit IDs that sanitize identically must not collide
      expect(repo.unitWipRef('a/b', 0)).not.toBe(repo.unitWipRef('a_b', 0));
      expect(repo.unitWipRef('a/b', 0)).not.toBe(repo.unitWipRef('a/b', 1));

      await writeFile(join(workDir, 'mod1.rs'), 'pub fn m1() -> i32 { 1 }\n');
      const wipTree1 = await repo.writeTreeFromDir(workDir);

      const saved1 = await repo.saveUnitWip({
        ledger,
        treeOid: wipTree1,
        expectedOldCommit: '',
        state: {
          version: 1,
          runId: 'run-wip',
          generation: 0,
          planHash: 'plan-wip',
          unitId: 'a/b',
          mode: 'stateful-unit-branch',
          forkCommit: init.commitOid,
          forkTreeOid: init.treeOid,
          completedTaskIds: ['t01'],
          spineDone: false,
          integrateDone: false,
          wiringDeltas: [],
          dischargedObligationIds: ['ob-1'],
          updatedAt: new Date().toISOString(),
        },
      });

      const loaded1 = await repo.loadUnitWip('a/b', { generation: 0, planHash: 'plan-wip' }, ledger);
      expect(loaded1?.commitOid).toBe(saved1.commitOid);
      expect(loaded1?.treeOid).toBe(wipTree1);
      expect(loaded1?.state.completedTaskIds).toEqual(['t01']);

      await writeFile(join(workDir, 'mod1.rs'), 'pub fn m1() -> i32 { 42 }\n');
      const detachedAuditTree = await repo.writeTreeFromDir(workDir);
      await writeFile(join(workDir, 'mod1.rs'), 'pub fn m1() -> i32 { 2 }\n');
      const newTree = await repo.writeTreeFromDir(workDir);
      const nextState = {
        ...saved1.state, completedTaskIds: ['t01', 't02'],
        auditWip: { checkpointTree: newTree, waveBaseTree: wipTree1, round: 1, frozenFindings: [], remainingFindings: [],
          shardReceipts: [], groups: [{ id: 'group', findingIds: [], repairPaths: ['mod1.rs'], status: 'pending' as const,
            candidateTree: detachedAuditTree }] },
      };
      repo.setFaultInjector({ afterUnitWipPin: () => { throw new Error('interrupted after Git retention'); } });
      await expect(repo.saveUnitWip({
        ledger, treeOid: newTree, expectedOldCommit: saved1.commitOid,
        state: nextState,
      })).rejects.toThrow('interrupted after Git retention');
      const anchor = await repo.getRef(repo.unitWipRef('a/b', 0));
      expect(anchor).not.toBe(saved1.commitOid);
      expect(await repo.isAncestor(saved1.commitOid, anchor!)).toBe(true);
      await gitIn(targetRoot, [`--git-dir=${await repo.getGitDir()}`, 'gc', '--prune=now']);
      expect((await gitIn(targetRoot, [`--git-dir=${await repo.getGitDir()}`, 'cat-file', '-t', detachedAuditTree])).trim()).toBe('tree');
      expect(await repo.loadUnitWip('a/b', { generation: 0, planHash: 'plan-wip' }, ledger)).toEqual(saved1);
      repo.setFaultInjector();
      const resumed = await repo.saveUnitWip({
        ledger, treeOid: newTree, expectedOldCommit: saved1.commitOid,
        state: nextState,
      });
      expect(ledger.getUnitWip('a/b', 0)).toEqual(resumed);

      expect(await repo.loadUnitWip('a/b', { generation: 1, planHash: 'plan-wip' }, ledger)).toBeUndefined();
      await expect(repo.loadUnitWip('a/b', { generation: 0, planHash: 'other-plan' }, ledger)).rejects.toThrow(/binding mismatch/);

      // Stale expected checkpoint cannot replace committed WIP.
      await expect(
        repo.saveUnitWip({
          ledger,
          treeOid: wipTree1,
          expectedOldCommit: '',
          state: { ...saved1.state, completedTaskIds: ['t01', 't02'] },
        }),
      ).rejects.toThrow(/Stale unit WIP writer/);

      // Ledger cursor retirement leaves objects retained until generation retirement.
      await repo.clearUnitWip('a/b', 0, ledger, saved1.commitOid);
      expect(ledger.getUnitWip('a/b', 0)).toEqual(resumed);
      await repo.clearUnitWip('a/b', 0, ledger, resumed.commitOid);
      expect(ledger.getUnitWip('a/b', 0)).toBeUndefined();
      expect(await repo.getRef(repo.unitWipRef('a/b', 0))).toBeDefined();

      await repo.saveUnitWip({
        ledger,
        treeOid: wipTree1,
        expectedOldCommit: '',
        state: { ...saved1.state, unitId: 'a_b' },
      });
      expect(await repo.getRef(repo.unitWipRef('a_b', 0))).toBeDefined();

      await repo.rewindToSafePoint(ledger, 'sp-init');
      expect(await repo.getRef(repo.unitWipRef('a_b', 0))).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it('performs clean 3-way tree merges and reports conflicted paths without mutating working trees', async () => {
    const dir = await makeTempDir('merge-trees');
    const targetRoot = join(dir, 'target');
    const stateDir = join(dir, 'state');
    const baseDir = join(dir, 'base');
    const oursDir = join(dir, 'ours');
    const theirsDir = join(dir, 'theirs');
    const matDir = join(dir, 'mat');
    await Promise.all([
      mkdir(baseDir, { recursive: true }),
      mkdir(oursDir, { recursive: true }),
      mkdir(theirsDir, { recursive: true }),
    ]);

    const repo = new GitWorkspaceRepo({
      targetRoot,
      stateDir,
      runId: 'run-merge-trees',
    });
    await repo.ensureRepository();

    // Base tree: shared.txt (5 lines) + a.txt + b.txt
    const sharedBase = 'line1\nline2\nline3\nline4\nline5\n';
    await writeFile(join(baseDir, 'shared.txt'), sharedBase);
    await writeFile(join(baseDir, 'a.txt'), 'a-base\n');
    await writeFile(join(baseDir, 'b.txt'), 'b-base\n');
    const baseTree = await repo.writeTreeFromDir(baseDir);

    // Ours edits a.txt and top of shared.txt
    await writeFile(join(oursDir, 'shared.txt'), 'line1-ours\nline2\nline3\nline4\nline5\n');
    await writeFile(join(oursDir, 'a.txt'), 'a-ours\n');
    await writeFile(join(oursDir, 'b.txt'), 'b-base\n');
    const oursTree = await repo.writeTreeFromDir(oursDir);

    // Theirs edits b.txt and bottom of shared.txt (non-overlapping)
    await writeFile(join(theirsDir, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5-theirs\n');
    await writeFile(join(theirsDir, 'a.txt'), 'a-base\n');
    await writeFile(join(theirsDir, 'b.txt'), 'b-theirs\n');
    const theirsTree = await repo.writeTreeFromDir(theirsDir);

    // Fast-path identity checks
    expect(await repo.mergeTrees(baseTree, baseTree, theirsTree)).toEqual({
      clean: true,
      treeOid: theirsTree,
      conflictedPaths: [],
    });
    expect(await repo.mergeTrees(baseTree, oursTree, baseTree)).toEqual({
      clean: true,
      treeOid: oursTree,
      conflictedPaths: [],
    });

    // Clean 3-way merge of disjoint files + non-overlapping hunks in shared.txt
    const merged = await repo.mergeTrees(baseTree, oursTree, theirsTree);
    expect(merged.clean).toBe(true);
    expect(merged.conflictedPaths).toEqual([]);
    expect(merged.treeOid).toBeDefined();

    await repo.materializeTreeToDir(merged.treeOid!, matDir);
    expect(await readFile(join(matDir, 'a.txt'), 'utf-8')).toBe('a-ours\n');
    expect(await readFile(join(matDir, 'b.txt'), 'utf-8')).toBe('b-theirs\n');
    expect(await readFile(join(matDir, 'shared.txt'), 'utf-8')).toBe(
      'line1-ours\nline2\nline3\nline4\nline5-theirs\n',
    );

    // Conflicting edits to the same line in shared.txt -> fail closed with conflictedPaths
    await writeFile(join(theirsDir, 'shared.txt'), 'line1-conflict\nline2\nline3\nline4\nline5\n');
    const conflictTree = await repo.writeTreeFromDir(theirsDir);
    const conflictRes = await repo.mergeTrees(baseTree, oursTree, conflictTree);
    expect(conflictRes.clean).toBe(false);
    expect(conflictRes.treeOid).toBeUndefined();
    expect(conflictRes.conflictedPaths).toEqual(['shared.txt']);

    // Delete/modify conflict: ours deletes a.txt while theirs modifies a.txt
    await writeFile(join(oursDir, 'shared.txt'), sharedBase);
    await writeFile(join(theirsDir, 'shared.txt'), sharedBase);
    await rm(join(oursDir, 'a.txt'));
    await writeFile(join(theirsDir, 'a.txt'), 'a-modified-by-theirs\n');
    const deleteOursTree = await repo.writeTreeFromDir(oursDir);
    const modifyTheirsTree = await repo.writeTreeFromDir(theirsDir);
    const deleteModifyRes = await repo.mergeTrees(baseTree, deleteOursTree, modifyTheirsTree);
    expect(deleteModifyRes.clean).toBe(false);
    expect(deleteModifyRes.treeOid).toBeUndefined();
    expect(deleteModifyRes.conflictedPaths).toEqual(['a.txt']);

    // Binary-file conflict: both sides modify blob.bin with differing binary content
    await writeFile(join(baseDir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await writeFile(join(oursDir, 'a.txt'), 'a-base\n');
    await writeFile(join(theirsDir, 'a.txt'), 'a-base\n');
    await writeFile(join(oursDir, 'blob.bin'), Buffer.from([0x00, 0xff, 0x02, 0x03]));
    await writeFile(join(theirsDir, 'blob.bin'), Buffer.from([0x00, 0xaa, 0x02, 0x03]));
    const binBaseTree = await repo.writeTreeFromDir(baseDir);
    const binOursTree = await repo.writeTreeFromDir(oursDir);
    const binTheirsTree = await repo.writeTreeFromDir(theirsDir);
    const binConflictRes = await repo.mergeTrees(binBaseTree, binOursTree, binTheirsTree);
    expect(binConflictRes.clean).toBe(false);
    expect(binConflictRes.treeOid).toBeUndefined();
    expect(binConflictRes.conflictedPaths).toEqual(['blob.bin']);
  });
});
