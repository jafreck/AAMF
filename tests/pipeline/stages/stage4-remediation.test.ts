import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import {
  RepairPromotionCoordinator, STAGE4_FLOW_ID, STAGE4_STATE_METADATA_KEY, STAGE5_STATE_METADATA_KEY,
  activeRemediationBatch, stage5ScopeFlowId,
} from '../../../src/pipeline/index.js';
import {
  Stage4FlowStateSchema, Stage5FlowStateSchema, type GateFinding, type SandboxExecRequest,
} from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import {
  createStage45Harness, isStage5ConfirmationRequest, makeResolverOk, makeStage5AuditResponse,
  SIMPLE_TWO_UNITS, writeTargetFile, type AgentHandlerContext,
} from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage4-remediation-tests');
afterAll(harness.cleanup);

const core = 'crates/core/src/impl_core.rs';
const app = 'crates/app/src/impl_app.rs';
const u1 = 'crates/u1/src/impl_u1.rs';
const u2 = 'crates/u2/src/impl_u2.rs';
const fixed = async (cwd: string, path: string) => (await readFile(join(cwd, path), 'utf8').catch(() => '')).includes('REPAIRED');

async function twoAuditFindings(req: AgentHandlerContext, extraFiles: readonly string[] = []) {
  const findings = (await Promise.all(([
    ['core', core],
    ['app', app],
  ] as const).map(async ([unit, path]): Promise<GateFinding | undefined> =>
    (req.unitId === unit || isStage5ConfirmationRequest(req)) && !(await fixed(req.cwd, path))
      ? { id: `parity-${unit}`, severity: 'major', category: 'parity', message: `${unit} audit symptom`, repairPaths: [path] }
      : undefined))).filter((finding) => finding !== undefined);
  return makeStage5AuditResponse(req, findings, [
    core, app, 'crates/core/src/lib.rs', 'crates/app/src/lib.rs', ...extraFiles,
  ]);
}

async function twoOracleFindings(req: SandboxExecRequest) {
  if (req.command !== 'verify-oracle') return undefined;
  const findings = (await Promise.all([u1, u2].map(async (path) =>
    await fixed(req.cwd, path) ? undefined : oracleFinding(`fix-${path}`, path, `Repair ${path}`))))
    .filter((finding) => finding !== undefined);
  return findings.length ? oracleFailure(findings) : undefined;
}

it('cannot promote unverified candidates or reuse gate evidence from another tree', async () => {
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
    await expect(coordinator.promote({ ...input, verification: { ...check, coverage: 'candidate', passed: false } }))
      .rejects.toThrow('verification did not pass on tree candidate');
    await expect(coordinator.promote({ ...input, verification: { ...check, coverage: 'candidate', results: [{ ...gate, treeOid: 'other' }] } }))
      .rejects.toThrow('verification did not pass on tree candidate');
    expect(promote).not.toHaveBeenCalled();
    await coordinator.promote({ ...input, verification: { ...check, coverage: 'manifest-only' } });
    expect(promote.mock.calls[0]?.[1]).not.toHaveProperty('gateEvidence');
    await coordinator.promote({ ...input, verification: { ...check, coverage: 'candidate' } });
    expect(promote.mock.calls[1]?.[1]).toHaveProperty('gateEvidence', [gate]);
  } finally { ledger.close(); }
});

