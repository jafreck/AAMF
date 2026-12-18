import { projectRunState } from '../../../src/observability/run-state-projector.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { AgentLauncher } from '../../../src/agents/launcher.js';
import type { Stage3WorkerPool } from '../../../src/pipeline/stages/stage3/ready-units.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { MergeQueue } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { FakeWorktreePool } from '../../helpers/fake-git-workspace.js';
import { makeApiEvolutionFixtureAudit } from '../../helpers/source-parity-fixtures.js';
import { MockAdapter, awaitBarrier, createFakeSourceIndex, createMockSandbox, createStage3Harness, implDone, passingTaskAudit, writeTargetFile } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-scheduling-and-leases');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Concurrency Admission, Priority Scheduling & Lazy Worktree Leases', () => {
  it.for(['throw', 'abort'] as const)('drains active audit readers before releasing their checkout and evicts queued shards on %s', async (stop, { onTestFinished }) => {
    const root = await makeTempDir(`audit-drain-${stop}`);
    const source = join(root, 'source');
    await writeTargetFile(source, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'audit-drain',
      source: { path: source, language: 'c' },
      target: {
        outputPath: join(root, 'target'), language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir: join(root, 'state') },
      verification: { sampleRate: 0 },
    });
    const controller = new AbortController();
    const bothStarted = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const readers: string[] = [];
    const launch = Object.getOwnPropertyDescriptor(AgentLauncher.prototype, 'launch')!.value as AgentLauncher['launch'];
    const spy = vi.spyOn(AgentLauncher.prototype, 'launch').mockImplementation(async function (this: AgentLauncher, req) {
      if (!req.scope?.startsWith('unit-audit:core:shard-')) return launch.call(this, req);
      readers.push(req.cwd);
      if (readers.length === 1) {
        await awaitBarrier(bothStarted.promise, 'two active readers');
        if (stop === 'abort') controller.abort();
        throw new Error('reader failed');
      }
      req.signal?.addEventListener('abort', () => cancelled.resolve(), { once: true });
      bothStarted.resolve();
      await finish.promise;
      events.push('drained');
      throw new Error('late reader failed');
    });
    onTestFinished(() => spy.mockRestore());
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      createWorktreePool: opts => {
        const pool = fakeWs.createWorktreePool(opts);
        const acquire = pool.acquire.bind(pool);
        pool.acquire = async (...args) => {
          const lease = await acquire(...args);
          return { ...lease, release: async () => {
            if (readers.includes(lease.path)) events.push('released');
            await lease.release();
          } };
        };
        return pool;
      },
      runId: `audit-drain-${stop}`,
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(source, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async req => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'large unit', outputFiles: [], patterns: '# Patterns', boundaryContracts: [], risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          const paths = ['a', 'b', 'c'].map(name => `crates/core/src/${name}.rs`);
          for (const path of paths) await writeTargetFile(req.cwd, path, `pub fn f() {}\n${'// pad\n'.repeat(4200)}`);
          return implDone(req.taskId!, paths, 'authored three shards');
        }
        return passingTaskAudit;
      }),
    });
    const run = rt.run({ until: 'unit:core', signal: controller.signal });
    try {
      await awaitBarrier(Promise.race([cancelled.promise, run]), 'audit sibling cancellation');
      expect(events).toEqual([]);
    } finally {
      finish.resolve();
      await expect(run).rejects.toThrow(stop === 'throw' ? /reader failed/ : /abort|cancel/i);
    }
    expect(readers).toHaveLength(2);
    expect(new Set(readers).size).toBe(1);
    expect(events).toEqual(['drained', 'released']);
  });

  it.concurrent('bounds Stage 3 task admission and activeWorkers globally to agents.concurrency across concurrent wide units', async () => {
    const root = await makeTempDir('stage3-global-worker-limit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // Two independent wide units (u1, u2), each with 3 disjoint parallel leaves (6 leaves total) under concurrency=2
    const unitDefs = ['u1', 'u2'] as const;
    const leafNames = ['a', 'b', 'c'] as const;
    const files: Array<{ path: string; symbol: string; lines: number }> = [];
    const padding = '// pad\n'.repeat(1200);
    for (const u of unitDefs) {
      for (const l of leafNames) {
        const rel = `src/${u}_${l}.c`;
        await writeFile(join(sourceDir, rel), `${padding}int ${u}_${l}_fn(int x) { return x; }\n`);
        files.push({ path: rel, symbol: `${u}_${l}_fn`, lines: 1205 });
      }
    }

    const spec = parseMigrationSpec({
      projectName: 'global-worker-limit',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 3000 },
      },
      verification: { sampleRate: 0, maxTaskRetries: 1 },
    });

    let maxObservedTasksRunning = 0;
    let maxObservedActiveWorkers = 0;
    let maxObservedInFlightImpls = 0;
    let inFlightImpls = 0;
    const firstPair = Promise.withResolvers<void>();

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-global-limit',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '2 independent wide units',
            outputFiles: [],
            units: unitDefs.map((u) => ({
              id: u,
              name: `Unit ${u}`,
              targetPath: `crates/${u}`,
              sourceFiles: leafNames.map((l) => `src/${u}_${l}.c`),
              dependsOn: [],
            })),
            patterns: '# Patterns',
            boundaryContracts: [],
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          inFlightImpls += 1;
          maxObservedInFlightImpls = Math.max(maxObservedInFlightImpls, inFlightImpls);
          try {
            if (inFlightImpls === 2) firstPair.resolve();
            await awaitBarrier(firstPair.promise, 'the first two admitted implementations');
            const progress = (await projectRunState(stateDir))!;
            maxObservedTasksRunning = Math.max(maxObservedTasksRunning, progress.tasks.filter(task => task.status === 'unknown').length);
            maxObservedActiveWorkers = Math.max(maxObservedActiveWorkers, progress.pendingInvocations ?? 0);

            const uid = req.unitId!;
            if (req.taskId === `spine:${uid}` || req.taskId === `integrate:${uid}`) {
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            const leafMatch = /src\/(u[12]_[abc])\.c/.exec(req.prompt);
            const leafName = leafMatch?.[1] ?? `${uid}_a`;
            const outRel = `crates/${uid}/src/${leafName}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${leafName}_fn(x: i32) -> i32 { x }\n#[test] fn t_${leafName}() {}\n`);
            return implDone(req.taskId ?? leafName, [outRel], leafName);
          } finally {
            inFlightImpls -= 1;
          }
        }
        if (req.role === 'auditor') {
          const uid = req.unitId ?? 'u1';
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(res.stage3?.certifiedUnits).toHaveLength(2);
    // Global admission cap: at most concurrency=2 tasks running & activeWorkers <= 2 across both wide units
    expect(maxObservedInFlightImpls).toBe(2);
    expect(maxObservedTasksRunning).toBeGreaterThanOrEqual(1);
    expect(maxObservedTasksRunning).toBeLessThanOrEqual(2);
    expect(maxObservedActiveWorkers).toBeGreaterThanOrEqual(1);
    expect(maxObservedActiveWorkers).toBeLessThanOrEqual(2);
    const finalProgress = (await projectRunState(stateDir))!;
    expect(finalProgress.tasksRunning).toBe(0);
    expect(finalProgress.activeWorkers).toBe(0);
  });

  it('prevents wide-unit Step B leaves from starving higher-priority serialized stateful unit tasks and critical-path Unit Gate', async () => {
    const root = await makeTempDir('stage3-cross-unit-priority');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // `serial` (4 chained tasks) -> `downstream` (3 chained tasks, 500 LOC each)
    // vs standalone `wide` (6 disjoint leaves, 600 LOC each).
    // Even after `wide` queues all 6 Step B leaves in PriorityWorkerPool, every remaining
    // `serial` task AND `serial`'s Unit Gate have higher criticalPathTail than `wide` leaves.
    const files: Array<{ path: string; symbol: string; lines: number; calls?: readonly string[] }> = [];
    const pad600 = '// pad\n'.repeat(600);
    const pad500 = '// pad\n'.repeat(500);
    const pad200 = '// pad\n'.repeat(200);

    for (let i = 1; i <= 4; i++) {
      const rel = `src/ser_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad200}int ser_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `ser_${i}_fn`,
        lines: 205,
        ...(i > 1 ? { calls: [`ser_${i - 1}_fn`] } : {}),
      });
    }
    for (let i = 1; i <= 3; i++) {
      const rel = `src/ds_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad500}int ds_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `ds_${i}_fn`,
        lines: 505,
        calls: i === 1 ? ['ser_4_fn'] : [`ds_${i - 1}_fn`],
      });
    }
    for (let i = 1; i <= 6; i++) {
      const rel = `src/wide_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad600}int wide_${i}_fn(int x) { return x; }\n`);
      files.push({ path: rel, symbol: `wide_${i}_fn`, lines: 605 });
    }

    const spec = parseMigrationSpec({
      projectName: 'cross-unit-priority',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 3000 },
      },
      verification: { sampleRate: 0, maxTaskRetries: 1 },
    });

    const launchEvents: string[] = [];
    let notifyAllWideLeavesQueued!: () => void;
    const allWideLeavesQueued = new Promise<void>((r) => {
      notifyAllWideLeavesQueued = r;
    });
    let notifySerialGateEntered!: () => void;
    const serialGateEntered = new Promise<void>((r) => {
      notifySerialGateEntered = r;
    });
    let wideLeavesQueued = 0;
    let wideLeavesStarted = 0;

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as Stage3WorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: Stage3WorkerPool,
      priority: Parameters<Stage3WorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      const result = origPoolAcquire.call(this, priority, signal);
      if (priority.workId.startsWith('leaf:wide:')) {
        wideLeavesQueued += 1;
        if (wideLeavesQueued === 6) {
          notifyAllWideLeavesQueued();
        }
      }
      return result;
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-cross-unit-prio',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'serial -> downstream + wide',
              outputFiles: [],
              units: [
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: [1, 2, 3, 4, 5, 6].map((i) => `src/wide_${i}.c`), dependsOn: [] },
                { id: 'serial', name: 'Serial', targetPath: 'crates/serial', sourceFiles: [1, 2, 3, 4].map((i) => `src/ser_${i}.c`), dependsOn: [] },
                { id: 'downstream', name: 'Downstream', targetPath: 'crates/downstream', sourceFiles: [1, 2, 3].map((i) => `src/ds_${i}.c`), dependsOn: ['serial'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === `spine:${uid}` || req.taskId === `integrate:${uid}`) {
              launchEvents.push(`${uid}:${req.taskId}`);
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            const m = /src\/((?:ser|ds|wide)_\d+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? 'item';
            launchEvents.push(`${uid}:${stem}`);

            // Deterministic barrier: hold `ser_1` on slot 1 until `wide` has enqueued ALL 6 Step B
            // leaves into PriorityWorkerPool, and hold the single active `wide` leaf on slot 2 until
            // `serial` finishes ser_2..ser_4 AND enters `serial:unit-gate-audit` on slot 1.
            if (stem === 'ser_1') {
              await awaitBarrier(allWideLeavesQueued, 'all 6 wide leaves queued in PriorityWorkerPool');
            } else if (uid === 'wide') {
              wideLeavesStarted += 1;
              if (wideLeavesStarted === 1) {
                await awaitBarrier(serialGateEntered, 'serial entered unit-gate-audit ahead of queued wide leaves');
              }
            }

            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'serial';
            if (req.prompt.includes('Unit Gate Scope')) {
              launchEvents.push(`${uid}:unit-gate-audit`);
              if (uid === 'serial') {
                notifySerialGateEntered();
              }
            }
            const checkedFiles =
              uid === 'wide'
                ? ['crates/wide/src/lib.rs', ...[1, 2, 3, 4, 5, 6].map((i) => `crates/wide/src/wide_${i}.rs`)]
                : uid === 'serial'
                  ? ['crates/serial/src/lib.rs', ...[1, 2, 3, 4].map((i) => `crates/serial/src/ser_${i}.rs`)]
                  : ['crates/downstream/src/lib.rs', ...[1, 2, 3].map((i) => `crates/downstream/src/ds_${i}.rs`)];
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              coverage: { checkedFiles, checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('stopped');
      expect(res.stage3?.certifiedUnits).toHaveLength(3);

      // Every remaining `serial` task (ser_2..ser_4) AND `serial`'s Unit Gate MUST launch
      // strictly before ALL 5 queued `wide` Step B leaves (zero priority inversion).
      const serialGateIdx = launchEvents.indexOf('serial:unit-gate-audit');
      const wideLeafIndices = [1, 2, 3, 4, 5, 6]
        .map((i) => launchEvents.indexOf(`wide:wide_${i}`))
        .sort((a, b) => a - b);
      const secondWideLeafIdx = wideLeafIndices[1]!;
      expect(serialGateIdx).toBeGreaterThan(-1);
      expect(launchEvents.indexOf('serial:ser_2')).toBeLessThan(secondWideLeafIdx);
      expect(launchEvents.indexOf('serial:ser_3')).toBeLessThan(secondWideLeafIdx);
      expect(launchEvents.indexOf('serial:ser_4')).toBeLessThan(secondWideLeafIdx);
      expect(serialGateIdx).toBeLessThan(secondWideLeafIdx);
    } finally {
      poolAcquireSpy.mockRestore();
    }
  });

  it('acquires unit worktrees lazily only upon winning a worker slot and releases wide-unit worktree during Step B', async () => {
    const root = await makeTempDir('stage3-worktree-lifecycle');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // `hub` (1 task) -> `queued` (1 task, lower priority than wide leaves if small),
    // alongside `wide` (Step A + 4 leaves).
    // At concurrency=2: `wide` finishes Step A, releases its unit lease BEFORE Step B,
    // occupies both slots with 2 Step B leaves while `hub` finishes and unlocks `queued`.
    // While both `wide` leaves run, `queued` waits in PriorityWorkerPool with ZERO worktrees acquired,
    // and total live worktrees during Step B stays <= concurrency (2).
    const pad = '// pad\n'.repeat(600);
    const files = [
      { path: 'src/hub.c', symbol: 'hub_fn', lines: 50 },
      { path: 'src/queued.c', symbol: 'queued_fn', lines: 50, calls: ['hub_fn'] },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 605 },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 605 },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 605 },
      { path: 'src/w4.c', symbol: 'w4_fn', lines: 605 },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'worktree-lifecycle',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 2000 },
      },
      verification: { sampleRate: 0, maxTaskRetries: 1 },
    });

    let activeWorktrees = 0;
    let activeWideWorktrees = 0;
    let peakWideStepBWorktrees = 0;
    let inStepB = false;
    let stepALeaseReleasedBeforeFirstLeaf = false;
    let stepALeaseReleased = false;
    let firstLeafSeen = false;
    let queuedWaitedBehindTwoLeaves = false;
    let queuedAcquiredWhileTwoLeavesActive = false;
    let activeStepBLeaves = 0;
    let notifyHubPublished!: () => void;
    const hubPublishedPromise = new Promise<void>((r) => {
      notifyHubPublished = r;
    });
    let notifyTwoLeavesActive!: () => void;
    const twoLeavesActivePromise = new Promise<void>((r) => {
      notifyTwoLeavesActive = r;
    });
    let notifyQueuedEnteredPool!: () => void;
    const queuedEnteredPoolPromise = new Promise<void>((r) => {
      notifyQueuedEnteredPool = r;
    });

    const origAcquire = Object.getOwnPropertyDescriptor(FakeWorktreePool.prototype, 'acquire')!
      .value as FakeWorktreePool['acquire'];
    const acquireSpy = vi.spyOn(FakeWorktreePool.prototype, 'acquire').mockImplementation(async function (
      this: FakeWorktreePool,
      commitOid: string,
      opts?: Parameters<FakeWorktreePool['acquire']>[1],
    ) {
      const lease = await origAcquire.call(this, commitOid, opts);
      const id = opts?.leaseId ?? '';
      const isWideLease = id.startsWith('unit-wide-') || id.startsWith('leaf-');
      activeWorktrees += 1;
      if (isWideLease) activeWideWorktrees += 1;
      if (id.startsWith('leaf-')) {
        if (!firstLeafSeen) {
          firstLeafSeen = true;
          stepALeaseReleasedBeforeFirstLeaf = stepALeaseReleased;
        }
        inStepB = true;
        activeStepBLeaves += 1;
        if (activeStepBLeaves === 2) {
          notifyTwoLeavesActive();
        }
      }
      if (id.startsWith('unit-queued-') && activeStepBLeaves >= 2) {
        queuedAcquiredWhileTwoLeavesActive = true;
      }
      if (inStepB && activeStepBLeaves > 0) {
        peakWideStepBWorktrees = Math.max(peakWideStepBWorktrees, activeWideWorktrees);
      }
      const origRelease = lease.release.bind(lease);
      return {
        ...lease,
        release: async () => {
          activeWorktrees -= 1;
          if (isWideLease) activeWideWorktrees -= 1;
          if (id.startsWith('unit-wide-') && !firstLeafSeen) {
            stepALeaseReleased = true;
          }
          if (id.startsWith('leaf-')) {
            activeStepBLeaves -= 1;
          }
          return origRelease();
        },
      };
    });

    const origSubmitUnitBranch = Object.getOwnPropertyDescriptor(
      MergeQueue.prototype,
      'submitUnitBranch',
    )!.value as MergeQueue['submitUnitBranch'];
    const submitSpy = vi
      .spyOn(MergeQueue.prototype, 'submitUnitBranch')
      .mockImplementation(async function (this: MergeQueue, candidate) {
        const res = await origSubmitUnitBranch.call(this, candidate);
        if (candidate.unitId === 'hub') {
          notifyHubPublished();
        }
        return res;
      });

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as Stage3WorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: Stage3WorkerPool,
      priority: Parameters<Stage3WorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      if (priority.workId.startsWith('task:queued:')) {
        // Wait deterministically until `wide` holds BOTH worker slots + leaf worktrees so
        // `queued` is guaranteed to enqueue behind 2 active Step B leaves with 0 worktrees held.
        return awaitBarrier(twoLeavesActivePromise, 'two wide Step B leaves active').then(() => {
          queuedWaitedBehindTwoLeaves = activeStepBLeaves === 2 && this.activeCount === 2;
          const p = origPoolAcquire.call(this, priority, signal);
          notifyQueuedEnteredPool();
          return p;
        });
      }
      return origPoolAcquire.call(this, priority, signal);
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-worktree-lifecycle',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'hub -> queued + wide',
              outputFiles: [],
              units: [
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c', 'src/w4.c'], dependsOn: [] },
                { id: 'hub', name: 'Hub', targetPath: 'crates/hub', sourceFiles: ['src/hub.c'], dependsOn: [] },
                { id: 'queued', name: 'Queued', targetPath: 'crates/queued', sourceFiles: ['src/queued.c'], dependsOn: ['hub'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === `spine:${uid}` || req.taskId === `integrate:${uid}`) {
              if (req.taskId === 'spine:wide') {
                // Let `hub` complete and release slot 2 before `wide` enters Step B so `wide`
                // deterministically occupies BOTH slots with 2 Step B leaves (preventing `hub`
                // from being preempted by higher-priority Step B leaves).
                await awaitBarrier(hubPublishedPromise, 'hub published before wide Step B');
              }
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            if (uid === 'wide') {
              await awaitBarrier(queuedEnteredPoolPromise, 'queued unit entered PriorityWorkerPool');
            }
            const m = /src\/(\w+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'wide';
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('stopped');
      expect(stepALeaseReleasedBeforeFirstLeaf).toBe(true);
      expect(peakWideStepBWorktrees).toBeLessThanOrEqual(2);
      expect(queuedWaitedBehindTwoLeaves).toBe(true);
      expect(queuedAcquiredWhileTwoLeavesActive).toBe(false);
      expect(activeWorktrees).toBe(0);
    } finally {
      poolAcquireSpy.mockRestore();
      submitSpy.mockRestore();
      acquireSpy.mockRestore();
    }
  });

  it.concurrent('does not deadlock at concurrency=1 when a Step B leaf triggers evolveLocalSpine and rebaseUnitStepB repair', async () => {
    const root = await makeTempDir('stage3-concurrency1-no-deadlock');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(400);
    const files = [
      { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 405, calls: ['core_fn'] },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 405, calls: ['core_fn'] },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 405, calls: ['core_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'c1-no-deadlock',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
      },
      verification: { sampleRate: 0, maxTaskRetries: 2 },
    });

    let w1Calls = 0;
    let w2Calls = 0;
    let spineEvoResolved = false;
    let rebaseRepairResolved = false;
    let failNextWipHealthOnce = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-c1-no-deadlock',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'core -> wide',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return implDone('spine:wide', ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'], 'spine');
            }
            if (req.taskId === 'integrate:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\npub mod w1;\npub mod w2;\npub mod w3;\n#[test] fn t() {}\n');
              return implDone('integrate:wide', ['crates/wide/src/lib.rs'], 'integrate');
            }
            if (uid === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return implDone(req.taskId ?? 'core', ['crates/core/src/core.rs'], 'core');
            }
            if (req.prompt.includes('src/w1.c')) {
              w1Calls += 1;
              if (w1Calls === 1) {
                // Triggers evolveLocalSpine -> runBoundedUnitResolver INSIDE concurrency=1 slot
                return {
                  status: 'failed',
                  summary: 'request local spine helper',
                  taskId: req.taskId,
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'need shared spine helper',
                    proposedApi: 'pub(crate) fn spine_helper() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w1.rs', 'pub fn w1_fn(x: i32) -> i32 { x }\n#[test] fn t_w1() {}\n');
              return implDone(req.taskId ?? 'w1', ['crates/wide/src/w1.rs'], 'w1');
            }
            if (req.prompt.includes('src/w2.c')) {
              w2Calls += 1;
              if (w2Calls === 1) {
                // Triggers upstream API evolution -> rebaseUnitStepB -> verifyAndRepairWipUnit -> runBoundedUnitResolver INSIDE concurrency=1 slot
                failNextWipHealthOnce = true;
                return {
                  status: 'failed',
                  summary: 'request upstream core helper',
                  taskId: req.taskId,
                  apiChangeRequest: {
                    targetUnit: 'core',
                    kind: 'additive',
                    reason: 'need upstream helper',
                    proposedApi: 'pub fn core_helper() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w2.rs', 'pub fn w2_fn(x: i32) -> i32 { x }\n#[test] fn t_w2() {}\n');
              return implDone(req.taskId ?? 'w2', ['crates/wide/src/w2.rs'], 'w2');
            }
            await writeTargetFile(req.cwd, 'crates/wide/src/w3.rs', 'pub fn w3_fn(x: i32) -> i32 { x }\n#[test] fn t_w3() {}\n');
            return implDone(req.taskId ?? 'w3', ['crates/wide/src/w3.rs'], 'w3');
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn core_helper() -> i32 { 1 }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'evolved core', resolvedFindingIds: [], unresolvedFindingIds: [], };
            }
            if (req.prompt.includes('Intra-Unit Spine Evolution Request')) {
              spineEvoResolved = true;
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\npub(crate) fn spine_helper() -> i32 { 1 }\n');
              return { status: 'completed', summary: 'evolved local spine', resolvedFindingIds: [], unresolvedFindingIds: [], };
            }
            if (req.prompt.includes('WIP Health Repair Policy')) {
              rebaseRepairResolved = true;
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\npub(crate) fn spine_helper() -> i32 { 2 }\n');
              return { status: 'completed', summary: 'repaired rebased WIP', resolvedFindingIds: [], unresolvedFindingIds: [], };
            }
            return { status: 'completed', summary: 'resolved', resolvedFindingIds: [], unresolvedFindingIds: [], };
          }
          if (req.role === 'auditor') {
            const parity = await makeApiEvolutionFixtureAudit(req, {
              'crates/core/src/core.rs': 'pub fn core_helper() -> i32 { 1 }',
            });
            if (parity) return parity;
            const uid = req.unitId ?? 'wide';
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (
            failNextWipHealthOnce
            && req.cwd.includes('unit-wide-rebase-')
            && req.command.includes('mock-build -p wide')
          ) {
            failNextWipHealthOnce = false;
            return { exitCode: 1, stdout: '', stderr: 'error[E0425]: rebase wip health failure', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(spineEvoResolved).toBe(true);
    expect(rebaseRepairResolved).toBe(true);
  });
});
