/**
 * Focused tests for Stage 4 & Stage 5 Deterministic Connected-Component
 * Cross-Unit Remediation & Merge-Resolution Reconciliation:
 *   - `$0` union-find connected-component splitting (`partitionFindingsDeterministically`)
 *   - Source context mapping, production diff hard-risk detection, shard serde
 *   - Parallel CoW execution with ZERO `architect` calls in Stages 4 & 5
 *   - In-lease gate retries, targeted `Cargo.lock` repair preservation, Tier 0
 *     prohibited-dep guard, `findingHistory` escalation, mid-batch resume
 *   - Merge-Resolution `resolver` agent on BOTH 3-way `git merge-tree` conflicts
 *     AND post-merge semantic/verification conflicts (preserving both workers'
 *     changes and verifying in-lease before promoting)
 */

import { lstatSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { RepairPromotionCoordinator } from '../../../src/pipeline/convergence/repair-merge.js';
import {
  MAX_WORK_PACKAGES_PER_BATCH,
  STAGE4_FLOW_ID,
  STAGE4_STATE_METADATA_KEY,
  STAGE5_STATE_METADATA_KEY,
  buildSourceContextSection,
  createStage5CrossUnitAuditState,
  hydrateStage5AuditState,
  partitionFindingsDeterministically,
  recoverRemediationBatchFence,
  serializeStage5AuditState,
  stage5ScopeFlowId,
} from '../../../src/pipeline/index.js';
import {
  Stage4FlowStateSchema,
  Stage5FlowStateSchema,
  parseMigrationSpec,
  type CompilationUnitSpec,
  type GateFinding,
  type RemediationBatch,
} from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import type { SourcePolicyRequest } from '../../../src/verification/source-policy.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../../helpers/source-policy.js';
import {
  SIMPLE_TWO_UNITS,
  createStage45Harness,
  isStage5AuditRequest,
  makePassingAudit,
  makeResolverOk,
  makeStage5AuditResponse,
  writeTargetFile,
} from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage4-remediation-tests');

afterAll(async () => {
  await harness.cleanup();
});

it('resumes with SQLite and atomically written state that never touch the host filesystem', async () => {
  const ws = await harness.setupWorkspace({ label: 'virtual-state-resume' });
  const dbPath = join(ws.stateDir, 'run.db');
  await expect(ws.makeRuntime().inspect('overview')).rejects.toThrow('No AAMF run ledger');
  expect((await ws.makeRuntime().run({ until: 'plan' })).status).toBe('stopped');
  expect((await ws.makeRuntime().resume({ until: 'skeleton' })).status).toBe('stopped');
  expect(await ws.makeRuntime().inspect('safe-points')).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'plan' }),
    expect.objectContaining({ name: 'skeleton' }),
  ]));

  const ledger = new RunLedger(dbPath, { readOnly: true });
  try {
    expect(ledger.getPragma('journal_mode')).toBe('memory');
  } finally {
    ledger.close();
  }
  const planDir = join(ws.stateDir, 'plan');
  expect(await readFile(join(planDir, 'frozen-plan.json'), 'utf8')).toContain('"planHash"');
  expect((await readdir(planDir)).some((name) => name.startsWith('.tmp-'))).toBe(false);
  expect(await readdir(join(ws.stateDir, 'logs', 'agents'))).toEqual(expect.arrayContaining([
    expect.stringMatching(/\.log$/),
  ]));
  expect(lstatSync(ws.root, { throwIfNoEntry: false })).toBeUndefined();
});

