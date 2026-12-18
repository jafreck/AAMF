import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import type { Stage3WorkerPool } from '../../../src/pipeline/stages/stage3/ready-units.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { MergeQueue, RunLedger, UnitLocalMergeQueue } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { ApiEvolutionCoordinator } from '../../../src/pipeline/units/api-evolution.js';
import { FakeGitWorkspaceRepo } from '../../helpers/fake-git-workspace.js';
import { MockAdapter, awaitBarrier, createFakeSourceIndex, createMockSandbox, createStage3Harness, implDone, writeTargetFile } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-wip-rebase-and-evolution');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: WIP Resume Upstream Evolution & Monotonic Step B Rebase Serialization', () => {
  it('preserves pre-evolution pinnedDependencyVersions on loadedWip resume when upstream evolves while queued so reverifyAfterRebase triggers', async () => {
    const root = await makeTempDir('stage3-wip-queued-evo-pin');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(1500);
    const files = [
      { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
      { path: 'src/h1.c', symbol: 'h1_fn', lines: 1505, calls: ['core_fn'] },
      { path: 'src/h2.c', symbol: 'h2_fn', lines: 1505, calls: ['core_fn'] },
      { path: 'src/h3.c', symbol: 'h3_fn', lines: 1505, calls: ['core_fn'] },
      { path: 'src/r1.c', symbol: 'r1_fn', lines: 40, calls: ['core_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wip-queued-evo-pin',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 10_000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, files);

    // Run 1: certify `core`, then stop before `high` and `resumed` finish so we can seed a durable
    // `loadedWip` for `resumed` at `forkCommit = core@v1` with `integrateDone: true` (`needsResumeHealth = false`).
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-queued-evo-pin',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'core -> high (zero-spine wide) + resumed (stateful)',
            outputFiles: [],
            units: [
              { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              { id: 'high', name: 'High', targetPath: 'crates/high', sourceFiles: ['src/h1.c', 'src/h2.c', 'src/h3.c'], dependsOn: ['core'] },
              { id: 'resumed', name: 'Resumed', targetPath: 'crates/resumed', sourceFiles: ['src/r1.c'], dependsOn: ['core'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer' && req.unitId === 'core') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return implDone(req.taskId ?? 'core', ['crates/core/src/core.rs'], 'core');
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [`crates/${req.unitId ?? 'core'}/src/lib.rs`], checkedSymbols: [] },
            findings: [],
          };
        }
        throw new Error('pause after core');
      }),
    });
    await expect(rt1.run({ until: 'verified' })).rejects.toThrow(/pause after core/);

    // Seed durable WIP for `resumed` with all tasks completed and `integrateDone: true` at `core@v1` tip
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-queued-evo-pin' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const planHash = ledger.getRunMeta()!.planHash;
      ledger.startSession({ sessionId: 'wip-rebase-seed', generation: 0, pid: process.pid, hostname: 'fixture', command: 'retry' });
      const resumedTask = ledger.listTasks().find((t) => t.unitId === 'resumed')!;
      const forkCommit = await gitRepo.getTipCommit();
      const forkTreeOid = await gitRepo.getCommitTree(forkCommit);
      const seedDir = join(gitRepo.workspaceRoot, 'seed-wip');
      await gitRepo.materializeTreeToDir(forkTreeOid, seedDir);
      await writeTargetFile(
        seedDir,
        'crates/resumed/src/r1.rs',
        'pub fn r1_fn(x: i32) -> i32 { x }\n#[test] fn t_r1() {}\n',
      );
      const wipTreeOid = await gitRepo.writeTreeFromDir(seedDir);
      await gitRepo.saveUnitWip({
        ledger,
        state: {
          version: 1,
          runId: 'run-wip-queued-evo-pin',
          generation: 0,
          planHash,
          unitId: 'resumed',
          mode: 'stateful-unit-branch',
          forkCommit,
          forkTreeOid,
          completedTaskIds: [resumedTask.taskId],
          spineDone: false,
          integrateDone: true,
          wiringDeltas: [],
          dischargedObligationIds: [],
          updatedAt: new Date().toISOString(),
        },
        treeOid: wipTreeOid,
        expectedOldCommit: '',
        subject: 'aamf: seed resumed wip at core@v1',
      });
    } finally {
      ledger.close();
    }

    // Run 2 (resume): both `high` (zero-spine wide-unit, 3 leaves) and `resumed` (queued for `gate-init`)
    // enter `executeUnitBranchImpl` concurrently while `core` is still at v1.
    // `high` occupies BOTH worker slots with 2 Step B leaves (`h1`, `h2`):
    //   - `h1` waits until `resumed` has queued `gate-init` behind both active slots, then triggers
    //     upstream API evolution of `core` -> v2.
    //   - `h2` holds slot 2 until publication completes so `resumed` cannot acquire
    //     its `gate-init` slot (or call `ensureBaseInitialized`) until AFTER `core@v2` is published.
    // Because `resumed` pinned `core@v1` BEFORE queuing, `submitUnitBranch` MUST detect stale `core`
    // and run `reverifyAfterRebase` (adapting `resumed` for `core@v2`).
    let h1Calls = 0;
    let highSlotsEntered = 0;
    let notifyBothHighSlotsFilled!: () => void;
    const bothHighSlotsFilledPromise = new Promise<void>((r) => {
      notifyBothHighSlotsFilled = r;
    });
    let notifyResumedQueued!: () => void;
    const resumedQueuedPromise = new Promise<void>((r) => {
      notifyResumedQueued = r;
    });
    let coreV2Published = false;
    let notifyCoreV2Published!: () => void;
    const coreV2PublishedPromise = new Promise<void>((r) => {
      notifyCoreV2Published = r;
    });
    let resumedQueuedBehindFullPool = false;
    let publishRebaseResolverCalled = false;
    let resumedRebasedOnPublish = false;

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as Stage3WorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: Stage3WorkerPool,
      priority: Parameters<Stage3WorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      if (priority.workId === 'gate:resumed:gate-init') {
        // Deterministically gate `resumed` (which has already pinned `core@v1`) until `high`
        // holds BOTH worker slots (`h1` & `h2`) so `resumedQueuedBehindFullPool` never races.
        return awaitBarrier(bothHighSlotsFilledPromise, 'high filled both worker slots').then(() => {
          resumedQueuedBehindFullPool = this.activeCount === 2;
          const p = origPoolAcquire.call(this, priority, signal);
          notifyResumedQueued();
          return p;
        });
      }
      return origPoolAcquire.call(this, priority, signal);
    });

    const { promote: originalPromote } = FakeGitWorkspaceRepo.prototype;
    const updateRefSpy = vi
      .spyOn(FakeGitWorkspaceRepo.prototype, 'promote')
      .mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, request) {
        const result = await originalPromote.call(this, ledger, request);
        if (request.unitId === 'core' && request.kind === 'api-evolution') {
          coreV2Published = true;
          notifyCoreV2Published();
        }
        return result;
      });

    const origSubmitUnitBranch = Object.getOwnPropertyDescriptor(
      MergeQueue.prototype,
      'submitUnitBranch',
    )!.value as MergeQueue['submitUnitBranch'];
    const submitSpy = vi
      .spyOn(MergeQueue.prototype, 'submitUnitBranch')
      .mockImplementation(async function (this: MergeQueue, candidate) {
        const res = await origSubmitUnitBranch.call(this, candidate);
        if (candidate.unitId === 'resumed' && res.status === 'merged') {
          resumedRebasedOnPublish = res.rebasedOnUpstreamEvolution;
        }
        return res;
      });

    try {
      const rt2 = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-wip-queued-evo-pin',
        backend: new MockAdapter(),
        sourceIndexService,
        sandbox: createMockSandbox(
          async (req) => {
            if (req.role === 'implementer') {
              if (req.prompt.includes('src/h1.c')) {
                h1Calls += 1;
                if (h1Calls === 1) {
                  highSlotsEntered += 1;
                  if (highSlotsEntered === 2) notifyBothHighSlotsFilled();
                  await awaitBarrier(resumedQueuedPromise, 'resumed queued behind full pool');
                  return {
                    status: 'needs-review',
                    summary: 'request core v2 helper',
                    taskId: req.taskId,
                    implementedFiles: [],
                    testFiles: [],
                    dischargedPlaceholders: [],
                    apiChangeRequest: {
                      targetUnit: 'core',
                      kind: 'additive',
                      reason: 'need core v2 api',
                      proposedApi: 'pub fn core_v2_api() -> i32',
                    },
                  };
                }
                await writeTargetFile(req.cwd, 'crates/high/src/h1.rs', 'pub fn h1_fn(x: i32) -> i32 { x }\n#[test] fn t_h1() {}\n');
                return implDone(req.taskId ?? 'h1', ['crates/high/src/h1.rs'], 'h1');
              }
              if (req.prompt.includes('src/h2.c')) {
                highSlotsEntered += 1;
                if (highSlotsEntered === 2) notifyBothHighSlotsFilled();
                await awaitBarrier(coreV2PublishedPromise, 'core@v2 published before h2 releases slot');
                await writeTargetFile(req.cwd, 'crates/high/src/h2.rs', 'pub fn h2_fn(x: i32) -> i32 { x }\n#[test] fn t_h2() {}\n');
                return implDone(req.taskId ?? 'h2', ['crates/high/src/h2.rs'], 'h2');
              }
              await writeTargetFile(req.cwd, 'crates/high/src/h3.rs', 'pub fn h3_fn(x: i32) -> i32 { x }\n#[test] fn t_h3() {}\n');
              return implDone(req.taskId ?? 'h3', ['crates/high/src/h3.rs'], 'h3');
            }
            if (req.role === 'resolver') {
              if (req.unitId === 'core') {
                await writeTargetFile(
                  req.cwd,
                  'crates/core/src/core.rs',
                  'pub fn core_fn(x: i32) -> i32 { x }\npub fn core_v2_api() -> i32 { 2 }\n#[test] fn t() {}\n',
                );
                return {
                  status: 'completed',
                  summary: 'evolved core to v2',
                  resolvedFindingIds: [],
                  unresolvedFindingIds: [],
                  modifiedFiles: ['crates/core/src/core.rs'],
                };
              }
              if (req.unitId === 'resumed' && req.prompt.includes('Upstream API Evolution Changelog')) {
                publishRebaseResolverCalled = true;
                await writeTargetFile(
                  req.cwd,
                  'crates/resumed/src/r1.rs',
                  'pub fn r1_fn(x: i32) -> i32 { x }\npub fn adapted_for_v2() -> i32 { 2 }\n#[test] fn t_r1() {}\n',
                );
                return {
                  status: 'completed',
                  summary: 'adapted resumed for core v2',
                  resolvedFindingIds: [],
                  unresolvedFindingIds: [],
                  modifiedFiles: ['crates/resumed/src/r1.rs'],
                };
              }
              return { status: 'completed', summary: 'ok', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] };
            }
            if (req.role === 'auditor') {
              return {
                status: 'completed',
                summary: 'ok',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: [`crates/${req.unitId ?? 'resumed'}/src/lib.rs`], checkedSymbols: [] },
                findings: [],
              };
            }
            return { status: 'completed', summary: 'ok', outputFiles: [] };
          },
          async (req) => {
            // After `core@v2` is published, fail `mock-build -p resumed` on the rebased tree
            // (where `crates/core/src/core.rs` has `core_v2_api`) until `reverifyAfterRebase`'s
            // resolver writes `adapted_for_v2`.
            if (coreV2Published && req.command.includes('mock-build -p resumed')) {
              const coreText = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
              const r1Text = await readFile(join(req.cwd, 'crates/resumed/src/r1.rs'), 'utf-8').catch(() => '');
              if (coreText.includes('core_v2_api') && !r1Text.includes('adapted_for_v2')) {
                return {
                  exitCode: 1,
                  stdout: '',
                  stderr: 'error[E0425]: resumed needs adaptation for core_v2_api',
                  durationMs: 2,
                  timedOut: false,
                };
              }
            }
            return undefined;
          },
        ),
      });

      const resumed = await rt2.resume({ until: 'verified' });
      expect(resumed.status).toBe('stopped');
      expect(resumedQueuedBehindFullPool).toBe(true);
      expect(coreV2Published).toBe(true);
      expect(resumedRebasedOnPublish).toBe(true);
      expect(publishRebaseResolverCalled).toBe(true);

      // Verify the final published integration tree contains the adapted `resumed` code
      const finalTip = await gitRepo.getTipCommit();
      const finalTree = await gitRepo.getCommitTree(finalTip);
      const verifyDir = join(gitRepo.workspaceRoot, 'verify-final');
      await gitRepo.materializeTreeToDir(finalTree, verifyDir);
      const publishedR1 = await readFile(join(verifyDir, 'crates/resumed/src/r1.rs'), 'utf-8');
      expect(publishedR1).toContain('adapted_for_v2');
    } finally {
      poolAcquireSpy.mockRestore();
      updateRefSpy.mockRestore();
      submitSpy.mockRestore();
    }
  });

  it('serializes concurrent rebaseUnitStepB calls so forkCommit stays monotonic and never regresses backwards', async () => {
    const root = await makeTempDir('stage3-stepb-rebase-monotonic');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(1000);
    const files = [
      { path: 'src/dep_a.c', symbol: 'dep_a_fn', lines: 50 },
      { path: 'src/dep_b.c', symbol: 'dep_b_fn', lines: 50 },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 1005, calls: ['dep_a_fn', 'dep_b_fn'] },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 1005, calls: ['dep_a_fn', 'dep_b_fn'] },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 1005, calls: ['dep_a_fn', 'dep_b_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'stepb-rebase-monotonic',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 10_000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let depAV2Commit = '';
    let depBV2Commit = '';
    let w1Calls = 0;
    let w2Calls = 0;
    let pausedFirstRebase = false;
    let activeRebases = 0;
    let maxConcurrentRebases = 0;
    const rebaseTargets: string[] = [];

    let notifyW1PausedInRebase!: () => void;
    const w1PausedInRebasePromise = new Promise<void>((r) => {
      notifyW1PausedInRebase = r;
    });
    let notifyW2EvolveDone!: () => void;
    const w2EvolveDonePromise = new Promise<void>((r) => {
      notifyW2EvolveDone = r;
    });

    const { promote: originalPromote } = FakeGitWorkspaceRepo.prototype;
    const updateRefSpy = vi
      .spyOn(FakeGitWorkspaceRepo.prototype, 'promote')
      .mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, request) {
        const result = await originalPromote.call(this, ledger, request);
        if (request.kind === 'api-evolution' && request.unitId === 'dep_a') depAV2Commit = result.commitOid;
        if (request.kind === 'api-evolution' && request.unitId === 'dep_b') depBV2Commit = result.commitOid;
        return result;
      });

    const origGetCommitTree = Object.getOwnPropertyDescriptor(
      FakeGitWorkspaceRepo.prototype,
      'getCommitTree',
    )!.value as FakeGitWorkspaceRepo['getCommitTree'];
    const getCommitTreeSpy = vi
      .spyOn(FakeGitWorkspaceRepo.prototype, 'getCommitTree')
      .mockImplementation(async function (this: FakeGitWorkspaceRepo, commitOid: string) {
        // Pause `w1`'s `rebaseUnitStepB` RIGHT AFTER reading `liveTip = depAV2Commit` and BEFORE
        // calling `localQueue.rebaseOntoFreshTip`. Without `stepBRebaseChain`, `w2` would race
        // ahead, rebase onto `depBV2Commit`, and then `w1` would regress `forkCommit` back to `depAV2Commit`.
        if (!pausedFirstRebase && depAV2Commit && commitOid === depAV2Commit) {
          pausedFirstRebase = true;
          notifyW1PausedInRebase();
          await awaitBarrier(w2EvolveDonePromise, 'w2 finished dep_b evolution and entered rebaseUnitStepB');
        }
        return origGetCommitTree.call(this, commitOid);
      });

    const origEvolve = Object.getOwnPropertyDescriptor(
      ApiEvolutionCoordinator.prototype,
      'evolve',
    )!.value as ApiEvolutionCoordinator['evolve'];
    const evolveSpy = vi
      .spyOn(ApiEvolutionCoordinator.prototype, 'evolve')
      .mockImplementation(async function (this: ApiEvolutionCoordinator, consumerUnitId, req, attempt) {
        const res = await origEvolve.call(this, consumerUnitId, req, attempt);
        if (req.targetUnit === 'dep_b') {
          // Let `w2`'s continuation invoke `rebaseUnitStepB()` and queue on `stepBRebaseChain`
          // before releasing `w1`'s paused `getCommitTree(depAV2Commit)`.
          queueMicrotask(() => {
            queueMicrotask(() => {
              notifyW2EvolveDone();
            });
          });
        }
        return res;
      });

    const origRebaseOntoFreshTip = Object.getOwnPropertyDescriptor(
      UnitLocalMergeQueue.prototype,
      'rebaseOntoFreshTip',
    )!.value as UnitLocalMergeQueue['rebaseOntoFreshTip'];
    const rebaseSpy = vi
      .spyOn(UnitLocalMergeQueue.prototype, 'rebaseOntoFreshTip')
      .mockImplementation(async function (this: UnitLocalMergeQueue, input) {
        activeRebases += 1;
        maxConcurrentRebases = Math.max(maxConcurrentRebases, activeRebases);
        rebaseTargets.push(input.newBaseCommit);
        try {
          return await origRebaseOntoFreshTip.call(this, input);
        } finally {
          activeRebases -= 1;
        }
      });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-stepb-rebase-monotonic',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'dep_a, dep_b -> wide',
              outputFiles: [],
              units: [
                { id: 'dep_a', name: 'Dep A', targetPath: 'crates/dep_a', sourceFiles: ['src/dep_a.c'], dependsOn: [] },
                { id: 'dep_b', name: 'Dep B', targetPath: 'crates/dep_b', sourceFiles: ['src/dep_b.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c'], dependsOn: ['dep_a', 'dep_b'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === `integrate:${uid}`) {
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            if (req.prompt.includes('src/w1.c')) {
              w1Calls += 1;
              if (w1Calls === 1) {
                return {
                  status: 'needs-review',
                  summary: 'evolve dep_a',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'dep_a',
                    kind: 'additive',
                    reason: 'need dep_a v2',
                    proposedApi: 'pub fn dep_a_v2() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w1.rs', 'pub fn w1_fn(x: i32) -> i32 { x }\n#[test] fn t_w1() {}\n');
              return implDone(req.taskId ?? 'w1', ['crates/wide/src/w1.rs'], 'w1');
            }
            if (req.prompt.includes('src/w2.c')) {
              w2Calls += 1;
              if (w2Calls === 1) {
                await awaitBarrier(w1PausedInRebasePromise, 'w1 paused inside rebaseUnitStepB');
                return {
                  status: 'needs-review',
                  summary: 'evolve dep_b',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'dep_b',
                    kind: 'additive',
                    reason: 'need dep_b v2',
                    proposedApi: 'pub fn dep_b_v2() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w2.rs', 'pub fn w2_fn(x: i32) -> i32 { x }\n#[test] fn t_w2() {}\n');
              return implDone(req.taskId ?? 'w2', ['crates/wide/src/w2.rs'], 'w2');
            }
            const m = /src\/(\w+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'dep_a') {
              await writeTargetFile(
                req.cwd,
                'crates/dep_a/src/dep_a.rs',
                'pub fn dep_a_fn(x: i32) -> i32 { x }\npub fn dep_a_v2() -> i32 { 2 }\n#[test] fn t() {}\n',
              );
              return { status: 'completed', summary: 'dep_a v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep_a/src/dep_a.rs'] };
            }
            if (req.unitId === 'dep_b') {
              await writeTargetFile(
                req.cwd,
                'crates/dep_b/src/dep_b.rs',
                'pub fn dep_b_fn(x: i32) -> i32 { x }\npub fn dep_b_v2() -> i32 { 2 }\n#[test] fn t() {}\n',
              );
              return { status: 'completed', summary: 'dep_b v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep_b/src/dep_b.rs'] };
            }
            return { status: 'completed', summary: 'ok', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: {
                checkedFiles: req.unitId === 'wide'
                  ? ['lib', 'w1', 'w2', 'w3'].map((name) => `crates/wide/src/${name}.rs`)
                  : [`crates/${req.unitId ?? 'wide'}/src/lib.rs`],
                checkedSymbols: [],
              },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('stopped');
      expect(depAV2Commit).toBeTruthy();
      expect(depBV2Commit).toBeTruthy();
      expect(depAV2Commit).not.toBe(depBV2Commit);
      expect(maxConcurrentRebases).toBe(1);
      // Strictly monotonic forward progression: T1 (dep_a@v2) -> T2 (dep_b@v2), never [T2, T1]
      expect(rebaseTargets).toEqual([depAV2Commit, depBV2Commit]);
    } finally {
      rebaseSpy.mockRestore();
      evolveSpy.mockRestore();
      getCommitTreeSpy.mockRestore();
      updateRefSpy.mockRestore();
    }
  });
});
