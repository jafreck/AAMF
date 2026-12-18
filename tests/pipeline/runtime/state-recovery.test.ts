import { projectRunState } from '../../../src/observability/run-state-projector.js';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { openDb, type IndexHealthReport } from '@jafreck/lore';
import { afterEach, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { RecoveryValidationError } from '../../../src/pipeline/runtime/recovery.js';
import { STAGE_NODE_IDS } from '../../../src/spec/stage-ids.js';
import { parseMigrationSpec, type FrozenPlan } from '../../../src/spec/index.js';
import { migrationPolicy } from '../../../src/policy/index.js';
import { SourceIndexService, type SourceIndexResult } from '../../../src/analysis/index.js';
import { GitWorkspaceRepo, RunLedger, RunLockSet } from '../../../src/workspace/index.js';

const dirs: string[] = [];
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
    target: { outputPath: target, language: 'rust' }, pipeline: { stateDir: state }, agents: { runtime: 'replay' } });
  return { root, source, target, state, spec };
}

afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe('runtime state recovery', () => {
  it('releases locks and closes SQLite when resource initialization fails', async () => {
    const h = await harness();
    const runtime = new AamfRuntime(h.spec, { runId: 'startup',
      createWorktreePool: () => { throw new Error('worktree startup failed'); } });
    await expect(runtime.run()).rejects.toThrow('worktree startup failed');
    const locks = await RunLockSet.acquire({ stateDir: h.state, targetPath: h.target, projectName: 'state-recovery', runId: 'startup' });
    await locks.release();
    const ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.getRunMeta()).toBeUndefined();
    ledger.close();
  });

  it('journals exports without changing migration state, even if confirmation fails', async () => {
    const h = await harness();
    let exportWritesBeforeFailure = Infinity;
    const runtime = new AamfRuntime(h.spec, { runId: 'export-head', ledger: {
      onWrite: ({ phase, authority }) => {
        if (phase === 'beforeCommit' && authority === 'export' && --exportWritesBeforeFailure === 0) {
          throw new Error('injected export journal failure');
        }
      },
    }, recipe: {
      id: 'export-head', description: 'export', buildFlow: () => defineFlow<PipelineContext>('export-head', [
        step<PipelineContext>({ id: 'noop', run: async () => undefined }),
      ]),
    } });
    await runtime.run();
    const snapshot = () => {
      const reader = new RunLedger(join(h.state, 'run.db'), { readOnly: true });
      try {
        return {
          state: { meta: reader.getRunMeta(), owner: reader.getOwnerSessionId(),
            pins: reader.listObjectPins(), receipts: reader.getCommittedReceipts(), sessions: reader.listSessions() },
          exports: reader.listExports(),
        };
      } finally {
        reader.close();
      }
    };
    const before = snapshot();
    const head = before.state.meta!.activeCommit;
    const branch = 'refs/heads/x';

    const first = await runtime.export('head', { ref: branch });
    expect(first).toMatchObject({ source: 'head', ref: branch, commitOid: head, changed: true });
    const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'export-head', autoInit: false });
    expect(await repo.getRef('refs/heads/x')).toBe(head);

    const again = await runtime.export('head', { ref: branch, expectedOld: head });
    expect(again).toMatchObject({ commitOid: head, changed: false });
    expect(await repo.getRef(branch)).toBe(head);
    const absentBranch = 'refs/heads/absent';
    await expect(runtime.export('head', { ref: absentBranch, expectedOld: head })).rejects.toThrow(/Export conflict/);
    exportWritesBeforeFailure = 1;
    await expect(runtime.export('head', { ref: absentBranch })).rejects.toThrow(/injected export journal failure/);
    expect(await repo.getRef(absentBranch)).toBeUndefined();

    const interruptedBranch = 'refs/heads/unconfirmed';
    exportWritesBeforeFailure = 2;
    await expect(runtime.export('head', { ref: interruptedBranch })).rejects.toThrow(/Git export.*succeeded.*could not confirm/);
    expect(await repo.getRef(interruptedBranch)).toBe(head);
    expect(snapshot().exports.at(-1)?.confirmation).toBeUndefined();
    await expect(runtime.export('head', { ref: interruptedBranch })).resolves.toMatchObject({ changed: false });

    const after = snapshot();
    expect(after.state).toEqual(before.state);
    expect(after.exports).toMatchObject([
      { source: 'head', ref: branch, generation: 0, commitOid: head, confirmation: { changed: true } },
      { ref: branch, expectedOld: head, confirmation: { changed: false, previous: head } },
      { ref: absentBranch, expectedOld: head },
      { ref: interruptedBranch },
      { ref: interruptedBranch, confirmation: { changed: false, previous: head } },
    ]);
    expect(after.exports.slice(2, 4).map(record => record.confirmation)).toEqual([undefined, undefined]);
  });

  it('keeps only a binding reference through cursor loss and rejects a new binding even for the same hash', async () => {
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
    const runtime = new AamfRuntime(h.spec, { runId: 'outputs', sourceIndexService, recipe: {
      id: 'state-outputs', description: 'output recovery', buildFlow: (ctx) => {
        if (ctx.cacheKey) observed.push(ctx.cacheKey);
        return defineFlow<PipelineContext>('state-outputs', [step<PipelineContext>({ id: STAGE_NODE_IDS.stage2, run: async ({ context }) => {
          invocations++;
          const plan = { planHash: 'plan', units: [], tasks: [], effectiveParallelWidth: 1,
            serializationRatio: 1, createdAt: new Date().toISOString() };
          context.planBinding = context.ledger.bindFrozenPlan(context.getGeneration(), plan, 'fake');
          const output = { safePointCommit: 'one', safePointTree: 'two', planId: context.planBinding.planId,
            planHash: plan.planHash, cacheKey: 'persisted-cache', cacheSeedPromoted: true };
          context.stage2 = output;
          return output;
        } })]);
      },
    } });
    const first = await runtime.run();
    const dbPath = join(h.state, 'run.db');
    const db = new DatabaseSync(dbPath);
    try {
      const binding = db.prepare('SELECT plan_id, plan_json FROM plan_bindings').get()!;
      const checkpoint = { safePointCommit: 'one', safePointTree: 'two', cacheKey: 'persisted-cache', cacheSeedPromoted: true };
      const readStage2 = () => JSON.parse(String(db.prepare('SELECT output_json FROM stage_outputs WHERE stage_id = ?')
        .get(STAGE_NODE_IDS.stage2)?.['output_json']));
      expect(first.stage2).toEqual({ ...checkpoint, plan: JSON.parse(String(binding['plan_json'])) });
      const reference = { ...checkpoint, planId: binding['plan_id'], planHash: 'plan' };
      expect(readStage2()).toEqual(reference);
      db.prepare('DELETE FROM flow_snapshots').run();
      const resumed = await runtime.resume();
      expect(resumed.stage2).toEqual(first.stage2);
      expect(readStage2()).toEqual(reference);
      expect(db.prepare('SELECT snapshot_json FROM flow_snapshots').get()?.['snapshot_json']).not.toContain('serializationRatio');
      expect(invocations).toBe(1);
      expect(observed).toContain('persisted-cache');

      db.prepare(`UPDATE flow_snapshots SET snapshot_json = json_set(snapshot_json,
        '$.completedExecutionIds', json('[]'), '$.status', 'failed')`).run();
      expect((await runtime.resume()).stage2).toEqual(first.stage2);
      expect(invocations).toBe(1);

      const ledger = new RunLedger(dbPath);
      try {
        ledger.startSession({ sessionId: 'replace', generation: 0, command: 'resume', hostname: 'test', pid: process.pid });
        ledger.bindFrozenPlan(0, first.stage2!.plan, 'fake');
        ledger.endSession('replace', { status: 'completed' });
      } finally {
        ledger.close();
      }
      expect(db.prepare('SELECT plan_id, plan_json FROM plan_bindings').all()).toContainEqual(binding);
    } finally {
      db.close();
    }
    await expect(runtime.resume()).rejects.toThrow(/Stage 2 output references .*active plan binding/);
  });

  it('cleans invalidated obligations after fencing and on explicit retry, but keeps fresh evidence on ordinary resume', async () => {
    const h = await harness();
    const runtime = new AamfRuntime(h.spec, {
      runId: 'retry-cleanup',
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
    const init = await repo.initRun(ledger, { planHash });
    const { planId } = ledger.bindFrozenPlan(0, plan, 'fake-fp');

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
      planId,
      planHash,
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
    // Persist valid unit WIP completing task-core-1 WITHOUT any plan/frozen-plan.json on disk.
    const wipDir = join(h.root, 'wip-dir');
    await mkdir(wipDir, { recursive: true });
    await writeFile(join(wipDir, 'lib.rs'), 'pub fn core_init() {}\n');
    const wipTree = await repo.writeTreeFromDir(wipDir);
    await repo.saveUnitWip({
      ledger,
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
    ledger.close();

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

    expect((await runtime.resume()).stage2?.plan).toEqual(plan);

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

  it('ignores malformed exports and rejects durable plans that differ from the ledger binding', async () => {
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
      const ledger = new RunLedger(join(h.state, 'run.db'));
      await repo.initRun(ledger, { planHash: 'h2' });
      ledger.close();

      await mkdir(join(h.state, 'plan'), { recursive: true });
      await writeFile(join(h.state, 'plan', 'architecture-proposal.json'), JSON.stringify({ units: [] }));
      const rt = new AamfRuntime(h.spec, { runId, sourceIndexService: stubSourceIndex(h.source), recipe: noopRecipe('c2') });
      await expect(rt.resume()).resolves.toMatchObject({ status: 'completed', stage1: undefined });
    }

    // 3. A checkpointed Stage 2 plan that differs from the active ledger binding; a disk sidecar is ignored
    {
      const h = await harness();
      const runId = 'conflicting-plan-hash';
      const flowId = 'conflict-flow';
      const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
      const ledger = new RunLedger(join(h.state, 'run.db'));
      const init = await repo.initRun(ledger, { planHash: 'hash-durable' });
      const now = new Date().toISOString();
      const { planId } = ledger.bindFrozenPlan(0, {
        planHash: 'hash-bound', units: [], tasks: [], effectiveParallelWidth: 1, serializationRatio: 1, createdAt: now,
      }, 'fake');
      const durableStage2 = {
        safePointCommit: init.commitOid,
        safePointTree: init.treeOid,
        planId,
        planHash: 'hash-durable',
        cacheSeedPromoted: false,
      };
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

      const rt = new AamfRuntime(h.spec, { runId, sourceIndexService: stubSourceIndex(h.source), recipe: noopRecipe(flowId) });
      await expect(rt.resume()).rejects.toThrow(/Stage 2 output references .*hash-durable.*active plan binding is .*hash-bound/);
    }

    // 4. Schema-invalid durable stage_outputs row in SQLite
    {
      const h = await harness();
      const runId = 'corrupt-stage-output';
      const flowId = 'corrupt-stage-flow';
      const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
      const ledger = new RunLedger(join(h.state, 'run.db'));
      await repo.initRun(ledger, { planHash: 'h4' });
      ledger.close();

      const rawDb = new DatabaseSync(join(h.state, 'run.db'));
      rawDb.prepare('INSERT INTO stage_outputs (flow_id, stage_id, generation, output_json) VALUES (?, ?, ?, ?)')
        .run(flowId, STAGE_NODE_IDS.stage2, 0, JSON.stringify({ plan: { bad: true } }));
      rawDb.close();

      const rt = new AamfRuntime(h.spec, { runId, sourceIndexService: stubSourceIndex(h.source), recipe: noopRecipe(flowId) });
      await expect(rt.resume()).rejects.toThrow(RecoveryValidationError);
    }
  });
  it('rejects source drift before a skeleton rewind or retry can replace the index, WIP or certificates', async () => {
    const h = await harness();
    const runId = 'drift-before-rewind';
    const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
    const ledgerPath = join(h.state, 'run.db');
    const ledger = new RunLedger(ledgerPath);
    const planHash = 'drift-plan';
    const init = await repo.initRun(ledger, { planHash });
    const source = join(h.source, 'core.c');
    const code = 'int core(void) { return 1; }';
    await writeFile(source, code);
    let builds = 0;
    const service = new SourceIndexService({
      startMcpServer: false,
      validateIndexFn: () => ({ ok: true } as IndexHealthReport),
      createBuilder: dbPath => ({
        resolveConfiguration: async () => ({ scip: { enabled: true }, lsp: null }),
        build: async () => {
          builds++;
          const db = openDb(dbPath);
          db.exec("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 0)");
          db.prepare(`INSERT INTO files (path, branch, language, size_bytes, source, layer, generation)
            VALUES (?, 'main', 'c', ?, ?, 'baseline', 0)`).run(source, code.length, code);
          db.close();
        },
      }),
    });
    const index = await service.index(h.spec);
    await index.close();
    const now = new Date().toISOString();
    ledger.bindFrozenPlan(0, {
      planHash, units: ['published', 'pending'].map(id => ({
        id, name: id, targetPath: `crates/${id}`, sourceFiles: [], dependsOn: [],
      })),
      tasks: [{ id: 't', unitId: 'pending', name: 'T', description: '', sourceFiles: [], symbolNames: [],
        ownedPaths: ['crates/pending'], dependsOn: [], difficulty: 'low', estimatedLines: 1, acceptanceCriteria: [] }],
      effectiveParallelWidth: 1, serializationRatio: 1, createdAt: now,
    }, index.fingerprint);
    await repo.recordSafePoint(ledger, { name: 'skeleton', generation: 0, kind: 'stage', commitOid: init.commitOid,
      treeOid: init.treeOid, unitCerts: [] });
    await repo.promote(ledger, { opId: 'publish', generation: 0, planHash, kind: 'unit-publish', unitId: 'published',
      expectedParentCommit: init.commitOid, candidateTreeOid: init.treeOid, resultTreeOid: init.treeOid,
      unitMeta: { status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {} },
      unitVersionRefs: [{ unitId: 'published', version: 1 }],
    });
    const head = ledger.getHead();
    expect(head).not.toBe(init.commitOid);
    const cert = ledger.getUnit('published')?.cert;
    expect(cert).toBeDefined();
    await repo.saveUnitWip({ ledger, treeOid: init.treeOid, expectedOldCommit: '', state: {
      version: 1, runId, generation: 0, planHash, unitId: 'pending', mode: 'stateful-unit-branch',
      forkCommit: head, forkTreeOid: init.treeOid, completedTaskIds: ['t'], spineDone: true, integrateDone: false,
      wiringDeltas: [], dischargedObligationIds: [], updatedAt: now,
    } });
    const wip = ledger.getUnitWip('pending', 0);
    ledger.close();
    const before = await readFile(index.dbPath);
    const docs = join(index.moduleDocsDir, 'INDEX.md');
    await writeFile(docs, 'previous export');
    await writeFile(source, 'int core(void) { return 2; }');
    const runtime = new AamfRuntime(h.spec, { runId, sourceIndexService: service });
    await expect(runtime.resume({ fromSafePoint: 'skeleton' })).rejects.toThrow(/pinned by the plan binding/);
    await expect(runtime.retry('t')).rejects.toThrow(/pinned by the plan binding/);
    expect(builds).toBe(1);
    expect((await readFile(index.dbPath)).equals(before)).toBe(true);
    expect(await readFile(docs, 'utf8')).toBe('previous export');
    const reader = new RunLedger(ledgerPath, { readOnly: true });
    try {
      expect(reader.getRunMeta()?.generation).toBe(0);
      expect(reader.getHead()).toBe(head);
      expect(reader.getRecovery()).toBeUndefined();
      expect(reader.getUnitWip('pending', 0)).toEqual(wip);
      expect(reader.getUnit('published')?.cert).toEqual(cert);
    } finally {
      reader.close();
    }
  });

  it('rejects resume when the current source differs from the pinned fingerprint, without oracle settings', async () => {
    const plan: FrozenPlan = { planHash: 'pinned-plan', units: [], tasks: [], effectiveParallelWidth: 1, serializationRatio: 1, createdAt: '2026-01-01T00:00:00.000Z' };
    const fixture = async (runId: string, pin: { readonly stage0?: string; readonly binding?: string }) => {
      const h = await harness();
      const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
      const ledger = new RunLedger(join(h.state, 'run.db'));
      const init = await repo.initRun(ledger, { planHash: 'run-plan' });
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
      const runtime = new AamfRuntime(h.spec, { runId, sourceIndexService: { index: async () => ({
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