describe('Stage 4 & Stage 5 deterministic connected-component partitioning & invariants', () => {
  it('does not publish unverified repairs or reuse evidence from another tree', async () => {
    const ledger = new RunLedger(':memory:');
    const promote = vi.fn();
    try {
      const coordinator = new RepairPromotionCoordinator({
        ledger, gitRepo: { diffTrees: vi.fn(), promote },
        getGeneration: () => 0, getRunPlanHash: () => 'plan',
      });
      const input = {
        operationKey: 'repair:test', baseCommit: 'commit', baseTree: 'base',
        resultTree: 'candidate', subject: 'repair',
      };
      await expect(coordinator.promote({ ...input, verification: { coverage: 'candidate', treeOid: 'other', passed: true, results: [] } }))
        .rejects.toThrow('verification did not pass on tree candidate');
      await expect(coordinator.promote({ ...input, verification: { coverage: 'candidate', treeOid: 'candidate', passed: false, results: [] } }))
        .rejects.toThrow('verification did not pass on tree candidate');
      await expect(coordinator.promote({ ...input, verification: { coverage: 'candidate', treeOid: 'candidate', passed: true, results: [
        { gateName: 'build', passed: true, tier: 3, treeOid: 'other', findings: [], durationMs: 1 },
      ] } })).rejects.toThrow('verification did not pass on tree candidate');
      expect(promote).not.toHaveBeenCalled();
    } finally {
      ledger.close();
    }
  });

  it('publishes manifest admission as an input and attaches evidence only to verified repairs', async () => {
    const ledger = new RunLedger(':memory:');
    const promote = vi.fn().mockResolvedValue({ commitOid: 'new-tip', treeOid: 'candidate' });
    try {
      const coordinator = new RepairPromotionCoordinator({
        ledger, gitRepo: { diffTrees: vi.fn(), promote },
        getGeneration: () => 0, getRunPlanHash: () => 'plan',
      });
      const input = {
        operationKey: 'repair:test', baseCommit: 'commit', baseTree: 'base',
        resultTree: 'candidate', subject: 'repair', diffs: [],
      };
      const gate = { gateName: 'build', passed: true, tier: 3 as const, treeOid: 'candidate', findings: [], durationMs: 1 };
      const check = { treeOid: 'candidate', passed: true, results: [gate] };
      await coordinator.promote({ ...input, verification: { ...check, coverage: 'manifest-only' } });
      expect(promote.mock.calls[0]?.[1]).not.toHaveProperty('gateEvidence');
      await coordinator.promote({ ...input, verification: { ...check, coverage: 'candidate' } });
      expect(promote.mock.calls[1]?.[1]).toHaveProperty('gateEvidence', [gate]);
      await expect(coordinator.promote({ ...input, verification: { ...check, coverage: 'candidate',
        results: [{ ...gate, evidence: { verificationTreeOid: 'other' } }] } })).rejects.toThrow(/exact tree/);
      expect(promote).toHaveBeenCalledTimes(2);
    } finally { ledger.close(); }
  });

  it('unions findings strictly by shared repairPath without hub-unit collapse, routes pathless findings to <workspace>, and bin-packs overflow evenly by locality', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/u1.c'], dependsOn: [] },
      { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/u2.c'], dependsOn: ['u1'] },
      { id: 'u3', name: 'U3', targetPath: 'crates/u3', sourceFiles: ['src/u3.c'], dependsOn: [] },
    ];

    // f1 & f2 share exact repairPath crates/u1/src/a.rs -> glued into 1 atomic cluster!
    // f3 & f4 are in u2 & u3 -> separate clusters!
    // f5 & f6 share normalized Cargo.toml -> glued into 1 cluster!
    // f7 & f8 have no paths -> merged into <workspace> cluster!
    const findings: GateFinding[] = [
      { id: 'f1', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/a.rs', repairPaths: ['crates/u1/src/a.rs'], message: 'u1 bug' },
      { id: 'f2', severity: 'major', category: 'parity', filePath: 'crates/u2/src/symptom.rs', repairPaths: ['crates/u1/src/a.rs'], message: 'u2 symptom caused by u1/src/a.rs' },
      { id: 'f3', severity: 'major', category: 'parity', filePath: 'crates/u2/src/c.rs', repairPaths: ['crates/u2/src/c.rs'], message: 'u2 own bug' },
      { id: 'f4', severity: 'minor', category: 'style', filePath: 'crates/u3/src/d.rs', message: 'u3 fallback to filePath' },
      { id: 'f5', severity: 'major', category: 'build', repairPaths: ['./Cargo.toml'], message: 'manifest 1' },
      { id: 'f6', severity: 'minor', category: 'build', repairPaths: ['Cargo.toml'], message: 'manifest 2' },
      { id: 'f7', severity: 'minor', category: 'misc', message: 'pathless 1' },
      { id: 'f8', severity: 'minor', category: 'misc', message: 'pathless 2' },
    ];

    const groups = partitionFindingsDeterministically(findings, units);
    expect(groups).toHaveLength(5);
    expect(groups[0]!.key).toBe('u1');
    expect(groups[0]!.findings.map((f) => f.id)).toEqual(['f1', 'f2']);
    expect(groups[0]!.targetUnits).toEqual(['u1']);
    expect(groups[1]!.key).toBe('Cargo.toml');
    expect(groups[1]!.findings.map((f) => f.id)).toEqual(['f5', 'f6']);
    expect(groups[2]!.key).toBe('u2');
    expect(groups[2]!.findings.map((f) => f.id)).toEqual(['f3']);
    expect(groups[3]!.key).toBe('<workspace>');
    expect(groups[3]!.findings.map((f) => f.id)).toEqual(['f7', 'f8']);
    expect(groups[4]!.key).toBe('u3');
    expect(groups[4]!.findings.map((f) => f.id)).toEqual(['f4']);

    // Unrelated files in a hub crate (u2/src/b.rs vs u2/src/c.rs) MUST NOT transitively collapse!
    const noHubCollapse = partitionFindingsDeterministically(
      [
        { id: 'a', severity: 'critical', category: 'parity', repairPaths: ['crates/u1/src/a.rs', 'crates/u2/src/b.rs'], message: 'u1+u2 seam 1' },
        { id: 'b', severity: 'major', category: 'parity', repairPaths: ['crates/u2/src/b.rs'], message: 'same file as a' },
        { id: 'c', severity: 'major', category: 'parity', repairPaths: ['crates/u2/src/c.rs', 'crates/u3/src/d.rs'], message: 'disjoint u2+u3 seam' },
      ],
      units,
    );
    expect(noHubCollapse).toHaveLength(2);
    expect(noHubCollapse[0]!.findings.map((f) => f.id)).toEqual(['a', 'b']);
    expect(noHubCollapse[1]!.findings.map((f) => f.id)).toEqual(['c']);

    // Balanced locality bin-packing when > MAX_WORK_PACKAGES_PER_BATCH clusters exist
    // (10 disjoint findings across 10 files -> evenly packed as 2 findings per bucket instead of 1,1,1,1,6!)
    const manyDisjoint: GateFinding[] = Array.from({ length: 10 }, (_, i) => ({
      id: `f-${i + 1}`,
      severity: i === 0 ? 'critical' : 'major',
      category: 'build',
      repairPaths: [`scripts/tool-${i + 1}/run.sh`],
      message: `msg ${i + 1}`,
    }));
    let overflowReported: { groups: number; findings: number } | undefined;
    const capped = partitionFindingsDeterministically(manyDisjoint, units, {
      onOverflow: (overflowGroups, overflowFindings) => {
        overflowReported = { groups: overflowGroups, findings: overflowFindings };
      },
    });
    expect(capped).toHaveLength(MAX_WORK_PACKAGES_PER_BATCH);
    expect(overflowReported).toEqual({ groups: 5, findings: 5 });
    expect(capped.map((g) => g.findings.length)).toEqual([2, 2, 2, 2, 2]);
  });

  it('unions ancestor and root footprints while keeping sibling files and unscoped workspace findings separate', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'root', name: 'Root', targetPath: '.', sourceFiles: [], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: './crates/app/', sourceFiles: [], dependsOn: [] },
    ];
    const finding = (id: string, repairPaths?: string[], filePath?: string): GateFinding => ({
      id, severity: 'major', category: 'parity', message: id, ...(repairPaths ? { repairPaths } : {}), ...(filePath ? { filePath } : {}),
    });
    const groups = partitionFindingsDeterministically([
      finding('parent', ['crates/app/src/sub']),
      finding('child', ['crates\\app\\src\\sub\\file.rs']),
      finding('sibling', ['crates/app/src/other.rs']),
      finding('unscoped'),
      finding('invalid', ['../outside']),
      finding('fallback', ['../outside'], './crates/app/src/fallback.rs'),
    ], units);
    expect(groups).toHaveLength(4);
    expect(groups.map((group) => group.findings.map((f) => f.id))).toEqual(expect.arrayContaining([
      ['parent', 'child'], ['unscoped', 'invalid'], ['fallback'], ['sibling'],
    ]));
    const root = partitionFindingsDeterministically([
      finding('a', ['.']), finding('b', ['crates/app/src/file.rs']), finding('c', ['LICENSE.md']),
    ], units);
    expect(root).toHaveLength(1);
    expect(root[0]?.targetUnits).toEqual(['app', 'root']);
    expect(root[0]?.repairPaths).toEqual(['.', 'LICENSE.md', 'crates/app/src/file.rs']);
  });

  it('builds bounded source-context sections, detects production diff hard risk, and serializes/hydrates shard state', async () => {
    const sourceSection = buildSourceContextSection(
      {
        frozenPlan: {
          units: SIMPLE_TWO_UNITS as never,
          boundaryContracts: [{ unitId: 'u1', contract: 'u1 exports alpha', sharedTypes: ['Alpha'] }],
        },
      },
      { targetUnitIds: ['u1'], extraPaths: ['crates/u2/src/lib.rs'] },
    );
    expect(sourceSection).toContain('`src/alpha.c`');
    expect(sourceSection).toContain('`src/beta.c`');
    expect(sourceSection).toContain('u1 exports alpha');


    const spec = parseMigrationSpec({
      projectName: 'shard-serde',
      source: { path: '/src', language: 'c' },
      target: { outputPath: '/out', language: 'rust' },
    });
    const st1 = createStage5CrossUnitAuditState({
      plan: { units: [...SIMPLE_TWO_UNITS] },
      spec,
      routedAuditObs: [],
    });
    const shard = st1.shards[0]!;
    const ss = st1.shardStates.get(shard.id)!;
    ss.discoveryPassesRun = 2;
    ss.lastAuditedTree = 'a'.repeat(40);
    ss.lastPassed = true;
    ss.lastCheckedFiles = ['crates/u1/src/a.rs'];
    const serialized = serializeStage5AuditState(st1);

    const st2 = createStage5CrossUnitAuditState({
      plan: { units: [...SIMPLE_TWO_UNITS] },
      spec,
      routedAuditObs: [],
    });
    hydrateStage5AuditState(st2, serialized);
    expect(st2.shardStates.get(shard.id)!.discoveryPassesRun).toBe(2);
    expect(st2.shardStates.get(shard.id)!.lastPassed).toBe(true);
    expect(st2.shardStates.get(shard.id)!.lastCheckedFiles).toEqual(['crates/u1/src/a.rs']);

    const dir = await harness.makeTestDir('ledger-rewind');
    const ledger = new RunLedger(join(dir, 'run.db'));
    ledger.initRun({ runId: 'run-serde', planHash: 'ph', activeCommit: 'c'.repeat(40) });
    ledger.saveFlowSnapshot(0, STAGE4_FLOW_ID, { flowId: STAGE4_FLOW_ID, status: 'running' });
    ledger.bumpGeneration('d'.repeat(40), 'rewind');
    expect(ledger.getFlowSnapshot(STAGE4_FLOW_ID)?.generation).not.toBe(1);
    ledger.close();
  });
});

