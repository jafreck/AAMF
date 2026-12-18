import { chmod, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CasConflictError,
  ExportConflictError,
  GitWorkspaceRepo,
  ObjectIntegrityError,
  RunLedger,
  UnrecordedPublicationError,
  WorktreePool,
} from '../../src/workspace/index.js';
import { acquireWorktreeAtTree } from '../../src/workspace/worktree-pool.js';
import type { UnitCertificate } from '../../src/spec/contracts.js';
import { createTestResources } from '../helpers/test-resources.js';
import { runTestGit as gitIn } from '../helpers/native-git.js';

const resources = createTestResources();
const openLedgers: RunLedger[] = [];

async function initRun(repo: GitWorkspaceRepo, planHash = 'plan'): Promise<{
  readonly ledger: RunLedger;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly created: boolean;
}> {
  const ledger = new RunLedger(join(repo.stateDir, 'run.db'));
  openLedgers.push(ledger);
  return { ledger, ...await repo.initRun(ledger, { planHash }) };
}

const makeTempDir = (label: string) =>
  resources.directory('disk', `git-repo-${label}`);

afterEach(async () => {
  while (openLedgers.length > 0) openLedgers.pop()!.close();
  await resources.cleanup();
});

describe('GitWorkspaceRepo (single-authority run-scoped Git protocol)', () => {
  it('writes complete text patches for one literal path and rejects opaque binary changes', async () => {
    const root = await makeTempDir('scoped-text-patch');
    const source = join(root, 'source');
    const repo = new GitWorkspaceRepo({ targetRoot: join(root, 'target'), stateDir: join(root, 'state'), runId: 'text-patch' });
    const file = '[gen].rs';
    const output = join(root, 'scoped.patch');
    await mkdir(source);
    await writeFile(join(source, file), 'before\n');
    await writeFile(join(source, 'g.rs'), 'unrelated before\n');
    const before = await repo.writeTreeFromDir(source);
    const rewrite = `${'generated text\n'.repeat(8_000)}tail\n`;
    await writeFile(join(source, file), rewrite);
    await writeFile(join(source, 'g.rs'), 'unrelated after\n');
    const after = await repo.writeTreeFromDir(source);

    expect(await repo.writeTextTreePatch(before, after, file, output)).toBe(true);
    const completePatch = await readFile(output, 'utf8');
    expect(completePatch).toContain(`--- a/${file}\n+++ b/${file}`);
    expect(completePatch.split('\n').filter((line) => line === '+generated text')).toHaveLength(8_000);
    expect(completePatch.endsWith('+tail\n')).toBe(true);
    expect(completePatch).not.toContain('unrelated');
    expect((await stat(output)).mode & 0o222).toBe(0);

    const bytes = Buffer.from([0, 1, 2]);
    await writeFile(join(source, file), bytes);
    const binary = await repo.writeTreeFromDir(source);
    await expect(repo.writeTextTreePatch(after, binary, file, join(root, 'opaque.patch'))).rejects.toThrow('binary diff');
    const { oid } = (await repo.readTreeEntries(binary)).get(file)!;
    expect(await repo.digestBlob(oid)).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  it('snapshots only exact requested refs and rejects broken or invalid refs', async () => {
    const root = await makeTempDir('exact-refs');
    const targetRoot = join(root, 'target');
    const repo = new GitWorkspaceRepo({ targetRoot, stateDir: join(root, 'state'), runId: 'ref-test' });
    const { commitOid } = await initRun(repo);
    const present = 'refs/heads/unit/with-slash';
    const dangling = 'refs/heads/dangling';
    await gitIn(targetRoot, ['update-ref', present, commitOid]);
    await gitIn(targetRoot, ['update-ref', 'refs/heads/absent/descendant', commitOid]);
    await gitIn(targetRoot, ['pack-refs', '--all']);
    expect(await repo.getRef(present)).toBe(commitOid);
    expect(await repo.getRef('refs/heads/absent')).toBeUndefined();
    await expect(repo.getRef(present + '^{tree}')).rejects.toThrow('Invalid Git ref name');
    const gitDir = await repo.ensureRepository();
    await mkdir(join(gitDir, dangling, '..'), { recursive: true });
    await writeFile(join(gitDir, dangling), `${'1'.repeat(commitOid.length)}\n`);
    await expect(repo.getRef(dangling)).rejects.toThrow(/object|ref/i);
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
    const init = await initRun(repo);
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
    const { treeOid, commitOid } = await initRun(repo);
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
    const base = await initRun(git);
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
      const init = await repo.initRun(ledger, { planHash: 'plan-iso' });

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
      const baseline = await repo.storeBaseline(ledger, 'oracle-v1', tree1);

      // Verify operator checkout is 100% untouched!
      expect((await gitIn(targetDir, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
      expect(await gitIn(targetDir, ['status', '--porcelain'])).toBe(statusBefore);
      expect(await readFile(join(targetDir, '.git', 'index'))).toEqual(indexBefore);
      expect(await readFile(join(targetDir, 'README.md'), 'utf-8')).toBe('dirty operator edit\n');
      expect(await readFile(join(targetDir, 'untracked.notes'), 'utf-8')).toBe('do not touch\n');

      // Run state lives in run.db; Git holds only OID-keyed pin refs for retained objects.
      expect(ledger.getHead()).toBe(res1.commitOid);
      expect(ledger.getSafePoint('cut-u1')?.commitOid).toBe(res1.commitOid);
      expect(ledger.getUnit('U1')?.cert?.commitOid).toBe(res1.commitOid);
      expect(ledger.listObjectPins()).toContainEqual({ holder: 'baseline:oracle-v1', oid: baseline });
      expect(await repo.getCommitTree(baseline)).toBe(tree1);
      const refs = (await gitIn(targetDir, ['for-each-ref', '--format=%(refname)'])).trim().split('\n');
      expect(refs.filter(ref => !ref.startsWith(`${repo.pinNamespace}/`))).toEqual(['refs/heads/main']);
      await repo.verifyIntegrity(ledger);
      expect(await repo.listPinRefs()).toEqual(new Set([res1.commitOid, baseline]));

      // Receipts are recorded in run.db
      expect(ledger.getReceipt(res1.commitOid)).toEqual(res1.receipt);
      const history = ledger.listReceiptsSince(init.commitOid, res1.commitOid);
      expect(history).toHaveLength(1);
      expect(history[0]?.receipt.taskId).toBe('T1');
      const noReceipt = await repo.createLocalCheckpointCommit(res1.commitOid, tree1, 'not a promotion receipt');
      expect(() => ledger.listReceiptsSince(init.commitOid, noReceipt)).toThrow(UnrecordedPublicationError);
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

    const init = await initRun(repo, 'plan-auto');
    expect(init.created).toBe(true);
    expect(init.ledger.getHead()).toBe(init.commitOid);
    expect(await repo.initRun(init.ledger, { planHash: 'plan-auto' }))
      .toEqual({ commitOid: init.commitOid, treeOid: init.treeOid, created: false });
  });

  it('rejects stale publications with CasConflictError and leaves the run head unchanged', async () => {
    const root = await makeTempDir('cas');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const w1 = join(root, 'w1');
    const w2 = join(root, 'w2');
    await mkdir(w1, { recursive: true });
    await mkdir(w2, { recursive: true });

    const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-cas' });
    const { ledger, ...init } = await initRun(repo, 'plan-cas');
    await writeFile(join(w1, 'a.ts'), 'a\n');
    await writeFile(join(w2, 'b.ts'), 'b\n');
    const t1 = await repo.writeTreeFromDir(w1);
    const t2 = await repo.writeTreeFromDir(w2);
    const request = { generation: 0, planHash: 'plan-cas', kind: 'unit-publish' as const };
    for (const unitId of ['U1', 'U2', 'U3']) ledger.upsertUnit(0, { unitId, targetPath: unitId, status: 'pending' });

    const first = await repo.promote(ledger, {
      ...request,
      opId: 'op-u1',
      unitId: 'U1',
      expectedParentCommit: init.commitOid,
      resultTreeOid: t1,
      unitVersionRefs: [{ unitId: 'U1', version: 1 }],
    });
    expect(ledger.getUnitTip('U1')).toBe(first.commitOid);

    // Stale expected parent.
    await expect(repo.promote(ledger, {
      ...request,
      opId: 'op-stale-parent',
      unitId: 'U2',
      expectedParentCommit: init.commitOid,
      resultTreeOid: t2,
    })).rejects.toThrow(CasConflictError);
    expect(ledger.getHead()).toBe(first.commitOid);
    expect(ledger.getIntent('op-stale-parent')).toBeUndefined();

    // Stale dependency tips are rejected inside the acceptance transaction.
    await expect(repo.promote(ledger, {
      ...request,
      opId: 'op-stale-tips',
      unitId: 'U2',
      expectedParentCommit: first.commitOid,
      resultTreeOid: t2,
      expectedUnitTips: { U1: init.commitOid },
    })).rejects.toThrow(CasConflictError);
    expect(ledger.getHead()).toBe(first.commitOid);
    expect(ledger.getIntent('op-stale-tips')).toBeUndefined();
    expect(ledger.getUnitTip('U2')).toBeUndefined();

    // The head moves between pinning and the ledger transaction.
    const racer = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-cas' });
    let raced: string | undefined;
    repo.setFaultInjector({
      beforeCommit: async () => {
        raced = (await racer.promote(ledger, {
          ...request,
          opId: 'op-racer',
          unitId: 'U3',
          expectedParentCommit: first.commitOid,
          resultTreeOid: t1,
        })).commitOid;
      },
    });
    await expect(repo.promote(ledger, {
      ...request,
      opId: 'op-raced',
      unitId: 'U2',
      expectedParentCommit: first.commitOid,
      resultTreeOid: t2,
      expectedUnitTips: { U1: first.commitOid },
    })).rejects.toThrow(CasConflictError);
    expect(ledger.getHead()).toBe(raced);
    expect(ledger.getIntent('op-raced')).toBeUndefined();
  });

  it('does not accept a publication interrupted before the ledger commit and sweeps its orphan pin', async () => {
    const root = await makeTempDir('orphan-pin');
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });
    const repo = new GitWorkspaceRepo({ targetRoot: join(root, 'target'), stateDir: join(root, 'state'), runId: 'run-orphan' });
    const { ledger, ...init } = await initRun(repo, 'plan-orphan');
    await writeFile(join(workDir, 'a.ts'), 'export const a = 1;\n');
    const tree = await repo.writeTreeFromDir(workDir);
    const request = {
      opId: 'op-1',
      generation: 0,
      planHash: 'plan-orphan',
      kind: 'task' as const,
      taskId: 'T1',
      expectedParentCommit: init.commitOid,
      resultTreeOid: tree,
    };

    let orphan: string | undefined;
    repo.setFaultInjector({
      beforeCommit: ({ commitOid }) => {
        orphan = commitOid;
        throw new Error('CRASH_BEFORE_COMMIT');
      },
    });
    await expect(repo.promote(ledger, request)).rejects.toThrow('CRASH_BEFORE_COMMIT');
    repo.setFaultInjector(undefined);
    expect(ledger.getHead()).toBe(init.commitOid);
    expect(ledger.getIntent('op-1')).toBeUndefined();
    expect(await repo.listPinRefs()).toContain(orphan);

    const integrity = await repo.verifyIntegrity(ledger);
    expect(integrity).toEqual({ head: init.commitOid, sweptPins: [orphan] });
    expect(await repo.listPinRefs()).toEqual(new Set([init.commitOid]));
    expect(ledger.getHead()).toBe(init.commitOid);

    const accepted = await repo.promote(ledger, request);
    expect(ledger.getHead()).toBe(accepted.commitOid);
    expect(ledger.getIntent('op-1')?.commitOid).toBe(accepted.commitOid);
    expect((await repo.verifyIntegrity(ledger)).sweptPins).toEqual([init.commitOid]);
    expect(await repo.listPinRefs()).toEqual(new Set([accepted.commitOid]));
  });

  it('fails integrity verification when a ledger-held object is unpinned or missing', async () => {
    const root = await makeTempDir('integrity');
    const targetRoot = join(root, 'target');
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });
    const repo = new GitWorkspaceRepo({ targetRoot, stateDir: join(root, 'state'), runId: 'run-integrity' });
    const { ledger } = await initRun(repo, 'plan-integrity');
    await writeFile(join(workDir, 'a.ts'), 'a\n');
    const tree = await repo.writeTreeFromDir(workDir);
    const baseline = await repo.storeBaseline(ledger, 'oracle', tree);
    await repo.verifyIntegrity(ledger);

    // Missing pin ref for a ledger-held object.
    await repo.deletePinRefs([baseline]);
    const unpinned = await repo.verifyIntegrity(ledger).catch((err: unknown) => err);
    expect(unpinned).toBeInstanceOf(ObjectIntegrityError);
    expect((unpinned as ObjectIntegrityError).oids).toEqual([baseline]);
    await repo.pinObjects([baseline]);
    await repo.verifyIntegrity(ledger);

    // Missing object referenced by the ledger.
    const gitDir = await repo.getGitDir();
    await rm(join(gitDir, 'objects', baseline.slice(0, 2), baseline.slice(2)));
    expect(await repo.missingObjects([baseline, ledger.getHead()])).toEqual([baseline]);
    const missing = await repo.verifyIntegrity(ledger).catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(ObjectIntegrityError);
    expect((missing as ObjectIntegrityError).oids).toEqual([baseline]);
  });

  it('fails integrity verification without sweeping a live WIP ref whose ledger pin is missing', async () => {
    const root = await makeTempDir('integrity-wip');
    const runId = 'run-integrity-wip';
    const repo = new GitWorkspaceRepo({ targetRoot: join(root, 'target'), stateDir: join(root, 'state'), runId });
    const { ledger, commitOid, treeOid } = await initRun(repo);
    const unitId = 'a/b';
    const wip = await repo.saveUnitWip({
      ledger,
      treeOid,
      expectedOldCommit: '',
      state: {
        version: 1,
        runId,
        generation: 0,
        planHash: 'plan',
        unitId,
        mode: 'stateful-unit-branch',
        forkCommit: commitOid,
        forkTreeOid: treeOid,
        zeroSpine: false,
        dependencyVersions: {},
        updatedAt: new Date().toISOString(),
      },
    });

    await expect(repo.verifyIntegrity(ledger)).resolves.toMatchObject({ sweptPins: [] });
    ledger.releaseObject(0, `wip:${unitId}`);
    const error = await repo.verifyIntegrity(ledger).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ObjectIntegrityError);
    expect(error).toMatchObject({ oids: [wip.commitOid] });
    expect(await repo.listPinRefs()).toContain(wip.commitOid);
    expect(ledger.getUnitWip(unitId, 0)).toEqual(wip);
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
      const init = await repo.initRun(ledger, { planHash: 'plan-tree' });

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

  it('pins and clears ledger-held attempt trees and releases them on rewindToSafePoint', async () => {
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
      const init = await repo.initRun(ledger, { planHash: 'plan-att' });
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

      const attemptPins = () => ledger.listObjectPins().filter(pin => pin.holder.startsWith('attempt:'));

      // Task IDs need no ref sanitization: the holder lives in run.db and the ref is keyed by OID.
      const taskId = 'unit/a:task..1';
      const pinnedCommit = await repo.pinAttemptTree(ledger, taskId, attemptTree);
      expect(attemptPins()).toEqual([{ holder: `attempt:${taskId}`, oid: pinnedCommit, generation: 0 }]);
      expect(await repo.listPinRefs()).toContain(pinnedCommit);
      expect(await repo.getCommitTree(pinnedCommit)).toBe(attemptTree);

      // Clear single attempt hold (and verify idempotent second call)
      await repo.clearAttemptRef(ledger, taskId);
      expect(attemptPins()).toEqual([]);
      await repo.clearAttemptRef(ledger, taskId);
      expect((await repo.verifyIntegrity(ledger)).sweptPins).toEqual([pinnedCommit]);

      // Re-pin two tasks and verify rewindToSafePoint releases generation-scoped attempt holds
      const task1 = await repo.pinAttemptTree(ledger, 'task-1', attemptTree);
      const task2 = await repo.pinAttemptTree(ledger, 'task-2', attemptTree);
      expect(attemptPins().map(pin => pin.holder)).toEqual(['attempt:task-1', 'attempt:task-2']);

      await repo.rewindToSafePoint(ledger, 'sp-init');
      expect(attemptPins()).toEqual([]);
      expect((await repo.verifyIntegrity(ledger)).sweptPins).toEqual(expect.arrayContaining([task1, task2]));
      const pinRefs = await repo.listPinRefs();
      expect(pinRefs.has(task1) || pinRefs.has(task2)).toBe(false);
    } finally {
      ledger.close();
    }
  });

  it('persists generation-scoped unit WIP checkpoints with CAS fencing and rewind cleanup', async () => {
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
      const init = await repo.initRun(ledger, { planHash: 'plan-wip' });
      await repo.recordSafePoint(ledger, {
        generation: 0,
        name: 'sp-init',
        kind: 'stage',
        commitOid: init.commitOid,
        treeOid: init.treeOid,
        unitCerts: [],
      });

      await writeFile(join(workDir, 'mod1.rs'), 'pub fn m1() -> i32 { 1 }\n');
      const wipTree1 = await repo.writeTreeFromDir(workDir);

      const saved1 = await repo.saveUnitWip({
        ledger,
        accepted: { kind: 'task', taskId: 't01', dischargedObligationIds: ['ob-1'] },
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
          zeroSpine: false,
          dependencyVersions: {},
          updatedAt: new Date().toISOString(),
        },
      });

      const loaded1 = await repo.loadUnitWip('a/b', { generation: 0, planHash: 'plan-wip' }, ledger);
      expect(loaded1?.commitOid).toBe(saved1.commitOid);
      expect(loaded1?.treeOid).toBe(wipTree1);
      expect(loaded1?.work).toEqual([{ kind: 'task', taskId: 't01', commitOid: saved1.commitOid, dischargedObligationIds: ['ob-1'] }]);

      await writeFile(join(workDir, 'mod1.rs'), 'pub fn m1() -> i32 { 42 }\n');
      const detachedAuditTree = await repo.writeTreeFromDir(workDir);
      await writeFile(join(workDir, 'mod1.rs'), 'pub fn m1() -> i32 { 2 }\n');
      const newTree = await repo.writeTreeFromDir(workDir);
      const nextState = {
        ...saved1.state,
        auditWip: { checkpointTree: newTree, waveBaseTree: wipTree1, round: 1, frozenFindings: [], remainingFindings: [],
          shardReceipts: [], groups: [{ id: 'group', findingIds: [], repairPaths: ['mod1.rs'], status: 'pending' as const,
            candidateTree: detachedAuditTree }] },
      };
      let anchor: string | undefined;
      repo.setFaultInjector({
        afterUnitWipPin: ({ commitOid }) => {
          anchor = commitOid;
          throw new Error('interrupted after Git retention');
        },
      });
      await expect(repo.saveUnitWip({
        ledger, treeOid: newTree, expectedOldCommit: saved1.commitOid,
        state: nextState, accepted: { kind: 'task', taskId: 't02' },
      })).rejects.toThrow('interrupted after Git retention');
      expect(anchor).not.toBe(saved1.commitOid);
      expect(await repo.listPinRefs()).toContain(anchor);
      expect(await repo.isAncestor(saved1.commitOid, anchor!)).toBe(true);
      await gitIn(targetRoot, [`--git-dir=${await repo.getGitDir()}`, 'gc', '--prune=now']);
      expect((await gitIn(targetRoot, [`--git-dir=${await repo.getGitDir()}`, 'cat-file', '-t', detachedAuditTree])).trim()).toBe('tree');
      expect(await repo.loadUnitWip('a/b', { generation: 0, planHash: 'plan-wip' }, ledger)).toEqual(saved1);
      repo.setFaultInjector();
      const resumed = await repo.saveUnitWip({
        ledger, treeOid: newTree, expectedOldCommit: saved1.commitOid,
        state: nextState, accepted: { kind: 'task', taskId: 't02' },
      });
      expect(ledger.getUnitWip('a/b', 0)).toEqual(resumed);
      expect(resumed.work).toEqual([...saved1.work, { kind: 'task', taskId: 't02', commitOid: resumed.commitOid }]);

      expect(await repo.loadUnitWip('a/b', { generation: 1, planHash: 'plan-wip' }, ledger)).toBeUndefined();
      await expect(repo.loadUnitWip('a/b', { generation: 0, planHash: 'other-plan' }, ledger)).rejects.toThrow(/binding mismatch/);

      // Stale expected checkpoint cannot replace committed WIP.
      await expect(
        repo.saveUnitWip({
          ledger,
          treeOid: wipTree1,
          expectedOldCommit: '',
          state: saved1.state, accepted: { kind: 'task', taskId: 't03' },
        }),
      ).rejects.toThrow(/Stale unit WIP writer/);

      const wipPins = () => ledger.listObjectPins().filter(pin => pin.holder.startsWith('wip:'));
      expect(wipPins()).toEqual([{ holder: 'wip:a/b', oid: resumed.commitOid, generation: 0 }]);

      // Clearing with a stale expected checkpoint is a no-op; the matching clear releases the hold.
      await repo.clearUnitWip('a/b', 0, ledger, saved1.commitOid);
      expect(ledger.getUnitWip('a/b', 0)).toEqual(resumed);
      await repo.clearUnitWip('a/b', 0, ledger, resumed.commitOid);
      expect(ledger.getUnitWip('a/b', 0)).toBeUndefined();
      expect(wipPins()).toEqual([]);

      await repo.saveUnitWip({
        ledger,
        treeOid: wipTree1,
        expectedOldCommit: '',
        state: { ...saved1.state, unitId: 'a_b' },
      });
      expect(wipPins().map(pin => pin.holder)).toEqual(['wip:a_b']);

      await repo.rewindToSafePoint(ledger, 'sp-init');
      expect(wipPins()).toEqual([]);
      expect(ledger.getUnitWip('a_b', 0)).toBeUndefined();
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

  it('exports recorded commits to operator refs with expected-old compare-and-swap', async () => {
    const root = await makeTempDir('export');
    const targetRoot = join(root, 'target');
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });
    await mkdir(targetRoot, { recursive: true });
    await gitIn(targetRoot, ['init', '--initial-branch=main']);
    await gitIn(targetRoot, ['commit', '--allow-empty', '-m', 'operator base']);
    const operatorHead = (await gitIn(targetRoot, ['rev-parse', 'HEAD'])).trim();
    const repo = new GitWorkspaceRepo({ targetRoot, stateDir: join(root, 'state'), runId: 'run-export' });
    const { ledger, ...init } = await initRun(repo, 'plan-export');
    await writeFile(join(workDir, 'a.ts'), 'a\n');
    const promoted = await repo.promote(ledger, {
      generation: 0,
      planHash: 'plan-export',
      kind: 'task',
      taskId: 'T1',
      expectedParentCommit: init.commitOid,
      resultTreeOid: await repo.writeTreeFromDir(workDir),
    });

    expect(await repo.exportRef({ ref: 'refs/heads/port', commitOid: init.commitOid }))
      .toEqual({ ref: 'refs/heads/port', commitOid: init.commitOid, changed: true });

    // Idempotent re-export of the same commit needs no expectation.
    expect(await repo.exportRef({ ref: 'refs/heads/port', commitOid: init.commitOid }))
      .toEqual({ ref: 'refs/heads/port', commitOid: init.commitOid, previous: init.commitOid, changed: false });

    // Expected-old mismatch fails and leaves the ref unchanged.
    await expect(repo.exportRef({ ref: 'refs/heads/port', commitOid: promoted.commitOid }))
      .rejects.toThrow(ExportConflictError);
    await expect(repo.exportRef({ ref: 'refs/heads/port', commitOid: promoted.commitOid, expectedOld: promoted.commitOid }))
      .rejects.toMatchObject({ name: 'ExportConflictError', expected: promoted.commitOid, actual: init.commitOid });
    expect(await repo.getRef('refs/heads/port')).toBe(init.commitOid);

    expect(await repo.exportRef({ ref: 'refs/heads/port', commitOid: promoted.commitOid, expectedOld: init.commitOid }))
      .toEqual({ ref: 'refs/heads/port', commitOid: promoted.commitOid, previous: init.commitOid, changed: true });
    expect(await repo.getRef('refs/heads/port')).toBe(promoted.commitOid);

    // The AAMF namespace and checked-out branches are never export targets.
    await expect(repo.exportRef({ ref: `${repo.pinNamespace}/${promoted.commitOid}`, commitOid: promoted.commitOid }))
      .rejects.toThrow(/AAMF namespace/);
    await expect(repo.exportRef({ ref: 'refs/aamf/other', commitOid: promoted.commitOid }))
      .rejects.toThrow(/AAMF namespace/);
    await expect(repo.exportRef({ ref: 'refs/heads/main', commitOid: promoted.commitOid, expectedOld: operatorHead }))
      .rejects.toThrow(/checked out/);
    expect((await gitIn(targetRoot, ['rev-parse', 'refs/heads/main'])).trim()).toBe(operatorHead);
    expect(ledger.getHead()).toBe(promoted.commitOid);
  });
});
import { createHash } from 'node:crypto';
