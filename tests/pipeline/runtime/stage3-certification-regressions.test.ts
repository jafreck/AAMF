import { projectRunState } from '../../../src/observability/run-state-projector.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Logger } from '../../../src/logging/logger.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from '../../helpers/test-resources.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox } from '../../helpers/runtime-regression-fixtures.js';

const resources = createTestResources();
const fakeWs = createKeyedFakeWorkspace();
const makeTempDir = (label: string, storage: 'memory' | 'disk' = 'memory') =>
  resources.directory(storage, `edge-cases-${label}`);
afterAll(async () => {
  fakeWs.clear();
  await resources.cleanup();
});

describe('Stage 3 certification and retained work', () => {

  it('persists failed attempt trees across simulated crash/resume, restores only owned files & diagnostics, and clears ref on merge', async () => {
    const root = await makeTempDir('attempt-tree-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_calc(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'attempt-resume',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { maxTaskRetries: 0, auditMode: 'risk-gated', sampleRate: 0 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_calc' },
    ]);

    // Run 1: fail test on attempt 1 (maxTaskRetries: 0 -> simulates crash/abort after attempt 1 fails)
    let failTest = true;
    let sawRunningSnapshot = false;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-att-resume',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: 'single unit',
                outputFiles: [],
                units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
                patterns: '# Patterns',
                boundaryContracts: [],
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            const progress = (await projectRunState(stateDir))!;
            sawRunningSnapshot = progress.currentStage === 3
              && progress.tasks.some(task => task.status === 'unknown') && progress.pendingInvocations === 1 && progress.runStatus === 'unknown';
            const outRel = 'crates/core/src/core.rs';
            await writeTargetFile(
              req.cwd,
              outRel,
              'pub fn core_calc(x: i32) -> i32 { x + 999 /* partial attempt 1 */ }\n#[test] fn t() { assert_eq!(core_calc(1), 2); }\n',
            );
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? 'core-t01',
                summary: 'partial impl',
                outputFiles: [outRel],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          const isMockTest =
            req.command.includes('mock-test') || (req.args ?? []).some((a) => a.includes('mock-test'));
          if (isMockTest && failTest) {
            return {
              exitCode: 1,
              stdout: 'Compiling dependency\n'.repeat(80)
                + 'test t ... FAILED\nassertion left == right failed: left: 1000, right: 2\n',
              stderr: '',
              durationMs: 1,
              timedOut: false,
            };
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/failed after 1 attempt/);
    expect(sawRunningSnapshot).toBe(true);
    expect((await projectRunState(stateDir))).toMatchObject({
      activeWorkers: 0, tasksRunning: 0, tasksFailed: 1,
    });

    // Verify failed attempt tree was pinned in Git and recorded in SQLite
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-att-resume', autoInit: false });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'));
    let persistedTaskId = '';
    let persistedTree = '';
    let attemptPin: string | undefined;
    try {
      const tasks = ledgerCheck.listTasks();
      expect(tasks).toHaveLength(1);
      persistedTaskId = tasks[0]!.taskId;
      const latest = ledgerCheck.getLatestAttempt(persistedTaskId, 0);
      expect(latest?.status).toBe('failed');
      expect(latest?.authoredTree).toBeDefined();
      persistedTree = latest!.authoredTree!;
      expect(latest?.diagnostic?.['ownedPaths']).toContain('crates/core/src/core.rs');
      expect(latest?.diagnostic).not.toHaveProperty('commandOutput');
      expect(await readFile(join(stateDir, latest!.diagnosticPath!), 'utf8')).toContain('left: 1000, right: 2');
      attemptPin = ledgerCheck.listObjectPins().find((pin) => pin.holder === `attempt:${persistedTaskId}`)?.oid;
    } finally {
      ledgerCheck.close();
    }
    expect(attemptPin).toBeDefined();
    expect((await gitRepo.listPinRefs()).has(attemptPin!)).toBe(true);

    // Run 2 (resume): verify owned file from persisted tree is materialized before the implementer writes,
    // INFO log reports resuming from persisted failed attempt tree, and pinned ref is cleared on merge!
    failTest = false;
    const infoLogs: string[] = [];
    const logger = new Logger({ logDir: join(stateDir, 'logs'), level: 'info', console: false });
    const origInfo = logger.info.bind(logger);
    logger.info = (msg: string, data?: Record<string, unknown>) => {
      infoLogs.push(msg);
      origInfo(msg, data);
    };

    let restoredContentOnDisk = '';
    let resumeImplementerPrompt = '';
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-att-resume',
      logger,
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'implementer') {
          const outRel = 'crates/core/src/core.rs';
          restoredContentOnDisk = await readFile(join(req.cwd, outRel), 'utf-8');
          resumeImplementerPrompt = req.prompt;
          await writeTargetFile(
            req.cwd,
            outRel,
            'pub fn core_calc(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_calc(1), 2); }\n',
          );
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? persistedTaskId,
              summary: 'fixed impl',
              outputFiles: [outRel],
            },
          };
        }
        if (req.role === 'auditor') {
          return {
            json: {
              status: 'completed',
              summary: 'audit ok',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_calc'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('stopped');
    expect(restoredContentOnDisk).toContain('partial attempt 1');
    expect(resumeImplementerPrompt).toContain('Current Candidate Diff');
    expect(resumeImplementerPrompt).toMatch(/^\+.*partial attempt 1/m);
    expect(resumeImplementerPrompt).toContain('left: 1000, right: 2');
    expect(infoLogs.some((m) => m.includes(`Resuming task "${persistedTaskId}" from persisted failed attempt tree (${persistedTree.slice(0, 12)})`))).toBe(true);
    const ledgerAfter = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledgerAfter.listObjectPins().some((pin) => pin.holder === `attempt:${persistedTaskId}`)).toBe(false);
    } finally {
      ledgerAfter.close();
    }
  });

  it('applies Stage 3 cross-unit apiChangeRequest via per-unit ApiEvolutionCoordinator and rejects non-ancestor requests', async () => {
    const root = await makeTempDir('stage3-api-evolution');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x) + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage3-api-evo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-workspace-build', test: 'mock-test', unitBuild: 'mock-unit-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_fn' },
      { path: 'src/app.c', symbol: 'app_fn' },
    ]);

    let appImplCalls = 0;
    let resolverCalls = 0;
    let appSawEvolvedCoreOnDisk = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-api-evo',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'two units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              charter: '# Charter\n- Error codes in core.',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? 'core-t01',
                summary: 'implemented core',
                outputFiles: ['crates/core/src/core.rs'],
              },
            };
          }
          appImplCalls += 1;
          if (appImplCalls === 1) {
            // Attempt 1 requests API evolution on non-ancestor/unknown unit -> rejected before calling resolver!
            return {
              json: {
                status: 'failed',
                taskId: req.taskId ?? 'app-t01',
                summary: 'Requested invalid target unit',
                outputFiles: [],
                apiChangeRequest: {
                  targetUnit: 'nonexistent',
                  kind: 'additive',
                  reason: 'bad target',
                  proposedApi: 'pub fn nope()',
                },
              },
            };
          }
          if (appImplCalls === 2) {
            // Attempt 2 requests valid additive API evolution on upstream `core`
            return {
              json: {
                status: 'failed',
                taskId: req.taskId ?? 'app-t01',
                summary: 'Need weak_handle accessor on core',
                outputFiles: [],
                apiChangeRequest: {
                  targetUnit: 'core',
                  kind: 'additive',
                  reason: 'App needs weak_handle helper from core',
                  proposedApi: 'pub fn weak_handle() -> usize',
                },
              },
            };
          }
          const coreContent = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
          appSawEvolvedCoreOnDisk = coreContent.includes('pub fn weak_handle() -> usize');
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', 'pub fn app_fn(x: i32) -> i32 { x + 2 }\n#[test] fn t() { assert_eq!(app_fn(1), 3); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'app-t01',
              summary: 'implemented app against evolved core@v2',
              outputFiles: ['crates/app/src/app.rs'],
            },
          };
        }
        if (req.role === 'resolver') {
          resolverCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/core/src/core.rs',
            'pub fn core_fn(x: i32) -> i32 { x + 1 }\npub fn weak_handle() -> usize { 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Evolved core with additive weak_handle',
              outputFiles: ['crates/core/src/core.rs'],
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
            },
          };
        }
        if (req.role === 'auditor') {
          const uid = req.unitId ?? 'core';
          return {
            json: {
              status: 'completed',
              summary: 'audit ok',
              outputFiles: [],
              coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(appImplCalls).toBe(3);
    expect(resolverCalls).toBe(1);
    expect(appSawEvolvedCoreOnDisk).toBe(true);
    const coreCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    const appCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'app');
    expect(coreCert?.unitVersion).toBe(2);
    expect(appCert?.dependencyVersions['core']).toBe(coreCert?.commitOid);
  });

  it('bounds unit-gate audit to frozen queue F_0, drops unlinked nitpicks on re-audit, and certifies provisional when audit debt persists', async () => {
    const root = await makeTempDir('unit-gate-causal-provisional');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'unit-gate-causal',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let unitAuditCalls = 0;
    let sawFrozenQueuePrompt = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-ug-causal',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const outRel = 'crates/core/src/core.rs';
          await writeTargetFile(req.cwd, outRel, 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'core-t01',
              summary: 'impl',
              outputFiles: [outRel],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.taskId) return { json: { status: 'completed', summary: 'task audit passed', outputFiles: [], coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: [] }, findings: [] } };
          unitAuditCalls += 1;
          if (unitAuditCalls === 1) {
            return {
              json: {
                status: 'completed',
                summary: 'found bug_a + out-of-unit license issue',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  { id: 'parity:crates/core/src/core.rs:bug_a', severity: 'critical', category: 'parity', message: 'contested bug_a', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'], line: 1 },
                  { id: 'doc:LICENSE.md:missing', severity: 'major', category: 'doc', message: 'out-of-unit license note', filePath: 'LICENSE.md', repairPaths: ['LICENSE.md'] },
                ],
              },
            };
          }
          sawFrozenQueuePrompt = req.prompt.includes('Frozen Queue F_0') && req.prompt.includes('contested bug_a');
          return {
            json: {
              status: 'completed',
              summary: 'bug_a contested plus an unlinked nitpick',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [
                { id: 'parity:crates/core/src/core.rs:bug_a', severity: 'critical', category: 'parity', message: 'contested bug_a', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'], line: 1 },
                { id: 'style:crates/core/src/core.rs:unlinked_nit', severity: 'minor', category: 'style', message: 'unlinked nitpick', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'], line: 1 },
              ],
            },
          };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// resolver edit\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
          return {
            json: {
              status: 'completed',
              summary: 'repaired',
              outputFiles: ['crates/core/src/core.rs'],
              resolvedFindingIds: [],
              unresolvedFindingIds: ['parity:crates/core/src/core.rs:bug_a'],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(unitAuditCalls).toBe(2);
    expect(sawFrozenQueuePrompt).toBe(true);
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('provisional');
    // Unlinked nitpick was mechanically dropped; only frozen queue item bug_a remains in openAuditDebt!
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:crates/core/src/core.rs:bug_a']);
  });

  it('allows downstream work after a provisional upstream gate but refuses to close unresolved audit debt', async () => {
    const root = await makeTempDir('stage3-lead-deadlock');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/u1.c'), 'int u1_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/u2.c'), 'int u2_fn(int x) { return x + 2; }\n');
    await writeFile(join(sourceDir, 'src/u3.c'), 'int u3_fn(int x) { return x + 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'lead-deadlock-regression',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: 0,
        maxUnitRetries: 0,
      },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/u1.c', symbol: 'u1_fn' },
      { path: 'src/u2.c', symbol: 'u2_fn' },
      // u3 calls u1_fn so u3-t01 becomes DAG-ready ONLY after u1-t01 integrates
      // (filling maxSpeculativeLead=1), guaranteeing u3-t01 parks in acquireSpeculativeSlot!
      { path: 'src/u3.c', symbol: 'u3_fn', calls: ['u1_fn'] },
    ]);

    let u1IntegratedResolve!: () => void;
    const u1Integrated = new Promise<void>((r) => {
      u1IntegratedResolve = r;
    });
    let u3ImplInvoked = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-lead-deadlock',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'three units',
              outputFiles: [],
              units: [
                { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/u1.c'], dependsOn: [] },
                { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/u2.c'], dependsOn: [] },
                { id: 'u3', name: 'U3', targetPath: 'crates/u3', sourceFiles: ['src/u3.c'], dependsOn: ['u1'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          if (uid === 'u2') {
            await u1Integrated;
          }
          if (uid === 'u3') {
            u3ImplInvoked = true;
          }
          const rel = `crates/${uid}/src/${uid}.rs`;
          await writeTargetFile(
            req.cwd,
            rel,
            `pub fn ${uid}_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(${uid}_fn(1), 2); }\n`,
          );
          return {
            json: {
              status: 'completed',
              taskId: req.taskId!,
              summary: `impl ${uid}`,
              outputFiles: [rel],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'u1' && !req.taskId) {
            u1IntegratedResolve();
            return {
              json: {
                status: 'completed',
                summary: 'u1 unit audit failed',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/u1/src/u1.rs'], checkedSymbols: ['u1_fn'] },
                findings: [{ id: 'parity:crates/u1/src/u1.rs:u1_fn', severity: 'critical', category: 'parity', message: 'fatal u1 defect', filePath: 'crates/u1/src/u1.rs', repairPaths: ['crates/u1/src/u1.rs'] }],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/u1/src/u1.rs'], checkedSymbols: ['u1_fn'] },
              verdicts: [{
                findingId: 'audit-debt:u1:parity:crates/u1/src/u1.rs:u1_fn',
                status: 'confirmed-fixed',
                evidence: 'Reviewed crates/u1/src/u1.rs::u1_fn',
              }],
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    // Provisional u1 lets u3 proceed; the individual verdict still needs behavioral verification.
    await expect(rt.run({ until: 'verified' })).rejects.toThrow(/Obligation Ledger not closed|open audit debt/);
    expect(u3ImplInvoked).toBe(true);
  }, 15_000);

  it('materializes declared source assets, scopes unit-audit to unit path, skips resolver on audit-error, and preserves compiling partial resolver fixes', async () => {
    const root = await makeTempDir('unit-gate-assets-and-partial');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await mkdir(join(sourceDir, 'test'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'LICENSE.md'), 'Public domain dedication.\n');
    await writeFile(join(sourceDir, 'test/fixture.txt'), 'fixture data\n');

    const spec = parseMigrationSpec({
      projectName: 'unit-gate-assets-partial',
      source: {
        path: sourceDir,
        language: 'c',
        assets: [
          { path: 'LICENSE.md', kind: 'asset', targetPath: 'LICENSE.md' },
          { path: 'test/fixture.txt', kind: 'fixture' },
        ],
      },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 3 },
    });

    let unitAuditCalls = 0;
    let resolverCalls = 0;
    let sawUnitScopePrompt = false;
    let sawLicenseInWorktree = false;
    let sawFixtureInWorktree = false;
    let sawPartialFixOnNextAudit = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-assets-partial',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const outRel = 'crates/core/src/core.rs';
          await writeTargetFile(req.cwd, outRel, 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'core-t01',
              summary: 'impl',
              outputFiles: [outRel],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.taskId) return { json: { status: 'completed', summary: 'task audit passed', outputFiles: [], coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: [] }, findings: [] } };
          unitAuditCalls += 1;
          if (unitAuditCalls === 1) {
            sawUnitScopePrompt =
              req.prompt.includes('Inspect ONLY files inside `crates/core`')
              && req.prompt.includes('workspace-root non-code assets');
            sawLicenseInWorktree = await readFile(join(req.cwd, 'LICENSE.md'), 'utf-8')
              .then((c) => c.includes('Public domain dedication'))
              .catch(() => false);
            sawFixtureInWorktree = await readFile(join(req.cwd, 'test/fixture.txt'), 'utf-8')
              .then(() => true)
              .catch(() => false);
            // Attempt 1: simulate provider refusal / non-code audit-error -> resolver MUST be skipped!
            return { fail: 'Provider flagged request (transient audit-error)' };
          }
          if (unitAuditCalls === 2) {
            // Confirm attempt 1 did NOT invoke resolver or poison prior findings with audit-error
            expect(resolverCalls).toBe(0);
            expect(req.prompt).not.toContain('Prior Unit Gate Audit Findings');
            return {
              json: {
                status: 'completed',
                summary: 'found parity bug',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/core/src/core.rs:core_fn',
                    severity: 'critical',
                    category: 'parity',
                    message: 'missing edge case',
                    filePath: 'crates/core/src/core.rs',
                    repairPaths: ['crates/core/src/core.rs'],
                    line: 1,
                  },
                ],
              },
            };
          }
          // Attempt 3: must observe the partial resolver's compiling in-unit fix on disk!
          const content = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
          sawPartialFixOnNextAudit = content.includes('PARTIAL_RESOLVER_FIX');
          return {
            json: {
              status: 'completed',
              summary: 'all findings resolved',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [],
              ...(sawPartialFixOnNextAudit ? { verdicts: [{ findingId: 'parity:crates/core/src/core.rs:core_fn', status: 'confirmed-fixed', evidence: 'verified crates/core/src/core.rs' }] } : {}),
            },
          };
        }
        if (req.role === 'resolver') {
          resolverCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/core/src/core.rs',
            '// PARTIAL_RESOLVER_FIX\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n',
          );
          // Report status="failed" due to an out-of-scope blocker while resolving the code finding!
          return {
            json: {
              status: 'failed',
              summary: 'Fixed core_fn parity bug; left out-of-scope finding unresolved',
              outputFiles: ['crates/core/src/core.rs'],
              resolvedFindingIds: ['parity:crates/core/src/core.rs:core_fn'],
              unresolvedFindingIds: ['policy:LICENSE.md:out-of-scope'],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(sawUnitScopePrompt).toBe(true);
    expect(sawLicenseInWorktree).toBe(true);
    expect(sawFixtureInWorktree).toBe(false);
    expect(unitAuditCalls).toBe(3);
    expect(resolverCalls).toBe(1);
    expect(sawPartialFixOnNextAudit).toBe(true);
  });
});