describe('Stage 4 & Stage 5 deterministic parallel CoW remediation & merge-resolution runtime behavior', () => {
  it('rejects mismatched commit/tree fences and non-batch receipts without trusting the tip alone', async () => {
    const label = 'batch-fence-validation';
    const ws = await harness.setupWorkspace({ label });
    await ws.makeRuntime().run({ until: 'oracle' });
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${label}` });
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    const baseCommit = await repo.getTipCommit();
    const baseTree = await repo.getCommitTree(baseCommit);
    const planHash = ledger.getRunMeta()!.planHash;
    const ctx = { gitRepo: repo, getGeneration: () => 0, getRunPlanHash: () => planHash, logger: { info: () => undefined } };
    const batch: RemediationBatch = {
      batchId: 'stage5-batch-verified-r1', sourceRound: 1, preBatchCommit: baseCommit, preBatchTree: baseTree,
      lastPromotedCommit: baseCommit, lastPromotedTree: baseTree, findings: [],
      packages: [{
        id: 'wp-1', title: 'Fix', findingIds: ['finding'], targetUnits: [], affectedPaths: [], designBrief: 'Fix',
        antiPatterns: [], verificationHint: '', status: 'pending',
      }],
    };
    expect(await recoverRemediationBatchFence(ctx, batch, baseCommit, baseTree)).toMatchObject({ recoveredPackageIds: [] });
    expect(await recoverRemediationBatchFence(ctx, batch, baseCommit, 'wrong-tree')).toBeUndefined();
    expect(await recoverRemediationBatchFence(ctx, { ...batch, lastPromotedTree: 'wrong-tree' }, baseCommit, baseTree)).toBeUndefined();
    expect(await recoverRemediationBatchFence(ctx, { ...batch, lastPromotedCommit: 'missing-commit' }, baseCommit, baseTree)).toBeUndefined();
    ledger.startSession({ sessionId: 'fixture-batch-fence', generation: ledger.getRunMeta()!.generation, pid: process.pid, hostname: 'fixture', command: 'retry' });
    const promoted = await repo.promote(ledger, {
      generation: 0, planHash, kind: 'repair', opId: 'remediation:stage5-batch-verified-r1:package:wp-1:attempt:00000000-0000-4000-8000-000000000001',
      expectedParentCommit: baseCommit, resultTreeOid: baseTree, subject: 'repair',
    });
    expect(await recoverRemediationBatchFence(ctx, { ...batch, lastPromotedTree: 'wrong-tree' }, promoted.commitOid, baseTree)).toBeUndefined();
    expect(await recoverRemediationBatchFence({ ...ctx, getRunPlanHash: () => 'different-plan' }, batch, promoted.commitOid, baseTree)).toBeUndefined();
    expect(await recoverRemediationBatchFence(ctx, batch, promoted.commitOid, 'wrong-tree')).toBeUndefined();
    expect(await recoverRemediationBatchFence(ctx, batch, promoted.commitOid, baseTree)).toMatchObject({
      recoveredPackageIds: ['wp-1'], batch: { packages: [{ status: 'promoted' }] },
    });
    const unrelated = await repo.promote(ledger, {
      generation: 0, planHash, kind: 'stage', opId: 'unrelated', expectedParentCommit: promoted.commitOid, resultTreeOid: baseTree,
    });
    expect(await recoverRemediationBatchFence(ctx, batch, unrelated.commitOid, baseTree)).toBeUndefined();
    ledger.close();
  });

  it.each([1, 2])('recovers a Git promotion before batch checkpoint persistence without duplicate promotion (concurrency %i)', async (concurrency) => {
    const label = `promotion-checkpoint-crash-${concurrency}`;
    const ws = await harness.setupWorkspace({ label, concurrency, maxConvergenceRounds: 4 });
    await ws.makeRuntime().run({ until: 'oracle' });
    const calls: string[] = [];
    const audit = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      if (!isStage5AuditRequest(req)) return makePassingAudit();
      const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf8');
      const app = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf8');
      const findings: GateFinding[] = [];
      if (!core.includes('PROMOTION_CORE')) findings.push({
        id: 'parity:core:promotion', severity: 'critical', category: 'parity',
        filePath: 'crates/core/src/impl_core.rs', repairPaths: ['crates/core/src/impl_core.rs'], message: 'Fix core',
      });
      if (!app.includes('PROMOTION_APP')) findings.push({
        id: 'parity:app:promotion', severity: 'major', category: 'parity',
        filePath: 'crates/app/src/impl_app.rs', repairPaths: ['crates/app/src/impl_app.rs'], message: 'Fix app',
      });
      return makeStage5AuditResponse(req, findings);
    };
    const resolver = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      expect(req.taskId).toBeUndefined();
      if (req.prompt.includes('`parity:core:promotion`')) {
        calls.push('core');
        await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', 'pub fn run_core() -> i32 { /* PROMOTION_CORE */ 1 }\n');
      } else {
        calls.push('app');
        expect(req.prompt).toContain('`parity:app:promotion`');
        await writeTargetFile(req.cwd, 'crates/app/src/impl_app.rs', 'pub fn run_app() -> i32 { /* PROMOTION_APP */ 1 }\n');
      }
      return makeResolverOk('Fixed promotion finding');
    };
    const createGitRepo = harness.fakeWs.runtimeOptions.createGitRepo;
    let crashed = false;
    const spy = vi.spyOn(harness.fakeWs.runtimeOptions, 'createGitRepo').mockImplementation((options) => {
      const repo = createGitRepo(options);
      const promote = repo.promote.bind(repo);
      repo.promote = async (ledger, request) => {
        const result = await promote(ledger, request);
        if (!crashed && request.opId?.startsWith('remediation:stage5-batch-verified-r')) {
          crashed = true;
          throw new Error('simulated crash after Git promotion before batch checkpoint');
        }
        return result;
      };
      return repo;
    });
    try {
      await expect(ws.makeRuntime({ auditor: audit, resolver }).resume({ until: 'verified' })).rejects.toThrow('simulated crash');
    } finally {
      spy.mockRestore();
    }
    expect(crashed).toBe(true);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    const snapshot = ledger.getFlowSnapshot(stage5ScopeFlowId('verified'));
    const persisted = Stage5FlowStateSchema.parse((snapshot?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_STATE_METADATA_KEY]);
    expect(persisted.activeBatch?.packages.every((p) => p.status === 'pending')).toBe(true);
    const oldFence = persisted.activeBatch!.lastPromotedCommit;
    const before = ledger.getCommittedReceipts().filter((r) => r.receipt.opId.startsWith('remediation:stage5-batch-verified-r'));
    expect(before).toHaveLength(1);
    expect(before[0]!.receipt.expectedParentCommit).toBe(oldFence);
    expect(before[0]!.receipt.gateEvidence.filter((gate) => gate.evidence?.['gateKind'] === 'oracle')).toHaveLength(1);
    for (const gate of before[0]!.receipt.gateEvidence) {
      expect(ledger.getGateResult(gate.gateReceiptId!)).toMatchObject({ verificationId: gate.verificationId, passed: gate.passed });
    }
    if (concurrency === 2) {
      const repo = createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${label}` });
      const recovered = await recoverRemediationBatchFence({
        gitRepo: repo,
        getGeneration: () => 0,
        getRunPlanHash: () => ledger.getRunMeta()!.planHash,
        logger: { info: () => undefined },
      }, persisted.activeBatch!, before[0]!.commitOid, before[0]!.receipt.resultTreeOid);
      expect(recovered?.batch.packages).toHaveLength(2);
      for (const pkg of recovered?.batch.packages ?? []) {
        expect(pkg.modifiedFiles).toEqual(pkg.affectedPaths);
        expect(pkg.modifiedFiles).toHaveLength(1);
      }
    }
    ledger.close();

    const resumed = await ws.makeRuntime({ auditor: audit, resolver }).resume({ until: 'verified' });
    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(calls.sort()).toEqual(['app', 'core']);
    const afterLedger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const receipts = afterLedger.getCommittedReceipts().filter((r) => r.receipt.opId.startsWith('remediation:stage5-batch-verified-r'));
    expect(receipts).toHaveLength(concurrency === 1 ? 2 : 1);
    expect(receipts[0]!.receipt.opId).toContain(concurrency === 1 ? ':package:wp-1' : ':wave:wp-1,wp-2');
    if (concurrency === 1) expect(receipts[1]!.receipt.opId).toContain(':package:wp-2');
    for (const { receipt } of receipts) {
      const oracle = receipt.gateEvidence.find((gate) => gate.evidence?.['gateKind'] === 'oracle')!;
      expect(oracle.passed).toBe(true);
      expect(afterLedger.listGateResults({ generation: 0, scopeKind: 'stage', scopeId: 'verified', treeOid: receipt.resultTreeOid })
        .filter((gate) => gate.gateName === oracle.gateName && gate.verificationId === oracle.verificationId)).toHaveLength(1);
    }
    afterLedger.close();
  });

  it.each([
    { width: 1, crashAt: 'afterIntent', scoped: false },
    { width: 1, crashAt: 'afterGitCas', scoped: false },
    { width: 2, crashAt: 'afterGitCas', scoped: false },
    { width: 2, crashAt: 'afterGitCas', scoped: true },
  ] as const)('resumes Stage 4 package promotion after $crashAt (width $width, scoped $scoped)', async ({ width, crashAt, scoped }) => {
    const label = `stage4-promotion-crash-${width}-${crashAt.toLowerCase()}${scoped ? '-scoped' : ''}`;
    const ws = await harness.setupWorkspace({
      label, units: SIMPLE_TWO_UNITS, stage4ParallelWidth: width, concurrency: width, maxConvergenceRounds: 4,
    });
    const calls = { u1: 0, u2: 0 };
    const resolver = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      if (scoped) {
        const diagnostics = /Full untruncated verification\/oracle log: `([^`]+)`/.exec(req.prompt)?.[1];
        expect(diagnostics).toBeDefined();
        await expect(readFile(diagnostics!, 'utf8')).resolves.toContain('oracle');
      }
      const unit = req.prompt.includes('crates/u1/src/impl_u1.rs') ? 'u1' : 'u2';
      if (unit === 'u2') expect(req.prompt).toContain('crates/u2/src/impl_u2.rs');
      calls[unit] += 1;
      await writeTargetFile(req.cwd, `crates/${unit}/src/impl_${unit}.rs`, `pub fn run_${unit}() -> i32 { /* ${unit.toUpperCase()}_OK */ 1 }\n`);
      return makeResolverOk(`Fixed ${unit}`);
    };
    const oracle = async (req: Parameters<NonNullable<Parameters<typeof ws.makeRuntime>[1]>>[0]) => {
      if (req.command !== 'verify-oracle') return undefined;
      const failures: GateFinding[] = [];
      for (const unit of ['u1', 'u2']) {
        const path = `crates/${unit}/src/impl_${unit}.rs`;
        const file = await readFile(join(req.cwd, path), 'utf8').catch(() => '');
        if (!file.includes(`${unit.toUpperCase()}_OK`)) {
          failures.push(oracleFinding(unit, path, `${unit} mismatch`));
          if (scoped) failures.push(oracleFinding(`${unit}-fallback`, path, `${unit} fallback branch is missing`));
        }
      }
      return failures.length > 0 ? oracleFailure(failures) : undefined;
    };
    const createGitRepo = harness.fakeWs.runtimeOptions.createGitRepo;
    let interruptedOpId: string | undefined;
    const spy = vi.spyOn(harness.fakeWs.runtimeOptions, 'createGitRepo').mockImplementation((options) => {
      const repo = createGitRepo(options);
      repo.setFaultInjector({
        [crashAt]: ({ opId }: { opId: string }) => {
          if (!interruptedOpId && opId.startsWith('remediation:stage4-batch-oracle-r')) {
            interruptedOpId = opId;
            throw new Error('simulated Stage 4 crash');
          }
        },
      });
      return repo;
    });
    try {
      await expect(ws.makeRuntime({ resolver }, oracle).run({ until: 'oracle' })).rejects.toThrow('simulated Stage 4 crash');
    } finally {
      spy.mockRestore();
    }
    expect(interruptedOpId).toBeDefined();
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    const before = ledger.getCommittedReceipts().filter((row) => row.receipt.opId.startsWith('remediation:stage4-batch-oracle-r'));
    expect(before).toHaveLength(0);
    expect(ledger.getPendingIntents().map((intent) => intent.opId)).toContain(interruptedOpId);
    const snapshot = ledger.getFlowSnapshot(STAGE4_FLOW_ID);
    const checkpoint = Stage4FlowStateSchema.parse((snapshot?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE4_STATE_METADATA_KEY]);
    expect(checkpoint.activeBatch?.packages.map((pkg) => pkg.status), `checkpoint: ${JSON.stringify(checkpoint.activeBatch)}`).toEqual(['pending', 'pending']);
    expect(checkpoint.activeBatch?.packages.every((pkg) => Boolean(pkg.ownership) === scoped)).toBe(true);
    const repo = createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${label}` });
    expect((await repo.getTipCommit()) === checkpoint.activeBatch?.lastPromotedCommit).toBe(crashAt === 'afterIntent');
    ledger.close();

    const resumed = await ws.makeRuntime({ resolver }, oracle).resume({ until: 'oracle' });
    expect(resumed.stage4?.operatorOraclePassed).toBe(true);
    expect(calls).toEqual({ u1: crashAt === 'afterIntent' ? 2 : 1, u2: width === 1 ? 1 : 2 });
    const after = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const receipts = after.getCommittedReceipts().filter((row) => row.receipt.opId.startsWith('remediation:stage4-batch-oracle-r'));
    const packagePrefix = scoped ? 'cluster' : 'wp';
    expect(receipts.map(({ receipt }) => receipt.opId.replace(/:attempt:[^:]+$/, ''))).toEqual([
      `remediation:stage4-batch-oracle-r1:package:${packagePrefix}-1`,
      `remediation:stage4-batch-oracle-r1:package:${packagePrefix}-2`,
    ]);
    for (const { receipt } of receipts) {
      expect(receipt.gateEvidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ treeOid: receipt.resultTreeOid, passed: true, evidence: expect.objectContaining({ gateKind: 'build' }) }),
      ]));
    }
    expect(receipts[0]!.receipt.opId === interruptedOpId).toBe(crashAt === 'afterGitCas');
    after.close();
  });

  it('blocks a prohibited serial manifest repair before build while preserving targeted lockfile updates', async () => {
    const label = 'guard-serial-manifest';
    const ws = await harness.setupWorkspace({
      label, policy: { prohibitedDependencies: ['banned_crate'], allowExternalDependencies: false },
    });
    const manifest = 'crates/core/Cargo.toml';
    let attempts = 0;
    const rejectedBuilds: string[] = [];
    const result = await ws.makeRuntime({
      resolver: async (req) => {
        attempts++;
        expect(req.prompt).toContain('Cargo.lock');
        if (attempts === 1) {
          await writeTargetFile(req.cwd, manifest, '[dependencies]\nbanned_crate = "1.0"\n');
        } else {
          expect(req.prompt).toContain('banned_crate');
        }
        await writeTargetFile(req.cwd, 'Cargo.lock', 'reconciled');
        return makeResolverOk('Updated lock');
      },
    }, async (req) => {
      if (req.command === 'mock-build' && req.cwd.includes('stage4-oracle-')) {
        const text = await readFile(join(req.cwd, manifest), 'utf8');
        if (text.includes('banned_crate')) rejectedBuilds.push(req.cwd);
        const lock = await readFile(join(req.cwd, 'Cargo.lock'), 'utf8').catch(() => '');
        if (!lock.includes('reconciled')) {
          const findings = [{
            id: 'lockfile-mismatch', severity: 'critical', category: 'build-lockfile',
            message: 'Cargo.lock needs updating', repairPaths: ['Cargo.lock'],
          }];
          return {
            exitCode: 1, stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}\n`,
            stderr: '', durationMs: 1, timedOut: false,
          };
        }
      }
      return undefined;
    }).run({ until: 'oracle' });
    expect(attempts).toBe(2);
    expect(rejectedBuilds).toEqual([]);
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${label}` });
    const entries = await repo.readTreeEntries(result.stage4!.oracleTree);
    expect(await repo.readBlob(entries.get('Cargo.lock')!.oid)).toBe('reconciled');
    expect(await repo.readBlob(entries.get(manifest)!.oid)).not.toContain('banned_crate');
  });

  it('stops Stage 5 at Tier 0 before building a rejected candidate', async () => {
    const ws = await harness.setupWorkspace({
      label: 'wp-prebuild', policy: { allowExternalDependencies: false },
    });
    const manifest = 'crates/core/Cargo.toml';
    let attempts = 0;
    const rejectedCommands: string[] = [];
    const result = await ws.makeRuntime({
      auditor: async (req) => makeStage5AuditResponse(req, isStage5AuditRequest(req) && req.unitId === 'core' && !attempts
        ? [{ id: 'manifest', category: 'build-profile', severity: 'major', filePath: manifest, message: 'Update feature' }]
        : [], [manifest, 'crates/core/src/lib.rs', 'crates/core/src/impl_core.rs', 'crates/app/src/lib.rs', 'crates/app/src/impl_app.rs']),
      resolver: async (req) => {
        attempts++;
        if (attempts === 2) expect(req.prompt).toContain('external-deps-guard');
        await writeTargetFile(req.cwd, manifest, attempts === 1
          ? '[dependencies]\nthird_party = "1.0"\n'
          : '[dependencies]\n# workspace only\n');
        return makeResolverOk('Updated features');
      },
    }, async (req) => {
      if (attempts === 1) rejectedCommands.push(req.command);
      return undefined;
    }).run({ until: 'verified' });
    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(attempts).toBe(2);
    expect(rejectedCommands).toEqual([]);
  });

  it('gives a new Stage 4 session a chance to recover from an identical-signature stall', async () => {
    const ws = await harness.setupWorkspace({ label: 'resume-signature-stall', maxConvergenceRounds: 7 });
    const file = 'crates/core/src/impl_core.rs';
    let edits = 0;
    const runtime = (recover: boolean) => ws.makeRuntime({
      resolver: async (req) => {
        await writeTargetFile(req.cwd, file, recover ? 'pub fn recovered() {}\n' : `// partial ${++edits}\n`);
        return makeResolverOk('Tried repair');
      },
    }, async (req) => {
      if (req.command === 'verify-oracle' && !(await readFile(join(req.cwd, file), 'utf8')).includes('recovered')) {
        return oracleFailure([oracleFinding('persistent-mismatch', file, 'same mismatch')]);
      }
      return undefined;
    });
    await expect(runtime(false).run({ until: 'oracle' })).rejects.toThrow('identical failure signature');
    const resumed = await runtime(true).resume({ until: 'oracle' });
    expect(resumed.stage4?.operatorOraclePassed).toBe(true);
  });

  it.each([
    { label: 'missing', stdout: '' },
    { label: 'invalid', stdout: 'AAMF_ORACLE_FINDINGS_V1 {\n' },
  ])('keeps oracle failures with a $label report in one serial repair despite path-like log lines', async ({ label, stdout }) => {
    const ws = await harness.setupWorkspace({
      label: `oracle-report-${label}`, units: SIMPLE_TWO_UNITS, stage4ParallelWidth: 2, concurrency: 2,
    });
    const u1Path = 'crates/u1/src/impl_u1.rs';
    const u2Path = 'crates/u2/src/impl_u2.rs';
    let repairs = 0;
    const result = await ws.makeRuntime({
      resolver: async (req) => {
        expect(req.prompt).not.toContain('Stage 4 Parallel Wave Assignment');
        repairs += 1;
        await writeTargetFile(req.cwd, u1Path, 'pub fn run_u1() -> i32 { /* FIXED */ 1 }\n');
        await writeTargetFile(req.cwd, u2Path, 'pub fn run_u2() -> i32 { /* FIXED */ 2 }\n');
        return makeResolverOk('Repaired both oracle failures');
      },
    }, async (req) => {
      if (req.command !== 'verify-oracle') return undefined;
      const fixed = await Promise.all([u1Path, u2Path].map(async (path) =>
        (await readFile(join(req.cwd, path), 'utf8')).includes('FIXED')));
      if (fixed.every(Boolean)) return undefined;
      return {
        exitCode: 1, stdout,
        stderr: [
          `[ORACLE FAIL] ${u1Path}:1: alpha mismatch 1`,
          `[ORACLE FAIL] ${u1Path}:2: alpha mismatch 2`,
          `[ORACLE FAIL] ${u2Path}:1: beta mismatch 1`,
          `[ORACLE FAIL] ${u2Path}:2: beta mismatch 2`,
        ].join('\n'),
        durationMs: 1, timedOut: false,
      };
    }).run({ until: 'oracle' });
    expect(result.stage4?.operatorOraclePassed).toBe(true);
    expect(repairs).toBe(1);
  });

  it('executes connected-component WPs concurrently in warm CoW worktrees with zero architect calls, discards failing WP after retries, and preserves targeted Cargo.lock repairs', async () => {
    const ws = await harness.setupWorkspace({
      label: 'parallel-cow-and-cargo-lock',
      units: SIMPLE_TWO_UNITS,
      concurrency: 3,
      maxConvergenceRounds: 4,
    });
    let architectCalls = 0;
    let wpU1Attempts = 0;
    let wpU2Attempts = 0;
    let wpLockRan = false;
    let sawLockfileRevertHistory = false;
    const workerCacheDirs = new Set<string>();

    const result = await ws
      .makeRuntime(
        {
          architect: async () => {
            architectCalls += 1;
            return {
              json: {
                status: 'completed',
                summary: '2-unit plan',
                outputFiles: [],
                units: [...SIMPLE_TWO_UNITS],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: { u1: ['crates/u1/src'], u2: ['crates/u2/src'] },
                risks: [],
              },
            };
          },
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
            const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8');
            const lock = await readFile(join(req.cwd, 'Cargo.lock'), 'utf-8').catch(() => '');
            const findings: GateFinding[] = [];
            if (!u1.includes('U1_OK')) {
              findings.push({
                id: 'parity:u1:fail',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u1/src/impl_u1.rs',
                repairPaths: ['crates/u1/src/impl_u1.rs'],
                message: 'u1 needs fix',
              });
            }
            if (!u2.includes('U2_OK')) {
              findings.push({
                id: 'parity:u2:untargeted',
                severity: 'major',
                category: 'parity',
                filePath: 'crates/u2/src/impl_u2.rs',
                repairPaths: ['crates/u2/src/impl_u2.rs'],
                message: 'u2 needs fix',
              });
            }
            if (!lock.includes('LOCK_REFRESHED')) {
              findings.push({
                id: 'lock:Cargo.lock:stale',
                severity: 'major',
                category: 'build',
                filePath: 'Cargo.lock',
                repairPaths: ['Cargo.lock'],
                message: 'Regenerate stale Cargo.lock',
              });
            }
            return makeStage5AuditResponse(req, findings);
          },
          resolver: async (req) => {
            if (req.env?.['CARGO_TARGET_DIR']) {
              workerCacheDirs.add(req.env['CARGO_TARGET_DIR']);
            }
            if (req.prompt.includes('auto-generated lockfile')) {
              sawLockfileRevertHistory = true;
            }
            // Round 1: 3 disjoint connected-component WPs (u1, Cargo.lock, u2) run concurrently!
            if (req.prompt.includes('`parity:u1:fail`') && wpU1Attempts < 3) {
              wpU1Attempts += 1;
              await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', `pub fn run_u1() -> i32 { /* BUILD_FAIL_${wpU1Attempts} */ 0 }\n`);
              return makeResolverOk('Attempted u1 edit');
            }
            if (req.prompt.includes('`parity:u2:untargeted`') && wpU2Attempts === 0) {
              wpU2Attempts += 1;
              await writeTargetFile(req.cwd, 'Cargo.lock', '# incidental lockfile edit\n');
              return makeResolverOk('Touched lockfile only');
            }
            if (req.prompt.includes('`lock:Cargo.lock:stale`')) {
              wpLockRan = true;
              await writeTargetFile(req.cwd, 'Cargo.lock', '# LOCK_REFRESHED\n');
              return makeResolverOk('Regenerated Cargo.lock', { resolvedFindingIds: ['lock:Cargo.lock:stale'], modifiedFiles: ['Cargo.lock'] });
            }
            if (req.prompt.includes('`parity:u1:fail`')) {
              await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* U1_OK */ 1 }\n');
              return makeResolverOk('Fixed u1 cleanly', { resolvedFindingIds: ['parity:u1:fail'], modifiedFiles: ['crates/u1/src/impl_u1.rs'] });
            }
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_OK */ 1 }\n');
            return makeResolverOk('Fixed u2 cleanly', { resolvedFindingIds: ['parity:u2:untargeted'], modifiedFiles: ['crates/u2/src/impl_u2.rs'] });
          },
        },
        async (req) => {
          if (req.command === 'mock-build') {
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
            if (u1.includes('BUILD_FAIL')) {
              return { exitCode: 1, stdout: '', stderr: 'compile error in impl_u1.rs\n', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      )
      .run();

    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    // Architect ran ONLY in Stage 1 (zero architect triage calls in Stages 4 & 5!)
    expect(architectCalls).toBe(1);
    expect(wpU1Attempts).toBe(3);
    expect(wpU2Attempts).toBe(1);
    expect(wpLockRan).toBe(true);
    expect(sawLockfileRevertHistory).toBe(true);
    expect(workerCacheDirs.size).toBeGreaterThanOrEqual(3);
  });

  it('reconciles BOTH a 3-way git merge-tree conflict and a post-merge semantic/verification conflict via the merge-resolution resolver agent, preserving both workers edits', async () => {
    // Part A: True 3-way git merge-tree conflict between two parallel CoW workers -> resolved by Merge-Resolution agent!
    const wsConflict = await harness.setupWorkspace({
      label: 'parallel-merge-conflict-resolve',
      units: SIMPLE_TWO_UNITS,
      concurrency: 2,
      maxConvergenceRounds: 4,
    });
    let conflictMergeResolveCalls = 0;

    const conflictRes = await wsConflict
      .makeRuntime({
        auditor: async (req) => {
          if (!isStage5AuditRequest(req)) return makePassingAudit();
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8');
          const shared = await readFile(join(req.cwd, 'shared_registry.txt'), 'utf-8').catch(() => '');
          const findings: GateFinding[] = [];
          if (!u1.includes('U1_DONE') || !shared.includes('U1_ENTRY')) {
            findings.push({
              id: 'parity:u1:reg',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/u1/src/impl_u1.rs',
              repairPaths: ['crates/u1/src/impl_u1.rs'],
              message: 'u1 missing registration',
            });
          }
          if (!u2.includes('U2_DONE') || !shared.includes('U2_ENTRY')) {
            findings.push({
              id: 'parity:u2:reg',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/u2/src/impl_u2.rs',
              repairPaths: ['crates/u2/src/impl_u2.rs'],
              message: 'u2 missing registration',
            });
          }
          return makeStage5AuditResponse(req, findings, ['shared_registry.txt', 'crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs']);
        },
        resolver: async (req) => {
          if (req.prompt.includes('Stage 5 Merge-Resolution Mode')) {
            conflictMergeResolveCalls += 1;
            expect(req.prompt).toContain('preserve ALL already-landed changes');
            expect(req.prompt).toContain('shared_registry.txt');
            expect(req.prompt).toContain('Verified Candidate Diff Patch');
            expect(req.prompt).toContain('Upstream Source Context');
            // Worktree holds already-landed worker 1 changes cleanly (zero conflict markers)
            const curShared = await readFile(join(req.cwd, 'shared_registry.txt'), 'utf-8');
            expect(curShared).toContain('U1_ENTRY');
            expect(curShared).not.toContain('<<<<<<<');
            if (conflictMergeResolveCalls === 1) {
              await writeTargetFile(req.cwd, 'shared_registry.txt', 'U2_ENTRY\n');
              return makeResolverOk('Dropped earlier registration');
            }
            // Reconcile BOTH workers' edits!
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_DONE */ 2 }\n');
            await writeTargetFile(req.cwd, 'shared_registry.txt', 'U1_ENTRY\nU2_ENTRY\n');
            return makeResolverOk('Reconciled u2 onto u1 preserving both registrations', {
              resolvedFindingIds: ['parity:u2:reg'],
              modifiedFiles: ['crates/u2/src/impl_u2.rs', 'shared_registry.txt'],
            });
          }
          if (req.prompt.includes('`parity:u1:reg`')) {
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* U1_DONE */ 1 }\n');
            await writeTargetFile(req.cwd, 'shared_registry.txt', 'U1_ENTRY\n');
            return makeResolverOk('Added u1 registration');
          }
          // Worker 2 modifies the exact same line 1 of shared_registry.txt -> guaranteed 3-way merge conflict!
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_DONE */ 2 }\n');
          await writeTargetFile(req.cwd, 'shared_registry.txt', 'U2_ENTRY\n');
          return makeResolverOk('Added u2 registration');
        },
      })
      .run();

    expect(conflictRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(conflictMergeResolveCalls).toBe(2);
    const conflictLedger = new RunLedger(join(wsConflict.stateDir, 'run.db'), { readOnly: true });
    expect(
      conflictLedger.listSpans({ stage: 5 }).some((s) => s.kind === 'stage5-merge-resolve' && s.status === 'ok'),
    ).toBe(true);
    conflictLedger.close();

    // Part B: Clean textual 3-way merge that fails post-merge verification (semantic conflict) -> reconciled by Merge-Resolution agent!
    const wsSemantic = await harness.setupWorkspace({
      label: 'parallel-semantic-conflict-resolve',
      units: SIMPLE_TWO_UNITS,
      concurrency: 2,
      maxConvergenceRounds: 4,
    });
    let semanticMergeResolveCalls = 0;

    const semanticRes = await wsSemantic
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
            const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8');
            const findings: GateFinding[] = [];
            if (!u1.includes('U1_V2')) {
              findings.push({
                id: 'parity:u1:api',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u1/src/impl_u1.rs',
                repairPaths: ['crates/u1/src/impl_u1.rs'],
                message: 'u1 needs V2 signature',
              });
            }
            if (!u2.includes('U2_UPDATED')) {
              findings.push({
                id: 'parity:u2:call',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u2/src/impl_u2.rs',
                repairPaths: ['crates/u2/src/impl_u2.rs'],
                message: 'u2 needs update',
              });
            }
            return makeStage5AuditResponse(req, findings);
          },
          resolver: async (req) => {
            if (req.prompt.includes('Stage 5 Merge-Resolution Mode')) {
              semanticMergeResolveCalls += 1;
              expect(req.prompt).toContain('Post-merge verification failed');
              expect(req.prompt).toContain('semantic mismatch: u2 still expects U1_V1');
              // Both disjoint files are already merged in worktree; adapt u2 to U1_V2 while keeping BOTH fixes!
              const u1Now = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
              expect(u1Now).toContain('U1_V2');
              await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_UPDATED USES_U1_V2 */ 2 }\n');
              return makeResolverOk('Adapted u2 to U1_V2 preserving both workers changes');
            }
            if (req.prompt.includes('`parity:u1:api`')) {
              await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* U1_V2 */ 1 }\n');
              return makeResolverOk('Updated u1 to V2');
            }
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_UPDATED USES_U1_V1 */ 2 }\n');
            return makeResolverOk('Updated u2 against V1');
          },
        },
        async (req) => {
          if (req.command === 'mock-build') {
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
            const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
            // Each worker builds cleanly on baseTree, but combining U1_V2 + USES_U1_V1 fails post-merge build!
            if (u1.includes('U1_V2') && u2.includes('USES_U1_V1')) {
              return { exitCode: 1, stdout: '', stderr: 'semantic mismatch: u2 still expects U1_V1\n', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      )
      .run();

    expect(semanticRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(semanticMergeResolveCalls).toBe(1);
  });

  it('enforces Tier 0 prohibited-dep guard, uses zero architect calls in Stage 4 oracle remediation, and supports sequential mid-batch resume', async () => {
    const ws = await harness.setupWorkspace({
      label: 'oracle-det-policy-resume',
      units: SIMPLE_TWO_UNITS,
      stage4ParallelWidth: 1,
      concurrency: 3,
      maxConvergenceRounds: 5,
      policy: { prohibitedDependencies: ['banned_crate'] },
    });

    let architectCalls = 0;
    let resolverAttempts = 0;
    let sawProhibitedDepRetry = false;
    const ac = new AbortController();
    const oracle = async (req: { command: string; cwd: string }) => {
      if (req.command !== 'verify-oracle') return undefined;
      const findings: GateFinding[] = [];
      for (const unit of ['u1', 'u2']) {
        const path = `crates/${unit}/src/impl_${unit}.rs`;
        const file = await readFile(join(req.cwd, path), 'utf8').catch(() => '');
        if (!file.includes(`${unit.toUpperCase()}_ORACLE_OK`)) findings.push(oracleFinding(unit, path, `${unit} mismatch`));
      }
      return findings.length > 0 ? oracleFailure(findings) : undefined;
    };

    await expect(
      ws
        .makeRuntime(
          {
            architect: async () => {
              architectCalls += 1;
              return {
                json: {
                  status: 'completed',
                  summary: '2-unit plan',
                  outputFiles: [],
                  units: [...SIMPLE_TWO_UNITS],
                  patterns: '# Patterns',
                  boundaryContracts: [],
                  ownershipSketch: { u1: ['crates/u1/src'], u2: ['crates/u2/src'] },
                  risks: [],
                },
              };
            },
            resolver: async (req) => {
              resolverAttempts += 1;
              if (resolverAttempts === 1) {
                await writeTargetFile(req.cwd, 'crates/u1/Cargo.toml', '[package]\nname = "u1"\n[dependencies]\nbanned_crate = "1.0"\n');
                await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* PARTIAL */ 1 }\n');
                return makeResolverOk('Added banned_crate');
              }
              if (resolverAttempts === 2) {
                expect(req.prompt).toContain('prohibited');
                sawProhibitedDepRetry = true;
                await writeTargetFile(req.cwd, 'crates/u1/Cargo.toml', '[package]\nname = "u1"\n[dependencies]\n');
                await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* U1_ORACLE_OK */ 42 }\n');
                return makeResolverOk('Removed banned_crate and fixed u1');
              }
              // Second connected-component WP (u2) aborts mid-batch to test durable resume!
              ac.abort();
              throw new Error('simulated crash mid Stage 4 batch');
            },
          },
          oracle,
        )
        .run({ until: 'oracle', signal: ac.signal }),
    ).rejects.toThrow();

    // Zero architect calls in Stage 4 (only Stage 1 called architect once)!
    expect(architectCalls).toBe(1);
    expect(sawProhibitedDepRetry).toBe(true);

    const ledgerCheck = new RunLedger(join(ws.stateDir, 'run.db'));
    const snap = ledgerCheck.getFlowSnapshot(STAGE4_FLOW_ID);
    const s4State = Stage4FlowStateSchema.parse(
      (snap?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE4_STATE_METADATA_KEY],
    );
    expect(s4State.activeBatch?.packages.some((p) => p.status === 'promoted')).toBe(true);
    expect(s4State.activeBatch?.packages.some((p) => p.status === 'pending')).toBe(true);
    const pendingIds = s4State.activeBatch!.packages.find((p) => p.status === 'pending')!.findingIds;
    expect(pendingIds.length).toBeGreaterThan(0);
    expect(pendingIds.every((id) => s4State.activeBatch!.findings.some((finding) => finding.id === id))).toBe(true);
    ledgerCheck.close();

    const resumed = await ws
      .makeRuntime(
        {
          resolver: async (req) => {
            for (const id of pendingIds) expect(req.prompt).toContain(id);
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_ORACLE_OK */ 42 }\n');
            return makeResolverOk('Fixed u2 on Stage 4 resume');
          },
        },
        oracle,
      )
      .resume({ until: 'oracle' });

    expect(resumed.stage4?.operatorOraclePassed).toBe(true);
    expect(resumed.stage5).toBeUndefined();
  });

  it.each(['unit', 'workspace'] as const)('records unavailable %s evidence without launching a repair agent', async (scope) => {
    const analyzer = 'fixture-source-policy-control';
    const ws = await harness.setupWorkspace({
      label: `unavailable-source-policy-${scope}`,
      policy: { sourcePolicyCommand: analyzer },
    });
    const resolver = vi.fn(async () => makeResolverOk('unexpected code repair'));
    const runtime = ws.makeRuntime({ resolver }, async (request) => {
      if (request.command !== analyzer) return undefined;
      const body = JSON.parse(request.stdin!) as SourcePolicyRequest;
      if (body.scope.kind !== scope) return replaySourcePolicy({ ...request, command: replaySourcePolicyCommand });
      return { exitCode: 0, stdout: 'No problems found', stderr: '', durationMs: 1, timedOut: false };
    });
    await expect(runtime.run({ until: scope === 'unit' ? 'unit:core' : 'oracle' }))
      .rejects.toThrow(scope === 'unit' ? 'blocked on deterministic gate failure' : 'Certification could not verify required evidence');
    expect(resolver).not.toHaveBeenCalled();
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger.listGateResults().filter((gate) => gate.gateName === 'source-policy' && !gate.passed))
        .toEqual([expect.objectContaining({ findings: [expect.objectContaining({ category: 'source-policy-unavailable' })] })]);
      expect(ledger.getSafePoint('oracle')).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it.each(['crates/core/src/impl_core.rs', 'Cargo.lock'])('does not certify a lease whose build modifies %s', async (path) => {
    const label = `verify-drift-${path === 'Cargo.lock' ? 'lock' : 'source'}`;
    const ws = await harness.setupWorkspace({ label });
    let mutated = false;
    let laterVerificationRan = false;
    const result = ws.makeRuntime({}, async (req) => {
      if (req.cwd.includes('stage4-oracle-')) {
        if (req.command === 'mock-build') {
          await writeTargetFile(req.cwd, path, '// modified during verification\n');
          mutated = true;
        } else if (mutated) {
          laterVerificationRan = true;
        }
      }
      return undefined;
    }).run({ until: 'oracle' });
    await expect(result).rejects.toThrow(`after gate 'oracle-build': ${path}`);
    expect(laterVerificationRan).toBe(false);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger.getSafePoint('oracle')).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it('allows excluded build outputs and keeps incidental resolver lockfile edits uncommitted', async () => {
    const label = 'verify-lease-mutations-ignored';
    const ws = await harness.setupWorkspace({
      label,
      units: SIMPLE_TWO_UNITS,
      concurrency: 2,
      maxConvergenceRounds: 3,
    });

    const result = await ws
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf8');
            const findings: GateFinding[] = u1.includes('VERIFIED_OK')
              ? []
              : [{
                  id: 'parity:u1:drift-safe',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  repairPaths: ['crates/u1/src/impl_u1.rs'],
                  message: 'Fix u1 logic',
                }];
            return makeStage5AuditResponse(req, findings);
          },
          resolver: async (req) => {
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* VERIFIED_OK */ 1 }\n');
            await writeTargetFile(req.cwd, 'Cargo.lock', '# incidental build refresh during resolver\n');
            return makeResolverOk('Fixed u1');
          },
        },
        async (req) => {
          if (req.command === 'mock-build') {
            await writeTargetFile(req.cwd, 'target/test-scratch.tmp', 'ephemeral\n');
          }
          return undefined;
        },
      )
      .run({ until: 'verified' });

    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${label}` });
    const entries = await repo.readTreeEntries(result.stage5!.verifiedTree);
    expect(entries.has('target/test-scratch.tmp')).toBe(false);
    const lockEntry = entries.get('Cargo.lock');
    if (lockEntry) {
      expect(await repo.readBlob(lockEntry.oid)).not.toContain('incidental');
    }
  });

  it('preserves lockfile fixes during both WP gate retries and post-merge resolution when verification explicitly reports a lockfile error', async () => {
    const label = 'retry-and-merge-lockfile-preserve';
    const ws = await harness.setupWorkspace({
      label,
      units: SIMPLE_TWO_UNITS,
      concurrency: 2,
      maxConvergenceRounds: 3,
    });
    let wpRetrySeen = false;
    let mergeResolveSeen = false;

    const result = await ws
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf8');
            const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf8');
            const findings: GateFinding[] = [];
            if (!u1.includes('U1_LOCK_FIX')) {
              findings.push({
                id: 'parity:u1:lock-retry',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u1/src/impl_u1.rs',
                repairPaths: ['crates/u1/src/impl_u1.rs'],
                message: 'Fix u1',
              });
            }
            if (!u2.includes('U2_MERGE_FIX')) {
              findings.push({
                id: 'parity:u2:merge-lock',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u2/src/impl_u2.rs',
                repairPaths: ['crates/u2/src/impl_u2.rs'],
                message: 'Fix u2',
              });
            }
            return makeStage5AuditResponse(req, findings);
          },
          resolver: async (req) => {
            if (req.prompt.includes('Stage 5 Merge-Resolution Mode')) {
              mergeResolveSeen = true;
              expect(req.prompt).toContain('Cargo.lock');
              await writeTargetFile(req.cwd, 'Cargo.lock', '# LOCK_MERGED\n');
              return makeResolverOk('Reconciled lockfile after merge');
            }
            if (req.prompt.includes('Work Package Gate Repair Retry')) {
              wpRetrySeen = true;
              expect(req.prompt).toContain('Cargo.lock');
              await writeTargetFile(req.cwd, 'Cargo.lock', '# LOCK_U1\n');
              return makeResolverOk('Updated Cargo.lock on retry');
            }
            if (req.prompt.includes('`parity:u1:lock-retry`')) {
              await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* U1_LOCK_FIX */ 1 }\n');
              return makeResolverOk('Fixed u1');
            }
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_MERGE_FIX */ 2 }\n');
            return makeResolverOk('Fixed u2');
          },
        },
        async (req) => {
          if (req.command === 'mock-build') {
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf8').catch(() => '');
            const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf8').catch(() => '');
            const lock = await readFile(join(req.cwd, 'Cargo.lock'), 'utf8').catch(() => '');
            const required = u2.includes('U2_MERGE_FIX') ? 'LOCK_MERGED' : 'LOCK_U1';
            if (u1.includes('U1_LOCK_FIX') && !lock.includes(required)) {
              const findings = [{ id: 'lock', severity: 'critical', category: 'lockfile', message: 'Cargo.lock needs updating', repairPaths: ['Cargo.lock'] }];
              return { exitCode: 1, stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}`, stderr: '', durationMs: 1, timedOut: false };
            }
          }
          return undefined;
        },
      )
      .run({ until: 'verified' });

    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(wpRetrySeen).toBe(true);
    expect(mergeResolveSeen).toBe(true);
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${label}` });
    const entries = await repo.readTreeEntries(result.stage5!.verifiedTree);
    expect(await repo.readBlob(entries.get('Cargo.lock')!.oid)).toContain('LOCK_MERGED');
  });

  it('defers Stage 5 oracle to a single uncontended end-of-wave run with post-wave repair, and discards the wave without individual fallback if retries exhaust', async () => {
    // Part A: Parallel wave runs oracle only once at wave end (never inside parallel workers) and repairs an oracle regression before promoting.
    const labelOk = 'stage5-wave-end-oracle-repair';
    const wsOk = await harness.setupWorkspace({
      label: labelOk,
      units: SIMPLE_TWO_UNITS,
      concurrency: 2,
      maxConvergenceRounds: 3,
    });
    const warmOracleCwds: string[] = [];
    let postWaveRepairCalls = 0;

    const okRes = await wsOk
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf8');
            const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf8');
            const findings: GateFinding[] = [];
            if (!u1.includes('U1_WAVE_OK')) {
              findings.push({
                id: 'parity:u1:wave',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u1/src/impl_u1.rs',
                repairPaths: ['crates/u1/src/impl_u1.rs'],
                message: 'Fix u1 wave defect',
              });
            }
            if (!u2.includes('U2_WAVE_OK')) {
              findings.push({
                id: 'parity:u2:wave',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u2/src/impl_u2.rs',
                repairPaths: ['crates/u2/src/impl_u2.rs'],
                message: 'Fix u2 wave defect',
              });
            }
            return makeStage5AuditResponse(req, findings);
          },
          resolver: async (req) => {
            if (req.prompt.includes('Post-Wave Verification & Oracle Repair')) {
              postWaveRepairCalls += 1;
              expect(req.prompt).toContain('combined wave oracle mismatch');
              await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_WAVE_OK ORACLE_FIXED */ 2 }\n');
              return makeResolverOk('Fixed post-wave oracle regression');
            }
            if (req.prompt.includes('`parity:u1:wave`')) {
              await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* U1_WAVE_OK */ 1 }\n');
              return makeResolverOk('Fixed u1');
            }
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_WAVE_OK */ 2 }\n');
            return makeResolverOk('Fixed u2');
          },
        },
        async (req) => {
          if (req.command === 'verify-oracle' && req.cwd.includes('stage5-')) {
            warmOracleCwds.push(req.cwd);
            const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf8').catch(() => '');
            const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf8').catch(() => '');
            if (u1.includes('U1_WAVE_OK') && u2.includes('U2_WAVE_OK') && !u2.includes('ORACLE_FIXED')) {
              return { exitCode: 1, stdout: '', stderr: 'combined wave oracle mismatch\n', durationMs: 1, timedOut: false };
            }
          }
          return undefined;
        },
      )
      .run({ until: 'verified' });

    expect(okRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(postWaveRepairCalls).toBe(1);
    // Oracle must NEVER have run in per-WP parallel worker leases (`stage5-wp-`), only in merge/cold leases.
    expect(warmOracleCwds.some((cwd) => cwd.includes('stage5-wp-'))).toBe(false);
    expect(warmOracleCwds.filter((cwd) => cwd.includes('stage5-batch-merge-'))).toHaveLength(2);

    // Part B: If post-wave repair exhausts retries, discard the entire wave without promoting any individual WP.
    const labelFail = 'stage5-wave-end-oracle-discard';
    const wsFail = await harness.setupWorkspace({
      label: labelFail,
      units: SIMPLE_TWO_UNITS,
      concurrency: 2,
      maxConvergenceRounds: 4,
    });
    let waveDiscardRepairCalls = 0;

    await expect(
      wsFail
        .makeRuntime(
          {
            auditor: async (req) => {
              if (!isStage5AuditRequest(req)) return makePassingAudit();
              const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf8');
              const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf8');
              // Integration must never contain either WP's unverified edits!
              expect(u1).not.toContain('U1_UNPROMOTED');
              expect(u2).not.toContain('U2_BROKEN_ORACLE');
              return makeStage5AuditResponse(req, [
                {
                  id: 'parity:u1:discard',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  repairPaths: ['crates/u1/src/impl_u1.rs'],
                  message: 'Fix u1',
                },
                {
                  id: 'parity:u2:discard',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/u2/src/impl_u2.rs',
                  repairPaths: ['crates/u2/src/impl_u2.rs'],
                  message: 'Fix u2',
                },
              ]);
            },
            resolver: async (req) => {
              if (req.prompt.includes('Post-Wave Verification & Oracle Repair')) {
                waveDiscardRepairCalls += 1;
                await writeTargetFile(
                  req.cwd,
                  'crates/u2/src/impl_u2.rs',
                  `pub fn run_u2() -> i32 { /* U2_BROKEN_ORACLE retry ${waveDiscardRepairCalls} */ 0 }\n`,
                );
                return makeResolverOk('Attempted post-wave repair');
              }
              if (req.prompt.includes('`parity:u1:discard`')) {
                await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { /* U1_UNPROMOTED */ 1 }\n');
                return makeResolverOk('Fixed u1');
              }
              await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', 'pub fn run_u2() -> i32 { /* U2_BROKEN_ORACLE */ 0 }\n');
              return makeResolverOk('Fixed u2');
            },
          },
          async (req) => {
            if (req.command === 'verify-oracle') {
              const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf8').catch(() => '');
              if (u2.includes('U2_BROKEN_ORACLE')) {
                return { exitCode: 1, stdout: '', stderr: 'unfixable wave oracle failure\n', durationMs: 1, timedOut: false };
              }
            }
            return undefined;
          },
        )
        .run({ until: 'verified' }),
    ).rejects.toThrow();

    expect(waveDiscardRepairCalls).toBeGreaterThanOrEqual(2);
    const repoFail = harness.fakeWs.createGitRepo({ targetRoot: wsFail.targetDir, stateDir: wsFail.stateDir, runId: `run-${labelFail}` });
    const tipCommit = await repoFail.getTipCommit();
    const tipTree = await repoFail.getCommitTree(tipCommit);
    const failEntries = await repoFail.readTreeEntries(tipTree);
    expect(await repoFail.readBlob(failEntries.get('crates/u1/src/impl_u1.rs')!.oid)).not.toContain('U1_UNPROMOTED');
    expect(await repoFail.readBlob(failEntries.get('crates/u2/src/impl_u2.rs')!.oid)).not.toContain('U2_BROKEN_ORACLE');
  });
});
