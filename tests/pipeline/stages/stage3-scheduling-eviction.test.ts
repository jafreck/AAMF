import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import type { Stage3WorkerPool } from '../../../src/pipeline/stages/stage3/ready-units.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { FakeWorktreePool } from '../../helpers/fake-git-workspace.js';
import { MockAdapter, awaitBarrier, createFakeSourceIndex, createMockSandbox, createStage3Harness, implDone, writeTargetFile } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-scheduling-eviction');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Step B Eviction, Chain-Head Priority & Preempted Lease Release', () => {
  it.concurrent('launches intra-unit Step B chain head ahead of alphabetically-earlier isolated leaves', async () => {
    const root = await makeTempDir('stage3-stepb-intra-priority');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(400);
    const files = [
      { path: 'src/a_iso.c', symbol: 'a_iso_fn', lines: 405 },
      { path: 'src/b_iso.c', symbol: 'b_iso_fn', lines: 405 },
      { path: 'src/c_iso.c', symbol: 'c_iso_fn', lines: 405 },
      { path: 'src/z_head.c', symbol: 'z_head_fn', lines: 405 },
      { path: 'src/z_mid.c', symbol: 'z_mid_fn', lines: 405, calls: ['z_head_fn'] },
      { path: 'src/z_tail.c', symbol: 'z_tail_fn', lines: 405, calls: ['z_mid_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${pad}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'stepb-intra-prio',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 2000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const stepBOrder: string[] = [];
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stepb-intra-prio',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '1 wide unit with chain + isolated leaves',
            outputFiles: [],
            units: [
              { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: files.map((f) => f.path), dependsOn: [] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          if (req.taskId === 'spine:wide' || req.taskId === 'integrate:wide') {
            const libRel = 'crates/wide/src/lib.rs';
            await writeTargetFile(req.cwd, libRel, 'pub fn root() -> i32 { 0 }\n#[test] fn t() {}\n');
            return implDone(req.taskId, [libRel], req.taskId);
          }
          const m = /src\/([a-z]+_[a-z]+)\.c/.exec(req.prompt);
          const stem = m?.[1] ?? 'leaf';
          stepBOrder.push(stem);
          const outRel = `crates/wide/src/${stem}.rs`;
          await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
          return implDone(req.taskId ?? stem, [outRel], stem);
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: {
              checkedFiles: [
                'crates/wide/src/lib.rs',
                'crates/wide/src/a_iso.rs',
                'crates/wide/src/b_iso.rs',
                'crates/wide/src/c_iso.rs',
                'crates/wide/src/z_head.rs',
                'crates/wide/src/z_mid.rs',
                'crates/wide/src/z_tail.rs',
              ],
              checkedSymbols: [],
            },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    // At concurrency=1, the multi-step critical chain prefixes (z_head -> z_mid) win the slot
    // strictly ahead of alphabetically-earlier isolated leaves (a_iso, b_iso, c_iso), after which
    // all remaining equal-weight 1-step terminal leaves tie-break deterministically by workId ASC.
    expect(stepBOrder.slice(0, 2)).toEqual(['z_head', 'z_mid']);
    expect(stepBOrder.slice(2)).toEqual(['a_iso', 'b_iso', 'c_iso', 'z_tail']);
  });

  it('immediately evicts queued Step B sibling leaves on fatal error under contention from a higher-priority unit', async () => {
    const root = await makeTempDir('stage3-stepb-fatal-evict');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const padWide = '// pad\n'.repeat(1000);
    const padHigh = '// pad\n'.repeat(3000);
    const files = [
      // `high` (full wide-unit feeding `down`): Step B has `h_root -> [h_c1, h_c2, h_c3]` so
      // finishing `h_root` enqueues 3 higher-priority leaves atomically BEFORE releasing slot 1.
      { path: 'src/h_root.c', symbol: 'h_root_fn', lines: 3005 },
      { path: 'src/h_c1.c', symbol: 'h_c1_fn', lines: 3005, calls: ['h_root_fn'] },
      { path: 'src/h_c2.c', symbol: 'h_c2_fn', lines: 3005, calls: ['h_root_fn'] },
      { path: 'src/h_c3.c', symbol: 'h_c3_fn', lines: 3005, calls: ['h_root_fn'] },
      { path: 'src/d1.c', symbol: 'd1_fn', lines: 500, calls: ['h_c1_fn'] },
      { path: 'src/d2.c', symbol: 'd2_fn', lines: 500, calls: ['d1_fn'] },
      { path: 'src/d3.c', symbol: 'd3_fn', lines: 500, calls: ['d2_fn'] },
      // `prep` unlocks `wide` once `h_root` already occupies slot 1, so `wide` gets slot 2 (`w1`)
      // and queues `w2, w3, w4` in PriorityWorkerPool cleanly.
      { path: 'src/prep.c', symbol: 'prep_fn', lines: 40 },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 1005, calls: ['prep_fn'] },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 1005, calls: ['prep_fn'] },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 1005, calls: ['prep_fn'] },
      { path: 'src/w4.c', symbol: 'w4_fn', lines: 1005, calls: ['prep_fn'] },
    ];
    for (const f of files) {
      const prefix = f.lines >= 3000 ? padHigh : f.lines >= 1000 ? padWide : '';
      await writeFile(join(sourceDir, f.path), `${prefix}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'stepb-fatal-evict',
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
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let wideUnitSpanId = '';
    let wideUnitFailedWhileHighHeldSlots = false;
    let highChildrenHoldingSlots = 0;
    let notifyHRootEntered!: () => void;
    const hRootEnteredPromise = new Promise<void>((r) => {
      notifyHRootEntered = r;
    });
    let notifyW1Entered!: () => void;
    const w1EnteredPromise = new Promise<void>((r) => {
      notifyW1Entered = r;
    });
    let notifyHighChildEntered!: () => void;
    const highChildEnteredPromise = new Promise<void>((r) => {
      notifyHighChildEntered = r;
    });
    let notifyWideFailed!: () => void;
    const wideFailedPromise = new Promise<void>((r) => {
      notifyWideFailed = r;
    });
    const startedWideLeaves: string[] = [];

    const origStartSpan = Object.getOwnPropertyDescriptor(RunLedger.prototype, 'startSpan')!
      .value as RunLedger['startSpan'];
    const origEndSpan = Object.getOwnPropertyDescriptor(RunLedger.prototype, 'endSpan')!
      .value as RunLedger['endSpan'];
    const startSpy = vi.spyOn(RunLedger.prototype, 'startSpan').mockImplementation(function (this: RunLedger, input) {
      const id = origStartSpan.call(this, input);
      if (input.kind === 'unit' && input.unitId === 'wide') {
        wideUnitSpanId = id;
      }
      return id;
    });
    const endSpy = vi.spyOn(RunLedger.prototype, 'endSpan').mockImplementation(function (this: RunLedger, spanId, input) {
      origEndSpan.call(this, spanId, input);
      if (spanId === wideUnitSpanId && input.status === 'failed') {
        wideUnitFailedWhileHighHeldSlots = highChildrenHoldingSlots > 0;
        notifyWideFailed();
      }
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-stepb-fatal-evict',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'high -> down; prep -> wide',
              outputFiles: [],
              units: [
                { id: 'high', name: 'High', targetPath: 'crates/high', sourceFiles: ['src/h_root.c', 'src/h_c1.c', 'src/h_c2.c', 'src/h_c3.c'], dependsOn: [] },
                { id: 'down', name: 'Down', targetPath: 'crates/down', sourceFiles: ['src/d1.c', 'src/d2.c', 'src/d3.c'], dependsOn: ['high'] },
                { id: 'prep', name: 'Prep', targetPath: 'crates/prep', sourceFiles: ['src/prep.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c', 'src/w4.c'], dependsOn: ['prep'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === 'spine:high') {
              await writeTargetFile(req.cwd, 'crates/high/src/lib.rs', 'pub fn high_spine() -> i32 { 0 }\n#[test] fn t() {}\n');
              return implDone('spine:high', ['crates/high/src/lib.rs'], 'spine:high');
            }
            if (req.taskId === 'integrate:high') {
              await writeTargetFile(req.cwd, 'crates/high/src/lib.rs', 'pub fn high_root() -> i32 { 0 }\n#[test] fn t() {}\n');
              return implDone('integrate:high', ['crates/high/src/lib.rs'], 'integrate:high');
            }
            if (uid === 'prep') {
              // Hold `prep` until `high`'s `h_root` already occupies slot 1 so `wide` takes slot 2 (`w1`)
              await awaitBarrier(hRootEnteredPromise, 'fatal-evict: h_root entered slot 1');
              await writeTargetFile(req.cwd, 'crates/prep/src/prep.rs', 'pub fn prep_fn(x: i32) -> i32 { x }\n#[test] fn t_prep() {}\n');
              return implDone(req.taskId ?? 'prep', ['crates/prep/src/prep.rs'], 'prep');
            }
            if (uid === 'wide') {
              const m = /src\/(\w+)\.c/.exec(req.prompt);
              const stem = m?.[1] ?? 'unknown';
              startedWideLeaves.push(stem);
              notifyW1Entered();
              // Wait until `h_root` finishes and its higher-priority child `h_c1` takes slot 1
              // (with `h_c2` & `h_c3` queued ahead of `w2, w3, w4`), then fail fatally.
              await awaitBarrier(highChildEnteredPromise, 'fatal-evict: high child entered slot 1');
              throw new Error('step-b-leaf-fatal');
            }
            if (uid === 'high') {
              const m = /src\/(\w+)\.c/.exec(req.prompt);
              const stem = m?.[1] ?? 'h';
              if (stem === 'h_root') {
                notifyHRootEntered();
                await awaitBarrier(w1EnteredPromise, 'fatal-evict: w1 entered slot 2');
              } else {
                highChildrenHoldingSlots += 1;
                notifyHighChildEntered();
                try {
                  // Hold BOTH worker slots until `wide` has ALREADY propagated its fatal failure
                  // via immediate queue eviction (without eviction, `wide` stalls behind `high`!)
                  await awaitBarrier(wideFailedPromise, 'fatal-evict: wide propagated fatal failure');
                } finally {
                  highChildrenHoldingSlots -= 1;
                }
              }
              const outRel = `crates/high/src/${stem}.rs`;
              await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
              return implDone(req.taskId ?? stem, [outRel], stem);
            }
            const m = /src\/(\w+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId ?? 'high'}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      await expect(rt.run({ until: 'verified' })).rejects.toThrow(/step-b-leaf-fatal/);
      expect(wideUnitFailedWhileHighHeldSlots).toBe(true);
      expect(startedWideLeaves).toHaveLength(1);
    } finally {
      startSpy.mockRestore();
      endSpy.mockRestore();
    }
  });

  it('admits all ready units without hiding a 3rd higher-priority unit and releases preempted stateful worktrees while waiting', async () => {
    const root = await makeTempDir('stage3-unbounded-admission-preemption');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // Priority layout at concurrency=2:
    // - `gate_opener` (1 task, 100 LOC) -> `urgent` (4 chained tasks x 600 LOC): highest priority.
    // - `low` (4 chained tasks x 200 LOC, stateful): low_1 (~2920) > wide leaf (~2600) > low_2 (~2320).
    // - `wide` (4 disjoint leaves x 1000 LOC, zero-spine wide): leaf (~2600).
    // All 3 roots (`gate_opener`, `low`, `wide`) enter PriorityWorkerPool immediately.
    // When `low_1` finishes while `gate_opener` still holds slot 1, `low` yields at `low_2` to
    // higher-priority `wide` leaf `w1` and releases its stateful worktree while waiting.
    // Then `gate_opener` unlocks `urgent` (a 3rd concurrently active unit alongside `wide` and `low`),
    // which immediately takes slot 1 and completes ahead of `low_2`.
    const files: Array<{ path: string; symbol: string; lines: number; calls?: readonly string[] }> = [];
    const pad100 = '// pad\n'.repeat(100);
    const pad200 = '// pad\n'.repeat(200);
    const pad600 = '// pad\n'.repeat(600);
    const pad1000 = '// pad\n'.repeat(1000);

    await writeFile(join(sourceDir, 'src/open_1.c'), `${pad100}int open_1_fn(int x) { return x; }\n`);
    files.push({ path: 'src/open_1.c', symbol: 'open_1_fn', lines: 105 });

    for (let i = 1; i <= 4; i++) {
      const rel = `src/urg_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad600}int urg_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `urg_${i}_fn`,
        lines: 605,
        calls: i === 1 ? ['open_1_fn'] : [`urg_${i - 1}_fn`],
      });
    }
    for (let i = 1; i <= 4; i++) {
      const rel = `src/low_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad200}int low_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `low_${i}_fn`,
        lines: 205,
        ...(i > 1 ? { calls: [`low_${i - 1}_fn`] } : {}),
      });
    }
    for (let i = 1; i <= 4; i++) {
      const rel = `src/w_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad1000}int w_${i}_fn(int x) { return x; }\n`);
      files.push({ path: rel, symbol: `w_${i}_fn`, lines: 1005 });
    }

    const spec = parseMigrationSpec({
      projectName: 'unbounded-admission-preemption',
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
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const launchOrder: string[] = [];
    let lowActiveWorktrees = 0;
    let lowLeaseAcquires = 0;
    let lowHeldZeroWorktreesWhenWidePreempted = false;
    let low2SawRematerializedLow1 = false;
    let wideLeavesQueued = 0;
    let notifyAllWideQueued!: () => void;
    const allWideQueuedPromise = new Promise<void>((r) => {
      notifyAllWideQueued = r;
    });
    let notifyFirstWideLeafStarted!: () => void;
    const firstWideLeafStartedPromise = new Promise<void>((r) => {
      notifyFirstWideLeafStarted = r;
    });
    let notifyUrgentStarted!: () => void;
    const urgentStartedPromise = new Promise<void>((r) => {
      notifyUrgentStarted = r;
    });
    let firstWideLeafSeen = false;

    const origWorktreeAcquire = Object.getOwnPropertyDescriptor(FakeWorktreePool.prototype, 'acquire')!
      .value as FakeWorktreePool['acquire'];
    const worktreeSpy = vi.spyOn(FakeWorktreePool.prototype, 'acquire').mockImplementation(async function (
      this: FakeWorktreePool,
      commitOid: string,
      opts?: Parameters<FakeWorktreePool['acquire']>[1],
    ) {
      const lease = await origWorktreeAcquire.call(this, commitOid, opts);
      const id = opts?.leaseId ?? '';
      const isLow = id.startsWith('unit-low-');
      if (isLow) {
        lowActiveWorktrees += 1;
        lowLeaseAcquires += 1;
      }
      const origRelease = lease.release.bind(lease);
      return {
        ...lease,
        release: async () => {
          if (isLow) lowActiveWorktrees -= 1;
          return origRelease();
        },
      };
    });

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as Stage3WorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: Stage3WorkerPool,
      priority: Parameters<Stage3WorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      const res = origPoolAcquire.call(this, priority, signal);
      if (priority.workId.startsWith('leaf:wide:')) {
        wideLeavesQueued += 1;
        if (wideLeavesQueued === 4) {
          notifyAllWideQueued();
        }
      }
      return res;
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-unbounded-admission',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'gate_opener -> urgent; low; wide',
              outputFiles: [],
              units: [
                { id: 'gate_opener', name: 'Opener', targetPath: 'crates/gate_opener', sourceFiles: ['src/open_1.c'], dependsOn: [] },
                { id: 'urgent', name: 'Urgent', targetPath: 'crates/urgent', sourceFiles: [1, 2, 3, 4].map((i) => `src/urg_${i}.c`), dependsOn: ['gate_opener'] },
                { id: 'low', name: 'Low', targetPath: 'crates/low', sourceFiles: [1, 2, 3, 4].map((i) => `src/low_${i}.c`), dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: [1, 2, 3, 4].map((i) => `src/w_${i}.c`), dependsOn: [] },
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
            const m = /src\/((?:open|urg|low|w)_\d+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            launchOrder.push(`${uid}:${stem}`);

            if (stem === 'low_1') {
              // Hold `low_1` until `wide` has queued all 4 Step B leaves into PriorityWorkerPool,
              // then finish so `low` hits `unitSlot.yieldTo(low_2, ..., releaseUnitLease)` and is
              // preempted by higher-priority `wide` leaves.
              await awaitBarrier(allWideQueuedPromise, 'preemption: all 4 wide leaves queued');
            } else if (stem === 'open_1') {
              // Hold `gate_opener` on slot 1 until `wide` has preempted `low` on slot 2, then
              // finish so `urgent` becomes the 3rd concurrently active unit alongside `wide` + `low`.
              await awaitBarrier(firstWideLeafStartedPromise, 'preemption: wide preempted low');
            } else if (uid === 'wide' && !firstWideLeafSeen) {
              firstWideLeafSeen = true;
              lowHeldZeroWorktreesWhenWidePreempted = lowActiveWorktrees === 0;
              notifyFirstWideLeafStarted();
              // Hold this `wide` leaf on slot 2 until `urgent` has actually started on slot 1,
              // proving `urgent` was admitted immediately without being hidden behind `wide` + `low`.
              await awaitBarrier(urgentStartedPromise, 'preemption: urgent admitted as 3rd active unit');
            } else if (stem === 'urg_1') {
              notifyUrgentStarted();
            } else if (stem === 'low_2') {
              // After preemption released `low`'s worktree, `ensureUnitLease()` must re-materialize `low_1.rs`
              const prev = await readFile(join(req.cwd, 'crates/low/src/low_1.rs'), 'utf-8').catch(() => '');
              low2SawRematerializedLow1 = prev.includes('pub fn low_1_fn');
            }

            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'low';
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('stopped');
      expect(res.stage3?.certifiedUnits).toHaveLength(4);

      // `low` was preempted between `low_1` and `low_2`, released its worktree while waiting,
      // re-acquired & re-materialized `low_1.rs` on re-admission, and BOTH `wide` leaf 1 AND
      // `urgent` (the 3rd concurrently active unit) ran strictly ahead of `low_2`.
      expect(lowHeldZeroWorktreesWhenWidePreempted).toBe(true);
      expect(lowLeaseAcquires).toBeGreaterThanOrEqual(2);
      expect(low2SawRematerializedLow1).toBe(true);
      expect(lowActiveWorktrees).toBe(0);

      const low2Idx = launchOrder.indexOf('low:low_2');
      const firstWideIdx = Math.min(...[1, 2, 3, 4].map((i) => launchOrder.indexOf(`wide:w_${i}`)));
      const urg1Idx = launchOrder.indexOf('urgent:urg_1');
      expect(firstWideIdx).toBeGreaterThan(-1);
      expect(urg1Idx).toBeGreaterThan(-1);
      expect(firstWideIdx).toBeLessThan(low2Idx);
      expect(urg1Idx).toBeLessThan(low2Idx);
    } finally {
      poolAcquireSpy.mockRestore();
      worktreeSpy.mockRestore();
    }
  });
});
