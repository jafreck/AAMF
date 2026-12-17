import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox, createStage3Harness, writeTargetFile, type MockReq } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-wide-unit-core');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Wide-Unit Mode Spine, Parallel Leaves & Step C Integration', () => {
  it.concurrent('runs Wide-Unit Mode (JIT Spine -> Parallel Leaf Sub-Branches via UnitLocalMergeQueue -> Final Integration) + Progressive Oracle Slice', async () => {
    const root = await makeTempDir('wide-unit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const name of ['a', 'b', 'c']) {
      await writeFile(join(sourceDir, `src/${name}.c`), `int fn_${name}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-unit-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      oracle: {
        sliceCommands: { engine: 'mock-slice-oracle {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        // Configure wide-unit threshold to trigger cleanly on 3 parallel 400-line tasks (1200 total)
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    const events: string[] = [];
    let sliceOracleRan = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide',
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
              summary: 'wide engine unit',
              outputFiles: [],
              units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
              patterns: '# Patterns',
              charter: '# Charter\n- Engine invariants',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            events.push(req.taskId ?? 'unknown');
            if (req.taskId === 'spine:engine') {
              await writeTargetFile(req.cwd, 'crates/engine/src/spine.rs', 'pub struct EngineState;\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/engine/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:engine') {
              await writeTargetFile(req.cwd, 'crates/engine/src/lib.rs', 'pub mod spine;\npub mod a;\npub mod b;\npub mod c;\n');
              return { status: 'completed', summary: 'integrated', taskId: req.taskId, implementedFiles: ['crates/engine/src/lib.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() { assert_eq!(fn_${stem}(1), 1); }\n`);
            return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-slice-oracle')) {
            sliceOracleRan = true;
            return { exitCode: 0, stdout: 'slice ok', stderr: '', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('stopped');
    // Step A spine ran FIRST, Step C integrate ran LAST, and all 3 leaves ran between!
    expect(events[0]).toBe('spine:engine');
    expect(events[events.length - 1]).toBe('integrate:engine');
    expect(events).toHaveLength(5);
    expect(sliceOracleRan).toBe(true);
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'engine');
    expect(cert?.evidenceClass).toBe('differential-oracle');
  });

  it.concurrent('resumes Wide-Unit Mode from Git WIP ref skipping spine and completed leaves while preserving merge-ordered wiringDeltas', async () => {
    const root = await makeTempDir('wip-wide-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const name of ['op_a', 'op_b', 'op_c']) {
      await writeFile(join(sourceDir, `src/${name}.c`), `int ${name}(int x) { return x + 1; }\n`.repeat(15));
    }

    const spec = parseMigrationSpec({
      projectName: 'wip-wide',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/op_a.c', symbol: 'op_a', lines: 400 },
      { path: 'src/op_b.c', symbol: 'op_b', lines: 400 },
      { path: 'src/op_c.c', symbol: 'op_c', lines: 400 },
    ]);

    let completedLeaf1Id = '';
    let crashSecondLeaf = true;
    const run2Tasks: string[] = [];
    let integrateSawLeaf1Wiring = false;

    const makeWideHandler = (recordRun2: boolean) => async (req: MockReq): Promise<Record<string, unknown>> => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: 'wide unit',
          outputFiles: [],
          units: [{ id: 'vm', name: 'VM', targetPath: 'crates/vm', sourceFiles: ['src/op_a.c', 'src/op_b.c', 'src/op_c.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const tid = req.taskId!;
        if (recordRun2) run2Tasks.push(tid);
        if (tid === 'spine:vm') {
          await writeTargetFile(req.cwd, 'crates/vm/src/lib.rs', 'pub struct VmState;\n');
          return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/vm/src/lib.rs'], testFiles: [], dischargedPlaceholders: [] };
        }
        if (tid === 'integrate:vm') {
          const libRs = await readFile(join(req.cwd, 'crates/vm/src/lib.rs'), 'utf-8').catch(() => '');
          integrateSawLeaf1Wiring = /pub mod op_[abc];/.test(libRs);
          return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
        }
        const stem = req.prompt.includes('src/op_a.c')
          ? 'op_a'
          : req.prompt.includes('src/op_b.c')
            ? 'op_b'
            : 'op_c';
        const rel = `crates/vm/src/${stem}.rs`;
        if (!completedLeaf1Id) {
          completedLeaf1Id = tid;
          await writeTargetFile(req.cwd, rel, `pub fn ${stem}() -> i32 { 1 }\n#[test] fn t1() {}\n`);
          return {
            status: 'completed',
            summary: 'leaf 1',
            taskId: tid,
            implementedFiles: [rel],
            testFiles: [rel],
            dischargedPlaceholders: [],
            wiringDelta: { modules: [stem] },
          };
        }
        if (crashSecondLeaf) {
          throw new Error('simulated wide-leaf crash');
        }
        await writeTargetFile(req.cwd, rel, `pub fn ${stem}() -> i32 { 2 }\n#[test] fn t() {}\n`);
        return {
          status: 'completed',
          summary: tid,
          taskId: tid,
          implementedFiles: [rel],
          testFiles: [rel],
          dischargedPlaceholders: [],
        };
      }
      if (req.role === 'auditor') {
        return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/vm/src/lib.rs'], checkedSymbols: ['VmState'] }, findings: [] };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    };

    // Run 1: spine + leaf1 complete and checkpoint to WIP; leaf2 crashes
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-wide',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeWideHandler(false)),
    });
    await expect(rt1.run({ until: 'unit:vm' })).rejects.toThrow(/simulated wide-leaf crash/);

    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-wide' });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'));
    const planHash = ledgerCheck.getRunMeta()!.planHash;
    ledgerCheck.close();
    const loadedWip = await gitRepo.loadUnitWip('vm', { generation: 0, planHash });
    expect(loadedWip?.state.spineDone).toBe(true);
    expect(loadedWip?.state.completedTaskIds).toEqual([completedLeaf1Id]);
    expect(loadedWip?.state.wiringDeltas.map((w) => w.taskId)).toEqual([completedLeaf1Id]);

    // Run 2 (resume): spine & leaf1 MUST NOT re-run; leaf1's wiringDelta MUST be applied before integrate!
    crashSecondLeaf = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-wide',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeWideHandler(true)),
    });
    const resumed = await rt2.resume({ until: 'unit:vm' });
    expect(resumed.status).toBe('stopped');
    expect(run2Tasks).not.toContain('spine:vm');
    expect(run2Tasks).not.toContain(completedLeaf1Id);
    expect(run2Tasks).toContain('integrate:vm');
    expect(integrateSawLeaf1Wiring).toBe(true);
    expect(await gitRepo.getRef(gitRepo.unitWipRef('vm', 0))).toBeUndefined();
  });

  it.concurrent('runs Step C syncModuleTree even when collectedLeafWiringEntries is empty', async () => {
    const root = await makeTempDir('wide-unit-stepc-sync-empty-deltas');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stepc-sync-empty',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let libRsAtStepCEntry = '';

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stepc-sync-empty',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'wide unit',
            outputFiles: [],
            units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
            patterns: '# Patterns',
            charter: '# Charter',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const tid = req.taskId ?? 'unknown';
          if (tid === 'spine:engine') {
            await writeTargetFile(req.cwd, 'crates/engine/src/spine.rs', 'pub struct Spine;\n');
            return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/engine/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
          }
          if (tid === 'integrate:engine') {
            libRsAtStepCEntry = await readFile(join(req.cwd, 'crates/engine/src/lib.rs'), 'utf-8');
            return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
          }
          const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
          const rel = `crates/engine/src/${stem}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          // Zero leaves emit wiringDelta!
          return { status: 'completed', summary: stem, taskId: tid, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('stopped');
    expect(libRsAtStepCEntry).toContain('pub mod a;');
    expect(libRsAtStepCEntry).toContain('pub mod b;');
    expect(libRsAtStepCEntry).toContain('pub mod c;');
  });

  it.concurrent('Wide-Unit Step B handles concurrent StaleUnitEpochError via $0-LLM auto-pass AND bounded re-adaptation after unit-wide rebase', async () => {
    const root = await makeTempDir('step-b-stale-epoch');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    for (const f of ['a', 'b', 'c']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return core_fn(x); }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'step-b-stale-epoch-demo',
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
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    // Coordinate deterministic concurrency:
    // 1. All 3 leaves (a, b, c) start on epoch 0 concurrently.
    // 2. Leaf B and Leaf C finish authoring on epoch 0, then wait until Leaf A's API evolution + rebaseOntoFreshTip bumps epoch -> 1.
    // 3. Leaf B's code is compatible with core@v2 -> hits StaleUnitEpochError -> $0-LLM auto-pass (impl calls = 1!).
    // 4. Leaf C's code uses an old symbol incompatible with core@v2 -> hits StaleUnitEpochError -> fails re-verify -> runs bounded re-adaptation (impl calls = 2, sees materialized file + diagnostics) -> merges cleanly!
    let allLeavesStarted = 0;
    let releaseAllStarted!: () => void;
    const allStartedPromise = new Promise<void>((r) => {
      releaseAllStarted = r;
    });
    let releaseEpochBumped!: () => void;
    const epochBumpedPromise = new Promise<void>((r) => {
      releaseEpochBumped = r;
    });

    let leafACalls = 0;
    let leafBCalls = 0;
    let leafCCalls = 0;
    let leafCReadaptSawPriorFile = false;
    let leafCReadaptSawRebaseDiag = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stale-epoch',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
        { path: 'src/a.c', symbol: 'fn_a', lines: 400, calls: ['core_fn'] },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400, calls: ['core_fn'] },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V1\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:wide') {
              return { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/a.c')) {
              leafACalls += 1;
              if (leafACalls === 1) {
                allLeavesStarted += 1;
                if (allLeavesStarted === 3) releaseAllStarted();
                await Promise.race([allStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
                return {
                  status: 'needs-review',
                  summary: 'a needs core_v2',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'core',
                    kind: 'additive',
                    reason: 'Need core_v2 helper',
                    proposedApi: 'pub fn core_v2(x: i32) -> i32',
                  },
                };
              }
              // After stepBOnUnitRebased bumped epoch -> 1, release B & C so they hit StaleUnitEpochError!
              releaseEpochBumped();
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', 'pub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'a', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/b.c')) {
              leafBCalls += 1;
              allLeavesStarted += 1;
              if (allLeavesStarted === 3) releaseAllStarted();
              await Promise.race([allStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/b.rs', '// COMPAT_LEAF_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              await Promise.race([epochBumpedPromise, new Promise((r) => setTimeout(r, 2000))]);
              return { status: 'completed', summary: 'b', taskId: req.taskId, implementedFiles: ['crates/wide/src/b.rs'], testFiles: ['crates/wide/src/b.rs'], dischargedPlaceholders: [] };
            }

            // Leaf C: first attempt incompatible with CORE_V2; re-adaptation updates it cleanly
            leafCCalls += 1;
            if (leafCCalls === 1) {
              allLeavesStarted += 1;
              if (allLeavesStarted === 3) releaseAllStarted();
              await Promise.race([allStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// NEEDS_ADAPT_FOR_CORE_V2\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              await Promise.race([epochBumpedPromise, new Promise((r) => setTimeout(r, 2000))]);
              return { status: 'completed', summary: 'c v1', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
            }
            const existingC = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            if (existingC.includes('NEEDS_ADAPT_FOR_CORE_V2')) leafCReadaptSawPriorFile = true;
            if (req.prompt.includes('rebased onto evolved upstream API')) leafCReadaptSawRebaseDiag = true;
            await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// ADAPTED_FOR_CORE_V2\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'c v2', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V2\npub fn core_fn(x: i32) -> i32 { x }\npub fn core_v2(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'evolved core to v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${req.unitId}/src/lib.rs`], checkedSymbols: ['core_fn'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build -p wide')) {
            const coreRs = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            const cRs = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            if (coreRs.includes('CORE_V2') && cRs.includes('NEEDS_ADAPT_FOR_CORE_V2')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0308]: leaf C requires adaptation for CORE_V2', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    // Leaf B hit StaleUnitEpochError and passed deterministic build+test at $0 LLM cost!
    expect(leafBCalls).toBe(1);
    // Leaf C hit StaleUnitEpochError, failed build against CORE_V2, and re-adapted in-place!
    expect(leafCCalls).toBe(2);
    expect(leafCReadaptSawPriorFile).toBe(true);
    expect(leafCReadaptSawRebaseDiag).toBe(true);

    const coreCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    const wideCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'wide');
    expect(coreCert?.unitVersion).toBe(2);
    expect(wideCert?.dependencyVersions['core']).toBe(coreCert?.commitOid);
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-stale-epoch' });
    const entries = await gitRepo.readTreeEntries(wideCert!.treeOid);
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/c.rs')!.oid)).toContain('ADAPTED_FOR_CORE_V2');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/b.rs')!.oid)).toContain('COMPAT_LEAF_B');
  });

  it.concurrent('Wide-Unit Step A receives planned leaf ownership/visibility contract and Step B supports intra-unit spine evolution (implementer + auditor + concurrent StaleUnitEpochError)', async () => {
    const root = await makeTempDir('wide-unit-spine-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['a', 'b', 'c']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-spine-evo-demo',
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
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'every-task', maxTaskRetries: 2 },
    });

    let spinePrompt = '';
    let leafAPromptPolicyMatched = false;
    let resolverSawUnmergedLeafGuidance = false;
    let leafASawPreservedPriorEdit = false;
    let leafASawSpineChangelog = false;
    let leafCSawPreservedCandidate = false;
    let leafCSawAuditorSpineChangelog = false;
    let leafACalls = 0;
    let leafBCalls = 0;
    let leafCCalls = 0;
    let leafCAuditCalls = 0;
    let resolverCalls = 0;
    let spineEvoRanWithoutTempWiringLeak = false;

    let leavesStarted = 0;
    let releaseLeavesStarted!: () => void;
    const leavesStartedPromise = new Promise<void>((r) => {
      releaseLeavesStarted = r;
    });
    let releaseSpineEvolved!: () => void;
    const spineEvolvedPromise = new Promise<void>((r) => {
      releaseSpineEvolved = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide-spine-evo',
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
              summary: '1 wide unit',
              outputFiles: [],
              units: [
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.taskId === 'spine:wide') {
              spinePrompt = req.prompt;
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PURE_LIB\npub mod spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', '// SPINE_V1\npub struct Spine;\n');
              return {
                status: 'completed',
                summary: 'spine v1',
                taskId: req.taskId,
                implementedFiles: ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'],
                testFiles: [],
                dischargedPlaceholders: [],
              };
            }
            if (req.taskId === 'integrate:wide') {
              return { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/a.c')) {
              leafACalls += 1;
              if (leafACalls === 1) {
                if (
                  req.prompt.includes('targetUnit: "wide"')
                  && req.prompt.includes('NEVER ask the spine to import, register, or wire your own unmerged leaf files')
                  && req.prompt.includes('source-level dead-code-as-error pragma/attribute')
                ) {
                  leafAPromptPolicyMatched = true;
                }
                leavesStarted += 1;
                if (leavesStarted === 3) releaseLeavesStarted();
                await Promise.race([leavesStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
                await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_PRIOR_EDIT\n// NEEDS_SPINE_V2\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
                return { status: 'completed', summary: 'a attempt 1', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
              }
              if (leafACalls === 2) {
                return {
                  status: 'needs-review',
                  summary: 'a requests local spine visibility update',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'Expose spine_helper as pub(crate) for Step B leaves',
                    proposedApi: 'pub(crate) fn spine_helper() -> i32',
                  },
                };
              }
              // Attempt 3 after local spine evolution: prior edit preserved + changelogDiff present!
              const existingA = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
              const spineRs = await readFile(join(req.cwd, 'crates/wide/src/spine.rs'), 'utf-8').catch(() => '');
              const libRs = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              if (existingA.includes('LEAF_A_PRIOR_EDIT')) leafASawPreservedPriorEdit = true;
              if (req.prompt.includes('SPINE_V2') && spineRs.includes('SPINE_V2')) leafASawSpineChangelog = true;
              // Verify persisted WIP tree did not leak temporary wiring into Git while pre-wiring exposed `a` to leaf A
              const wipRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-spine-evo' });
              const wipCommit =
                (await wipRepo.getRef(wipRepo.unitWipRef('wide', 1)))
                ?? (await wipRepo.getRef(wipRepo.unitWipRef('wide', 0)));
              const wipTree = wipCommit ? await wipRepo.getCommitTree(wipCommit) : undefined;
              const wipEntries = wipTree ? await wipRepo.readTreeEntries(wipTree) : undefined;
              const wipLibEntry = wipEntries?.get('crates/wide/src/lib.rs');
              const wipLibRs = wipLibEntry ? await wipRepo.readBlob(wipLibEntry.oid) : '';
              if (
                libRs.includes('// PURE_LIB')
                && libRs.includes('pub mod a;')
                && wipLibRs.includes('// PURE_LIB')
                && !wipLibRs.includes('pub mod a;')
              ) {
                spineEvoRanWithoutTempWiringLeak = true;
              }
              releaseSpineEvolved();
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_FINAL\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'a final', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/b.c')) {
              leafBCalls += 1;
              leavesStarted += 1;
              if (leavesStarted === 3) releaseLeavesStarted();
              await Promise.race([leavesStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/b.rs', '// LEAF_B_OK\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              await Promise.race([spineEvolvedPromise, new Promise((r) => setTimeout(r, 2000))]);
              return { status: 'completed', summary: 'b', taskId: req.taskId, implementedFiles: ['crates/wide/src/b.rs'], testFiles: ['crates/wide/src/b.rs'], dischargedPlaceholders: [] };
            }

            // Leaf C: passes build+test on attempt 1, auditor requests local spine evolution -> attempt 2 sees preserved candidate + SPINE_V3!
            leafCCalls += 1;
            if (leafCCalls === 1) {
              leavesStarted += 1;
              if (leavesStarted === 3) releaseLeavesStarted();
              await Promise.race([leavesStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await Promise.race([spineEvolvedPromise, new Promise((r) => setTimeout(r, 2000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// LEAF_C_V1\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'c v1', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
            }
            const existingC = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            const spineRs = await readFile(join(req.cwd, 'crates/wide/src/spine.rs'), 'utf-8').catch(() => '');
            if (existingC.includes('LEAF_C_V1')) leafCSawPreservedCandidate = true;
            if (req.prompt.includes('SPINE_V3') && spineRs.includes('SPINE_V3')) leafCSawAuditorSpineChangelog = true;
            await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// LEAF_C_V2\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'c v2', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            resolverCalls += 1;
            if (req.prompt.includes('unmerged files are intentionally absent')) {
              resolverSawUnmergedLeafGuidance = true;
            }
            if (req.prompt.includes('spine_helper')) {
              await writeTargetFile(
                req.cwd,
                'crates/wide/src/spine.rs',
                '// SPINE_V2\npub struct Spine;\npub(crate) fn spine_helper() -> i32 { 42 }\n',
              );
              return { status: 'completed', summary: 'evolved spine to v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/spine.rs'] };
            }
            await writeTargetFile(
              req.cwd,
              'crates/wide/src/spine.rs',
              '// SPINE_V3\npub struct Spine;\npub(crate) fn spine_helper() -> i32 { 42 }\npub(crate) fn spine_c_helper() -> i32 { 7 }\n',
            );
            return { status: 'completed', summary: 'evolved spine to v3', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/spine.rs'] };
          }
          if (req.role === 'auditor') {
            const cRs = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            if (req.taskId && req.prompt.includes('crates/wide/src/c.rs') && cRs.includes('LEAF_C_V1') && leafCAuditCalls === 0) {
              leafCAuditCalls += 1;
              return {
                status: 'completed',
                summary: 'needs spine_c_helper',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/wide/src/c.rs'], checkedSymbols: ['fn_c'] },
                findings: [{ id: 'aud-c-1', severity: 'major', category: 'parity', filePath: 'crates/wide/src/c.rs', repairPaths: ['crates/wide/src/c.rs'], message: 'Use shared spine_c_helper instead of inline constant' }],
                apiChangeRequest: {
                  targetUnit: 'wide',
                  kind: 'additive',
                  reason: 'Expose spine_c_helper on shared spine',
                  proposedApi: 'pub(crate) fn spine_c_helper() -> i32',
                },
              };
            }
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['fn_a'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build -p wide')) {
            const spineRs = await readFile(join(req.cwd, 'crates/wide/src/spine.rs'), 'utf-8').catch(() => '');
            const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
            if (aRs.includes('NEEDS_SPINE_V2') && !spineRs.includes('SPINE_V2')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0603]: function `spine_helper` is private', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');

    // Fix 1 assertions: Step A spine prompt contains sorted leaf ownership & visibility/non-collision contract
    expect(spinePrompt).toContain('Wide-Unit Step B Leaf Ownership & Spine Visibility Contract');
    expect(spinePrompt).toContain('Package/unit-internal visibility');
    expect(spinePrompt).toContain('No path collisions with planned leaf files');
    expect(spinePrompt).toContain('Defer source-level dead-code hard-errors to Step C / Unit Gate');
    expect(spinePrompt).toContain('crates/wide/src/a.rs');
    expect(spinePrompt).toContain('crates/wide/src/b.rs');
    expect(spinePrompt).toContain('crates/wide/src/c.rs');
    expect(spinePrompt.indexOf('crates/wide/src/a.rs')).toBeLessThan(spinePrompt.indexOf('crates/wide/src/b.rs'));
    expect(spinePrompt.indexOf('crates/wide/src/b.rs')).toBeLessThan(spinePrompt.indexOf('crates/wide/src/c.rs'));

    // Fix 2 assertions: implementer + auditor local spine evolution, zero temp-wiring leak, preserved edits, concurrent rebase!
    expect(leafAPromptPolicyMatched).toBe(true);
    expect(resolverSawUnmergedLeafGuidance).toBe(true);
    expect(leafASawPreservedPriorEdit).toBe(true);
    expect(leafASawSpineChangelog).toBe(true);
    expect(spineEvoRanWithoutTempWiringLeak).toBe(true);
    expect(leafCSawPreservedCandidate).toBe(true);
    expect(leafCSawAuditorSpineChangelog).toBe(true);
    expect(leafBCalls).toBe(1); // Concurrent sibling leaf rebased via StaleUnitEpochError at $0 LLM cost!
    expect(resolverCalls).toBe(2);

    const wideCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'wide');
    expect(wideCert).toBeDefined();
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-spine-evo' });
    const entries = await gitRepo.readTreeEntries(wideCert!.treeOid);
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/spine.rs')!.oid)).toContain('SPINE_V3');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/a.rs')!.oid)).toContain('LEAF_A_FINAL');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/b.rs')!.oid)).toContain('LEAF_B_OK');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/c.rs')!.oid)).toContain('LEAF_C_V2');
  });
});
