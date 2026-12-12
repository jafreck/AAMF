import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitWorkspaceRepo,
  LineageViolationError,
  MergeQueue,
  OwnershipViolationError,
  PreimageConflictError,
  RunLedger,
  WorktreePool,
  computeCacheSeedKey,
  hashLockfiles,
} from '../../src/workspace/index.js';
import type { LanguagePack } from '../../src/languages/types.js';
import type { GateResult } from '../../src/spec/contracts.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'workspace-tests', 'merge-queue');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

const TEST_LANG_PACK: LanguagePack = {
  id: 'typescript',
  aliases: ['ts'],
  sourceExtension: '.ts',
  usesSrcSubdir: true,
  estimatedLinesPerStub: 5,
  manifestNames: ['package.json'],
  manifestExtensions: [],
  unitRootBarrels: ['src/index.ts'],
  excludedDirs: ['node_modules'],
  buildOutputMarkers: [],
  targetIndexExcludeGlobs: [],
  cacheSeed: {
    envVar: 'TEST_BUILD_CACHE',
    seedSubdir: 'ts-cache',
    lockfiles: ['package.json'],
    stripPaths: ['.cache-lock'],
  },
};

function passingGate(treeOid: string, gateName = 'build-and-test'): GateResult {
  return {
    gateName,
    tier: 1,
    passed: true,
    treeOid,
    durationMs: 10,
    findings: [],
  };
}

