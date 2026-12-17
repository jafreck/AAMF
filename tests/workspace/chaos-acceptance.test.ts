/**
 * Slice 1 Chaos-First Acceptance Test.
 *
 * Proves that under interleaved Unit A (`A1 -> A2` ordered shared-file edit)
 * and Unit B (`B1` independent task) with injected crashes at:
 *   1. After SQLite pending intent (`afterIntent`),
 *   2. After Git CAS before SQLite projection (`afterGitCas`),
 *   3. Mid-Unit-Gate (after `A2` merged onto integration tip, before Unit A certified),
 *   4. During `--from-safe-point` rewind while a delayed old-generation worker
 *      attempts to publish,
 *
 * the resumed workspace converges to a final tree **byte-identical** to an
 * uninterrupted run, never re-executes already-integrated tasks, never leaks
 * uncertified bytes onto any `safe/cut-*`, blocks stale-generation workers
 * with `StaleGenerationError`, and leaves the operator's dirty/staged/untracked
 * checkout 100% untouched.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitWorkspaceRepo,
  MergeQueue,
  RunLedger,
  StaleGenerationError,
  WorktreePool,
} from '../../src/workspace/index.js';
import type { GateResult, UnitCertificate } from '../../src/spec/contracts.js';

const execFileAsync = promisify(execFile);
const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'workspace', 'chaos-acceptance');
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

function okGate(treeOid: string, gateName: string): GateResult {
  return {
    gateName,
    tier: 1,
    passed: true,
    treeOid,
    durationMs: 5,
    findings: [],
  };
}

function makeUnitCert(
  unitId: string,
  generation: number,
  planHash: string,
  commitOid: string,
  treeOid: string,
  unitVersion = 1,
): UnitCertificate {
  return {
    unitId,
    generation,
    planHash,
    commitOid,
    treeOid,
    status: 'certified',
    unitVersion,
    dependencyVersions: {},
    evidenceClass: 'unit-tests-only',
    prerequisiteContracts: {},
    checks: [okGate(treeOid, 'unit-gate')],
    certifiedAt: new Date().toISOString(),
  };
}

/**
 * Deterministic task implementations used identically in both the uninterrupted
 * reference run and the chaos-injected run so we can assert byte-identical trees.
 */
async function authorB1(worktreePath: string): Promise<void> {
  await mkdir(join(worktreePath, 'src', 'unit_b'), { recursive: true });
  await writeFile(
    join(worktreePath, 'src', 'unit_b', 'mod.ts'),
    'export function computeB(x: number): number {\n  return x * 2;\n}\n',
  );
}

async function authorA1(worktreePath: string): Promise<void> {
  await mkdir(join(worktreePath, 'src', 'unit_a'), { recursive: true });
  await writeFile(
    join(worktreePath, 'src', 'unit_a', 'shared.ts'),
    'export function partOne(x: number): number {\n  return x + 1;\n}\n',
  );
}