it.each([1, 2])('recovers the exact Stage 5 batch receipt at concurrency %i without duplicate repair', async (concurrency) => {
  const label = `stage5-recover-${concurrency}`;
  const ws = await harness.setupWorkspace({ label, concurrency });
  await ws.makeRuntime().run({ until: 'oracle' });
  const calls: string[] = [];
  const resolver = async (req: AgentHandlerContext) => {
    const path = req.prompt.includes('core audit symptom') ? core : app;
    calls.push(path);
    await writeTargetFile(req.cwd, path, '// REPAIRED\n');
    return makeResolverOk('Fixed assigned findings', {
      unresolvedFindingIds: ['parity-app', 'parity-core'], notes: `Check latest ${path}`,
    });
  };
  const createGitRepo = harness.fakeWs.runtimeOptions.createGitRepo;
  let interrupted = false;
  const spy = vi.spyOn(harness.fakeWs.runtimeOptions, 'createGitRepo').mockImplementation((options) => {
    const repo = createGitRepo(options);
    const promote = repo.promote.bind(repo);
    repo.promote = async (ledger, request) => {
      const result = await promote(ledger, request);
      if (!interrupted && request.opId?.startsWith('remediation:stage5-batch-verified-r')) {
        interrupted = true;
        throw new Error('simulated crash after Stage 5 promotion');
      }
      return result;
    };
    return repo;
  });
  try {
    await expect(ws.makeRuntime({ auditor: twoAuditFindings, resolver }).resume({ until: 'verified' })).rejects.toThrow('simulated crash');
  } finally { spy.mockRestore(); }
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const row = ledger.getFlowSnapshot(stage5ScopeFlowId('verified'));
    const { activeBatch } = Stage5FlowStateSchema.parse((row?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_STATE_METADATA_KEY]);
    expect(activeBatch).not.toHaveProperty('packages');
    const repo = createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${label}` });
    const context = { gitRepo: repo, ledger, getGeneration: () => 0, getRunPlanHash: () => ledger.getRunMeta()!.planHash, logger: { info: () => undefined } };
    const head = ledger.getHead();
    const headTree = await repo.getCommitTree(head);
    const resume = (ctx = context, scope = 'verified', reference = activeBatch!, tree = headTree) =>
      activeRemediationBatch(ctx, 5, scope, reference, head, tree);
    expect(await resume(context, 'verified', activeBatch!, 'wrong-tree')).toBeUndefined();
    expect(await resume(context, 'verified', { batchId: 'foreign-batch' })).toBeUndefined();
    expect(await resume(context, 'final')).toBeUndefined();
    expect(await resume({ ...context, getGeneration: () => 1 })).toBeUndefined();
    expect(await resume({ ...context, getRunPlanHash: () => 'other' })).toBeUndefined();
    expect((await resume())?.packages.map(({ modifiedFiles }) => modifiedFiles)).toEqual([[app], [core]]);
    const { decisions } = ledger.getRemediationBatch(0, activeBatch!.batchId)!;
    expect(decisions).toMatchObject([app, core].map((path, i) => {
      const id = i === 0 ? 'parity-app' : 'parity-core';
      return {
        invocationId: expect.any(String), outcome: 'promoted', workPackageId: `wp-${i + 1}`,
        findings: [{ id }], feedback: { findingIds: [id], summary: `Fixed assigned findings — Check latest ${path}` },
      };
    }));
    expect(ledger.getReceipt(head)?.gateEvidence.filter(({ evidence }) => evidence?.['gateKind'] === 'oracle')).toEqual([
      expect.objectContaining({ treeOid: headTree, passed: true }),
    ]);
  } finally { ledger.close(); }
  const confirmations: string[] = [];
  const auditor = async (req: AgentHandlerContext) => {
    if (isStage5ConfirmationRequest(req)) confirmations.push(req.prompt);
    return twoAuditFindings(req);
  };
  expect((await ws.makeRuntime({ auditor, resolver }).resume({ until: 'verified' })).stage5?.assuranceLevel).toBe('differentially-verified');
  for (const path of [app, core]) expect(confirmations.join('\n')).toContain(`Check latest ${path}`);
  expect(calls.sort()).toEqual([app, core]);
});

it.each(['beforeCommit', 'afterProjection'] as const)('resumes Stage 4 interruption at %s with ordered package receipts', async (phase) => {
  const ws = await harness.setupWorkspace({ label: `stage4-${phase.toLowerCase()}`, units: SIMPLE_TWO_UNITS, stage4ParallelWidth: 2 });
  const calls: string[] = [];
  const resolver = async (req: AgentHandlerContext) => {
    const path = req.prompt.includes(u1) ? u1 : u2;
    calls.push(path);
    await writeTargetFile(req.cwd, path, '// REPAIRED\n');
    return makeResolverOk('Applied repair');
  };
  const createGitRepo = harness.fakeWs.runtimeOptions.createGitRepo;
  let interruptedOpId: string | undefined;
  const spy = vi.spyOn(harness.fakeWs.runtimeOptions, 'createGitRepo').mockImplementation((options) => {
    const repo = createGitRepo(options);
    repo.setFaultInjector({
      [phase]: ({ opId }: { opId: string }) => {
        if (!interruptedOpId && opId.startsWith('remediation:stage4-batch-oracle')) {
          interruptedOpId = opId;
          throw new Error('simulated Stage 4 crash');
        }
      },
    });
    return repo;
  });
  try {
    await expect(ws.makeRuntime({ resolver }, twoOracleFindings).run({ until: 'oracle' })).rejects.toThrow('simulated Stage 4 crash');
  } finally { spy.mockRestore(); }
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const snapshot = ledger.getFlowSnapshot(STAGE4_FLOW_ID);
    const checkpoint = Stage4FlowStateSchema.parse((snapshot?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE4_STATE_METADATA_KEY]);
    const { batch, decisions } = ledger.getRemediationBatch(0, checkpoint.activeBatch!.batchId)!;
    expect(batch.packages.map(({ status }) => status)).toEqual([phase === 'beforeCommit' ? 'pending' : 'promoted', 'pending']);
    expect(ledger.getHead() === batch.preBatchCommit).toBe(phase === 'beforeCommit');
    expect(ledger.getHead()).toBe(batch.lastPromotedCommit);
    expect(decisions).toMatchObject(phase === 'beforeCommit' ? [] : [{
      outcome: 'promoted', summary: 'Applied repair', modifiedFiles: [u1], workPackageId: 'wp-1',
    }]);
  } finally { ledger.close(); }
  expect((await ws.makeRuntime({ resolver }, twoOracleFindings).resume({ until: 'oracle' })).stage4?.operatorOraclePassed).toBe(true);
  const after = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const repairs = after.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair');
    expect(repairs.map(({ receipt }) => receipt.authoredDelta.modified)).toEqual([[u1], [u2]]);
    expect(repairs[0]?.receipt.opId === interruptedOpId).toBe(phase === 'afterProjection');
    expect(calls.filter((path) => path === u1)).toHaveLength(phase === 'afterProjection' ? 1 : 2);
  } finally { after.close(); }
});

it('places Stage 5 host failures in the next partition and never publishes the failing candidate', async () => {
  const ws = await harness.setupWorkspace({ label: 'stage5-host-repartition' });
  await ws.makeRuntime().run({ until: 'oracle' });
  const wiring = 'shared/wiring.rs';
  const seen: string[] = [];
  let failedChecks = 0;
  const result = await ws.makeRuntime({
    auditor: async (req) => twoAuditFindings(req, [wiring]),
    resolver: async (req) => {
      const assigned = [
        ...(req.prompt.includes('core audit symptom') ? [core] : []),
        ...(req.prompt.includes('app audit symptom') ? [app] : []),
        ...(req.prompt.includes('missing shared wiring') ? [wiring] : []),
      ];
      expect(assigned).toHaveLength(1);
      const path = assigned[0]!;
      seen.push(path);
      expect(await fixed(req.cwd, core)).toBe(false);
      expect(await fixed(req.cwd, app)).toBe(false);
      await writeTargetFile(req.cwd, path, '// REPAIRED\n');
      return makeResolverOk('Fixed assigned paths');
    },
  }, async (req) => {
    if (req.command !== 'verify-oracle' || !(await fixed(req.cwd, core)) || !(await fixed(req.cwd, app)) || await fixed(req.cwd, wiring)) return undefined;
    failedChecks++;
    return oracleFailure([oracleFinding('shared-wiring', wiring, 'missing shared wiring')]);
  }).resume({ until: 'verified' });
  expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
  expect(failedChecks).toBe(1);
  expect([...seen].sort()).toEqual([app, app, core, core, wiring]);
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const repairs = ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair');
    expect(repairs).toHaveLength(1);
    expect(repairs[0]?.receipt.authoredDelta.added).toEqual([wiring]);
    expect(repairs[0]?.receipt.authoredDelta.modified.sort()).toEqual([app, core]);
  } finally { ledger.close(); }
});

it('rejects a manifest-coupled lockfile outside the write footprint until it is explicitly requested', async () => {
  const ws = await harness.setupWorkspace({ label: 'manifest-lock-scope' });
  const manifest = 'Cargo.toml';
  const lock = 'Cargo.lock';
  let calls = 0;
  const result = await ws.makeRuntime({
    resolver: async (req) => {
      calls++;
      const baseline = await readFile(join(req.cwd, manifest), 'utf8');
      expect(baseline).not.toContain('REPAIRED');
      await writeTargetFile(req.cwd, manifest, `${baseline}\n# REPAIRED\n`);
      await writeTargetFile(req.cwd, lock, '# bundled lockfile\n');
      return { json: {
        status: 'completed', summary: 'Repair manifest and its lockfile',
        ...(calls === 1 ? { blockedFindings: [{ findingId: 'oracle-verify:verify:manifest', reason: 'ownership', requiredPaths: [lock] }] } : {}),
      } };
    },
  }, async (req) => req.command === 'verify-oracle' && !(await fixed(req.cwd, manifest))
    ? oracleFailure([oracleFinding('manifest', manifest, 'Repair root manifest')]) : undefined).run({ until: 'oracle' });
  expect(result.stage4?.operatorOraclePassed).toBe(true);
  expect(calls).toBe(2);
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const repairs = ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair');
    expect(repairs).toHaveLength(1);
    expect(repairs[0]?.receipt.authoredDelta).toMatchObject({ added: [lock], modified: [manifest] });
  } finally { ledger.close(); }
});

