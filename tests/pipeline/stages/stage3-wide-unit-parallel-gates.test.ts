import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import type { Stage3WorkerPool } from '../../../src/pipeline/stages/stage3/ready-units.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { FakeWorktreePool } from '../../helpers/fake-git-workspace.js';
import { cargoTestReport } from '../../helpers/test-reports.js';
import { MockAdapter, awaitBarrier, createFakeSourceIndex, createMockSandbox, createStage3Harness, implDone, passingTaskAudit, structuredGateFailure, writeTargetFile } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, runWideUnitScenario, cleanup } = createStage3Harness('stage3-wide-unit-parallel-gates');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Wide-Unit Parallel Gate Deferral, Zero-Spine & Draining', () => {
  it('Wide-Unit Step B drains in-flight leaves before releasing unit lease, preserves passing leaf work, skips queued leaves, and stops retries cleanly', async () => {
    const root = await makeTempDir('wide-unit-stepb-drain');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['a', 'b', 'c', 'd', 'e']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-stepb-drain',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build -p {unit}',
          unitTest: 'mock-unit-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const events: string[] = [];
    let stepAUnitLeasePath = '';
    let spineEvoLeasePath = '';
    let spineEvoLeaseCacheDir: string | undefined;
    const leafLeasePaths: string[] = [];
    const origAcquire = Object.getOwnPropertyDescriptor(FakeWorktreePool.prototype, 'acquire')!
      .value as FakeWorktreePool['acquire'];
    const acquireSpy = vi.spyOn(FakeWorktreePool.prototype, 'acquire').mockImplementation(async function (
      this: FakeWorktreePool,
      commitOid: string,
      opts?: Parameters<FakeWorktreePool['acquire']>[1],
    ) {
      const lease = await origAcquire.call(this, commitOid, opts);
      if (opts?.leaseId?.startsWith('unit-wide-spine-evo-')) {
        spineEvoLeasePath = lease.path;
        spineEvoLeaseCacheDir = lease.cacheDir;
        const origRelease = lease.release.bind(lease);
        return {
          ...lease,
          release: async () => {
            events.push('spine-evo-lease-release');
            return origRelease();
          },
        };
      }
      if (opts?.leaseId?.startsWith('unit-wide-')) {
        stepAUnitLeasePath = lease.path;
        const origRelease = lease.release.bind(lease);
        return {
          ...lease,
          release: async () => {
            events.push('step-a-unit-lease-release');
            return origRelease();
          },
        };
      }
      if (opts?.leaseId?.startsWith('leaf-')) {
        leafLeasePaths.push(lease.path);
      }
      return lease;
    });

    let activeReady = 0;
    let releaseActiveReady!: () => void;
    const activeReadyPromise = new Promise<void>((r) => {
      releaseActiveReady = r;
    });
    let releaseSpineEvoEntered!: () => void;
    const spineEvoEnteredPromise = new Promise<void>((r) => {
      releaseSpineEvoEntered = r;
    });
    let releaseLeaf1Failed!: () => void;
    const leaf1FailedPromise = new Promise<void>((r) => {
      releaseLeaf1Failed = r;
    });

    let leaf1Calls = 0;
    let leaf2Calls = 0;
    let leaf3Calls = 0;
    let leaf4Calls = 0;
    let leaf5Calls = 0;
    let leaf2SawIntactLease = false;
    let spineEvoSawIntactLease = false;
    let leaf1TaskId = '';
    let leaf2TaskId = '';
    let leaf4TaskId = '';

    // Hook Step B's shared queue AbortSignal via PriorityWorkerPool.acquire so
    // `leaf1FailedPromise` resolves at the exact synchronous instant `recordStepBFatalError`
    // records Leaf 1's fatal error and aborts queued Step B siblings (zero setTimeout races).
    let stepBAbortHooked = false;
    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as Stage3WorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: Stage3WorkerPool,
      priority: Parameters<Stage3WorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      if (!stepBAbortHooked && signal && priority.workId.startsWith('leaf:wide:')) {
        stepBAbortHooked = true;
        if (signal.aborted) {
          releaseLeaf1Failed();
        } else {
          signal.addEventListener('abort', () => releaseLeaf1Failed(), { once: true });
        }
      }
      return origPoolAcquire.call(this, priority, signal);
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-wide-stepb-drain',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [
          { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
          { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
          { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['fn_b'] },
          { path: 'src/d.c', symbol: 'fn_d', lines: 400 },
          { path: 'src/e.c', symbol: 'fn_e', lines: 400 },
        ]),
        sandbox: createMockSandbox(
          async (req) => {
            if (req.role === 'architect') {
              return {
                status: 'completed',
                summary: '1 wide unit',
                outputFiles: [],
                units: [
                  {
                    id: 'wide',
                    name: 'Wide',
                    targetPath: 'crates/wide',
                    sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c', 'src/e.c'],
                    dependsOn: [],
                  },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              };
            }
            if (req.role === 'implementer') {
              if (req.taskId === 'spine:wide') {
                await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\n');
                await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', '// SPINE_V1\npub struct Spine;\n');
                return {
                  status: 'completed',
                  summary: 'spine',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'],
                  testFiles: [],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 1 (a.c): waits until all 4 concurrent leaves start & Leaf 5 enters evolveLocalSpine, then fails fatally
              if (req.prompt.includes('src/a.c')) {
                leaf1Calls += 1;
                leaf1TaskId = req.taskId ?? '';
                if (leaf1Calls === 1) {
                  activeReady += 1;
                  if (activeReady === 4) releaseActiveReady();
                  await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf1)');
                  await awaitBarrier(spineEvoEnteredPromise, 'stepb drain: spine evo entered');
                }
                await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// ALWAYS_FAIL_LEAF1\npub fn fn_a() {}\n');
                return {
                  status: 'completed',
                  summary: 'a fail',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/a.rs'],
                  testFiles: [],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 2 (b.c): in-flight passing attempt; finishes AFTER Leaf 1 fails and persists to unit-wip
              if (req.prompt.includes('src/b.c')) {
                leaf2Calls += 1;
                leaf2TaskId = req.taskId ?? '';
                activeReady += 1;
                if (activeReady === 4) releaseActiveReady();
                await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf2)');
                await awaitBarrier(leaf1FailedPromise, 'stepb drain: leaf1 failure recorded (leaf2)');
                leaf2SawIntactLease = existsSync(req.cwd);
                await writeTargetFile(req.cwd, 'crates/wide/src/b.rs', '// LEAF_B_SAVED\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
                events.push('leaf2-returning-pass');
                return {
                  status: 'completed',
                  summary: 'b ok',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/b.rs'],
                  testFiles: ['crates/wide/src/b.rs'],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 3 (c.c): depends on b.c -> must NEVER start once Leaf 1 has failed!
              if (req.prompt.includes('src/c.c')) {
                leaf3Calls += 1;
                return { status: 'completed', summary: 'c', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
              }

              // Leaf 4 (d.c): in-flight attempt 1 fails AFTER Leaf 1 fails -> must NOT start attempt 2!
              if (req.prompt.includes('src/d.c')) {
                leaf4Calls += 1;
                leaf4TaskId = req.taskId ?? '';
                if (leaf4Calls === 1) {
                  activeReady += 1;
                  if (activeReady === 4) releaseActiveReady();
                  await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf4)');
                  await awaitBarrier(leaf1FailedPromise, 'stepb drain: leaf1 failure recorded (leaf4)');
                }
                await writeTargetFile(req.cwd, 'crates/wide/src/d.rs', '// FAIL_LEAF4_ATTEMPT1\npub fn fn_d() {}\n');
                events.push(`leaf4-attempt-${leaf4Calls}`);
                return {
                  status: 'completed',
                  summary: 'd fail 1',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/d.rs'],
                  testFiles: [],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 5 (e.c): starts evolveLocalSpine BEFORE Leaf 1 fails; resolver runs on unit lease.path while Leaf 1 fails
              leaf5Calls += 1;
              if (leaf5Calls === 1) {
                activeReady += 1;
                if (activeReady === 4) releaseActiveReady();
                await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf5)');
                return {
                  status: 'needs-review',
                  summary: 'e requests local spine evolution',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'Expose shared helper on spine',
                    proposedApi: 'pub(crate) fn drain_helper() -> i32',
                  },
                };
              }
              return { status: 'completed', summary: 'e attempt 2', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.role === 'resolver') {
              // Inside evolveWideUnitSpine running on unit lease.path!
              releaseSpineEvoEntered();
              await awaitBarrier(leaf1FailedPromise, 'stepb drain: leaf1 failure recorded (spine-evo)');
              spineEvoSawIntactLease =
                existsSync(req.cwd)
                && req.cwd === spineEvoLeasePath
                && (spineEvoLeaseCacheDir === undefined || existsSync(spineEvoLeaseCacheDir));
              await writeTargetFile(
                req.cwd,
                'crates/wide/src/spine.rs',
                '// SPINE_V2_DRAIN\npub struct Spine;\npub(crate) fn drain_helper() -> i32 { 1 }\n',
              );
              events.push('spine-evo-completed');
              return {
                status: 'completed',
                summary: 'evolved spine during drain',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/wide/src/spine.rs'],
              };
            }
            if (req.role === 'auditor' && req.taskId) return passingTaskAudit;
            return { status: 'completed', summary: 'ok', outputFiles: [] };
          },
          async (req) => {
            if (req.command.includes('mock-unit-build -p wide')) {
              const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
              if (aRs.includes('ALWAYS_FAIL_LEAF1')) {
                return { exitCode: 1, stdout: '', stderr: 'error[E0001]: leaf1_fatal_error', durationMs: 2, timedOut: false };
              }
              const dRs = await readFile(join(req.cwd, 'crates/wide/src/d.rs'), 'utf-8').catch(() => '');
              if (dRs.includes('FAIL_LEAF4_ATTEMPT1')) {
                return { exitCode: 1, stdout: '', stderr: 'error[E0004]: leaf4_attempt1_error', durationMs: 2, timedOut: false };
              }
            }
            return undefined;
          },
        ),
      });

      let thrownErr: unknown;
      try {
        await rt.run({ until: 'unit:wide' });
      } catch (err) {
        thrownErr = err;
      }
      expect(thrownErr).toBeInstanceOf(Error);
      expect((thrownErr as Error).message).toContain(`Task "${leaf1TaskId}"`);
      expect((thrownErr as Error).message).not.toContain(`Task "${leaf4TaskId}"`);
    } finally {
      poolAcquireSpy.mockRestore();
      acquireSpy.mockRestore();
    }

    // (a) Unit lease.path & cacheDir remained intact while Leaf 2 and in-flight evolveLocalSpine finished
    expect(leaf2SawIntactLease).toBe(true);
    expect(spineEvoSawIntactLease).toBe(true);

    // (b) Leaf 2's passing work and evolved spine both persisted durably to unit-wip
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-stepb-drain' });
    try {
      const planHash = ledger.getRunMeta()!.planHash;
      const wip = await gitRepo.loadUnitWip('wide', { generation: 0, planHash }, ledger);
      expect(wip).toBeDefined();
      expect(wip!.state.completedTaskIds).toContain(leaf2TaskId);
      const wipEntries = await gitRepo.readTreeEntries(wip!.treeOid);
      expect(await gitRepo.readBlob(wipEntries.get('crates/wide/src/b.rs')!.oid)).toContain('LEAF_B_SAVED');
      expect(await gitRepo.readBlob(wipEntries.get('crates/wide/src/spine.rs')!.oid)).toContain('SPINE_V2_DRAIN');

      // (c) Queued/dependent Leaf 3 NEVER started
      expect(leaf3Calls).toBe(0);

      // (d) In-flight Leaf 4 stopped after attempt 1 without starting attempt 2 (and Leaf 5 stopped before attempt 2)
      expect(leaf4Calls).toBe(1);
      expect(leaf5Calls).toBe(1);
      const leaf4Attempt = ledger.getLatestAttempt(leaf4TaskId, 0);
      expect(leaf4Attempt?.status).toBe('failed');
    } finally {
      ledger.close();
    }

    // (e) Step A unit lease was released BEFORE Step B ran, while spine-evo's short-lived lease
    // stayed intact until spine-evo completed and all worktrees were cleaned up on drain.
    const stepAReleaseIdx = events.indexOf('step-a-unit-lease-release');
    const spineEvoReleaseIdx = events.indexOf('spine-evo-lease-release');
    expect(stepAReleaseIdx).toBe(0);
    expect(spineEvoReleaseIdx).toBeGreaterThan(-1);
    expect(events.indexOf('spine-evo-completed')).toBeLessThan(spineEvoReleaseIdx);
    expect(existsSync(stepAUnitLeasePath)).toBe(false);
    expect(existsSync(spineEvoLeasePath)).toBe(false);
    for (const lp of leafLeasePaths) {
      expect(existsSync(lp)).toBe(false);
    }
  });

  it.concurrent('executes mid-sized disjoint parallel units concurrently in Zero-Spine Parallel Leaf Mode without Step A or Step C LLM calls when deterministic integration passes', async () => {
    const root = await makeTempDir('zero-spine-parallel');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/p1.c'), 'int p1(void) { return 1; }\n');
    await writeFile(join(sourceDir, 'src/p2.c'), 'int p2(void) { return 2; }\n');
    await writeFile(join(sourceDir, 'src/p3.c'), 'int p3(void) { return 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'zero-spine-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, coalesceSmallTasks: false, confinement: { enabled: false } },
    });

    const seenTaskIds: string[] = [];
    let activeLeaves = 0;
    let maxConcurrentLeaves = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => { releaseBarrier = r; });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-zero-spine-demo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/p1.c', symbol: 'p1', lines: 1200 },
        { path: 'src/p2.c', symbol: 'p2', lines: 1200 },
        { path: 'src/p3.c', symbol: 'p3', lines: 1200 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'proto unit',
            outputFiles: [],
            units: [{ id: 'proto', name: 'Proto', targetPath: 'crates/proto', sourceFiles: ['src/p1.c', 'src/p2.c', 'src/p3.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          if (req.taskId) seenTaskIds.push(req.taskId);
          activeLeaves += 1;
          maxConcurrentLeaves = Math.max(maxConcurrentLeaves, activeLeaves);
          if (activeLeaves >= 2) releaseBarrier();
          await Promise.race([barrier, new Promise((r) => setTimeout(r, 300))]);
          activeLeaves -= 1;
          const stem = req.prompt.includes('src/p1.c') ? 'p1' : req.prompt.includes('src/p2.c') ? 'p2' : 'p3';
          await writeTargetFile(req.cwd, `crates/proto/src/${stem}.rs`, `pub fn ${stem}() -> i32 { 1 }\n#[test] fn t_${stem}() {}\n`);
          return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [`crates/proto/src/${stem}.rs`], testFiles: [`crates/proto/src/${stem}.rs`], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/proto/src/p1.rs', 'crates/proto/src/p2.rs', 'crates/proto/src/p3.rs'], checkedSymbols: ['p1', 'p2', 'p3'] }, findings: [] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:proto' });
    expect(res.status).toBe('stopped');
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'proto')?.status).toBe('certified');
    expect(maxConcurrentLeaves).toBeGreaterThanOrEqual(2);
    expect(seenTaskIds.some((id) => id.startsWith('spine:'))).toBe(false);
    expect(seenTaskIds.some((id) => id.startsWith('integrate:'))).toBe(false);
    expect(seenTaskIds).toHaveLength(3);
  });

  it.concurrent('runs scoped task-lint with relaxed dead_code on Step A/B, defers Step B task-lint on pre-existing sibling lint debt, and allows legitimate leaf spine requests mentioning the leaf in reason', async () => {
    const root = await makeTempDir('task-lint-and-selfref-prose');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), '/* a */\nint fn_a(void) { return 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), '/* b */\nint fn_b(void) { return 2; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), '/* c */\nint fn_c(void) { return 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'task-lint-probe',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          lint: 'cargo clippy --workspace --all-targets -- -D warnings',
        },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
    });

    const seenClippyCommands: string[] = [];
    let spineEvoCalls = 0;
    let leafACalls = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-task-lint-probe',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide',
              outputFiles: [],
              units: [{ id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PREEXISTING_SPINE_LINT\npub struct Spine;\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod a; pub mod b; pub mod c;\npub struct Spine;\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'int', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/a.c')) {
              leafACalls += 1;
              if (leafACalls === 1) {
                // Legitimate request mentioning a.rs in reason prose only (no wiring intent) -> MUST NOT be falsely rejected!
                return {
                  status: 'needs-review',
                  summary: 'request spine helper',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'a.rs needs pub(crate) Spine::shared_val() helper for parity',
                    proposedApi: 'pub(crate) fn shared_val(&self) -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', 'pub fn fn_a() -> i32 { 1 }\n#[test] fn ta() {}\n');
              return { status: 'completed', summary: 'a', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
            await writeTargetFile(req.cwd, `crates/wide/src/${stem}.rs`, `pub fn fn_${stem}() -> i32 { 1 }\n#[test] fn t_${stem}() {}\n`);
            return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [`crates/wide/src/${stem}.rs`], testFiles: [`crates/wide/src/${stem}.rs`], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            spineEvoCalls += 1;
            await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PREEXISTING_SPINE_LINT\npub struct Spine;\nimpl Spine { pub(crate) fn shared_val(&self) -> i32 { 1 } }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'evolved spine', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/lib.rs'] };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['Spine'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('cargo clippy')) {
            seenClippyCommands.push(req.command);
            const libRs = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
            const hasLeaf =
              existsSync(join(req.cwd, 'crates/wide/src/a.rs'))
              || existsSync(join(req.cwd, 'crates/wide/src/b.rs'))
              || existsSync(join(req.cwd, 'crates/wide/src/c.rs'));
            // Simulate pre-existing spine lint debt after spine merges (visible during Step B leaves + base probe)
            if (libRs.includes('PREEXISTING_SPINE_LINT') && (hasLeaf || seenClippyCommands.length > 1)) {
              return structuredGateFailure({ id: 'clippy-style', filePath: 'crates/wide/src/lib.rs', line: 3, message: 'clippy::style in pre-existing spine' });
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    // Legitimate prose mentioning a.rs in reason was NOT falsely rejected at $0
    expect(spineEvoCalls).toBe(1);
    // Step A and Step B task-lint commands relaxed dead_code; integrate/unit-lint kept strict dead_code
    expect(seenClippyCommands.some((c) => c.includes('-p wide') && c.includes('-A dead_code'))).toBe(true);
    expect(seenClippyCommands.some((c) => c.includes('-p wide') && !c.includes('-A dead_code'))).toBe(true);
  });

  it.concurrent('pre-wires Wide-Unit Step B leaf worktrees before implementer launch, strips untouched transient wiring, and still rejects unauthorized unowned edits', async () => {
    let planAttempt = 0;
    let planSawPrewiredLibAndSubMod = false;
    let planSawPrewiringPolicyPrompt = false;
    let planAttempt2SawPathViolation = false;
    let wipLibStayedCleanAfterLeafMerge = false;

    const res = await runWideUnitScenario({
      label: 'stepb-prewire',
      files: [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        {
          path: 'src/heap/plan.c',
          symbol: 'fn_plan',
          code: 'int fn_plan(int x) { return x; }\nint fn_sweep(int x) { return x; }\n',
          lines: 400,
          calls: ['fn_a'],
        },
      ],
      submoduleSplits: {
        'src/heap/plan.c': [
          { targetPath: 'crates/gc/src/heap/plan.rs', startLine: 1, endLine: 401, symbols: ['fn_plan'] },
          { targetPath: 'crates/gc/src/heap/sweep.rs', startLine: 402, endLine: 410 },
        ],
      },
      async onImplementer(req, { targetDir, stateDir, runId }) {
        if (req.taskId === 'spine:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', '// SPINE_ROOT\npub struct Spine;\n#[test] fn t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:gc') {
          const wipRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId });
          const wipCommit =
            (await wipRepo.getRef(wipRepo.unitWipRef('gc', 1)))
            ?? (await wipRepo.getRef(wipRepo.unitWipRef('gc', 0)));
          if (wipCommit) {
            const entries = await wipRepo.readTreeEntries(await wipRepo.getCommitTree(wipCommit));
            const libEntry = entries.get('crates/gc/src/lib.rs');
            const libBlob = libEntry ? await wipRepo.readBlob(libEntry.oid) : '';
            wipLibStayedCleanAfterLeafMerge =
              libBlob.includes('// SPINE_ROOT')
              && !libBlob.includes('pub mod heap;')
              && !entries.has('crates/gc/src/heap/mod.rs');
          }
          return implDone(req.taskId, [], 'integrate');
        }
        if (req.prompt.includes('You own `crates/gc/src/heap/sweep.rs`')) {
          await writeTargetFile(req.cwd, 'crates/gc/src/heap/sweep.rs', 'pub fn fn_sweep(x: i32) -> i32 { x }\n#[test] fn t_sweep() {}\n');
          return implDone(req.taskId, ['crates/gc/src/heap/sweep.rs'], 'sweep');
        }
        if (req.prompt.includes('You own `crates/gc/src/heap/plan.rs`')) {
          planAttempt += 1;
          const libRs = await readFile(join(req.cwd, 'crates/gc/src/lib.rs'), 'utf-8');
          const heapModRs = await readFile(join(req.cwd, 'crates/gc/src/heap/mod.rs'), 'utf-8').catch(() => '');
          if (planAttempt === 1 && libRs.includes('pub mod a;') && libRs.includes('pub mod heap;') && heapModRs.includes('pub mod plan;')) {
            planSawPrewiredLibAndSubMod = true;
          }
          if (req.prompt.includes('already temporarily wired in this worktree') && req.prompt.includes('Do NOT edit or format root barrel or manifest files')) {
            planSawPrewiringPolicyPrompt = true;
          }
          await writeTargetFile(req.cwd, 'crates/gc/src/heap/plan.rs', 'pub fn fn_plan(x: i32) -> i32 { crate::a::fn_a(x) }\n#[test] fn t_plan() {}\n');
          if (planAttempt === 1) {
            await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', `${libRs}\n// UNAUTHORIZED_EDIT\n`);
            return implDone(req.taskId, ['crates/gc/src/heap/plan.rs'], 'illegal edit');
          }
          if (req.prompt.includes('Task edited files outside allowed paths')) planAttempt2SawPathViolation = true;
          return implDone(req.taskId, ['crates/gc/src/heap/plan.rs'], 'plan clean');
        }
        const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
        await writeTargetFile(req.cwd, `crates/gc/src/${stem}.rs`, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
        return implDone(req.taskId, [`crates/gc/src/${stem}.rs`], stem);
      },
    });

    expect(res.status).toBe('stopped');
    expect(planAttempt).toBe(2);
    expect(planSawPrewiredLibAndSubMod).toBe(true);
    expect(planSawPrewiringPolicyPrompt).toBe(true);
    expect(planAttempt2SawPathViolation).toBe(true);
    expect(wipLibStayedCleanAfterLeafMerge).toBe(true);
  });

  it.concurrent.each([false, true])('probes Step B test races without accepting drift from a leaf-scoped probe (%s)', async mutateScopedProbe => {
    let leafACalls = 0;
    let leafBCalls = 0;
    let leafCCalls = 0;
    let integrateCalls = 0;
    let leafBSawIntraLeafRaceDiag = false;
    let leafCSawSerialProbeOutput = false;
    let integrateAttempt1SawDeferredRaceNotes = false;
    let integrateAttempt2SawOwnParallelRaceDiag = false;
    const seenTestCommands: string[] = [];

    const run = runWideUnitScenario({
      label: mutateScopedProbe ? 'mutating-scoped-probe' : 'parallel-test-race',
      offlineVerify: false,
      commands: {
        build: 'cargo build --workspace',
        test: 'cargo test --workspace',
        unitBuild: 'cargo build -p {unit}',
        unitTest: 'cargo test -p {unit}',
        ...(mutateScopedProbe ? { lint: 'true' } : {}),
      },
      async onImplementer(req) {
        if (req.taskId === 'spine:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', '// UNLOCKED_SPINE_WRITE_WATCH\npub struct Spine;\n#[test] fn spine_t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:gc') {
          integrateCalls += 1;
          if (integrateCalls === 1) {
            if (req.prompt.includes('Deferred Cross-Module Parallel Test Races') && req.prompt.includes('crates/gc/src/a.rs')) {
              integrateAttempt1SawDeferredRaceNotes = true;
            }
            return implDone(req.taskId, [], 'int v1');
          }
          if (req.prompt.includes('Parallel test-isolation race in unit "gc"') && req.prompt.includes('--test-threads=1')) {
            integrateAttempt2SawOwnParallelRaceDiag = true;
          }
          const libRs = await readFile(join(req.cwd, 'crates/gc/src/lib.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', libRs.replace('UNLOCKED_SPINE_WRITE_WATCH', 'MUTEX_GUARDED_SPINE_WRITE_WATCH'));
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'int v2');
        }
        if (req.prompt.includes('src/a.c')) {
          leafACalls += 1;
          await writeTargetFile(req.cwd, 'crates/gc/src/a.rs', '// CROSS_MODULE_RACE_A\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return implDone(req.taskId, ['crates/gc/src/a.rs'], 'leaf a');
        }
        if (req.prompt.includes('src/b.c')) {
          leafBCalls += 1;
          if (leafBCalls === 1) {
            await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// INTRA_LEAF_RACE_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
            return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b racy');
          }
          if (req.prompt.includes('Parallel test-isolation race inside leaf') && req.prompt.includes('b::')) {
            leafBSawIntraLeafRaceDiag = true;
          }
          await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// CLEAN_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
          return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b fixed');
        }
        leafCCalls += 1;
        if (leafCCalls === 1) {
          await writeTargetFile(req.cwd, 'crates/gc/src/c.rs', '// DET_FAIL_C\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
          return implDone(req.taskId, ['crates/gc/src/c.rs'], 'leaf c buggy');
        }
        if (req.prompt.includes('SERIAL_ASSERTION_LEFT_EQ_RIGHT')) leafCSawSerialProbeOutput = true;
        await writeTargetFile(req.cwd, 'crates/gc/src/c.rs', '// CLEAN_C\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
        return implDone(req.taskId, ['crates/gc/src/c.rs'], 'leaf c fixed');
      },
      async onExec(req) {
        if (!req.command.includes('cargo test')) return undefined;
        seenTestCommands.push(req.command);
        const isSerial = req.command.includes('--test-threads=1');
        const isScoped = req.command.includes('--lib -- ');
        const readSrc = (f: string) => readFile(join(req.cwd, `crates/gc/src/${f}`), 'utf-8').catch(() => '');
        const [libRs, aRs, bRs, cRs] = await Promise.all([readSrc('lib.rs'), readSrc('a.rs'), readSrc('b.rs'), readSrc('c.rs')]);
        if (mutateScopedProbe && aRs.includes('CROSS_MODULE_RACE_A') && req.command.includes('--lib -- a::')) {
          await writeTargetFile(req.cwd, 'crates/gc/src/a.rs', aRs.replace('{ x }', '{ 0 }'));
        }
        if (cRs.includes('DET_FAIL_C')) {
          return isSerial
            ? { exitCode: 101, stdout: "thread 'c::tc' panicked at SERIAL_ASSERTION_LEFT_EQ_RIGHT\ntest result: FAILED. 1 passed; 1 failed; 0 ignored;\n", stderr: '', durationMs: 2, timedOut: false }
            : { exitCode: 138, stdout: '', stderr: "process didn't exit successfully (signal: 10, SIGBUS)", durationMs: 2, timedOut: false };
        }
        if (bRs.includes('INTRA_LEAF_RACE_B')) {
          if (isSerial) return { exitCode: 0, stdout: cargoTestReport(3), stderr: '', durationMs: 2, timedOut: false };
          return { exitCode: req.command.includes('--lib -- b::') ? 101 : 138, stdout: 'leaf b parallel race failure\n', stderr: 'signal: 10, SIGBUS', durationMs: 2, timedOut: false };
        }
        if (libRs.includes('UNLOCKED_SPINE_WRITE_WATCH') && aRs.includes('CROSS_MODULE_RACE_A') && !isSerial && !isScoped) {
          return { exitCode: 138, stdout: '', stderr: "process didn't exit successfully (signal: 10, SIGBUS)", durationMs: 2, timedOut: false };
        }
        return { exitCode: 0, stdout: cargoTestReport(4), stderr: '', durationMs: 2, timedOut: false };
      },
    });

    if (mutateScopedProbe) {
      await expect(run).rejects.toThrow(/after gate 'leaf-parallel-test-probe:[^']+'.*crates\/gc\/src\/a\.rs/);
      return;
    }
    await expect(run).resolves.toMatchObject({ status: 'stopped' });
    expect(leafACalls).toBe(1);
    expect(leafBCalls).toBe(2);
    expect(leafBSawIntraLeafRaceDiag).toBe(true);
    expect(leafCCalls).toBe(2);
    expect(leafCSawSerialProbeOutput).toBe(true);
    expect(integrateCalls).toBe(2);
    expect(integrateAttempt1SawDeferredRaceNotes).toBe(true);
    expect(integrateAttempt2SawOwnParallelRaceDiag).toBe(true);
    expect(seenTestCommands.some((c) => c.includes('cargo test -p gc -- --test-threads=1'))).toBe(true);
    expect(seenTestCommands.some((c) => c.includes('cargo test -p gc --lib -- a::'))).toBe(true);
    expect(seenTestCommands.some((c) => c.includes('cargo test -p gc --lib -- b::'))).toBe(true);
  });

  it.concurrent.each([false, true])('uses baseline lint for deferral only if the probe preserves the baseline (%s)', async mutateBaseline => {
    let leafACalls = 0;
    let leafBCalls = 0;
    let leafBSawOwnLintError = false;

    const run = runWideUnitScenario({
      label: mutateBaseline ? 'mutating-lint-baseline' : 'compose-deferrals',
      offlineVerify: false,
      commands: {
        build: 'cargo build --workspace',
        test: 'cargo test --workspace',
        unitBuild: 'cargo build -p {unit}',
        unitTest: 'cargo test -p {unit}',
        lint: 'cargo clippy --workspace -- -D warnings',
      },
      async onImplementer(req) {
        if (req.taskId === 'spine:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', '// BASE_LINT_AND_RACE\npub struct Spine;\n#[test] fn spine_t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:gc') {
          const libRs = await readFile(join(req.cwd, 'crates/gc/src/lib.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', libRs.replace('BASE_LINT_AND_RACE', 'CLEAN_SPINE'));
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'integrate');
        }
        if (req.prompt.includes('src/a.c')) {
          leafACalls += 1;
          await writeTargetFile(req.cwd, 'crates/gc/src/a.rs', '// CROSS_RACE_AND_BASE_LINT\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return implDone(req.taskId, ['crates/gc/src/a.rs'], 'leaf a');
        }
        if (req.prompt.includes('src/b.c')) {
          leafBCalls += 1;
          if (leafBCalls === 1) {
            await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// CROSS_RACE_AND_OWN_LINT\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
            return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b lint err');
          }
          if (req.prompt.includes('LEAF_B_OWN_CLIPPY_ERROR')) leafBSawOwnLintError = true;
          await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// CLEAN_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
          return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b fixed');
        }
        await writeTargetFile(req.cwd, 'crates/gc/src/c.rs', 'pub fn fn_c(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
        return implDone(req.taskId, ['crates/gc/src/c.rs'], 'leaf c');
      },
      async onExec(req) {
        const readSrc = (f: string) => readFile(join(req.cwd, `crates/gc/src/${f}`), 'utf-8').catch(() => '');
        const [libRs, aRs, bRs] = await Promise.all([readSrc('lib.rs'), readSrc('a.rs'), readSrc('b.rs')]);
        if (req.command.includes('cargo test')) {
          const isProbe = req.command.includes('--test-threads=1') || req.command.includes('--lib -- ');
          if (libRs.includes('BASE_LINT_AND_RACE') && (aRs.includes('CROSS_RACE_AND_BASE_LINT') || bRs.includes('CROSS_RACE_AND_OWN_LINT')) && !isProbe) {
            return { exitCode: 138, stdout: '', stderr: 'signal: 10, SIGBUS', durationMs: 2, timedOut: false };
          }
          return { exitCode: 0, stdout: cargoTestReport(3), stderr: '', durationMs: 2, timedOut: false };
        }
        if (req.command.includes('cargo clippy')) {
          if (bRs.includes('CROSS_RACE_AND_OWN_LINT')) {
            return structuredGateFailure({ id: 'leaf-b', filePath: 'crates/gc/src/b.rs', line: 1, message: 'LEAF_B_OWN_CLIPPY_ERROR' });
          }
          if (libRs.includes('BASE_LINT_AND_RACE') && !bRs.includes('CLEAN_B') && leafACalls === 1 && leafBCalls === 0) {
            if (mutateBaseline && aRs === '') {
              await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', 'pub struct MutatedBaseline;\n');
            }
            return structuredGateFailure({ id: 'base-debt', filePath: 'crates/gc/src/lib.rs', line: 2, message: 'pre-existing base spine clippy debt' });
          }
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 2, timedOut: false };
        }
        return undefined;
      },
    });

    if (mutateBaseline) {
      await expect(run).rejects.toThrow(/after gate 'base-lint-probe:[^']+'.*crates\/gc\/src\/lib\.rs/);
      return;
    }
    await expect(run).resolves.toMatchObject({ status: 'stopped' });
    expect(leafACalls).toBe(1);
    expect(leafBCalls).toBe(2);
    expect(leafBSawOwnLintError).toBe(true);
  });

  it.concurrent('rejects unit certification when a unit gate command mutates the executable tree', async () => {
    let integratedBuilds = 0;
    const run = runWideUnitScenario({
      label: 'mutating-unit-build',
      async onImplementer(req) {
        if (req.taskId === 'spine:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', 'pub struct Spine;\n#[test] fn t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', '// INTEGRATED\npub struct Spine;\n#[test] fn t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'integrate');
        }
        const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
        await writeTargetFile(req.cwd, `crates/gc/src/${stem}.rs`, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
        return implDone(req.taskId, [`crates/gc/src/${stem}.rs`], stem);
      },
      async onExec(req) {
        const libRs = await readFile(join(req.cwd, 'crates/gc/src/lib.rs'), 'utf-8').catch(() => '');
        if (!libRs.includes('INTEGRATED')) return undefined;
        if (req.command.includes('mock-build') && ++integratedBuilds === 2) {
          await writeTargetFile(req.cwd, 'crates/gc/src/generated.rs', 'pub fn generated() {}\n');
        }
        if (req.command.includes('mock-test') && !existsSync(join(req.cwd, 'crates/gc/src/generated.rs')) && integratedBuilds >= 2) {
          return { exitCode: 101, stdout: '', stderr: 'needs generated.rs', durationMs: 2, timedOut: false };
        }
        return undefined;
      },
    });

    await expect(run).rejects.toThrow(/after gate 'unit-build:gc'.*crates\/gc\/src\/generated\.rs/);
  });

  it.concurrent('loads unit WIP without optional parallel test race notes', async () => {
    const root = await makeTempDir('wip-resume-backcompat');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await writeTargetFile(targetDir, 'README.md', 'init\n');

    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-backcompat' });
    const init = await repo.initIntegration({ planHash: 'plan-abc' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-wip-backcompat', planHash: 'plan-abc', activeCommit: init.commitOid });
    const saved = await repo.saveUnitWip({
      ledger,
      expectedOldCommit: '',
      state: {
        version: 1,
        runId: 'run-wip-backcompat',
        generation: 0,
        planHash: 'plan-abc',
        unitId: 'clr-gc',
        mode: 'wide-unit',
        forkCommit: init.commitOid,
        forkTreeOid: init.treeOid,
        completedTaskIds: ['leaf-1', 'leaf-2'],
        spineDone: true,
        integrateDone: false,
        wiringDeltas: [],
        dischargedObligationIds: [],
        updatedAt: new Date().toISOString(),
      },
      treeOid: init.treeOid,
    });
    const loaded = await repo.loadUnitWip('clr-gc', { generation: 0, planHash: 'plan-abc' }, ledger);
    ledger.close();
    expect(loaded?.commitOid).toBe(saved.commitOid);
    expect(loaded?.state.completedTaskIds).toEqual(['leaf-1', 'leaf-2']);
    expect(loaded?.state.parallelTestRaceNotes).toBeUndefined();
  });
});
