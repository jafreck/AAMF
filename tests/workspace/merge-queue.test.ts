import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitWorkspaceRepo,
  MaxRebaseAttemptsError,
  MergeQueue,
  OwnershipViolationError,
  PreimageConflictError,
  RunLedger,
  StaleUnitEpochError,
  UnitLocalMergeQueue,
  WorktreePool,
  computeCacheSeedKey,
  hashLockfiles,
} from '../../src/workspace/index.js';
import type { LanguagePack } from '../../src/languages/types.js';
import type { GateResult } from '../../src/spec/contracts.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'workspace', 'merge-queue');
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

/** Unit tips live on registered `units` rows; publications only advance tips of known units. */
function registerUnits(ledger: RunLedger, ...unitIds: string[]): void {
  for (const unitId of unitIds) ledger.upsertUnit(0, { unitId, targetPath: `packages/${unitId}`, status: 'pending' });
}

async function createHarness(
  label: string,
  languagePack: LanguagePack = TEST_LANG_PACK,
  maxRebaseAttempts?: number,
) {
  const root = await makeTempDir(label);
  const targetDir = join(root, 'target');
  const stateDir = join(root, 'state');
  const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-mq' });
  const ledger = new RunLedger(join(stateDir, 'run.db'));
  const init = await repo.initRun(ledger, { planHash: 'plan-mq' });
  const gitDir = await repo.getGitDir();
  const pool = new WorktreePool({ gitDir, stateDir, runId: 'run-mq' });
  const published: string[] = [];
  const queue = new MergeQueue({
    gitRepo: repo,
    ledger,
    worktreePool: pool,
    languagePack,
    ...(maxRebaseAttempts !== undefined ? { maxRebaseAttempts } : {}),
    onPublished: (receipt) => {
      published.push(receipt.opId);
    },
  });
  return { root, targetDir, stateDir, repo, ledger, pool, queue, init, published };
}