it('runs Stage 5 manifest policy before build and feeds the rejection back as a finding', async () => {
  const ws = await harness.setupWorkspace({ label: 'repair-tier-zero', policy: { allowExternalDependencies: false } });
  await ws.makeRuntime().run({ until: 'oracle' });
  const manifest = 'crates/core/Cargo.toml';
  let calls = 0;
  const rejectedCommands: string[] = [];
  const result = await ws.makeRuntime({
    auditor: async (req) => makeStage5AuditResponse(req, req.unitId === 'core' && calls === 0
      ? [{ id: 'manifest', category: 'build-profile', severity: 'major', repairPaths: [manifest], message: 'Update feature' }] : [],
      [manifest, core, app, 'crates/core/src/lib.rs', 'crates/app/src/lib.rs']),
    resolver: async (req) => {
      calls++;
      if (calls === 2) expect(req.prompt).toContain('external-deps-guard');
      await writeTargetFile(req.cwd, manifest, calls === 1
        ? '[dependencies]\nthird_party = "1.0"\n'
        : '[dependencies]\n# workspace only\n');
      return makeResolverOk('Updated features');
    },
  }, async (req) => {
    if (calls === 1) rejectedCommands.push(req.command);
    return undefined;
  }).resume({ until: 'verified' });
  expect(calls).toBe(2);
  expect(rejectedCommands).toEqual([]);
  expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
});