function failingGate(treeOid: string, gateName = 'build-and-test'): GateResult {
  return {
    gateName,
    tier: 1,
    passed: false,
    treeOid,
    durationMs: 10,
    findings: [{ id: 'f1', severity: 'critical', category: 'test', message: 'assertion failed' }],
  };
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createHarness(label: string, languagePack: LanguagePack = TEST_LANG_PACK) {
  const root = await makeTempDir(label);
  const targetDir = join(root, 'target');
  const stateDir = join(root, 'state');
  const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-mq' });
  const init = await repo.initIntegration({ planHash: 'plan-mq' });
  const ledger = new RunLedger(join(stateDir, 'run.db'));
  ledger.initRun({ runId: 'run-mq', planHash: 'plan-mq', activeCommit: init.commitOid });
  const gitDir = await repo.getGitDir();
  const pool = new WorktreePool({ gitDir, stateDir, runId: 'run-mq' });
  const published: string[] = [];
  const queue = new MergeQueue({
    gitRepo: repo,
    ledger,
    worktreePool: pool,
    languagePack,
    onPublished: (receipt) => {
      published.push(receipt.opId);
    },
  });
  return { root, targetDir, stateDir, repo, ledger, pool, queue, init, published };
}

describe('MergeQueue & WorktreePool', () => {
  it('merges concurrent non-overlapping tasks and retries on CAS rebase when tip advances during verification', async () => {
    const { repo, ledger, pool, queue, init, published } = await createHarness('concurrent-rebase');
    try {
      // Seed initial repo with package.json & barrel
      const seedLease = await pool.acquire(init.commitOid);
      await mkdir(join(seedLease.path, 'src'), { recursive: true });
      await writeFile(join(seedLease.path, 'package.json'), '{"name":"demo"}\n');
      await writeFile(join(seedLease.path, 'src', 'index.ts'), '// barrel\n');
      const baseTree = await repo.writeTreeFromDir(seedLease.path);
      await seedLease.release();

      const stage = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: baseTree,
      });

      // Two workers start concurrently from stage.commitOid on disjoint ownedPaths
      const leaseA = await pool.acquire(stage.commitOid);
      const leaseB = await pool.acquire(stage.commitOid);
      await writeFile(join(leaseA.path, 'src', 'a.ts'), 'export const a = 1;\n');
      await writeFile(join(leaseB.path, 'src', 'b.ts'), 'export const b = 2;\n');

      // Force deterministic overlap: Task A enters verifyPostWire first and waits until Task B finishes publishing,
      // forcing Task A to observe a moved tip, rebase cleanly onto Task B's commit, re-verify, and publish!
      let releaseTaskA!: () => void;
      const taskAGate = new Promise<void>((r) => {
        releaseTaskA = r;
      });
      let taskAEnteredVerify!: () => void;
      const taskAEntered = new Promise<void>((r) => {
        taskAEnteredVerify = r;
      });
      let taskAVerifyCalls = 0;

      const submitA = queue.submit({
        generation: 0,
        planHash: 'plan-mq',
        taskId: 'T-A',
        unitId: 'U1',
        baseCommit: stage.commitOid,
        worktreePath: leaseA.path,
        ownedPaths: ['src/a.ts'],
        wiringDelta: { exports: ['a'] },
        applyWiring: async (dir) => {
          const current = await readFile(join(dir, 'src', 'index.ts'), 'utf-8');
          if (!current.includes("export * from './a.js';")) {
            await writeFile(join(dir, 'src', 'index.ts'), `${current}export * from './a.js';\n`);
          }
        },
        verifyPostWire: async (ctx) => {
          taskAVerifyCalls += 1;
          if (taskAVerifyCalls === 1) {
            taskAEnteredVerify();
            await taskAGate;
          }
          return { passed: true, gateResults: [passingGate(ctx.treeOid)] };
        },
      });

      await taskAEntered;

      const submitB = queue.submit({
        generation: 0,
        planHash: 'plan-mq',
        taskId: 'T-B',
        unitId: 'U1',
        baseCommit: stage.commitOid,
        worktreePath: leaseB.path,
        ownedPaths: ['src/b.ts'],
        wiringDelta: { exports: ['b'] },
        applyWiring: async (dir) => {
          const current = await readFile(join(dir, 'src', 'index.ts'), 'utf-8');
          if (!current.includes("export * from './b.js';")) {
            await writeFile(join(dir, 'src', 'index.ts'), `${current}export * from './b.js';\n`);
          }
        },
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
      });

      const resB = await submitB;
      expect(resB.status).toBe('merged');
      // Now let Task A finish its first verification and discover the tip moved
      releaseTaskA();

      const resA = await submitA;
      await leaseA.release();
      await leaseB.release();

      expect(resA.status).toBe('merged');
      if (resA.status === 'merged') {
        expect(resA.rebaseAttempts).toBeGreaterThanOrEqual(1);
        expect(resA.wiringPaths).toContain('src/index.ts');
      }
      expect(taskAVerifyCalls).toBe(2);
      expect(published).toHaveLength(2);

      const metrics = queue.getMetrics();
      expect(metrics.mergedCount).toBe(2);
      expect(metrics.rebaseRetries).toBeGreaterThanOrEqual(1);
      expect(metrics.discardedCandidates).toBeGreaterThanOrEqual(1);

      // Final tree contains BOTH a.ts, b.ts, and deterministic exports in src/index.ts!
      const tipTree = await repo.getCommitTree(await repo.getTipCommit());
      const entries = await repo.readTreeEntries(tipTree);
      expect(entries.has('src/a.ts')).toBe(true);
      expect(entries.has('src/b.ts')).toBe(true);
      const barrelContent = await repo.readBlob(entries.get('src/index.ts')!.oid);
      expect(barrelContent).toContain("export * from './a.js';");
      expect(barrelContent).toContain("export * from './b.js';");
    } finally {
      ledger.close();
    }
  });

  it('rejects ownedPaths violations, direct protected manifest/barrel edits, symlinks, and preimage conflicts', async () => {
    const { repo, ledger, pool, queue, init } = await createHarness('violations');
    try {
      const seed = await pool.acquire(init.commitOid);
      await mkdir(join(seed.path, 'src'), { recursive: true });
      await writeFile(join(seed.path, 'package.json'), '{"name":"demo"}\n');
      await writeFile(join(seed.path, 'src', 'index.ts'), '// barrel\n');
      await writeFile(join(seed.path, 'src', 'shared.ts'), 'export const v = 0;\n');
      const baseTree = await repo.writeTreeFromDir(seed.path);
      await seed.release();

      const base = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: baseTree,
      });

      // 1. Out-of-ownership write
      const l1 = await pool.acquire(base.commitOid);
      await writeFile(join(l1.path, 'src', 'other.ts'), 'nope\n');
      await expect(
        queue.submit({
          generation: 0,
          planHash: 'plan-mq',
          taskId: 'T-bad-owner',
          unitId: 'U1',
          baseCommit: base.commitOid,
          worktreePath: l1.path,
          ownedPaths: ['src/allowed.ts'],
          verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
        }),
      ).rejects.toThrow(OwnershipViolationError);
      await l1.release();

      // 2. Direct edit to protected manifest (package.json) or root barrel (src/index.ts)
      const l2 = await pool.acquire(base.commitOid);
      await writeFile(join(l2.path, 'package.json'), '{"name":"tampered"}\n');
      await expect(
        queue.submit({
          generation: 0,
          planHash: 'plan-mq',
          taskId: 'T-bad-manifest',
          unitId: 'U1',
          baseCommit: base.commitOid,
          worktreePath: l2.path,
          ownedPaths: ['package.json'],
          verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
        }),
      ).rejects.toThrow(OwnershipViolationError);
      await l2.release();

      // 3. Symlink creation rejected
      const l3 = await pool.acquire(base.commitOid);
      await symlink('shared.ts', join(l3.path, 'src', 'link.ts'));
      await expect(
        queue.submit({
          generation: 0,
          planHash: 'plan-mq',
          taskId: 'T-bad-symlink',
          unitId: 'U1',
          baseCommit: base.commitOid,
          worktreePath: l3.path,
          ownedPaths: ['src/link.ts'],
          verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
        }),
      ).rejects.toThrow(OwnershipViolationError);
      await l3.release();

      // 4. Preimage conflict when two tasks concurrently edit the same file from the same base
      const l4a = await pool.acquire(base.commitOid);
      const l4b = await pool.acquire(base.commitOid);
      await writeFile(join(l4a.path, 'src', 'shared.ts'), 'export const v = 1;\n');
      await writeFile(join(l4b.path, 'src', 'shared.ts'), 'export const v = 2;\n');

      const res4a = await queue.submit({
        generation: 0,
        planHash: 'plan-mq',
        taskId: 'T-4a',
        unitId: 'U1',
        baseCommit: base.commitOid,
        worktreePath: l4a.path,
        ownedPaths: ['src/shared.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
      });
      expect(res4a.status).toBe('merged');

      await expect(
        queue.submit({
          generation: 0,
          planHash: 'plan-mq',
          taskId: 'T-4b',
          unitId: 'U1',
          baseCommit: base.commitOid,
          worktreePath: l4b.path,
          ownedPaths: ['src/shared.ts'],
          verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
        }),
      ).rejects.toThrow(PreimageConflictError);

      await l4a.release();
      await l4b.release();
    } finally {
      ledger.close();
    }
  });

  it('enforces ordered shared-file lineage (sequentialAfter) and triggers recheckSharedFile callback', async () => {
    const { ledger, pool, queue, init } = await createHarness('ordered-shared');
    try {
      const l1 = await pool.acquire(init.commitOid);
      await mkdir(join(l1.path, 'src'), { recursive: true });
      await writeFile(join(l1.path, 'src', 'shared.ts'), 'export const a = 1;\n');
      const res1 = await queue.submit({
        generation: 0,
        planHash: 'plan-mq',
        taskId: 'A1',
        unitId: 'unit-a',
        baseCommit: init.commitOid,
        worktreePath: l1.path,
        ownedPaths: ['src/shared.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
      });
      await l1.release();
      expect(res1.status).toBe('merged');
      if (res1.status !== 'merged') return;

      // Attempting A2 from stale baseCommit (init.commitOid, NOT descending from A1) MUST fail LineageViolationError!
      const l2Stale = await pool.acquire(init.commitOid);
      await mkdir(join(l2Stale.path, 'src'), { recursive: true });
      await writeFile(join(l2Stale.path, 'src', 'shared.ts'), 'export const a = 1;\nexport const b = 2;\n');
      await expect(
        queue.submit({
          generation: 0,
          planHash: 'plan-mq',
          taskId: 'A2',
          unitId: 'unit-a',
          baseCommit: init.commitOid,
          worktreePath: l2Stale.path,
          ownedPaths: ['src/shared.ts'],
          sequentialAfter: ['A1'],
          verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
        }),
      ).rejects.toThrow(LineageViolationError);
      await l2Stale.release();

      // Properly descending from A1's commit succeeds and triggers recheckSharedFile!
      const l2Fresh = await pool.acquire(res1.commitOid);
      await writeFile(join(l2Fresh.path, 'src', 'shared.ts'), 'export const a = 1;\nexport const b = 2;\n');
      let recheckedPaths: readonly string[] = [];
      let recheckedPreds: readonly string[] = [];

      const res2 = await queue.submit({
        generation: 0,
        planHash: 'plan-mq',
        taskId: 'A2',
        unitId: 'unit-a',
        baseCommit: res1.commitOid,
        worktreePath: l2Fresh.path,
        ownedPaths: ['src/shared.ts'],
        sequentialAfter: ['A1'],
        recheckSharedFile: async (ctx) => {
          recheckedPaths = ctx.sharedFilePaths;
          recheckedPreds = ctx.predecessorTaskIds;
          return { passed: true, gateResults: [passingGate(ctx.treeOid, 'shared-diff-recheck')] };
        },
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
      });
      await l2Fresh.release();

      expect(res2.status).toBe('merged');
      expect(recheckedPaths).toEqual(['src/shared.ts']);
      expect(recheckedPreds).toEqual(['A1']);
    } finally {
      ledger.close();
    }
  });

  it('enforces exclusive narrow facade repair with path restriction and mandatory independent recheck', async () => {
    const { repo, ledger, pool, queue, init } = await createHarness('facade-repair');
    try {
      const seed = await pool.acquire(init.commitOid);
      await mkdir(join(seed.path, 'src'), { recursive: true });
      await writeFile(join(seed.path, 'src', 'facade.ts'), 'export const ok = false;\n');
      await writeFile(join(seed.path, 'src', 'other.ts'), 'export const keep = true;\n');
      const t0 = await repo.writeTreeFromDir(seed.path);
      await seed.release();
      await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t0,
      });

      // 1. Touching file outside allowedFacadePaths throws OwnershipViolationError
      await expect(
        queue.submitFacadeRepair({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'unit-a',
          repairId: 'rep-bad-path',
          allowedFacadePaths: ['src/facade.ts'],
          applyRepair: async ({ worktreePath }) => {
            await writeFile(join(worktreePath, 'src', 'other.ts'), 'tampered\n');
          },
          recheck: async ({ treeOid }) => ({ passed: true, gateResults: [passingGate(treeOid)] }),
        }),
      ).rejects.toThrow(OwnershipViolationError);

      // 2. Failing independent recheck rejects (zero self-waiver) without advancing tip
      const tipBeforeReject = await repo.getTipCommit();
      const rejected = await queue.submitFacadeRepair({
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'unit-a',
        repairId: 'rep-fail-check',
        allowedFacadePaths: ['src/facade.ts'],
        applyRepair: async ({ worktreePath }) => {
          await writeFile(join(worktreePath, 'src', 'facade.ts'), 'export const ok = "still-broken";\n');
        },
        recheck: async ({ treeOid }) => ({
          passed: false,
          gateResults: [failingGate(treeOid, 'independent-recheck')],
          summary: 'still failing contract',
        }),
      });
      expect(rejected.status).toBe('rejected');
      expect(await repo.getTipCommit()).toBe(tipBeforeReject);

      // 3. Valid narrow facade repair with passing independent recheck publishes kind: 'repair'
      const merged = await queue.submitFacadeRepair({
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'unit-a',
        repairId: 'rep-ok',
        allowedFacadePaths: ['src/facade.ts'],
        applyRepair: async ({ worktreePath }) => {
          await writeFile(join(worktreePath, 'src', 'facade.ts'), 'export const ok = true;\n');
        },
        recheck: async ({ treeOid }) => ({
          passed: true,
          gateResults: [passingGate(treeOid, 'independent-recheck')],
        }),
      });
      expect(merged.status).toBe('merged');
      if (merged.status === 'merged') {
        expect(merged.receipt.kind).toBe('repair');
        expect(merged.receipt.authoredDelta.modified).toEqual(['src/facade.ts']);
      }
      expect(queue.getMetrics().facadeRepairCount).toBe(1);

      // 4. Unit repair (`kind: 'repair'`) rebases cleanly over an interleaved sibling commit without CAS failure
      const tipBeforeRepair = await repo.getTipCommit();
      const repairLease = await pool.acquire(tipBeforeRepair);
      const siblingLease = await pool.acquire(tipBeforeRepair);
      try {
        await mkdir(join(repairLease.path, 'crates', 'core', 'src'), { recursive: true });
        await writeFile(join(repairLease.path, 'crates', 'core', 'src', 'record.rs'), 'pub fn fixed() -> i32 { 1 }\n');
        const repairTree = await repo.writeTreeFromDir(repairLease.path);

        // Interleaved sibling commit lands on integration BEFORE unit repair submits
        await mkdir(join(siblingLease.path, 'crates', 'vfs', 'src'), { recursive: true });
        await writeFile(join(siblingLease.path, 'crates', 'vfs', 'src', 'os.rs'), 'pub fn vfs_ok() {}\n');
        const sibRes = await queue.submit({
          generation: 0,
          planHash: 'plan-mq',
          taskId: 'vfs-t01',
          unitId: 'vfs',
          baseCommit: tipBeforeRepair,
          worktreePath: siblingLease.path,
          ownedPaths: ['crates/vfs/src/os.rs'],
          verifyPostWire: async ({ treeOid }) => ({ passed: true, gateResults: [passingGate(treeOid, 'ok')] }),
        });
        expect(sibRes.status).toBe('merged');

        // Unit repair based on stale tipBeforeRepair rebases cleanly onto sibling commit and records kind: 'repair'
        const unitRepairRes = await queue.submit({
          generation: 0,
          planHash: 'plan-mq',
          kind: 'repair',
          taskId: 'unit-repair:core:a1',
          unitId: 'core',
          baseCommit: tipBeforeRepair,
          authoredTreeOid: repairTree,
          ownedPaths: ['crates/core'],
          allowUnitRootBarrel: true,
          verifyPostWire: async () => ({ passed: true, gateResults: [] }),
        });
        expect(unitRepairRes.status).toBe('merged');
        if (unitRepairRes.status === 'merged') {
          expect(unitRepairRes.receipt.kind).toBe('repair');
          expect(unitRepairRes.receipt.taskId).toBeUndefined();
          const finalEntries = await repo.readTreeEntries(unitRepairRes.treeOid);
          expect(finalEntries.has('crates/core/src/record.rs')).toBe(true);
          expect(finalEntries.has('crates/vfs/src/os.rs')).toBe(true);
        }
        // Unit repair must not create a synthetic task row in SQLite
        expect(ledger.getTask('unit-repair:core:a1')).toBeUndefined();
      } finally {
        await repairLease.release();
        await siblingLease.release();
      }
    } finally {
      ledger.close();
    }
  });

  it('promotes CoW cache seeds with lockfile stripping, sanitizes symlinks, and cleans only own orphans', async () => {
    const { stateDir, pool, init } = await createHarness('worktree-pool-cow');
    const cacheSeed = TEST_LANG_PACK.cacheSeed!;

    // 1. Deterministic cache key from lockfiles
    const lease1 = await pool.acquire(init.commitOid, { cacheSeed });
    await writeFile(join(lease1.path, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
    const hashes = await hashLockfiles(lease1.path, cacheSeed.lockfiles);
    const cacheKey = computeCacheSeedKey({
      toolchainVersion: 'node-24',
      lockfileHashes: hashes,
      buildProfile: 'release',
    });
    expect(cacheKey).toMatch(/^[0-9a-f]{64}$/);

    // Populate lease1's private cache dir including nested dirs and a lockfile that must be stripped
    await mkdir(join(lease1.cacheDir!, 'nested'), { recursive: true });
    await writeFile(join(lease1.cacheDir!, 'nested', 'dep.o'), 'obj');
    await writeFile(join(lease1.cacheDir!, 'artifact.bin'), 'compiled-bytes');
    await writeFile(join(lease1.cacheDir!, '.cache-lock'), 'lock');

    const promoted = await pool.promoteSeed(lease1.cacheDir!, cacheKey, cacheSeed);
    expect(promoted).toBe(true);
    // Re-promoting replaces the existing seed atomically
    await writeFile(join(lease1.cacheDir!, 'artifact.bin'), 'compiled-bytes-v2');
    expect(await pool.promoteSeed(lease1.cacheDir!, cacheKey, cacheSeed)).toBe(true);
    await lease1.release();

    // 2. Subsequent lease receives CoW-seeded cache WITHOUT `.cache-lock`
    const lease2 = await pool.acquire(init.commitOid, { cacheSeed, cacheKey });
    expect(lease2.env[cacheSeed.envVar]).toBe(lease2.cacheDir);
    expect(await readFile(join(lease2.cacheDir!, 'artifact.bin'), 'utf-8')).toBe('compiled-bytes-v2');
    expect(await readFile(join(lease2.cacheDir!, 'nested', 'dep.o'), 'utf-8')).toBe('obj');
    expect(await stat(join(lease2.cacheDir!, '.cache-lock')).then(() => true, () => false)).toBe(false);

    // 3. Rejects promoting a cache containing a symlink
    await symlink('artifact.bin', join(lease2.cacheDir!, 'evil-link'));
    const rejectedSeed = await pool.promoteSeed(lease2.cacheDir!, `${cacheKey}-bad`, cacheSeed);
    expect(rejectedSeed).toBe(false);
    await lease2.release();

    // 4. Orphan cleanup removes stale leases & stale admin entries in this runId ONLY, preserving other runs
    const orphanDir = join(pool.runWorktreesDir, 'stale-orphan');
    const otherRunDir = join(stateDir, 'worktrees', 'other-run', 'keep-me');
    const staleAdminDir = join(pool.gitDir, 'worktrees', 'orphan-admin');
    await mkdir(orphanDir, { recursive: true });
    await mkdir(otherRunDir, { recursive: true });
    await mkdir(staleAdminDir, { recursive: true });
    await writeFile(join(staleAdminDir, 'gitdir'), join(pool.runWorktreesDir, 'gone-lease', 'tree', '.git'));
    await writeFile(join(otherRunDir, 'sentinel.txt'), 'keep');

    const cleaned = await pool.cleanupOrphans();
    expect(cleaned).toBeGreaterThanOrEqual(2);
    expect(await stat(orphanDir).then(() => true, () => false)).toBe(false);
    expect(await stat(staleAdminDir).then(() => true, () => false)).toBe(false);
    expect(await readFile(join(otherRunDir, 'sentinel.txt'), 'utf-8')).toBe('keep');
  });

  it('handles file deletions, post-wire verification rejection, and LanguagePack.syncModuleTree', async () => {
    let syncCalled = false;
    const packWithSync: LanguagePack = {
      ...TEST_LANG_PACK,
      syncModuleTree: async (targetRoot) => {
        syncCalled = true;
        await writeFile(join(targetRoot, 'src', 'index.ts'), '// auto-synced\n');
        return { cratesScanned: 1, filesUpdated: ['src/index.ts'], declarationsAdded: 1 };
      },
    };
    const { repo, ledger, pool, queue, init } = await createHarness('delete-and-sync', packWithSync);
    try {
      const seed = await pool.acquire(init.commitOid);
      await mkdir(join(seed.path, 'src'), { recursive: true });
      await writeFile(join(seed.path, 'src', 'index.ts'), '// init\n');
      await writeFile(join(seed.path, 'src', 'obsolete.ts'), 'export const old = 1;\n');
      const t0 = await repo.writeTreeFromDir(seed.path);
      await seed.release();
      const base = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t0,
      });

      // Rejected post-wire verification does NOT advance tip
      const lFail = await pool.acquire(base.commitOid);
      await writeFile(join(lFail.path, 'src', 'fresh.ts'), 'export const x = 1;\n');
      const rejected = await queue.submit({
        generation: 0,
        planHash: 'plan-mq',
        taskId: 'T-reject',
        unitId: 'U1',
        baseCommit: base.commitOid,
        worktreePath: lFail.path,
        ownedPaths: ['src/fresh.ts'],
        verifyPostWire: async (ctx) => ({ passed: false, gateResults: [failingGate(ctx.treeOid)], summary: 'failed tests' }),
      });
      await lFail.release();
      expect(rejected.status).toBe('rejected');
      expect(syncCalled).toBe(true);
      expect(await repo.getTipCommit()).toBe(base.commitOid);

      // Clean file deletion merges and removes file from tip tree
      const lDel = await pool.acquire(base.commitOid);
      await rm(join(lDel.path, 'src', 'obsolete.ts'));
      const deleted = await queue.submit({
        generation: 0,
        planHash: 'plan-mq',
        taskId: 'T-del',
        unitId: 'U1',
        baseCommit: base.commitOid,
        worktreePath: lDel.path,
        ownedPaths: ['src/obsolete.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [passingGate(ctx.treeOid)] }),
      });
      await lDel.release();
      expect(deleted.status).toBe('merged');
      const tipEntries = await repo.readTreeEntries(await repo.getCommitTree(await repo.getTipCommit()));
      expect(tipEntries.has('src/obsolete.ts')).toBe(false);
    } finally {
      ledger.close();
    }
  });
});