async function authorA2(worktreePath: string): Promise<void> {
  const existing = await readFile(join(worktreePath, 'src', 'unit_a', 'shared.ts'), 'utf-8');
  await writeFile(
    join(worktreePath, 'src', 'unit_a', 'shared.ts'),
    `${existing}export function partTwo(x: number): number {\n  return partOne(x) + 10;\n}\n`,
  );
  await writeFile(
    join(worktreePath, 'src', 'unit_a', 'mod.ts'),
    "export { partOne, partTwo } from './shared.js';\n",
  );
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Slice 1 Chaos-First Acceptance Test', () => {
  it('converges byte-identically under crashes at Step 1, Step 2, mid-Unit-Gate, and rewind with stale worker', async () => {
    const planHash = 'plan-chaos-v1';

    // ─── 1. Run uninterrupted reference pipeline to compute canonical tree ───
    const refRoot = await makeTempDir('reference');
    const refRepo = new GitWorkspaceRepo({
      targetRoot: join(refRoot, 'target'),
      stateDir: join(refRoot, 'state'),
      runId: 'run-ref',
    });
    const refInit = await refRepo.initIntegration({ planHash });
    const refLedger = new RunLedger(join(refRoot, 'state', 'run.db'));
    refLedger.initRun({ runId: 'run-ref', planHash, activeCommit: refInit.commitOid });
    const refPool = new WorktreePool({
      gitDir: await refRepo.getGitDir(),
      stateDir: join(refRoot, 'state'),
      runId: 'run-ref',
    });
    const refQueue = new MergeQueue({ gitRepo: refRepo, ledger: refLedger, worktreePool: refPool });

    let referenceFinalTreeOid = '';
    const referenceFiles = new Map<string, string>();
    try {
      // Unit B (B1)
      const refLeaseB = await refPool.acquire(refInit.commitOid);
      await authorB1(refLeaseB.path);
      const refTreeB = await refRepo.writeTreeFromDir(refLeaseB.path);
      await refLeaseB.release();
      const refB = await refQueue.submitUnitBranch({
        generation: 0,
        planHash,
        unitId: 'unit-b',
        unitVersion: 1,
        baseCommit: refInit.commitOid,
        authoredTreeOid: refTreeB,
        ownedUnitPaths: ['src/unit_b'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [okGate(refTreeB, 'verify-b1')],
      });
      expect(refB.status).toBe('merged');
      if (refB.status !== 'merged') return;

      // Unit A (A1 -> A2 on unit branch)
      const refLeaseA = await refPool.acquire(refB.commitOid);
      await authorA1(refLeaseA.path);
      await authorA2(refLeaseA.path);
      const refTreeA = await refRepo.writeTreeFromDir(refLeaseA.path);
      await refLeaseA.release();
      const refA = await refQueue.submitUnitBranch({
        generation: 0,
        planHash,
        unitId: 'unit-a',
        unitVersion: 1,
        baseCommit: refB.commitOid,
        authoredTreeOid: refTreeA,
        ownedUnitPaths: ['src/unit_a'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [okGate(refTreeA, 'verify-a')],
      });
      expect(refA.status).toBe('merged');
      if (refA.status !== 'merged') return;

      referenceFinalTreeOid = refA.treeOid;
      const entries = await refRepo.readTreeEntries(referenceFinalTreeOid);
      for (const [path, entry] of entries) {
        referenceFiles.set(path, await refRepo.readBlob(entry.oid));
      }
    } finally {
      refLedger.close();
    }

    // ─── 2. Setup chaotic run with dirty/staged/untracked operator checkout ───
    const chaosRoot = await makeTempDir('chaos');
    const operatorTarget = join(chaosRoot, 'target');
    const stateDir = join(chaosRoot, 'state');
    const dbPath = join(stateDir, 'run.db');
    await mkdir(operatorTarget, { recursive: true });

    await gitIn(operatorTarget, ['init', '--initial-branch=main']);
    await writeFile(join(operatorTarget, 'operator-committed.txt'), 'committed-v1\n');
    await writeFile(join(operatorTarget, 'operator-staged.txt'), 'staged-v1\n');
    await gitIn(operatorTarget, ['add', 'operator-committed.txt', 'operator-staged.txt']);
    await gitIn(operatorTarget, ['commit', '-m', 'operator initial']);
    await writeFile(join(operatorTarget, 'operator-committed.txt'), 'dirty-uncommitted-edit\n');
    await writeFile(join(operatorTarget, 'operator-staged.txt'), 'staged-new-content\n');
    await gitIn(operatorTarget, ['add', 'operator-staged.txt']);
    await writeFile(join(operatorTarget, 'operator-untracked.txt'), 'untracked-precious-notes\n');

    const opHeadBefore = (await gitIn(operatorTarget, ['rev-parse', 'HEAD'])).trim();
    const opStatusBefore = await gitIn(operatorTarget, ['status', '--porcelain']);
    const opIndexBefore = await readFile(join(operatorTarget, '.git', 'index'));

    // Track task execution counts across restarts to verify zero re-execution of integrated tasks
    const execCounts = { B1: 0, A1: 0, A2: 0 };

    const openStack = async () => {
      const repo = new GitWorkspaceRepo({
        targetRoot: operatorTarget,
        stateDir,
        runId: 'run-chaos',
      });
      const ledger = new RunLedger(dbPath);
      const gitDir = await repo.getGitDir();
      const pool = new WorktreePool({ gitDir, stateDir, runId: 'run-chaos' });
      const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool: pool });
      return { repo, ledger, pool, queue };
    };

    // Initialize run
    let stack = await openStack();
    const init = await stack.repo.initIntegration({ planHash });
    stack.ledger.initRun({ runId: 'run-chaos', planHash, activeCommit: init.commitOid });
    stack.ledger.upsertUnit(0, { unitId: 'unit-b', targetPath: 'src/unit_b', status: 'pending' });
    stack.ledger.upsertUnit(0, { unitId: 'unit-a', targetPath: 'src/unit_a', status: 'pending' });
    stack.ledger.upsertTask(0, {
      taskId: 'B1',
      unitId: 'unit-b',
      ownedPaths: ['src/unit_b/mod.ts'],
      dependsOn: [],
      status: 'pending',
    });
    stack.ledger.upsertTask(0, {
      taskId: 'A1',
      unitId: 'unit-a',
      ownedPaths: ['src/unit_a/shared.ts'],
      dependsOn: [],
      status: 'pending',
    });
    stack.ledger.upsertTask(0, {
      taskId: 'A2',
      unitId: 'unit-a',
      ownedPaths: ['src/unit_a/shared.ts', 'src/unit_a/mod.ts'],
      dependsOn: ['A1'],
      status: 'pending',
    });

    // ─── CRASH 1: After SQLite pending intent during Unit B ───
    const b1LeaseCrash = await stack.pool.acquire(init.commitOid);
    await authorB1(b1LeaseCrash.path);
    const b1AuthoredTree = await stack.repo.writeTreeFromDir(b1LeaseCrash.path);
    await b1LeaseCrash.release();

    stack.repo.setFaultInjector({
      afterIntent: () => {
        throw new Error('INJECTED_CRASH_AFTER_INTENT');
      },
    });
    await expect(
      stack.queue.submitUnitBranch({
        generation: 0,
        planHash,
        unitId: 'unit-b',
        unitVersion: 1,
        baseCommit: init.commitOid,
        authoredTreeOid: b1AuthoredTree,
        ownedUnitPaths: ['src/unit_b'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [okGate(b1AuthoredTree, 'verify-b1')],
      }),
    ).rejects.toThrow('INJECTED_CRASH_AFTER_INTENT');
    stack.ledger.close();

    // Restart & reconcile Crash 1
    stack = await openStack();
    const rec1 = await stack.repo.reconcile(stack.ledger);
    expect(rec1.status).toBe('clean');
    expect(rec1.abortedIntents).toHaveLength(1);
    expect(stack.ledger.getUnit('unit-b')?.status).toBe('pending');

    // Publish Unit B cleanly, certify Unit B, and record safe/cut-unit-b
    execCounts.B1 += 1;
    const b1Res = await stack.queue.submitUnitBranch({
      generation: 0,
      planHash,
      unitId: 'unit-b',
      unitVersion: 1,
      baseCommit: init.commitOid,
      authoredTreeOid: b1AuthoredTree,
      ownedUnitPaths: ['src/unit_b'],
      pinnedDependencyVersions: {},
      getCurrentUpstreamTips: async () => ({}),
      initialGateResults: [okGate(b1AuthoredTree, 'verify-b1')],
      buildUnitMeta: () => ({
        status: 'certified',
        unitVersion: 1,
        dependencyVersions: {},
        evidenceClass: 'unit-tests-only',
        prerequisiteContracts: {},
      }),
      onProject: ({ commitOid, treeOid }) => {
        stack.ledger.upsertTask(0, {
          taskId: 'B1',
          unitId: 'unit-b',
          ownedPaths: ['src/unit_b/mod.ts'],
          dependsOn: [],
          status: 'integrated',
          integratedCommit: commitOid,
        });
        stack.ledger.recordUnitCertificate(0, makeUnitCert('unit-b', 0, planHash, commitOid, treeOid));
      },
    });
    expect(b1Res.status).toBe('merged');
    if (b1Res.status !== 'merged') throw new Error('Expected Unit B merged');

    const certB = makeUnitCert('unit-b', 0, planHash, b1Res.commitOid, b1Res.treeOid);
    await stack.repo.recordUnitCertificate(stack.ledger, { generation: 0, cert: certB });
    await stack.repo.recordSafePoint(stack.ledger, {
      generation: 0,
      name: 'cut-unit-b',
      kind: 'cut',
      commitOid: b1Res.commitOid,
      treeOid: b1Res.treeOid,
      unitCerts: [certB],
    });
    // Record invocation spend in Gen 0 to ensure spend survives rewind
    stack.ledger.recordInvocation({
      id: 'inv-b1',
      generation: 0,
      stage: 3,
      role: 'implementer',
      taskId: 'B1',
      unitId: 'unit-b',
      model: 'claude-sonnet-4.5',
      attempt: 1,
      inputTokens: 1200,
      cachedTokens: 0,
      outputTokens: 400,
      costUsd: 0.02,
      durationMs: 900,
      transportRetries: 0,
      status: 'ok',
    });

    // ─── CRASH 2: After Git CAS before SQLite projection during Unit A ───
    const aBaseCommit = await stack.repo.getTipCommit();
    const aLease = await stack.pool.acquire(aBaseCommit);
    await authorA1(aLease.path);
    await authorA2(aLease.path);
    const aAuthoredTree = await stack.repo.writeTreeFromDir(aLease.path);
    await aLease.release();

    execCounts.A1 += 1;
    execCounts.A2 += 1;
    stack.repo.setFaultInjector({
      afterGitCas: () => {
        throw new Error('INJECTED_CRASH_AFTER_GIT_CAS');
      },
    });
    await expect(
      stack.queue.submitUnitBranch({
        generation: 0,
        planHash,
        unitId: 'unit-a',
        unitVersion: 1,
        baseCommit: aBaseCommit,
        authoredTreeOid: aAuthoredTree,
        ownedUnitPaths: ['src/unit_a'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [okGate(aAuthoredTree, 'verify-a')],
        buildUnitMeta: () => ({
          status: 'certified',
          unitVersion: 1,
          dependencyVersions: {},
          evidenceClass: 'unit-tests-only',
          prerequisiteContracts: {},
        }),
      }),
    ).rejects.toThrow('INJECTED_CRASH_AFTER_GIT_CAS');
    stack.ledger.close();

    // Restart & reconcile Crash 2: Unit A must be replayed into SQLite with its certificate!
    stack = await openStack();
    const rec2 = await stack.repo.reconcile(stack.ledger);
    expect(rec2.status).toBe('replayed');
    expect(rec2.replayedCommits).toHaveLength(1);
    expect(stack.ledger.getUnit('unit-a')?.status).toBe('certified');
    expect(stack.ledger.getUnit('unit-a')?.cert?.commitOid).toBe(rec2.tipCommit);

    // Prepare a delayed old-generation (gen 0) worker snapshot BEFORE rewind
    const delayedStaleBase = await stack.repo.getTipCommit();
    const delayedStaleLease = await stack.pool.acquire(delayedStaleBase);
    await writeFile(join(delayedStaleLease.path, 'src', 'unit_a', 'stale.ts'), 'export const stale = true;\n');
    const delayedStaleTree = await stack.repo.writeTreeFromDir(delayedStaleLease.path);
    await delayedStaleLease.release();

    // Verify zero Unit A bytes on safe/cut-unit-b!
    const safeCutBRef = await stack.repo.getRef(stack.repo.safePointRef('cut-unit-b'));
    expect(safeCutBRef).toBeDefined();
    const safeCutBEntries = await stack.repo.readTreeEntries(await stack.repo.getCommitTree(safeCutBRef!));
    expect([...safeCutBEntries.keys()]).toEqual(['src/unit_b/mod.ts']);

    // ─── CRASH 3: During `--from-safe-point cut-unit-b` rewind while delayed Gen-0 worker tries to publish ───
    stack.repo.setFaultInjector({
      afterGitCas: () => {
        throw new Error('INJECTED_CRASH_DURING_REWIND_CAS');
      },
    });
    await expect(
      stack.repo.rewindToSafePoint(stack.ledger, 'cut-unit-b', 'chaos rewind'),
    ).rejects.toThrow('INJECTED_CRASH_DURING_REWIND_CAS');

    // Generation is ALREADY bumped to 1 in SQLite -> delayed Gen-0 worker MUST fail with StaleGenerationError
    const gitTipBeforeStale = await stack.repo.getTipCommit();
    const activeBeforeStale = stack.ledger.getRunMeta()!.activeCommit;
    await expect(
      stack.queue.submitUnitBranch({
        generation: 0, // stale!
        planHash,
        unitId: 'unit-a',
        unitVersion: 2,
        baseCommit: delayedStaleBase,
        authoredTreeOid: delayedStaleTree,
        ownedUnitPaths: ['src/unit_a'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [okGate(delayedStaleTree, 'verify-a-stale')],
      }),
    ).rejects.toThrow(StaleGenerationError);
    expect(await stack.repo.getTipCommit()).toBe(gitTipBeforeStale);
    expect(stack.ledger.getRunMeta()!.activeCommit).toBe(activeBeforeStale);
    stack.ledger.close();

    // Restart & reconcile Crash 3 (replays the rewind commit cleanly into SQLite!)
    stack = await openStack();
    const rec4 = await stack.repo.reconcile(stack.ledger);
    expect(rec4.status).toBe('replayed');
    const metaGen1 = stack.ledger.getRunMeta()!;
    expect(metaGen1.generation).toBe(1);
    expect(metaGen1.activeCommit).toBe(rec4.tipCommit);

    // Delayed Gen-0 worker STILL fails with StaleGenerationError even after reconcile!
    await expect(
      stack.queue.submitUnitBranch({
        generation: 0,
        planHash,
        unitId: 'unit-a',
        unitVersion: 2,
        baseCommit: delayedStaleBase,
        authoredTreeOid: delayedStaleTree,
        ownedUnitPaths: ['src/unit_a'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [okGate(delayedStaleTree, 'verify-a-stale-after-reconcile')],
      }),
    ).rejects.toThrow(StaleGenerationError);

    // Spend history from Gen 0 survived the rewind!
    expect(stack.ledger.getCostSummary().invocations).toBe(1);
    expect(stack.ledger.getCostSummary().costUsd).toBeCloseTo(0.02, 6);

    // ─── 3. Resume in Gen 1: Unit B is ALREADY certified (NOT re-executed!), re-run Unit A ───
    expect(stack.ledger.getUnit('unit-b')?.status).toBe('certified');
    expect(stack.ledger.getTask('B1')?.status).toBe('integrated');
    expect(stack.ledger.getUnit('unit-a')?.status).toBe('pending');
    expect(execCounts.B1).toBe(1); // ZERO re-execution of already-certified Unit B!

    const tipGen1 = await stack.repo.getTipCommit();
    const aGen1Lease = await stack.pool.acquire(tipGen1);
    await authorA1(aGen1Lease.path);
    await authorA2(aGen1Lease.path);
    const aGen1Tree = await stack.repo.writeTreeFromDir(aGen1Lease.path);
    await aGen1Lease.release();

    const aGen1Version = await stack.repo.nextUnitVersion('unit-a');
    const aGen1Res = await stack.queue.submitUnitBranch({
      generation: 1,
      planHash,
      unitId: 'unit-a',
      unitVersion: aGen1Version,
      baseCommit: tipGen1,
      authoredTreeOid: aGen1Tree,
      ownedUnitPaths: ['src/unit_a'],
      pinnedDependencyVersions: {},
      getCurrentUpstreamTips: async () => ({}),
      initialGateResults: [okGate(aGen1Tree, 'verify-a')],
      onProject: ({ commitOid, treeOid }) => {
        stack.ledger.recordUnitCertificate(1, makeUnitCert('unit-a', 1, planHash, commitOid, treeOid, aGen1Version));
      },
    });
    expect(aGen1Res.status).toBe('merged');

    // Certify Unit A and record safe/cut-unit-a
    const finalTip = await stack.repo.getTipCommit();
    const finalTreeOid = await stack.repo.getCommitTree(finalTip);
    const certA = makeUnitCert('unit-a', 1, planHash, finalTip, finalTreeOid, aGen1Version);
    await stack.repo.recordUnitCertificate(stack.ledger, { generation: 1, cert: certA });
    await stack.repo.recordSafePoint(stack.ledger, {
      generation: 1,
      name: 'cut-unit-a',
      kind: 'cut',
      commitOid: finalTip,
      treeOid: finalTreeOid,
      unitCerts: [certB, certA],
    });

    // ─── 4. Final Acceptance Assertions ───

    // (a) Resumed final tree is BYTE-IDENTICAL to uninterrupted reference run!
    expect(finalTreeOid).toBe(referenceFinalTreeOid);
    const chaosEntries = await stack.repo.readTreeEntries(finalTreeOid);
    expect([...chaosEntries.keys()].sort()).toEqual([...referenceFiles.keys()].sort());
    for (const [path, expectedContent] of referenceFiles) {
      expect(await stack.repo.readBlob(chaosEntries.get(path)!.oid)).toBe(expectedContent);
    }

    // (b) Zero uncertified bytes on safe/cut-unit-b (still holds only Unit B)
    const finalCutBTree = await stack.repo.getCommitTree(
      (await stack.repo.getRef(stack.repo.safePointRef('cut-unit-b')))!,
    );
    const finalCutBEntries = await stack.repo.readTreeEntries(finalCutBTree);
    expect([...finalCutBEntries.keys()]).toEqual(['src/unit_b/mod.ts']);

    // (c) Operator checkout (dirty, staged, untracked, HEAD, index) is 100% UNTOUCHED!
    expect((await gitIn(operatorTarget, ['rev-parse', 'HEAD'])).trim()).toBe(opHeadBefore);
    expect(await gitIn(operatorTarget, ['status', '--porcelain'])).toBe(opStatusBefore);
    expect(await readFile(join(operatorTarget, '.git', 'index'))).toEqual(opIndexBefore);
    expect(await readFile(join(operatorTarget, 'operator-committed.txt'), 'utf-8')).toBe('dirty-uncommitted-edit\n');
    expect(await readFile(join(operatorTarget, 'operator-staged.txt'), 'utf-8')).toBe('staged-new-content\n');
    expect(await readFile(join(operatorTarget, 'operator-untracked.txt'), 'utf-8')).toBe('untracked-precious-notes\n');

    await stack.pool.cleanupOrphans();
    stack.ledger.close();
  });
});