it.each([core, 'Cargo.lock'])('aborts host verification when a build changes %s', async (path) => {
  const ws = await harness.setupWorkspace({ label: path === core ? 'verify-drift-source' : 'verify-drift-lock' });
  const commands: string[] = [];
  const resolver = vi.fn(async () => makeResolverOk('Unexpected repair'));
  const run = ws.makeRuntime({ resolver }, async (req) => {
    if (!req.cwd.includes('stage4-oracle-')) return undefined;
    commands.push(req.command);
    if (req.command === 'mock-build') await writeTargetFile(req.cwd, path, '// Changed by verification\n');
    return undefined;
  }).run({ until: 'oracle' });
  await expect(run).rejects.toThrow(`after gate 'oracle-build': ${path}`);
  expect(commands).toEqual(['mock-build']);
  expect(resolver).not.toHaveBeenCalled();
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try { expect(ledger.getSafePoint('oracle')).toBeUndefined(); }
  finally { ledger.close(); }
});

it('keeps a repair pending when host verification is cancelled', async () => {
  const ws = await harness.setupWorkspace({ label: 'cancel-repair-verification' });
  const controller = new AbortController();
  let candidateBuilds = 0;
  const resolver = vi.fn(async (req: AgentHandlerContext) => {
    await writeTargetFile(req.cwd, core, '// REPAIRED\n');
    return makeResolverOk('Repaired core');
  });
  const run = ws.makeRuntime({ resolver }, async (req) => {
    if (req.command === 'verify-oracle' && !(await fixed(req.cwd, core))) {
      return oracleFailure([oracleFinding('cancelled-candidate', core, 'Repair core')]);
    }
    if (req.command === 'mock-build' && await fixed(req.cwd, core)) {
      candidateBuilds++;
      controller.abort();
      return { exitCode: 130, stdout: '', stderr: 'cancelled', durationMs: 1, timedOut: false, cancelled: true };
    }
    return undefined;
  }).run({ until: 'oracle', signal: controller.signal });
  await expect(run).rejects.toThrow(/cancelled/i);
  expect(candidateBuilds).toBe(1);
  expect(resolver).toHaveBeenCalledTimes(1);
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const snapshot = ledger.getFlowSnapshot(STAGE4_FLOW_ID);
    const state = Stage4FlowStateSchema.parse((snapshot?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE4_STATE_METADATA_KEY]);
    const { batch, decisions } = ledger.getRemediationBatch(0, state.activeBatch!.batchId)!;
    expect(batch.packages.map(({ status, failureReason }) => [status, failureReason])).toEqual([['pending', undefined]]);
    expect(decisions).toEqual([]);
    expect(state.lastBatchId).toBeUndefined();
    expect(ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair')).toEqual([]);
  } finally { ledger.close(); }
});

