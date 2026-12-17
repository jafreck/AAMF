import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { MergeQueue, RunLedger } from '../../../src/workspace/index.js';
import { resolveTargetLanguagePack } from '../../../src/languages/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox, createStage3Harness, writeTargetFile, type MockReq } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-api-evolution');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Cross-Unit API Evolution, Co-Evolution & TOCTOU Rebase', () => {
  it.concurrent('exercises Breaking Co-Evolution Path (core -> depA broken -> scoped resolver updates [core, depA] atomically)', async () => {
    const root = await makeTempDir('breaking-co-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/dep_a.c'), 'int dep_a_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/dep_b.c'), 'int dep_b_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/top.c'), 'int top_fn(int x) { return dep_a_fn(x) + dep_b_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'co-evo-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    let depBImplCalls = 0;
    let sawCoEvolutionResolverPrompt = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-coevo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 100 },
        { path: 'src/dep_a.c', symbol: 'dep_a_fn', lines: 300, calls: ['core_fn'] },
        { path: 'src/dep_b.c', symbol: 'dep_b_fn', lines: 50, calls: ['core_fn'] },
        { path: 'src/top.c', symbol: 'top_fn', lines: 40, calls: ['dep_a_fn', 'dep_b_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '4 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'dep-a', name: 'Dep A', targetPath: 'crates/dep-a', sourceFiles: ['src/dep_a.c'], dependsOn: ['core'] },
                { id: 'dep-b', name: 'Dep B', targetPath: 'crates/dep-b', sourceFiles: ['src/dep_b.c'], dependsOn: ['core'] },
                { id: 'top', name: 'Top', targetPath: 'crates/top', sourceFiles: ['src/top.c'], dependsOn: ['dep-a', 'dep-b'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
            }
            if (req.unitId === 'dep-a') {
              await writeTargetFile(req.cwd, 'crates/dep-a/src/dep_a.rs', '// CALLS_V1_CORE\npub fn dep_a_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'dep-a', taskId: req.taskId, implementedFiles: ['crates/dep-a/src/dep_a.rs'], testFiles: ['crates/dep-a/src/dep_a.rs'], dischargedPlaceholders: [] };
            }
            if (req.unitId === 'top') {
              await writeTargetFile(req.cwd, 'crates/top/src/top.rs', 'pub fn top_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'top', taskId: req.taskId, implementedFiles: ['crates/top/src/top.rs'], testFiles: ['crates/top/src/top.rs'], dischargedPlaceholders: [] };
            }
            depBImplCalls += 1;
            if (depBImplCalls === 1) {
              return {
                status: 'needs-review',
                summary: 'Need breaking signature change on core',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: {
                  targetUnit: 'core',
                  kind: 'breaking',
                  reason: 'core_fn needs context parameter',
                  proposedApi: 'pub fn core_fn(ctx: usize, x: i32) -> i32',
                },
              };
            }
            await writeTargetFile(req.cwd, 'crates/dep-b/src/dep_b.rs', 'pub fn dep_b_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'dep-b', taskId: req.taskId, implementedFiles: ['crates/dep-b/src/dep_b.rs'], testFiles: ['crates/dep-b/src/dep_b.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            if (req.prompt.includes('Breaking API Co-Evolution Scope')) {
              sawCoEvolutionResolverPrompt = true;
              await writeTargetFile(req.cwd, 'crates/dep-a/src/dep_a.rs', '// UPDATED_FOR_V2_CORE\npub fn dep_a_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'co-evolved dep-a', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep-a/src/dep_a.rs'] };
            }
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// V2_BREAKING\npub fn core_fn(_ctx: usize, x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'evolved core to v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'core';
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: ['fn'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          // Simulate dep-a failing compile when core is V2_BREAKING while dep-a is still CALLS_V1_CORE!
          if (req.command.includes('-p dep-a')) {
            const coreTxt = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            const depATxt = await readFile(join(req.cwd, 'crates/dep-a/src/dep_a.rs'), 'utf-8').catch(() => '');
            if (coreTxt.includes('V2_BREAKING') && depATxt.includes('CALLS_V1_CORE')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0061]: core_fn takes 2 arguments', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:top' });
    expect(res.status).toBe('stopped');
    expect(sawCoEvolutionResolverPrompt).toBe(true);
    const coreCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    const depACert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'dep-a');
    expect(coreCert?.unitVersion).toBe(2);
    expect(depACert?.unitVersion).toBe(2);
    expect(depACert?.dependencyVersions['core']).toBe(coreCert?.commitOid);
  });

  it.concurrent('prevents TOCTOU on MergeQueue.submitUnitBranch by rebasing + re-verifying outside writerLock when upstream evolves in flight', async () => {
    const root = await makeTempDir('toctou-rebase');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-toctou' });
    const init = await repo.initIntegration({ planHash: 'plan-toctou' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-toctou', planHash: 'plan-toctou', activeCommit: init.commitOid });
    const gitDir = await repo.getGitDir();
    const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: 'run-toctou' });
    const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool: pool });

    try {
      // 1. Publish core@v1
      const l1 = await pool.acquire(init.commitOid);
      await writeTargetFile(l1.path, 'crates/core/src/lib.rs', 'pub fn v1() -> i32 { 1 }\n');
      const coreV1Tree = await repo.writeTreeFromDir(l1.path);
      await l1.release();
      const coreV1 = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-toctou',
        unitId: 'core',
        unitVersion: 1,
        baseCommit: init.commitOid,
        authoredTreeOid: coreV1Tree,
        ownedUnitPaths: ['crates/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [{ gateName: 'unit-build:core', tier: 2, passed: true, treeOid: coreV1Tree, durationMs: 1, findings: [] }],
      });
      expect(coreV1.status).toBe('merged');
      if (coreV1.status !== 'merged') throw new Error('expected merged');

      // 2. Downstream unit `app` forks off core@v1
      const appLease = await pool.acquire(coreV1.commitOid);
      await writeTargetFile(appLease.path, 'crates/app/src/lib.rs', 'pub fn app() -> i32 { 2 }\n');
      const appTree = await repo.writeTreeFromDir(appLease.path);
      await appLease.release();

      // 3. Meanwhile `core` evolves to core@v2 BEFORE `app` publishes!
      const l2 = await pool.acquire(coreV1.commitOid);
      await writeTargetFile(l2.path, 'crates/core/src/lib.rs', 'pub fn v1() -> i32 { 1 }\npub fn v2() -> i32 { 2 }\n');
      const coreV2Tree = await repo.writeTreeFromDir(l2.path);
      await l2.release();
      const coreV2 = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-toctou',
        kind: 'api-evolution',
        unitId: 'core',
        unitVersion: 2,
        baseCommit: coreV1.commitOid,
        authoredTreeOid: coreV2Tree,
        ownedUnitPaths: ['crates/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [{ gateName: 'api-evo-build:core', tier: 2, passed: true, treeOid: coreV2Tree, durationMs: 1, findings: [] }],
      });
      expect(coreV2.status).toBe('merged');
      if (coreV2.status !== 'merged') throw new Error('expected merged');

      // 4. Now `app` submits with stale pinnedDependencyVersions={ core: coreV1.commitOid }!
      //    MergeQueue MUST detect stale upstream, rebase onto coreV2, run reverifyAfterRebase
      //    with compact upstreamChangelogDiff OUTSIDE writerLock, and publish with coreV2 bound!
      let sawStaleUpstreams: readonly string[] = [];
      let sawChangelog = '';
      const appRes = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-toctou',
        unitId: 'app',
        unitVersion: 1,
        baseCommit: coreV1.commitOid,
        authoredTreeOid: appTree,
        ownedUnitPaths: ['crates/app'],
        pinnedDependencyVersions: { core: coreV1.commitOid },
        getCurrentUpstreamTips: async () => ({ core: (await repo.getUnitTip('core'))! }),
        initialGateResults: [{ gateName: 'unit-build:app', tier: 2, passed: true, treeOid: appTree, durationMs: 1, findings: [] }],
        reverifyAfterRebase: async (ctx) => {
          sawStaleUpstreams = ctx.staleUpstreamUnits;
          sawChangelog = ctx.upstreamChangelogDiff;
          return {
            passed: true,
            gateResults: [{ gateName: 'unit-build:app', tier: 2, passed: true, treeOid: ctx.treeOid, durationMs: 1, findings: [] }],
          };
        },
      });

      expect(appRes.status).toBe('merged');
      if (appRes.status === 'merged') {
        expect(appRes.rebasedOnUpstreamEvolution).toBe(true);
        expect(appRes.dependencyVersions['core']).toBe(coreV2.commitOid);
      }
      expect(sawStaleUpstreams).toEqual(['core']);
      expect(sawChangelog).toContain('pub fn v2() -> i32 { 2 }');
    } finally {
      ledger.close();
    }
  });

  it.concurrent('runs concurrent API evolutions targeting distinct upstream units (core & vfs) in parallel without global lock blocking', async () => {
    const root = await makeTempDir('concurrent-api-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['core', 'vfs', 'app1', 'app2']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int ${f}_fn(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'concurrent-evo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    const implCount = new Map<string, number>();
    let activeEvoResolvers = 0;
    let maxConcurrentEvoResolvers = 0;
    let releaseBoth!: () => void;
    const bothInEvo = new Promise<void>((r) => {
      releaseBoth = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-conc-evo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/vfs.c', symbol: 'vfs_fn' },
        { path: 'src/app1.c', symbol: 'app1_fn', calls: ['core_fn'] },
        { path: 'src/app2.c', symbol: 'app2_fn', calls: ['vfs_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '4 units',
            outputFiles: [],
            units: [
              { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              { id: 'vfs', name: 'VFS', targetPath: 'crates/vfs', sourceFiles: ['src/vfs.c'], dependsOn: [] },
              { id: 'app1', name: 'App1', targetPath: 'crates/app1', sourceFiles: ['src/app1.c'], dependsOn: ['core'] },
              { id: 'app2', name: 'App2', targetPath: 'crates/app2', sourceFiles: ['src/app2.c'], dependsOn: ['vfs'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          const c = (implCount.get(uid) ?? 0) + 1;
          implCount.set(uid, c);
          if ((uid === 'app1' || uid === 'app2') && c === 1) {
            return {
              status: 'needs-review',
              summary: `request evo on ${uid === 'app1' ? 'core' : 'vfs'}`,
              taskId: req.taskId,
              implementedFiles: [],
              testFiles: [],
              dischargedPlaceholders: [],
              apiChangeRequest: {
                targetUnit: uid === 'app1' ? 'core' : 'vfs',
                kind: 'additive',
                reason: 'need helper',
                proposedApi: 'pub fn helper() -> i32',
              },
            };
          }
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { status: 'completed', summary: uid, taskId: req.taskId, implementedFiles: [`crates/${uid}/src/${uid}.rs`], testFiles: [`crates/${uid}/src/${uid}.rs`], dischargedPlaceholders: [] };
        }
        if (req.role === 'resolver') {
          activeEvoResolvers += 1;
          maxConcurrentEvoResolvers = Math.max(maxConcurrentEvoResolvers, activeEvoResolvers);
          if (activeEvoResolvers === 2) releaseBoth();
          // Verify actual overlap, independent of how long the second unit takes to reach its resolver.
          await bothInEvo;
          activeEvoResolvers -= 1;
          const uid = req.unitId!;
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\npub fn helper() -> i32 { 1 }\n#[test] fn t() {}\n`);
          return { status: 'completed', summary: `evolved ${uid}`, resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [`crates/${uid}/src/${uid}.rs`] };
        }
        if (req.role === 'auditor') {
          const uid = req.unitId ?? 'core';
          return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] }, findings: [] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    // Both upstream maintainers (core and vfs) ran CONCURRENTLY — proving zero global-lock blocking!
    expect(maxConcurrentEvoResolvers).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.unitVersion).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'vfs')?.unitVersion).toBe(2);
  });

  it.concurrent('detects transitive upstream API evolution on WIP resume and rebases without re-running verified tasks', async () => {
    const root = await makeTempDir('wip-transitive-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_f(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/mid.c'), 'int mid_f(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app1.c'), 'int app1_f(int x) { return x; }\n'.repeat(20));
    await writeFile(join(sourceDir, 'src/app2.c'), 'int app2_f(int x) { return x; }\n'.repeat(20));

    const spec = parseMigrationSpec({
      projectName: 'wip-transitive',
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
      pipeline: { stateDir, coalesceSmallTasks: false, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_f' },
      { path: 'src/mid.c', symbol: 'mid_f' },
      { path: 'src/app1.c', symbol: 'app1_f' },
      { path: 'src/app2.c', symbol: 'app2_f' },
    ]);

    let firstAppTask = '';
    let crashSecondAppTask = true;
    const run2AppTasks: string[] = [];
    let app2SawEvolvedCore = false;

    const makeHandler = (isResume: boolean) => async (req: MockReq): Promise<Record<string, unknown>> => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: 'core -> mid -> app',
          outputFiles: [],
          units: [
            { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
            { id: 'mid', name: 'Mid', targetPath: 'crates/mid', sourceFiles: ['src/mid.c'], dependsOn: ['core'] },
            { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app1.c', 'src/app2.c'], dependsOn: ['mid'] },
          ],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const uid = req.unitId!;
        const tid = req.taskId!;
        if (uid === 'core') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_f(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
          return { status: 'completed', summary: 'core', taskId: tid, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
        }
        if (uid === 'mid') {
          await writeTargetFile(req.cwd, 'crates/mid/src/mid.rs', 'pub fn mid_f(x: i32) -> i32 { x }\n#[test] fn tm() {}\n');
          return { status: 'completed', summary: 'mid', taskId: tid, implementedFiles: ['crates/mid/src/mid.rs'], testFiles: ['crates/mid/src/mid.rs'], dischargedPlaceholders: [] };
        }
        if (!firstAppTask) firstAppTask = tid;
        if (isResume) run2AppTasks.push(tid);
        if (tid === firstAppTask) {
          await writeTargetFile(req.cwd, 'crates/app/src/app1.rs', 'pub fn app1_f(x: i32) -> i32 { x }\n#[test] fn ta1() {}\n');
          return { status: 'completed', summary: 'app1', taskId: tid, implementedFiles: ['crates/app/src/app1.rs'], testFiles: ['crates/app/src/app1.rs'], dischargedPlaceholders: [] };
        }
        if (crashSecondAppTask) throw new Error('crash mid-app');
        const coreContent = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
        app2SawEvolvedCore = coreContent.includes('pub fn evolved_helper');
        await writeTargetFile(req.cwd, 'crates/app/src/app2.rs', 'pub fn app2_f(x: i32) -> i32 { x }\n#[test] fn ta2() {}\n');
        return { status: 'completed', summary: 'app2', taskId: tid, implementedFiles: ['crates/app/src/app2.rs'], testFiles: ['crates/app/src/app2.rs'], dischargedPlaceholders: [] };
      }
      if (req.role === 'auditor') {
        const uid = req.unitId ?? 'core';
        return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] }, findings: [] };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    };

    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-transitive',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(false)),
    });
    await expect(rt1.run({ until: 'verified' })).rejects.toThrow(/crash mid-app/);

    // Simulate transitive fast API evolution of `core` while `app` was paused (mid's unit ref stays unchanged!)
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-transitive' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const tip = await gitRepo.getTipCommit();
      const tipTree = await gitRepo.getCommitTree(tip);
      const evoDir = join(gitRepo.workspaceRoot, 'evo-tmp');
      await gitRepo.materializeTreeToDir(tipTree, evoDir);
      await writeTargetFile(
        evoDir,
        'crates/core/src/core.rs',
        'pub fn core_f(x: i32) -> i32 { x }\npub fn evolved_helper() -> i32 { 42 }\n#[test] fn tc() {}\n',
      );
      const evolvedTree = await gitRepo.writeTreeFromDir(evoDir);
      const planHash = ledger.getRunMeta()!.planHash;
      const promoted = await gitRepo.promote(ledger, {
        generation: 0,
        planHash,
        kind: 'api-evolution',
        unitId: 'core',
        expectedParentCommit: tip,
        resultTreeOid: evolvedTree,
        subject: 'aamf: api-evolution core@v2 (fast)',
        onProject: ({ commitOid, treeOid, receipt }) => {
          const prevCore = ledger.getUnit('core')!.cert!;
          ledger.recordUnitCertificate(0, {
            ...prevCore,
            commitOid,
            treeOid,
            unitVersion: 2,
            certifiedAt: receipt.timestamp,
          });
        },
      });
      await gitRepo.updateUnitRef('core', promoted.commitOid, 2);
    } finally {
      ledger.close();
    }

    // Resume: `app` detects transitive evolution of `core` (even though direct dep `mid` didn't move!),
    // rebases WIP onto evolved `integration` tip without re-running `app1`, and completes `app2` seeing `evolved_helper`!
    crashSecondAppTask = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-transitive',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(true)),
    });
    const resumed = await rt2.resume({ until: 'verified' });
    expect(resumed.status).toBe('stopped');
    expect(run2AppTasks).not.toContain(firstAppTask);
    expect(app2SawEvolvedCore).toBe(true);
  });

  it.concurrent('ApiEvolutionCoordinator verifies active Wide-Unit WIP dependents in scratch worktree (refines to backwards-compatible, fails closed on exhaustion, ignores pre-existing baseline failures)', async () => {
    const root = await makeTempDir('api-evo-wip-compat');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/fts5.c'), 'int fts5_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/vtab.c'), 'int vtab_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'wip-compat-demo',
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
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    // Helper to build an isolated ApiEvolutionCoordinator harness with core certified and fts5 in wide-unit Step B WIP
    const {
      ApiEvolutionCoordinator,
      createLanguageExcludeMatcher,
    } = await import('../../../src/pipeline/index.js');
    const { PromptAssembler, AgentLauncher } = await import('../../../src/agents/index.js');
    const { Logger } = await import('../../../src/logging/logger.js');
    const { ProgressReporter } = await import('../../../src/observability/index.js');
    const { ObligationLedger, OracleRunner } = await import('../../../src/verification/index.js');

    const runScenario = async (opts: {
      readonly label: string;
      readonly mode: 'refine-compat' | 'exhaust-fail' | 'preexisting-broken-wip' | 'late-wip' | 'upstream-rebase';
    }) => {
      const sRoot = join(root, opts.label);
      const sTarget = join(sRoot, 'target');
      const sState = join(sRoot, 'state');
      const sSpec = parseMigrationSpec({
        ...spec,
        target: { ...spec.target, outputPath: sTarget },
        pipeline: { ...spec.pipeline, stateDir: sState },
      });
      const pack = resolveTargetLanguagePack('rust');
      const excludeMatcher = createLanguageExcludeMatcher(pack);
      const gitRepo = fakeWs.createGitRepo({ targetRoot: sTarget, stateDir: sState, runId: `run-${opts.label}` });
      const init = await gitRepo.initIntegration({ planHash: 'plan-wip-evo' });
      const ledger = new RunLedger(join(sState, 'run.db'));
      ledger.initRun({ runId: `run-${opts.label}`, planHash: 'plan-wip-evo', activeCommit: init.commitOid });
      const gitDir = await gitRepo.getGitDir();
      const pool = fakeWs.createWorktreePool({ gitDir, stateDir: sState, runId: `run-${opts.label}` });
      const mergeQueue = new MergeQueue({ gitRepo, ledger, worktreePool: pool, languagePack: pack });
      const logger = new Logger({ logDir: sState, level: 'debug', console: false });

      try {
        // Seed skeleton + certified `core` unit (v1 trait with `fn query(&self) -> i32`)
        const seed = await pool.acquire(init.commitOid);
        await writeTargetFile(seed.path, 'crates/core/Cargo.toml', '[package]\nname = "core"\nversion = "0.1.0"\n');
        await writeTargetFile(seed.path, 'crates/core/src/lib.rs', '// CORE_V1_TRAIT\npub trait Engine { fn query(&self) -> i32; }\n');
        await writeTargetFile(seed.path, 'crates/fts5/Cargo.toml', '[package]\nname = "fts5"\nversion = "0.1.0"\n');
        await writeTargetFile(seed.path, 'crates/fts5/src/lib.rs', '// UNWIRED_FTS5_ROOT\n');
        await writeTargetFile(seed.path, 'crates/vtab/Cargo.toml', '[package]\nname = "vtab"\nversion = "0.1.0"\n');
        await writeTargetFile(seed.path, 'crates/vtab/src/lib.rs', '// VTAB_ROOT\n');
        const baseTree = await gitRepo.writeTreeFromDir(seed.path, excludeMatcher);
        await seed.release();

        const coreBase = await gitRepo.promote(ledger, {
          generation: 0,
          planHash: 'plan-wip-evo',
          kind: 'unit-publish',
          unitId: 'core',
          expectedParentCommit: init.commitOid,
          resultTreeOid: baseTree,
        });
        await gitRepo.updateUnitRef('core', coreBase.commitOid, 1);
        if (opts.mode === 'upstream-rebase') await gitRepo.updateUnitRef('base', coreBase.commitOid, 1);
        const evolveBaseUpstream = async (): Promise<void> => {
          const tip = await gitRepo.getTipCommit();
          const lease = await pool.acquire(tip);
          await writeTargetFile(lease.path, 'crates/base/src/lib.rs', '// BASE_V2\n');
          const tree = await gitRepo.writeTreeFromDir(lease.path, excludeMatcher);
          await lease.release();
          const published = await gitRepo.promote(ledger, {
            generation: 0, planHash: 'plan-wip-evo', kind: 'unit-publish', unitId: 'base', expectedParentCommit: tip, resultTreeOid: tree,
          });
          await gitRepo.updateUnitRef('base', published.commitOid, 2);
        };
        ledger.recordUnitCertificate(0, {
          unitId: 'core',
          generation: 0,
          planHash: 'plan-wip-evo',
          treeOid: coreBase.treeOid,
          commitOid: coreBase.commitOid,
          status: 'certified',
          unitVersion: 1,
          dependencyVersions: {},
          evidenceClass: 'unit-tests-only',
          prerequisiteContracts: {},
          checks: [],
          certifiedAt: new Date().toISOString(),
        });

        // Save active Wide-Unit Step B WIP for `fts5` (`integrateDone: false`, unwired lib.rs, wiringDeltas present!)
        const saveFts5Wip = async (): Promise<void> => {
        const wipLease = await pool.acquire(coreBase.commitOid);
        await writeTargetFile(
          wipLease.path,
          'crates/fts5/src/index_mod.rs',
          opts.mode === 'preexisting-broken-wip'
            ? '// PREEXISTING_BROKEN_FTS5\npub fn broken_impl() {}\n'
            : '// FTS5_IMPLS_V1_ENGINE\npub struct Fts5Idx;\n',
        );
        const fts5WipTree = await gitRepo.writeTreeFromDir(wipLease.path, excludeMatcher);
        await wipLease.release();

        await gitRepo.saveUnitWip({
          state: {
            version: 1,
            runId: `run-${opts.label}`,
            generation: 0,
            planHash: 'plan-wip-evo',
            unitId: 'fts5',
            mode: 'wide-unit',
            forkCommit: coreBase.commitOid,
            forkTreeOid: coreBase.treeOid,
            completedTaskIds: ['fts5-t1'],
            spineDone: true,
            integrateDone: false,
            wiringDeltas: [{ taskId: 'fts5-t1', delta: { modules: ['index_mod'] } }],
            dischargedObligationIds: [],
            updatedAt: new Date().toISOString(),
          },
          treeOid: fts5WipTree,
          expectedOldCommit: '',
          subject: 'aamf: fts5 step-b wip',
        });
        };
        if (opts.mode !== 'late-wip') await saveFts5Wip();

        let resolverCalls = 0;
        let sawWipGuidance = false;
        let scratchSawWiredFts5Lib = false;
        const sandbox = createMockSandbox(
          async (req) => {
            resolverCalls += 1;
            if (opts.mode === 'late-wip' && resolverCalls === 1) await saveFts5Wip();
            if (opts.mode === 'upstream-rebase') await evolveBaseUpstream();
            if (req.prompt.includes('Active In-Flight WIP Dependents') && req.prompt.includes('fts5')) {
              sawWipGuidance = true;
            }
            if (opts.mode === 'preexisting-broken-wip' || opts.mode === 'upstream-rebase') {
              await writeTargetFile(
                req.cwd,
                'crates/core/src/lib.rs',
                '// CORE_ADDITIVE\npub trait Engine { fn query(&self) -> i32; fn extra(&self) -> i32 { 0 } }\n',
              );
            } else if ((opts.mode === 'refine-compat' || opts.mode === 'late-wip') && resolverCalls >= 2) {
              // Round 2 refines to backwards-compatible default method!
              await writeTargetFile(
                req.cwd,
                'crates/core/src/lib.rs',
                '// CORE_V2_COMPAT_DEFAULT\npub trait Engine { fn query(&self) -> i32; fn query_ex(&self) -> i32 { self.query() } }\n',
              );
            } else {
              // Breaking trait method without default
              await writeTargetFile(
                req.cwd,
                'crates/core/src/lib.rs',
                '// CORE_V2_BREAKING_NO_DEFAULT\npub trait Engine { fn query(&self) -> i32; fn query_ex(&self) -> i32; }\n',
              );
            }
            return {
              status: 'completed',
              summary: `round ${resolverCalls}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/core/src/lib.rs'],
            };
          },
          async (req) => {
            if (req.command.includes('-p fts5')) {
              const coreLib = await readFile(join(req.cwd, 'crates/core/src/lib.rs'), 'utf-8').catch(() => '');
              const fts5Lib = await readFile(join(req.cwd, 'crates/fts5/src/lib.rs'), 'utf-8').catch(() => '');
              const fts5Mod = await readFile(join(req.cwd, 'crates/fts5/src/index_mod.rs'), 'utf-8').catch(() => '');
              if (fts5Lib.includes('pub mod index_mod;')) {
                scratchSawWiredFts5Lib = true;
              }
              if (!fts5Lib.includes('pub mod index_mod;')) {
                return { exitCode: 1, stdout: '', stderr: 'fts5 wiring missing', durationMs: 1, timedOut: false };
              }
              if (fts5Mod.includes('PREEXISTING_BROKEN_FTS5')) {
                return { exitCode: 1, stdout: '', stderr: 'preexisting broken fts5 wip', durationMs: 1, timedOut: false };
              }
              if (coreLib.includes('CORE_V2_BREAKING_NO_DEFAULT')) {
                return { exitCode: 1, stdout: '', stderr: 'error[E0046]: not all trait items implemented, missing: `query_ex`', durationMs: 1, timedOut: false };
              }
            }
            return undefined;
          },
        );

        const plan = {
          planHash: 'plan-wip-evo',
          units: [
            ...(opts.mode === 'upstream-rebase'
              ? [{ id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['src/core.c'], dependsOn: [] }]
              : []),
            { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: opts.mode === 'upstream-rebase' ? ['base'] : [] },
            { id: 'fts5', name: 'FTS5', targetPath: 'crates/fts5', sourceFiles: ['src/fts5.c'], dependsOn: ['core'] },
            { id: 'vtab', name: 'VTab', targetPath: 'crates/vtab', sourceFiles: ['src/vtab.c'], dependsOn: ['core'] },
          ],
          tasks: [],
          boundaryContracts: [],
          effectiveParallelWidth: 2,
          serializationRatio: 0.5,
          createdAt: new Date().toISOString(),
        };

        const promptAssembler = new PromptAssembler(sSpec);
        const launcher = new AgentLauncher({
          spec: sSpec,
          backend: new MockAdapter(),
          sandbox,
        });
        const ctx = {
          spec: sSpec,
          runId: `run-${opts.label}`,
          stateDir: sState,
          gitRepo,
          ledger,
          sandbox,
          worktreePool: pool,
          mergeQueue,
          promptAssembler,
          launcher,
          languagePack: pack,
          oracleRunner: new OracleRunner(sandbox, sSpec.oracle, sSpec.verification.commandTimeoutMs),
          obligationLedger: new ObligationLedger(),
          progress: new ProgressReporter({ projectName: 'wip-compat-demo', runId: `run-${opts.label}` }),
          logger,
          excludeMatcher,
          getGeneration: () => 0,
          getRunPlanHash: () => 'plan-wip-evo',
          getMcpServers: () => undefined,
        };

        const coordinator = new ApiEvolutionCoordinator(ctx, plan, 2);
        const result = await coordinator.evolve('vtab', {
          targetUnit: 'core',
          kind: 'breaking',
          reason: 'Need query_ex on Engine trait',
          proposedApi: 'fn query_ex(&self) -> i32',
        });

        const tipTree = await gitRepo.getCommitTree(await gitRepo.getTipCommit());
        const tipEntries = await gitRepo.readTreeEntries(tipTree);
        const evolutionReceipt = ledger.getCommittedReceipts(0).find(({ receipt }) => receipt.kind === 'api-evolution')?.receipt;
        return {
          result,
          coreCertChecks: ledger.getUnit('core')?.cert?.checks ?? [],
          evolutionReceipt,
          resolverCalls,
          sawWipGuidance,
          scratchSawWiredFts5Lib,
          fts5LeakedToIntegration: tipEntries.has('crates/fts5/src/index_mod.rs'),
          fts5RootLibInIntegration: await gitRepo.readBlob(tipEntries.get('crates/fts5/src/lib.rs')!.oid),
          coreLibInIntegration: await gitRepo.readBlob(tipEntries.get('crates/core/src/lib.rs')!.oid),
        };
      } finally {
        ledger.close();
      }
    };

    // Case A: Breaking v1 breaks fts5 WIP in scratch worktree -> refined to backwards-compatible default method -> merges cleanly without leaking fts5!
    const refined = await runScenario({ label: 'refine', mode: 'refine-compat' });
    expect(refined.result.merged).toBe(true);
    expect(refined.resolverCalls).toBe(2);
    expect(refined.sawWipGuidance).toBe(true);
    expect(refined.scratchSawWiredFts5Lib).toBe(true);
    expect(refined.fts5LeakedToIntegration).toBe(false);
    expect(refined.fts5RootLibInIntegration).toBe('// UNWIRED_FTS5_ROOT\n');
    expect(refined.coreLibInIntegration).toContain('CORE_V2_COMPAT_DEFAULT');

    // Case B: Maintainer exhausts rounds with fts5 WIP still broken -> fails closed without polluting integration!
    const exhausted = await runScenario({ label: 'exhaust', mode: 'exhaust-fail' });
    expect(exhausted.result.merged).toBe(false);
    expect(exhausted.result.brokenDependents).toEqual(['fts5']);
    expect(exhausted.resolverCalls).toBe(2);
    expect(exhausted.fts5LeakedToIntegration).toBe(false);
    expect(exhausted.coreLibInIntegration).toContain('CORE_V1_TRAIT');

    // Case C: Lazy baseline probe — pre-existing broken WIP on baseTreeOid does NOT block an additive evolution!
    const baselineBroken = await runScenario({ label: 'baseline', mode: 'preexisting-broken-wip' });
    expect(baselineBroken.result.merged).toBe(true);
    expect(baselineBroken.resolverCalls).toBe(1);
    expect(baselineBroken.fts5LeakedToIntegration).toBe(false);
    expect(baselineBroken.coreLibInIntegration).toContain('CORE_ADDITIVE');

    // Case D: fts5 becomes an in-flight WIP dependent while the maintainer runs -> publication revalidates and refines.
    const lateWip = await runScenario({ label: 'late-wip', mode: 'late-wip' });
    expect(lateWip.result.merged).toBe(true);
    expect(lateWip.resolverCalls).toBe(2);
    expect(lateWip.sawWipGuidance).toBe(true);
    expect(lateWip.coreLibInIntegration).toContain('CORE_V2_COMPAT_DEFAULT');

    // Case E: upstream `base` moves while `core` evolves -> the upgraded certificate records the rebased gates exactly as receipt replay does.
    const rebased = await runScenario({ label: 'upstream-rebase', mode: 'upstream-rebase' });
    expect(rebased.result.merged).toBe(true);
    expect(rebased.evolutionReceipt?.gateEvidence.some((gate) => gate.treeOid === rebased.result.treeOid)).toBe(true);
    expect(rebased.coreCertChecks).toEqual(rebased.evolutionReceipt?.gateEvidence);
  });
});
