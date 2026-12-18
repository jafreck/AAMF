/**
 * Dedicated 8-Invariant Verification Suite.
 *
 * Directly proves the eight core behavioral invariants of AAMF:
 *   1. Crash & resume determinism
 *   2. Pure accepted trees (no temporary verification wiring leaked)
 *   3. Stale worker fencing (StaleGenerationError after rewind)
 *   4. Receipt replay idempotency (no re-execution / double-charging)
 *   5. Verification gate authority (failed gates cannot construct VerifiedCandidate or publish)
 *   6. Attributable obligation closure (tree-bound witnesses, no rubber-stamp, no silent >60 truncation)
 *   7. Order independence (reversed independent unit completion orders converge identically)
 *   8. Cross-surface state agreement (CLI, SQLite ledger, ReportGenerator, progress.json, RunStateProjector)
 */

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { awaitSignal } from '../helpers/test-signals.js';
import { extractStage5ObligationIds, makeStage5ObligationVerdictResponse } from '../helpers/stage4-5-harness.js';
import { formatRunResult } from '../../src/index.js';
import {
  ReportGenerator,
  projectRunState,
} from '../../src/observability/index.js';
import { AamfRuntime } from '../../src/pipeline/index.js';
import { verificationProfileId } from '../../src/pipeline/convergence/helpers.js';
import { replaySourcePolicyCommand } from '../helpers/source-policy.js';
import { MAX_SHARD_OBLIGATIONS_IN_PROMPT } from '../../src/pipeline/stages/stage5/audit-shards.js';
import { asCommitOid, asTreeOid, type GateResult } from '../../src/spec/index.js';
import { ObligationLedger, evaluateObligationClosure } from '../../src/verification/index.js';
import {
  CandidateWorkspace,
  MergeQueue,
  RunLedger,
  StaleGenerationError,
  assertVerifiedCandidate,
  certifyCandidate,
  isVerifiedCandidate,
  publishCandidate,
  type AuthoredCandidate,
  type VerifiedCandidate,
} from '../../src/workspace/index.js';
import {
  InvariantReplayBackend,
  createInvariantHarness,
  createInvariantSandbox,
  makeStandardAgentHandler,
  readTreeSnapshot,
  writeTargetFile,
  type AgentRequestContext,
  type TwoUnitProjectFixture,
} from './invariant-harness.js';

const { fakeWs, makeTempDir, setupTwoUnitTsProject, cleanup } = createInvariantHarness();

afterEach(async () => {
  await cleanup();
});

function readHead(stateDir: string): string {
  const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
  try {
    return ledger.getHead();
  } finally {
    ledger.close();
  }
}

// ─── 8 Core Invariants ───────────────────────────────────────────────────────

