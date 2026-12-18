import { projectRunState } from '../../../src/observability/run-state-projector.js';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { afterEach, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { RecoveryValidationError } from '../../../src/pipeline/runtime/recovery.js';
import { STAGE_NODE_IDS } from '../../../src/pipeline/stages/ids.js';
import { parseMigrationSpec, type FrozenPlan } from '../../../src/spec/index.js';
import { migrationPolicy } from '../../../src/policy/index.js';
import type { SourceIndexResult } from '../../../src/analysis/index.js';
import { GitWorkspaceRepo, RunLedger, RunLockSet } from '../../../src/workspace/index.js';

const dirs: string[] = [];
const exec = promisify(execFile);
let sequence = 0;
async function harness() {
  const root = join(process.cwd(), '.audit-state-tests', `runtime-${process.pid}-${sequence++}`);
  dirs.push(root);
  const source = join(root, 'source');
  const target = join(root, 'target');
  const state = join(root, 'state');
  await mkdir(source, { recursive: true });
  await mkdir(target, { recursive: true });
  const spec = parseMigrationSpec({ projectName: 'state-recovery', source: { path: source, language: 'c' },
    target: { outputPath: target, language: 'rust' }, pipeline: { stateDir: state, confinement: { enabled: false } }, agents: { runtime: 'replay' } });
  return { root, source, target, state, spec };
}

afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe('runtime state recovery', () => {
  it('releases locks and closes SQLite when resource initialization fails', async () => {
    const h = await harness();
    const runtime = new AamfRuntime(h.spec, { runId: 'startup', enableTargetIndex: false,
      createWorktreePool: () => { throw new Error('worktree startup failed'); } });
    await expect(runtime.run()).rejects.toThrow('worktree startup failed');
    const locks = await RunLockSet.acquire({ stateDir: h.state, targetPath: h.target, projectName: 'state-recovery', runId: 'startup' });
    await locks.release();
    const ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.getRunMeta()).toBeUndefined();
    ledger.close();
  });

  it('resumes real Git legacy dotted run and unit refs without orphaning them', async () => {
    const h = await harness();
    const runId = 'sample.run';
    const unitId = 'unit.core';
    const git = async (args: string[], input?: string) => {
      const child = exec('git', ['-C', h.target, ...args], { encoding: 'utf8', env: {
        ...process.env, GIT_AUTHOR_NAME: 'Legacy', GIT_AUTHOR_EMAIL: 'legacy@example.com',
        GIT_COMMITTER_NAME: 'Legacy', GIT_COMMITTER_EMAIL: 'legacy@example.com',
      } });
      if (input !== undefined) child.child.stdin?.end(input);
      return (await child).stdout.trim();
    };
    await git(['init', '--quiet']);
    const tree = await git(['mktree'], '');
    const receipt = { version: 1, opId: `init-${runId}`, runId, generation: 0, planHash: 'legacy-plan', kind: 'stage',
      expectedParentCommit: '0'.repeat(40), resultTreeOid: tree, prerequisiteReceipts: [], authoredDelta: { added: [], modified: [], deleted: [] },
      wiringPaths: [], gateEvidence: [], timestamp: '2026-01-01T00:00:00.000Z' };
    const commit = await git(['commit-tree', tree], `aamf: init integration\n\n---AAMF-RECEIPT-BEGIN---\n${JSON.stringify(receipt)}\n---AAMF-RECEIPT-END---\n`);
    const integration = `refs/aamf/runs/${runId}/integration`;
    const unitRef = `refs/aamf/runs/${runId}/units/${unitId}`;
    const certRef = `refs/aamf/runs/${runId}/certs/${unitId}`;
    const versionRef = `refs/aamf/runs/${runId}/unit-versions/${unitId}/v1`;
    for (const ref of [integration, unitRef, certRef, versionRef]) await git(['update-ref', ref, commit]);
    const ledger = new RunLedger(join(h.state, 'run.db'));
    ledger.initRun({ runId, planHash: 'legacy-plan', activeCommit: commit });
    ledger.recordUnitCertificate(0, { unitId, generation: 0, planHash: 'legacy-plan', treeOid: tree, commitOid: commit,
      status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {}, checks: [], certifiedAt: receipt.timestamp });
    ledger.close();

    const runtime = new AamfRuntime(h.spec, { runId, enableTargetIndex: false, recipe: {
      id: 'legacy-resume', description: 'legacy resume', buildFlow: () => defineFlow<PipelineContext>('legacy-resume', [
        step<PipelineContext>({ id: 'noop', run: async () => undefined }),
      ]),
    } });
    const resumed = await runtime.resume();
    expect(resumed.runId).toBe(runId);
    for (const ref of [integration, unitRef, certRef, versionRef]) expect(await git(['rev-parse', '--verify', ref])).toBe(commit);
    const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
    expect(repo.integrationRef).toBe(integration);
    expect(repo.unitRef(unitId)).toBe(unitRef);
    expect(repo.unitCertRef(unitId)).toBe(certRef);
    expect(repo.unitVersionRef(unitId, 1)).toBe(versionRef);
    expect(repo.unitWipRef(unitId, 0)).toContain(`refs/aamf/runs/${runId}/gen-0/unit-wip/`);
    expect(await repo.getTipCommit()).toBe(commit);
    expect(await repo.getUnitTip(unitId)).toBe(commit);
    expect((await repo.readReceipt(commit)).runId).toBe(runId);
  });

  it('restores completed stage outputs and cache key from durable checkpoints', async () => {
    const h = await harness();
    let invocations = 0;
    const observed: string[] = [];
    const sourceIndexService = { index: async () => ({
      dbPath: '', fingerprint: 'fake', summary: {} as SourceIndexResult['summary'],
      graph: { branch: 'main', rootDir: h.source, files: [], symbols: [], callEdges: [], typeRefs: [], relationships: [],
        fileByPath: new Map(), pathByFileId: new Map(), symbolsByFile: new Map(), symbolById: new Map(),
        symbolMetricsById: new Map(), fileCallAdjacency: new Map(), fileSccs: [] },
      fileSccs: [], obligations: [], moduleDocsDir: '', mcpUrl: '', close: async () => undefined,
    }) };
    const runtime = new AamfRuntime(h.spec, { runId: 'outputs', enableTargetIndex: false, sourceIndexService, recipe: {
      id: 'state-outputs', description: 'output recovery', buildFlow: (ctx) => {
        if (ctx.cacheKey) observed.push(ctx.cacheKey);
        return defineFlow<PipelineContext>('state-outputs', [step<PipelineContext>({ id: STAGE_NODE_IDS.stage2, run: async ({ context }) => {
          invocations++;
          const output = { safePointCommit: 'one', safePointTree: 'two', plan: { planHash: 'plan', units: [], tasks: [], effectiveParallelWidth: 1,
            serializationRatio: 1, createdAt: new Date().toISOString() }, cacheKey: 'persisted-cache', cacheSeedPromoted: true };
          context.ledger.bindFrozenPlan(context.getGeneration(), output.plan, 'fake');
          context.stage2 = output;
          return output;
        } })]);
      },
    } });
    const first = await runtime.run();
    expect(first.stage2?.cacheKey).toBe('persisted-cache');
    const ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.getStageOutputs('state-outputs', 0)[STAGE_NODE_IDS.stage2]).toMatchObject({ cacheKey: 'persisted-cache' });
    ledger.close();
    const resumed = await runtime.resume();
    expect(resumed.stage2?.cacheKey).toBe('persisted-cache');
    expect(invocations).toBe(1);
    expect(observed).toContain('persisted-cache');
  });

  it('cleans invalidated obligations after fencing and on explicit retry, but keeps fresh evidence on ordinary resume', async () => {
    const h = await harness();
    const runtime = new AamfRuntime(h.spec, {
      runId: 'retry-cleanup', enableTargetIndex: false,
      sourceIndexService: { index: async () => ({
        dbPath: '', fingerprint: 'fake', summary: {} as SourceIndexResult['summary'],
        graph: { branch: 'main', rootDir: h.source, files: [], symbols: [], callEdges: [], typeRefs: [], relationships: [],
          fileByPath: new Map(), pathByFileId: new Map(), symbolsByFile: new Map(), symbolById: new Map(),
          symbolMetricsById: new Map(), fileCallAdjacency: new Map(), fileSccs: [] },
        fileSccs: [], obligations: [], moduleDocsDir: '', mcpUrl: '', close: async () => undefined,
      }) },
      migrationPolicy: { ...migrationPolicy, retry: { ...migrationPolicy.retry, invalidation: () => ({
        tasks: new Set<string>(), units: new Set<string>(), paths: new Set<string>(), firstBadIndex: -1, touches: () => false,
      }) } },
      recipe: { id: 'retry-cleanup', description: 'empty plan', buildFlow: () => defineFlow<PipelineContext>('retry-cleanup', [
        step<PipelineContext>({ id: 'noop', run: async () => undefined }),
      ]) },
    });
    await runtime.run();
    let ledger = new RunLedger(join(h.state, 'run.db'));
    ledger.startSession({ sessionId: 'fixture-recovery', generation: 0, command: 'retry', hostname: 'test', pid: process.pid });
    ledger.bindFrozenPlan(0, {
      planHash: 'plan', units: [], tasks: [], effectiveParallelWidth: 1, serializationRatio: 1, createdAt: new Date().toISOString(),
    }, 'fake');
    const tip = ledger.getRunMeta()!.activeCommit;
    const tree = await new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'retry-cleanup' }).getCommitTree(tip);
    ledger.upsertObligation(0, { id: 'audit-debt:u:first', kind: 'audit-debt', subject: 'debt', unitId: 'u', status: 'open' });
    ledger.upsertObligation(0, { id: 'source:u', kind: 'source-file', subject: 'source.c', unitId: 'u', status: 'discharged', evidenceTreeOid: tip });
    const recovery = ledger.beginRecovery({ id: 'retry:target:0', kind: 'retry', target: 'target', reason: 'retry',
      oldTip: tip, oldGeneration: 0, targetCommit: tip, treeOid: tree, preservedUnitCerts: [], preservedTasks: [], invalidatedUnits: ['u'] });
    ledger.fenceRecovery(recovery.id);
    ledger.close();

    await runtime.resume();
    ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.listObligations().find((ob) => ob.id === 'audit-debt:u:first')).toBeUndefined();
    expect(ledger.listObligations().find((ob) => ob.id === 'source:u')?.status).toBe('open');
    expect(ledger.getRecovery()?.retryObligationsCleaned).toBe(true);
    ledger.startSession({ sessionId: 'fixture-evidence', generation: 1, command: 'retry', hostname: 'test', pid: process.pid });
    ledger.upsertObligation(1, { id: 'source:u', kind: 'source-file', subject: 'source.c', unitId: 'u', status: 'discharged', evidenceTreeOid: tree });
    ledger.upsertObligation(1, { id: 'audit-debt:u:again', kind: 'audit-debt', subject: 'debt', unitId: 'u', status: 'open' });
    ledger.endSession('fixture-evidence', { status: 'completed' });
    ledger.close();

    await runtime.resume();
    ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.listObligations().find((ob) => ob.id === 'source:u')).toMatchObject({ status: 'discharged', evidenceTreeOid: tree });
    expect(ledger.listObligations().find((ob) => ob.id === 'audit-debt:u:again')).toBeDefined();
    ledger.close();

    expect((await runtime.retry('target')).status).toBe('completed');
    ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.listObligations().find((ob) => ob.id === 'audit-debt:u:again')).toBeUndefined();
    ledger.close();
  });

  it('derives plan summary, unit prefixes, and WIP tasks from the ledger plan binding', async () => {
    const h = await harness();
    const runId = 'durable-stage2-only';
    const planHash = 'durable-plan-hash-001';
    const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
    const init = await repo.initIntegration({ planHash });

    const plan: FrozenPlan = {
      planHash,
      units: [
        { id: 'core', name: 'Core Engine', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      ],
      tasks: [
        {
          id: 'task-core-1',
          unitId: 'core',
          name: 'Migrate core.c',
          description: 'Port core logic',
          sourceFiles: ['src/core.c'],
          symbolNames: ['core_init'],
          ownedPaths: ['crates/core/src/lib.rs'],
          dependsOn: [],
          difficulty: 'low',
          estimatedLines: 20,
          acceptanceCriteria: ['builds cleanly'],
        },
      ],
      effectiveParallelWidth: 1,
      serializationRatio: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    const ledger = new RunLedger(join(h.state, 'run.db'));
    ledger.initRun({ runId, planHash, activeCommit: init.commitOid });
    ledger.bindFrozenPlan(0, plan, 'fake-fp');

    const stage1Output = {
      safePointCommit: init.commitOid,
      safePointTree: init.treeOid,
      proposal: {
        units: [{ id: 'core', name: 'Core Engine', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
      },
      patternsMd: '# Patterns\nUse idiomatic Result error handling.',
      charterMd: '# Charter\nPreserve C error codes exactly.',
      repairRounds: 0,
      unitCount: 1,
    };
    const stage2Output = {
      safePointCommit: init.commitOid,
      safePointTree: init.treeOid,
      plan,
      cacheKey: 'durable-cache-key',
      cacheSeedPromoted: true,
    };
    const flowId = 'durable-only-flow';
    const now = new Date().toISOString();
    ledger.saveFlowSnapshot(0, flowId, {
      flowId,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      completedExecutionIds: [`${flowId}/${STAGE_NODE_IDS.stage1}`, `${flowId}/${STAGE_NODE_IDS.stage2}`],
      outputs: {
        [STAGE_NODE_IDS.stage1]: stage1Output,
        [STAGE_NODE_IDS.stage2]: stage2Output,
      },
      executionOutputs: {
        [`${flowId}/${STAGE_NODE_IDS.stage1}`]: stage1Output,
        [`${flowId}/${STAGE_NODE_IDS.stage2}`]: stage2Output,
      },
    });
    ledger.close();

    // Persist a valid unit WIP ref completing task-core-1 WITHOUT any plan/frozen-plan.json on disk.
    const wipDir = join(h.root, 'wip-dir');
    await mkdir(wipDir, { recursive: true });
    await writeFile(join(wipDir, 'lib.rs'), 'pub fn core_init() {}\n');
    const wipTree = await repo.writeTreeFromDir(wipDir);
    await repo.saveUnitWip({
      treeOid: wipTree,
      expectedOldCommit: '',
      state: {
        version: 1,
        runId,
        generation: 0,
        planHash,
        unitId: 'core',
        mode: 'stateful-unit-branch',
        forkCommit: init.commitOid,
        forkTreeOid: init.treeOid,
        completedTaskIds: ['task-core-1'],
        spineDone: true,
        integrateDone: false,
        wiringDeltas: [],
        dischargedObligationIds: [],
        updatedAt: now,
      },
    });

    const sourceIndexService = {
      index: async () => ({
        dbPath: '',
        fingerprint: 'fake-fp',
        summary: {} as SourceIndexResult['summary'],
        graph: {
          branch: 'main',
          rootDir: h.source,
          files: [],
          symbols: [],
          callEdges: [],
          typeRefs: [],
          relationships: [],
          fileByPath: new Map(),
          pathByFileId: new Map(),
          symbolsByFile: new Map(),
          symbolById: new Map(),
          symbolMetricsById: new Map(),
          fileCallAdjacency: new Map(),
          fileSccs: [],
        },
        fileSccs: [],
        obligations: [],
        moduleDocsDir: '',
        mcpUrl: '',
        close: async () => undefined,
      }),
    };

    let observedPlanHash: string | undefined;
    let observedLayer2 = '';
    let observedProgressUnits = 0;
    let observedCompletedTasks = 0;

    const runtime = new AamfRuntime(h.spec, {
      runId,
      enableTargetIndex: false,
      sourceIndexService,
      recipe: {
        id: flowId,
        description: 'verify durable-only derived projections',
        buildFlow: () =>
          defineFlow<PipelineContext>(flowId, [
            step<PipelineContext>({
              id: 'inspect',
              run: async ({ context }) => {
                observedPlanHash = context.frozenPlan?.planHash;
                observedLayer2 = (await context.promptAssembler.assemble({
                  role: 'implementer',
                  unitId: 'core',
                })).unitPrefix;
                const snap = (await projectRunState(context.stateDir))!;
                observedProgressUnits = snap.units.length;
                observedCompletedTasks = snap.tasksCompleted;
              },
            }),
          ]),
      },
    });

    await runtime.resume();

    // Verify all Phase 4 derived projections ran after Phase 3 reconciled durable stage_outputs!
    expect(observedPlanHash).toBe(planHash);
    expect(observedProgressUnits).toBe(1);
    expect(observedCompletedTasks).toBe(1);
    expect(observedLayer2).toContain('Core Engine');
    expect(observedLayer2).toContain('Preserve C error codes exactly.');
    expect(observedLayer2).toContain('Use idiomatic Result error handling.');

    const verifyLedger = new RunLedger(join(h.state, 'run.db'), { readOnly: true });
    try {
      expect(verifyLedger.getTask('task-core-1')?.wipCompleted).toBe(true);
    } finally {
      verifyLedger.close();
    }

    const progressJson = (await projectRunState(h.state))!;
    expect(progressJson.units).toHaveLength(1);
    expect(progressJson.tasksTotal).toBe(1);
    expect(progressJson.tasksCompleted).toBe(1);
  });

  it('rejects corrupt planning artifacts and a checkpoint plan that differs from the ledger binding', async () => {
    const stubSourceIndex = (sourceRoot: string) => ({
      index: async () => ({
        dbPath: '',
        fingerprint: 'fake',
        summary: {} as SourceIndexResult['summary'],
        graph: {
          branch: 'main',
          rootDir: sourceRoot,
          files: [],
          symbols: [],
          callEdges: [],
          typeRefs: [],
          relationships: [],
          fileByPath: new Map(),
          pathByFileId: new Map(),
          symbolsByFile: new Map(),
          symbolById: new Map(),
          symbolMetricsById: new Map(),
          fileCallAdjacency: new Map(),
          fileSccs: [],
        },
        fileSccs: [],
        obligations: [],
        moduleDocsDir: '',
        mcpUrl: '',
        close: async () => undefined,
      }),
    });

    const noopRecipe = (id: string) => ({
      id,
      description: 'noop',
      buildFlow: () => defineFlow<PipelineContext>(id, [step<PipelineContext>({ id: 'noop', run: async () => undefined })]),
    });

    // 2. Schema-invalid architecture-proposal.json
    {
      const h = await harness();
      const runId = 'corrupt-proposal';
      const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
      const init = await repo.initIntegration({ planHash: 'h2' });
      const ledger = new RunLedger(join(h.state, 'run.db'));
      ledger.initRun({ runId, planHash: 'h2', activeCommit: init.commitOid });
      ledger.close();

      await mkdir(join(h.state, 'plan'), { recursive: true });
      await writeFile(join(h.state, 'plan', 'architecture-proposal.json'), JSON.stringify({ units: [] }));
      const rt = new AamfRuntime(h.spec, { runId, enableTargetIndex: false, sourceIndexService: stubSourceIndex(h.source), recipe: noopRecipe('c2') });
      await expect(rt.resume()).rejects.toThrow(RecoveryValidationError);
    }

    // 3. A checkpointed Stage 2 plan that differs from the active ledger binding; a disk sidecar is ignored
    {
      const h = await harness();
      const runId = 'conflicting-plan-hash';
      const flowId = 'conflict-flow';
      const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
      const init = await repo.initIntegration({ planHash: 'hash-durable' });
      const ledger = new RunLedger(join(h.state, 'run.db'));
      ledger.initRun({ runId, planHash: 'hash-durable', activeCommit: init.commitOid });
      const now = new Date().toISOString();
      const durableStage2 = {
        safePointCommit: init.commitOid,
        safePointTree: init.treeOid,
        plan: {
          planHash: 'hash-durable',
          units: [],
          tasks: [],
          effectiveParallelWidth: 1,
          serializationRatio: 1,
          createdAt: now,
        },
        cacheSeedPromoted: false,
      };
      ledger.bindFrozenPlan(0, { ...durableStage2.plan, planHash: 'hash-bound' }, 'fake');
      ledger.saveFlowSnapshot(0, flowId, {
        flowId,
        status: 'running',
        startedAt: now,
        updatedAt: now,
        completedExecutionIds: [`${flowId}/${STAGE_NODE_IDS.stage2}`],
        outputs: { [STAGE_NODE_IDS.stage2]: durableStage2 },
        executionOutputs: { [`${flowId}/${STAGE_NODE_IDS.stage2}`]: durableStage2 },
      });
      ledger.close();

      await mkdir(join(h.state, 'plan'), { recursive: true });
      await writeFile(join(h.state, 'plan', 'frozen-plan.json'), JSON.stringify({
        planHash: 'hash-durable',
        units: [],
        tasks: [],
        effectiveParallelWidth: 1,
        serializationRatio: 1,
        createdAt: now,
      }));

      const rt = new AamfRuntime(h.spec, { runId, enableTargetIndex: false, sourceIndexService: stubSourceIndex(h.source), recipe: noopRecipe(flowId) });
      await expect(rt.resume()).rejects.toThrow(/carries plan hash-durable, but the ledger's active plan binding is hash-bound/);
    }

    // 4. Schema-invalid durable stage_outputs row in SQLite
    {
      const h = await harness();
      const runId = 'corrupt-stage-output';
      const flowId = 'corrupt-stage-flow';
      const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
      const init = await repo.initIntegration({ planHash: 'h4' });
      const ledger = new RunLedger(join(h.state, 'run.db'));
      ledger.initRun({ runId, planHash: 'h4', activeCommit: init.commitOid });
      ledger.close();

      const rawDb = new DatabaseSync(join(h.state, 'run.db'));
      rawDb.prepare('INSERT INTO stage_outputs (flow_id, stage_id, generation, output_json) VALUES (?, ?, ?, ?)')
        .run(flowId, STAGE_NODE_IDS.stage2, 0, JSON.stringify({ plan: { bad: true } }));
      rawDb.close();

      const rt = new AamfRuntime(h.spec, { runId, enableTargetIndex: false, sourceIndexService: stubSourceIndex(h.source), recipe: noopRecipe(flowId) });
      await expect(rt.resume()).rejects.toThrow(RecoveryValidationError);
    }
  });
  it('rejects resume when the current source differs from the pinned fingerprint, without oracle settings', async () => {
    const plan: FrozenPlan = { planHash: 'pinned-plan', units: [], tasks: [], effectiveParallelWidth: 1, serializationRatio: 1, createdAt: '2026-01-01T00:00:00.000Z' };
    const fixture = async (runId: string, pin: { readonly stage0?: string; readonly binding?: string }) => {
      const h = await harness();
      const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
      const init = await repo.initIntegration({ planHash: 'run-plan' });
      const ledger = new RunLedger(join(h.state, 'run.db'));
      ledger.initRun({ runId, planHash: 'run-plan', activeCommit: init.commitOid });
      if (pin.binding) ledger.bindFrozenPlan(0, plan, pin.binding);
      if (pin.stage0) {
        const stage0 = { safePointCommit: init.commitOid, safePointTree: init.treeOid, fingerprint: pin.stage0, obligationsSeeded: 0 };
        const now = new Date().toISOString();
        ledger.saveFlowSnapshot(0, runId, { flowId: runId, status: 'running', startedAt: now, updatedAt: now,
          completedExecutionIds: [`${runId}/${STAGE_NODE_IDS.stage0}`], outputs: { [STAGE_NODE_IDS.stage0]: stage0 },
          executionOutputs: { [`${runId}/${STAGE_NODE_IDS.stage0}`]: stage0 } });
      }
      ledger.close();
      let ran = false;
      const runtime = new AamfRuntime(h.spec, { runId, enableTargetIndex: false, sourceIndexService: { index: async () => ({
        dbPath: '', fingerprint: 'fp-current', summary: {} as SourceIndexResult['summary'],
        graph: { branch: 'main', rootDir: h.source, files: [], symbols: [], callEdges: [], typeRefs: [], relationships: [],
          fileByPath: new Map(), pathByFileId: new Map(), symbolsByFile: new Map(), symbolById: new Map(),
          symbolMetricsById: new Map(), fileCallAdjacency: new Map(), fileSccs: [] },
        fileSccs: [], obligations: [], moduleDocsDir: '', mcpUrl: '', close: async () => undefined,
      }) }, recipe: { id: runId, description: 'source pin', buildFlow: () => defineFlow<PipelineContext>(runId, [
        step<PipelineContext>({ id: 'noop', run: async () => { ran = true; } }),
      ]) } });
      return { runtime, ran: () => ran };
    };

    const stage0Pinned = await fixture('stage0-pin', { stage0: 'fp-old' });
    await expect(stage0Pinned.runtime.resume()).rejects.toThrow(/fp-current does not match fp-old pinned by the Stage 0 output/);
    expect(stage0Pinned.ran()).toBe(false);

    const bindingPinned = await fixture('binding-pin', { binding: 'fp-old' });
    await expect(bindingPinned.runtime.resume()).rejects.toThrow(/fp-current does not match fp-old pinned by the plan binding pinned-plan/);
    expect(bindingPinned.ran()).toBe(false);

    const matching = await fixture('matching-pin', { stage0: 'fp-current', binding: 'fp-current' });
    await matching.runtime.resume();
    expect(matching.ran()).toBe(true);
  });
});