describe('MergeQueue & WorktreePool', () => {
  it('does not publish a generated lockfile when the gate actually verified a different tree', async () => {
    const { repo, ledger, queue, init } = await createHarness('prepared-tree-evidence');
    try {
      const result = await queue.submitUnitBranch({
        generation: 0, planHash: 'plan-mq', unitId: 'core',
        baseCommit: init.commitOid, authoredTreeOid: init.treeOid,
        ownedUnitPaths: ['core'], pinnedDependencyVersions: {}, getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [passingGate(init.treeOid)],
        prepareComposedTree: async ({ worktreePath }) => {
          await writeFile(join(worktreePath, 'Cargo.lock'), 'prepared\n');
          const prepared = await repo.writeTreeFromDir(worktreePath);
          await writeFile(join(worktreePath, 'Cargo.lock'), 'different\n');
          const checked = await repo.writeTreeFromDir(worktreePath);
          return {
            passed: true, resolvedTreeOid: prepared,
            gateResults: [{ ...passingGate(prepared), evidence: { verificationTreeOid: checked } }],
          };
        },
      });
      expect(result).toMatchObject({ status: 'rejected', reason: /prepared publication tree/ });
      expect(ledger.getHead()).toBe(init.commitOid);
    } finally {
      ledger.close();
    }
  });

  it('publishes concurrent disjoint unit branches via submitUnitBranch with automatic rebase and safe cuts', async () => {
    const { repo, ledger, pool, queue, init, published } = await createHarness('concurrent-units');
    try {
      registerUnits(ledger, 'u-a', 'u-b');
      const seedLease = await pool.acquire(init.commitOid);
      await writeFile(join(seedLease.path, 'package.json'), '{"name":"demo"}\n');
      const baseTree = await repo.writeTreeFromDir(seedLease.path);
      await seedLease.release();

      const stage = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: baseTree,
      });

      const leaseA = await pool.acquire(stage.commitOid);
      const leaseB = await pool.acquire(stage.commitOid);
      await mkdir(join(leaseA.path, 'packages/u-a/src'), { recursive: true });
      await writeFile(join(leaseA.path, 'packages/u-a/src/a.ts'), 'export const a = 1;\n');
      const treeA = await repo.writeTreeFromDir(leaseA.path);

      await mkdir(join(leaseB.path, 'packages/u-b/src'), { recursive: true });
      await writeFile(join(leaseB.path, 'packages/u-b/src/b.ts'), 'export const b = 2;\n');
      const treeB = await repo.writeTreeFromDir(leaseB.path);
      await leaseA.release();
      await leaseB.release();

      let cutSeq = 0;
      const recordedCuts: string[] = [];

      const [resA, resB] = await Promise.all([
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'u-a',
          baseCommit: stage.commitOid,
          authoredTreeOid: treeA,
          ownedUnitPaths: ['packages/u-a'],
          pinnedDependencyVersions: {},
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [passingGate(treeA, 'unit-a-gate')],
          reverifyAfterRebase: async ({ treeOid }) => ({ passed: true, gateResults: [passingGate(treeOid, 'unit-a-rebased')] }),
          recordSafeCut: {
            nextCutName: () => `cut-${++cutSeq}`,
            onRecorded: (sp) => recordedCuts.push(sp.name),
          },
        }),
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'u-b',
          baseCommit: stage.commitOid,
          authoredTreeOid: treeB,
          ownedUnitPaths: ['packages/u-b'],
          pinnedDependencyVersions: {},
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [passingGate(treeB, 'unit-b-gate')],
          reverifyAfterRebase: async ({ treeOid }) => ({ passed: true, gateResults: [passingGate(treeOid, 'unit-b-rebased')] }),
          recordSafeCut: {
            nextCutName: () => `cut-${++cutSeq}`,
            onRecorded: (sp) => recordedCuts.push(sp.name),
          },
        }),
      ]);

      expect(resA.status).toBe('merged');
      expect(resB.status).toBe('merged');
      expect(published).toHaveLength(2);
      expect(recordedCuts).toEqual(['cut-1', 'cut-2']);

      const finalTip = ledger.getHead();
      const finalReceipt = ledger.getReceipt(finalTip)!;
      expect(finalReceipt.gateEvidence.some(gate => gate.treeOid === finalReceipt.resultTreeOid)).toBe(true);
      const entries = await repo.readTreeEntries(await repo.getCommitTree(finalTip));
      expect(entries.has('packages/u-a/src/a.ts')).toBe(true);
      expect(entries.has('packages/u-b/src/b.ts')).toBe(true);
      expect(ledger.getUnitTips(['u-a', 'u-b'])).toEqual({
        'u-a': resA.status === 'merged' ? resA.commitOid : undefined,
        'u-b': resB.status === 'merged' ? resB.commitOid : undefined,
      });
      expect(ledger.listSafePoints().map((point) => point.name).sort()).toEqual(['cut-1', 'cut-2']);
      expect(queue.getMetrics().mergedCount).toBe(2);
    } finally {
      ledger.close();
    }
  });

  it('rejects out-of-scope paths, protected root manifests, symlinks, preimage conflicts, and non-retryable lock violations', async () => {
    const { repo, ledger, pool, queue, init } = await createHarness('guards');
    try {
      const seedLease = await pool.acquire(init.commitOid);
      await mkdir(join(seedLease.path, 'packages/u1/src'), { recursive: true });
      await writeFile(join(seedLease.path, 'package.json'), '{"name":"demo"}\n');
      await writeFile(join(seedLease.path, 'packages/u1/src/file.ts'), 'export const v = 1;\n');
      const t0 = await repo.writeTreeFromDir(seedLease.path);
      await seedLease.release();
      const base = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t0,
      });

      const lOut = await pool.acquire(base.commitOid);
      await mkdir(join(lOut.path, 'packages/u2/src'), { recursive: true });
      await writeFile(join(lOut.path, 'packages/u2/src/evil.ts'), 'export const evil = 1;\n');
      const outTree = await repo.writeTreeFromDir(lOut.path);
      await lOut.release();
      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'u1',
          baseCommit: base.commitOid,
          authoredTreeOid: outTree,
          ownedUnitPaths: ['packages/u1'],
          pinnedDependencyVersions: {},
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [passingGate(outTree)],
        }),
      ).rejects.toThrow(OwnershipViolationError);

      const lManifest = await pool.acquire(base.commitOid);
      await writeFile(join(lManifest.path, 'package.json'), '{"name":"hacked"}\n');
      const manifestTree = await repo.writeTreeFromDir(lManifest.path);
      await lManifest.release();
      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'u1',
          baseCommit: base.commitOid,
          authoredTreeOid: manifestTree,
          ownedUnitPaths: ['packages/u1'],
          pinnedDependencyVersions: {},
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [passingGate(manifestTree)],
        }),
      ).rejects.toThrow(/root workspace manifests/i);

      const lSym = await pool.acquire(base.commitOid);
      await symlink('file.ts', join(lSym.path, 'packages/u1/src/link.ts'));
      const symTree = await repo.writeTreeFromDir(lSym.path);
      await lSym.release();
      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'u1',
          baseCommit: base.commitOid,
          authoredTreeOid: symTree,
          ownedUnitPaths: ['packages/u1'],
          pinnedDependencyVersions: {},
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [passingGate(symTree)],
        }),
      ).rejects.toThrow(OwnershipViolationError);

      const l1 = await pool.acquire(base.commitOid);
      const l2 = await pool.acquire(base.commitOid);
      await writeFile(join(l1.path, 'packages/u1/src/file.ts'), 'export const v = 2;\n');
      await writeFile(join(l2.path, 'packages/u1/src/file.ts'), 'export const v = 3;\n');
      const tree1 = await repo.writeTreeFromDir(l1.path);
      const tree2 = await repo.writeTreeFromDir(l2.path);
      await l1.release();
      await l2.release();

      const first = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'u1',
        baseCommit: base.commitOid,
        authoredTreeOid: tree1,
        ownedUnitPaths: ['packages/u1'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [passingGate(tree1)],
      });
      expect(first.status).toBe('merged');

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'u1',
          baseCommit: base.commitOid,
          authoredTreeOid: tree2,
          ownedUnitPaths: ['packages/u1'],
          pinnedDependencyVersions: {},
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [passingGate(tree2)],
        }),
      ).rejects.toThrow(PreimageConflictError);

      const lValid = await pool.acquire(ledger.getHead());
      await writeFile(join(lValid.path, 'packages/u1/src/extra.ts'), 'export const e = 1;\n');
      const validTree = await repo.writeTreeFromDir(lValid.path);
      await lValid.release();
      const rejectedLock = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'u1',
        baseCommit: ledger.getHead(),
        authoredTreeOid: validTree,
        ownedUnitPaths: ['packages/u1'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [passingGate(validTree)],
        validateUnderWriterLock: () => ({ ok: false, retryable: false, reason: 'policy invariant violated' }),
      });
      expect(rejectedLock.status).toBe('rejected');
      expect(queue.getMetrics().discardedCandidates).toBeGreaterThanOrEqual(1);
    } finally {
      ledger.close();
    }
  });

  it('allocates all target and co-evolved unit versions before atomically publishing integration', async () => {
    const { repo, ledger, pool, queue, init } = await createHarness('atomic-unit-versions');
    try {
      const sharedV1 = await repo.promote(ledger, {
        generation: 0, planHash: 'plan-mq', kind: 'stage',
        expectedParentCommit: init.commitOid, resultTreeOid: init.treeOid,
        unitVersionRefs: [{ unitId: 'shared', version: 1 }],
      });
      const lease = await pool.acquire(sharedV1.commitOid);
      await mkdir(join(lease.path, 'packages/consumer/src'), { recursive: true });
      await writeFile(join(lease.path, 'packages/consumer/src/index.ts'), 'export const value = 1;\n');
      const tree = await repo.writeTreeFromDir(lease.path);
      await lease.release();

      const result = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-mq',
        kind: 'api-evolution',
        unitId: 'consumer',
        baseCommit: sharedV1.commitOid,
        authoredTreeOid: tree,
        ownedUnitPaths: ['packages/consumer'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        additionalUnitRefUpdates: [{ unitId: 'shared' }],
        initialGateResults: [passingGate(tree)],
        buildUnitMeta: () => ({
          status: 'certified',
          unitVersion: 1,
          dependencyVersions: {},
          evidenceClass: 'unit-tests-only',
          prerequisiteContracts: {},
          upgradedDependents: [{ unitId: 'shared', coEvolved: true, unitVersion: 1 }],
        }),
      });

      expect(result.status).toBe('merged');
      if (result.status !== 'merged') return;
      expect(result.receipt.unitMeta?.unitVersion).toBe(1);
      expect(result.receipt.unitMeta?.upgradedDependents).toEqual([
        { unitId: 'shared', coEvolved: true, unitVersion: 2 },
      ]);
      expect(ledger.listUnitVersions()).toEqual([
        { unitId: 'consumer', version: 1, commitOid: result.commitOid },
        { unitId: 'shared', version: 1, commitOid: sharedV1.commitOid },
        { unitId: 'shared', version: 2, commitOid: result.commitOid },
      ]);
    } finally {
      ledger.close();
    }
  });

  it('recomposes and retries when a concurrent publication wins the head CAS after the candidate is pinned', async () => {
    const { repo, ledger, pool, queue, init } = await createHarness('head-cas-retry');
    try {
      const lease = await pool.acquire(init.commitOid);
      await mkdir(join(lease.path, 'packages/consumer/src'), { recursive: true });
      await writeFile(join(lease.path, 'packages/consumer/src/index.ts'), 'export const value = 2;\n');
      const tree = await repo.writeTreeFromDir(lease.path);
      await rm(join(lease.path, 'packages'), { recursive: true });
      await writeFile(join(lease.path, 'README.md'), 'racing\n');
      const racingTree = await repo.writeTreeFromDir(lease.path);
      await lease.release();

      let racing: { commitOid: string } | undefined;
      let losingCommit: string | undefined;
      repo.setFaultInjector({
        beforeCommit: async ({ opId, commitOid }) => {
          if (opId !== 'cas-loser' || racing) return;
          losingCommit = commitOid;
          // Another writer claims both the head and consumer@v1 inside the commit window.
          racing = await repo.promote(ledger, {
            generation: 0, planHash: 'plan-mq', kind: 'stage',
            expectedParentCommit: init.commitOid, resultTreeOid: racingTree,
            unitVersionRefs: [{ unitId: 'consumer', version: 1 }],
          });
        },
      });

      const reverified: string[] = [];
      const result = await queue.submitUnitBranch({
        opId: 'cas-loser',
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'consumer',
        baseCommit: init.commitOid,
        authoredTreeOid: tree,
        ownedUnitPaths: ['packages/consumer'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [passingGate(tree)],
        reverifyAfterRebase: async ({ treeOid, baseCommit }) => {
          reverified.push(baseCommit);
          return { passed: true, gateResults: [passingGate(treeOid, 'reverify')] };
        },
      });

      expect(result).toMatchObject({ status: 'merged', rebaseAttempts: 1 });
      if (result.status !== 'merged' || !racing || !losingCommit) throw new Error('expected a lost CAS followed by a merge');
      expect(reverified).toEqual([racing.commitOid]);
      expect(ledger.getHead()).toBe(result.commitOid);
      expect(await repo.getCommitParents(result.commitOid)).toEqual([racing.commitOid]);
      expect(ledger.getReceipt(losingCommit)).toBeUndefined();
      expect(ledger.getIntent('cas-loser')?.commitOid).toBe(result.commitOid);
      expect(ledger.listUnitVersions('consumer')).toEqual([
        { unitId: 'consumer', version: 1, commitOid: racing.commitOid },
        { unitId: 'consumer', version: 2, commitOid: result.commitOid },
      ]);
      const entries = await repo.readTreeEntries(result.treeOid);
      expect(entries.has('README.md') && entries.has('packages/consumer/src/index.ts')).toBe(true);
      expect(queue.getMetrics()).toMatchObject({ rebaseRetries: 1, discardedCandidates: 1, mergedCount: 1 });
      expect((await repo.verifyIntegrity(ledger)).sweptPins).toContain(losingCommit);
    } finally {
      repo.setFaultInjector();
      ledger.close();
    }
  });

  it('re-verifies outside writerLock when upstream dependency evolved in flight and handles deletion + max rebase exhaustion', async () => {
    const { repo, ledger, pool, queue, init } = await createHarness('dep-evolution-rebase', TEST_LANG_PACK, 2);
    try {
      registerUnits(ledger, 'core', 'app');
      const seed = await pool.acquire(init.commitOid);
      await mkdir(join(seed.path, 'packages/core/src'), { recursive: true });
      await mkdir(join(seed.path, 'packages/app/src'), { recursive: true });
      await writeFile(join(seed.path, 'packages/core/src/api.ts'), 'export const api = 1;\n');
      await writeFile(join(seed.path, 'packages/app/src/obsolete.ts'), 'export const old = 1;\n');
      const t0 = await repo.writeTreeFromDir(seed.path);
      await seed.release();

      const base = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t0,
      });

      const lCore = await pool.acquire(base.commitOid);
      await writeFile(join(lCore.path, 'packages/core/src/api.ts'), 'export const api = 2;\n');
      const coreV2Tree = await repo.writeTreeFromDir(lCore.path);
      await lCore.release();
      const coreV2 = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'core',
        baseCommit: base.commitOid,
        authoredTreeOid: coreV2Tree,
        ownedUnitPaths: ['packages/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [passingGate(coreV2Tree, 'core-v2')],
      });
      expect(coreV2.status).toBe('merged');
      if (coreV2.status !== 'merged') return;

      const lApp = await pool.acquire(base.commitOid);
      await rm(join(lApp.path, 'packages/app/src/obsolete.ts'));
      await writeFile(join(lApp.path, 'packages/app/src/app.ts'), 'export const app = 1;\n');
      const appTree = await repo.writeTreeFromDir(lApp.path);
      await lApp.release();

      // Rejects unverified submissions (empty or failing deterministic gates) and
      // rejects rebase re-verification that claims passed: true without passing gates.
      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'app',
          baseCommit: base.commitOid,
          authoredTreeOid: appTree,
          ownedUnitPaths: ['packages/app'],
          pinnedDependencyVersions: { core: base.commitOid },
          getCurrentUpstreamTips: async () => ({ core: coreV2.commitOid }),
        }),
      ).rejects.toThrow('at least one passing gate is required');

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'app',
          baseCommit: base.commitOid,
          authoredTreeOid: appTree,
          ownedUnitPaths: ['packages/app'],
          pinnedDependencyVersions: { core: base.commitOid },
          getCurrentUpstreamTips: async () => ({ core: coreV2.commitOid }),
          initialGateResults: [failingGate(appTree)],
        }),
      ).rejects.toThrow('failing gate(s)');

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'app',
          baseCommit: base.commitOid,
          authoredTreeOid: appTree,
          ownedUnitPaths: ['packages/app'],
          pinnedDependencyVersions: { core: base.commitOid },
          getCurrentUpstreamTips: async () => ({ core: coreV2.commitOid }),
          initialGateResults: [passingGate(appTree, 'app-init')],
          reverifyAfterRebase: async () => ({ passed: true, gateResults: [] }),
        }),
      ).rejects.toThrow('at least one passing gate is required');

      let sawStaleUpstream: readonly string[] = [];
      let sawChangelog = '';
      let currentCore: string = coreV2.commitOid;
      let publishedDuringRead = false;
      const appRes = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'app',
        baseCommit: base.commitOid,
        authoredTreeOid: appTree,
        ownedUnitPaths: ['packages/app'],
        pinnedDependencyVersions: { core: base.commitOid },
        getCurrentUpstreamTips: async () => {
          const snapshot = currentCore;
          if (!publishedDuringRead) {
            publishedDuringRead = true;
            const unitVersion = ledger.nextUnitVersion('core');
            const updated = await repo.promote(ledger, {
              generation: 0, planHash: 'plan-mq', kind: 'api-evolution', unitId: 'core',
              expectedParentCommit: coreV2.commitOid, resultTreeOid: coreV2.treeOid,
              unitVersionRefs: [{ unitId: 'core', version: unitVersion }],
              unitMeta: { unitVersion, status: 'certified', evidenceClass: 'unit-tests-only', dependencyVersions: {}, prerequisiteContracts: {} },
            });
            currentCore = updated.commitOid;
          }
          return { core: snapshot };
        },
        initialGateResults: [passingGate(appTree, 'app-init')],
        reverifyAfterRebase: async (ctx) => {
          sawStaleUpstream = ctx.staleUpstreamUnits;
          sawChangelog = ctx.upstreamChangelogDiff;
          return { passed: true, gateResults: [passingGate(ctx.treeOid, 'reverify')] };
        },
      });
      expect(appRes.status).toBe('merged');
      if (appRes.status === 'merged') {
        expect(appRes.rebasedOnUpstreamEvolution).toBe(true);
        expect(appRes.published).toEqual({
          kind: 'published',
          pureTreeOid: appRes.treeOid,
          commitOid: appRes.commitOid,
        });
        expect(appRes.dependencyVersions).toEqual({ core: currentCore });
        const entries = await repo.readTreeEntries(appRes.treeOid);
        expect(entries.has('packages/app/src/obsolete.ts')).toBe(false);
        expect(entries.has('packages/app/src/app.ts')).toBe(true);
      }
      expect(sawStaleUpstream).toEqual(['core']);
      expect(sawChangelog).toContain('packages/core/src/api.ts');

      const tipNow = ledger.getHead();
      const lFail = await pool.acquire(tipNow);
      await writeFile(join(lFail.path, 'packages/app/src/fail.ts'), 'export const bad = 1;\n');
      const failTree = await repo.writeTreeFromDir(lFail.path);
      await lFail.release();
      const rejected = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-mq',
        unitId: 'app',
        baseCommit: tipNow,
        authoredTreeOid: failTree,
        ownedUnitPaths: ['packages/app'],
        pinnedDependencyVersions: { core: base.commitOid },
        getCurrentUpstreamTips: async () => ({ core: currentCore }),
        initialGateResults: [passingGate(failTree, 'app-v2-init')],
        reverifyAfterRebase: async (ctx) => ({
          passed: false,
          gateResults: [failingGate(ctx.treeOid)],
          summary: 'incompatible with current core',
        }),
      });
      expect(rejected.status).toBe('rejected');

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-mq',
          unitId: 'app',
          baseCommit: tipNow,
          authoredTreeOid: failTree,
          ownedUnitPaths: ['packages/app'],
          pinnedDependencyVersions: { core: currentCore },
          getCurrentUpstreamTips: async () => ({ core: currentCore }),
          initialGateResults: [passingGate(failTree, 'app-v2-init')],
          validateUnderWriterLock: () => ({ ok: false, retryable: true, reason: 'concurrent dep grew' }),
        }),
      ).rejects.toThrow(MaxRebaseAttemptsError);
    } finally {
      ledger.close();
    }
  });

  it('merges parallel leaf deltas deterministically via UnitLocalMergeQueue and rejects overlaps or out-of-unit edits', async () => {
    const { repo, ledger, pool, init } = await createHarness('unit-local-queue');
    try {
      const seed = await pool.acquire(init.commitOid);
      await mkdir(join(seed.path, 'packages/wide/src'), { recursive: true });
      await writeFile(join(seed.path, 'packages/wide/src/spine.ts'), 'export const spine = 1;\n');
      const spineTree = await repo.writeTreeFromDir(seed.path);
      await seed.release();

      const localQueue = new UnitLocalMergeQueue({
        gitRepo: repo,
        unitId: 'wide',
        unitTargetPath: 'packages/wide',
        initialCommit: init.commitOid,
        initialTreeOid: spineTree,
      });

      const l1 = await pool.acquire(init.commitOid);
      const l2 = await pool.acquire(init.commitOid);
      await repo.materializeTreeToDir(spineTree, l1.path);
      await repo.materializeTreeToDir(spineTree, l2.path);
      await writeFile(join(l1.path, 'packages/wide/src/leaf1.ts'), 'export const l1 = 1;\n');
      await writeFile(join(l2.path, 'packages/wide/src/leaf2.ts'), 'export const l2 = 2;\n');
      const t1 = await repo.writeTreeFromDir(l1.path);
      const t2 = await repo.writeTreeFromDir(l2.path);
      await l1.release();
      await l2.release();

      await Promise.all([
        localQueue.mergeLeafDelta({
          taskId: 'wide-t1',
          baseTreeOid: spineTree,
          leafTreeOid: t1,
          ownedPaths: ['packages/wide/src/leaf1.ts'],
        }),
        localQueue.mergeLeafDelta({
          taskId: 'wide-t2',
          baseTreeOid: spineTree,
          leafTreeOid: t2,
          ownedPaths: ['packages/wide/src/leaf2.ts'],
        }),
      ]);

      const tip = localQueue.getTip();
      const entries = await repo.readTreeEntries(tip.treeOid);
      expect(entries.has('packages/wide/src/spine.ts')).toBe(true);
      expect(entries.has('packages/wide/src/leaf1.ts')).toBe(true);
      expect(entries.has('packages/wide/src/leaf2.ts')).toBe(true);

      const lBad = await pool.acquire(init.commitOid);
      await repo.materializeTreeToDir(tip.treeOid, lBad.path);
      await writeFile(join(lBad.path, 'packages/wide/src/spine.ts'), 'export const spine = 999;\n');
      const badTree = await repo.writeTreeFromDir(lBad.path);
      await lBad.release();
      await expect(
        localQueue.mergeLeafDelta({
          taskId: 'wide-t3',
          baseTreeOid: tip.treeOid,
          leafTreeOid: badTree,
          ownedPaths: ['packages/wide/src/leaf3.ts'],
        }),
      ).rejects.toThrow(OwnershipViolationError);

      // onBeforeAdvance runs inside the serialization lock: throwing leaves tip unchanged,
      // and returning a durable commit OID advances the tip to that exact commit.
      const l3 = await pool.acquire(init.commitOid);
      await repo.materializeTreeToDir(tip.treeOid, l3.path);
      await writeFile(join(l3.path, 'packages/wide/src/leaf3.ts'), 'export const l3 = 3;\n');
      const t3 = await repo.writeTreeFromDir(l3.path);
      await l3.release();

      await expect(
        localQueue.mergeLeafDelta({
          taskId: 'wide-t3',
          baseTreeOid: tip.treeOid,
          leafTreeOid: t3,
          ownedPaths: ['packages/wide/src/leaf3.ts'],
          onBeforeAdvance: async () => {
            throw new Error('simulated WIP CAS failure');
          },
        }),
      ).rejects.toThrow('simulated WIP CAS failure');
      expect(localQueue.getTip()).toEqual(tip);

      const merged3 = await localQueue.mergeLeafDelta({
        taskId: 'wide-t3',
        baseTreeOid: tip.treeOid,
        leafTreeOid: t3,
        ownedPaths: ['packages/wide/src/leaf3.ts'],
        onBeforeAdvance: async ({ prevCommitOid, nextTreeOid }) =>
          repo.createLocalCheckpointCommit(prevCommitOid, nextTreeOid, 'aamf: custom wip commit'),
      });
      expect(localQueue.getTip().commitOid).toBe(merged3.commitOid);
      const entries3 = await repo.readTreeEntries(localQueue.getTip().treeOid);
      expect(entries3.has('packages/wide/src/leaf3.ts')).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it('supports UnitLocalMergeQueue.rebaseOntoFreshTip (idempotent, fail-closed, path-validated) and StaleUnitEpochError', async () => {
    const { repo, ledger, pool, init } = await createHarness('unit-local-rebase-epoch');
    try {
      // Seed base commit with core@v1 and wide skeleton
      const seed = await pool.acquire(init.commitOid);
      await mkdir(join(seed.path, 'packages/core/src'), { recursive: true });
      await mkdir(join(seed.path, 'packages/wide/src'), { recursive: true });
      await writeFile(join(seed.path, 'packages/core/src/api.ts'), 'export const v = 1;\n');
      await writeFile(join(seed.path, 'packages/wide/src/obsolete.ts'), 'export const old = 1;\n');
      const forkTree = await repo.writeTreeFromDir(seed.path);
      await seed.release();
      const basePromo = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: forkTree,
      });

      // Unit-local spine adds spine.ts and deletes obsolete.ts on top of forkCommit
      const spineLease = await pool.acquire(basePromo.commitOid);
      await writeFile(join(spineLease.path, 'packages/wide/src/spine.ts'), 'export const spine = 1;\n');
      await rm(join(spineLease.path, 'packages/wide/src/obsolete.ts'));
      const spineTree = await repo.writeTreeFromDir(spineLease.path);
      await spineLease.release();
      const spineCommit = await repo.createLocalCheckpointCommit(
        basePromo.commitOid,
        spineTree,
        'aamf: wide spine',
      );

      const localQueue = new UnitLocalMergeQueue({
        gitRepo: repo,
        unitId: 'wide',
        unitTargetPath: 'packages/wide',
        initialCommit: spineCommit,
        initialTreeOid: spineTree,
        initialForkCommit: basePromo.commitOid,
        initialForkTreeOid: forkTree,
      });
      expect(localQueue.getTip()).toEqual({
        commitOid: spineCommit,
        treeOid: spineTree,
        forkCommit: basePromo.commitOid,
        forkTreeOid: forkTree,
        epoch: 0,
      });

      // Prepare a leaf delta against epoch 0 BEFORE upstream evolves
      const leafLease = await pool.acquire(basePromo.commitOid);
      await repo.materializeTreeToDir(spineTree, leafLease.path);
      await writeFile(join(leafLease.path, 'packages/wide/src/leaf_b.ts'), 'export const b = 1;\n');
      const leafBTree = await repo.writeTreeFromDir(leafLease.path);
      await leafLease.release();

      // Upstream core evolves to v2 on integration
      const coreLease = await pool.acquire(basePromo.commitOid);
      await writeFile(join(coreLease.path, 'packages/core/src/api.ts'), 'export const v = 2;\n');
      const coreV2Tree = await repo.writeTreeFromDir(coreLease.path);
      await coreLease.release();
      const coreV2 = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'api-evolution',
        unitId: 'core',
        expectedParentCommit: basePromo.commitOid,
        resultTreeOid: coreV2Tree,
      });

      // 1. Idempotent no-op when newBaseCommit === forkCommit
      let hookCalled = false;
      const noop = await localQueue.rebaseOntoFreshTip({
        newBaseCommit: basePromo.commitOid,
        newBaseTreeOid: forkTree,
        onRebased: async () => {
          hookCalled = true;
        },
      });
      expect(noop.changed).toBe(false);
      expect(noop.epoch).toBe(0);
      expect(hookCalled).toBe(false);

      // 2. Fail-closed when onRebased throws -> queue state untouched
      const tipBeforeFail = localQueue.getTip();
      await expect(
        localQueue.rebaseOntoFreshTip({
          newBaseCommit: coreV2.commitOid,
          newBaseTreeOid: coreV2.treeOid,
          onRebased: async () => {
            throw new Error('repair failed');
          },
        }),
      ).rejects.toThrow('repair failed');
      expect(localQueue.getTip()).toEqual(tipBeforeFail);

      // 3. Rejects onRebased treeOid with out-of-unit edit or symlink -> queue state untouched
      const badLease = await pool.acquire(coreV2.commitOid);
      await writeFile(join(badLease.path, 'packages/core/src/api.ts'), 'export const v = 999;\n');
      const badOutOfUnitTree = await repo.writeTreeFromDir(badLease.path);
      await badLease.release();
      await expect(
        localQueue.rebaseOntoFreshTip({
          newBaseCommit: coreV2.commitOid,
          newBaseTreeOid: coreV2.treeOid,
          onRebased: async () => ({ treeOid: badOutOfUnitTree }),
        }),
      ).rejects.toThrow(OwnershipViolationError);
      expect(localQueue.getTip()).toEqual(tipBeforeFail);

      const symLease = await pool.acquire(coreV2.commitOid);
      await symlink('spine.ts', join(symLease.path, 'packages/wide/src/bad_link.ts'));
      const symTree = await repo.writeTreeFromDir(symLease.path);
      await symLease.release();
      await expect(
        localQueue.rebaseOntoFreshTip({
          newBaseCommit: coreV2.commitOid,
          newBaseTreeOid: coreV2.treeOid,
          onRebased: async () => ({ treeOid: symTree }),
        }),
      ).rejects.toThrow(OwnershipViolationError);
      expect(localQueue.getTip()).toEqual(tipBeforeFail);

      // 4. Valid rebaseOntoFreshTip with in-unit repair tree + custom commit advances fork & epoch
      const rebased = await localQueue.rebaseOntoFreshTip({
        newBaseCommit: coreV2.commitOid,
        newBaseTreeOid: coreV2.treeOid,
        onRebased: async ({ rebasedTreeOid }) => {
          const repairLease = await pool.acquire(coreV2.commitOid);
          try {
            await repo.materializeTreeToDir(rebasedTreeOid, repairLease.path);
            await writeFile(join(repairLease.path, 'packages/wide/src/spine.ts'), 'export const spine = 2;\n');
            const repairedTree = await repo.writeTreeFromDir(repairLease.path);
            const customCommit = await repo.createLocalCheckpointCommit(
              coreV2.commitOid,
              repairedTree,
              'aamf: wide rebased+repaired',
            );
            return { treeOid: repairedTree, commitOid: customCommit };
          } finally {
            await repairLease.release();
          }
        },
      });
      expect(rebased.changed).toBe(true);
      expect(rebased.epoch).toBe(1);
      expect(rebased.forkCommit).toBe(coreV2.commitOid);
      expect(rebased.forkTreeOid).toBe(coreV2.treeOid);
      const rebasedEntries = await repo.readTreeEntries(rebased.treeOid);
      expect(await repo.readBlob(rebasedEntries.get('packages/core/src/api.ts')!.oid)).toContain('v = 2');
      expect(await repo.readBlob(rebasedEntries.get('packages/wide/src/spine.ts')!.oid)).toContain('spine = 2');
      expect(rebasedEntries.has('packages/wide/src/obsolete.ts')).toBe(false);

      // 5. Re-calling rebaseOntoFreshTip on the same newBaseCommit is idempotent
      const noop2 = await localQueue.rebaseOntoFreshTip({
        newBaseCommit: coreV2.commitOid,
        newBaseTreeOid: coreV2.treeOid,
      });
      expect(noop2.changed).toBe(false);
      expect(noop2.epoch).toBe(1);

      // 6. Stale-epoch leaf merge fails with StaleUnitEpochError without mutating state
      let caught: unknown;
      try {
        await localQueue.mergeLeafDelta({
          taskId: 'wide-leaf-b',
          baseTreeOid: spineTree,
          leafTreeOid: leafBTree,
          ownedPaths: ['packages/wide/src/leaf_b.ts'],
          expectedEpoch: 0,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StaleUnitEpochError);
      const staleErr = caught as StaleUnitEpochError;
      expect(staleErr.taskId).toBe('wide-leaf-b');
      expect(staleErr.expectedEpoch).toBe(0);
      expect(staleErr.actualEpoch).toBe(1);
      expect(staleErr.currentTip).toEqual(localQueue.getTip());

      // 7. Rebased leaf with matching expectedEpoch: 1 merges cleanly
      const rebasedLeafLease = await pool.acquire(coreV2.commitOid);
      await repo.materializeTreeToDir(rebased.treeOid, rebasedLeafLease.path);
      await writeFile(join(rebasedLeafLease.path, 'packages/wide/src/leaf_b.ts'), 'export const b = 2;\n');
      const rebasedLeafTree = await repo.writeTreeFromDir(rebasedLeafLease.path);
      await rebasedLeafLease.release();

      const merged = await localQueue.mergeLeafDelta({
        taskId: 'wide-leaf-b',
        baseTreeOid: rebased.treeOid,
        leafTreeOid: rebasedLeafTree,
        ownedPaths: ['packages/wide/src/leaf_b.ts'],
        expectedEpoch: 1,
      });
      const finalEntries = await repo.readTreeEntries(merged.treeOid);
      expect(finalEntries.has('packages/wide/src/leaf_b.ts')).toBe(true);
      expect(await repo.readBlob(finalEntries.get('packages/core/src/api.ts')!.oid)).toContain('v = 2');
    } finally {
      ledger.close();
    }
  });

  it('UnitLocalMergeQueue.applyUnitEvolution advances tree/epoch, rejects out-of-unit paths/symlinks, and fails closed on throw', async () => {
    const { repo, ledger, pool, init } = await createHarness('unit-local-evolution');
    try {
      const seed = await pool.acquire(init.commitOid);
      await mkdir(join(seed.path, 'packages/core/src'), { recursive: true });
      await mkdir(join(seed.path, 'packages/wide/src'), { recursive: true });
      await writeFile(join(seed.path, 'packages/core/src/api.ts'), 'export const c = 1;\n');
      await writeFile(join(seed.path, 'packages/wide/src/spine.ts'), 'const s = 1;\n');
      const baseTree = await repo.writeTreeFromDir(seed.path);
      await seed.release();

      const localQueue = new UnitLocalMergeQueue({
        gitRepo: repo,
        unitId: 'wide',
        unitTargetPath: 'packages/wide',
        initialCommit: init.commitOid,
        initialTreeOid: baseTree,
      });
      const initialTip = localQueue.getTip();

      // 1. Throwing evolve leaves queue state untouched
      await expect(
        localQueue.applyUnitEvolution({
          evolve: async () => {
            throw new Error('spine evolution failed');
          },
        }),
      ).rejects.toThrow('spine evolution failed');
      expect(localQueue.getTip()).toEqual(initialTip);

      // 2. Out-of-unit diff throws OwnershipViolationError and leaves state untouched
      const badLease = await pool.acquire(init.commitOid);
      await repo.materializeTreeToDir(baseTree, badLease.path);
      await writeFile(join(badLease.path, 'packages/core/src/api.ts'), 'export const c = 999;\n');
      const outOfUnitTree = await repo.writeTreeFromDir(badLease.path);
      await badLease.release();

      await expect(
        localQueue.applyUnitEvolution({
          evolve: async () => ({ treeOid: outOfUnitTree }),
        }),
      ).rejects.toThrow(OwnershipViolationError);
      expect(localQueue.getTip()).toEqual(initialTip);

      // 3. Symlink diff throws OwnershipViolationError and leaves state untouched
      const symLease = await pool.acquire(init.commitOid);
      await repo.materializeTreeToDir(baseTree, symLease.path);
      await symlink('spine.ts', join(symLease.path, 'packages/wide/src/link.ts'));
      const symTree = await repo.writeTreeFromDir(symLease.path);
      await symLease.release();

      await expect(
        localQueue.applyUnitEvolution({
          evolve: async () => ({ treeOid: symTree }),
        }),
      ).rejects.toThrow(OwnershipViolationError);
      expect(localQueue.getTip()).toEqual(initialTip);

      // 4. Valid in-unit evolution advances treeOid, commitOid, and epoch while preserving forkCommit
      const okLease = await pool.acquire(init.commitOid);
      await repo.materializeTreeToDir(baseTree, okLease.path);
      await writeFile(join(okLease.path, 'packages/wide/src/spine.ts'), 'export const s = 2;\n');
      const evolvedTree = await repo.writeTreeFromDir(okLease.path);
      await okLease.release();

      const evolved = await localQueue.applyUnitEvolution({
        evolve: async ({ currentTreeOid, forkCommit, forkTreeOid }) => {
          expect(currentTreeOid).toBe(baseTree);
          expect(forkCommit).toBe(init.commitOid);
          expect(forkTreeOid).toBe(baseTree);
          return { treeOid: evolvedTree, changelogDiff: '+export const s = 2;\n' };
        },
      });
      expect(evolved.treeOid).toBe(evolvedTree);
      expect(evolved.epoch).toBe(1);
      expect(evolved.forkCommit).toBe(init.commitOid);
      expect(evolved.forkTreeOid).toBe(baseTree);
      expect(evolved.changelogDiff).toBe('+export const s = 2;\n');
      expect(localQueue.getTip().epoch).toBe(1);
      expect(localQueue.getTip().treeOid).toBe(evolvedTree);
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

  it('uses Cadre CoW commit-seed checkout alongside CoW build-cache seeding on non-empty commits', async () => {
    const { stateDir, repo, ledger, pool, init } = await createHarness('worktree-pool-cow-checkout');
    const cacheSeed = TEST_LANG_PACK.cacheSeed!;
    try {
      // Create a non-empty commit so checkout exercises commit-seed creation and CoW cloning.
      const seedLease = await pool.acquire(init.commitOid);
      await mkdir(join(seedLease.path, 'src'), { recursive: true });
      await writeFile(join(seedLease.path, 'package.json'), '{"name":"cow-demo","version":"1.0.0"}\n');
      await writeFile(join(seedLease.path, 'src', 'index.ts'), 'export const answer = 42;\n');
      const baseTree = await repo.writeTreeFromDir(seedLease.path);
      await seedLease.release();

      const stage = await repo.promote(ledger, {
        generation: 0,
        planHash: 'plan-mq',
        kind: 'stage',
        expectedParentCommit: init.commitOid,
        resultTreeOid: baseTree,
      });

      // Acquire lease 1 at the non-empty commit and promote a build cache seed.
      const lease1 = await pool.acquire(stage.commitOid, { cacheSeed });
      if (process.platform === 'darwin' || process.platform === 'linux') {
        expect(lease1.usedCowCheckout).toBe(true);
      }
      expect(await readFile(join(lease1.path, 'src', 'index.ts'), 'utf-8')).toBe(
        'export const answer = 42;\n',
      );
      expect(
        await stat(join(stateDir, 'checkout-seeds', 'commits', stage.commitOid)).then(
          () => true,
          () => false,
        ),
      ).toBe(true);

      const hashes = await hashLockfiles(lease1.path, cacheSeed.lockfiles);
      const cacheKey = computeCacheSeedKey({
        toolchainVersion: 'node-24',
        lockfileHashes: hashes,
        buildProfile: 'debug',
      });
      await writeFile(join(lease1.cacheDir!, 'cached.o'), 'warm-object');
      await writeFile(join(lease1.cacheDir!, '.cache-lock'), 'transient-lock');
      expect(await pool.promoteSeed(lease1.cacheDir!, cacheKey, cacheSeed)).toBe(true);

      // Mutate lease1 checkout to verify CoW isolation from the commit seed and subsequent leases.
      await writeFile(join(lease1.path, 'src', 'index.ts'), 'export const answer = 99;\n');

      // Acquire lease 2 with both CoW commit-seed checkout and CoW build-cache seeding.
      const lease2 = await pool.acquire(stage.commitOid, { cacheSeed, cacheKey });
      if (process.platform === 'darwin' || process.platform === 'linux') {
        expect(lease2.usedCowCheckout).toBe(true);
      }
      expect(await readFile(join(lease2.path, 'src', 'index.ts'), 'utf-8')).toBe(
        'export const answer = 42;\n',
      );
      expect(await readFile(join(lease2.cacheDir!, 'cached.o'), 'utf-8')).toBe('warm-object');
      expect(
        await stat(join(lease2.cacheDir!, '.cache-lock')).then(
          () => true,
          () => false,
        ),
      ).toBe(false);

      await lease1.release();
      await lease2.release();

      // Explicit git-worktree strategy disables CoW commit-seed checkout.
      const gitOnlyPool = new WorktreePool({
        gitDir: pool.gitDir,
        stateDir,
        runId: 'run-mq-git-only',
        checkoutStrategy: 'git-worktree',
      });
      const lease3 = await gitOnlyPool.acquire(stage.commitOid);
      expect(lease3.usedCowCheckout).toBe(false);
      expect(await readFile(join(lease3.path, 'src', 'index.ts'), 'utf-8')).toBe(
        'export const answer = 42;\n',
      );
      await lease3.release();
    } finally {
      ledger.close();
    }
  });
});