describe('8 core migration invariants', () => {
  it('Invariant 1 (Crash & resume determinism): mid-run crash + resume yields a byte-identical final Git tree', async () => {
    // Uninterrupted reference run
    const refFix = await setupTwoUnitTsProject('inv1-ref', { projectName: 'inv1-deterministic' });
    const refRuntime = new AamfRuntime(refFix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv1-shared-run',
      sourceIndexService: refFix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({ onAgent: makeStandardAgentHandler(refFix.units) }),
    });
    const refResult = await refRuntime.run();
    expect(refResult.status).toBe('completed');

    const refGit = fakeWs.createGitRepo({
      targetRoot: refFix.targetDir,
      stateDir: refFix.stateDir,
      runId: refResult.runId,
      authorName: refFix.spec.target.git.authorName,
      authorEmail: refFix.spec.target.git.authorEmail,
      autoInit: false,
    });
    const refFinalCommit = readHead(refFix.stateDir);
    const refFinalTree = await refGit.getCommitTree(refFinalCommit);
    const refFiles = await readTreeSnapshot(refGit, refFinalTree);

    // Crashing run: throws when implementing the second unit (`app`) after `core` already committed `cut-1`
    const crashFix = await setupTwoUnitTsProject('inv1-crash', { projectName: 'inv1-deterministic' });
    let crashedOnce = false;
    const crashingRuntime = new AamfRuntime(crashFix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv1-shared-run',
      sourceIndexService: crashFix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({
        onAgent: makeStandardAgentHandler(crashFix.units, {
          onImplementer: async (ctx) => {
            if (ctx.unitId === 'app' && !crashedOnce) {
              crashedOnce = true;
              throw new Error('Simulated abrupt process crash mid-Stage-3');
            }
          },
        }),
      }),
    });

    await expect(crashingRuntime.run()).rejects.toThrow(/Simulated abrupt process crash|failed/i);
    expect(crashedOnce).toBe(true);

    // Resume in a fresh runtime instance
    const resumedRuntime = new AamfRuntime(crashFix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv1-shared-run',
      sourceIndexService: crashFix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({ onAgent: makeStandardAgentHandler(crashFix.units) }),
    });
    const resumedResult = await resumedRuntime.resume();
    expect(resumedResult.status).toBe('completed');

    const crashGit = fakeWs.createGitRepo({
      targetRoot: crashFix.targetDir,
      stateDir: crashFix.stateDir,
      runId: resumedResult.runId,
      authorName: crashFix.spec.target.git.authorName,
      authorEmail: crashFix.spec.target.git.authorEmail,
      autoInit: false,
    });
    const resumedFinalCommit = readHead(crashFix.stateDir);
    const resumedFinalTree = await crashGit.getCommitTree(resumedFinalCommit);
    const resumedFiles = await readTreeSnapshot(crashGit, resumedFinalTree);

    expect(resumedFinalTree).toBe(refFinalTree);
    expect(resumedFiles).toEqual(refFiles);
  });

  it('Invariant 2 (Pure accepted trees): temporary verification wiring never appears in certified or published trees', async () => {
    const root = await makeTempDir('inv2-pure');
    const repoDir = join(root, 'repo');
    const stateDir = join(root, 'state');
    await mkdir(repoDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const gitRepo = fakeWs.createGitRepo({
      targetRoot: repoDir,
      stateDir,
      runId: 'inv2-run',
      authorName: 'AAMF',
      authorEmail: 'aamf@local.invalid',
      autoInit: true,
    });
    await gitRepo.ensureRepository();
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    const init = await gitRepo.initRun(ledger, { planHash: 'plan-inv2', generation: 1 });
    const pool = fakeWs.createWorktreePool({
      gitDir: await gitRepo.getGitDir(),
      stateDir,
      runId: 'inv2-run',
    });
    const lease = await pool.acquire(init.commitOid, { leaseId: 'inv2-wt' });
    const worktreeDir = lease.path;

    await writeTargetFile(worktreeDir, 'packages/core/src/mod.ts', 'export const val = 42;\n');
    const candidate = new CandidateWorkspace(gitRepo, worktreeDir);
    const pureTreeOid = await candidate.snapshot({ baseTreeOid: init.treeOid });

    // Apply temporary verification wiring (barrel/leaf shim)
    const wiredView = await candidate.snapshotVerificationView(async () => {
      await writeTargetFile(
        worktreeDir,
        'packages/core/src/__aamf_temp_barrel__.ts',
        '// AAMF_TEMP_WIRING\nexport * from "./mod.js";\n',
      );
      return true;
    });

    expect(wiredView.applied).toBe(true);
    expect(wiredView.wired.kind).toBe('wired');
    expect(wiredView.treeOid).not.toBe(pureTreeOid);

    // 1. Typestate boundary rejects certifying a WiredCandidate or using wiredTreeOid as pureTreeOid
    const passingGateOnPure: GateResult = {
      gateName: 'unit-test',
      tier: 1,
      treeOid: pureTreeOid,
      passed: true,
      durationMs: 5,
      findings: [],
      evidence: { verificationTreeOid: wiredView.treeOid },
    };
    expect(() =>
      certifyCandidate(wiredView.wired as unknown as AuthoredCandidate, [passingGateOnPure]),
    ).toThrow(/WiredCandidate|AuthoredCandidate/i);
    expect(() =>
      certifyCandidate(
        { kind: 'authored', pureTreeOid: wiredView.treeOid },
        [{ ...passingGateOnPure, treeOid: wiredView.treeOid, evidence: { verificationTreeOid: wiredView.treeOid } }],
      ),
    ).toThrow(/wired tree|verificationTreeOid/i);

    // 2. Valid certification binds the pure tree while recording the separate verificationTreeOid
    const verified = candidate.certify([passingGateOnPure]);
    expect(verified.pureTreeOid).toBe(pureTreeOid);
    expect(verified.verificationTreeOid).toBe(wiredView.treeOid);

    // 3. Restoring pure tree removes temporary wiring from checkout, and published commit tree is strictly pure
    await candidate.restore('pure');
    const promoted = await gitRepo.promote(ledger, {
      opId: 'inv2-op-1',
      generation: 1,
      planHash: 'plan-inv2',
      kind: 'unit-publish',
      unitId: 'core',
      expectedParentCommit: init.commitOid,
      resultTreeOid: verified.pureTreeOid,
      authoredDelta: { added: ['packages/core/src/mod.ts'], modified: [], deleted: [] },
      gateEvidence: [passingGateOnPure],
      subject: 'publish core',
    });
    const published = publishCandidate(verified, asCommitOid(promoted.commitOid));
    expect(published.pureTreeOid).toBe(pureTreeOid);

    const publishedEntries = await readTreeSnapshot(gitRepo, promoted.treeOid);
    expect(Object.keys(publishedEntries)).toContain('packages/core/src/mod.ts');
    expect(Object.keys(publishedEntries)).not.toContain('packages/core/src/__aamf_temp_barrel__.ts');
    for (const content of Object.values(publishedEntries)) {
      expect(content).not.toContain('AAMF_TEMP_WIRING');
    }
    await lease.release();
    ledger.close();
  });

  it('Invariant 3 (Stale worker fencing): delayed worker from prior generation is rejected with StaleGenerationError after rewind', async () => {
    const root = await makeTempDir('inv3-fence');
    const repoDir = join(root, 'repo');
    const stateDir = join(root, 'state');
    await mkdir(repoDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const gitRepo = fakeWs.createGitRepo({
      targetRoot: repoDir,
      stateDir,
      runId: 'inv3-run',
      authorName: 'AAMF',
      authorEmail: 'aamf@local.invalid',
      autoInit: true,
    });
    await gitRepo.ensureRepository();
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    const init = await gitRepo.initRun(ledger, { planHash: 'plan-inv3', generation: 1 });
    await gitRepo.recordSafePoint(ledger, {
      generation: 1,
      name: 'skeleton',
      kind: 'stage',
      commitOid: init.commitOid,
      treeOid: init.treeOid,
      unitCerts: [],
    });

    const pool = fakeWs.createWorktreePool({
      gitDir: await gitRepo.getGitDir(),
      stateDir,
      runId: 'inv3-run',
    });
    const lease = await pool.acquire(init.commitOid, { leaseId: 'inv3-stale-worker' });

    // Delayed gen-1 worker prepares a verified candidate against gen-1 tip
    await writeTargetFile(lease.path, 'packages/core/src/core.ts', 'export const gen = 1;\n');
    const candidate = new CandidateWorkspace(gitRepo, lease.path);
    const gen1PureTree = await candidate.snapshot({ baseTreeOid: init.treeOid });
    const gen1Gate: GateResult = {
      gateName: 'unit-build',
      tier: 0,
      treeOid: gen1PureTree,
      passed: true,
      durationMs: 2,
      findings: [],
    };
    const gen1Verified = candidate.certify([gen1Gate]);

    // Operator rewinds to `skeleton` -> bumps generation to 2
    const rewound = await gitRepo.rewindToSafePoint(ledger, 'skeleton', 'operator rewind');
    expect(rewound.generation).toBe(2);
    const tipBeforeStale = ledger.getHead();

    const mergeQueue = new MergeQueue({ gitRepo, ledger, worktreePool: pool });

    await expect(
      mergeQueue.submitVerifiedCandidate({
        generation: 1,
        planHash: 'plan-inv3',
        unitId: 'core',
        baseCommit: init.commitOid,
        candidate: gen1Verified,
        ownedUnitPaths: ['packages/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
      }),
    ).rejects.toThrow(StaleGenerationError);

    expect(ledger.getHead()).toBe(tipBeforeStale);
    expect(ledger.getRunMeta()?.generation).toBe(2);
    expect(ledger.listSafePoints({ generation: 2 }).filter((sp) => sp.kind === 'cut')).toHaveLength(0);
    await lease.release();
    ledger.close();
  });

  it('Invariant 4 (Receipt replay idempotency): resuming after durable receipt never re-executes or double-charges integrated tasks', async () => {
    const fix = await setupTwoUnitTsProject('inv4-replay');
    const callsByUnit = new Map<string, number>();

    const countCall = (ctx: AgentRequestContext) => {
      if (ctx.role === 'implementer' && ctx.unitId) {
        callsByUnit.set(ctx.unitId, (callsByUnit.get(ctx.unitId) ?? 0) + 1);
      }
    };

    // Session 1: stop cleanly after `core` publishes its durable receipt & cut-1 safe point
    const run1 = new AamfRuntime(fix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv4-run',
      sourceIndexService: fix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({
        onAgent: makeStandardAgentHandler(fix.units, { onCall: countCall }),
      }),
    });
    const res1 = await run1.run({ until: 'unit:core' });
    expect(res1.status).toBe('stopped');
    expect(callsByUnit.get('core')).toBe(1);
    expect(callsByUnit.get('app') ?? 0).toBe(0);

    const ledgerMid = new RunLedger(join(fix.stateDir, 'run.db'));
    const coreInvocationsBeforeResume = ledgerMid
      .listInvocations()
      .filter((inv) => inv.unitId === 'core');
    const coreCostBeforeResume = coreInvocationsBeforeResume.reduce((acc, r) => acc + r.costUsd, 0);
    const midTip = ledgerMid.getHead();
    const coreReceipt = ledgerMid.getReceipt(midTip)!;
    expect(coreReceipt.unitId).toBe('core');
    ledgerMid.close();

    // Session 2: resume to completion — `core` must NOT be re-executed or double-charged
    const resumeCallsByUnit = new Map<string, number>();
    const run2 = new AamfRuntime(fix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv4-run',
      sourceIndexService: fix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({
        onAgent: makeStandardAgentHandler(fix.units, {
          onCall: (ctx) => {
            if (ctx.role === 'implementer' && ctx.unitId) {
              resumeCallsByUnit.set(ctx.unitId, (resumeCallsByUnit.get(ctx.unitId) ?? 0) + 1);
            }
          },
        }),
      }),
    });
    const res2 = await run2.resume();
    expect(res2.status).toBe('completed');
    expect(resumeCallsByUnit.get('core') ?? 0).toBe(0);
    expect(resumeCallsByUnit.get('app')).toBe(1);

    const ledgerAfter = new RunLedger(join(fix.stateDir, 'run.db'));
    const coreStage3InvocationsAfter = ledgerAfter
      .listInvocations()
      .filter((inv) => inv.unitId === 'core' && inv.stage === 3);
    const coreStage3CostAfter = coreStage3InvocationsAfter.reduce((acc, r) => acc + r.costUsd, 0);
    expect(coreStage3InvocationsAfter).toHaveLength(coreInvocationsBeforeResume.length);
    expect(coreStage3CostAfter).toBeCloseTo(coreCostBeforeResume, 10);
    ledgerAfter.close();
  });

  it('Invariant 5 (Verification gate authority): failed deterministic or audit verification cannot certify or publish', async () => {
    const pureTree = asTreeOid('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const authored: AuthoredCandidate = { kind: 'authored', pureTreeOid: pureTree };

    // 5a. Empty gates cannot certify
    expect(() => certifyCandidate(authored, [])).toThrow(/at least one passing gate/i);

    // 5b. Failing deterministic gate cannot construct VerifiedCandidate
    const failedBuild: GateResult = {
      gateName: 'unit-build',
      tier: 0,
      treeOid: pureTree,
      passed: false,
      durationMs: 3,
      findings: [
        { id: 'err-1', severity: 'critical', category: 'build', message: 'compile error' },
      ],
    };
    expect(() => certifyCandidate(authored, [failedBuild])).toThrow(/failing gate/i);

    // 5c. Failing audit gate cannot construct VerifiedCandidate even when deterministic gate passed
    const passedBuild: GateResult = {
      gateName: 'unit-build',
      tier: 0,
      treeOid: pureTree,
      passed: true,
      durationMs: 2,
      findings: [],
    };
    const failedAudit: GateResult = {
      gateName: 'unit-audit',
      tier: 2,
      treeOid: pureTree,
      passed: false,
      durationMs: 4,
      findings: [
        { id: 'audit-1', severity: 'critical', category: 'parity', message: 'semantic mismatch' },
      ],
    };
    expect(() => certifyCandidate(authored, [passedBuild, failedAudit])).toThrow(/failing gate/i);

    // 5d. Forged unsealed VerifiedCandidate object cannot pass runtime guard or publishCandidate
    const forged = {
      kind: 'verified',
      pureTreeOid: pureTree,
      verificationTreeOid: pureTree,
      gates: [passedBuild],
      verifiedAt: new Date().toISOString(),
    } as unknown as VerifiedCandidate;
    expect(isVerifiedCandidate(forged)).toBe(false);
    expect(() => assertVerifiedCandidate(forged)).toThrow(/non-verified candidate/i);
    expect(() =>
      publishCandidate(forged, asCommitOid('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')),
    ).toThrow(/non-verified candidate/i);

    // 5e. End-to-end: persistent failing deterministic gate during Stage 3 prevents unit publication & cut-1
    const fix = await setupTwoUnitTsProject('inv5-gate-block', {
      maxTaskRetries: 0,
      maxUnitRetries: 0,
    });
    let implemented = false;
    const runtime = new AamfRuntime(fix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv5-run',
      sourceIndexService: fix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({
        onAgent: makeStandardAgentHandler(fix.units, {
          onImplementer: async () => {
            implemented = true;
          },
        }),
        onCommand: async (req) => {
          if (implemented && (req.command.includes('mock-build') || req.command.includes('mock-test'))) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'TS2322: Type mismatch error',
              durationMs: 2,
              timedOut: false,
            };
          }
          return undefined;
        },
      }),
    });

    await expect(runtime.run()).rejects.toThrow(/failed|Stage 3/i);
    const ledger = new RunLedger(join(fix.stateDir, 'run.db'));
    expect(ledger.getRunMeta()?.status).toBe('failed');
    const cuts = ledger.listSafePoints().filter((sp) => sp.kind === 'cut');
    expect(cuts).toHaveLength(0);
    ledger.close();
  });

  it('Invariant 6 (Attributable obligation closure): enforces concrete tree-bound witnesses and closes >60 obligations with zero truncation', async () => {
    const finalTree = 'cccccccccccccccccccccccccccccccccccccccc';
    const staleTree = 'dddddddddddddddddddddddddddddddddddddddd';

    // 6a. Reject rubber-stamp discharges (missing tree, empty summary, mismatched witness tree)
    const ledger = new ObligationLedger();
    ledger.seed([
      { id: 'ob:1', kind: 'source-file', subject: 'pkg/a.py', unitId: 'core' },
      { id: 'ob:2', kind: 'boundary-contract', subject: 'keep ordering', unitId: 'core' },
    ]);

    expect(() => ledger.discharge('ob:1', '   ', 'ok')).toThrow(/evidenceTreeOid/i);
    expect(() =>
      ledger.discharge('ob:1', {
        kind: 'verified-artifact',
        treeOid: finalTree,
        paths: ['packages/core/src/a.ts'],
        blobOids: { 'packages/core/src/a.ts': '1111111111111111111111111111111111111111' },
        summary: '   ',
      }),
    ).toThrow(/summary/i);
    expect(() =>
      ledger.discharge('ob:1', finalTree, {
        kind: 'verified-artifact',
        treeOid: staleTree,
        paths: ['packages/core/src/a.ts'],
        blobOids: { 'packages/core/src/a.ts': '1111111111111111111111111111111111111111' },
        summary: 'wrong tree',
      }),
    ).toThrow(/does not match/i);

    // 6b. Stale tree evidence is rejected by closure & assurance evaluators
    ledger.discharge('ob:1', {
      kind: 'verified-artifact',
      treeOid: staleTree,
      paths: ['packages/core/src/a.ts'],
      blobOids: { 'packages/core/src/a.ts': '1111111111111111111111111111111111111111' },
      summary: 'artifact present on stale tree',
    });
    const staleClosure = evaluateObligationClosure({
      obligations: ledger.list(),
      expectedTreeOid: finalTree,
    });
    expect(staleClosure.closed).toBe(false);
    expect(staleClosure.mismatchedTreeIds).toContain('ob:1');
    expect(staleClosure.openIds).toContain('ob:2');

    // 6c. No silent >60 truncation in Stage 5 sharded audit + attributable settlement
    const totalObs = MAX_SHARD_OBLIGATIONS_IN_PROMPT + 15; // 75 > 60
    const fix = await setupTwoUnitTsProject('inv6-gt60');
    const preStage5 = new AamfRuntime(fix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv6-run',
      sourceIndexService: fix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({ onAgent: makeStandardAgentHandler(fix.units) }),
    });
    const stopped = await preStage5.run({ until: 'oracle' });
    expect(stopped.status).toBe('stopped');

    // Seed 75 open boundary-contract obligations directly into the persisted run ledger before Stage 5
    const runLedger = new RunLedger(join(fix.stateDir, 'run.db'));
    const gen = runLedger.getRunMeta()!.generation;
    runLedger.startSession({ sessionId: 'fixture-open-obligations', generation: runLedger.getRunMeta()!.generation, pid: process.pid, hostname: 'fixture', command: 'retry' });
    for (let i = 0; i < totalObs; i++) {
      runLedger.upsertObligation(gen, {
        id: `ob:contract:${String(i).padStart(3, '0')}`,
        kind: 'boundary-contract',
        subject: `contract invariant #${i}`,
        unitId: 'core',
        status: 'open',
      });
    }
    runLedger.close();

    const stage5AuditPrompts: string[] = [];
    const handleStandardAgent = makeStandardAgentHandler(fix.units);
    const expectedIds = Array.from({ length: totalObs }, (_, i) => `ob:contract:${String(i).padStart(3, '0')}`);
    const stage5Runtime = new AamfRuntime(fix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv6-run',
      sourceIndexService: fix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({
        onAgent: async (ctx) => {
          if (ctx.role === 'auditor') {
            stage5AuditPrompts.push(ctx.prompt);
            const ids = extractStage5ObligationIds(ctx.prompt);
            if (ids.length > 0) {
              expect(ids.every((id) => expectedIds.includes(id))).toBe(true);
              const file = 'packages/core/src/core.ts';
              expect(await readFile(join(ctx.cwd, file), 'utf8')).toContain('export function run_core');
              return makeStage5ObligationVerdictResponse(ids, file);
            }
          }
          return handleStandardAgent(ctx);
        },
      }),
    });
    const finalRes = await stage5Runtime.resume();
    expect(finalRes.status).toBe('completed');

    // Must partition 75 obligations across >= 2 auditor prompt batches (60 + 15) with zero truncation
    const contractPrompts = stage5AuditPrompts.filter((p) => p.includes('ob:contract:'));
    expect(contractPrompts.length).toBeGreaterThanOrEqual(2);
    const combinedPrompt = contractPrompts.join('\n');
    expect(combinedPrompt).toContain('ob:contract:000');
    expect(combinedPrompt).toContain(`ob:contract:${String(totalObs - 1).padStart(3, '0')}`);
    expect([...new Set(contractPrompts.flatMap(extractStage5ObligationIds))].sort()).toEqual(expectedIds);

    const verifyLedger = new RunLedger(join(fix.stateDir, 'run.db'));
    const gitRepo = fakeWs.createGitRepo({
      targetRoot: fix.targetDir,
      stateDir: fix.stateDir,
      runId: finalRes.runId,
      authorName: fix.spec.target.git.authorName,
      authorEmail: fix.spec.target.git.authorEmail,
      autoInit: false,
    });
    const finalTreeOid = await gitRepo.getCommitTree(verifyLedger.getHead());
    const closedObs = verifyLedger
      .listObligations()
      .filter((o) => o.id.startsWith('ob:contract:'));
    expect(closedObs).toHaveLength(totalObs);
    for (const ob of closedObs) {
      expect(ob.status).toBe('discharged');
      expect(ob.evidenceTreeOid).toBe(finalTreeOid);
      expect(ob.witness).toBeDefined();
      expect(ob.witness?.treeOid).toBe(finalTreeOid);
    }

    const closure = evaluateObligationClosure({
      obligations: verifyLedger.listObligations(),
      expectedTreeOid: finalTreeOid,
      unitCertificates: verifyLedger
        .listUnits()
        .map((u) => u.cert)
        .filter((c): c is NonNullable<typeof c> => c !== undefined),
      safePoints: verifyLedger.listSafePoints(),
    });
    expect(closure.closed).toBe(true);
    expect(closure.open).toBe(0);
    expect(closure.mismatchedTreeIds).toEqual([]);
    verifyLedger.close();
  });

  it('Invariant 7 (Order independence): independent units completing in reversed order converge to identical final trees and equivalent certificates', async () => {
    const runWithOrder = async (firstToFinish: 'alpha' | 'beta') => {
      const fix = await setupTwoUnitTsProject(`inv7-${firstToFinish}`, {
        projectName: 'inv7-order-independent',
        independent: true,
        concurrency: 2,
      });
      const finishOrder: string[] = [];
      let releaseSecond!: () => void;
      const firstDone = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let firstCompleted = false;

      const runtime = new AamfRuntime(fix.spec, {
        ...fakeWs.runtimeOptions,
        runId: 'inv7-deterministic-run',
        sourceIndexService: fix.sourceIndexService,
        backend: new InvariantReplayBackend(),
        sandbox: createInvariantSandbox({
          onAgent: makeStandardAgentHandler(fix.units, {
            onImplementer: async (ctx) => {
              if (ctx.unitId && ctx.unitId !== firstToFinish && !firstCompleted) {
                await awaitSignal(firstDone, `${firstToFinish} to finish implementation first`);
              }
              if (ctx.unitId === firstToFinish) {
                firstCompleted = true;
                releaseSecond();
              }
              if (ctx.unitId) finishOrder.push(ctx.unitId);
            },
          }),
        }),
      });

      const result = await runtime.run();
      expect(result.status).toBe('completed');

      const gitRepo = fakeWs.createGitRepo({
        targetRoot: fix.targetDir,
        stateDir: fix.stateDir,
        runId: result.runId,
        authorName: fix.spec.target.git.authorName,
        authorEmail: fix.spec.target.git.authorEmail,
        autoInit: false,
      });
      const commitOid = readHead(fix.stateDir);
      const treeOid = await gitRepo.getCommitTree(commitOid);
      const files = await readTreeSnapshot(gitRepo, treeOid);

      const ledger = new RunLedger(join(fix.stateDir, 'run.db'));
      const unitCerts = ledger
        .listUnits()
        .map((u) => ({
          unitId: u.unitId,
          status: u.cert?.status,
          evidenceClass: u.cert?.evidenceClass,
          targetPath: u.targetPath,
        }))
        .sort((a, b) => a.unitId.localeCompare(b.unitId));
      ledger.close();

      return { treeOid, files, unitCerts, finishOrder, assuranceLevel: result.stage5?.assuranceLevel };
    };

    const runAlphaFirst = await runWithOrder('alpha');
    const runBetaFirst = await runWithOrder('beta');

    expect(runAlphaFirst.finishOrder[0]).toBe('alpha');
    expect(runBetaFirst.finishOrder[0]).toBe('beta');
    expect(runAlphaFirst.treeOid).toBe(runBetaFirst.treeOid);
    expect(runAlphaFirst.files).toEqual(runBetaFirst.files);
    expect(runAlphaFirst.unitCerts).toEqual(runBetaFirst.unitCerts);
    expect(runAlphaFirst.assuranceLevel).toBe(runBetaFirst.assuranceLevel);
  });

  it('Invariant 8 (Cross-surface state agreement): CLI, SQLite ledger, ReportGenerator, and RunStateProjector agree on partial and full runs', async () => {
    const assertAllSurfacesAgree = async (
      fix: TwoUnitProjectFixture,
      result: Awaited<ReturnType<AamfRuntime['run']>>,
      expectedStatus: 'stopped' | 'completed',
    ) => {
      // 1. CLI formatRunResult
      const cliOutput = formatRunResult(result);
      expect(result.status).toBe(expectedStatus);
      expect(cliOutput).toContain(`Migration run ${result.runId} ${expectedStatus}`);

      // 2. SQLite ledger run_meta.status
      const ledger = new RunLedger(join(fix.stateDir, 'run.db'));
      const meta = ledger.getRunMeta()!;
      expect(meta.status).toBe(expectedStatus);

      // 3. ReportGenerator (report.status + report.assuranceLevel)
      const gitRepo = fakeWs.createGitRepo({
        targetRoot: fix.targetDir,
        stateDir: fix.stateDir,
        runId: result.runId,
        authorName: fix.spec.target.git.authorName,
        authorEmail: fix.spec.target.git.authorEmail,
        autoInit: false,
      });
      const tipCommit = ledger.getHead();
      const tipTree = await gitRepo.getCommitTree(tipCommit);
      const generator = new ReportGenerator();
      const { report } = await generator.generate({
        projectName: fix.spec.projectName,
        ledger,
        finalTreeOid: tipTree,
        verificationProfileId: verificationProfileId({
          ...fix.spec, policy: { ...fix.spec.policy, sourcePolicyCommand: replaySourcePolicyCommand },
        }),
      });
      expect(report.status).toBe(expectedStatus);
      if (expectedStatus === 'completed') {
        expect(result.stage5?.assuranceLevel).toBeDefined();
        expect(report.assuranceLevel).toBe(result.stage5!.assuranceLevel);
        expect(cliOutput).toContain(`Assurance level: ${report.assuranceLevel}`);
      } else {
        expect(result.stage5).toBeUndefined();
      }
      ledger.close();

      // 4. progress.json
      const progressJson = (await projectRunState(fix.stateDir))!;
      expect(progressJson.runStatus).toBe(expectedStatus);

      // 5. RunStateProjector
      const projected = await projectRunState(fix.stateDir);
      expect(projected).toBeDefined();
      expect(projected!.runStatus).toBe(expectedStatus);
      expect(projected!.runId).toBe(meta.runId);
    };

    // Case A: Partial `--until unit:core` run -> stopped
    const partialFix = await setupTwoUnitTsProject('inv8-partial');
    const partialRuntime = new AamfRuntime(partialFix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv8-partial-run',
      sourceIndexService: partialFix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({ onAgent: makeStandardAgentHandler(partialFix.units) }),
    });
    const partialResult = await partialRuntime.run({ until: 'unit:core' });
    await assertAllSurfacesAgree(partialFix, partialResult, 'stopped');

    // Case B: Full run through `final` -> completed
    const fullFix = await setupTwoUnitTsProject('inv8-full');
    const fullRuntime = new AamfRuntime(fullFix.spec, {
      ...fakeWs.runtimeOptions,
      runId: 'inv8-full-run',
      sourceIndexService: fullFix.sourceIndexService,
      backend: new InvariantReplayBackend(),
      sandbox: createInvariantSandbox({ onAgent: makeStandardAgentHandler(fullFix.units) }),
    });
    const fullResult = await fullRuntime.run();
    await assertAllSurfacesAgree(fullFix, fullResult, 'completed');
  });
});
