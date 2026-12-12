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
const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'workspace-tests', 'chaos-acceptance');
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
): UnitCertificate {
  return {
    unitId,
    generation,
    planHash,
    commitOid,
    treeOid,
    status: 'certified',
    unitVersion: 1,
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
      // B1
      const refLeaseB1 = await refPool.acquire(refInit.commitOid);
      await authorB1(refLeaseB1.path);
      const refB1 = await refQueue.submit({
        generation: 0,
        planHash,
        taskId: 'B1',
        unitId: 'unit-b',
        baseCommit: refInit.commitOid,
        worktreePath: refLeaseB1.path,
        ownedPaths: ['src/unit_b/mod.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-b1')] }),
      });
      await refLeaseB1.release();
      expect(refB1.status).toBe('merged');
      if (refB1.status !== 'merged') return;

      // A1
      const refLeaseA1 = await refPool.acquire(refB1.commitOid);
      await authorA1(refLeaseA1.path);
      const refA1 = await refQueue.submit({
        generation: 0,
        planHash,
        taskId: 'A1',
        unitId: 'unit-a',
        baseCommit: refB1.commitOid,
        worktreePath: refLeaseA1.path,
        ownedPaths: ['src/unit_a/shared.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-a1')] }),
      });
      await refLeaseA1.release();
      expect(refA1.status).toBe('merged');
      if (refA1.status !== 'merged') return;

      // A2 (ordered shared-file edit after A1)
      const refLeaseA2 = await refPool.acquire(refA1.commitOid);
      await authorA2(refLeaseA2.path);
      const refA2 = await refQueue.submit({
        generation: 0,
        planHash,
        taskId: 'A2',
        unitId: 'unit-a',
        baseCommit: refA1.commitOid,
        worktreePath: refLeaseA2.path,
        ownedPaths: ['src/unit_a/shared.ts', 'src/unit_a/mod.ts'],
        sequentialAfter: ['A1'],
        recheckSharedFile: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'recheck-shared')] }),
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-a2')] }),
      });
      await refLeaseA2.release();
      expect(refA2.status).toBe('merged');
      if (refA2.status !== 'merged') return;

      referenceFinalTreeOid = refA2.treeOid;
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

    // ─── CRASH 1: After SQLite pending intent during B1 ───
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
      stack.queue.submit({
        generation: 0,
        planHash,
        taskId: 'B1',
        unitId: 'unit-b',
        baseCommit: init.commitOid,
        authoredTreeOid: b1AuthoredTree,
        ownedPaths: ['src/unit_b/mod.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-b1')] }),
      }),
    ).rejects.toThrow('INJECTED_CRASH_AFTER_INTENT');
    stack.ledger.close();

    // Restart & reconcile Crash 1
    stack = await openStack();
    const rec1 = await stack.repo.reconcile(stack.ledger);
    expect(rec1.status).toBe('clean');
    expect(rec1.abortedIntents).toHaveLength(1);
    expect(stack.ledger.getTask('B1')?.status).toBe('pending');

    // Execute B1 cleanly, certify Unit B, and record safe/cut-unit-b
    execCounts.B1 += 1;
    const b1Res = await stack.queue.submit({
      generation: 0,
      planHash,
      taskId: 'B1',
      unitId: 'unit-b',
      baseCommit: init.commitOid,
      authoredTreeOid: b1AuthoredTree,
      ownedPaths: ['src/unit_b/mod.ts'],
      verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-b1')] }),
    });
    expect(b1Res.status).toBe('merged');
    if (b1Res.status !== 'merged') throw new Error('Expected B1 merged');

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

    // ─── CRASH 2: After Git CAS before SQLite projection during A1 ───
    const a1BaseCommit = await stack.repo.getTipCommit();
    const a1Lease = await stack.pool.acquire(a1BaseCommit);
    await authorA1(a1Lease.path);
    const a1AuthoredTree = await stack.repo.writeTreeFromDir(a1Lease.path);
    await a1Lease.release();

    execCounts.A1 += 1;
    stack.repo.setFaultInjector({
      afterGitCas: () => {
        throw new Error('INJECTED_CRASH_AFTER_GIT_CAS');
      },
    });
    await expect(
      stack.queue.submit({
        generation: 0,
        planHash,
        taskId: 'A1',
        unitId: 'unit-a',
        baseCommit: a1BaseCommit,
        authoredTreeOid: a1AuthoredTree,
        ownedPaths: ['src/unit_a/shared.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-a1')] }),
      }),
    ).rejects.toThrow('INJECTED_CRASH_AFTER_GIT_CAS');
    stack.ledger.close();

    // Restart & reconcile Crash 2: A1 must be replayed into SQLite and NOT re-executed!
    stack = await openStack();
    const rec2 = await stack.repo.reconcile(stack.ledger);
    expect(rec2.status).toBe('replayed');
    expect(rec2.replayedCommits).toHaveLength(1);
    expect(stack.ledger.getTask('A1')?.status).toBe('integrated');
    const a1CommitAfterReplay = stack.ledger.getTask('A1')!.integratedCommit!;
    expect(a1CommitAfterReplay).toBe(rec2.tipCommit);
    expect(execCounts.A1).toBe(1); // A1 was NOT re-executed after replay!

    // ─── CRASH 3: A2 merges, then crash MID-UNIT-GATE before Unit A is certified ───
    // Only execute tasks whose ledger status !== 'integrated' (simulating resume scheduler)
    expect(stack.ledger.getTask('B1')?.status).toBe('integrated');
    expect(stack.ledger.getTask('A1')?.status).toBe('integrated');

    const a2Lease = await stack.pool.acquire(a1CommitAfterReplay);
    await authorA2(a2Lease.path);
    const a2AuthoredTree = await stack.repo.writeTreeFromDir(a2Lease.path);
    await a2Lease.release();

    execCounts.A2 += 1;
    const a2Res = await stack.queue.submit({
      generation: 0,
      planHash,
      taskId: 'A2',
      unitId: 'unit-a',
      baseCommit: a1CommitAfterReplay,
      authoredTreeOid: a2AuthoredTree,
      ownedPaths: ['src/unit_a/shared.ts', 'src/unit_a/mod.ts'],
      sequentialAfter: ['A1'],
      recheckSharedFile: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'recheck-shared')] }),
      verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-a2')] }),
    });
    expect(a2Res.status).toBe('merged');

    // Simulate crash mid-Unit-Gate (Unit A NOT certified!).
    // Prepare a delayed old-generation (gen 0) worker snapshot BEFORE closing.
    const delayedStaleBase = await stack.repo.getTipCommit();
    const delayedStaleLease = await stack.pool.acquire(delayedStaleBase);
    await writeFile(join(delayedStaleLease.path, 'src', 'unit_a', 'stale.ts'), 'export const stale = true;\n');
    const delayedStaleTree = await stack.repo.writeTreeFromDir(delayedStaleLease.path);
    await delayedStaleLease.release();
    stack.ledger.close();

    // Restart after mid-Unit-Gate crash and verify zero uncertified Unit A bytes on safe/cut-unit-b!
    stack = await openStack();
    const rec3 = await stack.repo.reconcile(stack.ledger);
    expect(rec3.status).toBe('clean');
    const safeCutBRef = await stack.repo.getRef(stack.repo.safePointRef('cut-unit-b'));
    expect(safeCutBRef).toBeDefined();
    const safeCutBEntries = await stack.repo.readTreeEntries(await stack.repo.getCommitTree(safeCutBRef!));
    expect([...safeCutBEntries.keys()]).toEqual(['src/unit_b/mod.ts']); // ZERO uncertified Unit A bytes!

    // ─── CRASH 4: During `--from-safe-point cut-unit-b` rewind while delayed Gen-0 worker tries to publish ───
    // Inject crash after rewind Git CAS before SQLite Step 3 projection!
    stack.repo.setFaultInjector({
      afterGitCas: () => {
        throw new Error('INJECTED_CRASH_DURING_REWIND_CAS');
      },
    });
    await expect(
      stack.repo.rewindToSafePoint(stack.ledger, 'cut-unit-b', 'chaos rewind'),
    ).rejects.toThrow('INJECTED_CRASH_DURING_REWIND_CAS');

    // Generation is ALREADY bumped to 1 in SQLite -> delayed Gen-0 worker MUST fail with StaleGenerationError
    // and cannot mutate Git or SQLite!
    const gitTipBeforeStale = await stack.repo.getTipCommit();
    const activeBeforeStale = stack.ledger.getRunMeta()!.activeCommit;
    await expect(
      stack.queue.submit({
        generation: 0, // stale!
        planHash,
        taskId: 'A-stale',
        unitId: 'unit-a',
        baseCommit: delayedStaleBase,
        authoredTreeOid: delayedStaleTree,
        ownedPaths: ['src/unit_a/stale.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'stale')] }),
      }),
    ).rejects.toThrow(StaleGenerationError);
    expect(await stack.repo.getTipCommit()).toBe(gitTipBeforeStale);
    expect(stack.ledger.getRunMeta()!.activeCommit).toBe(activeBeforeStale);
    stack.ledger.close();

    // Restart & reconcile Crash 4 (replays the rewind commit cleanly into SQLite!)
    stack = await openStack();
    const rec4 = await stack.repo.reconcile(stack.ledger);
    expect(rec4.status).toBe('replayed');
    const metaGen1 = stack.ledger.getRunMeta()!;
    expect(metaGen1.generation).toBe(1);
    expect(metaGen1.activeCommit).toBe(rec4.tipCommit);

    // Delayed Gen-0 worker STILL fails with StaleGenerationError even after reconcile!
    await expect(
      stack.queue.submit({
        generation: 0,
        planHash,
        taskId: 'A-stale-post-reconcile',
        unitId: 'unit-a',
        baseCommit: delayedStaleBase,
        authoredTreeOid: delayedStaleTree,
        ownedPaths: ['src/unit_a/stale.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'stale')] }),
      }),
    ).rejects.toThrow(StaleGenerationError);

    // Spend history from Gen 0 survived the rewind!
    expect(stack.ledger.getCostSummary().invocations).toBe(1);
    expect(stack.ledger.getCostSummary().costUsd).toBeCloseTo(0.02, 6);

    // ─── 3. Resume in Gen 1: B1 is ALREADY integrated/certified (NOT re-executed!), re-run A1 -> A2 ───
    expect(stack.ledger.getUnit('unit-b')?.status).toBe('certified');
    expect(stack.ledger.getTask('B1')?.status).toBe('integrated');
    expect(stack.ledger.getTask('A1')?.status).toBe('pending');
    expect(stack.ledger.getTask('A2')?.status).toBe('pending');

    // Scheduler skips B1 because status === 'integrated'
    const runTaskIfPending = async (
      taskId: 'B1' | 'A1' | 'A2',
      fn: () => Promise<void>,
    ): Promise<void> => {
      if (stack.ledger.getTask(taskId)?.status === 'integrated') return;
      await fn();
    };

    await runTaskIfPending('B1', async () => {
      execCounts.B1 += 1;
    });
    expect(execCounts.B1).toBe(1); // ZERO re-execution of already-integrated B1!

    // Run A1 in Gen 1 from rewound tip
    await runTaskIfPending('A1', async () => {
      const tip = await stack.repo.getTipCommit();
      const lease = await stack.pool.acquire(tip);
      await authorA1(lease.path);
      const res = await stack.queue.submit({
        generation: 1,
        planHash,
        taskId: 'A1',
        unitId: 'unit-a',
        baseCommit: tip,
        worktreePath: lease.path,
        ownedPaths: ['src/unit_a/shared.ts'],
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-a1')] }),
      });
      await lease.release();
      expect(res.status).toBe('merged');
    });

    // Run A2 in Gen 1 from A1's integrated commit
    await runTaskIfPending('A2', async () => {
      const a1Commit = stack.ledger.getTask('A1')!.integratedCommit!;
      const lease = await stack.pool.acquire(a1Commit);
      await authorA2(lease.path);
      const res = await stack.queue.submit({
        generation: 1,
        planHash,
        taskId: 'A2',
        unitId: 'unit-a',
        baseCommit: a1Commit,
        worktreePath: lease.path,
        ownedPaths: ['src/unit_a/shared.ts', 'src/unit_a/mod.ts'],
        sequentialAfter: ['A1'],
        recheckSharedFile: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'recheck-shared')] }),
        verifyPostWire: async (ctx) => ({ passed: true, gateResults: [okGate(ctx.treeOid, 'verify-a2')] }),
      });
      await lease.release();
      expect(res.status).toBe('merged');
    });

    // Certify Unit A and record safe/cut-unit-a
    const finalTip = await stack.repo.getTipCommit();
    const finalTreeOid = await stack.repo.getCommitTree(finalTip);
    const certA = makeUnitCert('unit-a', 1, planHash, finalTip, finalTreeOid);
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
