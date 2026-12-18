import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/logging/logger.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox, createStage3Harness, implDone, passingTaskAudit, writeTargetFile, type MockReq } from '../../helpers/stage3-harness.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../../helpers/source-policy.js';

const { fakeWs, makeTempDir, runWideUnitScenario, cleanup } = createStage3Harness('stage3-unit-branch');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Stateful Unit Branch, WIP Resume & Task Retries', () => {
  it('starts the advisory target index from the integration tip on resume', async () => {
    const root = await makeTempDir('target-index-resume-tip');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/base.c'), 'int base_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'target-index-resume-tip',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      policy: { sourcePolicyCommand: replaySourcePolicyCommand },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    let targetGitRepo: ReturnType<typeof fakeWs.createGitRepo> | undefined;
    const indexedCommitOids: string[] = [];
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      createGitRepo: (options) => (targetGitRepo = fakeWs.createGitRepo(options)),
      runId: 'run-target-index-resume-tip',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/base.c', symbol: 'base_fn' },
        { path: 'src/app.c', symbol: 'app_fn' },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'base then app',
            outputFiles: [],
            units: [
              { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['src/base.c'], dependsOn: [] },
              { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['base'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const file = `crates/${req.unitId}/src/lib.rs`;
          await writeTargetFile(req.cwd, file, 'pub fn migrated() {}\n#[test] fn works() {}\n');
          return implDone(req.taskId, [file]);
        }
        if (req.role === 'auditor') return passingTaskAudit;
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }, async (request) => replaySourcePolicy(request)),
      enableTargetIndex: true,
      targetIndexOptions: {
        gitRepo: {
          getCommitTree: async (commitOid) => {
            indexedCommitOids.push(commitOid);
            return targetGitRepo!.getCommitTree(commitOid);
          },
          diffTrees: (baseTree, targetTree) => targetGitRepo!.diffTrees(baseTree, targetTree),
          materializeTreeToDir: (treeOid, dir) => targetGitRepo!.materializeTreeToDir(treeOid, dir),
          isAncestor: (ancestorCommit, descendantCommit) =>
            targetGitRepo!.isAncestor(ancestorCommit, descendantCommit),
        },
        builderFactory: async (stagingPath) => ({
          async build() {
            await writeFile(stagingPath, 'db', 'utf-8');
          },
          async update() {
            await writeFile(stagingPath, 'db-updated', 'utf-8');
          },
        }),
        serverFactory: () => ({
          url: 'http://127.0.0.1:41236/mcp',
          async start() {},
          async stop() {},
        }),
      },
    });

    const firstRun = await rt.run({ until: 'unit:base' });
    expect(firstRun.status).toBe('stopped');
    const integrationTip = await targetGitRepo!.getTipCommit();
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    let skeletonCommit: string;
    try {
      skeletonCommit = ledger.getSafePoint('skeleton')!.commitOid;
      const base = firstRun.stage3?.certifiedUnits.find((certificate) => certificate.unitId === 'base');
      expect(base?.checks).toEqual(expect.arrayContaining([expect.objectContaining({ gateName: 'source-policy', passed: true })]));
    } finally {
      ledger.close();
    }
    expect(integrationTip).not.toBe(skeletonCommit);
    expect(await targetGitRepo!.isAncestor(skeletonCommit, integrationTip)).toBe(true);

    indexedCommitOids.length = 0;
    const resumed = await rt.resume({ until: 'unit:app' });
    expect(resumed.status).toBe('stopped');
    expect(indexedCommitOids[0]).toBe(integrationTip);
  });

  it.concurrent('blocks a unit on deterministic build/test failure (status=blocked) and refuses Stage 3 certification', async () => {
    const root = await makeTempDir('unit-blocked-det');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'blocked-demo',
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
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 1 },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-blocked',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// attempted lint fix\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'attempted lint fix', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          if (req.role === 'auditor' && req.taskId) return passingTaskAudit;
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-lint')) {
            return { exitCode: 1, stdout: '', stderr: 'clippy error: persistent deterministic lint failure', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    await expect(rt.run({ until: 'unit:core' })).rejects.toThrow(/blocked on deterministic gate failure/);
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledger.getUnit('core')?.status).toBe('blocked');
    } finally {
      ledger.close();
    }
  });

  it.concurrent('resumes an unpublished stateful unit from its Git WIP ref without re-running or re-auditing previously passed tasks', async () => {
    const root = await makeTempDir('wip-stateful-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    // Two independent source files in one unit -> 2 tasks in stateful-unit-branch mode
    await writeFile(join(sourceDir, 'src/part_a.c'), 'int fn_a(int x) { return x + 1; }\n'.repeat(20));
    await writeFile(join(sourceDir, 'src/part_b.c'), 'int fn_b(int x) { return x + 2; }\n'.repeat(20));

    const spec = parseMigrationSpec({
      projectName: 'wip-stateful',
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
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 3 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/part_a.c', symbol: 'fn_a' },
      { path: 'src/part_b.c', symbol: 'fn_b' },
    ]);

    const run1Executed: string[] = [];
    let firstTaskId = '';
    let firstTaskAuditFails = 1;
    let crashSecondTask = true;

    const makeAgentHandler = (executedLog: string[], onSecondTaskDisk?: (hasFirstFile: boolean) => void) =>
      async (req: MockReq): Promise<Record<string, unknown>> => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'one unit with two tasks',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/part_a.c', 'src/part_b.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const tid = req.taskId!;
          executedLog.push(`impl:${tid}:a${req.attempt}`);
          if (!firstTaskId) firstTaskId = tid;
          if (tid === firstTaskId) {
            await writeTargetFile(req.cwd, 'crates/core/src/part_a.rs', `pub fn fn_a(x: i32) -> i32 { x + 1 } // attempt ${req.attempt}\n#[test] fn ta() {}\n`);
            return { status: 'completed', summary: 'a', taskId: tid, implementedFiles: ['crates/core/src/part_a.rs'], testFiles: ['crates/core/src/part_a.rs'], dischargedPlaceholders: [] };
          }
          // Second task: check first task's file is already materialized on disk
          if (onSecondTaskDisk) {
            const firstContent = await readFile(join(req.cwd, 'crates/core/src/part_a.rs'), 'utf-8').catch(() => '');
            onSecondTaskDisk(firstContent.includes('// attempt 2'));
          }
          if (crashSecondTask) {
            throw new Error('simulated crash during second task');
          }
          await writeTargetFile(req.cwd, 'crates/core/src/part_b.rs', 'pub fn fn_b(x: i32) -> i32 { x + 2 }\n#[test] fn tb() {}\n');
          return { status: 'completed', summary: 'b', taskId: tid, implementedFiles: ['crates/core/src/part_b.rs'], testFiles: ['crates/core/src/part_b.rs'], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          if (req.taskId) {
            executedLog.push(`audit:${req.taskId}:a${req.attempt}`);
            if (req.taskId === firstTaskId && firstTaskAuditFails > 0) {
              firstTaskAuditFails -= 1;
              return {
                status: 'completed',
                summary: 'audit fail attempt 1',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/part_a.rs'], checkedSymbols: ['fn_a'] },
                findings: [{ id: 'f:a:1', severity: 'major', category: 'parity', message: 'fix part_a', filePath: 'crates/core/src/part_a.rs', repairPaths: ['crates/core/src/part_a.rs'] }],
              };
            }
          }
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/part_a.rs', 'crates/core/src/part_b.rs'], checkedSymbols: ['fn_a', 'fn_b'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      };

    // Run 1: t01 fails audit attempt 1, passes attempt 2 (saved to WIP), then t02 crashes!
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-stateful',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeAgentHandler(run1Executed)),
    });
    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/simulated crash/);

    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-stateful' });
    expect(await gitRepo.getRef(gitRepo.unitWipRef('core', 0))).toBeDefined();
    expect(await gitRepo.getRef(gitRepo.attemptRef(firstTaskId))).toBeUndefined();

    // Run 2 (resume): t01 MUST be skipped completely (no re-impl, no re-audit, no failed attempt resurrection!)
    crashSecondTask = false;
    const run2Executed: string[] = [];
    let secondTaskSawVerifiedFirstFile = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-stateful',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeAgentHandler(run2Executed, (has) => { secondTaskSawVerifiedFirstFile = has; })),
    });
    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('stopped');
    expect(secondTaskSawVerifiedFirstFile).toBe(true);
    expect(run2Executed.filter((e) => e.includes(firstTaskId))).toEqual([]);
    const observer = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    expect(observer.getUnitWip('core', 0)).toBeUndefined();
    observer.close();
    expect(await gitRepo.getRef(gitRepo.unitWipRef('core', 0))).toBeDefined();
  });

  it.concurrent('invalidates unpublished unit WIP on retry() so operator guidance re-executes the target task', async () => {
    const root = await makeTempDir('wip-retry-invalidation');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fa(int x) { return x; }\n'.repeat(20));
    await writeFile(join(sourceDir, 'src/b.c'), 'int fb(int x) { return x; }\n'.repeat(20));

    const spec = parseMigrationSpec({
      projectName: 'wip-retry',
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
      { path: 'src/a.c', symbol: 'fa' },
      { path: 'src/b.c', symbol: 'fb' },
    ]);

    let firstTaskId = '';
    let crashSecond = true;
    let retryGuidanceSeen = false;
    const retryExecuted: string[] = [];

    const makeHandler = (isRetry: boolean) => async (req: MockReq): Promise<Record<string, unknown>> => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: 'one unit',
          outputFiles: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c', 'src/b.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const tid = req.taskId!;
        if (!firstTaskId) firstTaskId = tid;
        if (isRetry) {
          retryExecuted.push(tid);
          if (tid === firstTaskId && req.prompt.includes('Use checked_add here')) {
            retryGuidanceSeen = true;
          }
        }
        if (tid === firstTaskId) {
          await writeTargetFile(req.cwd, 'crates/core/src/a.rs', 'pub fn fa(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return { status: 'completed', summary: 'a', taskId: tid, implementedFiles: ['crates/core/src/a.rs'], testFiles: ['crates/core/src/a.rs'], dischargedPlaceholders: [] };
        }
        if (crashSecond) throw new Error('crash before publish');
        await writeTargetFile(req.cwd, 'crates/core/src/b.rs', 'pub fn fb(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
        return { status: 'completed', summary: 'b', taskId: tid, implementedFiles: ['crates/core/src/b.rs'], testFiles: ['crates/core/src/b.rs'], dischargedPlaceholders: [] };
      }
      if (req.role === 'auditor') {
        return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/a.rs', 'crates/core/src/b.rs'], checkedSymbols: ['fa', 'fb'] }, findings: [] };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    };

    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-retry',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(false)),
    });
    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/crash before publish/);

    // Retry firstTaskId with guidance: must clear unpublished WIP and re-run firstTaskId with guidance!
    crashSecond = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-retry',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(true)),
    });
    const retryRes = await rt2.retry(firstTaskId, { guidance: 'Use checked_add here' });
    expect(retryRes.status).toBe('completed');
    expect(retryExecuted).toContain(firstTaskId);
    expect(retryGuidanceSeen).toBe(true);
  });

  it('records wip-health gate results to RunLedger and logs diagnostic command excerpts in verifyAndRepairWipUnit, runBoundedUnitResolver, and Step B stale-epoch re-verification', async () => {
    const root = await makeTempDir('wip-health-observability');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'wip-health-obs',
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
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
      { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
      { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
    ]);

    let failOnB = true;
    let resolverRound = 0;
    const warnMessages: string[] = [];
    const logger = new Logger({ logDir: join(stateDir, 'logs'), level: 'debug', console: false });
    vi.spyOn(logger, 'warn').mockImplementation((msg: string) => {
      warnMessages.push(msg);
    });

    const makeSandbox = (breakSavedWip: boolean) =>
      createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit',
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
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:wide') {
              return { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/b.c') && failOnB) {
              throw new Error('simulated crash before leaf b');
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/wide/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `// OK_${stem}\npub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            resolverRound += 1;
            if (resolverRound === 1) {
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// STILL_BROKEN_ROUND1\npub fn fn_a(x: i32) -> i32 { x }\n');
              return { status: 'completed', summary: 'round 1 partial', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/a.rs'] };
            }
            await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// REPAIRED_ROUND2\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'round 2 fixed', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/a.rs'] };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['fn_a'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (breakSavedWip && req.command.includes('mock-unit-build -p wide')) {
            const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
            if (aRs.includes('OK_a')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0425]: cannot find value `missing_wip_sym` in crates/wide/src/a.rs', durationMs: 2, timedOut: false };
            }
            if (aRs.includes('STILL_BROKEN_ROUND1')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0308]: mismatched types in resolver_round1_repair', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      );

    // Run 1: saves WIP checkpoint with spine + leaf a, then crashes before leaf b
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-health-obs',
      logger,
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(false),
    });
    await expect(rt1.run({ until: 'unit:wide' })).rejects.toThrow(/simulated crash/);

    // Run 2 (resume): verifyAndRepairWipUnit hits initial wip-health-build:wide failure, then resolver fails round 1 and fixes round 2
    failOnB = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-health-obs',
      logger,
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(true),
    });
    const res2 = await rt2.resume({ until: 'unit:wide' });
    expect(res2.status).toBe('stopped');

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const wipHealthGates = ledger
        .listGateResults({ scopeKind: 'unit', scopeId: 'wide' })
        .filter((g) => g.gateName === 'wip-health-build:wide');
      // Initial failed health check + resolver round 1 failed check + resolver round 2 passed check
      expect(wipHealthGates.filter((g) => !g.passed).length).toBeGreaterThanOrEqual(2);
      expect(wipHealthGates.some((g) => g.passed)).toBe(true);
      const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-health-obs' });
      for (const gate of wipHealthGates) {
        if (!gate.evidence?.['verificationTreeOid']) continue;
        const pure = await repo.readTreeEntries(gate.treeOid);
        const wired = await repo.readTreeEntries(gate.evidence['verificationTreeOid'] as string);
        expect(pure.get('crates/wide/src/lib.rs')?.oid).not.toBe(wired.get('crates/wide/src/lib.rs')?.oid);
      }
      expect(wipHealthGates.some((gate) => gate.evidence?.['verificationTreeOid'])).toBe(true);
    } finally {
      ledger.close();
    }

    expect(warnMessages.some((m) => m.includes('missing_wip_sym'))).toBe(true);
    expect(warnMessages.some((m) => m.includes('resolver_round1_repair'))).toBe(true);
  });

  it.concurrent('injects exact upstream target context, runs Single-Pass Seam Audit on unchanged task-audited non-L0 files, and coalesces concurrent Step B spine evolutions', async () => {
    const root = await makeTempDir('single-pass-seam-and-coalesce');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), '/* core */\nint core_init(void) { return 0; }\n');
    await writeFile(join(sourceDir, 'src/a.c'), '/* a */\nint fn_a(void) { return 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), '/* b */\nint fn_b(void) { return 2; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), '/* c */\nint fn_c(void) { return 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'seam-and-coalesce',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      verification: { auditMode: 'every-task', sampleRate: 1 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
    });

    let sawUpstreamSigInApp = false;
    let sawSeamAuditForApp = false;
    let spineEvoResolverCalls = 0;
    let leafACalls = 0;
    let leafBCalls = 0;
    let bothReadyCount = 0;
    let releaseBoth!: () => void;
    const bothReady = new Promise<void>((r) => { releaseBoth = r; });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-seam-coalesce',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_init', lines: 100 },
        { path: 'src/a.c', symbol: 'fn_a', lines: 400, calls: ['core_init'] },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400, calls: ['core_init'] },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['core_init'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'two units',
            outputFiles: [],
            units: [
              { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: ['core'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_init() -> i32 { 0 }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/lib.rs'], testFiles: ['crates/core/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('Upstream Target Context') && req.prompt.includes('(source)')
            && req.prompt.includes('pub fn core_init() -> i32')) {
            sawUpstreamSigInApp = true;
          }
          if (req.taskId === 'spine:app') {
            await writeTargetFile(req.cwd, 'crates/app/src/lib.rs', 'pub struct AppSpine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/app/src/lib.rs'], testFiles: ['crates/app/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.taskId === 'integrate:app') {
            await writeTargetFile(req.cwd, 'crates/app/src/lib.rs', 'pub mod a; pub mod b; pub mod c;\npub struct AppSpine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'int', taskId: req.taskId, implementedFiles: ['crates/app/src/lib.rs'], testFiles: ['crates/app/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('src/a.c')) {
            leafACalls += 1;
            if (leafACalls === 1) {
              bothReadyCount += 1;
              if (bothReadyCount === 2) releaseBoth();
              await Promise.race([bothReady, new Promise((r) => setTimeout(r, 500))]);
              return {
                status: 'needs-review',
                summary: 'a wants spine helper_a',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: { targetUnit: 'app', kind: 'additive', reason: 'Need helper_a', proposedApi: 'pub(crate) fn helper_a() -> i32' },
              };
            }
            await writeTargetFile(req.cwd, 'crates/app/src/a.rs', 'pub fn fn_a() -> i32 { 1 }\n#[test] fn ta() {}\n');
            return { status: 'completed', summary: 'a', taskId: req.taskId, implementedFiles: ['crates/app/src/a.rs'], testFiles: ['crates/app/src/a.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('src/b.c')) {
            leafBCalls += 1;
            if (leafBCalls === 1) {
              bothReadyCount += 1;
              if (bothReadyCount === 2) releaseBoth();
              await Promise.race([bothReady, new Promise((r) => setTimeout(r, 500))]);
              return {
                status: 'needs-review',
                summary: 'b wants spine helper_b',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: { targetUnit: 'app', kind: 'additive', reason: 'Need helper_b', proposedApi: 'pub(crate) fn helper_b() -> i32' },
              };
            }
            await writeTargetFile(req.cwd, 'crates/app/src/b.rs', 'pub fn fn_b() -> i32 { 2 }\n#[test] fn tb() {}\n');
            return { status: 'completed', summary: 'b', taskId: req.taskId, implementedFiles: ['crates/app/src/b.rs'], testFiles: ['crates/app/src/b.rs'], dischargedPlaceholders: [] };
          }
          await writeTargetFile(req.cwd, 'crates/app/src/c.rs', 'pub fn fn_c() -> i32 { 3 }\n#[test] fn tc() {}\n');
          return { status: 'completed', summary: 'c', taskId: req.taskId, implementedFiles: ['crates/app/src/c.rs'], testFiles: ['crates/app/src/c.rs'], dischargedPlaceholders: [] };
        }
        if (req.role === 'resolver') {
          spineEvoResolverCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          await writeTargetFile(
            req.cwd,
            'crates/app/src/lib.rs',
            `pub struct AppSpine;\npub(crate) fn helper_a() -> i32 { ${spineEvoResolverCalls} }\npub(crate) fn helper_b() -> i32 { 2 }\n#[test] fn t() {}\n`,
          );
          return { status: 'completed', summary: 'evolved spine', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/app/src/lib.rs'] };
        }
        if (req.role === 'auditor') {
          if (req.prompt.includes('Cross-Task Integration & Seam Audit')) {
            sawSeamAuditForApp = true;
          }
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [req.unitId === 'core' ? 'crates/core/src/lib.rs' : 'crates/app/src/lib.rs'], checkedSymbols: ['ok'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(sawUpstreamSigInApp).toBe(true);
    expect(sawSeamAuditForApp).toBe(true);
    expect(spineEvoResolverCalls).toBeGreaterThanOrEqual(1);
    expect(spineEvoResolverCalls).toBeLessThanOrEqual(2);
  });

  it.concurrent('grants bounded non-semantic retries for zero-progress schema failures without consuming semantic task attempts', async () => {
    let leafACalls = 0;
    const leafASeenAttempts: number[] = [];
    let leafA4SawBuildDiag = false;

    const res = await runWideUnitScenario({
      label: 'zero-progress-retry',
      unitId: 'wide',
      maxTaskRetries: 1,
      async onImplementer(req) {
        if (req.taskId === 'spine:wide') {
          await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub struct Spine;\n#[test] fn t() {}\n');
          return implDone(req.taskId, ['crates/wide/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:wide') return implDone(req.taskId, [], 'integrate');
        if (req.prompt.includes('src/a.c')) {
          if (leafACalls === 2) {
            await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// BROKEN_BUILD\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
            return implDone(req.taskId, ['crates/wide/src/a.rs'], 'broken');
          }
          if (req.prompt.includes('BROKEN_BUILD_DIAG')) leafA4SawBuildDiag = true;
          await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', 'pub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return implDone(req.taskId, ['crates/wide/src/a.rs'], 'fixed');
        }
        const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
        await writeTargetFile(req.cwd, `crates/wide/src/${stem}.rs`, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
        return implDone(req.taskId, [`crates/wide/src/${stem}.rs`], stem);
      },
      async onExec(req) {
        if (req.command.includes('mock-build')) {
          const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
          if (aRs.includes('BROKEN_BUILD')) {
            return { exitCode: 1, stdout: '', stderr: 'BROKEN_BUILD_DIAG: missing semicolon', durationMs: 2, timedOut: false };
          }
        }
        return undefined;
      },
      wrapSandbox: (base) => ({
        confined: true,
        async exec(req) {
          if (req.profile === 'online-agent' && req.command === 'mock-agent') {
            const [role, taskId, , attemptStr] = req.args ?? [];
            if (role === 'implementer' && taskId !== 'spine:wide' && taskId !== 'integrate:wide' && (req.stdin ?? '').includes('src/a.c')) {
              leafACalls += 1;
              leafASeenAttempts.push(Number(attemptStr ?? '0'));
              if (leafACalls === 1 || leafACalls === 3) {
                return { exitCode: 0, stdout: '', stderr: '', durationMs: 5, timedOut: false };
              }
            }
          }
          return base.exec(req);
        },
      }),
    });

    expect(res.status).toBe('stopped');
    expect(leafACalls).toBe(4);
    expect(leafASeenAttempts).toEqual([1, 1, 2, 2]);
    expect(leafA4SawBuildDiag).toBe(true);
  });
});