it.each(['mock-build', 'verify-oracle'])('includes bounded, exact diagnostics for an opaque %s failure', async (command) => {
  const ws = await harness.setupWorkspace({ label: `opaque-${command}` });
  const tail = '  expected input X\n  found input Z';
  const noise = 'unrelated passing gate output';
  const resolver = vi.fn(async (req: AgentHandlerContext) => {
    expect(req.prompt).toContain(`gate: ${command === 'mock-build' ? 'oracle-build' : 'oracle-verify / verify'}`);
    expect(req.prompt).toContain(`Effective command: \`${command}\``);
    expect(req.prompt).toContain('command output truncated');
    expect(req.prompt).toContain('expected input X\n          found input Z');
    expect(req.prompt).not.toContain('x'.repeat(2_400));
    expect(req.prompt).not.toContain(noise);
    expect(req.prompt).toContain('Write scope: workspace-wide');
    await writeTargetFile(req.cwd, core, '// REPAIRED\n');
    return makeResolverOk('Fixed opaque failure');
  });
  const result = await ws.makeRuntime({ resolver }, async (req) => {
    if (!req.cwd.includes('stage4-oracle-')) return undefined;
    if (req.command === command && !(await fixed(req.cwd, core))) {
      return { exitCode: 9, stdout: '', stderr: `prefix\n${'x'.repeat(4_000)}\n${tail}\n`, durationMs: 1, timedOut: false };
    }
    if (req.command === 'mock-lint') return { exitCode: 0, stdout: noise, stderr: '', durationMs: 1, timedOut: false };
    return undefined;
  }).run({ until: 'oracle' });
  expect(result.stage4?.operatorOraclePassed).toBe(true);
  expect(resolver).toHaveBeenCalledTimes(1);
});
